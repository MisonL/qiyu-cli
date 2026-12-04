// src/commands/sync-coverage.ts —— `sync coverage` 的纯函数层（零 IO、零时钟、无方言 SQL）。
//
// 月报取数需求（2026-12-04 Orca handoff，spec D2）：给定区间与表，回答
// 「期望覆盖的每一天是否都有数据、区间内有没有失败窗口记录」。
//
// 判据：
//   · 期望日期 = 区间 [since, until)（**半开**，与 sync run 的窗口口径一致）里的全部
//     Shanghai 自然日 —— 首末非整日也各算一天（部分覆盖算覆盖，只要行落在该日内）。
//   · 实际覆盖 = 表时间列在各期望日内的行（按时刻解析后落到上海日）。epoch-ms /
//     iso-day / iso-instant 三种列的原始值都先解析成时刻再分桶 —— 与
//     `query/table-query.ts` 的时间比较同一原则（按时刻，不按原始字符串）。
//   · 失败窗口 = `sync_gaps` 里与该区间相交的记录（同区间同原因去重）。
//     rangeStart/rangeEnd 是引擎落库的 epoch 毫秒字符串（sync/state.ts recordGap）；
//     非毫秒形态的存量行**保守计入**（无法判定相交 ≠ 无缺口 —— 不能静默丢）。
//
// 「某天没有行」有两种成因：那天上游真的没有数据，或没同步到。本模块不做区分，
// 由 failed_windows 与 complete 的图例说明 —— 不猜。
import type { GapRow } from '../sync/state.js'
import type { TimeColumnKind } from '../store/schema.js'
import { DAY_MS, MAX_SHANGHAI_SAFE_MS, msToShanghaiIso, shanghaiDayKey, shanghaiDayStart } from '../core/time.js'

/**
 * 单次统计的期望天数上限（约 10 年）。
 * 目的是挡住 `--since 1970 --until 9999` 这类输入把枚举/日期数组撑爆
 * （2.9M 个日期键 ≈ 数百 MB）；月报场景是 28–31 天，上限只防误用。
 */
export const MAX_COVERAGE_DAYS = 3660

export interface FailedWindow {
  /** 缺口起点（`+08:00` ISO；非毫秒形态的存量行原样回显）。 */
  start: string
  /** 缺口终点（同上；null = 未知终点）。 */
  end: string | null
  reason: string
}

/**
 * 期望覆盖的日期键（YYYY-MM-DD，上海），按日期升序。
 * `[since, until)` 半开：until 时刻所在日**不在**期望集合里 —— 与 sync run 的
 * `--until` 是右开端点一致（那边 end 之后的日不会被拉取）。
 *
 * 调用方必须先用 `MAX_COVERAGE_DAYS` 把输入挡在上限内（本函数不做截断了事 ——
 * 静默截断会把「统计了 10 年」说成「统计了全部」）。
 */
export function expectedDayKeys(since: number, until: number): string[] {
  const out: string[] = []
  for (let d = shanghaiDayStart(since); d < until; d += DAY_MS) {
    out.push(shanghaiDayKey(d))
  }
  return out
}

/**
 * 时间列原始值 → 上海自然日键集合。
 *   · epoch-ms：Number() 解析（库里是毫秒数字串）；
 *   · iso-day / iso-instant：Date.parse 按时刻解析（iso-day 的日期-only 值经 UTC
 *     解析后 +8 仍落在同一天；带 T16:00:00Z 的变体按真实时刻落次日 —— 与
 *     `msToShanghaiIso` 的「日期-only 不得喂给 ISO 分支」不同，这里日期-only 是
 *     列声明的正常形态，解析成 UTC 零点再分桶对 day 键无偏移损失）。
 * 不可解析 / 越界的值跳过（SQL 形态谓词已排除它们；这里兜底不抛）。
 */
export function bucketDayKeys(values: readonly unknown[], kind: TimeColumnKind): Set<string> {
  const days = new Set<string>()
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue
    const s = String(v)
    const n = kind === 'epoch-ms' ? Number(s) : Date.parse(s)
    if (!Number.isFinite(n) || Math.abs(n) > MAX_SHANGHAI_SAFE_MS) continue
    days.add(shanghaiDayKey(n))
  }
  return days
}

/**
 * `sync_gaps` 中与 `[since, until)` 相交的缺口 → 输出形态（同区间同原因去重，
 * 按 start 升序）。
 *
 * 相交判据：`gapStart < until && (gapEnd === null || gapEnd > since)`。
 * rangeEnd 为 null 表示引擎没记录终点 —— 按「延伸到无穷」处理（保守）。
 * rangeStart/rangeEnd 非毫秒形态（不该出现，但存量行无法排除）时保守计入、
 * 不做相交判定 —— 「无法确认」不能被渲染成「没有缺口」。
 */
export function failedWindowsInRange(
  gaps: readonly GapRow[], since: number, until: number,
): FailedWindow[] {
  const out: FailedWindow[] = []
  const seen = new Set<string>()
  for (const g of gaps) {
    const gs = Number(g.rangeStart)
    const ge = g.rangeEnd === null ? null : Number(g.rangeEnd)
    const numeric = Number.isFinite(gs)
    if (numeric) {
      const end = ge !== null && Number.isFinite(ge) ? ge : null
      if (gs >= until) continue
      if (end !== null && end <= since) continue
    }
    const key = `${g.rangeStart}|${g.rangeEnd ?? ''}|${g.reason}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      start: msToShanghaiIso(g.rangeStart),
      end: g.rangeEnd === null ? null : msToShanghaiIso(g.rangeEnd),
      reason: g.reason,
    })
  }
  out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
  return out
}
