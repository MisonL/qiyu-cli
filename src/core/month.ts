// src/core/month.ts —— `--month YYYY-MM` 的解析（纯函数，唯一定义点）。
//
// 月报取数需求（2026-12-04 Orca handoff）：调用方不再手工拼窗口，`--month` 等价于
// `--since <YYYY-MM-01T00:00:00+08:00> --until <次月 01T00:00:00+08:00>`（左闭右开，
// 与 `--until` 的既有右开语义一致）。Asia/Shanghai 无夏令时，固定 +08:00（同 core/time.ts）。

import { SHANGHAI_OFFSET_MS } from './time.js'

export interface MonthRange {
  /** 该月 1 日 00:00（+08:00）的绝对毫秒。 */
  start: number
  /** 次月 1 日 00:00（+08:00）的绝对毫秒（右开）。 */
  end: number
}

/**
 * 解析 `YYYY-MM`（**严格两位月份**）。非法形态抛中文 Error（usage 层负责包成退出码 2）：
 *   · 形态不符（`2026-1`、`2026-13`、带日、空串）；
 *   · 年份超出 1970–9999（下界防 `Date.UTC` 的 0–99 映射到 1900 年代，上界防渲染越界）。
 * 不读时钟 —— 同一输入永远同一输出。
 */
export function parseMonth(text: string): MonthRange {
  const m = /^(\d{4})-(\d{2})$/.exec(text)
  if (m === null) {
    throw new Error(`--month 需要 YYYY-MM（两位月份），收到：${JSON.stringify(text)}；例如 --month 2026-10`)
  }
  const year = Number(m[1])
  const month = Number(m[2])
  if (month < 1 || month > 12) {
    throw new Error(`--month 的月份必须是 01–12，收到：${JSON.stringify(text)}；例如 --month 2026-10`)
  }
  if (year < 1970 || year > 9999) {
    throw new Error(`--month 的年份必须在 1970–9999 之间，收到：${JSON.stringify(text)}`)
  }
  const nextYear = month === 12 ? year + 1 : year
  const nextMonth = month === 12 ? 1 : month + 1
  return {
    start: Date.UTC(year, month - 1, 1) - SHANGHAI_OFFSET_MS,
    end: Date.UTC(nextYear, nextMonth - 1, 1) - SHANGHAI_OFFSET_MS,
  }
}

/**
 * `--month` 与 `--since/--until` 的互斥裁决（唯一实现点，sync run / sync coverage /
 * query 共用）。返回按 month 换算后的 `{ since, until }` 原始串（供既有解析器处理），
 * 或原样传回。
 *
 * `rightEnd` 按**消费方谓词的开闭**选（这不是风格选项，选错就是漏算/多算一行）：
 *   · `'open'`（默认）—— sync 族（run / coverage）：窗口是半开 `[since, until)`，
 *     右端就是次月 1 日 0 点。
 *   · `'closed'` —— query 族（--table / --custom-field）：时间谓词是闭区间 `<=`
 *     （iso-day 列还会把边界取整到该自然日全天、epoch-ms 含边界瞬间的整点行），
 *     右端必须回退 1ms 到本月最后一刻，否则次月 1 日的行会被算进本月
 *     （2026-12-04 实测：sessions.startTime 恰在 11-01T00:00 的会话被计入 10 月）。
 *
 * 重载：month 在场时两端**必然**是换算出的字符串（互斥检查会先挡掉混用），
 * 让调用点拿到非可选类型，而不是在 `Record<string, string>` 上赋 `string | undefined`。
 */
export function resolveMonthFlags(
  flags: { month: string; since?: string; until?: string },
  format: (ms: number) => string,
  rightEnd?: 'open' | 'closed',
): { since: string; until: string }
export function resolveMonthFlags(
  flags: { month?: string; since?: string; until?: string },
  format: (ms: number) => string,
  rightEnd?: 'open' | 'closed',
): { since?: string; until?: string }
export function resolveMonthFlags(
  flags: { month?: string; since?: string; until?: string },
  format: (ms: number) => string,
  rightEnd: 'open' | 'closed' = 'open',
): { since?: string; until?: string } {
  if (flags.month === undefined) return { since: flags.since, until: flags.until }
  if (flags.since !== undefined || flags.until !== undefined) {
    throw new Error('--month 与 --since/--until 互斥：按月给区间，或显式给两端，不要混用')
  }
  const r = parseMonth(flags.month)
  // 开区间右端是「次月 1 日」：9999-12 的次月落在可表示范围之外（+010000-…），
  // 下游 parseTimeArg 的 ISO 正则只收 4 位年 —— 不在这里拒绝，用户会收到一条
  // 点名自己从未给过的 `--until 无法解析：+010000-01-01T00:00:00+08:00`
  //（2026-12-04 评审 F19：报错必须点名真正的来源）。
  if (rightEnd === 'open' && r.end > 8.64e15) {
    throw new Error(`--month ${flags.month} 的上界超出可表示范围：开区间右端需要次月 1 日`
      + '（年份上限 9999）；请改用 --since/--until 显式给区间')
  }
  return {
    since: format(r.start),
    until: format(rightEnd === 'closed' ? r.end - 1 : r.end),
  }
}
