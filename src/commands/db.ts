// src/commands/db.ts —— E 组查询命令骨架；Task 6：`db tables`（spec §8.1），
// Task 7：`db describe`（spec §8.2）。
//
// 形态沿 store.ts / sync.ts：parseStoreFlags（值位守卫）→ usageFail/fail 双通道 →
// 查询层统一错误出口 thrownToQueryExit。
//
// 三条硬约束：
//   · 所有查询走 `query/sandbox.ts` 的三层只读沙箱（spec §5.1）——本文件不直接
//     触碰 DuckDB 驱动（驱动包名字面量禁止出现在 src/commands/，layering 红线）；
//   · `db tables` 的清单以 `TABLES` 为权威（spec §8.1）：声明有而库中无的表**不出现**
//     在 `data.tables`（`rows` 恒为真实 COUNT，不编造），与「库中有而声明无」一样
//     只进 `meta.warnings`（controller 裁决 R4）；
//   · `time_range` 的 min/max **所有 kind** 都经 `msToShanghaiIso` 输出 `+08:00`
//     形态（裁决 R1）：iso-day/iso-instant 的 MIN/MAX 是 ISO 字符串，epoch-ms 是
//     数字字符串（BIGINT 经 JSON 层），三者统一为同一形态。
//   · `db describe` 的列清单同样以 `TABLES` 为权威；声明有而库中无的表**仍输出声明
//     元数据**（`row_count`/`time_range` 为 null + warning，裁决 R5）——Agent 需要知道
//     该表应该有什么列，以便核对列漂移。缺表的成因不是「未同步或未建库」（实测两个都
//     到不了该分支），唯一口径见 `missingTableCauses()`。
import { resolveStoreConfig, currentStoreEnv } from '../store/config.js'
import { openSandbox, withTimeoutHint } from '../query/sandbox.js'
import { assertReadPathBackend, type ReadPathPurpose } from '../store/capabilities.js'
import type { SandboxSession } from '../query/sandbox.js'
import { timeShapeClauses } from '../query/time-shape.js'
import {
  SCHEMA_VERSION_COLUMNS_SQL, statGuard, schemaVersionMissing, storeTablesWarnings,
  OBJECT_KINDS_SQL, nonBaseTables, nonBaseTablesWarning, sameObjectName, catalogRows,
} from './store-precheck.js'
import { suggestNames, thrownToQueryExit, missingTableCauses } from '../query/errors.js'
import { TABLES, tableByName } from '../store/schema.js'
import type { ColumnDef, TableDef, TimeColumnKind } from '../store/schema.js'
import type { StoreConfig } from '../store/types.js'
import { msToShanghaiIso, MAX_SHANGHAI_SAFE_MS } from '../core/time.js'
import {
  ok, fail, usageFail, failFromTagged, sanitizeControlChars, describeArgs, setPretty,
  dbTablesCommand, querySqlCommand, SQL_ARG_REPLACE_NOTE, metadataTimeoutHint,
  storeLocationFromFlags, storeLocationOf,
} from '../output.js'
import type { StoreLocation } from '../output.js'
import { DB_PATH_HELP, parseStoreFlags } from './store-flags.js'
import { describeFieldNotes, tablesFieldNotes } from './db-notes.js'
import type { StoreFlags } from './store-flags.js'
import { GLOBAL_FLAGS, helpArgsError, prettyAfterSubcommand, prettyPositionalProblem, REJECTED_FLAGS, STORE_FLAGS } from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'

/**
 * 命令契约（F 组 D4）：`skill check` 据此判断 skill 正文里的 `qiyu db …` 是否真的存在。
 * `flags` 是**完整接受集**（含全局 flag）；`rejected` 直接取 `REJECTED_FLAGS`（当前为空 ——
 * `--pretty` 自 2026-10-24 G1 起已实现，不再是 rejected，见 `spec-types.ts` 顶部）。
 * 值位解析走共享的 `parseStoreFlags`（它从 `STORE_FLAGS` 派生接受集），与这里同源。
 */
export const DB_SPECS: CommandSpec[] = [
  {
    path: ['db', 'tables'],
    flags: [...GLOBAL_FLAGS, ...STORE_FLAGS],
    positionals: [],
    rejected: REJECTED_FLAGS,
  },
  {
    path: ['db', 'describe'],
    flags: [...GLOBAL_FLAGS, ...STORE_FLAGS],
    positionals: [{ name: '表', domain: 'tables' }],
    rejected: REJECTED_FLAGS,
  },
]

const USAGE = `用法：qiyu db <子命令> [参数]

子命令：
  db tables [--db <path>] [--profile <name>] [--backend <name>]
                           列出库中全部表：行数、粒度、时间范围、PII 列
  db describe <表> [--db <path>] [--profile <name>] [--backend <name>]
                           查看单表列定义

存储定位：--db / --profile / --backend（store 命令同族）。
${DB_PATH_HELP}
`

// ⚠️ 运行时的「已知 token 集」现在**每个子命令各自取自己的完整接受集**（2026-11-06 审查）：
// 只放全局 flag 会把合法业务 flag 判成「未知参数」——`db describe tickets --help` 退 2、
// 而 `api list --all --help` 退 0，同一 CLI 两套答案；`skill check` 按 spec 又判它合法。
// 见 `spec-types.ts` 的 `helpArgsError`。
const acceptSet = (sub: string): readonly FlagSpec[] =>
  DB_SPECS.find((sp) => sp.path[1] === sub)?.flags ?? GLOBAL_FLAGS

/** PII 提示（设计稿 §6.5 要求 `db tables` / `db describe` 必须携带）。 */
const PII_NOTICE = '本数据库包含客户 PII；不要将其写入日志或对外报表'

/**
 * 只读命令的库前置检查 → 见 `commands/store-precheck.ts` 的 `statGuard`
 * （**唯一实现点**：本轮把它从本文件的私有函数收敛过去，此前 db/sync/store 三份拷贝
 * 已经漂移 —— 同一成因在不同命令上给出互相矛盾、乃至事实错误的 hint）。
 * 本文件不再自带一份；E 族四命令统一经 `openGuardedSession` 走它。
 */
export { statGuard } from './store-precheck.js'

/** 表的 PII 列名（`sensitive: true`，保持声明顺序）——`TABLES` 是唯一权威。 */
function piiColumnsOf(t: TableDef): string[] {
  return t.columns.filter((c) => c.sensitive === true).map((c) => c.name)
}

/**
 * 时间列的**约定形态**（可注入 SQL 片段，`timeRangeOf` 与 `dirtyTimeValues` 共用同一份
 * ——两处口径一旦分叉，就会出现「算极值时排除、计数时不排除」这种自相矛盾的状态）。
 *
 * 实现与 `query/table-query.ts` 共用 `query/time-shape.ts` 的同一函数 —— 口径由构造保证，
 * 不再靠「逐字一致」的注释与字符串相等测试（同一条 README 承诺：「脏值不进 time_range」；
 * 两处分叉的话，同一条脏库会在 `db tables` 被排除、在 `query --table` 被当成覆盖范围）。
 * 具体判据与实测约束（F3/F5/gap 2）见该模块头注释。
 *
 * 两端都锚定（CodeRabbit 终审 minor）：只锚开头会放过 `'2026-10-12garbage'`（它字典序上
 * `g` > `T`，反而赢下 MAX）与只有日期的 `'2026-10-13'`（`msToShanghaiIso` 按 UTC 解析，
 * 输出偏 8 小时）。形态与写路径逐字对应：
 *   · iso-day：`shanghaiDayIso` → `YYYY-MM-DDT16:00:00.000Z`（上海日零点的 UTC 形态）；
 *   · iso-instant：`new Date(ms).toISOString()` → `YYYY-MM-DDTHH:MM:SS.mmmZ`。
 * 兼容旧值：允许省略毫秒（`.000` 之外的零毫秒形态在库里也存在）。
 */
function shapeSqlOf(kind: TimeColumnKind, col: string): string[] {
  return timeShapeClauses(kind, col)
}

/**
 * 单表时间范围（spec §8.1 / §四）。
 * iso-day / iso-instant：列是 ISO 字符串 → 先按约定形态过滤（见下）再 MIN/MAX；
 * epoch-ms：列是数字字符串 → 先 TRY_CAST 成 BIGINT 再取极值（非数字值不炸、按 NULL 跳过）。
 * 空表（或全 NULL）→ null；非空则两端都过 `msToShanghaiIso`（裁决 R1）。
 *
 * ⚠️ ISO 形态过滤（正确性 P1）：脏值（`not-a-date`）会在 VARCHAR 上**赢下** MIN/MAX
 * （字典序上 `n` > `2`），而 `msToShanghaiIso` 对解析不了的值原样回显 —— 于是
 * `time_range.max` 输出一个根本不是时间的字符串。契约要求它是上海 ISO，所以先按
 * 约定形态筛（见 `shapeSqlOf`），脏值不进极值；数量由 `dirtyTimeValues` 单独查，
 * 由调用方进 warnings（不得静默 —— 库漂移/坏数据是 README 承诺要报警的状态）。
 */
async function timeRangeOf(
  session: SandboxSession, t: TableDef,
): Promise<{ min: string; max: string } | null> {
  const tc = t.timeColumn
  if (tc === undefined) return null
  const col = `"${tc.name}"`
  // 形态判据只用于 MIN/MAX 的候选集，不改变列本身的语义（值仍是原样输出的）。
  // ⚠️ 用 `regexp_matches`，**不要**用 `~` 运算符：实测（DuckDB 1.5.6-r.1）`~` 对
  // `'2026-10-13T…' ~ '^2026'` 也返回 false —— 它不是正则匹配，会把所有行都滤掉。
  const shape = shapeSqlOf(tc.kind, col)
  // ⚠️ **三种形态一律按解析后的时刻取极值**（正确性审查 F1/F2）：iso-day 的无毫秒形态
  // `…T16:00:00Z` 在字典序上大于同刻的 `…T16:00:00.000Z`，iso-instant 的 `+08:00` 写法
  // 与 `Z` 写法字典序与时间序相反 —— `MIN/MAX(原始串)` 都会取错那一端。
  // `arg_min/arg_max(col, 时刻)` 按时刻排序、**返回原始字符串**（`msToShanghaiIso` 能
  // 解析全部写法）。epoch-ms 用 BIGINT 极值。
  const agg = tc.kind === 'epoch-ms'
    ? `MIN(TRY_CAST(${col} AS BIGINT)) AS mn, MAX(TRY_CAST(${col} AS BIGINT)) AS mx`
    : `arg_min(${col}, TRY_CAST(${col} AS TIMESTAMPTZ)) AS mn, `
      + `arg_max(${col}, TRY_CAST(${col} AS TIMESTAMPTZ)) AS mx`
  const where = ` WHERE ${shape.join(' AND ')}`
  const r = await session.run(`SELECT ${agg} FROM "${t.name}"${where}`)
  const row = r.rows[0] ?? {}
  if (row.mn === null || row.mn === undefined || row.mx === null || row.mx === undefined) return null
  return {
    min: msToShanghaiIso(row.mn as string | number),
    max: msToShanghaiIso(row.mx as string | number),
  }
}

/**
 * 时间列里不符合约定形态的非空值计数（正确性 P1）。
 * epoch-ms 用 `TRY_CAST` 判（非数字即脏）；iso 两形态用与 `timeRangeOf` 同一份形态。
 * 0 = 干净，不产生任何警告。
 */
async function dirtyTimeValues(
  session: SandboxSession, t: TableDef,
): Promise<number> {
  const tc = t.timeColumn
  if (tc === undefined) return 0
  const col = `"${tc.name}"`
  const shape = shapeSqlOf(tc.kind, col)
  // 脏值 = 非空且不满足全部形态条件。
  // ⚠️ 必须 COALESCE（CodeRabbit 复审 minor，实测）：epoch-ms 的非数字值让 `TRY_CAST`
  // 为 NULL，`NOT (NULL AND NULL)` 仍是 NULL → WHERE 把该行静默丢掉，脏值计数为 0、
  // 警告也不出现。COALESCE(…, false) 把「无法判定」归为「不符合」。
  const bad = `NOT COALESCE((${shape.join(' AND ')}), false)`
  const r = await session.run(
    `SELECT COUNT(*) AS n FROM "${t.name}" WHERE ${col} IS NOT NULL AND ${bad}`)
  return Number((r.rows[0] ?? {}).n)
}

/** 脏时间值的公共警告文案（tables 与 describe 同一句话）。 */
function dirtyTimeWarning(
  table: string, column: string, n: number, loc?: StoreLocation,
): string {
  return `表 ${table} 的时间列 ${column} 有 ${n} 个值不符合约定形态（已从 time_range 中排除）`
    + '——可能来自旧版 CLI、外部工具或库损坏；用 `' + querySqlCommand(loc)
    + '` 单独查看它们以确认成因（' + SQL_ARG_REPLACE_NOTE + '）'
}

/**
 * 打开「已通过前置检查」的只读沙箱会话（**E 族三个命令共用**）：
 * resolveStoreConfig → statGuard → openSandbox → `schema_version` 探测。
 *
 * 返回 `{ exit }` 表示前置检查已产出退出码（调用方直接返回它，不做任何清理）；
 * 返回 `{ session }` 时**所有权归调用方**，必须 `finally session.close()`。
 * ⚠️ `schema_version` 探测的失败/缺表分支在这里就把会话关掉——调用方拿不到
 * session，不能指望它的 finally。
 *
 * ⚠️ 落点就在本文件、由 db 导出给 query/stats（与 `statGuard` 同一放宽口径）：
 * 这三条命令的「库结构校验」必须逐字一致——探测口径（`table_schema='main'`）、
 * 文案与 hint 任何一处漂移都会让 Agent 在不同命令上得到互相矛盾的解释。
 * 此前 query/stats 各自内联了一份拷贝，已合并到此处（架构审查 Important #2）。
 */
export async function openGuardedSession(
  flags: StoreFlags,
  purpose: ReadPathPurpose,
  probeTimeoutHint?: (loc: StoreLocation) => string,
): Promise<{ session: SandboxSession; dbPath: string; profileFlag?: string; backendFlag?: string } | { exit: number }> {
  let config: StoreConfig
  let profileFlag: string | undefined
  let backendFlag: string | undefined
  try {
    const resolved = resolveStoreConfig({
      flags: { db: flags.db, profile: flags.profile, backend: flags.backend },
      env: currentStoreEnv(),
    })
    config = resolved.config
    profileFlag = resolved.profileFlag
    backendFlag = resolved.backendFlag
  } catch (e) {
    // ⚠️ failFromTagged（不是 usageFail）：配置层会抛带 `kind: config_insecure` 的错误
    // （含凭证且权限过宽 —— 退出码 1、只能由人 chmod）。包成 usageFail 会把它降级成
    // 「改参数重来」退出码 2 并丢掉 hint，与 auth/api 那条路径的说法相反。
    return { exit: failFromTagged(e) }
  }

  // C2-core 能力闸门（唯一实现点）：SQLite 后端上读路径在**触库前**拒绝（不 stat、不打开）。
  try {
    assertReadPathBackend(config, purpose)
  } catch (e) {
    return { exit: failFromTagged(e) }
  }

  const guarded = statGuard(config.path)
  if (guarded !== null) return { exit: guarded }

  let session: SandboxSession
  try {
    session = await openSandbox(config)
  } catch (e) { return { exit: thrownToQueryExit(e, TABLES, false, storeLocationOf(config.path, profileFlag, backendFlag)) } }
  // ⚠️ 这次探测同样会超时，而它的超时**先于**调用方的 `withTimeoutHint` 包装发生 ——
  // 不在这里注入的话，前置检查超时拿到的是 `query` 口径的「缩小时间范围或加过滤条件」，
  // 而 `db tables` / `db describe` / `stats fields` 根本没有这些参数（Codex 2026-11-05
  // 第四轮 P3 实测：同一命令在探测阶段与正式阶段给出互相矛盾的 hint）。
  // ⚠️ 但 hint 由**调用方**决定（CodeRabbit 2026-11-05 第六轮 minor）：`query` 也走本函数，
  // 它**有** --since/--limit/--timeout，探测超时沿用 `DEFAULT_TIMEOUT_HINT` 才对 ——
  // 无脑注入元数据口径，会让 `query` 探测超时时建议「改用 qiyu query --sql」这条它正在跑的路。
  const loc = storeLocationOf(config.path, profileFlag, backendFlag)
  const metaHint = probeTimeoutHint === undefined ? session : withTimeoutHint(session, probeTimeoutHint(loc))

  try {
    // 库结构校验（spec §十一「库不存在/缺表 → store_not_initialized、退出码 1」）。
    // 口径与实际表集查询一致：限定 table_schema='main'（别库同名表不算数）。
    // ⚠️ 成因分形与文案走 `store-precheck.ts` 的 `schemaVersionMissing`（**唯一实现点**，
    // 2026-10-31 收敛；此前 store/db/sync 三份已漂移出不同说法）。
    // ⚠️ 经 `catalogRows`（不是裸 `metaHint.run`）：目录超过沙箱缺省 1000 行时，那只是
    // **截断页**；被挤掉的对象仍存在，据此判定「缺表 / 他人库」就是假归因。该 SQL 无
    // `ORDER BY`，谁在首页不是契约。
    const tables = await catalogRows(metaHint,
      "SELECT table_name FROM information_schema.tables WHERE table_schema='main'")
    const names = tables.map((r) => String(r.table_name))
    // ⚠️ 表名不是身份证明（2026-11-07 审查实测）：别的工具也会建叫 schema_version 的表。
    // 只有该表在场时才补查列名 —— 零表/无该表时 `schemaVersionMissing` 不需要它。
    const versionColumns = names.some((n) => sameObjectName('schema_version', n))
      ? (await catalogRows(metaHint, SCHEMA_VERSION_COLUMNS_SQL)).map((r) => String(r.column_name))
      : undefined
    const missing = schemaVersionMissing(config.path, names, versionColumns)
    if (missing !== null) {
      await session.close()
      return { exit: fail(missing) }
    }
  } catch (e) {
    await session.close()
    return { exit: thrownToQueryExit(e, TABLES, false, storeLocationOf(config.path, profileFlag, backendFlag)) }
  }
  return {
    session, dbPath: config.path,
    ...(profileFlag !== undefined ? { profileFlag } : {}),
    ...(backendFlag !== undefined ? { backendFlag } : {}),
  }
}

async function dbTables(argv: string[]): Promise<number> {
  // 子命令级次序沿 store.ts：--help 分流 → --pretty 开启缩进（G1） → parseStoreFlags → 未知参数。
  if (argv.includes('--help') || argv.includes('-h')) {
    const problem = helpArgsError(argv, acceptSet('tables'))
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(USAGE)
    return 0
  }
  // G1：--pretty 已实现 —— 原拒绝点开启缩进输出（次序不变：help → 这里 → 值位解析）。
  if (argv.includes('--pretty')) setPretty(true)

  let flags: ReturnType<typeof parseStoreFlags>
  try { flags = parseStoreFlags(argv) } catch (e) { return usageFail(sanitizeControlChars((e as Error).message)) }
  if (flags.rest.length > 0) return usageFail(`未知参数：${describeArgs(flags.rest)}`)

  const opened = await openGuardedSession(flags, 'db', metadataTimeoutHint)
  if ('exit' in opened) return opened.exit
  // 超时 hint 换成元数据命令的说法（本命令没有可调过滤参数，query 那句对它是死路）。
  const session = withTimeoutHint(opened.session,
    metadataTimeoutHint(storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag)))

  try {
    // 实际表集 → 与声明比对（spec §8.1「声明与实况的差异不得静默」）。
    // ⚠️ 同时取**对象类型**（2026-11-14，PR #74 合并后自查）：`information_schema.tables` 把
    // view 也算作表，而下面按声明名逐表 `SELECT COUNT(*)` 会把同名 view 的本体当查询执行
    // （实测：view 底表被删 → `query_error`、退出码 2；store 连接封锁外部访问后
    // `read_csv_auto` 类 view 同样整条失败）。这与 `store status` 的口径必须一致：
    // 只数基表，非基表进 warnings（`nonBaseTablesWarning` 是唯一渲染点）。
    const actual = await catalogRows(session, OBJECT_KINDS_SQL)
    const actualNames = actual.map((r) => String(r.table_name))
    const nonBase = nonBaseTables(actual)
    // 声明名 → 库内实际名（DuckDB 标识符大小写不敏感，Codex PR#76：`"SCHEMA_VERSION"` 就是
    // `schema_version` 本身）。下面 COUNT 用声明的名字（解析器照样能解析到），只在映射处用。
    const actualNameOf = (declared: string): string | undefined =>
      actualNames.find((n) => sameObjectName(n, declared))
    const actualSet = new Set(actualNames.filter((n) => !nonBase.some((x) => sameObjectName(n, x))))
    // ⚠️ 两半漂移的 warning 走 `storeTablesWarnings`（**唯一渲染点**，2026-11-02 收敛）：
    // 此前本命令自己拼「声明有而库中无」+ `missingTableCauses`，而 `store status`/`init`
    // 只拼「库中有而声明无」—— 同一库两种漂移，两条命令各报一半，缺表那半在 store 上
    // 静默。这里与 store 现在共用同一个渲染器，`declaredMissing` 也不再单独算。
    const warnings = [
      ...(storeTablesWarnings(actualNames, opened.dbPath, opened.profileFlag, opened.backendFlag) ?? []),
      ...(nonBaseTablesWarning(nonBase) ?? []),
    ]

    // 实际列集一次查全库（25 次往返 → 1 次）：时间列被删的表不能让 timeRangeOf 的
    // `MIN("c")` 在 prepare 期抛 Binder Error 把整命令打成退出码 2（Task 7 审查
    // Important #1）——缺列降级为 time_range null + warning。
    const colRows = await catalogRows(session,
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='main'")
    const columnsOf = new Map<string, Set<string>>()
    for (const row of colRows) {
      const tableName = String(row.table_name)
      const columnName = String(row.column_name)
      const set = columnsOf.get(tableName)
      if (set === undefined) columnsOf.set(tableName, new Set([columnName]))
      else set.add(columnName)
    }
    // 声明表 → 库内该表**基表**的列集（2026-11-15）：同名 view 的列在这里**不算**该表的
    // 列 —— 否则一条列名恰好相同的 view 会让「缺列」warning 静默。取不到就返 undefined，
    // 由调用方跳过逐列核对（该名字已由 `nonBaseTablesWarning` 点名），不报假漂移。
    const baseColumnsOf = (declared: string): Set<string> | undefined => {
      const actual = actualNameOf(declared)
      if (actual === undefined || !actualSet.has(actual)) return undefined
      return columnsOf.get(actual)
    }

    // 逐表：行数 + 时间范围；清单与顺序以 TABLES 为权威（裁决 R4：缺表的表整条跳过）。
    const tables: Array<{
      name: string
      rows: number
      grain: string
      time_range: { min: string; max: string } | null
      pii_columns: string[]
    }> = []
    for (const t of TABLES) {
      const actualName = actualNameOf(t.name)
      if (actualName === undefined || !actualSet.has(actualName)) continue
      const r = await session.run(`SELECT COUNT(*) AS n FROM "${t.name}"`)
      // ⚠️ COUNT 是 BIGINT，经 getRowObjectsJson() 是**字符串** —— 必须 Number() 收敛。
      const rows = Number((r.rows[0] ?? {}).n)
      let timeRange: { min: string; max: string } | null = null
      const tc = t.timeColumn
      // 逐表列核对（审查 I-3）：README 承诺「缺表/缺列/多列逐条进 warnings，不静默」，
      // 而 describe 才有的逐列核对在 tables 清单里缺失就是静默漂移。列集已在上面
      // 一次查全库（columnsOf），这里只做集合差，不加往返。
      const declaredCols = new Set(t.columns.map((c) => c.name))
      const actualCols = baseColumnsOf(t.name) ?? new Set<string>()
      // 时间列缺了由下面那条专门警告说明（它还要解释 time_range 为何置 null），
      // 这里排除它，避免同一事实说两遍。
      const missingCols = [...declaredCols].filter((n) => !actualCols.has(n) && n !== t.timeColumn?.name)
      const extraCols = [...actualCols].filter((n) => !declaredCols.has(n)).sort()
      if (missingCols.length > 0 || extraCols.length > 0) {
        const parts: string[] = []
        if (extraCols.length > 0) parts.push(`多列 ${extraCols.join('、')}`)
        if (missingCols.length > 0) parts.push(`少列 ${missingCols.join('、')}`)
        warnings.push(`表 ${t.name} 实际${parts.join('、')}——可能来自旧版 CLI 或库损坏`)
      }
      if (tc !== undefined) {
        if (actualCols.has(tc.name)) {
          timeRange = await timeRangeOf(session, t)
          const dirty = await dirtyTimeValues(session, t)
          if (dirty > 0) warnings.push(
            dirtyTimeWarning(t.name, tc.name, dirty, storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag)))
        } else {
          warnings.push(`表 ${t.name} 缺少时间列 ${tc.name}（可能来自旧版 CLI 或库损坏），time_range 置 null`)
        }
      }
      tables.push({
        name: t.name,
        rows,
        grain: t.grain,
        time_range: timeRange,
        pii_columns: piiColumnsOf(t),
      })
    }

    return ok({ tables }, { notice: PII_NOTICE, warnings, field_notes: tablesFieldNotes() })
  } catch (e) {
    return thrownToQueryExit(e, TABLES, false, storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag))
  } finally {
    await session.close()
  }
}

/** 单列的对外形态（spec §8.2）：恰好七个键，缺省字段显式 `null`（`sensitive` 缺省 false）。 */
function describeColumn(c: ColumnDef): {
  name: string; type: string; nullable: boolean; sensitive: boolean
  unit: string | null; observed_enum: Array<string | number> | null; note: string | null
} {
  return {
    name: c.name,
    type: c.type,
    nullable: c.nullable,
    sensitive: c.sensitive ?? false,
    unit: c.unit ?? null,
    observed_enum: c.observed_enum ?? null,
    note: c.note ?? null,
  }
}

async function dbDescribe(argv: string[]): Promise<number> {
  // 子命令级次序沿 dbTables：--help 分流 → --pretty 开启缩进（G1） → parseStoreFlags → 位置参数。
  if (argv.includes('--help') || argv.includes('-h')) {
    const problem = helpArgsError(argv, acceptSet('describe'))
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(USAGE)
    return 0
  }
  // G1：--pretty 已实现 —— 原拒绝点开启缩进输出（次序不变：help → 这里 → 值位解析）。
  if (argv.includes('--pretty')) setPretty(true)

  let flags: ReturnType<typeof parseStoreFlags>
  try { flags = parseStoreFlags(argv) } catch (e) { return usageFail(sanitizeControlChars((e as Error).message)) }

  // 未知 flag（`--bogus`）会落进 rest —— 先按 `-` 前缀挑出来，避免被当成表名。
  const flagish = flags.rest.filter((a) => a.startsWith('-'))
  if (flagish.length > 0) return usageFail(`未知参数：${describeArgs(flagish)}`)
  if (flags.rest.length === 0) {
    return usageFail(`缺少表名：请给 db describe <表>\n可用表：${TABLES.map((t) => t.name).join('、')}`)
  }
  if (flags.rest.length > 1) return usageFail(`未知参数：${describeArgs(flags.rest.slice(1))}`)

  // spec §8.2「未知 → usage + 候选」：闭集校验先于一切 I/O（不打开库就知道表名拼错）。
  // 候选来自 `TABLES`（前缀/编辑距离，大小写不敏感），不裸透 DuckDB 英文原文。
  const name = sanitizeControlChars(flags.rest[0])
  const table = tableByName(name)
  if (table === undefined) {
    const candidates = suggestNames(name, TABLES.map((t) => t.name))
    return usageFail(`未知表：${describeArgs([name])}`,
      candidates.length > 0
        ? `候选：${candidates.join('、')}`
        : '用 `' + dbTablesCommand(storeLocationFromFlags(flags)) + '` 查看可用表')
  }

  const opened = await openGuardedSession(flags, 'db', metadataTimeoutHint)
  if ('exit' in opened) return opened.exit
  // 超时 hint 换成元数据命令的说法（本命令没有可调过滤参数，query 那句对它是死路）。
  const session = withTimeoutHint(opened.session,
    metadataTimeoutHint(storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag)))

  try {
    const warnings: string[] = []
    // ⚠️ 与 `db tables` / `store status` 同口径（2026-11-15）：同名对象不是基表（view 等）就
    // **不执行它** —— 只出声明元数据、由 warnings 点名。此前只看表名在不在，一条底表已删的
    // `daily_overview` view 会让 `COUNT(*)` 执行 view → Catalog Error → 整条命令退出 2，
    // 报文还把 view 定义里的底表名说成「表不存在」。
    const kinds = await catalogRows(session, OBJECT_KINDS_SQL)
    const present = kinds.some((r) => sameObjectName(String(r.table_name), table.name))
    const isNonBase = nonBaseTables(kinds).some((n) => sameObjectName(table.name, n))
    if (isNonBase) {
      warnings.push(`表 ${table.name} 在库中不是基表（view 等），本命令未执行它：以下为声明元数据`
        + '（row_count/time_range 无法得知，置 null）。用 `'
        + dbTablesCommand(storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag))
        + '` 确认该名字实际是什么对象')
    }

    let rowCount: number | null = null
    let timeRange: { min: string; max: string } | null = null

    if (!present) {
      // R5：声明有但库中无 → 仍输出声明元数据，不报错（Agent 需要知道该表「应该」有什么列，
      // 才能核对是不是列漂移）。此时 row_count/time_range 无从得知，置 null。
      // ⚠️ 成因文案**不得**再写「未同步或未建库」（2026-10-29 实测修正，两个成因都到不了
      // 这个分支：未同步的库 25 张声明表全在、库文件缺失/零表早在 openGuardedSession 里
      // 报 store_not_initialized）。与 db tables/query/stats 共用 missingTableCauses()。
      warnings.push(`表 ${table.name} 在库中不存在（声明有而库中无）；以下为声明元数据`
        + '（row_count/time_range 无法得知，置 null）。' + missingTableCauses(opened.dbPath, opened.profileFlag, opened.backendFlag))
    } else if (isNonBase) {
      // 上面已点名、row_count/time_range 保持 null —— 只出声明元数据
    } else {
      const r = await session.run(`SELECT COUNT(*) AS n FROM "${table.name}"`)
      // ⚠️ COUNT 是 BIGINT，经 getRowObjectsJson() 是**字符串** —— 必须 Number() 收敛。
      rowCount = Number((r.rows[0] ?? {}).n)

      // 实际列集核对（spec §8.2「声明与实况的差异不得静默」）。
      // ⚠️ 必须**先于** timeRangeOf：声明的时间列若已被删，`MIN("c")` 会在 prepare 期
      // 抛 Binder Error 把整命令打成退出码 2，row_count/columns/pii_columns 全丢——
      // 而「时间列被删」只是「列集不一致」的子集，应降级为 warning + time_range null。
      const actual = (await catalogRows(session,
        `SELECT column_name FROM information_schema.columns WHERE table_schema='main' AND table_name='${table.name}'`))
        .map((row) => String(row.column_name))
      const actualSet = new Set(actual)
      const declaredSet = new Set(table.columns.map((c) => c.name))
      const missing = table.columns.map((c) => c.name).filter((n) => !actualSet.has(n))
      const extra = actual.filter((n) => !declaredSet.has(n)).sort()

      const tc = table.timeColumn
      if (tc !== undefined && actualSet.has(tc.name)) {
        timeRange = await timeRangeOf(session, table)
        const dirty = await dirtyTimeValues(session, table)
        if (dirty > 0) warnings.push(
          dirtyTimeWarning(table.name, tc.name, dirty, storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag)))
      }
      // tc 缺失时 timeRange 保持 null；下面的「少列」warning 已点名该时间列。

      if (missing.length > 0 || extra.length > 0) {
        const parts: string[] = []
        if (extra.length > 0) parts.push(`多列 ${extra.join('、')}`)
        if (missing.length > 0) parts.push(`少列 ${missing.join('、')}`)
        warnings.push(`表 ${table.name} 实际${parts.join('、')}——可能来自旧版 CLI 或库损坏`)
      }
    }

    return ok({
      table: table.name,
      grain: table.grain,
      primary_key: table.primaryKey,
      // 无时间列 → null（不编造）；有则只出 name/kind 两个键。
      time_column: table.timeColumn === undefined
        ? null : { name: table.timeColumn.name, kind: table.timeColumn.kind },
      row_count: rowCount,
      time_range: timeRange,
      columns: table.columns.map(describeColumn),
      pii_columns: piiColumnsOf(table),
    }, { notice: PII_NOTICE, warnings, field_notes: describeFieldNotes() })
  } catch (e) {
    return thrownToQueryExit(e, TABLES, false, storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag))
  } finally {
    await session.close()
  }
}

export async function dbCommand(argv: string[]): Promise<number> {
  setPretty(false) // G1：每条命令入口重置输出格式 —— 同一进程内多次 run（测试）不残留上一条命令的开关。
  const [sub, ...rest] = argv
  // ⚠️ 无子命令 = 用法错误（退 2 + JSON）—— 见 store.ts 同款注释（2026-11-07 审查）。
  if (sub === undefined) {
    return usageFail(`用法：qiyu db <tables|describe> [参数]（\`qiyu db --help\` 查看全部）`,
      '可用子命令：tables、describe')
  }
  if (sub === '--help' || sub === '-h') {
    // --help 不吞未知参数；已知 flag 与非 flag token（子命令名、取值）一律放行
    //（`db --help describe --db /tmp/x` 是 Agent 的常见写法，此前会退 2）。
    const problem = helpArgsError(rest, DB_SPECS.flatMap((sp) => sp.flags), '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(USAGE)
    return 0
  }
  // G1：--pretty 是输出开关，必须写在具体子命令之后（`db tables --pretty`）。
  if (sub === '--pretty') {
    const problem = helpArgsError(rest, DB_SPECS.flatMap((sp) => sp.flags))
    if (problem !== undefined) return usageFail(`${problem}。--pretty 不接受额外参数`)
    const badPos = prettyPositionalProblem(rest, DB_SPECS)
    if (badPos !== undefined) return usageFail(badPos)
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(USAGE)
      return 0
    }
    // ⚠️ 位置参数一律按「顺序写反」引导（2026-11-07 审查）：此前把子命令名当
    // 「未知参数」报出（`db --pretty tables` → 「未知参数：tables」），而 `tables`
    // 是本命令**已知**的子命令；同一写法在 stats 上给的是「必须写在子命令之后」。
    // 五个命令族各写一份，答案还互相矛盾 —— 判据收敛到 `prettyAfterSubcommand`。
    return usageFail(prettyAfterSubcommand('db'))
  }
  if (sub !== 'tables' && sub !== 'describe') {
    return usageFail(`未知子命令：${sub}\n可用子命令：tables、describe`)
  }
  return sub === 'describe' ? dbDescribe(rest) : dbTables(rest)
}
