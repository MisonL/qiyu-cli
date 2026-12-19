// src/sync/engine.ts
// D-T5：引擎核心 —— 窗口循环/配对核对/同事务落库（spec §6.1）。
// 三条红线在这里钉死：
//   红线 2（配对核对）：每窗落库后核对「过滤后应写行数 ↔ 实际写入行数」（apiCount 以
//     enrich 过滤后的应写行数为准——enrich 正当淘汰不算 mismatch，brief 内联裁定），
//     不符 → 本窗回滚 + count_mismatch gap + partial；
//   红线 3（同事务）：每窗的 写数据 + 推水位 + 清缺口 在一个 transaction 闭包内原子提交，
//     任何一步失败整体回滚，水位绝不领先于数据；
//   红线 1（主键业务键）：由任务声明与写策略吸收，引擎不做主键派生。
// 单窗失败记 gap 后继续下一窗（故障隔离）；部分失败 → partial，全失败 → failed。
// 中-2 修复（final 审查）钉进本文件的两条编排语义：
//   ① 限频「慢不是错」：本地冷却未到点不再立即记 gap 放弃本窗 —— 按 retryAfter 等待
//     （ctx.sleep 注入可测）后有界重试本窗；预算耗尽才记 rate_limit_local gap。
//   ② 失败窗不越过：水位只在「连续成功窗序列」上推进 —— 失败窗截断序列后水位冻结
//     在断链前的末端（后续窗照常执行/落库），增量续跑从冻结处回补失败窗，不再永久越过。
//
// 全场景审查（修复批 1）在本文件收敛的语义：
//   · B 中-5 `--since` 优先于水位：给出 rangeOverride（--full/--since/--until）时
//     起点即调用方给的起点，水位不参与抬升 —— 回补语义不被静默缩成一窗；
//   · B 中-3 失败窗有界重试：fetch/落库失败先按固定间隔重试 2 次，超限才记 gap；
//   · B 中-4 写者撞锁重试：所有 store 事务在 store_locked/Conflicting lock 上有界重试；
//   · B 中-6 限频闸门键 = endpoint id（task.endpoint，缺省 task.id），同路径任务共享冷却；
//   · B 低-2 冷却等待封顶（clampGateWait）：坏冷却行算出的天文数字不把同步挂死；
//   · C 高-1 快照成功清 gap；E 高-2 快照失败的 windows 计数与 status 一致；
//   · E 中-1 写者锁：任务开始盖 locked_by/locked_at、结束（含异常）清空。
//
// T2 裁定接线：sliceByMaxWindow 在截断末窗场景会补出被前一窗重叠端完全覆盖的包含窗
//（如 [62,63]⊂[60,63]）——引擎循环跳过 `cur.start >= prev.end − overlapMs` 的窗，
// 省一次 API 调用，数据不变。
// T2 低-1 防御接线：maxWindowDays ≤ 0 在引擎入口即抛（windowMs ≤ 0 无意义）。
import type { Range } from './windowing.js'
import type { Store, WriteTx } from '../store/types.js'
import {
  readWatermark, markPending, advanceWatermark, recordGap, clearGap, clearLock,
} from './state.js'
import type { WatermarkState } from './state.js'
import { sliceByMaxWindow } from './windowing.js'
import { isLockError } from '../store/retry.js'
import { storeInitCommand, syncRunCommand, syncStatusCommand, withDbArgContract } from '../output.js'
import { clampGateWait } from './rate-gate.js'
import { byIdOrUndefined } from '../core/registry/index.js'
import { msToShanghaiIso } from '../core/time.js'
import { shanghaiDayIso, shanghaiDayStart, shanghaiYesterdayStart } from './day.js'
import type {
  SyncTask, RunCtx, TaskRunResult, GapInfo, WindowRef, FetchCtx, FetchResult, TaskGapReason,
} from './types.js'

const DAY = 86_400_000

/** 回看毫秒数：水位续跑的起点回退量（overlapDays 天；0 = 不回看）。 */
const overlapDaysOf = (task: SyncTask): number => (task.overlapDays ?? 0) * DAY

/**
 * 窗口级 gap 的 reason —— **完整值域 = 引擎侧失败原因 ∪ 任务层业务提示**
 * （`sync_gaps.reason` / `gaps[].reason` 的取值都来自这两组）。
 *
 * ⚠️ 2026-10-27 修：此前 `WindowGapReason` 只声明引擎侧四个，任务 `gapHint.reason`
 * 是 `string` 且落库处用 `as WindowGapReason` 强转 —— 类型对运行时谎报（业务 reason
 * 真实存在于库里），且这些值全仓无图例。现在两组都是 `as const` 数组（可导出、
 * 可被测试逐项核对），README 图例由 `tests/sync-enums.test.ts` 双向钉住。
 */
export const ENGINE_GAP_REASONS = [
  'count_mismatch',     // 写入意图行数 ≠ API 声明行数（事务已回滚）
  'fetch_failed',       // 取数失败（有界重试后仍失败，本窗未写入）
  'write_failed',       // 落库失败（事务已回滚，本窗未写入）
  'rate_limit_local',   // 本地限频冷却未到点（持久化冷却）
] as const
export type EngineGapReason = typeof ENGINE_GAP_REASONS[number]
export type WindowGapReason = EngineGapReason | TaskGapReason

/** 盖在 sync_state.locked_by 上的进程标识（E 中-1：status 的 locked 字段据此为真）。 */
const lockOwner = (): string => `pid ${process.pid}`

/** 引擎自己的「现在」：ctx.now 优先（命令层给任务层固定 clock 时引擎仍可用真实时刻）。 */
const nowOf = (ctx: RunCtx): number => (ctx.now ?? ctx.clock)()

/** 限频闸门的键（B 中-6）：任务声明的全部 endpoint，缺省回退 `endpoint ?? id`。 */
const gateKeysOf = (task: SyncTask): string[] =>
  task.gateEndpoints !== undefined ? [...task.gateEndpoints] : [task.endpoint ?? task.id]

/**
 * 首跑起点的合理下界（C 中-2）：起点是 0（或负数）时它是「从头开始」的**哨兵**，
 * 不是真实日期 —— 1970 年没有任何数据，而 `ticket.search` 的 `opStart` 还会被服务端
 * **静默钳到「now − 31 天」**（发 start=0 等于把窗口的解释权交给服务端，客户端以为
 * 「从最早开始」，实际拿到的是被改写过的窗口）。任务声明 `windowStartFloorDays` 后，
 * 哨兵起点被抬到 `now − N 天`，抬升结果如实回显在 resolved_range 里（不静默）。
 * 显式给**正数**起点（--since/--until）则原样照发，绝不改写调用方的区间。
 * ⚠️ 请求的 end 早于下界时（如 `--until` 指向 40 天前）**不抬升** —— 那段历史该接口
 * 物理上给不出，抬升会把「请求了拿不到的数据」静默变成「0 窗 complete」；保持哨兵起点
 * 让任务层守卫显式失败（落 gap、可见），绝不静默成功。
 */
function floorRangeStart(task: SyncTask, rangeStart: number, rangeEnd: number,
  nowMs: number): number {
  if (task.windowStartFloorDays === undefined || rangeStart > 0) return rangeStart
  const floor = nowMs - task.windowStartFloorDays * DAY
  return rangeEnd > floor ? floor : rangeStart
}

/**
 * 窗口任务的起点合成（runWindowed 与 planRotation 共用，B 中-5/C 中-2 的统一落点）：
 *   ① 显式区间（--full/--since/--until）优先 —— 水位**不参与**抬升（--since 是「把这段
 *      历史回补一遍」的指令，被水位抬升会静默缩成一窗且输出仍是 complete）；
 *   ② 缺省路径走水位续跑：watermark+1ms − overlapDays 回看（T9 裁定）；
 *   ③ **起点 ≤ 0 是哨兵**（--full 的 start=0、仅 --until 的 start=0、首跑水位为空）→
 *      声明了 windowStartFloorDays 的任务抬到 now − N 天（C 中-2）。该下界属于任务声明
 *      （接口物理上给不出更早的数据），不是对调用方区间的改写；显式正数起点不受影响。
 */
function resolveRangeStart(task: SyncTask, ctx: RunCtx, state: WatermarkState,
  requested: Range, nowMs: number): number {
  let start = requested.start
  if (ctx.rangeOverride === undefined && state.watermark !== null) {
    const wm = Date.parse(state.watermark)
    if (!Number.isNaN(wm)) {
      // T9 裁定接线：overlapDays 是「回看重叠」——水位续跑的窗口起点 = watermark+1 − overlap。
      // 工单按操作时间增量时，3 天回看覆盖乱序到达的状态变更/日志（upsert 幂等吸收重叠行）。
      const raw = wm + 1 - overlapDaysOf(task)
      // 修复批 5 #1（日对齐任务）：续跑起点落到**上海日界**（向下取整到当日 0:00）——
      // 水位所在那一天整体重拉，写出的 stat_date 行才是全天聚合。若按 raw（水位+1ms）
      // 起，首窗是 [水位+1ms, 次日0点) 的半天切片，会把该日的全天行覆盖成半天聚合
      // （「每日概览」语义每天漂移的根因）。显式区间（--since/--until/--full）不走此
      // 分支：调用方给的起点原样照发（B 中-5，见 floorRangeStart）。
      start = Math.max(start, task.windowAlign === 'shanghaiDay' ? shanghaiDayStart(raw) : raw)
    }
  }
  return floorRangeStart(task, start, requested.end, nowMs)
}

/**
 * 任意拒绝值 → 文本；**转换本身抛**（`Object.create(null)` 没有 `Symbol.toPrimitive`）时交回
 * 占位说明（CR 第五十四轮 store 侧同一形态的引擎收口）。错误路径上的「值转文本」不得自己
 * 成为新的主失败 —— 否则本次运行连 partial / gap 都报不出来。
 */
function textOf(e: unknown): string {
  try {
    return e instanceof Error ? e.message : String(e)
  } catch {
    return `（无法转成文本的拒绝值，typeof=${typeof e}）`
  }
}

/**
 * gap detail 的中文包装（C 低-2）：gap 要进 stdout 与持久层（sync_gaps），
 * 而失败原因可能是任意来源 —— `fetch failed`、DuckDB 的英文原文、上游报文片段。
 * 沿 store 层 thrownToExit 的形态：中文前缀说明「这是什么失败」，底层原文照附。
 * ⚠️ 引擎自己抛的中文结论（配对核对/本地限频）不包装 —— 再套一层只会变噪音。
 */
function failDetail(label: string, e: unknown): string {
  const raw = textOf(e)
  return `${label}（底层：${raw}）`
}

/**
 * fetch 失败的原因分派：`callPaced` 在**真正要调用**的端点冷却时抛 `rate_limit_local`
 * （Sourcery PR#58 复核，2026-11-15）。那是「本窗没发请求 / 已发部分请求但未落库」的
 * 限频，不是取数失败 —— 记成 fetch_failed 会让 Agent 去查接口形态而不是等冷却。
 */
function fetchGapReason(e: unknown): 'fetch_failed' | 'rate_limit_local' {
  return safeKindOf(e) === 'rate_limit_local' ? 'rate_limit_local' : 'fetch_failed'
}

/**
 * 带执行标记的取数失败（危险接口请求已发出后，`QiyuError.mayHaveApplied`）：gap 是运行层
 * 唯一可见的失败通道（`sync run` 的 `gaps[].detail` 与 `sync_gaps` 落库原文）—— 不把
 * 「可能已被服务端执行」写在明处，Agent 只读到「取数失败」就会把可能已执行的写请求当
 * 普通失败重跑，而重跑该窗会再发一次同一写请求（audit4 复评 P1 / CR 第四轮）。
 * 后缀锚在 `may_have_applied` 这个词上（与错误信封同词）：Agent 按它分支。
 */
const GAP_MAYBE_APPLIED_NOTE =
  ' —— ⚠️ 该请求已发出，可能已被服务端执行（may_have_applied）：'
  + '重跑该窗会再发一次同一写请求，先只读确认再决定'

function fetchGapDetail(e: unknown): string {
  const base = fetchGapReason(e) === 'rate_limit_local'
    ? textOf(e)
    : failDetail('取数失败', e)
  return safeBoolField(e, 'mayHaveApplied') === true ? base + GAP_MAYBE_APPLIED_NOTE : base
}

/**
 * DuckDB 对「INSERT / DELETE 的目标不是基表」（同名 view 等）的原文：
 * `Catalog Error: tags is not an table`（实测，2026-11-15；DELETE 侧另有
 * `Binder Error: Can only delete from base table`）。
 * ⚠️ 匹配前先剥一层可能的包装前缀？不需要：两个 store 路径（`upsert` 的 usage 包装只发生在
 * 列校验，而 view 的列集若对得上就一路走到 INSERT）与 `delete` 都直接抛驱动原文。
 */
function isNotAnTableError(raw: string): boolean {
  return /\bis not an table\b|\bCan only delete from base table\b/i.test(raw)
}

/**
 * `write_failed` 的 detail（唯一渲染点）：普通落库失败保持原有的 `落库失败（底层：…）`；
 * 目标对象不是基表时**点名成因**并给出与 `sync verify` 的 `not_base_table`、
 * `query --table`、`stats fields` 同一套恢复动作 —— 否则 Agent 只会反复重跑 `sync run`。
 * 不回显 DuckDB 原文里被操作的对象名（那是用户自己的表名，不是故障点；原文对 Agent 无益）。
 */
function writeFailedDetail(e: unknown, ctx: {
  storeLocation?: { db: string; profileFlag?: string; backendFlag?: string }
}): string {
  const raw = textOf(e)
  if (!isNotAnTableError(raw)) return failDetail('落库失败', e)
  const loc = ctx.storeLocation
  const rebuild = loc === undefined
    ? '先备份旧库文件，再把 --db 换成新的数据库文件路径跑 qiyu store init 建库、'
      + 'qiyu sync run 重新拉取（不要指回出问题的文件）'
    : '先备份旧库文件，再把 --db 换成新的数据库文件路径跑 '
      + storeInitCommand('<新路径>', loc.profileFlag, loc.backendFlag) + ' 建库、'
      + syncRunCommand('<新路径>', loc.profileFlag, loc.backendFlag) + ' 重新拉取'
      + '（把 <新路径> 整段替换成新路径，不要指回出问题的文件）'
  return '落库失败：本 CLI 的一张声明表在库里不是基表（view 等，写入被库拒绝）。'
    + '执行它的主体会读到旧数据或直接失败。' + rebuild
}

/**
 * 写策略落地（事务内调用）：deleteRangeInsert 按声明基准删旧 + upsert；upsertRows 直接 upsert。
 * ⚠️ 窗口是**半开** [start, end)，而删除条件是闭区间 —— 上界一律取「最后 1ms」：
 *   · 天对齐分支取 `dayIso(end − 1ms)`（窗口内最后一个瞬时所在的自然日），否则 end 恰落在
 *     日界时（`--until` 指定日期 / windowEndClamp 钳到昨天 0:00 / 日对齐水位都会产生）
 *     `dayIso(end)` = 下一天零点，删除会多删**下一天**的行：`--since D0 --until D2` 的第二窗
 *     end=D2 零点 → 删除范围含 D2 → D2 日已同步的行被删而本轮不重拉（D2 在请求区间外，
 *     永久损失）。
 *   · `instantColumn` 分支取 `toISOString(end − 1ms)`，与行内值同为毫秒精度 ISO 串，
 *     等价于 `< end`。
 */
async function writeRows(task: SyncTask, ops: Pick<WriteTx, 'delete' | 'upsert'>,
  rows: Record<string, unknown>[], range: Range): Promise<number> {
  const write = task.write
  if (write.kind === 'deleteRangeInsert') {
    if ('instantColumn' in write) {
      // ⚠️ 行内自带**逐行瞬时时间**的表按 `[start, end)` 精确删（2026-11-03 修，CodeRabbit #59）：
      // 按自然日删在「窗口起止不在日界」时无解 —— 删整日会把相邻窗写好的边界日整片抹掉
      // （实测 staff_attendance 边界日 16/24 小时）；改成「只删完整日内」又会把半个边界日里
      // 被上游撤掉的行永久留下（陈旧行）。逐行时间列能同时避免两头：窗内精确覆盖、窗外不碰。
      // 列名来自任务声明（代码级），值参数化绑定；`write-contract.ts` 保证它是表的
      // timeColumn（kind='iso-instant'），与 `toISOString()` 的比较口径一致。
      await ops.delete(task.table, `"${write.instantColumn}" >= ? AND "${write.instantColumn}" <= ?`,
        [new Date(range.start).toISOString(), new Date(range.end - 1).toISOString()])
    } else {
      const dayAligned = write.rangeAlign === 'shanghaiDay'
      const from = dayAligned ? shanghaiDayIso(range.start) : new Date(range.start).toISOString()
      const to = dayAligned ? shanghaiDayIso(range.end - 1) : new Date(range.end).toISOString()
      // where 是可信代码常量（同 query 红线）：列名来自任务声明（代码级），值参数化绑定。
      // 范围边界与行内日期列同口径（rangeAlign）：行写「上海天对齐的日期列」时，删除范围
      // 也必须是天对齐边界——否则 --full 与增量对同一业务日的删除范围互不覆盖（A 中-2）。
      // ⚠️ 按自然日删**只在窗起止都落在日界时精确**：注册表加载期由 `write-contract.ts`
      // 校验「rangeAlign='shanghaiDay' ⇒ windowAlign='shanghaiDay'」，不让边界日被邻窗抹掉。
      for (const col of write.rangeColumns) {
        await ops.delete(task.table, `"${col}" >= ? AND "${col}" <= ?`, [from, to])
      }
    }
  }
  if (rows.length === 0) return 0
  return ops.upsert(task.table, rows)
}

/** enrich 过滤：返回 kept（应写行）与 dropped（正当淘汰行数）。 */
function applyEnrich(task: SyncTask, rows: Record<string, unknown>[]): {
  kept: Record<string, unknown>[]; dropped: number
} {
  if (!task.enrich) return { kept: rows, dropped: 0 }
  const kept: Record<string, unknown>[] = []
  let dropped = 0
  for (const row of rows) {
    const out = task.enrich(row)
    if (out === null) { dropped++; continue }
    kept.push(out)
  }
  return { kept, dropped }
}

/** 引擎层等待（中-2①）：默认真实 setTimeout；ctx.sleep 可注入（测试假时钟）。 */
const engineSleep = (ctx: RunCtx, ms: number): Promise<void> =>
  ctx.sleep !== undefined ? ctx.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms))

/**
 * 有界重试（B 中-3 / B 中-4）：固定间隔、**次数封顶**。次数封顶而非耗时封顶是刻意的 ——
 * 注入时钟可能是冻结的（确定性测试），耗时预算在冻结时钟下永不终止。
 * 首次失败后重试 RETRY_ATTEMPTS 次，仍失败则抛错（调用方记 gap / 上抛）。
 * ⚠️ 只重试「值得重试」的失败（isTransient）：本地参数/形状错误重试必然同结论，
 * 白花两次往返与两段等待。
 */
const RETRY_ATTEMPTS = 2
const RETRY_DELAY_MS = 500

async function withRetries<T>(ctx: RunCtx, op: () => Promise<T>,
  retryable: (e: unknown) => boolean = () => true): Promise<T> {
  let last: unknown
  for (let attempt = 0; ; attempt++) {
    try {
      return await op()
    } catch (e) {
      last = e
      if (attempt >= RETRY_ATTEMPTS || !retryable(e)) break
      await engineSleep(ctx, RETRY_DELAY_MS)
    }
  }
  throw last
}

/**
 * 瞬时失败判据（B 中-3/B 中-4）：以错误自带的 retryable 标记为准。
 * ⚠️ 重试预算的**归属边界**（刻意收窄，避免把等待乘起来）：
 *   · 网络失败（kind=network）**不在此列** —— core `http.call` 已自带 2 次退避重试
 *     （实测 300ms/600ms），引擎再套一层等于 3 倍往返与 3 倍等待，把 core 的预算语义
 *     变成噪声（实测形态：一次「fetch failed」会从 3 次请求变成 9 次）；
 *     ⚠️ 这条前提在 2026-11-02 之前**是假的**：当时只有 fetch 抛错与 body 读取失败
 *     两支会重试，5xx（网关 HTML / Spring JSON 两种载体）**只发 1 个请求就抛出** ——
 *     于是一次网关 502 就把整个窗口打成 `fetch_failed` gap，而 gap 的 detail 还写着
 *     「可退避重试」。现在 core 的四支网络载体共用同一预算（实测每支 3 次请求），
 *     前提才成立；改 core 的重试覆盖面时必须一并回来核对这条注释。
 *   · 限频（kind=rate_limit）不在此列 —— 任务层 callPaced 已有自己的等待预算，
 *     引擎层再等一轮只会把冷却乘起来（限频靠冷却解决，不靠重试）；
 *   · 带执行标记的失败不在此列（audit4 P1）—— `mayHaveApplied: true` 表示请求**可能
 *     已被服务端执行**（见 `QiyuError.mayHaveApplied`），引擎重放整条 fetch 会把一次
 *     副作用变成两次（会话任务的 fetch 内含 `export.session` 的 create）；任务层
 *     `callPaced` 已先终止自动重放，此处是第二层（引擎包裹的整窗重放）。
 *   · 本地参数错误（usage）、配对核对结论（count_mismatch）、任务层自抛的形态漂移
 *     都没有 retryable 标记 → 不重试（重试必然同结论）。
 * 于是引擎重试真正覆盖的是 core 无法归类/无法重试的那一类：撞锁（store_locked）
 * 与任务层显式标注 retryable 的瞬时错误。
 */
/**
 * 实例已退役（稳定 `code`）—— **两层重试判据的最高优先终止条件**（Codex 第七轮 P2，真驱动
 * 注入实测）：回滚未确认的撞锁失败会保留原 `kind`（`store_locked`）并打上
 * `code=store_retired`；若只按 kind 判「撞锁可重试」，就会再碰**已退役的同一实例** ——
 * 第二次尝试撞上「Store 已退役」，把主失败与「先核对再重放」整段换掉。
 */
/**
 * 安全读取拒绝值上的字符串字段（**唯一实现点**，CR 第六十五轮 / Codex 第十二轮 P2）：
 * 拒绝值可能是 `null` / `undefined`（读属性直接 TypeError），也可能是 getter 抛异常的对象 ——
 * 错误路径上的判据自己成了新的主失败，就会把原始错误整段换掉。读不出来一律按「不匹配」。
 * ⚠️ 不只是 `code`：`kind` / `hint` / `retryable` 同样被判据读，一律经这里
 *（实测事故：`query` 以 `null` 拒绝时 `fetchGapReason` 的 `(e as {kind}).kind` 抛
 * `Cannot read properties of null (reading 'kind')`，原始拒绝值整段丢失）。
 */
const safeStringField = (e: unknown, field: 'code' | 'kind' | 'hint'): string | undefined => {
  if (e === null || (typeof e !== 'object' && typeof e !== 'function')) return undefined
  try {
    const v = (e as Record<string, unknown>)[field]
    return typeof v === 'string' ? v : undefined
  } catch {
    return undefined
  }
}
const safeBoolField = (e: unknown, field: 'retryable' | 'mayHaveApplied'): boolean | undefined => {
  if (e === null || (typeof e !== 'object' && typeof e !== 'function')) return undefined
  try {
    const v = (e as Record<string, unknown>)[field]
    return typeof v === 'boolean' ? v : undefined
  } catch {
    return undefined
  }
}
const safeCodeOf = (e: unknown): string | undefined => safeStringField(e, 'code')
const safeKindOf = (e: unknown): string | undefined => safeStringField(e, 'kind')
const isRetiredFailure = (e: unknown): boolean => safeCodeOf(e) === 'store_retired'

function isTransient(e: unknown): boolean {
  // 执行标记排在**所有**其它判据之前（audit4 P1）：带标记的失败连 `store_locked` 都不该
  // 换第二次尝试 —— 重放包裹的 fetch 可能把一次已执行的写变成两次。
  if (safeBoolField(e, 'mayHaveApplied') === true) return false
  if (isRetiredFailure(e)) return false
  const kind = safeKindOf(e)
  if (kind === 'store_locked') return true
  if (kind === 'rate_limit' || kind === 'network') return false
  return safeBoolField(e, 'retryable') === true
}

/** store 事务的撞锁重试（B 中-4，spec §6.3：C1 写者无内置重试，重试调度归 D 层）。 */
const storeRetryable = (e: unknown): boolean =>
  !isRetiredFailure(e)
  && (safeKindOf(e) === 'store_locked' || isLockError(e))

const withStoreRetries = <T>(ctx: RunCtx, op: () => Promise<T>): Promise<T> =>
  withRetries(ctx, op, storeRetryable)

/** 本窗 gap 落库 + 收集（独立事务：本窗已回滚，gap 不能混进失败事务）。 */
async function storeGap(ctx: RunCtx, task: SyncTask, w: Range,
  reason: WindowGapReason, detail: string, gaps: GapInfo[],
  marked = false): Promise<void> {
  const info: GapInfo = {
    rangeStart: String(w.start), rangeEnd: String(w.end), reason, detail,
    ...(marked ? { mayHaveApplied: true as const } : {}),
  }
  await withStoreRetries(ctx, () => ctx.store.transaction(async (tx) => {
    await recordGap(tx, task.id, info.rangeStart, info.rangeEnd, reason, detail, { now: ctx.clock })
  }))
  gaps.push(info)
}

/**
 * Store 连接已退役（事务状态无法确认，存储层拒绝一切后续语句）—— 判据是存储层打的
 * 稳定 `code`，不按报文文本匹配（文案随成因变化，code 不变）。
 * ⚠️ 为什么引擎必须认它（CR 第四十一轮 major 的追问，真驱动注入实测）：落库事务的
 * COMMIT 结果未知时 Store 当场退役；随后的 **gap 落库**与**清锁**都会撞上退役。
 * 若让这两条次生失败照常上抛，用户看到的会是「Store 已退役，请关闭重建后再试」——
 * 把原始失败里的「写入可能已落库，不要按失败直接重试（可能重复写），核对后再决定是否
 * 重放」整段换掉，恰好诱导重复写。
 */
const isStoreRetired = (e: unknown): boolean => safeCodeOf(e) === 'store_retired'

/**
 * 次生 Store 失败（gap 落库 / `finally` 清锁）替换掉带执行标记的主结果时的统一包装
 *（Codex recheck9 P1 / CR recheck9 第二条）：次生失败照常上交（那是真写入失败，不能吞），
 * 但顶层必须带走 `mayHaveApplied` 与主结果的恢复指令 —— `thrownToExit` 只读**顶层**
 * 字段，丢掉标记后信封没有 `may_have_applied`，恢复者按「等锁释放后重试」的 Store
 * 提示重跑，会把可能已执行的写请求再发一次。`kind` 沿用次生失败（分类不改写），
 * 两侧原文与 hint 一并合进正文，两条事实都可见。`primaryText` 供「主结果不是错误」的
 * 场合（本轮成功返回、标记在已记入的 gap 上）直接给出主文本，此时 `cause` 仍是次生失败。
 */
const SECONDARY_MARKED_HINT = '本轮有请求已发出、可能已被服务端执行（may_have_applied）：'
  + '重跑前先只读确认该请求是否已生效，别按普通 Store 错误直接重试'

/**
 * 组装带标记错误的 hint：两侧各自的诊断提示原样保留（逐段去重），标准提示句只留一份 ——
 * 嵌套包装（catch 已合入过标记证据、finally 清锁又失败）时旧实现会把同句提示叠两遍
 *（CR recheck11 minor）。分段按 `；`（本文件所有 hint 合成/拆分的统一分隔符）。
 */
function markedHint(...parts: Array<string | undefined>): string {
  const segs: string[] = []
  for (const p of parts) {
    if (typeof p !== 'string') continue
    for (const seg of p.split('；')) {
      if (seg.length === 0 || seg === SECONDARY_MARKED_HINT || segs.includes(seg)) continue
      segs.push(seg)
    }
  }
  segs.push(SECONDARY_MARKED_HINT)
  return segs.join('；')
}

function markedSecondaryFailure(e: unknown, primary: unknown, stage: string, primaryText?: string): Error {
  const raw = primaryText ?? (primary === undefined || primary === null ? null : textOf(primary))
  // 主文本可能本身就是本包装的产物（catch 合入过标记证据、随后 finally 清锁又失败）——
  // 剥掉尾部的同句提示，一条错误只留一份，不叠两套话。
  const tail = ` —— ${SECONDARY_MARKED_HINT}`
  const primaryMsg = raw === null ? null : (raw.endsWith(tail) ? raw.slice(0, -tail.length) : raw)
  const head = primaryMsg === null
    ? `${stage}失败（${textOf(e)}）`
    : `${primaryMsg} —— ${stage}失败（${textOf(e)}）`
  const wrapped = new Error(`${head}${tail}`, { cause: primary ?? e })
  ;(wrapped as { kind?: string }).kind = safeKindOf(e) ?? 'internal'
  const code = safeCodeOf(e)
  if (code !== undefined) (wrapped as { code?: string }).code = code
  const rt = safeBoolField(e, 'retryable')
  if (rt !== undefined) (wrapped as { retryable?: boolean }).retryable = rt
  ;(wrapped as { mayHaveApplied?: true }).mayHaveApplied = true
  ;(wrapped as { hint?: string }).hint =
    markedHint(safeStringField(primary, 'hint'), safeStringField(e, 'hint'))
  return wrapped
}

/** 带执行标记的缺口，连同它属于哪个任务（rotated 批次里标记与失败的清锁可能不同任务）。 */
type MarkedEvidence = { taskId: string; gap: GapInfo }
type GapSource = { taskId: string; gaps: GapInfo[] }

/** 本轮已记入的**全部**带执行标记缺口：多窗/多任务各自一条，都要进错误正文（CR recheck11 major）。 */
const markedEvidence = (sources: GapSource[]): MarkedEvidence[] => {
  const out: MarkedEvidence[] = []
  for (const s of sources) {
    for (const gap of s.gaps) if (gap.mayHaveApplied === true) out.push({ taskId: s.taskId, gap })
  }
  return out
}

/**
 * 缺口 detail 当主文本时剥掉尾部的同句提示（`fetchGapDetail` 给带标记的缺口追加过
 * `GAP_MAYBE_APPLIED_NOTE`），包装再追加一次会变成两套话。
 */
const gapPrimaryText = (gap: GapInfo): string =>
  gap.detail.endsWith(GAP_MAYBE_APPLIED_NOTE)
    ? gap.detail.slice(0, -GAP_MAYBE_APPLIED_NOTE.length)
    : gap.detail

/**
 * 证据列表 → 错误正文里的主文本：**每条**都带 taskId、窗口区间（上海 ISO，与 `sync run`
 * 输出里 `gaps[].range` 同形的两端）与诊断 —— 只报第一条或漏掉窗口边界时，恢复者无法
 * 知道该按哪个区间去只读核对该次请求（CR recheck11 major）。
 * ⚠️ 条数有上限（`EVIDENCE_MAX`）：全历史回补可能逐窗记入几十条标记缺口，全列会把错误
 * 撑到没法读；超出部分如实报条数并指到已落库的完整清单（`sync_gaps` 的 detail 带同句提示）。
 */
const EVIDENCE_MAX = 5

/**
 * 截断后的指路命令：必须复现本次的库选择（`--db`/`--profile`/`--backend`）—— 裸
 * `qiyu sync status` 在新进程里只按自己的 argv/环境/配置重解析，`--db` 是自定义路径时
 * 会去读默认库，Agent 照做后会断定「缺口不存在」（CR recheck12）。`loc` 缺省（测试/未
 * 接线）时仍是裸命令；`dbArg` 是占位符（含密码连接串）时随文附上替换契约。
 */
function statusCommandFor(loc?: RunCtx['storeLocation']): string {
  const cmd = syncStatusCommand(loc === undefined
    ? undefined
    : {
        db: loc.db,
        ...(loc.dbArg !== undefined ? { dbArg: loc.dbArg } : {}),
        ...(loc.profileFlag !== undefined ? { profile: loc.profileFlag } : {}),
        ...(loc.backendFlag !== undefined ? { backend: loc.backendFlag } : {}),
      })
  return cmd
}

const evidenceText = (list: MarkedEvidence[], loc?: RunCtx['storeLocation']): string => {
  const parts = list.slice(0, EVIDENCE_MAX).map(({ taskId, gap }) =>
    `[${taskId}] ${msToShanghaiIso(gap.rangeStart)} ~ ${msToShanghaiIso(gap.rangeEnd)} `
    + gapPrimaryText(gap),
  )
  const rest = list.length - EVIDENCE_MAX
  if (rest > 0) {
    parts.push(withDbArgContract(
      `另有 ${rest} 条带执行标记的缺口（同批，逐条见 ${statusCommandFor(loc)} 的 gaps）`))
  }
  return parts.join('；')
}

/**
 * 本轮**已经记入过带执行标记的缺口**、随后主流程又抛出别的错误（后续窗口撞锁重试耗尽、
 * gapHint 落库失败等）：那条 `return` 本来会把 gaps 一起交回，但异常把它整个顶掉 ——
 * 直接上抛时信封没有 `may_have_applied`，而水位冻结在标记缺口那一窗，重跑必然再发一次
 * 同一写请求（CR 第五轮 recheck10 major）。把已记录的标记证据合进后来的错误：分类
 * （`kind`/`code`/`retryable`）仍是后来那个错误，没有标记证据时原样返回。
 * ⚠️ 后来的错误**自己也带标记**（如后一窗的补记缺口失败：它的正文只描述了那一次请求）
 * 时不得直接返回它 —— 本轮其它已记入的标记缺口（都在 sync_gaps 里）同样要说出来
 *（CR recheck11 major）。
 */
function carryRecordedMark(
  e: unknown, sources: GapSource[], stage: string, loc?: RunCtx['storeLocation'],
): unknown {
  const list = markedEvidence(sources)
  if (list.length === 0) return e
  const text = evidenceText(list, loc)
  if (safeBoolField(e, 'mayHaveApplied') === true) return mergeRecordedEvidence(e, text)
  return markedSecondaryFailure(e, null, stage, text)
}

/**
 * 已带标记的后来错误 + 本轮其它已记入的标记缺口：分类、正文、cause 沿用后来那个错误，
 * 只把缺口证据附在正文（尾部同句提示仍只一份），hint 去重后同样只留一份标准提示。
 */
function mergeRecordedEvidence(e: unknown, evidence: string): Error {
  const tail = ` —— ${SECONDARY_MARKED_HINT}`
  const raw = textOf(e)
  const base = raw.endsWith(tail) ? raw.slice(0, -tail.length) : raw
  const wrapped = new Error(`${base} —— 本轮已记入的标记缺口：${evidence}${tail}`, { cause: e })
  ;(wrapped as { kind?: string }).kind = safeKindOf(e) ?? 'internal'
  const code = safeCodeOf(e)
  if (code !== undefined) (wrapped as { code?: string }).code = code
  const rt = safeBoolField(e, 'retryable')
  if (rt !== undefined) (wrapped as { retryable?: boolean }).retryable = rt
  ;(wrapped as { mayHaveApplied?: true }).mayHaveApplied = true
  ;(wrapped as { hint?: string }).hint = markedHint(safeStringField(e, 'hint'))
  return wrapped
}

/**
 * 命令层在**结果已产出之后**的读库失败（`sync run` 汇总阶段逐任务读水位渲染 `taskOut`）
 * 同样不得丢掉已完成结果里的执行标记（Codex recheck10 P1）：那些结果本应随输出交回，
 * 读库一失败就整个被无标记的 Store 错误顶掉，Agent 看不到「请求可能已执行」。判据与
 * 引擎内部同源（唯一实现点是 `carryRecordedMark`），故由本文件导出给命令层用。
 */
export function carryMarkedGapInto(
  e: unknown, results: Array<{ taskId: string; gaps: GapInfo[] }>, stage: string,
  loc?: RunCtx['storeLocation'],
): unknown {
  return carryRecordedMark(e, results, stage, loc)
}

/**
 * `finally` 里的清锁（三处调用点统一走这里）：清锁失败照旧上抛（锁没清成不得把本轮
 * 报成 complete），但本轮主结果已带执行标记时（正在传播的主失败带标记，或本轮/本批次
 * 已记入带标记的缺口），替换上去的清锁错误必须同样带走标记（Codex recheck9 P1）——
 * 否则 `return` 的 `gaps[].may_have_applied` 或带标记的主失败会被无标记的 store_locked
 * 顶掉。`sources` 由调用点给出：rotated 必须给**整批**的证据，A 任务的清锁失败
 * 顶掉的是整批结果，B 任务的标记不能丢（CR recheck10 major ①）；证据有多条标记缺口
 * 时全部进正文（CR recheck11 major）。
 */
async function releaseLockPreservingMarker(ctx: RunCtx, task: SyncTask,
  sources: GapSource[], propagating: unknown): Promise<void> {
  try {
    await releaseLock(ctx, task)
  } catch (e) {
    if (safeBoolField(propagating, 'mayHaveApplied') === true) {
      throw markedSecondaryFailure(e, propagating, `清写者锁（${task.id}）`)
    }
    const list = markedEvidence(sources)
    if (list.length > 0) {
      throw markedSecondaryFailure(e, null, `清写者锁（${task.id}）`, evidenceText(list, ctx.storeLocation))
    }
    throw e
  }
}

/**
 * 记本窗 gap；连接已退役时 gap 写不进去，**把本窗的原始失败原样交回**（它带着恢复指令）。
 * 其它 error 照旧上抛 —— 那是 gap 真正的写入失败，不能吞；但主失败带执行标记时，
 * 上抛的次生错误必须同样带走标记（见 markedSecondaryFailure）。
 */
async function storeGapOrPrimary(ctx: RunCtx, task: SyncTask, w: Range,
  reason: WindowGapReason, detail: string, gaps: GapInfo[], primary: unknown): Promise<void> {
  try {
    await storeGap(ctx, task, w, reason, detail, gaps,
      safeBoolField(primary, 'mayHaveApplied') === true)
  } catch (e) {
    if (!isStoreRetired(e)) {
      if (safeBoolField(primary, 'mayHaveApplied') === true) {
        throw markedSecondaryFailure(e, primary, `补记缺口（${task.id}）`)
      }
      throw e
    }
    // 主失败本身已让实例退役（它先退役、gap 写是次生）→ 原样交回主失败（它带着恢复指令）。
    if (isStoreRetired(primary)) throw primary
    // ⚠️ 否则是**补记缺口这次事务首次**让实例退役（COMMIT 结果未知，CR 第五十一轮 major #2）：
    // 两条事实都必须交回 —— 只留主失败会静默丢掉「缺口记录可能没落库、实例已退役、后续窗口
    // 写不进」；只留退役文案又丢掉主失败。合并成一条，`code`/`kind` 让编排层识别退役。
    const primaryMsg = textOf(primary)
    // ⚠️ **不得断言 COMMIT 已下发**（Codex 第五轮 P1，隔离探针实测）：补记缺口的事务也可能
    // 在 INSERT 阶段就失败、ROLLBACK 又未确认（SQL 序列里根本没有 COMMIT）—— 摘要必须用
    // 那条错误**自己的**成因（提交结果未知 / 回滚未能确认），否则恢复动作被误导。
    const gapMsg = textOf(e)
    const wrapped = new Error(`${primaryMsg} —— 补记缺口时实例退役（${gapMsg}）`, { cause: primary })
    ;(wrapped as { kind?: string }).kind = safeKindOf(e) ?? 'internal'
    ;(wrapped as { retryable?: boolean }).retryable = false
    ;(wrapped as { code?: string }).code = 'store_retired'
    // 主失败带执行标记（危险接口请求已发出后的可重试失败）时包装必须原样带走它
    // （audit4 复评 P1）：`thrownToExit` 只读顶层字段、不沿 `cause` 找 —— 丢掉后信封
    // 没有 `may_have_applied`，恢复者会以为重建后重跑是安全的。
    if (safeBoolField(primary, 'mayHaveApplied') === true) {
      ;(wrapped as { mayHaveApplied?: true }).mayHaveApplied = true
    }
    const eh = safeStringField(e, 'hint')
    const ph = safeStringField(primary, 'hint')
    const hints = [eh, ph].filter((h): h is string => typeof h === 'string')
    ;(wrapped as { hint?: string }).hint = hints.length > 0
      ? hints.join('；')
      : '关闭并重建 Store 实例，先核对数据（本窗写入是否落库）再决定是否重放；后续窗口需要重跑'
    throw wrapped
  }
}

/**
 * gapHint → sync_gaps.detail（C-8）：hint 带 `fixture`（会话导出的尾部标记行原文）时
 * 追加标注 —— 「为什么可疑」在 detail 正文、「可疑的那行原文」在其后，同一行可见。
 * 不带 fixture 的 hint（dim 的 staffIdList 形态漂移等）detail 原样落库，行为不变。
 */
function gapHintDetail(hint: { detail: string; fixture?: string }): string {
  return hint.fixture === undefined ? hint.detail : `${hint.detail}（fixture：${hint.fixture}）`
}

/**
 * 限频闸门获取（中-2①「慢不是错」）：冷却中不再立即记 gap 放弃本窗 ——
 * 按 retryAfter 等待（注入 sleep 可测）后重试 acquire，最多 GATE_WAIT_BUDGET 次；
 * 预算耗尽才抛出（调用方记 rate_limit_local gap）。等待是纯时钟推进，不碰网络，
 * 不会超发；预算只封顶「单窗在 gate 上空转的次数」，冷却行坏数据时有限步终止。
 * 等待时长本身也有上限（B 低-2）：冷却行里算出天文数字时按 MAX_GATE_WAIT_MS 封顶，
 * 剩下的交给等待预算终止 —— 宁可多等几轮，也绝不无限等。
 */
const GATE_WAIT_BUDGET = 3
const GATE_WAIT_FALLBACK_MS = 1_000

/**
 * 任务的**首次请求端点**（`gateKeysOf` 的首键）：fetch 前的**快速失败**预检只看这一把键。
 *
 * ⚠️ 为什么不再预检**全部**声明键（Sourcery PR#58 复核，2026-11-15 实测）：声明式地
 * 在 fetch 前检查 `gateEndpoints` 全部键，会把「本次根本不会调用」的端点冷却也算成失败 ——
 * 实测 `ticket.template.fields` 冷却 + 模板列表为空时，`dim.ticket_template_fields`
 * 一发请求都不发就被记成 `failed` + `rate_limit_local`，而空快照本该删掉旧字段行。
 * 次要端点改由 `callPaced` 在**真正调用前**逐一拦（那里才是「会不会调用」的唯一答案）。
 * 主端点预检保留：常见成因（主端点冷却）仍然在发请求前就失败，语义没变。
 */
async function acquireGated(ctx: RunCtx, task: SyncTask): Promise<void> {
  // 首键 = 任务**实际先请求**的那个端点（`gateEndpoints` 缺省回退成 `[endpoint ?? id]`；
  // 多端点任务的声明按「先调的在前」写，实测 dim.ticket_template_fields 先 list 后 fields）。
  // ⚠️ 不要改成「`endpoint` 声明的那个」：`dim.ticket_template_fields` 的 `endpoint` 是
  // `ticket.template.fields`，而它第一次发的是 `ticket.template.list` —— 预检要拦的是
  // 「马上要发的这一发」，声明字段只是写库/文档归属。
  const key = gateKeysOf(task)[0]
  for (let waits = 0; ; waits++) {
    try {
      // 冷却是持久化的：读库也在 store 上，撞锁走同一有界重试（B 中-4）。
      await withStoreRetries(ctx, () => ctx.gate.acquire(key))
      return
    } catch (e) {
      if (safeKindOf(e) !== 'rate_limit_local' || waits >= GATE_WAIT_BUDGET) throw e
      const wait = clampGateWait((e as { retryAfter?: number }).retryAfter ?? 0) || GATE_WAIT_FALLBACK_MS
      await engineSleep(ctx, wait)
    }
  }
}

/**
 * 单窗原子提交（红线 3）：写数据 + 推水位 + 清缺口。配对不符在此抛出 → 整体回滚。
 * watermarkRange（中-2② + 修复批 4 #2）：事务内 advanceWatermark 的**推进值**（水位）
 * 与**覆盖区间**（resolved_range）的唯一来源 —— 未断链 = 本窗 end；断链后冻结在
 * 连续成功末端（水位绝不越过失败窗）。两者必须同源，否则 `sync status` 会谎报覆盖。
 * null = 断链且本轮尚无任何成功窗 → 不推水位（保持 markPending 的既有状态），
 * 数据与清缺口照常提交 —— 绝不伪造推进点。红线 3 不变：推进仍在数据同一事务内。
 * lock（E 中-1）：写者盖章随成功行保形回写（否则第一窗成功就把章抹了）。
 * ⚠️ resolved_range 的**末端**是「上次成功推进到的时刻」，与删除边界（天对齐下
 * 取 `dayOf(end−1ms)`，见 writeRows）刻意不同：前者是位置、后者是行集覆盖，
 * 混同会让末端出现 −1ms 这种既非水位也非日界的怪值。
 */
async function commitWindow(ctx: RunCtx, task: SyncTask, w: Range,
  kept: Record<string, unknown>[], expected: number, watermarkRange: Range | null,
  lock: { by: string; at: string }): Promise<number> {
  const commit = (): Promise<number> => ctx.store.transaction(async (tx) => {
    const written = await writeRows(task, tx, kept, w)
    if (written !== expected) {
      // 红线 2：核对不符即回滚本窗——写一半的状态绝不能连同水位提交。
      throw Object.assign(
        new Error(`配对核对不符：应写 ${expected} 行，实际写入 ${written} 行`),
        { code: 'count_mismatch' })
    }
    // null = 本轮尚无连续成功窗（首个窗即失败）→ 不推水位（保持 markPending 的既有
    // 状态），只落数据与清缺口 —— 绝不伪造推进点；下次续跑从头重拉，自愈失败窗。
    if (watermarkRange !== null) {
      await advanceWatermark(tx, task.id, new Date(watermarkRange.end).toISOString(), watermarkRange,
        new Date(nowOf(ctx)).toISOString(), lock)
    }
    await clearGap(tx, task.id, String(w.start))
    return written
  })
  return withStoreRetries(ctx, commit)
}

/**
 * 该任务的取数路径里是否有**危险端点**（判据从注册表的 `dangerous` 事实派生，不给任务
 * 声明再加一个可漏写的布尔 —— 与 gateEndpoints 同一取值源）。
 * ⚠️ 用途：假空重试（spec §5.2）会对「合法的空窗」再跑一遍 `task.fetch` —— 读接口只是
 * 多一次请求；`sessions.export` 的 fetch 每次都会发起危险的 `export.session` create，
 * 空窗会因此建出**两个**服务端导出任务并烧两次限频配额（audit4 复评 P1：一次同步确认
 * 变成两次副作用）。危险端点任务不做假空重试；空窗真伪由导出流的尾标记 fixture 核对
 * 承担（C-8：`export_fixture_unreported` 等提示照常走 gapHint）。
 */
const taskEndpointIds = (task: SyncTask): string[] => {
  // 并集：`endpoint`（引擎取数前预检的主端点）**加上** `gateEndpoints`（fetch 实际调用的全部
  // 端点）。只取 `gateEndpoints` 的话，一个「声明了 gateEndpoints 但没把危险端点写进去」的
  // 任务会绕过判据（CR 第五轮 major 问句：结构上留了口子，虽然现有任务恰好都写全）。
  const ids = new Set<string>([task.endpoint ?? task.id])
  for (const id of task.gateEndpoints ?? []) ids.add(id)
  return [...ids]
}

const taskHasDangerousEndpoint = (task: SyncTask): boolean =>
  taskEndpointIds(task).some((id) => byIdOrUndefined(id)?.dangerous === true)

/** 假空重试（spec §5.2）：空结果重试一次再判空；判空推进 complete（空数据 ≠ 未同步）。
 *  危险端点任务**只取一次**（见 taskHasDangerousEndpoint 的说明）。 */
async function fetchWithFakeEmptyRetry(task: SyncTask, ref: WindowRef, ctx: RunCtx): Promise<FetchResult> {
  const first = await task.fetch(ref, fetchCtx(ctx))
  if (first.rows.length > 0) return first
  if (taskHasDangerousEndpoint(task)) return first
  return task.fetch(ref, fetchCtx(ctx))
}

function fetchCtx(ctx: RunCtx): FetchCtx {
  // gate/clock 注入（中-1/低-4）：任务层远端限频经持久化闸门写冷却、
  // synchronized_at 盖章走注入时钟（与引擎的确定性测试面同源）。
  return { store: ctx.store, credentials: ctx.credentials, gate: ctx.gate, clock: ctx.clock }
}

/**
 * 窗口末端上限（G 高-1，任务声明式）：`staffAttendance` / `statistic.performance` 的
 * `endTime` 必须早于今天 00:00（`14501 endTime is invalid`），而「今天 0:00」这条边界
 * 本身不稳定（同一取值时而 200 时而 14501，设计稿 §6.2 实测）→ 统一退到**昨天 00:00**。
 * 返回该任务本轮可拉的末端上限（未声明钳制的任务为 +∞，行为不变）。
 */
function windowEndLimit(task: SyncTask, nowMs: number): number {
  return task.windowEndClamp === 'shanghaiYesterday'
    ? shanghaiYesterdayStart(nowMs)
    : Number.POSITIVE_INFINITY
}

/**
 * 按上限收边切好的窗：越过上限的窗按上限截断，完全落在上限之后的窗直接丢弃
 *（没有可拉的数据）——宁可少拉一天（次日自动补上），也绝不发一个必被 14501 拒的请求。
 */
function clampWindowEnd(windows: Range[], limit: number): Range[] {
  if (!Number.isFinite(limit)) return windows
  const out: Range[] = []
  for (const w of windows) {
    if (w.start >= limit) continue
    out.push(w.end <= limit ? w : { start: w.start, end: limit })
  }
  return out
}

/** 被 clampWindowEnd **整窗丢弃**的窗数（丢弃不等于跳过：必须计数可见，2026-11-03 修）。 */
const clampedAwayCount = (windows: Range[], limit: number): number =>
  Number.isFinite(limit) ? windows.filter((w) => w.start >= limit).length : 0

/**
 * 被 clampWindowEnd **截短**（不是整窗丢弃）的窗（2026-11-09 审计）。
 *
 * 它们照常执行，但实际拉取的时间片比切窗时短（如 31 天窗只拉到 `limit`）。
 * 计数上它是「一个成功窗」，`resolved_range.end` 也已如实收到 `limit` —— 唯独
 * 「这个窗被截短了」这一步此前没有任何输出。stderr 进度行补上它（数据没少：
 * 截掉的那段本来就晚于上限、拉不到）。
 */
const truncatedByClamp = (windows: Range[], limit: number): Range[] =>
  Number.isFinite(limit) ? windows.filter((w) => w.start < limit && w.end > limit) : []

/** 合并窗的覆盖窗失败时的进度行：那个窗被合并进了一个没成功的窗 —— 该段没拉到。 */
const containedUnreachedNote = (task: SyncTask, w: Range): string =>
  `[${task.id}] 窗未执行（原本落在前一窗的回看重叠区、被合并，但覆盖它的那一窗失败）：`
  + `[${new Date(w.start).toISOString()}, ${new Date(w.end).toISOString()}) —— 已按 skipped 计入，须重跑补齐`

/** 截短窗的进度行（人读 stderr；与整窗丢弃的 clampedAwayNote 分开说成因）。 */
const clampedShortNote = (task: SyncTask, w: Range, limit: number): string =>
  `[${task.id}] 窗末端被上限截短（只拉到 ${new Date(limit).toISOString()}）：`
  + `[${new Date(w.start).toISOString()}, ${new Date(w.end).toISOString()}) —— `
  + '截掉的部分晚于末端上限、接口给不出数据，不是丢失已有数据'

/**
 * 声明了 `windowAlign: 'shanghaiDay'` 的任务的**段式日对齐切片**（修复批 5 #1）：
 * 从 `shanghaiDayStart(range.start)`（上海日 0 点）起按 `maxWindowDays` 天的步长推进，
 * 每段 `[d, d + N天)`；**首段钳 start 到 range.start、末段钳 end 到 range.end**（半开
 * `[start, end)` 语义不变，末段 end 恰为 range.end）——除被钳的首尾边界外，每个窗的
 * start/end 都是上海日界。
 *
 * 与 overlapDays 的关系（刻意不设防但写明）：对齐只决定窗的**边界**，不改变重叠语义
 * ——overlapDays=0 的报表任务每段互不重叠；若将来有 overlapDays > 0 的任务声明此项，
 * 重叠窗同样落在对齐网格上（`skipContained` 的包含窗判据按真实重叠毫秒数算，不受影响）。
 *
 * 与 `sliceByMaxWindow` 的分界：日对齐只对声明了 `windowAlign` 的任务生效（报表 8 任务）；
 * 其余任务（工单 tickets，overlapDays=3、水位 +1ms 任意起点）走原 `sliceByMaxWindow`
 * ——引擎既有任意起点切片结构、3 天回看重叠用例是回归锚。
 */
function sliceShanghaiDayAligned(range: Range, maxWindowDays: number): Range[] {
  const stepMs = maxWindowDays * DAY
  const out: Range[] = []
  // 首段网格起点 = 上海日 0 点（可能早于 range.start 最多 <1 天，但下一行的 max
  // 会把窗 start 钳回 range.start —— 产出的首窗 start 恒等于 range.start）。
  let d = shanghaiDayStart(range.start)
  // 防御（理论不可达：调用方保证 start < end 且 range.start ≥ 0）：首段起点倒挂时
  // 退回 range.start，绝不产出生成死循环的空步进。
  if (d > range.start) d = range.start
  while (d < range.end) {
    const start = Math.max(d, range.start)          // 首段钳到 range.start
    const end = Math.min(d + stepMs, range.end)     // 末段钳到 range.end
    out.push({ start, end })
    d += stepMs
  }
  return out
}

/**
 * 任务感知的切片（runWindowed 与 planRotation 共用，修复批 5 #1 的唯一落点）：
 * 声明了 `windowAlign: 'shanghaiDay'` 的任务走段式日对齐；其余走原 `sliceByMaxWindow`。
 * 两处执行路径必须同函数，否则 rotated 与单任务语义分叉。
 * `maxWindowDays` 由调用方在入口校验后传入（两处都有 T2 低-1 的非法值防御）。
 */
function sliceForTask(task: SyncTask, range: Range, maxWindowDays: number): Range[] {
  return task.windowAlign === 'shanghaiDay'
    ? sliceShanghaiDayAligned(range, maxWindowDays)
    : sliceByMaxWindow(range, maxWindowDays, task.overlapDays ?? 0)
}

/**
 * 残段窗判据（修复批 6 #2）：日对齐任务切出的窗必须**两端都是上海日界**。
 * 不满足者只可能是被显式区间（--since/--until/--full 的 start=0）首末钳制出的
 * 残段（如 `--since 30d` 的 [今天11:15, 次日0点) 与 [昨天0点, 今天11:15)、
 * `--full` 的 [0, 上海1970-01-01 0点) 16 小时段）。
 *
 * 为什么跳过而不是照拉：这些窗里装的是**半日聚合值**，却会写到 `stat_date =
 * dayOf(start)` 的日行上；同一主键 upsert 会覆盖该日已有的（或将来的）整日聚合行 ——
 * 「每日概览」在该日读到半日值。跳过 = 不 fetch、不写库、不删除、不推水位。
 *
 * 水位语义自检：range = [D0 11:15, D5 11:15]，跳过首末残段后成功窗是
 * [D1,D2)…[D4,D5)，水位推进到 D5 0:00（末个整日窗 end）——**末残段**（D5 0:00~11:15）
 * 本轮不拉、下轮从 D5 0:00 续跑（日对齐把续跑起点落回日界）拉 [D5, …) 整日：
 * 末残段的整日值**可能**由下轮日对齐 run 补全——前提是该轮的请求区间覆盖 D5 全天
 *（如无 --until 的默认续跑、或 --until 晚于 D6 0 点；`--until D5 11:15` 这类非日界
 * 终点会再次切出残段、继续跳过，不在残段上重复尝试）。**首残段**（D0 11:15~D1 0:00）
 * 不落日行也**不补**——该半日段没有合法落点（写入即半日覆盖整日），属显式 `--since`
 * 区间的边界语义（`windows.skipped` + stderr 进度行如实可见）；要覆盖 D0 整日请给
 * 更宽的 `--since`（把起点推到 D0 0 点之前；`resolved_range.start` 的前缀不会自动
 * 前移，回补的唯一途径是显式更宽的区间）。
 * 跳过的窗不算成功窗，`contiguousEnd` 不会越过它
 * （它本来就被排除在循环外，连续成功序列只在整日窗上推进）。
 * 非日对齐任务（工单等任意起点切片）恒返回 false —— 行为不变。
 */
function isResidualWindow(task: SyncTask, w: Range): boolean {
  if (task.windowAlign !== 'shanghaiDay') return false
  return w.start !== shanghaiDayStart(w.start) || w.end !== shanghaiDayStart(w.end)
}

/** 残段窗的进度行（人读 stderr；skip 窗仍计入 windows.total / windows.skipped）。 */
/** 整窗晚于末端上限时的进度行（与残段窗同为「有意不 fetch」，但成因不同，分开说）。 */
const clampedAwayNote = (task: SyncTask, w: Range, limit: number): string =>
  `[${task.id}] 窗整窗跳过（晚于末端上限 ${new Date(limit).toISOString()}）：`
  + `[${new Date(w.start).toISOString()}, ${new Date(w.end).toISOString()})`

const residualNote = (task: SyncTask, w: Range): string =>
  `[${task.id}] 残段窗跳过（非日界首/末段）：[${new Date(w.start).toISOString()}, ${new Date(w.end).toISOString()})`

/**
 * 运行一个同步任务（spec §6.1 的 run(task)）。
 * 范围合成：ctx.rangeOverride 优先（--full/--since/--until 的落点）——**显式区间优先于
 * 水位**（B 中-5：--since 是「把这段历史回补一遍」的指令，被水位抬升会让它静默缩成
 * 一窗且输出仍是 complete）；无 override 时才走水位续跑 [水位+1ms−overlap, clock 当前]，
 * 水位为空从 0 起。已推进过且无新数据 → 空跑 complete。
 * 写者锁（E 中-1）：任务开始盖 locked_by/locked_at，结束（含异常）清空。
 */
export async function runTask(task: SyncTask, ctx: RunCtx): Promise<TaskRunResult> {
  return task.kind === 'snapshot' ? runSnapshot(task, ctx) : runWindowed(task, ctx)
}

/** windowed 任务：读水位 → 切窗 → 逐窗 {gate → fetch → 同事务落库/推水位/清缺口 → 核对}。 */
async function runWindowed(task: SyncTask, ctx: RunCtx): Promise<TaskRunResult> {
  const { store } = ctx
  const progress = ctx.onProgress ?? (() => {})
  const gaps: GapInfo[] = []
  const now = nowOf(ctx)
  const lock = { by: lockOwner(), at: new Date(now).toISOString() }

  if (task.maxWindowDays === undefined || task.maxWindowDays <= 0) {
    // T2 低-1 防御接线：切分函数对 windowMs ≤ 0 无定义，引擎入口先给出可读错误。
    throw new RangeError(`任务 ${task.id} 的 maxWindowDays 非法：${task.maxWindowDays}（必须为正数）`)
  }

  // —— 范围合成：显式区间优先（B 中-5），否则水位续跑（watermark+1ms − overlapDays 回看）——
  const state = await readWatermark(store, task.id)
  const requested = ctx.rangeOverride ?? { start: 0, end: now }
  const rangeStart = resolveRangeStart(task, ctx, state, requested, now)
  const resolvedRange: Range = { start: rangeStart, end: Math.max(requested.end, rangeStart) }
  if (resolvedRange.end <= resolvedRange.start) {
    return { taskId: task.id, windows: { total: 0, succeeded: 0, failed: 0, skipped: 0 },
      rows: { fetched: 0, written: 0 }, resolvedRange, gaps, status: 'complete' }
  }

  // —— 切窗 + 末端钳制 + 跳过包含窗（T2 裁定接线 / G 高-1 / 修复批 5 #1 日对齐）——
  // 日对齐分支（windowAlign='shanghaiDay'）的窗边界全是上海日界：**首窗 start 恒等于
  // rangeStart**（网格起点被 max 钳回，2026-10-17 复审探针 4000 组实测 0 例外）、
  // 末窗 end 恒等于 rangeEnd——对齐只影响**中间**窗的边界。resolved_range.start
  // 仍是水位起点语义（rangeStart），不因对齐回退。
  // 修复批 6 #2：日对齐任务把**残段窗**（非日界首/末段，见 isResidualWindow）排除在
  // 执行集外——runWindowed 与 planRotation 必须同口径（都在切片后过滤）。
  const limit = windowEndLimit(task, now)
  const overlapMs = overlapDaysOf(task)
  // CI 实测修正（2026-10-17）：请求区间**整体**早于接口下界（rangeEnd ≤ floor）时，
  // 哨兵起点 0 保持不抬升（floorRangeStart 的既定语义：抬升会把「拿不到的历史」变成
  // 「0 窗 complete」），但**不得按哨兵起点切窗**——[0, now−40d] 会从 1970 按
  // maxWindowDays 切出数百窗（702 窗实测），首窗被任务守卫拒绝、其余各发一次无意义
  // 调用（生产上 opStart 被服务端静默钳到 now−31d，数百窗各拉一遍同一段数据）。
  // 收成单窗直送守卫：显式失败一次、gap 可见，语义仍是「绝不静默成功」。
  const floor = task.windowStartFloorDays !== undefined
    ? now - task.windowStartFloorDays * DAY
    : null
  const wholeRangeBelowFloor = floor !== null && rangeStart <= 0 && resolvedRange.end <= floor
  const raw = wholeRangeBelowFloor
    ? [resolvedRange]
    : sliceForTask(task, resolvedRange, task.maxWindowDays)
  // ⚠️ 末端上限之外的窗是**整窗丢弃**（2026-11-03 实测修）：此前它既不在 total 也不在
  // skipped、无任何进度行 —— 请求「今天」的考勤/绩效会得到 `total:0, complete, gaps:[]`，
  // Agent 无法区分「今天被上限挡掉了」与「已同步完成」，而本仓自定的残段窗原则是
  // 「绝不静默消失」。现在与残段窗一样计数进 skipped 并逐窗出进度行。
  const droppedByClamp = raw.filter((w) => w.start >= limit)
  const clamped = clampWindowEnd(raw, limit)
  const skippedResidual = clamped.filter((w) => isResidualWindow(task, w))
  const notResidual = clamped.filter((w) => !isResidualWindow(task, w))
  const links = containedLinks(notResidual, overlapMs)
  const windows = links.kept
  // 重叠压缩掉的窗（2026-11-09 审计）：overlapDays > 0 的任务里，完全落进前一窗重叠区的
  // 窗被合并——它既不执行也不该算「跳过」（按切窗形态，数据已被前一窗覆盖），但此前它从
  // 所有计数里消失。⚠️ 是否**真的**覆盖要看覆盖窗的结果（Codex 2026-11-10 第三轮 P2：
  // 覆盖窗自己失败时 `failed:1, contained:1` 而表是空的）—— 所以 `containedCount` 等到
  // 循环结束、按「覆盖窗成功」结算（见下面循环后的结算段），失败覆盖窗名下的合并窗进 skipped。
  // ⚠️ 只能声明在成功返回的那条路径作用域里（空窗早返回不涉及任何反馈射）。
  // 可拉范围 = 请求范围 ∩ 末端上限：resolved_range 如实回显「这轮实际覆盖到哪」——
  // 回显一个没覆盖到的 end 会让 Agent 以为今天的数据已同步（G 高-1 的静默面）。
  const effectiveRange: Range = { start: rangeStart, end: Math.min(resolvedRange.end, limit) }
  const outRange: Range = { start: rangeStart, end: Math.max(rangeStart, effectiveRange.end) }

  if (windows.length === 0) {
    // 无窗可跑（末端上限之后没有可拉数据，或范围本身为空）：**不置 pending**——
    // 状态保持上一轮结论（complete 就是 complete），绝不因为「今天还没有可拉的数据」
    // 把 range_status 打成 pending（verify 会把 pending 判成未完成）。
    // 修复批 6 #2：全部窗都是残段（如区间落在单个非日界日内）时，跳过窗仍如实计数
    //（total = skipped，succeeded/failed 0）——「什么都没做」与「做完了」在输出里可分。
    // 修复批 7 N-1：本路径没有任何成功窗 → resolved_range 与正常路径
    //（`resolvedEndOut ?? outRange.start`）和轮转汇总（`resolvedEnd ?? start`）同口径，
    // 收在起点，**不回显未覆盖的请求区间**——全残段 run 报「覆盖整段」会让 Agent 以为
    // 该段已同步（与 succeeded:0/skipped:total 自相矛盾）。两条子路径：
    // ① 末端上限之后无可拉数据（rangeStart ≥ limit，批 6 之前唯一可达形态）——outRange
    //   此时本就退化为 [start, start]（min(end, limit) ≤ limit ≤ start），收口前后等值；
    // ② 全残段跳过（批 6 新增）——outRange 非退化，必须收口到起点。
    for (const w of skippedResidual) progress(residualNote(task, w))
    for (const w of droppedByClamp) progress(clampedAwayNote(task, w, limit))
    for (const w of truncatedByClamp(raw, limit)) progress(clampedShortNote(task, w, limit))
    const skippedAll = skippedResidual.length + droppedByClamp.length
    return { taskId: task.id,
      windows: { total: skippedAll, succeeded: 0, failed: 0, skipped: skippedAll },
      rows: { fetched: 0, written: 0 },
      resolvedRange: { start: outRange.start, end: outRange.start }, gaps, status: 'complete' }
  }

  // markPending 只翻状态、保留水位（修复轮中-1）：existing 在事务外读出传入；
  // 同时盖写者锁（E 中-1）——与 pending 同事务，避免两次写互相覆盖列。
  await withStoreRetries(ctx, () => store.transaction(async (tx) => {
    await markPending(tx, task.id, state, lock)
  }))

  let propagating: unknown
  try {
    let succeeded = 0
    let failed = 0
    let fetchedTotal = 0
    let writtenTotal = 0
    // —— 水位推进上限（中-2②：失败窗不再被水位永久越过）——
    // contiguousEnd = 最后一个连续成功窗的 end。连续成功序列上每窗成功即推进到本窗
    // 末；一旦出现失败窗（gate 等待超限/fetch/落库），序列断链、水位冻结在断链前
    // 的末端（后续窗仍照常尝试执行、数据仍落库，但水位不越过失败窗）——
    // 增量续跑从冻结处重拉失败窗，gap 可自愈。
    let contiguousEnd: number | null = null
    let contiguousBroken = false
    // resolved_range 的末端（与水位同源，见循环内注释）：逐窗推进；断链时冻结在
    // 连续成功末端（可能为 null = 本轮无任何成功窗 → 回显到连续成功起点为止/未覆盖）。
    let resolvedEndOut: number | null = null
    // 修复批 6 #2：残段窗不进执行循环（上面的过滤已排除），但仍如实计数 ——
    // 裁定：计入 total、标 skipped，每窗一条进度行。「跳过了什么」必须可见，
    // 绝不静默消失；跳过段不算成功窗，contiguousEnd 不受影响（不进循环）。
    const skipped = skippedResidual.length + droppedByClamp.length
    for (const w of skippedResidual) progress(residualNote(task, w))
    for (const w of droppedByClamp) progress(clampedAwayNote(task, w, limit))
    for (const w of truncatedByClamp(raw, limit)) progress(clampedShortNote(task, w, limit))

    // 每个执行窗成功与否，结束时结算它名下的合并窗（见上的注释）
    const windowOk: boolean[] = []
    let containedCount = 0
    let containedUnreached = 0
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i]
      const ref: WindowRef = { ...w, index: i, total: windows.length }
      windowOk.push(false)
      progress(`[${task.id}] 窗口 ${i + 1}/${windows.length}: ${new Date(w.start).toISOString()} ~ ${new Date(w.end).toISOString()}`)

      // —— 限频闸门（持久化冷却；慢不是错：等待后重试本窗，预算耗尽才记 gap）——
      try {
        await acquireGated(ctx, task)
      } catch (e) {
        if (safeKindOf(e) === 'rate_limit_local') {
          failed++
          contiguousBroken = true
          // ⚠️ **次生的退役错误不得顶掉这里的原始失败**（CR 第六十三轮 major）：限频
          // 预算耗尽本身带恢复指令；补记缺口的事务若首次让实例退役，两条事实合并交回。
          await storeGapOrPrimary(ctx, task, w, 'rate_limit_local', (e as Error).message, gaps, e)
          continue
        }
        throw e
      }

      // —— fetch（假空重试一次；失败有界重试后记 gap 继续下一窗）——
      let fetchRes: FetchResult
      try {
        fetchRes = await withRetries(ctx, () => fetchWithFakeEmptyRetry(task, ref, ctx), isTransient)
      } catch (e) {
        failed++
        contiguousBroken = true
        await storeGapOrPrimary(ctx, task, w, fetchGapReason(e), fetchGapDetail(e), gaps, e)
        continue
      }

      // —— enrich 过滤 + 同事务落库（红线 2/3）——
      // 配对核对基准：fetch 声明的 apiCount（brief 钉死用例的权威口径——enrich 淘汰
      // 计入 fetched 但仍参与核对，written < apiCount 即 count_mismatch）。
      // ⚠️ brief 内联裁决（「apiCount 以过滤后应写行数为准」）与 brief 钉死测试矛盾
      //（测试用 enrich 过滤 mock written<apiCount 并断言 mismatch），按派发约束以测试为权威。
      const { kept } = applyEnrich(task, fetchRes.rows)
      fetchedTotal += fetchRes.rows.length
      const expected = fetchRes.apiCount !== undefined ? fetchRes.apiCount : kept.length
      // —— 推进值与 resolved_range（中-2② + 修复批 4 #2）——
      // 推进值：未断链 = 本窗 end（连续成功序列上前进）；断链后冻结在断链前的连续
      // 成功末端（可能为本轮首窗前 → null → 不推水位）。
      const watermarkMs = contiguousBroken ? contiguousEnd : w.end
      // resolved_range 的**末端**必须与水位同源：断链时水位停在连续成功末端
      // （早于本窗 end），若 resolved_range 仍报本窗末，`sync status` 会谎报覆盖
      // 到失败窗之后 —— 与水位、与实际删除过的区间全都对不上（修复批 4 #2）。
      const watermarkRange: Range | null = watermarkMs === null
        ? null
        : { start: rangeStart, end: watermarkMs }
      let written = 0
      try {
        written = await withRetries(ctx, () => commitWindow(ctx, task, w, kept, expected, watermarkRange, lock),
          isTransient)
      } catch (e) {
        failed++
        contiguousBroken = true
        const isMismatch = safeCodeOf(e) === 'count_mismatch'
        // 行数统计口径（brief 钉死用例）：mismatch 时 written 记「应写行数」（kept）——
        // 实际行已随事务回滚，计入的是本窗参与核对的落库意图行数。
        writtenTotal += kept.length
        await storeGapOrPrimary(ctx, task, w, isMismatch ? 'count_mismatch' : 'write_failed',
          isMismatch ? textOf(e) : writeFailedDetail(e, ctx), gaps, e)
        continue
      }
      resolvedEndOut = watermarkMs
      if (!contiguousBroken) contiguousEnd = w.end

      // —— gapHint（如 order_performance 的 orders:null 筛选失败，spec §5.2）：成功窗也落提示 ——
      // T5 裁定（T7 接线）：透传 hint 的原始 reason（filter_matched_no_staff 等），
      // 不压成统一 fetch_failed——缺口原因在 sync_gaps 里必须可分派。
      // ⚠️ 单条或**多条**（CodeRabbit PR #67）：同一窗可能既缺行（row_missing_key）又缺
      // fixture（export_fixture_unreported），压成一条会让消费方永远漏掉另一类信号。
      const hints = Array.isArray(fetchRes.gapHint) ? fetchRes.gapHint : [fetchRes.gapHint]
      for (const h of hints) {
        if (h === undefined) continue
        await storeGap(ctx, task, w, h.reason, gapHintDetail(h), gaps)
      }

      succeeded++
      windowOk[i] = true
      writtenTotal += written
      progress(`[${task.id}] 窗口 ${i + 1}/${windows.length} 完成：拉取 ${fetchRes.rows.length} 行，写入 ${written} 行`)
    }

    // 合并窗结算：覆盖窗成功 → contained；覆盖窗失败 → 这些窗该拉没拉 → skipped
    //（并逐窗出进度行点名「未覆盖」，绝不静默）。
    for (let i = 0; i < windows.length; i++) {
      const merged = links.containedBy[i] ?? []
      if (merged.length === 0) continue
      if (windowOk[i]) containedCount += merged.length
      else {
        containedUnreached += merged.length
        for (const w of merged) progress(containedUnreachedNote(task, w))
      }
    }
    const skippedTotal = skipped + containedUnreached

    return {
      taskId: task.id,
      windows: { total: windows.length + skippedTotal, succeeded, failed, skipped: skippedTotal,
        ...(containedCount > 0 ? { contained: containedCount } : {}) },
      rows: { fetched: fetchedTotal, written: writtenTotal },
      // 末端与水位同源（见上）：断链时 = 连续成功末端，未断链 = 本窗 end。
      // ⚠️ 末端是「上次成功推进到的时刻」，与删除边界（天对齐下取 dayOf(end−1ms)，
      // 见 writeRows）刻意不同：前者是位置、后者是行集覆盖，混同会让末端出现
      // −1ms 这种既非水位也非日界的怪值。
      resolvedRange: { start: outRange.start, end: resolvedEndOut ?? outRange.start },
      gaps,
      // brief 权威：有任何窗口失败 → partial（单窗失败也 partial，brief 红线 3 钉死用例）；
      // 'failed' 留给连窗口循环都无法进入的异常路径（见 runSnapshot 的 gate 拦截分支）。
      status: failed === 0 ? 'complete' : 'partial',
    }
  } catch (e) {
    propagating = carryRecordedMark(e, [{ taskId: task.id, gaps }], '后续步骤', ctx.storeLocation)
    throw propagating
  } finally {
    // 写者锁清空（E 中-1）：成功、失败、异常三条路径都要清 —— 锁残留会让 status
    // 永远显示「有人在写」。清章只清锁列，水位/状态按最新值回写。
    await releaseLockPreservingMarker(ctx, task,
      [{ taskId: task.id, gaps }], propagating)
  }
}

/**
 * snapshot 任务的 gap 键：失败路径以 resolvedRange 记 gap，而快照的范围恒为 [0, now]
 * → rangeStart = '0'。成功时清同一把键（C 高-1：此前只记不清，gap 永久留存）。
 */
const SNAPSHOT_GAP_KEY = '0'

/** snapshot 任务：单次全量拉取 → 一个事务内全删重插 + 推水位（spec §5.4）。 */
async function runSnapshot(task: SyncTask, ctx: RunCtx): Promise<TaskRunResult> {
  const { store } = ctx
  const progress = ctx.onProgress ?? (() => {})
  const gaps: GapInfo[] = []
  const now = nowOf(ctx)
  const resolvedRange: Range = { start: 0, end: now }
  const ref: WindowRef = { start: 0, end: now, index: 0, total: 1 }
  const lock = { by: lockOwner(), at: new Date(now).toISOString() }

  try {
    await acquireGated(ctx, task)
  } catch (e) {
    if (safeKindOf(e) === 'rate_limit_local') {
      // 快照也要留下可查的状态行（E 中-1）：门都没进就放弃时，若库里连一行都没有，
      // 建一行 pending ——「这个任务本轮被本地冷却拦下了」必须可查，而不是 status 里
      // 什么都看不到。
      // ⚠️ 不盖写者锁（Codex recheck23 P2-1）：本轮没有写者动作，盖章再在原地清章只会
      // 开出「清锁失败 → 锁永久残留」的窗口（旧实现在这里 markPending 带 lock 再调
      // releaseLock）。不带 lock 直接写 pending，终态与盖章再清章完全相同。
      const pre = await readWatermark(store, task.id)
      if (pre.watermark === null && pre.rangeStatus === null && pre.lastSyncedAt === null) {
        await withStoreRetries(ctx, () => store.transaction(async (tx) => {
          await markPending(tx, task.id, pre)
        }))
      }
      await storeGapOrPrimary(ctx, task, resolvedRange, 'rate_limit_local', (e as Error).message, gaps, e)
      return snapshotResult(task, resolvedRange, gaps, 0, 0, 0, 1, 'failed')
    }
    throw e
  }

  progress(`[${task.id}] 快照全量拉取`)
  // 快照也要进「pending + 盖章」状态：status 的 locked 与 range_status 才有真实语义
  //（此前快照直到成功才写 sync_state，失败时那一行根本不存在）。
  const state = await readWatermark(store, task.id)
  await withStoreRetries(ctx, () => store.transaction(async (tx) => {
    await markPending(tx, task.id, state, lock)
  }))
  let propagating: unknown
  try {
    let fetchRes: FetchResult
    try {
      fetchRes = await withRetries(ctx, () => fetchWithFakeEmptyRetry(task, ref, ctx), isTransient)
    } catch (e) {
      await storeGapOrPrimary(ctx, task, resolvedRange, fetchGapReason(e), fetchGapDetail(e), gaps, e)
      return snapshotResult(task, resolvedRange, gaps, 0, 0, 0, 1, 'failed')
    }

    const { kept } = applyEnrich(task, fetchRes.rows)
    // ⚠️ 与 windowed（`engine.ts` 的 `expected = apiCount ?? kept.length`）和 `sync verify`
    // （`apiCount ?? rows.length`）**同一口径**：`apiCount` 是 fetch 声明的配对核对基准，
    // 快照此前只用 `kept.length` —— 三条路径对同一字段三种读法，上游声明的行数与实际
    // 解析出的行数不等时，只有快照会把它静默吞掉（`types.ts` 的字段注释写着「配对核对
    // 基准」）。当前所有快照任务都把 apiCount 取成过滤后的行数，故行为零漂移。
    const expected = fetchRes.apiCount !== undefined ? fetchRes.apiCount : kept.length
    let written = 0
    try {
      written = await withStoreRetries(ctx, () => store.transaction(async (tx) => {
        // 全删重插（spec §5.4：快照幂等来自全量重建）；delete '1=1' 是可信代码常量。
        await tx.delete(task.table, '1=1')
        const n = await tx.upsert(task.table, kept)
        if (n !== expected) {
          throw Object.assign(
            new Error(`配对核对不符：应写 ${expected} 行，实际写入 ${n} 行`),
            { code: 'count_mismatch' })
        }
        await advanceWatermark(tx, task.id, new Date(now).toISOString(), resolvedRange,
          new Date(nowOf(ctx)).toISOString(), lock)
        // C 高-1：成功即清本任务快照的 gap（键与失败路径的 rangeStart 同源）。
        await clearGap(tx, task.id, SNAPSHOT_GAP_KEY)
        return n
      }))
    } catch (e) {
      const isMismatch = safeCodeOf(e) === 'count_mismatch'
      await storeGapOrPrimary(ctx, task, resolvedRange, isMismatch ? 'count_mismatch' : 'write_failed',
        isMismatch ? textOf(e) : writeFailedDetail(e, ctx), gaps, e)
      return snapshotResult(task, resolvedRange, gaps, fetchRes.rows.length, 0, 0, 1, 'failed')
    }

    // gapHint（如 dim.staff_group_members 的 staffIdList 形态漂移）：成功快照也落提示。
    // T5 裁定（T7 接线）：透传 hint 的原始 reason，不压成统一 fetch_failed ——
    // 缺口原因在 sync_gaps 里必须可分派（与 runWindowed 的 gapHint 路径同口径）。
    for (const h of (Array.isArray(fetchRes.gapHint) ? fetchRes.gapHint : [fetchRes.gapHint])) {
      if (h === undefined) continue
      await storeGap(ctx, task, resolvedRange, h.reason, gapHintDetail(h), gaps)
    }
    progress(`[${task.id}] 快照完成：拉取 ${fetchRes.rows.length} 行，写入 ${written} 行`)
    return snapshotResult(task, resolvedRange, gaps, fetchRes.rows.length, written, 1, 0,
      'complete')
  } catch (e) {
    propagating = carryRecordedMark(e, [{ taskId: task.id, gaps }], '后续步骤', ctx.storeLocation)
    throw propagating
  } finally {
    await releaseLockPreservingMarker(ctx, task,
      [{ taskId: task.id, gaps }], propagating)
  }
}

/**
 * 清写者锁（E 中-1）：只清锁列，水位/状态/同步时间按库中最新值回写。
 * 无行（如空范围空跑、或在 markPending 之前就抛错）时不动库 —— 不为清章凭空建一行。
 */
async function releaseLock(ctx: RunCtx, task: SyncTask): Promise<void> {
  // ⚠️ **读水位失败**才可能是主失败的次生结果（CR 第四十一轮 major；第五十一轮 major #5
  // 细化）：本函数在 `finally` 里，若实例在进入这里**之前**就已退役，读水位的 store_retired
  // 纯属次生 —— 吞掉，才能保住主失败里「核对数据后再决定是否重放」的恢复指令。
  let st: WatermarkState
  try {
    st = await readWatermark(ctx.store, task.id)
  } catch (e) {
    if (isStoreRetired(e)) return
    throw e
  }
  // 读水位成功说明实例此前可用 —— 随后清锁事务里的 store_retired 是本函数**首次**让实例退役
  //（COMMIT 结果未知），不是次生结果：必须上抛，否则本次 run 被报成 complete、写者锁可能没清。
  if (st.watermark === null && st.rangeStatus === null && st.lastSyncedAt === null) return
  await withStoreRetries(ctx, () => ctx.store.transaction(async (tx) => {
    await clearLock(tx, task.id, st)
  }))
}

/** snapshot 结果封装（windows.total 恒 1：快照是一次全量拉取，成功 1 / 失败 1）。 */
function snapshotResult(task: SyncTask, resolvedRange: Range, gaps: GapInfo[],
  fetched: number, written: number, succeeded: number, failed: number,
  status: TaskRunResult['status']): TaskRunResult {
  return {
    taskId: task.id, windows: { total: 1, succeeded, failed, skipped: 0 },
    rows: { fetched, written }, resolvedRange, gaps, status,
  }
}

/**
 * 跳过被前一窗完全覆盖的补窗（T2 裁定：[62,63]⊂[60,63] 场景）。
 * 判据：cur 完全落在 prev 内（cur.end <= prev.end）且起点进入 prev 的重叠端
 *（cur.start >= prev.end − overlapMs）——cur 覆盖的数据 prev 已拉取（重叠保证），
 * 跳过不改变数据、只省一次 API 调用。相邻重叠窗（end 超出 prev.end）不跳过。
 */
function skipContained(windows: Range[], overlapMs: number): Range[] {
  return containedLinks(windows, overlapMs).kept
}

/**
 * 与 `skipContained` 同一次遍历，额外记下**每个被合并窗落在哪个执行窗里**。
 *
 * 被合并 ≠ 已覆盖（Codex 2026-11-10 第三轮 P2）：覆盖它的那一窗自己也可能失败
 * （`sessions.export` 的 1 天窗失败 → `failed:1, contained:1` 而表是空的）。所以
 * `windows.contained` 只统计「**覆盖窗已经成功**」的那些合并窗，未覆盖的归入 `unreached`，
 * 由调用方按 skipped 计 —— 字段的承诺是「数据已由前一窗覆盖」，不能只看切窗形态。
 */
function containedLinks(windows: Range[], overlapMs: number): { kept: Range[]; containedBy: Range[][]; unreached: Range[] } {
  const kept: Range[] = []
  const containedBy: Range[][] = []
  if (windows.length === 0) return { kept, containedBy, unreached: [] }
  if (windows.length < 2 || overlapMs <= 0) {
    kept.push(...windows)
    for (let i = 0; i < windows.length; i++) containedBy.push([])
    return { kept, containedBy, unreached: [] }
  }
  let dropped: Range[] = []
  kept.push(windows[0])
  containedBy.push([])
  for (let i = 1; i < windows.length; i++) {
    const prev = kept[kept.length - 1]
    const cur = windows[i]
    if (cur.end <= prev.end && cur.start >= prev.end - overlapMs) { dropped.push(cur); continue }
    containedBy[containedBy.length - 1] = dropped
    dropped = []
    kept.push(cur)
    containedBy.push([])
  }
  // 最后一个执行窗之后若还有被合并窗（cur 落在 prev 重叠区但 prev 已是末窗）——
  // 上面的循环只在遇到下一个执行窗时才结算 dropped，末尾这次要补上
  if (dropped.length > 0) containedBy[containedBy.length - 1] = dropped
  return { kept, containedBy, unreached: [] }
}
/**
 * 各任务的窗口计划（runRotated 用）：范围合成与切窗与 runWindowed 同口径
 *（显式区间优先 / 水位置信 / 末端钳制 / 包含窗跳过）。
 */
interface RotationPlan {
  task: SyncTask
  state: WatermarkState
  resolvedRange: Range
  windows: Range[]
  // 修复批 6 #2：残段窗（非日界首/末段）——不执行，但计入 total 并标 skipped。
  skippedResidual: Range[]
  // 重叠压缩掉的窗数（containedLinks 剔除）——覆盖窗成功后计入 contained，否则进 skipped。
  containedCount: number
  /** 每个执行窗名下的被合并窗（结算用；与 windows 同下标）。 */
  containedBy: Range[][]
  /** 每个执行窗是否成功（结算用；与 windows 同下标）。 */
  windowOk: boolean[]
  /** 末端钳制**之前**的切片窗（截短进度行的判据：start < limit < end）。 */
  truncatedSource: Range[]
  // 2026-11-03：晚于末端上限被整窗丢弃的窗 —— 同样计入 total/skipped（不得静默消失）。
  droppedByClamp: Range[]
  lock: { by: string; at: string }
  gaps: GapInfo[]
  succeeded: number
  failed: number
  fetched: number
  written: number
  // 中-2②（同 runWindowed）：连续成功末端 + 断链标记 —— 失败窗后水位冻结。
  contiguousEnd: number | null
  contiguousBroken: boolean
  // resolved_range 的末端（与水位同源，修复批 4 #2）：本轮已成功推进到的位置。
  resolvedEnd: number | null
}

async function planRotation(task: SyncTask, ctx: RunCtx, now: number): Promise<RotationPlan> {
  if (task.kind !== 'windowed') throw new RangeError(`轮转调度只接受 windowed 任务：${task.id}`)
  if (task.maxWindowDays === undefined || task.maxWindowDays <= 0) {
    throw new RangeError(`任务 ${task.id} 的 maxWindowDays 非法：${task.maxWindowDays}（必须为正数）`)
  }
  const state = await readWatermark(ctx.store, task.id)
  const requested = ctx.rangeOverride ?? { start: 0, end: now }
  const rangeStart = resolveRangeStart(task, ctx, state, requested, now)
  const resolvedRange: Range = { start: rangeStart, end: Math.max(requested.end, rangeStart) }
  const overlapMs = overlapDaysOf(task)
  // 末端钳制与 runWindowed 同口径（G 高-1）：声明了 windowEndClamp 的任务（考勤/绩效
  // 都是轮转任务）在轮转路径上同样不得发出越界 endTime —— 此前这里少传了一个参数
  // （clampWindowEnd 收 (windows, limit)），等于轮转路径完全没有钳制。
  const limit = windowEndLimit(task, now)
  // 残段窗过滤（修复批 6 #2）：与 runWindowed 同口径 —— 切片+钳制后把非日界首/末段
  // 排除在执行集外、收进 skippedResidual（半日聚合不落日行的裁定对轮转路径同样生效）。
  const rawWindows = resolvedRange.end <= resolvedRange.start
    ? []
    : sliceForTask(task, resolvedRange, task.maxWindowDays)
  // 末端上限之外的窗整窗丢弃 → 与 runWindowed 同口径：计数可见 + 进度行（见那边的注释）。
  const droppedByClamp = rawWindows.filter((w) => w.start >= limit)
  const truncatedSource = rawWindows
  const clamped = clampWindowEnd(rawWindows, limit)
  const skippedResidual = clamped.filter((w) => isResidualWindow(task, w))
  const notResidual = clamped.filter((w) => !isResidualWindow(task, w))
  const links = containedLinks(notResidual, overlapMs)
  const windows = links.kept
  // 重叠压缩掉的窗：与 runWindowed 同口径（见那边的注释）—— 是否算「已覆盖」要等
  // 覆盖窗的结果，由 runRotated 的结算段定（plan 里先带 links）。
  const containedCount = 0
  const outRange: Range = { start: rangeStart,
    end: Math.max(rangeStart, Math.min(resolvedRange.end, limit)) }
  const lock = { by: lockOwner(), at: new Date(now).toISOString() }
  // 无窗可跑（末端上限之后没有可拉数据 / 范围本身为空）：**不置 pending**（与
  // runWindowed 同口径）——状态保持上一轮结论，绝不把 complete 打成 pending
  //（verify 会把 pending 判成未完成）。
  if (windows.length === 0) {
    for (const w of skippedResidual) ctx.onProgress?.(residualNote(task, w))
    for (const w of droppedByClamp) ctx.onProgress?.(clampedAwayNote(task, w, limit))
    for (const w of truncatedByClamp(truncatedSource, limit)) ctx.onProgress?.(clampedShortNote(task, w, limit))
    return { task, state, resolvedRange: outRange, windows, skippedResidual, droppedByClamp, containedCount,
      containedBy: links.containedBy, windowOk: [], truncatedSource, lock, gaps: [],
      succeeded: 0, failed: 0, fetched: 0, written: 0,
      contiguousEnd: null, contiguousBroken: false, resolvedEnd: null }
  }
  for (const w of skippedResidual) ctx.onProgress?.(residualNote(task, w))
  for (const w of droppedByClamp) ctx.onProgress?.(clampedAwayNote(task, w, limit))
  // 截短提示（Codex 2026-11-10 P2）：考勤/绩效这类声明了 windowEndClamp 的任务在
  // `sync run` 里**全部走轮转路径**，此前只有 runWindowed 出这句 —— 实际命令面看不到。
  for (const w of truncatedByClamp(truncatedSource, limit)) ctx.onProgress?.(clampedShortNote(task, w, limit))
  await withStoreRetries(ctx, () => ctx.store.transaction(async (tx) => {
    await markPending(tx, task.id, state, lock)
  }))
  return { task, state, resolvedRange: outRange, windows, skippedResidual, droppedByClamp, containedCount,
    containedBy: links.containedBy, windowOk: windows.map(() => false), truncatedSource, lock, gaps: [],
    succeeded: 0, failed: 0, fetched: 0, written: 0,
    contiguousEnd: null, contiguousBroken: false, resolvedEnd: null }
}

/**
 * 报表按天轮转（spec §5.2 实测策略）：限频按路径独立 30 秒——同一天（第 i 窗）
 * 内跨任务背靠背调用，不同任务之间不共享冷却；逐任务串行推进则会在同一路径上
 * 连发吃满 31 天 × 30 秒 ≈ 2.6 小时，轮转降到 ≈ 16 分钟。
 *
 * 调度形态：round r = 所有任务的第 r 个窗口背靠背跑完，再进 round r+1。
 * 每任务内部仍复用单任务引擎的全部语义（gate → 假空重试 → 同事务落库/推水位/
 * 清缺口 → 配对核对 → gapHint/gap 记录 + 失败窗有界重试 + 水位冻结），
 * 仅执行顺序按「天分组、组内背靠背」交错。单任务请用 runTask；本函数面向
 * REPORT_TASKS 这类 reportDayRotation 批量入口。
 * 写者锁（E 中-1）：每个任务的锁在批次开始时盖上、批次结束（含异常）统一清掉。
 * ⚠️ 「含异常」覆盖**规划阶段**（Codex recheck23 P2-1）：盖锁发生在 `planRotation` 之内，
 * 所以清章必须覆盖「规划到一半就失败」这条路径，否则 A 盖完锁、B 规划失败就直接抛出，
 * A 的锁永久留在库里。
 */
export async function runRotated(tasks: SyncTask[], ctx: RunCtx): Promise<TaskRunResult[]> {
  const progress = ctx.onProgress ?? (() => {})
  const now = nowOf(ctx)

  const plans: RotationPlan[] = []
  let propagating: unknown
  try {
    // ⚠️ 规划循环必须在 try **之内**（Codex recheck23 P2-1）：`planRotation` 在返回计划之前
    // 就把 `sync_state.locked_by/locked_at` 持久化（与 pending 同一事务），所以「A 盖完锁、
    // B 规划失败」会让 A 的锁留在库里 —— 循环在 try 外时，下面的 finally 一次都不会跑，
    // 残留锁让 `sync status` 永远显示 `locked: true`，把水位伪装成有人正在写。
    // 清章对象是**拿到计划的任务**（plans）：盖锁是 `planRotation` 的最后一步（读水位/
    // 参数校验失败的任务本轮没盖过锁，清它的锁只会写到别人的行上）。
    for (const task of tasks) plans.push(await planRotation(task, ctx, now))

    const maxRounds = plans.reduce((m, p) => Math.max(m, p.windows.length), 0)

    // —— round r：各任务第 r 窗背靠背 ——
    for (let round = 0; round < maxRounds; round++) {
      for (const plan of plans) {
        const { task } = plan
        const windows = plan.windows
        if (round >= windows.length) continue
        const w = windows[round]
        const ref: WindowRef = { ...w, index: round, total: windows.length }
        progress(`[${task.id}] 轮转 round ${round + 1}/${maxRounds}: ${new Date(w.start).toISOString()} ~ ${new Date(w.end).toISOString()}`)

        // 限频闸门（同 runWindowed：慢不是错，等待后重试，预算耗尽才记 gap）
        try {
          await acquireGated(ctx, task)
        } catch (e) {
          if (safeKindOf(e) === 'rate_limit_local') {
            plan.failed++
            plan.contiguousBroken = true
            await storeGapOrPrimary(ctx, task, w, 'rate_limit_local', (e as Error).message, plan.gaps, e)
            continue
          }
          throw e
        }

        // fetch（假空重试一次；失败有界重试后记 gap 继续）
        let fetchRes: FetchResult
        try {
          fetchRes = await withRetries(ctx, () => fetchWithFakeEmptyRetry(task, ref, ctx), isTransient)
        } catch (e) {
          plan.failed++
          plan.contiguousBroken = true
          await storeGapOrPrimary(ctx, task, w, fetchGapReason(e), fetchGapDetail(e), plan.gaps, e)
          continue
        }

        const { kept } = applyEnrich(task, fetchRes.rows)
        plan.fetched += fetchRes.rows.length
        const expected = fetchRes.apiCount !== undefined ? fetchRes.apiCount : kept.length
        // 推进值（中-2②，同 runWindowed）：未断链 = 本窗 end；断链后冻结在连续成功末端
        //（可能为 null → 不推水位）。区间起点与 runWindowed 同源（plan.resolvedRange.start）。
        const watermarkMs = plan.contiguousBroken ? plan.contiguousEnd : w.end
        const watermarkRange: Range | null = watermarkMs === null
          ? null
          : { start: plan.resolvedRange.start, end: watermarkMs }
        try {
          const written = await withRetries(
            ctx, () => commitWindow(ctx, task, w, kept, expected, watermarkRange, plan.lock), isTransient)
          plan.written += written
          plan.succeeded++
          plan.windowOk[round] = true
          plan.resolvedEnd = watermarkMs
          if (!plan.contiguousBroken) plan.contiguousEnd = w.end
        } catch (e) {
          plan.failed++
          plan.contiguousBroken = true
          const isMismatch = safeCodeOf(e) === 'count_mismatch'
          plan.written += kept.length
          await storeGapOrPrimary(ctx, task, w, isMismatch ? 'count_mismatch' : 'write_failed',
            isMismatch ? (e as Error).message : writeFailedDetail(e, { storeLocation: ctx.storeLocation }), plan.gaps, e)
          continue
        }
        for (const h of (Array.isArray(fetchRes.gapHint) ? fetchRes.gapHint : [fetchRes.gapHint])) {
          if (h === undefined) continue
          await storeGap(ctx, task, w, h.reason, gapHintDetail(h), plan.gaps)
        }
        progress(`[${task.id}] 轮转 round ${round + 1}/${maxRounds} 完成：拉取 ${fetchRes.rows.length} 行，写入 ${kept.length} 行`)
      }
    }
  } catch (e) {
    propagating = carryRecordedMark(e, plans.map((p) => ({ taskId: p.task.id, gaps: p.gaps })), '后续步骤', ctx.storeLocation)
    throw propagating
  } finally {
    // 批次结束（含异常）统一清章：每个任务的锁都由本函数盖上，也必须由本函数清掉。
    // 标记证据给**整批**的：任一任务的清锁失败都把整批结果顶掉，别处的标记不能丢
    //（CR recheck10 major）。
    // ⚠️ 逐个尝试、不短路（CR recheck11 minor）：前一个任务的清锁失败不得让后面任务的
    // 锁留在库里；失败照旧上抛（第一条），其余 attempt 完再抛。
    // ⚠️ 清章对象是**拿到计划的任务**（plans）：盖锁是 planRotation 的最后一步，
    // 规划失败的任务本轮没盖过锁（清它的锁只会写到别人的行上）。
    const sources = plans.map((p) => ({ taskId: p.task.id, gaps: p.gaps }))
    let cleanupFailed = false
    let firstCleanupFailure: unknown
    for (const plan of plans) {
      try {
        await releaseLockPreservingMarker(ctx, plan.task, sources, propagating)
      } catch (e) {
        if (!cleanupFailed) { cleanupFailed = true; firstCleanupFailure = e }
      }
    }
    if (cleanupFailed) throw firstCleanupFailure
  }

  // —— 汇总（空窗任务 total=0、complete，与 runWindowed 空跑语义一致）——
  // T13 接线（T7 报告遗留）：resolvedRange 回显各任务的真实合成范围，不再是粗粒度汇总。
  // 末端与水位同源（修复批 4 #2）：断链时 = 连续成功末端（resolvedEnd），未断链 = 请求末。
  // ⚠️ 末端是「上次成功推进到的时刻」，与删除边界（天对齐下取 dayOf(end−1ms)，
  // 见 writeRows）刻意不同：前者是位置、后者是行集覆盖。
  return plans.map((p) => {
    // 合并窗结算（与 runWindowed 同口径，Codex 2026-11-10 第三轮 P2）：覆盖窗成功才算
    // contained；覆盖窗失败 → 该段没拉到 → 归 skipped 并逐窗出进度行。
    let contained = 0
    let unreached = 0
    for (let i = 0; i < p.windows.length; i++) {
      const merged = p.containedBy[i] ?? []
      if (merged.length === 0) continue
      if (p.windowOk[i] === true) contained += merged.length
      else {
        unreached += merged.length
        for (const w of merged) progress(containedUnreachedNote(p.task, w))
      }
    }
    const skippedTotal = p.skippedResidual.length + p.droppedByClamp.length + unreached
    return {
      taskId: p.task.id,
      // 修复批 6 #2：残段窗计入 total、标 skipped（与 runWindowed 同口径）。
      windows: { total: p.windows.length + skippedTotal,
        succeeded: p.succeeded, failed: p.failed,
        skipped: skippedTotal,
        ...(contained > 0 ? { contained } : {}) },
      rows: { fetched: p.fetched, written: p.written },
      resolvedRange: { start: p.resolvedRange.start, end: p.resolvedEnd ?? p.resolvedRange.start },
      gaps: p.gaps,
      status: p.failed === 0 ? 'complete' as const : 'partial' as const,
    }
  })
}
