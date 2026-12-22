// src/commands/sync.ts —— D-T12：sync 命令骨架；D-T13：run 子命令挂载；
// D-T14：status / verify / install / uninstall 四子命令。
// 骨架沿 store.ts：parseStoreFlags → usageFail/fail 双通道 → thrownToExit 扩展。
// --pretty（G1 已实现）：输出缩进开关，写在子命令之后。留在这里的只是历史裁决说明——
// 当年「承诺过、未实现」时的统一拒绝已退役；现在的规则与 api 族一致：未知/位置参数 →
// help → --pretty，各层同答。
//
// T14 语义（spec §7.6 / 简化裁定）：
//   · status / verify 以 ro 打开库（spec §6.3：单写者模型下读者走 C1 退避）；
//   · verify 对 snapshot 任务做三方核对（本地表行数 / 上游任务 fetch 的 apiCount /
//     sync_state 状态），对 windowed 任务不做上游全量重拉（成本高），只核对
//     local_rows 与 sync_state 成功状态的一致性——expected_from_api 为 null，
//     drift 非空时 detail 说明核对方式；本地同名对象不是基表（view 等）时不计数、
//     也不为它发上游请求，drift 报 not_base_table（无法核对 ≠ 一致）；
//   · install/uninstall 的平台条目生成与命令执行在 src/schedule/install.ts，
//     平台检测与外部命令均为注入点（__setPlatform/__setRun）；
//   · install 前置探测（E 高-1）：**必须存在真实成功证据** —— sync_state 有
//     `range_status='complete'` 或 `last_synced_at` 非空的行。引擎在窗口执行前就
//     markPending 落行，所以「有行」不等于「跑通过」：全败的 run 同样留下 pending 行，
//     按「有行」放行会把调度器装在一个从未成功同步的库上（探测名不副实）。
//   · store_not_initialized 的 hint 按**成因**分流（spec §九 + 架构审查 F1）：`sync run`
//     首跑虽会自动建库，但「初始化存储」的最小命令是 store init —— 只对「不存在 / 空库」
//     成立；「路径不是 DuckDB 文件」「他人库（有表无 schema_version）」「依赖未安装」跑
//     store init 会再次失败，必须指「换一个 --db」（他人库按库形态给新文件路径或新连接串）
//     或装依赖，否则 Agent 进
//     store init → sync 死循环（同步侧的 storeInitFail 保留底层 hint 是同一裁定）。
// 输出键一律下划线命名（spec §七：range_status / gaps_count / local_rows /
// expected_from_api / state_windows_consistent）——本仓 Agent 契约的统一形态。
import { redactConnString } from '../core/db-uri.js'
import { homedir } from 'node:os'
import { mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { statGuard, schemaVersionMissing, nonBaseObjects, nonBaseTypeLabel, sameNameUnder } from './store-precheck.js'
import { queryObjectKinds, querySchemaVersionColumns, exactNamesOfStore } from '../store/catalog.js'
import { objectKinds, findSchemaVersionKind } from '../store/object-kinds.js'
import { SYNC_TASKS, taskById, UNSUPPORTED_DATASETS } from '../sync/registry.js'
import { listGaps, listWatermarks, readWatermark } from '../sync/state.js'
import type { SyncTask } from '../sync/types.js'
import { coverageFieldNotes, statusFieldNotes, syncInstallFieldNotes, tasksFieldNotes, verifyFieldNotes } from './sync-notes.js'
import { dayCountBetween, dayIndexToKey, expectedDayKeys, failedWindowsInRange, MAX_COVERAGE_DAYS } from './sync-coverage.js'
import { buildCoveredDaysQuery, buildDirtyTimeQuery } from '../query/table-query.js'
import { suggestNames } from '../query/errors.js'
import { parseTimeArg, shanghaiIso } from '../core/time.js'
import { resolveMonthFlags } from '../core/month.js'
import { resolveStoreConfig, currentStoreEnv } from '../store/config.js'
import { configPathFor, loadConfigFile, type LoadedConfig } from '../core/config.js'
import { openStore } from '../store/index.js'
import { TABLES, tableByName } from '../store/schema.js'
import { resolveCredentialsUsingFile, currentCredentialEnv } from './credentials-source.js'
import {
  ok, fail, usageFail, failFromTagged, sanitizeControlChars, setPretty, describeArgs,
  syncRunCommand, storeLocationOf, dbTablesCommand, switchDbRebuildHint, NON_BASE_OCCUPIED_ACTION,
  querySqlCommand, SQL_ARG_REPLACE_NOTE, storeLocationFromFlags,
  withDbArgContract,
} from '../output.js'
import type { ErrorInput } from '../output.js'
import { runSyncRun, SYNC_RUN_USAGE, msToShanghaiIso, RUN_FLAGS } from './sync-run.js'
import { thrownToExit } from './store.js'
import { openGuardedSession, tableUsableProblem } from './db.js'
import { runDiagnosticCount } from './query.js'
import {
  currentPlatform, parseCron, runScheduleCommand, planInstall, planUninstall,
} from '../schedule/install.js'
import type { Platform } from '../schedule/install.js'
import type { Store } from '../store/types.js'
import { GLOBAL_FLAGS, helpArgsError, prettyAfterSubcommand, prettyPositionalProblem, REJECTED_FLAGS, STORE_FLAGS, valueFlagNames } from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { DB_PATH_HELP, STORE_VALUE_FLAG_NAMES } from './store-flags.js'
import { nonEmptyValue } from '../core/config.js'

/** `sync install` 的业务 flag。 */
const INSTALL_FLAGS: FlagSpec[] = [
  { name: '--schedule', kind: 'value' },
  { name: '--yes', kind: 'bool' },
  ...STORE_FLAGS,
]
/** `sync uninstall` 的业务 flag：**只有** `--yes`（见下方 spec 的说明）。 */
const UNINSTALL_FLAGS: FlagSpec[] = [{ name: '--yes', kind: 'bool' }]

/**
 * `sync coverage` 的业务 flag：表 + 区间（--month 或 --since/--until）+ 存储定位。
 * 区间参数没有布尔项；`--pretty` 由 parseSubFlags 特判，不在此列。
 */
const COVERAGE_FLAGS: FlagSpec[] = [
  { name: '--table', kind: 'value' },
  { name: '--month', kind: 'value' },
  { name: '--since', kind: 'value' },
  { name: '--until', kind: 'value' },
  ...STORE_FLAGS,
]

/** `sync tasks` 的 flag：没有业务 flag，`flags` 就是全局那一份。 */
const TASKS_FLAGS: FlagSpec[] = [...GLOBAL_FLAGS]

/**
 * 命令契约（F 组 D4）：`skill check` 据此判断 skill 正文里的 `qiyu sync …` 是否真的存在。
 * `flags` 是**完整接受集**（含全局 flag）；`rejected` 直接取 `REJECTED_FLAGS`（当前为空 ——
 * `--pretty` 自 2026-10-24 G1 起已实现，不再是 rejected，见 `spec-types.ts` 顶部）。
 *
 * ⚠️ `sync run` 的 spec 在这里而不在 `sync-run.ts`：spec 描述的是**命令路径**，而路径的
 * 分派在 `syncCommand`；`runSyncRun` 只拿到剥掉 `run` 之后的参数。解析器的 flag 常量由
 * `sync-run.ts` 导出（`RUN_FLAGS`）、这里引用，所以 spec 与解析器仍同源。
 *
 * ⚠️ **`sync uninstall` 不列 `STORE_FLAGS`（与 brief 表格的一处刻意偏离）。**
 * brief 写「照实写上，因为 CLI 接受它们」，但实测并非如此：`syncUninstall` 的解析是
 * `parseSubFlags(argv, [], ['--yes'])`，`--db` 会落进「未知参数：--db」退出码 2
 * （`node dist/cli.js sync uninstall --db /tmp/x` 实测）。`sync.ts` 里的存储定位数组
 * 只被 `storeArgsFor` 用于 **install** 的调度命令透传，uninstall 的 `planUninstall`
 * 不接存储参数。把不接受的 flag 写进接受集，正是 `skill check` 要防的假阴性
 * （skill 里写 `qiyu sync uninstall --db …` 会被判合法、实际必失败）——
 * 所以这里以解析器为准。若将来让 uninstall 也透传存储定位，把 `...STORE_FLAGS` 加回来即可。
 */
export const SYNC_SPECS: CommandSpec[] = [
  { path: ['sync', 'tasks'], flags: TASKS_FLAGS, positionals: [], rejected: REJECTED_FLAGS },
  {
    path: ['sync', 'run'],
    flags: [...GLOBAL_FLAGS, ...RUN_FLAGS],
    positionals: [{ name: '任务', domain: 'task-ids', repeatable: true }],
    rejected: REJECTED_FLAGS,
  },
  {
    path: ['sync', 'status'],
    flags: [...GLOBAL_FLAGS, ...STORE_FLAGS],
    positionals: [{ name: '任务', domain: 'task-ids', repeatable: true }],
    rejected: REJECTED_FLAGS,
  },
  {
    path: ['sync', 'coverage'],
    flags: [...GLOBAL_FLAGS, ...COVERAGE_FLAGS],
    positionals: [],
    rejected: REJECTED_FLAGS,
  },
  {
    path: ['sync', 'verify'],
    flags: [...GLOBAL_FLAGS, ...STORE_FLAGS],
    positionals: [{ name: '任务', domain: 'task-ids', repeatable: true }],
    rejected: REJECTED_FLAGS,
  },
  {
    path: ['sync', 'install'],
    flags: [...GLOBAL_FLAGS, ...INSTALL_FLAGS],
    positionals: [],
    rejected: REJECTED_FLAGS,
  },
  {
    path: ['sync', 'uninstall'],
    flags: [...GLOBAL_FLAGS, ...UNINSTALL_FLAGS],
    positionals: [],
    rejected: REJECTED_FLAGS,
  },
]

/**
 * 解析器用的 flag 名，全部从上面的常量派生，不另写一份。
 * ⚠️ `sync run` 的解析器在 `sync-run.ts`（它自己从 `RUN_FLAGS` 派生 `RUN_VALUE_FLAGS` /
 * `RUN_BOOL_FLAGS`），这里的 `SYNC_SPECS` 只引用同一个 `RUN_FLAGS` —— 两侧同源。
 */
const STORE_VALUE_FLAGS: string[] = [...STORE_VALUE_FLAG_NAMES]
const COVERAGE_VALUE_FLAGS = valueFlagNames(COVERAGE_FLAGS)
const INSTALL_VALUE_FLAGS = valueFlagNames(INSTALL_FLAGS)
const INSTALL_BOOL_FLAGS = INSTALL_FLAGS.filter((f) => f.kind === 'bool').map((f) => f.name)
const TASKS_VALUE_FLAGS = valueFlagNames(TASKS_FLAGS)
const UNINSTALL_BOOL_FLAGS = UNINSTALL_FLAGS.map((f) => f.name)

const USAGE = `用法：qiyu sync <子命令> [参数]

子命令：
  sync tasks               列出全部同步任务与不支持的实时快照数据集
                           （每条含 sensitive_columns：该表标注 sensitive 的 PII 列清单）
  sync run [任务...]        同步数据进本地库（--full / --since / --until / --month / --quiet）
  sync status [任务...]     水位、区间状态（resolved_range）、缺口（gaps）、锁（只读；缺省全部任务）
  sync coverage --table <表> (--month YYYY-MM | --since <起点> --until <终点>)
                           本地覆盖自检（只读、零外呼）：期望的 Shanghai 自然日 vs 库内时间列
                           实际覆盖，报告缺失日期（missing_dates）与失败窗口（failed_windows）。
                           覆盖不完整不改变退出码，用 data.complete 表达；只接受同时有 windowed
                           同步任务与时间列的表
  sync verify [任务...]     核对本地与远端一致性（快照三方核对；drift 非空退出码 1）
                           快照任务给 expected_from_api（上游行数）；windowed 任务不做上游
                           全量重拉、该字段恒为 null，只以本地行数与 sync_state 成功状态核对
  sync install --schedule CRON [--yes]
                           生成并安装系统调度条目（默认 dry-run，--yes 才写入）
  sync uninstall [--yes]   移除系统调度条目（默认 dry-run，--yes 才删除）

CRON 为 5 段（分 时 日 月 周），支持 * / 数字 / a-b / a-b/k / */k / 逗号列表。
存储定位：--db / --profile / --backend（store 命令同族）。
${DB_PATH_HELP}
install 的平台形态：darwin=launchd plist、linux=systemd unit+timer（crontab 兜底）、
win32=schtasks。安装前置：库已初始化且至少成功同步过一次（sync_state 有
range_status=complete 或 last_synced_at 非空的行；全败的 run 只留 pending，不算跑通）。
`

// —— 通用 flag 解析（store.ts 同族：值位守卫，--开头算缺值）——

interface ParsedFlags {
  values: Record<string, string>
  flags: Set<string>
  rest: string[]
}

function parseSubFlags(argv: string[], valueFlags: string[], boolFlags: string[] = []): ParsedFlags {
  const out: ParsedFlags = { values: {}, flags: new Set(), rest: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (valueFlags.includes(a)) {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} 缺少取值`)
      // ⚠️ 重复的取值参数必须报错（2026-11-14，历史审查 PR#4/PR#71 复核）：此前静默覆盖，
      // 而 `store` / `query` / `sync run` 三处都拒绝（`store-flags.ts`、`query.ts`、
      // `sync-run.ts`）—— 同一个输入在不同子命令上两种行为。判据是「重复会不会丢掉一个值」，
      // 布尔 flag 反复出现是幂等的，不在其列。
      if (Object.hasOwn(out.values, a)) {
        throw new Error(`${a} 重复出现：只能给一次（不做静默覆盖）`)
      }
      out.values[a] = v
      i++
    } else if (a === '--pretty') {
      // G1：已实现的输出开关 —— 收下（不带值）；开启动作在命令层（原拒绝点 setPretty(true)）。
      // 值位守卫仍优先：`--since --pretty` 报「--since 缺少取值」。
      out.flags.add('--pretty')
    } else if (a === '--help' || a === '-h') {
      out.flags.add('--help')
    } else if (boolFlags.includes(a)) {
      out.flags.add(a)
    } else if (a.startsWith('-')) {
      throw new Error(`未知参数：${a}`)
    } else {
      out.rest.push(a)
    }
  }
  return out
}

/**
 * 子命令的 --help 分流：--help 在则打 USAGE；只有**未知 flag** 才算额外参数。
 *
 * ⚠️ 此前拿 `GLOBAL_FLAG_NAMES` 过滤 argv：`sync install --schedule "0 3 * * *" --help`
 * 退 2 并说「未知参数：--schedule、0 3 * * *」—— 一个帮助请求被自己的合法参数判了死刑
 *（2026-11-06 审查；`api list --all --help` 却退 0）。完整接受集从 spec 取。
 */
function subHelp(argv: string[], sub: string): number | null {
  if (!argv.includes('--help') && !argv.includes('-h')) return null
  const problem = helpArgsError(argv, SYNC_SPECS.find((sp) => sp.path[1] === sub)?.flags ?? GLOBAL_FLAGS, '。--help 不接受额外参数')
  if (problem !== undefined) return usageFail(problem)
  process.stdout.write(USAGE)
  return 0
}

/** 任务 id 校验（usage：未知 id 是参数错误）。 */
function selectTasks(ids: string[]): SyncTask[] | number {
  const unknown = ids.filter((id) => taskById(id) === undefined)
  if (unknown.length > 0) {
    // describeArgs 渲染取值（空串 → `''`）：`sync status ''` 此前冒号后空白，
    // Agent 读不出自己传了什么（sync-run.ts 同款，2026-10-29）。
    return usageFail(
      `未知任务：${describeArgs(unknown)}\n可用任务：${SYNC_TASKS.map((t) => t.id).join('、')}`)
  }
  return ids.length > 0 ? ids.map((id) => taskById(id)!) : SYNC_TASKS
}

interface StoreFlags { db?: string; profile?: string; backend?: string }

function resolveConfig(flags: StoreFlags): {
  path: string; backend: string; config: Parameters<typeof openStore>[0]
  profileFlag?: string; backendFlag?: string
  /**
   * 本次**一次读取**的配置（CodeRabbit recheck26 major）：库路径与凭证必须出自同一份
   * 修订 —— 两次各读一次时，默认档位在两次读之间被改写（`auth login` 原子换入）会得到
   * 「A 的库 + B 的凭证」。要发上游请求的调用方（`sync verify`）把 `loaded`/`configPath`
   * 一起交给凭证解析。
   */
  loaded: LoadedConfig; configPath: string
} {
  const configPath = configPathFor()
  const loaded = loadConfigFile(configPath)
  const resolved = resolveStoreConfig({
    flags,
    env: currentStoreEnv(),
    configPath,
    loaded,
  })
  return {
    path: redactConnString(resolved.config.path), backend: resolved.config.backend, config: resolved.config,
    loaded, configPath,
    ...(resolved.profileFlag !== undefined ? { profileFlag: resolved.profileFlag } : {}),
    // 显式来源的后端（C2-core）：恢复命令 hint 必须回显，否则按配置默认建出错误格式的库。
    ...(resolved.backendFlag !== undefined ? { backendFlag: resolved.backendFlag } : {}),
  }
}

/** 只读命令的库前置检查（statSync 分流沿 store status；hint 统一指 store init，spec §九）。 */

/** 打开 ro 库；结构不完整（缺 schema_version）视为「不是本 CLI 创建的库」。 */
async function openRo(
  config: Parameters<typeof openStore>[0], profileFlag?: string, backendFlag?: string,
): Promise<{ store?: Store; code?: number }> {
  let store: Store
  try {
    store = await openStore(config, 'ro')
  } catch (e) { return { code: thrownToExit(e, profileFlag, backendFlag, config.path) } }
  try {
    // ⚠️ 与 `store status` / `db tables` 同一份对象清单（Codex recheck27 F1）：`store.tables()`
    // 在 PG/MySQL/SQLite 上是按类型过滤的写路径清单，view 占名会被判成「缺表」。
    const kindRows = await queryObjectKinds(store, config.backend)
    const exact = await exactNamesOfStore(store, config.backend)
    const names = kindRows.map((r) => String(r.table_name))
    // ⚠️ 表名不是身份证明（2026-11-07 审查实测）：他人工具的 schema_version 可能没有
    // version 列 —— 只认表名会让后续查询落 internal，把「不是本 CLI 的库」说成损坏。
    // 精确拼写优先 + 按实际对象名查列（Codex recheck27 F2/F3）。
    const svKind = findSchemaVersionKind(objectKinds(kindRows), exact)
    const versionColumns = svKind !== undefined
      ? await querySchemaVersionColumns(store, config.backend, svKind.name)
      : undefined
    const missing = schemaVersionMissing(config.path, names, versionColumns, backendFlag, exact,
      profileFlag)
    if (missing !== null) {
      await store.close()
      // 成因分形在共享实现里（有表无 schema_version = 他人库 → 换路径；
      // 零表才是「init 可补」）。关 store 是调用方的所有权责任，故在此 fail。
      return { code: fail(missing) }
    }
    return { store }
  } catch (e) {
    try { await store.close() } catch { /* 清理错误不掩盖原异常 */ }
    return { code: thrownToExit(e, profileFlag, backendFlag, config.path) }
  }
}

// —— sync status ——

/**
 * sync_state 的 resolved_range 列（epoch 毫秒字符串）→ [ISO, ISO] 输出（G2）。
 * 两端都有值才输出；任一端缺失（v9 前的旧记录 / 从未成功推进）为 null ——
 * 与 run 的 resolved_range 同形态（上海 +08:00 ISO）。
 */
function resolvedRangeOut(st: { resolvedRangeStart?: string | null; resolvedRangeEnd?: string | null } | undefined): [string, string] | null {
  const s = st?.resolvedRangeStart
  const e = st?.resolvedRangeEnd
  if (s === null || s === undefined || e === null || e === undefined) return null
  return [msToShanghaiIso(s), msToShanghaiIso(e)]
}

async function syncStatus(argv: string[]): Promise<number> {
  const help = subHelp(argv, 'status')
  if (help !== null) return help
  let parsed: ParsedFlags
  try {
    parsed = parseSubFlags(argv, STORE_VALUE_FLAGS)
  } catch (e) { return usageFail((e as Error).message) }
  // G1：--pretty 已实现（原拒绝点在 parseSubFlags 的 throw）。次序：未知参数（parse 的
  // throw）→ help（subHelp）→ 这里开 pretty → selectTasks 的未知任务名仍报 usage（缩进）。
  if (parsed.flags.has('--pretty')) setPretty(true)
  const tasks = selectTasks(parsed.rest)
  if (typeof tasks === 'number') return tasks

  let resolved
  try {
    resolved = resolveConfig({ db: parsed.values['--db'], profile: parsed.values['--profile'], backend: parsed.values['--backend'] })
    // ⚠️ failFromTagged（不是 usageFail）：配置层会抛带 `kind: config_insecure` 的错误
    // （含凭证且权限过宽 —— 退出码 1、只能由人 chmod）。包成 usageFail 会把它降级成
    // 「改参数重来」退出码 2 并丢掉 hint，与 auth/api 那条路径的说法相反。
  } catch (e) { return failFromTagged(e) }
  const guarded = statGuard(resolved.path, resolved.backendFlag, resolved.profileFlag)
  if (guarded !== null) return guarded
  const opened = await openRo(resolved.config, resolved.profileFlag, resolved.backendFlag)
  if (opened.code !== undefined || !opened.store) return opened.code ?? 1
  const store = opened.store

  try {
    const states = await listWatermarks(store)
    const gaps = await listGaps(store)
    const gapsByTask = new Map<string, Array<{ range: [string, string | null]; reason: string; detail: string | null; recorded_at: string }>>()
    for (const g of gaps) {
      const list = gapsByTask.get(g.dataset) ?? []
      // 缺口区间原样回显（sync_gaps 存的是引擎写入的毫秒字符串；这里不二次格式化，
      // 与 run 输出的 ISO 形态差异见 spec §七——status 是状态面、run 是结果面）。
      list.push({
        range: [g.rangeStart, g.rangeEnd],
        reason: g.reason, detail: g.detail, recorded_at: g.recordedAt,
      })
      gapsByTask.set(g.dataset, list)
    }
    const tasksOut = tasks.map((t) => {
      const st = states.get(t.id)
      const taskGaps = gapsByTask.get(t.id) ?? []
      return {
        task: t.id,
        watermark: st?.watermark ?? null,
        range_status: st?.rangeStatus ?? null,
        last_synced_at: st?.lastSyncedAt ?? null,
        // G2 义务（spec §八.2/§十一.17）：上次成功推进覆盖的区间，形态与 sync run 的
        // resolved_range 一致（[ISO, ISO]；列空 = 尚无成功推进或 v9 前的旧记录）。
        resolved_range: resolvedRangeOut(st),
        // 历史缺口的读取通道（spec §三「水位、区间状态、缺口、锁」）：逐条输出，
        // gaps_count 保留为计数快照（既有消费者不破坏）。
        gaps: taskGaps,
        gaps_count: taskGaps.length,
        // 锁列（sync_state.locked_by）——引擎盖章后为真；活跃写锁由本命令自身的
        // ro 打开失败（store_locked）表达（DuckDB 单写者模型）。
        locked: (st?.lockedBy ?? null) !== null,
      }
    })
    return ok({ tasks: tasksOut }, { field_notes: statusFieldNotes() })
  } catch (e) {
    return thrownToExit(e, resolved.profileFlag, resolved.backendFlag, resolved.config.path)
  } finally {
    await store.close()
  }
}

// —— sync coverage ——

/**
 * coverage 的读沙箱超时（本命令没有 --timeout 旗标）。
 * 2026-12-05 真库实测（MySQL 后端、12.7 万会话的整月 DISTINCT 日分桶）：慢盘容器环境
 * 89s —— 30s 默认值会把合法的大月统计打成 query_timeout。按实测放宽到 300s；
 * 超时的 hint 仍指向「缩小时间范围/按月统计」。
 */
const COVERAGE_TIMEOUT_MS = 300_000

/**
 * `sync coverage`（spec D2）：本地覆盖自检 —— 期望的 Shanghai 自然日 vs 库内时间列
 * 实际覆盖（零外呼、零写入：不读凭证、不打开写事务）。
 *
 * 只接受同时有 **windowed 同步任务 + timeColumn** 的表（SYNC_TASKS × TABLES 闭集）：
 * 没有同步来源的表回答不了「覆盖了没有」。区间必须**完整**给出（`--month` 或
 * `--since`+`--until`）—— 只有一端时「应覆盖多少天」无定义。
 * 覆盖不完整**不改变退出码**（`data.complete` 表达）—— 与 resolve 的 not_found
 * 同口径：这是查询结果，不是命令错误。
 */
async function syncCoverage(argv: string[]): Promise<number> {
  const help = subHelp(argv, 'coverage')
  if (help !== null) return help
  let parsed: ParsedFlags
  try {
    parsed = parseSubFlags(argv, COVERAGE_VALUE_FLAGS)
  } catch (e) { return usageFail((e as Error).message) }
  // G1：--pretty 已实现（原拒绝点在 parseSubFlags）。次序与兄弟命令一致：
  // 未知参数 → help → 开 pretty → 业务参数校验（usage）→ 存储配置（fail）。
  if (parsed.flags.has('--pretty')) setPretty(true)
  if (parsed.rest.length > 0) return usageFail(`未知参数：${describeArgs(parsed.rest)}`)

  // —— 业务参数校验（**先于** store/环境；参数错误排在环境错误之前）——
  const coverable = SYNC_TASKS.filter(
    (t) => t.kind === 'windowed' && tableByName(t.table)?.timeColumn !== undefined)
  const coverableTables = [...new Set(coverable.map((t) => t.table))]
  const tableName = parsed.values['--table']
  if (tableName === undefined || tableName.trim() === '') {
    return usageFail('缺少 --table。用法：qiyu sync coverage --table <表> '
      + '(--month YYYY-MM | --since <起点> --until <终点>)；'
      + `可统计的表：${coverableTables.join('、')}`)
  }
  // 表名解析走 tableByName（ASCII 大小写折叠，与 query --table / db describe 同一规则）——
  // 精确 `===` 会让 `--table Sessions` 在本命令是 usage、在 query --table 却合法
  //（同一个输入两个命令给出相反结论，2026-12-04 自查）。
  //
  // ⚠️ 不可统计的成因分三支（2026-12-04 评审 F12）：未知表 / 没有 windowed 同步任务 /
  // 有任务但没有时间列 —— 原文案把后两者揉成一句「没有 windowed 同步任务」，
  // 而 tickets 明明有 windowed 任务（tickets.search），Agent 会去查任务注册表白跑。
  const named = tableByName(tableName)
  if (named === undefined) {
    const candidates = suggestNames(tableName, TABLES.map((t) => t.name))
    return usageFail(`--table 未知：${describeArgs([tableName])}。`
      + (candidates.length > 0
        ? `候选：${candidates.join('、')}`
        : '用 `' + dbTablesCommand(storeLocationFromFlags({
          db: parsed.values['--db'], profile: parsed.values['--profile'], backend: parsed.values['--backend'],
        })) + '` 查看 CLI 的表定义'))
  }
  const task = SYNC_TASKS.find((t) => t.kind === 'windowed' && t.table === named.name)
  if (task === undefined) {
    return usageFail(`表 ${named.name} 没有 windowed 同步任务（快照型或没有同步来源的表`
      + `无法回答「覆盖了没有」）。可统计的表：${coverableTables.join('、')}`)
  }
  if (named.timeColumn === undefined) {
    return usageFail(`表 ${named.name} 有 windowed 同步任务（${task.id}），但没有时间列声明，`
      + `无法按上海自然日统计覆盖。可统计的表：${coverableTables.join('、')}`)
  }
  const tableDef = named

  let sinceRaw = parsed.values['--since']
  let untilRaw = parsed.values['--until']
  const month = parsed.values['--month']
  if (month !== undefined) {
    try {
      const r = resolveMonthFlags({ month, since: sinceRaw, until: untilRaw }, shanghaiIso)
      sinceRaw = r.since
      untilRaw = r.until
    } catch (e) { return usageFail((e as Error).message) }
  }
  if (sinceRaw === undefined || untilRaw === undefined) {
    return usageFail('sync coverage 需要完整区间：--month YYYY-MM，或 --since 与 --until 同时给出'
      + '（只有一端时「应覆盖多少天」无定义）')
  }
  const now = Date.now()
  const clockAt = (): number => now
  // ⚠️ 端点归一是**半开**口径（sync 族）：`--until` 是右开端点（不含），与 sync run
  // 的窗口语义一致（那边 end=until 时刻、窗口右开）。**不要**照抄 query 的
  // resolveTimeFlag —— 那个的谓词是闭区间 `<=`，把区间形态的 end 减了 1ms；
  // 两个口径服务的谓词不同，混用会让「最近一天」在两个命令里覆盖不同的时刻。
  const parseEndpoint = (raw: string, label: '--since' | '--until'): number | null => {
    const v = parseTimeArg(raw, clockAt, label)
    if (v === null) return null
    if (typeof v !== 'object') return v
    return label === '--since' ? v.start : v.end
  }
  const sinceMs = parseEndpoint(sinceRaw, '--since')
  if (sinceMs === null) {
    return usageFail(`--since 无法解析：${describeArgs([sinceRaw])}。支持 Nd / yesterday / YYYY-MM-DD / ISO 8601`)
  }
  const untilMs = parseEndpoint(untilRaw, '--until')
  if (untilMs === null) {
    return usageFail(`--until 无法解析：${describeArgs([untilRaw])}。支持 Nd / yesterday / YYYY-MM-DD / ISO 8601`)
  }
  if (sinceMs >= untilMs) {
    return usageFail(`区间无效：起点不早于终点（start=${shanghaiIso(sinceMs)} >= end=${shanghaiIso(untilMs)}）`)
  }
  // ⚠️ 上限必须**算术预检**、先于枚举（2026-12-04 评审 F5）：原实现先
  // expectedDayKeys 枚举再比长度 —— `--since 0100-01-01 --until 9999-12-31`
  // 要憋 6.7s / ~199MB 才报 usage。dayCountBetween 与 expectedDayKeys 的长度
  // 恒等（测试交叉钉住），预检合法后再枚举没有额外代价。
  const totalDays = dayCountBetween(sinceMs, untilMs)
  if (totalDays > MAX_COVERAGE_DAYS) {
    return usageFail(`区间过大：期望天数 ${totalDays} 超过单次统计上限 ${MAX_COVERAGE_DAYS}`
      + '（约 10 年）；请缩小 --since/--until 或按月统计（--month）')
  }
  const expected = expectedDayKeys(sinceMs, untilMs)

  // —— 读沙箱（与 db/query 同一条读路径）——
  // ⚠️ 2026-12-04 评审 F1：原实现用 openStore('ro') + store.query 执行方言 SQL，
  // 而 SQLite 的时间谓词/分桶依赖**读子进程**注册的 UDF（qiyu_try_int /
  // qiyu_julianday）—— store 连接没有它们，命令在 sqlite 上以 internal 错误
  // （「no such function」+ 误导性的「重建库」hint）收场。走 openGuardedSession
  // 后 UDF、超时、目录预检全部就位，与 query --table 同口径。
  const opened = await openGuardedSession({
    db: parsed.values['--db'], profile: parsed.values['--profile'], backend: parsed.values['--backend'],
  }, 'query')
  if ('exit' in opened) return opened.exit
  const session = opened.session

  try {
    const problem = await tableUsableProblem(session, tableDef, opened)
    if (problem !== null) return problem

    let plan: ReturnType<typeof buildCoveredDaysQuery>
    try {
      plan = buildCoveredDaysQuery({
        table: tableDef, backend: session.backend, since: sinceMs, until: untilMs, now,
      })
    } catch (e) { return usageFail(sanitizeControlChars((e as Error).message)) }
    // 行数上限 = 去重后的上海日数 ≤ 期望天数（≤ MAX_COVERAGE_DAYS）；limit 取上限 +1
    // 防御多出的边界日，一旦真截断就是内部缺陷（不静默把截断页当完整覆盖）。
    const result = await session.run(plan.sql, {
      params: plan.params, limit: MAX_COVERAGE_DAYS + 1, timeoutMs: COVERAGE_TIMEOUT_MS,
    })
    if (result.truncated) {
      return fail({
        code: 'internal', kind: 'internal', retryable: false,
        message: `覆盖日查询被截断（去重后的自然日数超过 ${MAX_COVERAGE_DAYS}）—— 期望天数上限失守，请报告此缺陷`,
      })
    }
    const covered = new Set<string>()
    for (const row of result.rows) {
      // BIGINT 经 JSON 层是字符串（DuckDB/PG）；Number 归一再换算日期键。
      const key = dayIndexToKey(Number(row.d))
      if (key !== null) covered.add(key)
    }
    const missing = expected.filter((d) => !covered.has(d))

    // 脏时间值诊断（评审 F6）：与 query --table 同一判据、同一条降级策略 ——
    // 计数失败只发 warning，不拖红已成功的覆盖统计。
    const warnings: string[] = [...plan.warnings]
    const dirtyQuery = buildDirtyTimeQuery({
      table: tableDef, backend: session.backend, since: sinceMs, until: untilMs, now,
    })
    if (dirtyQuery !== null) {
      const n = await runDiagnosticCount(session, dirtyQuery.sql, dirtyQuery.params, COVERAGE_TIMEOUT_MS)
      const tcName = tableDef.timeColumn === undefined ? '时间列' : tableDef.timeColumn.name
      if (n === null) {
        warnings.push(`表 ${tableDef.name} 的时间列 ${tcName} 的脏值统计未能完成（诊断查询超时或被中断），`
          + '本次覆盖统计可能排除了不符合约定形态的值 —— 需要确认时请单独查询该列')
      } else if (n > 0) {
        warnings.push(`表 ${tableDef.name} 的时间列 ${tcName} 有 ${n} 个值不符合约定形态`
          + '（可能来自旧版 CLI、外部工具或库损坏），本次覆盖统计已把它们排除 —— '
          + '其中若有落在本区间的行，其所在自然日会被误报为缺失（missing_dates 的第三种成因）；'
          + '用 `' + querySqlCommand(storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag))
          + '` 单独查看它们以确认成因（' + SQL_ARG_REPLACE_NOTE + '）')
      }
    }

    // 缺口与水位：同一读沙箱跑常量 SELECT（listGaps/readWatermark 只需 query 面）。
    const stateRead = {
      query: (sql: string, params?: unknown[]) => session.run(sql, { params }),
    }
    const gaps = await listGaps(stateRead, task.id)
    const st = await readWatermark(stateRead, task.id)
    const failed = failedWindowsInRange(gaps, sinceMs, untilMs)
    // range 回显实际生效区间（iso-day 列两端取整到上海日零点）；plan.resolvedRange
    // 在两端都给出时必非 null，兜底仍按请求值渲染（不编造形态）。
    const range = plan.resolvedRange !== null
      ? [shanghaiIso(plan.resolvedRange[0]), shanghaiIso(plan.resolvedRange[1])]
      : [shanghaiIso(sinceMs), shanghaiIso(untilMs)]
    return ok({
      table: task.table,
      task: task.id,
      range,
      complete: missing.length === 0 && failed.length === 0,
      days_total: expected.length,
      days_covered: expected.length - missing.length,
      missing_dates: missing,
      failed_windows: failed,
      // 与 run/status 同形态：sync_state 的原样字符串（UTC `Z`），不二次格式化
      // （WATERMARK_NOTE 承诺的就是「原样」—— 转成 +08:00 会让同一份图例说谎）。
      watermark: st.watermark,
      last_synced_at: st.lastSyncedAt,
    }, { warnings, field_notes: coverageFieldNotes() })
  } catch (e) {
    return thrownToExit(e, opened.profileFlag, opened.backendFlag, opened.dbPath)
  } finally {
    await session.close()
  }
}

// —— sync verify ——

/**
 * `sync verify` 的 `drift[].kind` 全部取值 —— Agent 按值分支，所以每个值都必须在
 * README 图例里有释义与动作（`tests/sync-enums.test.ts` 双向钉住：枚举 ⊆ 图例、
 * 图例 ⊆ 枚举）。
 */
export const DRIFT_KINDS = [
  'not_synced',     // sync_state 无该任务记录（从未同步）
  'state_pending',  // 上次运行未完成/中断（range_status 非 complete）
  'count_mismatch', // 本地行数 ≠ 上游行数（仅快照任务做上游核对）
  'fetch_failed',   // 上游取数失败 —— 无法核对 ≠ 一致
  'not_base_table', // 本地同名对象不是基表（view 等）—— 不计数、不核对
] as const
export type DriftKind = typeof DRIFT_KINDS[number]

interface DriftEntry { kind: DriftKind; detail: string }

async function syncVerify(argv: string[]): Promise<number> {
  const help = subHelp(argv, 'verify')
  if (help !== null) return help
  let parsed: ParsedFlags
  try {
    parsed = parseSubFlags(argv, STORE_VALUE_FLAGS)
  } catch (e) { return usageFail((e as Error).message) }
  // G1：同 syncStatus —— 原拒绝点之后开 pretty。
  if (parsed.flags.has('--pretty')) setPretty(true)
  const tasks = selectTasks(parsed.rest)
  if (typeof tasks === 'number') return tasks

  // —— store 配置解析（**先于**凭证）——
  // ⚠️ 次序即归因（Codex PR #69）：`--profile typo` 是参数错误（usage，退出码 2），
  // 缺凭证是环境错误（auth_missing，退出码 1）。凭证侧按 `--profile` 选档后报
  // 「缺少 appKey」会把拼错的档名说成「没配凭证」—— 参数错误必须排在环境错误之前。
  let resolved
  try {
    resolved = resolveConfig({ db: parsed.values['--db'], profile: parsed.values['--profile'], backend: parsed.values['--backend'] })
    // ⚠️ failFromTagged（不是 usageFail）：配置层会抛带 `kind: config_insecure` 的错误
    // （含凭证且权限过宽 —— 退出码 1、只能由人 chmod）。包成 usageFail 会把它降级成
    // 「改参数重来」退出码 2 并丢掉 hint，与 auth/api 那条路径的说法相反。
  } catch (e) { return failFromTagged(e) }

  // 凭证懒解析（Codex PR#76 第三轮）：只有**真的会发上游请求**的快照任务才算。凭证是
  // 环境问题（auth_missing，退出码 1），而「本地同名对象不是基表」是本地可诊断的 drift ——
  // 若后者成立，先报 auth_missing 会把真正的结论盖住。先解析一次（保持「库打不开时凭证问题
  // 不抢先」的既有次序），**用不用**由下面的循环按实际需要决定；用不上就只告警。
  const needsUpstream = tasks.some((t) => t.kind === 'snapshot')
  let creds: { appKey: string; appSecret: string } | undefined
  let credError: ErrorInput | null = null
  if (needsUpstream) {
    // ⚠️ 复用**同一次读取**的配置（CodeRabbit recheck26 major）：库与凭证必须同源同修订。
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), {
      profile: parsed.values['--profile'], configPath: resolved.configPath, loaded: resolved.loaded,
    })
    if (credOutcome.ok) creds = credOutcome.creds
    else credError = credOutcome.error
  }

  const guarded = statGuard(resolved.path, resolved.backendFlag, resolved.profileFlag)
  if (guarded !== null) return guarded
  const opened = await openRo(resolved.config, resolved.profileFlag, resolved.backendFlag)
  if (opened.code !== undefined || !opened.store) return opened.code ?? 1
  const store = opened.store

  try {
    const states = await listWatermarks(store)
    // ⚠️ 只对**基表**做 COUNT（2026-11-14，PR #75 合并后自查）：`information_schema` 把 view
    // 也算作表，同名 view 的 `COUNT(*)` 会把 view 本体当查询执行 —— 底表被删/读外部文件时
    // verify 整条落 internal（实测报文还把 view 定义里的底表名说成存储损坏、建议「备份重建」）。
    // `store status` / `store init` / `db tables` 已是「只认基表、非基表进 warnings」，
    // verify 同口径：数不出来就不报数，按 drift 点名（无法核对 ≠ 一致，沿 fetch_failed 的语义）。
    // ⚠️ 按大小写不敏感比对（Codex PR#76 实测）：一条 `"TICKETS"` view 会被 `"tickets"`
    // 解析到并被执行，所以这里不能 `Set.has()` 精确比名字。
    const nonBases = nonBaseObjects(await queryObjectKinds(store, resolved.config.backend))
    const verifyExact = await exactNamesOfStore(store, resolved.config.backend)
    const nonBaseOf = (t: SyncTask) => nonBases.find((o) => sameNameUnder(verifyExact, t.table, o.name))
    const isNonBaseTask = (t: SyncTask): boolean => nonBaseOf(t) !== undefined
    // 凭证缺失只在**确实要发上游请求**时才致命：所有选中的快照任务本地都不是基表时，
    // 本命令根本用不上凭证 —— 如实报 drift（not_base_table）比报 auth_missing 更有用。
    if (credError !== null && !tasks.filter((t) => t.kind === 'snapshot').every(isNonBaseTask)) {
      return fail(credError)
    }
    const loc = storeLocationOf(resolved.path, resolved.profileFlag, resolved.backendFlag)
    const tasksOut: Array<Record<string, unknown>> = []
    for (const t of tasks) {
      const nonBase = nonBaseOf(t)
      const isNonBase = nonBase !== undefined
      const localRows = isNonBase ? null : await store.count(t.table)
      const st = states.get(t.id)
      const stateConsistent = st !== undefined && st.rangeStatus === 'complete' && st.watermark !== null
      const drift: DriftEntry[] = []
      if (nonBase !== undefined) {
        drift.push({
          kind: 'not_base_table',
          detail: withDbArgContract(`本地 ${t.table} 不是基表（${nonBaseTypeLabel(nonBase)}），未做行数核对 —— 执行它的主体会读到`
            + '错误数据或直接失败，所以「无法核对」不等于一致。用 `' + dbTablesCommand(loc)
            + '` 确认该名字实际是什么对象（非基表会在 meta.warnings 点名）；若本 CLI 的表已被'
            + '同名对象取代：'
            + switchDbRebuildHint(resolved.path, NON_BASE_OCCUPIED_ACTION, resolved)),
        })
      }
      if (st === undefined) {
        drift.push({
          kind: 'not_synced',
          // ⚠️ detail 进的是 data（tasks[].drift[]），ok() 的诊断文本处理不扫 data ——
          // 这里的动态命令必须显式带上占位符契约（2026-12-04 终审 P3）。
          detail: withDbArgContract('sync_state 无该任务记录（从未同步）。请先运行：'
            + syncRunCommand(resolved.path, resolved.profileFlag, resolved.backendFlag)),
        })
      } else if (!stateConsistent) {
        drift.push({
          kind: 'state_pending',
          detail: withDbArgContract(`sync_state.range_status=${st.rangeStatus ?? 'null'}（最后一次运行未完成或中断）。`
            + (t.kind === 'windowed'
              ? 'windowed 任务不做上游全量重拉（成本高）：核对方式为本地行数与 sync_state 成功状态一致性——重跑 '
                + syncRunCommand(resolved.path, resolved.profileFlag, resolved.backendFlag) + ' 补全后再 verify。'
              : '快照任务将以上游取数核对本地行数。')),
        })
      }
      let expectedFromApi: number | null = null
      // 本地没有可数的表时无从核对：不再为此花一次上游请求（`localRows === null` 时
      // `null !== number` 恒真，会白白把每条快照任务打成 count_mismatch）。
      if (t.kind === 'snapshot' && localRows !== null) {
        // 上游取数 = 任务 fetch（配对口径沿引擎：apiCount 为准，缺省取行数）。
        try {
          const res = await t.fetch({ start: 0, end: Date.now(), index: 0, total: 1 },
            { store, credentials: creds! })
          expectedFromApi = res.apiCount ?? res.rows.length
          if (localRows !== expectedFromApi) {
            drift.push({
              kind: 'count_mismatch',
              detail: `本地 ${t.table} 表 ${localRows} 行 ≠ 上游 ${expectedFromApi} 行（配对口径：apiCount）`,
            })
          }
        } catch (e) {
          expectedFromApi = null
          drift.push({
            kind: 'fetch_failed',
            detail: `上游取数失败（无法核对 ≠ 一致）：${e instanceof Error ? e.message : String(e)}`,
          })
        }
      }
      tasksOut.push({
        task: t.id,
        local_rows: localRows,
        expected_from_api: expectedFromApi,
        state_windows_consistent: stateConsistent,
        drift,
      })
    }
    const code = ok({ tasks: tasksOut }, { field_notes: verifyFieldNotes() })
    const hasDrift = tasksOut.some((t) => (t.drift as DriftEntry[]).length > 0)
    return hasDrift ? 1 : code
  } catch (e) {
    return thrownToExit(e, resolved.profileFlag, resolved.backendFlag, resolved.config.path)
  } finally {
    await store.close()
  }
}

// —— sync install / uninstall ——

const RATELIMIT_PREFIX = '__ratelimit__:'

/**
 * install 要透传进调度命令的存储定位参数（修复批 4 #4）。
 * 名单取自 `STORE_VALUE_FLAGS`（spec 的 `STORE_FLAGS` 派生）——不再本地手写一份。
 */
const INSTALL_STORE_PASSTHROUGH: readonly string[] = STORE_VALUE_FLAGS

/**
 * 调度条目的存储定位参数（修复批 4 #4 + 批 6 #1）。
 * 两条来源、一个顺序（flag 在前、env 固化在后；同一 flag 不重复）：
 *   ① 用户**显式给出**的 flag（`--db/--profile/--backend`）原样透传 —— 批 4 的既定路径；
 *   ② **env 派生**的存储定位：用户没给对应 flag、但 `QIYU_DB_PATH` / `QIYU_PROFILE` /
 *      `QIYU_STORE_BACKEND` 有值 —— 把**解析结果**（绝对路径 / profile 名 / backend 名）
 *      固化为稳定参数。原因：launchd/schtasks/cron 的调度上下文**不继承**你的 shell
 *      环境变量，前置探测用 env 指到的库、调度任务却跑默认库 —— 探测通过而同步打偏。
 *      这里只固化「env 派生」：配置文件 store.path（HOME 下，调度任务自己读得到）与
 *      内置默认值**不固化**（批 4 裁定：默认值固化会引入漂移）。
 * 实现约束：**不读配置文件内容来生成参数**（配置路径不固化，调度任务自己会读它）；
 * env 已给但解析失败时由 resolveConfig 在更早处抛 usage，不会走到这里。
 * ⚠️ env 值为**空串**不算「已给」（2026-10-29）：空串视为未设置，这条来源整体不成立
 * —— 否则固化的是**回落后的**配置文件/默认值，等于把安装当时的配置悄悄钉进调度命令。
 * 同一 flag 只在 flag 缺席时才补 env 派生值 —— 显式 flag 永远优先（与 resolveStoreConfig
 * 的 flags > env 优先级一致），不会出现两个 --db。
 */
function storeArgsFor(parsed: ParsedFlags, resolved: { path: string; backend: string }): string[] {
  const args: string[] = []
  const push = (flag: string, value: string): void => { args.push(flag, value) }
  // ① 显式 flag 原样透传（批 4 #4）
  for (const f of INSTALL_STORE_PASSTHROUGH) {
    const v = parsed.values[f]
    if (v !== undefined) push(f, v)
  }
  // ② env 派生 → 固化解析结果（仅当对应 flag 未给）
  // ⚠️ 空串视为未设置（2026-10-29，与下面的 --profile 同一条口径）：`QIYU_DB_PATH=` 时
  // resolveStoreConfig 会正确回落到配置文件/默认值，但这里若照烘 `--db <解析结果>`，
  // 调度命令就被钉死在**安装当时**的路径上 —— 之后改配置文件的 store.path 不再生效，
  // 且用户从未设过的变量变成了一个显式 flag。
  if (parsed.values['--db'] === undefined && nonEmptyValue(process.env.QIYU_DB_PATH) !== undefined) {
    // 固化的是 resolveStoreConfig 解析后的**绝对路径**（env 的相对路径/`~` 已展开）——
    // 调度任务的 cwd 与 HOME 都可能不同，相对路径会指向别处。
    push('--db', resolved.path)
  }
  // ⚠️ 空串视为未设置（2026-10-29 实测修）：`export QIYU_PROFILE=` 是 shell 里"变量没填"
  // 的典型形态。此前只判 `!== undefined`，于是 `--profile` **带一个空取值**被烘进调度命令：
  //   sync run --profile "" → 每次调度执行都报「--profile 不能为空」退出码 2，
  //   而安装时（dry-run 与 --yes 都一样）不报任何错 —— 装完才开始永久失败。
  // 判据与 `resolveProfileName` 的空串口径同源（core/config.ts）。
  if (parsed.values['--profile'] === undefined) {
    const envProfile = nonEmptyValue(process.env.QIYU_PROFILE)
    if (envProfile !== undefined) push('--profile', envProfile)
  }
  if (parsed.values['--backend'] === undefined && nonEmptyValue(process.env.QIYU_STORE_BACKEND) !== undefined) {
    // 固化的是 resolveStoreConfig 解析出的后端名（合法取值已校验），而非原始 env 值。
    push('--backend', resolved.backend)
  }
  return args
}

/**
 * install 前置探测（E 高-1）：库已初始化（statGuard + schema_version）**且存在真实成功证据**。
 * ⚠️ 判据是 `range_status='complete'` 或 `last_synced_at` 非空 —— 不是「sync_state 里有行」：
 * 引擎在**任何窗口执行之前**就 markPending 落行（runWindowed/planRotation/runSnapshot），
 * 所以一个全败的 run 同样留下 pending 行。按「有行」放行等于把调度器装在一个从未成功
 * 同步过的库上，探测名不副实（且 hint 会劝用户「先跑通一次」却已经被放行）。
 * 冷却行（`__ratelimit__:` 前缀）本就不是任务行，按前缀排除。
 */
async function probeSynced(
  config: Parameters<typeof openStore>[0], path: string, profileFlag?: string, backendFlag?: string,
): Promise<number | null> {
  const guarded = statGuard(path, backendFlag, profileFlag)
  if (guarded !== null) return guarded
  const opened = await openRo(config, profileFlag, backendFlag)
  if (opened.code !== undefined || !opened.store) return opened.code ?? 1
  const store = opened.store
  try {
    const states = await listWatermarks(store)
    const hasSuccess = [...states.values()].some((s) =>
      !s.dataset.startsWith(RATELIMIT_PREFIX)
      && (s.rangeStatus === 'complete' || s.lastSyncedAt !== null))
    if (!hasSuccess) {
      return fail({
        code: 'sync_not_run', kind: 'sync_not_run', retryable: false,
        message: '尚未成功同步过任何任务（sync_state 无 range_status=complete 且无 last_synced_at 的记录）',
        hint: '安装调度前请先跑通一次同步：' + syncRunCommand(path, profileFlag, backendFlag),
      })
    }
    return null
  } finally {
    await store.close()
  }
}

/** 命令行形态（输出用）：argv 以空格连接（含空格的部分已按 shellQuote 引住）。 */
const commandText = (argv: string[]): string => argv.join(' ')

async function syncInstall(argv: string[]): Promise<number> {
  const help = subHelp(argv, 'install')
  if (help !== null) return help
  let parsed: ParsedFlags
  try {
    parsed = parseSubFlags(argv, INSTALL_VALUE_FLAGS, INSTALL_BOOL_FLAGS)
  } catch (e) { return usageFail((e as Error).message) }
  if (parsed.rest.length > 0) return usageFail(`未知参数：${describeArgs(parsed.rest)}`)
  // G1：--pretty 已实现（原拒绝点在 parseSubFlags 的 throw）。
  if (parsed.flags.has('--pretty')) setPretty(true)
  const schedule = parsed.values['--schedule']
  if (schedule === undefined) {
    return usageFail('缺少 --schedule CRON（5 段：分 时 日 月 周）', '例如：qiyu sync install --schedule "*/30 * * * *"')
  }
  // ⚠️ cron 解析必须**先于一切 I/O**（2026-10-29 实测修）：闭集（`--schedule` 的语法）
  // 校验写在 probeSynced 之后时，未同步过的库上 `sync install --schedule '不是 cron'`
  // 报的是 `sync_not_run`（退出码 1，「先去跑一次同步」）—— 而真正错的是参数，Agent 会
  // 照 hint 去跑一次全量同步、再回来才看到 cron 错误（白跑一轮，且第一次的报错指向
  // 了错误的动作）。query 的 `--table` 早已是同款次序（「闭集校验先于一切 I/O」）。
  // 渲染走 describeArgs：`--schedule ''` 否则是「实际 1 段：」冒号后空白。
  try {
    parseCron(schedule)
  } catch (e) { return usageFail((e as Error).message) }
  const yes = parsed.flags.has('--yes')

  let platform: Platform
  try {
    platform = currentPlatform()
  } catch (e) { return usageFail((e as Error).message) }

  // 前置探测（dry-run 与 --yes 都查：dry-run 应当预测成功）
  let config: Parameters<typeof openStore>[0]
  let path: string
  let backend: string
  let profileFlag: string | undefined
  let backendFlag: string | undefined
  try {
    const r = resolveConfig({ db: parsed.values['--db'], profile: parsed.values['--profile'], backend: parsed.values['--backend'] })
    config = r.config; path = r.path; backend = r.backend; profileFlag = r.profileFlag
    backendFlag = r.backendFlag
    // ⚠️ 同 syncStatus：带 kind 的错误（config_insecure）必须如实透出。
  } catch (e) { return failFromTagged(e) }
  const probe = await probeSynced(config, path, profileFlag, backendFlag)
  if (probe !== null) return probe

  // 计划生成（cron 解析 / 平台映射失败 → usage）
  let plan
  try {
    const entry = process.argv[1]
    plan = planInstall(platform, schedule, {
      home: homedir(),
      exec: entry ? [process.execPath, entry] : ['qiyu'],
      // 修复批 4 #4 + 批 6 #1：调度命令与前置探测必须是**同一个库** —— 显式 flag 原样
      // 透传（批 4）；env 派生的存储定位把解析结果固化为稳定参数（批 6，launchd/schtasks
      // 不继承 shell 环境变量，env 派生不固化会让调度任务跑默认库）。配置文件 store.path
      // 与内置默认值仍不固化（调度任务读得到 HOME 下的配置文件；默认值固化会引入漂移）。
      storeArgs: storeArgsFor(parsed, { path, backend }),
    })
  } catch (e) { return usageFail((e as Error).message) }

  // 部署事实（批 6 #1 连带，写进 dry-run 与 --yes 两路输出）：调度条目不继承 shell 环境。
  const envNote = '调度条目不继承你的 shell 环境：若凭证走 QIYU_APP_KEY / QIYU_APP_SECRET，'
    + '请确认其对该调度上下文可用（launchd 的用户域不含 shell rc 变量）——本条目不写入任何凭证。'

  if (!yes) {
    return ok({
      platform, schedule, dry_run: true,
      entries: plan.entries,
      commands: plan.commands.map((c) => ({ command: commandText(c), executed: false, ok: null, error: null })),
      notes: [...plan.notes, envNote, '这是 dry-run：未写入任何文件、未执行任何命令。加 --yes 实际安装。'],
    }, { field_notes: syncInstallFieldNotes('install-dry') })
  }

  // --yes：写文件 + 执行命令（逐条记结果，失败不中断、退出码如实报 1）
  const installed: string[] = []
  for (const e of plan.entries) {
    mkdirSync(dirname(e.path), { recursive: true })
    // C2-pg：调度条目可能嵌入含密码的连接串（--db postgres://…）。systemd user unit
    // 的默认 0644 会让同机其他用户读到密码 —— 条目一律 0600（文件路径无密码，收紧无害）。
    writeFileSync(e.path, e.content, { mode: 0o600 })
    try { chmodSync(e.path, 0o600) } catch { /* Windows 上 chmod 是尽力而为 */ }
    installed.push(e.path)
  }
  const cmdResults: Array<{ command: string; executed: boolean; ok: boolean; error: string | null }> = []
  for (const c of plan.commands) {
    try {
      runScheduleCommand(c)
      cmdResults.push({ command: commandText(c), executed: true, ok: true, error: null })
    } catch (e) {
      cmdResults.push({ command: commandText(c), executed: true, ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }
  const code = ok({
    platform, schedule, dry_run: false,
    installed, commands: cmdResults, notes: [...plan.notes, envNote],
  }, { field_notes: syncInstallFieldNotes('install-real') })
  return cmdResults.some((c) => !c.ok) ? 1 : code
}

async function syncUninstall(argv: string[]): Promise<number> {
  const help = subHelp(argv, 'uninstall')
  if (help !== null) return help
  let parsed: ParsedFlags
  try {
    parsed = parseSubFlags(argv, [], UNINSTALL_BOOL_FLAGS)
  } catch (e) { return usageFail((e as Error).message) }
  if (parsed.rest.length > 0) return usageFail(`未知参数：${describeArgs(parsed.rest)}`)
  // G1：--pretty 已实现（原拒绝点在 parseSubFlags 的 throw）。
  if (parsed.flags.has('--pretty')) setPretty(true)
  const yes = parsed.flags.has('--yes')

  let platform: Platform
  try {
    platform = currentPlatform()
  } catch (e) { return usageFail((e as Error).message) }

  const plan = planUninstall(platform, { home: homedir() })

  if (!yes) {
    return ok({
      platform, dry_run: true,
      remove: plan.remove,
      commands: plan.commands.map((c) => ({ command: commandText(c), executed: false, ok: null, error: null })),
      // 条件键：只有 linux 有「删完之后」的命令（daemon-reload），其余平台不出现。
      ...(plan.postRemoveCommands.length > 0
        ? { post_remove_commands: plan.postRemoveCommands.map((c) => ({ command: commandText(c), executed: false, ok: null, error: null })) }
        : {}),
      notes: [...plan.notes, '这是 dry-run：未删除任何文件、未执行任何命令。加 --yes 实际卸载。'],
    }, { field_notes: syncInstallFieldNotes('uninstall-dry') })
  }

  // 「装没装」的判据：darwin/linux 看条目文件是否存在；win32 没有文件条目可探测
  // （plan.remove 恒为空），任务是否存在只能由 schtasks /Delete 本身回答 —— 不存在时
  // 它报错、落进 commands[].ok=false。所以 win32 一律执行卸载命令，否则已安装的任务
  // 永远删不掉，还会被误报成「未安装」。
  const anyInstalled = plan.remove.some((r) => r.exists)
  const willRun = anyInstalled || platform === 'win32'
  const cmdResults: Array<{ command: string; executed: boolean; ok: boolean; error: string | null }> = []
  const runOne = (c: string[]): void => {
    try {
      runScheduleCommand(c)
      cmdResults.push({ command: commandText(c), executed: true, ok: true, error: null })
    } catch (e) {
      cmdResults.push({ command: commandText(c), executed: true, ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }
  if (willRun) {
    // 卸载次序：先停调度器（unload/disable），再删文件，最后跑「删完之后」的命令。
    for (const c of plan.commands) runOne(c)
  }
  const removed: string[] = []
  const absent: string[] = []
  for (const r of plan.remove) {
    rmSync(r.path, { force: true })
    if (r.exists) removed.push(r.path)
    else absent.push(r.path)
  }
  if (willRun) {
    // ⚠️ postRemoveCommands（linux 的 daemon-reload）必须在删除之后 —— 见 planUninstall
    // 的注释：提前跑等于重新加载即将被删的 unit，删完后再没人让 systemd 忘掉它。
    for (const c of plan.postRemoveCommands) runOne(c)
  }
  const code = ok({
    platform, dry_run: false, removed,
    absent: absent.length > 0 ? absent : undefined,
    commands: cmdResults, notes: willRun ? plan.notes : ['未安装（无条目文件）：未执行任何命令。'],
  }, { field_notes: syncInstallFieldNotes('uninstall-real') })
  return cmdResults.some((c) => !c.ok) ? 1 : code
}

export async function syncCommand(argv: string[]): Promise<number> {
  setPretty(false) // G1：每条命令入口重置输出格式 —— 同一进程内多次 run（测试）不残留上一条命令的开关。
  const [sub, ...rest] = argv
  // ⚠️ 无子命令 = 用法错误（退 2 + JSON）—— 见 store.ts 同款注释（2026-11-07 审查：
  // 四个命令族曾与 `--help` 共用分支，裸文本进 stdout、退 0，与顶层和 api/auth 相反）。
  if (sub === undefined) {
    return usageFail(`用法：qiyu sync <tasks|run|status|coverage|verify|install|uninstall> [参数]`
      + '（`qiyu sync --help` 查看全部）')
  }
  if (sub === '--help' || sub === '-h') {
    const problem = helpArgsError(rest, SYNC_SPECS.flatMap((sp) => sp.flags), '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(USAGE)
    return 0
  }
  // G1：--pretty 是输出开关，必须写在具体子命令之后（`sync status --pretty`）。
  if (sub === '--pretty') {
    const problem = helpArgsError(rest, SYNC_SPECS.flatMap((sp) => sp.flags))
    if (problem !== undefined) return usageFail(`${problem}。--pretty 不接受额外参数`)
    const badPos = prettyPositionalProblem(rest, SYNC_SPECS)
    if (badPos !== undefined) return usageFail(badPos)
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(USAGE)
      return 0
    }
    // ⚠️ 位置参数一律按「顺序写反」引导（2026-11-07 审查）—— 见 db.ts 同款注释。
    return usageFail(prettyAfterSubcommand('sync'))
  }
  if (sub !== 'tasks' && sub !== 'run' && sub !== 'status' && sub !== 'coverage' && sub !== 'verify'
    && sub !== 'install' && sub !== 'uninstall') {
    return usageFail(`未知子命令：${sub}\n可用子命令：tasks、run、status、coverage、verify、install、uninstall`)
  }
  if (sub === 'run') return runSyncRun(rest)
  if (sub === 'status') return syncStatus(rest)
  if (sub === 'coverage') return syncCoverage(rest)
  if (sub === 'verify') return syncVerify(rest)
  if (sub === 'install') return syncInstall(rest)
  if (sub === 'uninstall') return syncUninstall(rest)
  // —— tasks ——
  // ⚠️ 用 `sync tasks` **自己**的 spec（`subHelp`），不是全族并集（Codex PR #69 第四轮）：
  // 并集会把兄弟命令的 flag（`--full` / `--db`）当成合法参数，`sync tasks --full --help`
  // 退 0 打印帮助，而正常解析与 `skill check` 都判它非法 —— 运行时与契约校验再次分叉。
  const tasksHelp = subHelp(rest, 'tasks')
  if (tasksHelp !== null) return tasksHelp
  // G1：--pretty 已实现 —— 原拒绝点开启缩进输出。
  if (rest.includes('--pretty')) setPretty(true)

  try {
    const parsed = parseSubFlags(rest, TASKS_VALUE_FLAGS)
    if (parsed.rest.length > 0) return usageFail(`未知参数：${describeArgs(parsed.rest)}`)
  } catch (e) { return usageFail((e as Error).message) }

  // tasks：只暴露声明元数据，函数字段（fetch/write/enrich）不进 JSON。
  // sensitive_columns（D 高-1/F 中-2）：按 tableByName 取该表的 PII 列清单 —— 这是
  // `sensitive: true` 标记的**运行时出口**（E 的 `db describe` 之外，Agent 现在就能
  // 从 sync tasks 知道哪些列不该 SELECT *）。闭集来自 schema.ts 的列声明，不按名称泛化。
  const tasks = SYNC_TASKS.map((t) => ({
    id: t.id,
    table: t.table,
    kind: t.kind,
    watermark: { field: t.watermark.field, initial: t.watermark.initial },
    maxWindowDays: t.maxWindowDays ?? null,
    overlapDays: t.overlapDays ?? null,
    primaryKey: t.primaryKey,
    sensitive_columns: (tableByName(t.table)?.columns ?? [])
      .filter((c) => c.sensitive === true).map((c) => c.name),
  }))
  const unsupported = UNSUPPORTED_DATASETS.map((u) => ({ id: u.id, unsupported: u.reason }))
  return ok({ tasks, unsupported }, { field_notes: tasksFieldNotes() })
}

export { SYNC_RUN_USAGE }
