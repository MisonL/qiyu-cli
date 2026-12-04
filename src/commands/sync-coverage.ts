// src/commands/sync-coverage.ts —— `sync coverage` 的纯函数层（零 IO、零时钟）。
//
// 月报取数需求（2026-12-04 Orca handoff，spec D2）：给定区间与表，回答
// 「期望覆盖的每一天是否都有数据、区间内有没有失败窗口记录」。
//
// 判据：
//   · 期望日期 = 区间 [since, until)（**半开**，与 sync run 的窗口口径一致）里的全部
//     Shanghai 自然日 —— 首末非整日也各算一天（部分覆盖算覆盖，只要行落在该日内）。
//   · 实际覆盖 = 表时间列在区间内的行按上海日去重后的集合。分桶在**方言层**
//     （`QueryDialect.dayBucketExpr`，纯算术 day = FLOOR((epoch_ms + 8h) / 24h)），
//     本模块只负责「日索引 ↔ 日期键」的换算与集合比对 —— 分桶算式与 `shanghaiDayKey`
//     的一致性由测试逐毫秒钉住。⚠️ 原实现取原始值在 JS 分桶（spec D2 初稿），
//     2026-12-04 评审后修订：SQLite 的时间谓词依赖读子进程 UDF，store 读路径
//     没有它们（命令在 sqlite 上完全不可用）；且大区间会把整段原始值搬进内存。
//   · 失败窗口 = `sync_gaps` 里与该区间相交的记录（同区间同原因去重）。
//     rangeStart/rangeEnd 是引擎落库的 epoch 毫秒字符串（sync/state.ts recordGap）；
//     非毫秒形态的存量行**保守计入**（无法判定相交 ≠ 无缺口 —— 不能静默丢）。
//
// 「某天没有行」有三种成因：那天上游真的没有数据、没同步到、或该日全部行的
// 时间值不符合约定形态被过滤（调用方对第三种发 warning）。本模块不做区分，
// 由 failed_windows 与 complete 的图例说明 —— 不猜。
import type { GapRow } from '../sync/state.js'
import { DAY_MS, msToShanghaiIso, shanghaiDayKey, shanghaiDayStart } from '../core/time.js'

/**
 * 单次统计的期望天数上限（约 10 年）。
 * 目的是挡住 `--since 1970 --until 9999` 这类输入把枚举/日期数组撑爆
 * （2.9M 个日期键 ≈ 数百 MB）；月报场景是 28–31 天，上限只防误用。
 * ⚠️ 调用方必须先用 `dayCountBetween` 做算术预检、**再**枚举（评审 F5：
 * 原实现在枚举之后才比对上限，千万级区间要憋 6.7s / 199MB 才报 usage）。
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
 * `[since, until)` 覆盖的上海自然日**数量**（算术解，不枚举）。
 * 恒等于 `expectedDayKeys(since, until).length`（测试对多种端点形态交叉钉住）——
 * 上限预检用它，避免先枚举再拒绝。
 */
export function dayCountBetween(since: number, until: number): number {
  return Math.ceil((until - shanghaiDayStart(since)) / DAY_MS)
}

/**
 * 期望覆盖的日期键（YYYY-MM-DD，上海），按日期升序。
 * `[since, until)` 半开：until 时刻所在日**不在**期望集合里 —— 与 sync run 的
 * `--until` 是右开端点一致（那边 end 之后的日不会被拉取）。
 *
 * 调用方必须先用 `dayCountBetween` + `MAX_COVERAGE_DAYS` 把输入挡在上限内
 * （本函数不做截断了事 —— 静默截断会把「统计了 10 年」说成「统计了全部」）。
 */
export function expectedDayKeys(since: number, until: number): string[] {
  const out: string[] = []
  for (let d = shanghaiDayStart(since); d < until; d += DAY_MS) {
    out.push(shanghaiDayKey(d))
  }
  return out
}

/**
 * 方言层返回的日索引（自 1970-01-01 的上海自然日序号）→ 日期键（YYYY-MM-DD）。
 * 换算依据：day 的起点在 UTC 是 `day*DAY_MS − 8h`，其上海日期 == UTC 时刻
 * `day*DAY_MS` 的 UTC 日期（两者相差恰 8 小时 = 上海偏移的逆），所以直接取
 * `Date(day*DAY_MS)` 的 UTC 日期即可，不依赖运行环境的 ICU。
 * 不可表示的值（非有限 / 超出 Date 范围）→ null（防御，不抛）。
 */
export function dayIndexToKey(index: number): string | null {
  if (!Number.isFinite(index)) return null
  const ms = index * DAY_MS
  if (Math.abs(ms) > 8.64e15) return null
  return new Date(ms).toISOString().slice(0, 10)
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
