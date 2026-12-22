// src/commands/sync-run.ts —— D-T13：sync run 的编排层。
// 职责（spec §三/§七 + 多任务审查的派发义务）：
//   ① fetchZip 生产接线：sessions 任务的下载通道在本层注入 —— 全局 fetch 拉 ZIP 二进制
//      （下载链接是带签名的临时 URL，服务端已授权，不附加 query；凭证缺失在编排入口
//      已显式失败，管线不会进入）。
//   ② 任务排序：显式拓扑序 + 分组交错 —— 按 orderTasks 的 rank 分层执行（层间升序、
//     层内 rotated 批（runRotated）先行 + plain 逐个）：dim(0) → reports/tickets/
//     sessions(1) → knowledge（items/points(2) 先于 categories(3)，驱动序来自 items
//     落库；显式排序不靠报错兜底）。dim 先于报表是硬约束：staff_salary_detail 按
//     staff 表逐客服驱动，缺 dim 首跑必败。
//   ③ robotId 注入：StoreConfig.options.knowledgeRobotIds（number[]）在配置层透传、
//      本层传给 categories 任务消费（发现盲区的手工兜底路径）。
//   ④ --pretty（G1 已实现）：输出缩进开关，写在子命令之后；解析循环收下它
//      （见 RUN_BOOL_FLAGS 分支的 `|| a === '--pretty'`），开启动作在命令层。
//   ⑤ 退出码：任一任务 complete/partial（部分成功）→ 0；全部 failed → 1；用法 → 2。
//   ⑥ 中断裁决：不装 signal handler —— 事务边界是安全点，进程被 kill 时 DuckDB 回滚、
//      水位不推，下次 run 从水位续跑（红线 3 钉死用例覆盖）。
import { openStore } from '../store/index.js'
import { resolveStoreConfig, currentStoreEnv } from '../store/config.js'
import { fileProfile, configPathFor, loadConfigFile, type LoadedConfig } from '../core/config.js'
import { judgeId, idProblemText } from '../core/ids.js'
import { resolveCredentialsUsingFile, currentCredentialEnv } from './credentials-source.js'
import { RateGate } from '../sync/rate-gate.js'
import { runTask, runRotated, carryMarkedGapInto } from '../sync/engine.js'
import { SYNC_TASKS, taskById } from '../sync/registry.js'
import type { SyncTask, RunCtx, TaskRunResult } from '../sync/types.js'
import { readWatermark } from '../sync/state.js'
// callPaced 静态导入（范围外发现③）：wireCategories 的注入路径也必须过任务层的限频闸门 ——
// 该接口（ai.knowledge.getCategoryTree）限频 1 次/秒，裸 call 不落冷却行。
import { callPaced } from '../sync/tasks/pace.js'
import { DAY_MS, parseTimeArg, msToShanghaiIso, shanghaiIso, shanghaiDayStart, shanghaiYesterdayStart } from '../core/time.js'
import { resolveMonthFlags } from '../core/month.js'
import { ok, fail, usageFail, failFromTagged, describeArgs, setPretty, DB_ARG_PLACEHOLDER } from '../output.js'
import { thrownToExit } from './store.js'
import { classifyOpenFailure, openFailureHint } from '../store/retry.js'
import { redactConnString } from '../core/db-uri.js'
import { storeNotInitializedHint } from './store-precheck.js'
import { runFieldNotes } from './sync-notes.js'
import type { Store } from '../store/types.js'
import { GLOBAL_FLAGS, STORE_FLAGS, renderFlagNames, valueFlagNames } from './spec-types.js'
import type { FlagSpec } from './spec-types.js'

/**
 * `sync run` 的业务 flag。事实源是这份常量：解析器的值位判定与「可用：…」错误文案
 * 都从它派生，`sync.ts` 的 `SYNC_SPECS` 也引用它（不另写一份）。
 *
 * ⚠️ `--since/--until` 是值位；`--full/--quiet` 是布尔。`--db/--profile/--backend`
 * 走 `STORE_FLAGS`（与 `parseStoreFlags` 同一份）——`sync run` 自己解析这三个 flag
 * （不走 `parseStoreFlags`：它要连同 `--since/--until` 一起按值位处理）。
 *
 * ⚠️ **数组顺序就是「可用：…」文案的顺序**（历史文案是 `--full --since --until --quiet
 * --db --profile --backend`，逐字被既有输出依赖）：不要按「先布尔后值位」重排。
 */
export const RUN_FLAGS: FlagSpec[] = [
  { name: '--full', kind: 'bool' },
  { name: '--since', kind: 'value' },
  { name: '--until', kind: 'value' },
  // 月报取数（2026-12-04）：`--month YYYY-MM` 等价于 --since/--until 两端（左闭右开）。
  { name: '--month', kind: 'value' },
  { name: '--quiet', kind: 'bool' },
  ...STORE_FLAGS,
]

/** 值位 flag 名（`--since/--until/--db/--profile/--backend`）。 */
const RUN_VALUE_FLAGS = valueFlagNames(RUN_FLAGS)
/** 布尔 flag 名（`--full/--quiet`）。 */
const RUN_BOOL_FLAGS = RUN_FLAGS.filter((f) => f.kind === 'bool').map((f) => f.name)
/**
 * 「可用：……」清单。⚠️ **分隔符是空格**（不是「、」）——这行文案逐字被既有输出依赖，
 * 不得改分隔符。
 */
const RUN_AVAILABLE = renderFlagNames(RUN_FLAGS, { separator: ' ' })

// E 起时间助手下沉 core/time（query/ 不得 import sync/，两域同源）；本层保留
// re-export —— 既有导入点（commands/sync.ts 等）与测试不破。
export { parseTimeArg, msToShanghaiIso }

/** 引擎产出的毫秒区间 → 上海 ISO 区间数组。 */
function rangeOut(r: { start: number; end: number }): [string, string] {
  return [shanghaiIso(r.start), shanghaiIso(r.end)]
}

/**
 * 任务分层 rank（orderTasks 与执行分层共用的唯一来源，审查裁定：不靠报错兜底）。
 * 键序：dim(0) → windowed 报表/工单/会话(1) → knowledge.items/points(2) →
 * knowledge.categories(3，驱动序来自 items 落库)。
 */
function taskRank(t: SyncTask): number {
  if (t.id.startsWith('dim.')) return 0
  if (t.id === 'knowledge.categories') return 3
  if (t.id.startsWith('knowledge.')) return 2
  return 1
}

/**
 * 显式任务排序：按 taskRank 分层（键序见上）。
 * 调用方传入的任务 id 顺序仅决定同层内次序（sort 稳定）；缺省（全量跑）按注册表声明序。
 */
export function orderTasks(tasks: SyncTask[]): SyncTask[] {
  return [...tasks].sort((a, b) => taskRank(a) - taskRank(b))
}

/**
 * fetchZip 生产接线（T10 报告的接线义务）：全局 fetch 拉 ZIP 二进制字节。
 * 修复批 4 #9：**必须有超时** —— 签名 URL 挂起时 `sync run` 会永久挂住、写锁不释放
 *（abort 后引擎记 fetch_failed gap、水位冻结，锁由 finally 清掉）。
 * `AbortSignal.timeout` 是 Node ≥17.3 的内置能力（engines 已声明 ≥20.12）。
 */
const DOWNLOAD_TIMEOUT_MS = 120_000

/**
 * 导出包下载的字节上限（**防跑飞的近似护栏，不是容量保证**）：旧实现无条件 `arrayBuffer()`
 * 把整包读进内存，签名 URL 指向异常大的对象时进程被 OOM 杀掉 —— 被杀的一刻本轮结果、
 * `may_have_applied` 标记与 gap 全都不会产出，锁只能等进程退出后由 takeover 清掉。
 * 量级依据（实测样本 `private/raw/session.txt`）：会话导出 1 天窗解压后 83.4 MB（4687 会话），
 * 窗口上限 6 天 → 合法导出压缩后远小于此。与查询侧 `MAX_RESULT_BYTES`（32 MiB）不同口径：
 * 那条挡的是回给 Agent 的正文，这条挡的是要落库的导出包。
 */
export const MAX_ZIP_DOWNLOAD_BYTES = 256 * 1024 * 1024

const mibText = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`

/** 超限错误：点名阶段、上限与已收字节，并给出可执行的恢复动作（缩小窗口，不是重跑同一窗）。 */
function zipTooLarge(stage: string, limitBytes: number, gotBytes: number): Error {
  return new Error(`导出包${stage}超过上限（上限 ${mibText(limitBytes)}，${stage}约 ${mibText(gotBytes)}）` +
    '——已中止，本窗业务数据未落库（水位不推进，缺口照常记入）。'
    + '请用 `qiyu sync run sessions.export --since <起> --until <止>` ' +
    '缩小单次窗口分批同步（同窗重跑只会拿到同样大的包）')
}

/**
 * 下载 ZIP 字节（`maxBytes` 是注入面：生产用 `MAX_ZIP_DOWNLOAD_BYTES`，测试用小值验护栏）。
 * 流式累计计数是真正的判据 —— `content-length` 可能缺失、也可能与实收不符，只当快速失败用。
 */
export async function downloadZip(url: string, maxBytes = MAX_ZIP_DOWNLOAD_BYTES): Promise<Uint8Array> {
  let res: Response
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  } catch (e) {
    // AbortError/TimeoutError → 中文可读消息（由引擎的 failDetail 包装后进 gap detail）
    if ((e as { name?: string }).name === 'TimeoutError' || (e as { name?: string }).name === 'AbortError') {
      throw new Error(`导出包下载超时（${DOWNLOAD_TIMEOUT_MS / 1000} 秒未完成）：` +
        '下载链接可能已失效或网络不可达，重跑本任务即可（导出结果在服务端可复用）')
    }
    throw e
  }
  if (!res.ok) {
    throw new Error(`导出包下载失败：HTTP ${res.status}（链接可能已失效——重新同步即可）`)
  }
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    // 声明超限：不读 body，但要取消它释放连接（undici 要求 consume 或 cancel 才能可靠释放连接；
    // 取消失败不掩盖超限错误）—— CodeRabbit recheck15 minor
    try { await res.body?.cancel() } catch { /* 已确定要抛超限错误 */ }
    throw zipTooLarge('声明大小', maxBytes, declared)
  }
  if (res.body === null) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) throw zipTooLarge('实收大小', maxBytes, buf.byteLength)
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      // 超限就掐断连接（不 cancel 会一直收下去）；取消失败不掩盖超限错误
      try { await reader.cancel() } catch { /* 已确定要抛超限错误 */ }
      throw zipTooLarge('累计下载', maxBytes, total)
    }
    chunks.push(value as Uint8Array)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.byteLength }
  return out
}

/** 给 sessions 任务包装 fetch：把 fetchZip/pollIntervalMs/maxPolls 注进 FetchCtx（T10 的注入面）。 */
function wireSessions(task: SyncTask, opts: { maxPolls?: number }): SyncTask {
  if (task.id !== 'sessions.export') return task
  const orig = task.fetch
  return {
    ...task,
    fetch: async (w, c) => orig(w, {
      ...c,
      fetchZip: downloadZip,
      ...(opts.maxPolls !== undefined ? { maxPolls: opts.maxPolls } : {}),
    } as typeof c),
  }
}

/**
 * 给 knowledge.categories 包装 fetch：注入手工 robotId（StoreConfig.options.
 * knowledgeRobotIds）——发现盲区的兜底（知识库为空的机器人不在 items 驱动序里）。
 * 注入语义：items 驱动失败（表空）时改用注入 id 逐机器人拉取；items 非空时注入
 * id 不生效（避免伪造驱动行污染 items 表）。
 */
function wireCategories(task: SyncTask, robotIds: number[], clock: () => number): SyncTask {
  if (task.id !== 'knowledge.categories' || robotIds.length === 0) return task
  const orig = task.fetch
  return {
    ...task,
    fetch: async (w, c) => {
      try {
        return await orig(w, c)
      } catch (e) {
        if (!/knowledge_items 表为空/.test((e as Error).message)) throw e
      }
      // 注入路径：行拍平消费任务层的共享实现（flattenCategoryTree），不复制投影；
      // 取数走任务层的 callPaced —— `ai.knowledge.getCategoryTree` 限频 1 次/秒，
      // 裸 call 会让远端 14009 不落冷却行、本地令牌桶的拒绝直接冒泡成 fetch_failed gap
      // （B 高-1 的同一口径：所有任务层取数都必须经 callPaced）。
      const { flattenCategoryTree } = await import('../sync/tasks/knowledge.js')
      const nowIso = new Date(clock()).toISOString()
      const rows: Record<string, unknown>[] = []
      for (const rid of robotIds) {
        const res = await callPaced('ai.knowledge.getCategoryTree', { robotId: rid }, c)
        flattenCategoryTree(String(rid), res.payload, rows, nowIso)
      }
      return { rows, apiCount: rows.length }
    },
  }
}

/**
 * 从配置文件读 `profiles.<name>.robots` 的 robotId 列表（G1 兜底来源）。
 *
 * ⚠️ 只取**键**（robotId），显示名是给人看的、注入面用不着。
 * ⚠️ 畸形配置（无 kind）返回 `[]`：本函数是**兜底**，不是主路径 —— 上面
 * `resolveStoreConfig` 已经对同一份文件做过权限裁决与结构校验（含凭证且过宽
 * 会在此前抛出），这里再报一遍只会把同一个问题说两遍。
 * ⚠️ **必须带上与库侧同一份 `loaded`**（Codex recheck27 评审 P2-2）：此前本函数不带
 * `loaded` → `fileProfile` 会**再读一次**配置文件 —— robots 的档位与键来自另一份修订，
 * 而库与凭证来自第一次读的修订；两次读之间配置被改档（`auth login` 是原子 rename 换入）
 * 就会得到「A 的库 + A 的凭证 + B 的 robots」。带上 `loaded` 后与库同源（不再读文件、
 * 不再做权限裁决 —— 裁决随读取同源）。
 * ⚠️ `fatal`（`config_insecure`）仍不吞：未带 `loaded` 的调用方（若有）走的是
 * `loadConfigChecked`，读失败时 `fileProfile` 把它带出来。把它折进 `[]` 会让 robotId
 * 注入面在危险状态下静默失效；向上抛（带 kind）由外层 `thrownToExit` 按 `config_insecure`
 * 出 1。
 */
function robotsFromConfig(
  configPath: string, profileFlag: string | undefined, loaded?: LoadedConfig,
): number[] {
  // 空串口径与 resolveStoreConfig 同源（core/config.ts 的 nonEmptyValue 是唯一实现）：
  // `--profile`/`QIYU_PROFILE` 的显式空取值不得变成一个名叫空串的档。
  // flag 与 env 各走各的槽位（与 credentials-source 同形），优先级由 resolveProfileName 定。
  const r = fileProfile(configPath, process.env.QIYU_PROFILE, profileFlag, loaded)
  if (r.fatal !== undefined) throw r.fatal
  // 键的形态（正安全整数）已由 parseConfig 在**配置解析处**判定（core/ids.ts 的 judgeId，
  // 唯一判据）：能走到这里的键必然合法，Number() 不会再舍入、也不会静默丢掉 0
  // （Codex recheck23 P2-2）。这里仍逐个走 judgeId 而不是 map(Number)：判据只有一处。
  const ids: number[] = []
  for (const k of Object.keys(r.profile?.robots ?? {})) {
    const j = judgeId(k)
    if (!j.ok) {
      // 不可达：带非法键的配置在 parseConfig 就被拒了（fileProfile 读不出这种档）。
      // 真到了这里说明有人绕过了配置解析 —— 宁可炸，也不静默拿一个残缺的 robot 集合去同步。
      throw new Error(
        `配置文件 profiles.${r.profileName}.robots 的键 ${JSON.stringify(k)} ${idProblemText(j.problem)}`)
    }
    ids.push(j.value)
  }
  return ids
}

/** 任务条目 → 输出形态（spec §七字段名）。
 *
 * 导出供测试**推导**真实键集：`runFieldNotes()` 的 `tasks[].x` 路径必须都落在
 * 这里的返回对象上，否则 Agent 会照图例去找一个不存在的字段。键集手抄在测试里
 * 就是假护栏 —— 删掉这里的键，手抄的清单不会跟着红。 */
export function taskOut(r: TaskRunResult, watermark: string | null, lastSyncedAt: string | null,
  notes: string[] = []) {
  return {
    task: r.taskId,
    status: r.status,
    windows: r.windows,
    rows: r.rows,
    resolved_range: rangeOut(r.resolvedRange),
    watermark,
    last_synced_at: lastSyncedAt,
    // gap 区间与 resolved_range 同走上海 ISO（E 中-2/C-11：时间形态在命令层统一，
    // 不动引擎——引擎产出的毫秒字符串在格式化层转换）。
    gaps: r.gaps.map((g) => ({
      range: [msToShanghaiIso(g.rangeStart), msToShanghaiIso(g.rangeEnd)],
      reason: g.reason, detail: g.detail,
      // 危险接口请求已发出后的失败：底层请求可能已被服务端执行（判据同错误信封）——
      // 只出现 true；缺席 = 与执行无关（audit4 复评 P1：运行层要看得到这个事实）。
      ...(g.mayHaveApplied === true ? { may_have_applied: true as const } : {}),
    })),
    // 命令层的按任务说明（恒在，可为空数组）：当前唯一生产者是「请求区间早于接口下界」
    //（见 runSyncRun 的 floorNote）——把「区间不可得」与「同步故障」在输出里分开。
    notes,
  }
}

/**
 * sync run 侧的存储失败出口。
 *
 * ⚠️ **保留底层错误的 hint**（架构审查 F1）：`store_not_initialized` 有四种成因，只有
 * 「库不存在」能靠 `qiyu store init` 解决；「路径不是 DuckDB 文件」「他人库」「依赖未安装」
 * 跑 store init 会**再次失败**（`duckdb.ts:216-222` 会拒绝他人库，`depError` 的 hint 指向
 * npm install）。早先无条件改成「请先运行 store init」，把 Agent 送进
 * `sync run → store init → sync run` 死循环，且与 `store status`/`db tables` 对同一失败
 * 给出的 hint 互相矛盾。现在只在**没有**底层 hint 时补缺省建议。
 */
export function storeInitFail(e: unknown, path: string, profileFlag?: string, backendFlag?: string): number {
  const err = e as { kind?: string; message?: string; retryable?: boolean; hint?: string }
  const msg = err.message ?? String(e)
  // ⚠️ 「不是 DuckDB 文件」的判据走 `store/retry.ts` 的 `classifyOpenFailure`（2026-10-31
  // 单一实现点）—— 此前这里自己写了一份 `/not a valid DuckDB database/i` 子串判据，
  // 与 `commands/store.ts`、`query/sandbox.ts` 三处各写各的。判据的形态要求（DuckDB 原生报文、
  // 句尾锚定）见那里的注释。
  const openFailure = classifyOpenFailure(e)
  if (err.kind === 'store_not_initialized' || openFailure !== null) {
    // 成因优先于缺省建议：底层 hint（依赖缺失 / 他人库 / 权限 / 已损坏）原样保留；
    // 无底层 hint 的打开失败按 `classifyOpenFailure` 的成因取**同一份**文案
    //（与 store.ts、sandbox.ts 共用 `openFailureHint`，不再各写各的）。
    const hint = err.hint ?? (openFailure !== null
      ? openFailureHint(openFailure)
      : storeNotInitializedHint(path, profileFlag, backendFlag))
    return fail({
      code: 'store_not_initialized', kind: 'store_not_initialized',
      retryable: false,
      message: msg,
      hint,
    })
  }
  return thrownToExit(e, undefined, backendFlag, path)
}

/** sync run 的完整编排（从 flags/env 到退出码）。返回值即命令退出码。 */
export async function runSyncRun(argv: string[]): Promise<number> {
  setPretty(false) // G1：每条命令入口重置输出格式 —— 同一进程内多次 run（测试）不残留上一条命令的开关。
  const clock = (): number => Date.now()
  // —— flag 解析（store.ts 同族：值位守卫，--开头算缺值）——
  // 已知 token 集（help 分流的豁免名单）= 全局 flag + 本命令的**布尔** flag。
  // ⚠️ 不含值位：`sync run --help --since 7d` 必须报「--help 不接受额外参数」并把
  // `--since` 点出来（既有测试钉着这条次序）；值位只在下面的解析循环里消费。
  const KNOWN = new Set([...GLOBAL_FLAGS.map((f) => f.name), ...RUN_BOOL_FLAGS])

  // ⚠️ `--help` 必须先分流、且不吞额外参数（架构审查 F2）：全仓不变量是「help 永远成功、
  // 但不能把写错的参数静默吃掉」。早先这一分支写在解析循环里，于是
  // `sync run --help --bogus` 退出码 0（--bogus 被吞）、`--pretty --help` 却退出码 2
  // （先撞上 --pretty 检查）—— 同一组 token 因书写顺序得到两种结果。
  if (argv.includes('--help') || argv.includes('-h')) {
    const extra = argv.filter((a) => !KNOWN.has(a))
    if (extra.length > 0) {
      // ⚠️ 不要写「未知参数」：`--since`/`--db` 是**已知**参数，只是不能与 --help 同用。
      // 与 query.ts 的 help 分流同款措辞（CodeRabbit 复审 minor）。
      return usageFail(`--help 不接受额外参数：${describeArgs(extra)}`)
    }
    process.stdout.write(SYNC_RUN_USAGE)
    return 0
  }
  // G1：--pretty 已实现。与 help 的次序保持原样（help 分流在前）；解析循环里
  // `--pretty` 落进未知参数分支会报错，所以在 KNOWN 里收下并在原拒绝点开启。
  if (argv.includes('--pretty')) setPretty(true)

  const flags: Record<string, string> = {}
  const taskIds: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (RUN_VALUE_FLAGS.includes(a)) {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) {
        return usageFail(`${a} 缺少取值`)
      }
      // 重复出现必须报错（Codex 2026-11-10 P2）：本命令自己解析这三个 flag（不走
      // parseStoreFlags），此前直接赋值 —— `sync run --db a --db b` 静默作用在后一个库。
      if (flags[a] !== undefined) return usageFail(`${a} 重复出现：只能给一次（不做静默覆盖）`)
      flags[a] = v
      i++
    } else if (RUN_BOOL_FLAGS.includes(a) || a === '--pretty') {
      // G1：--pretty 是已实现的输出开关（布尔）。收下避免报「未知参数」。
      flags[a] = a
    } else if (a.startsWith('-')) {
      return usageFail(`未知参数：${describeArgs([a])}。可用：${RUN_AVAILABLE}`)
    } else {
      taskIds.push(a)
    }
  }
  // ⚠️ 值位 flag 的**空白取值**是用法错误，不是「没给」（2026-10-29 实测修）。
  // `flags['--since']` 此前按**真值**判（`||` / `? :`），而 `''` 是假值 —— 于是
  // `sync run --since ''` 与 `sync run --until ''` 被静默当成「没给区间」：
  //   · `--full --since ''` 直接**绕过互斥守卫**（判据 `flags['--full'] && flags['--since']`），
  //     用户以为「--full 与区间同传会报错」，实际拿到一次全量重刷、退出码 0；
  //   · 单独 `--since ''` 落到水位续跑分支，形态与不带该 flag 逐字相同。
  // 同一个输入 `query --table X --since ''` 是 usage（resolveTimeFlag 走 `!== undefined`），
  // 两个命令对同一份参数给出相反结论 —— 与 README 的空串口径（env 空串=未设置、
  // **显式** flag 空串=用法错误）一致的是 query 那一侧，故本命令对齐它。
  // 空白串（`'   '`）同样拒绝：它不是「未设置」，也不是合法时间。
  // 渲染走 describeArgs（`''` / `'   '`），否则消息会是「无法解析：。」冒号后空白。
  for (const f of ['--since', '--until'] as const) {
    const v = flags[f]
    if (v !== undefined && v.trim() === '') {
      return usageFail(`${f} 的取值不能是空串或纯空白（收到 ${describeArgs([v])}）。`
        + '要「不给区间」就别传这个 flag —— 空白取值不是合法时间，也不会被当成未设置')
    }
  }
  // ⚠️ 互斥/分支判据一律用 `!== undefined`（「给了没给」）而非真值（「值是否非空」）。
  // **边界（实测）：有了上面的空白守卫，这两个判据在本函数里已经等价** —— 空白取值
  // 在到达它们之前就被拦成 usage，`flags['--full']` 又恒是 flag 名字符串（真值即存在）。
  // 保留存在性写法是**防御性**的：日后有人挪走或收窄上面的守卫，真值判据会立刻重新
  // 分叉出「静默当成没给」分支（本轮缺陷正是这么来的）。变异验证如实记录：
  // 把这两处改回真值，全部用例**仍然绿**（等价变异，不是覆盖缺口）。
  if (flags['--full'] !== undefined && flags['--month'] !== undefined) {
    return usageFail('--full 与 --month 互斥：全量重刷不叠加区间参数')
  }
  // `--month`：换算成 --since/--until 两端（左闭右开），之后完全走既有区间逻辑；
  // 与 --since/--until 互斥（混用会得到两套区间来源）。
  const monthFlag = flags['--month']
  if (monthFlag !== undefined) {
    try {
      const r = resolveMonthFlags(
        { month: monthFlag, since: flags['--since'], until: flags['--until'] }, shanghaiIso)
      flags['--since'] = r.since
      flags['--until'] = r.until
    } catch (e) { return usageFail((e as Error).message) }
  }
  if (flags['--full'] !== undefined && (flags['--since'] !== undefined || flags['--until'] !== undefined)) {
    return usageFail('--full 与 --since/--until 互斥：全量重刷不叠加区间参数')
  }

  // —— 任务 id 校验（usage：未知 id 是参数错误）——
  const unknown = taskIds.filter((id) => taskById(id) === undefined)
  if (unknown.length > 0) {
    // ⚠️ describeArgs 渲染取值（空串 → `''`）：`sync run ''` 此前报「未知任务：」冒号后空白，
    // Agent 读不出自己传了什么（与 query 的 `未知表：''` 同族，2026-10-29 一并修）。
    return usageFail(
      `未知任务：${describeArgs(unknown)}\n可用任务：${SYNC_TASKS.map((t) => t.id).join('、')}`)
  }

  // —— store 配置解析（**先于**凭证）——
  // ⚠️ 次序即归因（Codex PR #69）：`--profile typo` 是**参数错误**（usage，退出码 2），
  // 而缺凭证是环境错误（auth_missing，退出码 1）。凭证侧按 `--profile` 选档后报
  // 「缺少 appKey」会把拼错的档名说成「没配凭证」—— 参数错误必须排在环境错误之前。
  let resolved
  // ⚠️ 库路径与凭证必须来自**同一份配置修订**（CodeRabbit recheck26 major）：
  // 两侧各读一次配置时，默认档位在两次读之间被改写（`auth login` 是原子 rename 换入）
  // 就会得到「A 的库 + B 的凭证」—— 凭证本身有效，错误检查拦不住，于是用 B 租户的凭证
  // 往 A 的库里写。故这里读一次，两侧共用（`loaded`）。
  let configPath: string
  let loadedConfig: LoadedConfig
  try {
    configPath = configPathFor()
    loadedConfig = loadConfigFile(configPath)
    resolved = resolveStoreConfig({
      flags: { db: flags['--db'], profile: flags['--profile'], backend: flags['--backend'] },
      env: currentStoreEnv(),
      configPath,
      loaded: loadedConfig,
    })
    // ⚠️ failFromTagged（不是 usageFail）：配置层会抛带 `kind: config_insecure` 的错误
    // （含凭证且权限过宽 —— 退出码 1、只能由人 chmod）。包成 usageFail 会把它降级成
    // 「改参数重来」退出码 2 并丢掉 hint，与 auth/api 那条路径的说法相反。
  } catch (e) { return failFromTagged(e) }

  // —— 凭证前置（api.ts 同族：缺凭证是环境问题 → auth_missing 退出码 1）——
  const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), {
    profile: flags['--profile'], configPath, loaded: loadedConfig,
  })
  if (!credOutcome.ok) return fail(credOutcome.error)
  const creds = credOutcome.creds

  // —— store 打开（rw 单写者）——
  // ⚠️ close 覆盖 openStore 之后的**所有**路径（B 低-1，沿 store.ts 的 C1 形态）：
  // 迁移失败 / 他人库 / 后续任何异常，连接与 DuckDB instance 都必须在 finally 释放 ——
  // 此前 close 只挂在第二个 try 的 finally 上，第一个 try（open+init）失败即泄漏。
  let store: Store | undefined
  try {
    try {
      store = await openStore(resolved.config, 'rw')
      await store.init()
    } catch (e) { return storeInitFail(e, resolved.config.path, resolved.profileFlag, resolved.backendFlag) }

    // —— 区间合成（时钟注入点：parseTimeArg 接受 clock；Nd/yesterday 已带区间，
    //     YYYY-MM-DD/ISO 只给起点 → end 取本次区间合成的 now 或配对的另一端）——
    // ⚠️ 判据用 `!== undefined`（「给了」）而非真值：上面已把空白取值拦成 usage，
    // 两边用同一种判据才不会在日后又分叉出一个静默分支。
    //
    // ⚠️ **整段只读一次时钟**（2026-11-11 CI 实测修）：`--since 1d` 由 parseTimeArg 内部
    // 的 clock() 算出 `end`，此前这个 end 被丢掉、`--until` 缺省时又调一次 clock()——
    // 两次 Date.now() 之间只要过去 ≥1ms，区间就从「1 天」变成「1 天 + ε」，
    // `sliceByMaxWindow(…, 6, 1)` 于是切出第二窗（起点 = end−1d，几乎与首窗重合），
    // 被 contained 合并；覆盖窗失败时按 skipped 结算 → `windows.total` 从 1 变 2。
    // 区间两端必须来自**同一时刻**，否则「最近 N 天」的窗数取决于解析耗时。
    const now = clock()
    const clockAt = (): number => now
    let rangeOverride: { start: number; end: number } | undefined
    const sinceRaw = flags['--since']
    const untilRaw = flags['--until']
    if (flags['--full'] !== undefined) {
      rangeOverride = { start: 0, end: now }
    } else if (sinceRaw !== undefined || untilRaw !== undefined) {
      const untilMs = untilRaw !== undefined ? parseTimeArg(untilRaw, clockAt, '--until') : null
      if (untilRaw !== undefined && untilMs === null) {
        return usageFail(`--until 无法解析：${describeArgs([untilRaw])}。支持 Nd / yesterday / YYYY-MM-DD / ISO 8601`)
      }
      const sinceMs = sinceRaw !== undefined ? parseTimeArg(sinceRaw, clockAt, '--since') : null
      if (sinceRaw !== undefined && sinceMs === null) {
        return usageFail(`--since 无法解析：${describeArgs([sinceRaw])}。支持 Nd / yesterday / YYYY-MM-DD / ISO 8601`)
      }
      // 归一：Nd/yesterday 返回完整区间（起点优先）；日期/ISO 返回时刻。
      // 单 --until（分段回补）：start=0、end=until 时刻；单 --since：start=since 时刻、
      // end=now；成对：[since 时刻, until 时刻]；--since 带 Nd 区间时用其 start。
      const start = sinceMs === null ? 0
        : typeof sinceMs === 'object' ? sinceMs.start : sinceMs
      const end = untilMs === null ? now
        : typeof untilMs === 'object' ? untilMs.end : untilMs
      if (start >= end) {
        return usageFail(
          `区间无效：解析后的起点不早于终点（start=${shanghaiIso(start)} >= end=${shanghaiIso(end)}）`,
          EMPTY_RANGE_HINT)
      }
      rangeOverride = { start, end }
    }

    // —— 任务选取与排序 ——
    const selected = orderTasks(taskIds.length > 0
      ? taskIds.map((id) => taskById(id)!)
      : SYNC_TASKS)

    // —— robotId 注入面（配置层透传，本层消费）——
    const opts = resolved.config.options as Record<string, unknown> | undefined
    const rawIds = opts?.knowledgeRobotIds
    // 校验后的注入集合：`undefined` = 配置里没有这一项（回落到 robots 键）；`[]` = 配了
    // 空数组（**不**回落，与既有行为逐字一致）。
    let injectedIds: number[] | undefined
    // 修复批 4 #10：**整数组校验** —— 任一元素不是正整数即 usageFail（退出码 2）。
    // 此前 `map(Number).filter(...)` 会把 `["abc", -1]` 静默丢成空数组：用户 typo
    // 了 robotId 却毫无反馈（注入面静默失效）。非数组的错误分支保留。
    if (rawIds !== undefined && !Array.isArray(rawIds)) {
      return usageFail('配置文件 profiles.<name>.store.options.knowledgeRobotIds 必须是数字数组')
    }
    if (Array.isArray(rawIds)) {
      // 安全整数判定（core/ids.ts 的 judgeId，唯一判据）：JSON 里的 9007199254740993 经
      // JSON.parse 已是 9007199254740992 —— 只判 `Number.isInteger` 会放行它，请求就发到
      // **另一个**机器人（Codex recheck23 P2-2）。非整数/0/负数/越界都要点名成因。
      injectedIds = []
      for (const x of rawIds) {
        // requireNumber：这一项在配置里是**数字数组**，写成字符串 "1000009" 不是同一个
        // 形态（旧判据也拒它，行为逐字保持）。
        const j = judgeId(x, { requireNumber: true })
        if (!j.ok) {
          return usageFail(
            `配置文件 profiles.<name>.store.options.knowledgeRobotIds 必须是正整数数组`
            + `（非法元素：${String(x)} ${idProblemText(j.problem)}）`)
        }
        injectedIds.push(j.value)
      }
    }
    const robotIds = injectedIds
      // ⚠️ G1 起配置里的 `profiles.<name>.robots`（`auth whoami` 输出的那份映射）
      // 是兜底来源 —— 否则它是个「声明了但没人读」的死字段。优先级：
      // store.options.knowledgeRobotIds > robots 键（向后兼容：已配 options 的
      // 行为逐字不变）。⚠️ 传 `loadedConfig`（与库/凭证**同一次读取**，Codex recheck27
      // P2-2）：不带它这里会再读一次配置文件，robots 与库/凭证可能来自两份不同的修订。
      ?? robotsFromConfig(resolved.configPath, flags['--profile'], loadedConfig)

    const dbShown = redactConnString(resolved.config.path)
    const ctxBase = {
      store,
      credentials: creds,
      gate: new RateGate(store, clock),
      clock,
      // gap detail 的恢复动作要复现本次库选择（裸命令会去操作默认库）。
      // ⚠️ db 只存脱敏形态：该字段当前只读 profileFlag/backendFlag，但原始连接串
      // 放进「可能被渲染」的结构是下一次泄露的种子（2026-12-04 自查）。
      // dbArg：被脱敏改过的那一类（含密码连接串）额外记占位符 —— 渲染命令时不能把
      // `user:***@host/db` 当参数写出去（`***` 会覆盖 PGPASSWORD、认证必失败），
      // 口径同 `output.ts` 的 `storeLocationOf`。
      storeLocation: {
        db: dbShown,
        ...(dbShown !== resolved.config.path ? { dbArg: DB_ARG_PLACEHOLDER } : {}),
        ...(resolved.profileFlag !== undefined ? { profileFlag: resolved.profileFlag } : {}),
        ...(resolved.backendFlag !== undefined ? { backendFlag: resolved.backendFlag } : {}),
      },
    }
    const onProgress = flags['--quiet'] === undefined
      ? (line: string): void => { process.stderr.write(line + '\n') }
      : undefined

    // —— 分层交错执行（高-1 修复）：selected 已按 taskRank 有序，这里按 rank 分段 ——
    // 每段内：reportDayRotation 批走 runRotated（同一天背靠背、避开同路径 30s 冷却），
    // 其余逐个 runTask。段间严格串行 ⇒ rank=0 的 dim 先落库，rank=1 的报表才驱动
    // staff 表（staff_salary_detail 缺 dim 首跑必败），knowledge 的 items/points(2)
    // 先于 categories(3)。两组不再整体前后排列（那会把 dim 排到报表之后）。
    const results: TaskRunResult[] = []
    // 按任务的「请求区间早于接口下界」说明（B 中-5 命令层补口）：
    // 声明了 windowStartFloorDays 的任务（接口物理上只提供最近 N 天，如 `ticket.search`
    // 的 `opStart` 被服务端静默钳到 now−31 天），当**整个请求区间**早于该下界时，这段历史
    // 上游给不出数据 —— 结果形态可能是任务层守卫显式失败（落 gap、partial），也可能是
    // 服务端静默改写窗口（客户端以为同步了 [a,b]，实际拿到的是别的窗口）。两种都不该让
    // Agent 误读成「同步故障」或「这段已同步」→ 本层在此补 notes 把话说在明处。
    // 判据只取「end 早于下界」（请求区间整体不可得）；与下界部分重叠（start 在下界之前、
    // end 在下界之后）的显式正数起点是引擎「原样照发」的既定语义（批 1 裁定），不在本层改写。
    const floorNotes = new Map<string, string[]>()
    if (rangeOverride !== undefined) {
      for (const t of selected) {
        if (t.windowStartFloorDays === undefined) continue
        // ⚠️ 这里**当场读钟**，不用区间合成的 `now`（Codex 2026-11-12 P2）：本 note 是在
        // 预测**引擎**的 `windowStartFloorDays` 钳制，而引擎按任务**执行时刻**的
        // `nowOf(ctx)` 计算。整轮同步若跨过上海午夜，越早的钟越容易把「明天就能拉到」
        // 说成「永远拉不到」。读得越晚越接近引擎的判据。
        const floor = clock() - t.windowStartFloorDays * DAY_MS
        if (rangeOverride.end <= floor) {
          floorNotes.set(t.id, [
            `请求区间结束于 ${shanghaiIso(rangeOverride.end)}，早于该接口可得数据的最早边界 ` +
            `${shanghaiIso(floor)}（now − ${t.windowStartFloorDays} 天）：这段区间上游物理上给不出数据 ——` +
            `结果要么是任务层守卫显式失败（落 gap、partial），要么是服务端把窗口静默改写；` +
            `两者都不代表「请求的区间已同步」，请勿据此判断数据完整。`,
          ])
        }
      }
    }
    // 非日界 `--until` + 日对齐任务（2026-11-10 审计）：末窗 end 不在上海日界 → 末残段
    // 被跳过（半日聚合不落日行），用户说「同步到 10/15 中午」却一行 10/15 都没有，
    // 而输出是 complete、gaps 为空 —— 必须用 notes 把这一条说在明处，并给出真能用的写法。
    const untilNotes = new Map<string, string[]>()
    if (rangeOverride !== undefined && untilRaw !== undefined) {
      // 与区间合成同一时刻（clockAt）：再读一次 clock 可能跨过上海日界，
      // 提示会描述一个与实际区间不同的日子。
      const untilEnd = parseTimeArg(untilRaw, clockAt, '--until')
      // 只对「日期 / ISO 时刻」这两种定点写法提示：Nd / yesterday 解析成区间（end=now），
      // 那是「最近 N 天」的常规用法，今天不满一天属既有语义（每日残段由次日 run 补全），
      // 每次都提示只会变成噪音。
      const boundary = untilEnd === null || typeof untilEnd === 'object' ? null : untilEnd
      if (boundary !== null && boundary !== shanghaiDayStart(boundary)) {
        for (const t of selected) {
          if (t.windowAlign !== 'shanghaiDay') continue
          // ⚠️ 声明了末端上限的任务（考勤/绩效 `windowEndClamp: 'shanghaiYesterday'`）：
          // 目标日已过日界但**晚于上限**时，把 --until 写到次日也拉不到 —— 增量拉取永远
          // 停在「昨天 0 点」，剩下的只能等上限自然前移（Codex 2026-11-10 第二轮 P2：
          // 旧文案一律劝「写到次日 0 点」，照做后提示消失、该日仍未同步）。
          const dayStart = shanghaiDayStart(boundary)
          if (t.windowEndClamp === 'shanghaiYesterday') {
            // ⚠️ 当场读钟（Codex 2026-11-12 P2）：本 note 预测的是引擎 `windowEndLimit`
            // = `shanghaiYesterdayStart(nowOf(ctx))`，而 `nowOf(ctx)` 是任务**执行时刻**。
            // 整轮同步跨过上海午夜时，早先采样的 now 会让上限停在昨天，提示于是误报
            // 「调整 --until 也无法拉到」——而午夜后引擎上限已前移一天，把 --until 写到
            // 次日 0 点其实能同步该整日。读得越晚越接近引擎的判据。
            const limit = shanghaiYesterdayStart(clock())
            if (dayStart >= limit) {
              untilNotes.set(t.id, [
                `--until 终点 ${shanghaiIso(boundary)} 不是上海日界（00:00），且 ` +
                `${shanghaiIso(dayStart)} 这一天不早于本任务的末端上限 ${shanghaiIso(limit)}`
                + '（该接口 endTime 不能晚于昨天 0 点，越界会被拒）：调整 --until 也无法拉到这段 ——'
                + '本任务最多同步到上限之前，之后的日期要等上限自然前移（次日）再跑增量。',
              ])
              continue
            }
          }
          untilNotes.set(t.id, [
            `--until 解析到的终点 ${shanghaiIso(boundary)} 不是上海日界（00:00）：本任务按上海`
            + '自然日对齐切窗（每窗一个整日聚合），末窗是半个自然日、按残段窗跳过（不拉、不写）——'
            + `从 ${shanghaiIso(dayStart)} 起的这一天不会进库，`
            + '结果里的 complete 与 gaps 为空不代表这一段已同步。要含该日请把 --until 写到次日 0 点'
            + '（如 --until 2026-10-16 含 10/15 整天）。',
          ])
        }
      }
    }
    const ranks = [...new Set(selected.map((t) => taskRank(t)))].sort((a, b) => a - b)
    try {
      for (const rank of ranks) {
        const layer = selected.filter((t) => taskRank(t) === rank)
        const rotated = layer.filter((t) => t.reportDayRotation)
        const plain = layer.filter((t) => !t.reportDayRotation)
          .map((t) => wireCategories(wireSessions(t, {}), robotIds, clock))
        if (rotated.length > 0) {
          results.push(...await runRotated(rotated, {
            ...ctxBase, rangeOverride, onProgress,
          }))
        }
        for (const t of plain) {
          results.push(await runTask(t, { ...ctxBase, rangeOverride, onProgress }))
        }
      }
    } catch (e) {
      // 后续任务抛出的无标记错误同样会顶掉已完成的整批结果（如 rank 1 的
      // sessions.export 记了带标记的缺口，rank 2 的任务在 markPending 撞锁耗尽）——
      // 已完成结果里的 `gaps[].may_have_applied` 必须升到这个错误上（recheck10 同款判据）。
      throw carryMarkedGapInto(e, results, '后续任务', ctxBase.storeLocation)
    }

    // —— 输出（spec §七）——
    const tasksOut = []
    try {
      for (const r of results) {
        const st = await readWatermark(store, r.taskId)
        tasksOut.push(taskOut(r, st.watermark, st.lastSyncedAt,
          [...(floorNotes.get(r.taskId) ?? []), ...(untilNotes.get(r.taskId) ?? [])]))
      }
    } catch (e) {
      // 汇总阶段逐任务读水位失败（撞锁 / 退役 / 其它 Store 错误）会把**已经跑完的**整批
      // 结果顶掉，命令出口只剩一条无标记的 Store 错误 —— 已记入的
      // `gaps[].may_have_applied` 就此消失（Codex recheck10 P1）。标记必须升到这个
      // 错误上（判据与包装的实现点唯一，在引擎里：`carryMarkedGapInto`）。
      throw carryMarkedGapInto(e, results, '汇总阶段读水位', ctxBase.storeLocation)
    }
    // 全失败判定（T13 fix 中-1）：引擎对 windowed 全窗失败权威产出 partial（'failed'
    // 只留给快照 gate 拦截路径）——「全失败」必须补判窗口级：succeeded=0 且 failed>0
    // 的任务与 status='failed' 并列计入退出码 1。
    const allFailed = results.every((r) =>
      r.status === 'failed' || (r.windows.succeeded === 0 && r.windows.failed > 0))
    const code = ok({ tasks: tasksOut, truncated: false }, { field_notes: runFieldNotes() })
    // stderr 汇总（spec §二：核对不符等在 run 结束的 stderr 汇总中列出；下界裁剪的
    // notes 同样进 stderr——--quiet 时只看 stdout 的 tasks[].notes）。
    if (flags['--quiet'] === undefined) {
      for (const r of results) {
        if (r.gaps.length > 0) {
          process.stderr.write(`[${r.taskId}] ${r.gaps.length} 个缺口：` +
            r.gaps.map((g) => g.reason).join('、') + '\n')
        }
        for (const n of untilNotes.get(r.taskId) ?? []) {
          process.stderr.write(`[${r.taskId}] 提示：${n}\n`)
        }
        for (const n of floorNotes.get(r.taskId) ?? []) {
          process.stderr.write(`[${r.taskId}] 提示：${n}\n`)
        }
      }
    }
    return allFailed ? 1 : code
  } catch (e) {
    return thrownToExit(e, resolved.profileFlag, resolved.backendFlag, resolved.config.path)
  } finally {
    // openStore 之前的失败（resolveStoreConfig/凭证/flag）已在更早的 return 处理，
    // 不会进这里；走到本 finally 时 store 可能仍为 undefined（openStore 自身抛错）。
    if (store !== undefined) await store.close()
  }
}

/**
 * 区间两端的解析（`--since` / `--until` 共用）与「区间为空」的统一判定。
 *
 * `--until YYYY-MM-DD` 解析成**该日 0 点**，区间按半开 `[start, end)` 取 —— 所以
 * 「同一天的 --since 与 --until」区间为零宽、什么都不会拉（2026-11-10 审计：此前的
 * 报错只说「start >= end」并回显两个相同的 ISO 时刻，用户看不出这是日期语义导致的）。
 * `--since 2026-09-01 --until 2026-09-20` 覆盖 9/1…9/19 —— 要含 9/20 当天，`--until` 写 9/21。
 */
const EMPTY_RANGE_HINT =
  '按半开区间 [--since, --until) 计：--since 与 --until 解析到同一时刻时什么都不拉；'
  + '`--until YYYY-MM-DD` 是该日 0 点（不包含当天）—— 要含那一天请把 --until 写到次日'

export const SYNC_RUN_USAGE = `用法：qiyu sync run [任务...] [参数]

  qiyu sync run                 增量同步全部任务（缺省 = 注册表全部）
  qiyu sync run <任务...>       只跑指定任务
  --full                        全区间重刷（与 --since/--until/--month 互斥）
  --since T --until T           指定区间；T 支持 Nd / yesterday / YYYY-MM-DD / ISO 8601
                                （相对时间与日期按 Asia/Shanghai 解析；区间按半开
                                [--since, --until) 计，--until YYYY-MM-DD 不含当天；
                                日对齐任务（报表）的 --until 请写日界，否则末残段跳过；
                                只给 --until 不给 --since 时起点是「最早」——报表这类没声明
                                接口下界的任务会从 1970 按天切出上万窗（等同 --full 的量级），
                                只补某一段请成对给 --since）
  --month YYYY-MM               上海自然月的等价写法（左闭右开 [本月 1 日, 次月 1 日)）；
                                与 --since/--until 及 --full 互斥
  --quiet                       关闭 stderr 进度
  --db / --profile / --backend  存储定位（store 命令同族）

进度与提示走 stderr；stdout 是 {tasks:[…], truncated:false}，每任务含 resolved_range
（+08:00 ISO）、gaps（同 ISO 形态）与 notes（请求区间早于接口可得下界等说明，空数组为常态）。
部分成功退出码 0；全部失败 1；用法错误 2。中断在事务边界安全（kill 后续跑）。
`
