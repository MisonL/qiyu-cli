// tests/core/month.test.ts —— `--month` 解析与互斥裁决的纯函数测试。
import { describe, it, expect } from 'vitest'
import { parseMonth, resolveMonthFlags } from '../../src/core/month.js'
import { shanghaiIso } from '../../src/core/time.js'

describe('parseMonth', () => {
  it('上海自然月左闭右开：2026-10 → 10-01 00:00 至 11-01 00:00', () => {
    const r = parseMonth('2026-10')
    expect(shanghaiIso(r.start)).toBe('2026-10-01T00:00:00+08:00')
    expect(shanghaiIso(r.end)).toBe('2026-11-01T00:00:00+08:00')
  })

  it('12 月跨年：2026-12 的右端是 2027-01-01', () => {
    const r = parseMonth('2026-12')
    expect(shanghaiIso(r.start)).toBe('2026-12-01T00:00:00+08:00')
    expect(shanghaiIso(r.end)).toBe('2027-01-01T00:00:00+08:00')
  })

  it('闰年 2 月按自然月边界（2024-02 → 03-01）', () => {
    expect(shanghaiIso(parseMonth('2024-02').end)).toBe('2024-03-01T00:00:00+08:00')
  })

  it('非法形态一律抛错且点名形态要求', () => {
    for (const bad of ['', '2026-1', '2026-10-01', '202610', 'abcd-ef']) {
      expect(() => parseMonth(bad), bad).toThrow(/YYYY-MM/)
    }
    // 形态对、月份越界：报错必须点名 01–12（不是笼统的形态错误）
    for (const bad of ['2026-13', '2026-00']) {
      expect(() => parseMonth(bad), bad).toThrow(/01–12/)
    }
  })

  it('年份越界被拒绝（下界防 Date.UTC 的 0–99 映射，上界防渲染越界）', () => {
    expect(() => parseMonth('1969-12')).toThrow(/1970–9999/)
    expect(() => parseMonth('0099-01')).toThrow(/1970–9999/)
  })
})

describe('resolveMonthFlags', () => {
  const fmt = (ms: number): string => String(ms)

  it('只给 month：换算成两端；两者都不给：原样返回', () => {
    const r = parseMonth('2026-10')
    expect(resolveMonthFlags({ month: '2026-10' }, fmt)).toEqual({ since: String(r.start), until: String(r.end) })
    expect(resolveMonthFlags({ since: 'x', until: 'y' }, fmt)).toEqual({ since: 'x', until: 'y' })
    expect(resolveMonthFlags({}, fmt)).toEqual({ since: undefined, until: undefined })
  })

  it("rightEnd='closed'（query 族的闭区间谓词）：右端回退 1ms 到本月最后一刻", () => {
    const r = parseMonth('2026-10')
    expect(resolveMonthFlags({ month: '2026-10' }, fmt, 'closed'))
      .toEqual({ since: String(r.start), until: String(r.end - 1) })
    // 默认 'open'（sync 族）不变
    expect(resolveMonthFlags({ month: '2026-10' }, fmt).until).toBe(String(r.end))
  })

  it('与 --since/--until 同用 → 互斥错误', () => {
    expect(() => resolveMonthFlags({ month: '2026-10', since: 'x' }, fmt)).toThrow(/互斥/)
    expect(() => resolveMonthFlags({ month: '2026-10', until: 'y' }, fmt)).toThrow(/互斥/)
  })
})
