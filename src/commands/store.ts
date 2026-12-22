// src/commands/store.ts
import { isSqlUri, redactConnString } from '../core/db-uri.js'
import { lstatSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { resolveStoreConfig, currentStoreEnv } from '../store/config.js'
import { openStore } from '../store/index.js'
import { queryObjectKinds, querySchemaVersionColumns, exactNamesOfStore } from '../store/catalog.js'
import {
  ok, fail, usageFail, failFromTagged, sanitizeControlChars, setPretty,
  storeInitCommand, syncRunCommand, describeArgs, rebuildDbHint,
} from '../output.js'
import { classifyOpenFailure, openFailureHint } from '../store/retry.js'
import { DB_PATH_HELP, parseStoreFlags } from './store-flags.js'
import {
  statGuard, schemaVersionMissing, nonRegularFileHint, undeclaredTables,
  storeTablesWarnings, nonBaseObjects, nonBaseTablesWarning, sameNameUnder,
} from './store-precheck.js'
import { objectKinds, isBaseTable, findSchemaVersionKind } from '../store/object-kinds.js'
import { TABLES, declaredNameUnder } from '../store/schema.js'
import { storeFieldNotes } from './store-notes.js'
import { GLOBAL_FLAGS, helpArgsError, prettyAfterSubcommand, prettyPositionalProblem, REJECTED_FLAGS, STORE_FLAGS } from './spec-types.js'
import type { CommandSpec } from './spec-types.js'

/**
 * 命令契约（F 组 D4）：`skill check` 据此判断 skill 正文里的 `qiyu store …` 是否真的存在。
 * `flags` 是**完整接受集**（含全局 flag）；`rejected` 直接取 `REJECTED_FLAGS`（当前为空 ——
 * `--pretty` 自 2026-10-24 G1 起已实现，不再是 rejected，见 `spec-types.ts` 顶部）。
 */
export const STORE_SPECS: CommandSpec[] = [
  {
    path: ['store', 'init'],
    flags: [...GLOBAL_FLAGS, ...STORE_FLAGS],
    positionals: [],
    rejected: REJECTED_FLAGS,
  },
  {
    path: ['store', 'status'],
    flags: [...GLOBAL_FLAGS, ...STORE_FLAGS],
    positionals: [],
    rejected: REJECTED_FLAGS,
  },
]

const USAGE = `用法：qiyu store <子命令> [参数]

子命令：
  store init [--db <path>] [--profile <name>] [--backend <name>]
                           初始化本地数据库（默认 duckdb，可用 --backend sqlite / postgres）
  store status [--db <path>] [--profile <name>] [--backend <name>]
                           查看数据库状态与各表行数

⚠️ 存储配置仍需手工编辑 ~/.config/qiyu/config.json（store 命令本身不写配置；配置文件可能已
由 auth login 创建，但只含 credentials 键，不含 store 段）。也可用 --db / QIYU_DB_PATH 直接指定库路径。
${DB_PATH_HELP}
`

// `backendFlag`：本次**显式来源**的后端（`resolveStoreConfig().backendFlag`）—— 透传给
// 恢复命令 hint，否则 `--backend sqlite` 的会话会收到一条按 duckdb 建库的恢复命令
// （Codex 2026-12-01 评审 major）。
// `dbPath`：本次解析出的库（文件路径或连接串）—— **只用于 internal 兜底 hint 的措辞分岔**，
// 不回显（Claude recheck28 P2-2：对连接串说「备份该文件」是让它备份一个不存在的东西）。
export function thrownToExit(
  e: unknown, profileFlag?: string, backendFlag?: string, dbPath?: string,
): number {
  const err = e as {
    kind?: string; message?: string; hint?: string; retryable?: boolean; mayHaveApplied?: boolean
  }
  // usage 类错误（store 层预检抛出，如未知列/缺列/连接已关闭）：归 usageFail 双通道、
  // 退出码 2 —— 这是用法错误不是环境故障（M1 修：此前被下方排除条件挡住后落 internal）。
  if (err.kind === 'usage') {
    return usageFail(err.message ?? String(e), err.hint)
  }
  if (err.kind) {
    return fail({ code: err.kind, kind: err.kind, retryable: err.retryable ?? false,
      message: err.message ?? String(e), hint: err.hint,
      // 执行标记必须跟着信封走（audit4 复评 P1）：`sync run` 的顶层出口就是本函数 ——
      // 丢掉后 Agent 只看到「执行期失败」，会把可能已执行的写请求当普通失败重跑。
      ...(err.mayHaveApplied === true ? { mayHaveApplied: true as const } : {}) })
  }
  // ⚠️ 无 kind 的错误分两类（spec §8.2 验收 41/54）：
  // ① DuckDB 拒绝打开非 DuckDB 文件 / 执行期错误 → 环境/数据问题，退出码 1、internal；
  // ② 其余 → 用法错误，退出码 2（usageFail 双通道）。
  const msg = err.message ?? String(e)
  // ⚠️ 打开失败的成因分流走 `store/retry.ts` 的 `classifyOpenFailure`（2026-10-31 单一实现点）：
  // 判据与 hint 口径必须与 `query/sandbox.ts` 的 `openSandbox`、`sync-run.ts` 的
  // `storeInitFail` 一致 —— 此前三处各写各的，
  // 同一个 `chmod 000` 的文件在 `store status` 与 `query` 上给出**互相矛盾**的 hint
  // （一个说「检查读写权限」、一个说「请确认文件存在且由本 CLI 创建，跑 store init」）。
  // 判据本身的形态要求（DuckDB 原生报文、strerror 在句尾、锚 `$` 不能子串搜）见那里的注释。
  const openFailure = classifyOpenFailure(e)
  if (openFailure !== null) {
    return fail({ code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: `无法打开 ${msg}`, hint: openFailureHint(openFailure) })
  }
  // ⚠️ internal 兜底（第四轮 I 组 H1/M8 修）：spec §8.2 禁止把 DuckDB 英文原文裸透
  // 给 Agent —— 必须中文包装 + 底层原文；hint 中性化（status 只读路径也会走到这里，
  // 不能说「写入」）。
  // ⚠️ hint 不得指向 `qiyu store status`（2026-11-07 审查）：本函数是 `store init` 与
  // `store status` **共用**的出口 —— 当失败的命令本身就是 `store status` 时，
  // 「请用 store status 检查数据库状态」是在让 Agent 重跑刚失败的同一条命令（死循环）。
  // 换成两个子命令都成立的诊断动作：换一个 --db 验证库本身是否有问题。
  // ⚠️ 恢复命令必须经渲染器带出（store-hint-selection 的 BARE_HINT 守卫）：重建目标是一个
  // **尚不存在的库**，所以 `rebuildDbHint` 用全仓统一的占位符（文件后端 `<新路径>`、
  // 服务端 `<新连接串>`）渲染，替换契约随 hint 一并写明。
  return fail({ code: 'internal', kind: 'internal', retryable: false,
    message: `存储操作失败（底层：${msg}）`, hint: '数据库执行期错误（重跑同一条命令不会改变结果）。'
      + '请先用 --db 指向另一个库验证是否是该库的问题；若只有该库失败，'
      // 措辞按库的形态分岔、命令带本次显式旗标（唯一渲染点；Claude recheck28 P2-2 ——
      // 此前这里对 postgres / mysql 也说「备份该文件 / 新的数据库文件路径」）。
      + rebuildDbHint(dbPath, { profileFlag, backendFlag }) })
    // ⚠️ `profileFlag` 必须随 hint 带出（CodeRabbit 2026-11-09 minor）：`sync run` 从**解析出的
    // 档**读 `store.options.knowledgeRobotIds` 与 `profiles.<name>.robots`（robotId 注入面），
    // 只给 `--db` 的恢复命令会用错 robot 集合且不报错（真库实测：带 `--profile alpha` 解析出
    // [1000001]、不带则为空）。调用点见本文件 storeCommand 两处与 sync.ts 的 openRo。
}

/**
 * `schema_version` 的读数 → 输出用数字（init / status 共用，**唯一实现点**）。
 *
 * ⚠️ `MAX(version)` 的返回类型随库的内容而变（Codex 2026-12-01 评审 major）：
 * DuckDB 正常是 number；SQLite 在安全范围外给十进制字符串、经过层给的可能是 bigint；
 * 外部或损坏的库里 version 列还可能装着任意文本。直接 `Number()` 对文本得 NaN，
 * `JSON.stringify(NaN)` 又把 NaN 写成 `null` —— 输出里「版本未知」被伪装成「没有值」，
 * Agent 无从察觉。非整数一律按 0 输出，并给出 warning 点名**真实读数**（不静默）。
 * `null`/`undefined`（空表 + COALESCE）按 0 处理，不是异常。
 */
function schemaVersionNumber(raw: unknown): { value: number; warning?: string } {
  if (raw === null || raw === undefined) return { value: 0 }
  const text = typeof raw === 'bigint' ? raw.toString()
    : typeof raw === 'number' ? String(raw)
      : typeof raw === 'string' ? raw.trim() : ''
  if (/^-?\d+$/.test(text)) {
    const n = Number(text)
    // ⚠️ 安全范围外（SQLite 的大整数串、DuckDB 的 HUGEINT）同样不能 Number —— 会丢精度，
    // 输出了一个与库里不同的版本号，比 null 更糟（看似可信的假值）。
    if (Number.isSafeInteger(n)) return { value: n }
  }
  const shown = typeof raw === 'bigint' ? raw.toString()
    : typeof raw === 'string' ? JSON.stringify(raw) : String(raw)
  return {
    value: 0,
    warning: `schema_version 的内容不是安全范围内的整数（读到 ${shown}）—— 该库可能不是本 CLI`
      + '创建的或已损坏；schema_version 字段按 0 输出，请勿据此判断版本',
  }
}

/**
 * `store init` 的文件前置检查（spec §7.1 步骤 2；验收 41）——**只对文件后端调用**。
 *
 * SQL 连接串（postgres / mysql）的 path 不是文件，调用方必须先用 `isSqlUri` 跳过本函数
 * （2026-12-04 发布后自查：漏跳过时 `mkdirSync(dirname(URI))` 会建出目录名含明文
 * 密码的目录）。返回 null = 通过；否则返回已经渲染好错误信封的退出码。
 */
function fileStoreInitPrecheck(path: string): number | null {
  // ⚠️ lstat 异常按 errno 分流（K 组 M3）：只有 ENOENT 才是「不存在 → DuckDB 会创建」；
  // EACCES/ELOOP/ENAMETOOLONG 等是**可访问性问题**，直接归因给 Agent——否则 DuckDB
  // 的英文底层错误经 internal 兜底透出，Agent 拿不到「检查权限」这个可操作归因。
  let st: ReturnType<typeof lstatSync> | undefined
  try { st = lstatSync(path) } catch (e) {
    const code = (e as { code?: string }).code
    // ⚠️ ENOTDIR 与 ENOENT 同样放行（测试为权威的偏离声明：brief 原文只放行 ENOENT，
    // 但 `--db blocker/sub/q.db`（blocker 是普通文件）lstat 抛 ENOTDIR，会被这里的
    // 「无法访问」拦截，永远到不了「无法创建父目录」分支 —— 父路径是普通文件正是
    // 验收 41 的注入场景）。两者都交给下方 mkdirSync 真正失败时归因。
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return fail({ code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
        message: `无法访问 ${path}：${e instanceof Error ? e.message : String(e)}`,
        hint: '请检查路径权限（父目录无执行权限/链接循环/路径过长都会导致无法访问）' })
    }
  }
  if (st !== undefined && st.isFile() === false && st.isDirectory() === true) {
    // ⚠️ 两处「非普通文件」文案走 `store-precheck.ts` 的 `nonRegularFileHint`（2026-10-31
    // 单一实现点）——此前 init/status 与 db/sync 各写各的，`!isFile()` 这个判据
    // 覆盖了目录 / FIFO / 设备 / 套接字 四种成因，而 status 只按「目录」写死文案，
    // 对 FIFO 说出「你传了个目录」（假话）。init 的结构不并入共享实现（它的
    // lstat/符号链接拒绝/建父目录是写路径特有），但这段文案与 status/db/sync 同源。
    return fail({ code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: `不是普通文件：${path}`, hint: nonRegularFileHint(true) })
  }
  if (st !== undefined && st.isFile() === false && st.isSymbolicLink() === false && st.isDirectory() === false) {
    // 其它特殊文件（设备/套接字等）同样拒绝
    return fail({ code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: `不是普通文件：${path}`, hint: nonRegularFileHint(false) })
  }
  if (st !== undefined && st.isSymbolicLink() === true) {
    // ⚠️ 这条检查**不是安全边界**（历史审查 PR#4「Symlink checks can be bypassed」复核）：
    // `lstat` 与随后 DuckDB 的 `create` 之间仍有 TOCTOU 窗口，能把路径换成链接的进程
    // 同样能直接改写库里内容 —— 那已经是"同一用户权限下的任意文件写"，不是本 CLI 能靠
    // 一次 lstat 拦住的威胁。DuckDB 的打开接口没有 `O_NOFOLLOW` 之类的入口，所以这里
    // 只做**防误用**（用户/脚本把 --db 指到链接上时立刻说清楚），并在测试里钉住拒绝行为
    // （tests/commands/store.test.ts 的「--db 是符号链接」用例）。不要把它当成安全承诺写进
    // 文档；真要防篡改，正确做法是给库文件与父目录设权限（0600/0700）。
    return fail({ code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: `目标是符号链接：${path}`, hint: '--db 目标是符号链接，请给出真实路径' })
  }
  // 父目录不存在 → mkdirSync(recursive)；失败 → 退出码 1、message 含路径与底层原因
  const parent = dirname(path)
  try { mkdirSync(parent, { recursive: true }) } catch (e) {
    // ⚠️ message 同时含父目录与目标库完整路径（测试为权威的偏离声明：brief 原文
    // 只含 parent，但验收 41 断言 message 含完整 --db 路径 —— Agent 拿到错误要能
    // 对回自己传的参数）。
    return fail({ code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: `无法创建父目录 ${parent}（目标文件 ${path}）：${e instanceof Error ? e.message : String(e)}`,
      hint: '请检查父目录权限，或用 --db 换一个可写的路径' })
  }
  // ⚠️ 魔数在偏移 8（前 8 字节是块校验和）——不自写魔数检查，交给 DuckDB 打开时校验：
  // 非 DuckDB 文件打开即抛 "not a valid DuckDB database"，由 thrownToExit 映射。
  return null
}

export async function storeCommand(argv: string[]): Promise<number> {
  setPretty(false) // G1：每条命令入口重置输出格式 —— 同一进程内多次 run（测试）不残留上一条命令的开关。
  const [sub, ...rest] = argv
  // ⚠️ 无子命令 = 用法错误（退 2 + stdout JSON），**不是**裸文本帮助（2026-11-07 审查）：
  // 此前它和 `--help` 共用一个分支，把 USAGE 写进 stdout 并退 0 —— 而顶层 `run()`、
  // `api` / `auth` / `query` / `skill` 五个命令族对同一形态都给 usageFail（退 2 + JSON）。
  // `cli.ts` 的 USAGE 还明写「`--help` 是**唯一**以裸文本输出的情形」，README 则承诺
  // 「Agent 靠退出码和 stdout 的 JSON 做决定」—— 裸文本让 `qiyu store | jq` 直接 parse error。
  // 原始裁决见计划 2026-09-30 §无参数分支：「无参数是用法错误，不是『用户请求帮助』」。
  if (sub === undefined) {
    return usageFail(`用法：qiyu store <init|status> [参数]（\`qiyu store --help\` 查看全部）`,
      '可用子命令：init、status')
  }
  if (sub === '--help' || sub === '-h') {
    // --help 不吞**未知**参数；已知 flag 与子命令名/取值一律放行（2026-11-06 审查：
    // `store status --db /tmp/x --help` 此前被 `GLOBAL_FLAG_NAMES` 判成「未知参数」退 2）。
    const problem = helpArgsError(rest, STORE_SPECS.flatMap((sp) => sp.flags), '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(USAGE)
    return 0
  }
  if (sub !== 'init' && sub !== 'status') {
    // store 级：--pretty 是合法**输出开关**，但它必须写在具体子命令之后（`store init --pretty`）。
    // 写在这里时没有任何子命令可修饰 —— 给出正确写法，而不是说成"未知子命令"（B 惯例）。
    if (sub === '--pretty') {
      const problem = helpArgsError(rest, STORE_SPECS.flatMap((sp) => sp.flags))
      if (problem !== undefined) return usageFail(`${problem}。--pretty 不接受额外参数`)
      const badPos = prettyPositionalProblem(rest, STORE_SPECS)
      if (badPos !== undefined) return usageFail(badPos)
      if (rest.includes('--help') || rest.includes('-h')) {
        process.stdout.write(USAGE)
        return 0
      }
      // ⚠️ 位置参数一律按「顺序写反」引导（2026-11-07 审查）—— 见 db.ts 同款注释。
      return usageFail(prettyAfterSubcommand('store'))
    }
    return usageFail(`未知子命令：${sub}\n可用子命令：init、status`)
  }
  // 子命令级：**先 parseStoreFlags**（消费带值 flag 的值位置），再判未知参数（spec §7.3/验收 46）。
  // ⚠️ 次序不能反：若先过滤「未知 token」再 parseStoreFlags，`store init --db <path>` 的
  // --db 及其值会被当未知参数误拒（v1 计划的实测缺陷，D/F 组独立发现）。
  if (rest.includes('--help') || rest.includes('-h')) {
    const problem = helpArgsError(rest, STORE_SPECS.flatMap((sp) => sp.flags))
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(USAGE)
    return 0
  }
  // G1：--pretty 已实现 —— 命令行合法即开启缩进输出（原拒绝点）。
  if (rest.includes('--pretty')) setPretty(true)

  let flags
  try { flags = parseStoreFlags(rest) } catch (e) { return usageFail(sanitizeControlChars((e as Error).message)) }
  // parseStoreFlags 之后剩下的 rest 才是真正的未知参数（带值 flag 的值位已被消费）
  if (flags.rest.length > 0) return usageFail(`未知参数：${describeArgs(flags.rest)}`)

  let resolved
  try {
    resolved = resolveStoreConfig({ flags: { db: flags.db, profile: flags.profile, backend: flags.backend },
      env: currentStoreEnv() })
    // ⚠️ failFromTagged（不是 usageFail）：配置层会抛带 `kind: config_insecure` 的错误
    // （含凭证且权限过宽 —— 退出码 1、只能由人 chmod）。包成 usageFail 会把它降级成
    // 「改参数重来」退出码 2 并丢掉 hint，与 auth/api 那条路径的说法相反。
  } catch (e) { return failFromTagged(e) }

  const { config, configPath, configExists, profileFlag, backendFlag } = resolved

  if (sub === 'init') {
    // ⚠️ postgres / mysql 的 path 是连接串，**不是文件**：文件前置检查必须整体跳过。
    // 此前按 isPostgresUri 判：postgres 修过（2026-12-04 实测 `mkdirSync(dirname(URI))`
    // 会在 cwd 建出目录名含明文密码的 `postgres:/…`），但 mysql 漏了同一判据 ——
    // 2026-12-06 Codex 评审抓出 `mysql:` 目录真的被集成测试建出来。判据必须问
    // 「是不是任一 SQL 连接串」（isSqlUri），新增后端 scheme 时只改 db-uri.ts 一处。
    if (!isSqlUri(config.path)) {
      const blocked = fileStoreInitPrecheck(config.path)
      if (blocked !== null) return blocked
    }
    let store
    try {
      store = await openStore(config, 'rw')
    } catch (e) { return thrownToExit(e, profileFlag, backendFlag, config.path) }
    try {
      await store.init()
      // ⚠️ 同一份对象清单给出 names 与 nonBase（Codex recheck27 独立评审 F1 / Orca P2-2 /
      // 《独立审查#1》P2-3）：此前 `all = await store.tables()`（写路径清单：PG/MySQL/SQLite
      // 按类型过滤、DuckDB 不过滤）与 `nonBase = nonBaseObjects(queryObjectKinds(...))`
      // 是**两份口径不同**的名单 —— 一条与声明表同名的 view 会被同时报成「声明有而库中无」
      // 与「库中有同名对象但不是基表」（同一份输出互相矛盾，前一条还附「删库重建」建议），
      // 且 PG/MySQL/SQLite 的结论与 DuckDB、与 `db tables` 都不同。现在两半出自同一次
      // `queryObjectKinds`（与 `db tables` 同口径：含 view 等非基表对象）。
      // 名字归位按后端口径（`declaredNameUnder`：DuckDB/SQLite 折大小写，PG/MySQL(lctn=0)
      // 只认精确拼写 —— Codex recheck27 F6）。
      const kindRows = await queryObjectKinds(store, config.backend)
      const exact = await exactNamesOfStore(store, config.backend)
      // 排序：对象清单 SQL 不保证顺序（此前 `store.tables()` 内部 `.sort()`），输出必须稳定。
      const all = kindRows.map((r) => String(r.table_name)).map((n) => declaredNameUnder(exact, n)).sort()
      const sv = await store.query('SELECT COALESCE(MAX(version),0) AS v FROM schema_version')
      const declaredNames = TABLES.map((t) => t.name)
      const nonBase = nonBaseObjects(kindRows)
      const svOut = schemaVersionNumber(sv.rows[0]?.v)
      const warnings = [
        ...(storeTablesWarnings(all, config.path, profileFlag, backendFlag, exact) ?? []),
        ...(nonBaseTablesWarning(nonBase, exact) ?? []),
        ...(svOut.warning !== undefined ? [svOut.warning] : []),
      ]
      return ok({ path: redactConnString(config.path), backend: config.backend, config_path: configPath,
        config_exists: configExists,
        schema_version: svOut.value,
        tables: all.filter((n) => declaredNames.some((d) => sameNameUnder(exact, d, n))
          && !nonBase.some((o) => sameNameUnder(exact, n, o.name))) },
      warnings.length === 0
        ? { field_notes: storeFieldNotes() }
        : { field_notes: storeFieldNotes(), warnings })
    } catch (e) { return thrownToExit(e, profileFlag, backendFlag, config.path) } finally { await store.close() }
  }

  // status
  // 库前置检查（ENOENT / 权限 / 非普通文件）走 `store-precheck.ts` 的 `statGuard`
  // ——**唯一实现点**（2026-10-31 收敛）。此前这里自己写了一份，与 db/sync 那两份
  // already 漂移出两种说法：本文件的权限 hint 写「status 是只读命令」、非普通文件写
  // 「指向的是目录」（对 FIFO/设备是假话）；db/sync 写「只读命令」「不是普通文件」。
  // ⚠️ 「不存在」成因的裁定保留在此（不进共享实现）：D 交付后本 hint **不改指**
  // `qiyu sync run`（设计稿 §9.5 的「D 交付后改指 sync run」不再采纳）——「初始化存储」
  // 的最小命令是 store init，且 sync status/verify 是只读命令，指它们跑一次写操作并非必要。
  // 同步侧（sync status/verify/install、sync run 的 storeInitFail）与 C1 同口径。
  const guarded = statGuard(config.path, profileFlag, backendFlag)
  if (guarded !== null) return guarded
  let store
  try { store = await openStore(config, 'ro') } catch (e) { return thrownToExit(e, profileFlag, backendFlag, config.path) }
  try {
    // ⚠️ 一条命令只读**一份**对象清单（Codex recheck27 独立评审 F1 / Orca P2-2）：
    // 此前 `names = await store.tables()`（写路径：PG/MySQL/SQLite 按类型过滤）与
    // `nonBase = nonBaseObjects(queryObjectKinds(...))`（读路径：不过滤）口径不同 ——
    // 一条与声明表同名的 view 被同时报成「声明有而库中无」+「同名对象不是基表」
    // （互相矛盾），PG/MySQL/SQLite 还漏报「库中有而声明无」，与 `db tables` 结论不同。
    // 现在两半出自同一次 `queryObjectKinds`（与 `db tables` 同口径）。
    const kindRows = await queryObjectKinds(store, config.backend)
    const exact = await exactNamesOfStore(store, config.backend)
    const names = kindRows.map((r) => String(r.table_name)).map((n) => declaredNameUnder(exact, n)).sort()
    const nonBase = nonBaseObjects(kindRows)
    // ⚠️ 精确拼写优先（Codex recheck27 F2）：库里同时有 `schema_version` 与 `SCHEMA_VERSION`
    // 时旧写法（无序 find + 折叠匹配）可能选中变体，把 schema_version 报成 0 或拒绝合法库。
    const svKind = findSchemaVersionKind(objectKinds(kindRows), exact)
    // ⚠️ 成因分形（他人库不引导向 init）在共享实现里，口径与 db/sync 逐字一致。
    // ⚠️ 表名不是身份证明（2026-11-07 审查实测）：他人工具的 schema_version 无 version 列时，
    // 旧判据放行，下面的 MAX(version) 抛 Binder Error 落 internal「备份重建」—— 假归因。
    // 列名按**实际对象名**查（Codex recheck27 F3）：PG/MySQL 的 information_schema 比较
    // 大小写敏感，固定字面量会把列清单查成空、把成因说成「缺 version 列」。
    const versionColumns = svKind !== undefined
      ? await querySchemaVersionColumns(store, config.backend, svKind.name)
      : undefined
    const missing = schemaVersionMissing(config.path, names, versionColumns, profileFlag, backendFlag,
      exact)
    if (missing !== null) return fail(missing)
    const tables: Array<{ name: string; rows: number }> = []
    // ⚠️ 只能对**声明表**（`TABLES`）做 COUNT（2026-11-01 实测修）：`store.count()` 内部
    // 走 `assertTable`，库里有未声明的表（旧版 CLI 或其它工具建的）时抛 `usage`
    // （`未知表：xxx`，退出码 2）—— 于是 `store status` 在**库恰好有漂移时整条命令失败**，
    // 连 `schema_version` 都拿不到，而 `db tables` 对同一状态只是把它列进 warnings
    //（README 与 `db tables` 都明确把「库中有而声明无」当作**要警告、不失败**的漂移）。
    // `names` 来自全库对象清单（含未声明对象），因此必须按声明集过滤后再 COUNT；
    // 未声明的名字进 warnings（不得静默 —— 与 `db tables` 同口径，README 承诺要报警）。
    const undeclared = new Set(undeclaredTables(names, exact))
    // ⚠️ 只数**基表**（2026-11-14，历史审查 PR#4 复核）：对象清单把 view 也算作对象，
    // 同名 view 会让 COUNT 执行它的本体（实测 `read_csv_auto` 的 view → IO Error →
    // status 整条退出 1，而「库有漂移只警告」是本命令的承诺）。view/macro 与未声明对象
    // 一样进 warnings、不进 tables。
    // ⚠️ 比对走 `sameNameUnder`（按后端口径）：DuckDB 上一条 `"TICKETS"` view 会被
    // `"tickets"` 解析到并被执行（大小写不敏感）；PG/MySQL(lctn=0) 上变体名是另一个对象。
    for (const n of names) {
      if (undeclared.has(n) || nonBase.some((x) => sameNameUnder(exact, n, x.name))) continue
      // ⚠️ 基表的 COUNT 失败**不**降级成警告（Codex PR#74 第三轮 P1）：view 已在上面按类型
      // 排除，所以走到这里的都是基表，数不出来就是真错（磁盘 I/O、库损坏、并发删表）——
      // 按 spec §8.2「DuckDB 执行期错误 → internal / 退出码 1」如实失败。
      // 把这类错误说成 warning + 退出码 0，Agent 会以为拿到的 tables 是完整的。
      tables.push({ name: n, rows: await store.count(n) })
    }
    // ⚠️ `schema_version` 自己是 view 时**不许求值**（CodeRabbit PR#74）：列检查（version 列存在）
    // 会放行，这条 MAX(version) 仍会把 view 本体执行一遍 —— 一个 `CAST('x' AS INTEGER)` 就能
    // 让整条 status 退出 1，把「库有漂移只警告」的承诺打穿。按缺失读，交给 warnings 点名。
    const sv = svKind === undefined || !isBaseTable(svKind)
      ? { rows: [{ v: 0 }] }
      : await store.query('SELECT COALESCE(MAX(version),0) AS v FROM schema_version')
    // ⚠️ 两半漂移都进 warnings，**唯一渲染点**在 `storeTablesWarnings`（2026-11-02 实测修）：
    // 此前这里只算「库中有而声明无」，声明表被删时 tables 少了几张却零 warnings ——
    // 同一库上 `db tables` 会警告、`store status` 报 ok 且干净，README 又教 Agent
    // 「数量不等时先读 warnings」，于是 Agent 读到空 warnings 反而确认了「没事」。
    const svOut = schemaVersionNumber(sv.rows[0]?.v)
    const warnings = storeTablesWarnings(names, config.path, profileFlag, backendFlag, exact)
    const allWarnings = [
      ...(warnings ?? []),
      ...(nonBaseTablesWarning(nonBase, exact) ?? []),
      ...(svOut.warning !== undefined ? [svOut.warning] : []),
    ]
    return ok({ path: redactConnString(config.path), backend: config.backend, config_path: configPath,
      config_exists: configExists,
      schema_version: svOut.value, tables },
    allWarnings.length === 0
      ? { field_notes: storeFieldNotes() }
      : { field_notes: storeFieldNotes(), warnings: allWarnings })
  } catch (e) { return thrownToExit(e, profileFlag, backendFlag, config.path) } finally { await store.close() }
}

