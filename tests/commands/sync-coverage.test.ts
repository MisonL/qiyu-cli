// tests/commands/sync-coverage.test.ts —— `sync coverage`（月报取数的覆盖自检）。
//
// 两层：
//   1. 纯函数（expectedDayKeys / bucketDayKeys / failedWindowsInRange）—— 分桶边界、
//      半开区间、缺口相交与去重，零 IO；
//   2. 命令面（本地 DuckDB 临时库，真实查询路径）：上海自然月的期望日 vs 实际覆盖、
//      sync_gaps 相交、watermark 原样透传、参数错误先于任何 store 工作。
// 全部合成数据；不触网、不调七鱼接口。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncCommand } from '../../src/commands/sync.js'
import { bucketDayKeys, expectedDayKeys, failedWindowsInRange } from '../../src/commands/sync-coverage.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { DAY_MS, shanghaiIso } from '../../src/core/time.js'
import type { Store } from '../../src/store/types.js'
import type { GapRow } from '../../src/sync/state.js'

// DuckDB 冷启动偶发 >5s（与 tests/commands/query.test.ts 同款放宽）。
vi.setConfig({ testTimeout: 30_000 })

let dir = ''
let out = ''
let err = ''
const dbPath = (): string => join(dir, 'q.db')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-coverage-'))
  out = ''; err = ''
  captureSinks((s) => { out += s }, (s) => { err += s })
  vi.stubEnv('HOME', dir)   // 隔离真实 ~（配置文件与默认库路径都走 HOME）
  vi.stubEnv('USERPROFILE', dir)
  vi.stubEnv('QIYU_DB_PATH', ''); vi.stubEnv('QIYU_STORE_BACKEND', '')
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const data = (): Record<string, unknown> => JSON.parse(out).data
const errorOf = (): Record<string, unknown> => JSON.parse(out).error

/** 跑一次 sync coverage；--db 固定指向临时库。 */
async function c(...args: string[]): Promise<number> {
  out = ''; err = ''
  return syncCommand(['coverage', ...args, '--db', dbPath()])
}

/** 上海某日 00:00 的 epoch 毫秒（合成用例的时间常量）。 */
const dayStart = (isoDay: string): number => Date.parse(`${isoDay}T00:00:00+08:00`)

/** 会话行（payload 为合成 JSON；userPhone 是明显的测试号码）。 */
const sessionRow = (id: string, startMs: number): Record<string, unknown> => ({
  session_id: id, payload: JSON.stringify({ id }), staffId: '1000001',
  startTime: String(startMs), endTime: null, session_type: 'human', categoryDetail: null,
  userPhone: '13800001111', userName: '测试用户', userEmail: null, userAddress: null,
  fromIp: null, userIpCity: null, userCrmInfo: null,
  synchronized_at: '2026-12-04T00:00:00.000Z',
})

/** rw 建库 + 造数；调用方无需再关闭。 */
async function seed(
  sessions: Array<Record<string, unknown>>,
  gaps: Array<Record<string, unknown>> = [],
  state: Record<string, unknown> | null = null,
): Promise<void> {
  const s: Store = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  try {
    await s.init()
    if (sessions.length > 0) await s.upsert('sessions', sessions)
    if (gaps.length > 0) await s.upsert('sync_gaps', gaps)
    if (state !== null) await s.upsert('sync_state', [state])
  } finally {
    await s.close()
  }
}

const gapRow = (startMs: number, endMs: number | null, reason: string, detail = '合成用例'): Record<string, unknown> =>
  ({ dataset: 'sessions.export', range_start: String(startMs), range_end: endMs === null ? null : String(endMs), reason, recorded_at: '2026-12-04T00:00:00.000Z', detail })

const stateRow = (dataset: string, watermark: string | null, lastSyncedAt: string | null): Record<string, unknown> => ({
  dataset, watermark, range_status: 'complete', last_error: null, locked_by: null, locked_at: null,
  last_synced_at: lastSyncedAt, next_allowed_at: null, last_rate_limited_at: null,
  resolved_range_start: null, resolved_range_end: null,
})

// —— 纯函数层 ——

describe('expectedDayKeys（半开区间 [since, until)）', () => {
  it('2026-10 是 31 天，首尾为 10-01 / 10-31（until 时刻所在日不计入）', () => {
    const days = expectedDayKeys(dayStart('2026-10-01'), dayStart('2026-11-01'))
    expect(days).toHaveLength(31)
    expect(days[0]).toBe('2026-10-01')
    expect(days[30]).toBe('2026-10-31')
  })

  it('单日区间：只含起点那一天（until = 同日 00:00 的下一天）', () => {
    expect(expectedDayKeys(dayStart('2026-10-01'), dayStart('2026-10-02'))).toEqual(['2026-10-01'])
  })

  it('首末非整日也各算一天（部分覆盖算覆盖）', () => {
    const since = dayStart('2026-10-01') + 12 * 3_600_000
    const until = dayStart('2026-10-03') + 12 * 3_600_000
    expect(expectedDayKeys(since, until)).toEqual(['2026-10-01', '2026-10-02', '2026-10-03'])
  })
})

describe('bucketDayKeys（按时刻落 Shanghai 日）', () => {
  it('epoch-ms 数字串：边界按上海零点切日', () => {
    const d1 = dayStart('2026-10-01')
    const days = bucketDayKeys([String(d1), String(d1 + DAY_MS - 1), String(d1 + DAY_MS)], 'epoch-ms')
    // d1 与 d1+1天-1ms 都在 10-01；d1+1天 恰好是 10-02 零点
    expect([...days].sort()).toEqual(['2026-10-01', '2026-10-02'])
  })

  it('iso-day 的日期-only 值落在当天；iso-instant 的 UTC 时刻按上海日换算', () => {
    expect([...bucketDayKeys(['2026-10-15'], 'iso-day')]).toEqual(['2026-10-15'])
    // 2026-10-15T16:00:00Z = 上海 2026-10-16 00:00
    expect([...bucketDayKeys(['2026-10-15T16:00:00Z'], 'iso-instant')]).toEqual(['2026-10-16'])
  })

  it('脏值/越界/空值被跳过，不产生 NaN 日期键', () => {
    const days = bucketDayKeys(['not-a-date', '', null, undefined, '1e300'], 'iso-instant')
    expect(days.size).toBe(0)
    const epoch = bucketDayKeys(['abc', '999999999999999999999'], 'epoch-ms')
    expect(epoch.size).toBe(0)
  })
})

describe('failedWindowsInRange（缺口与区间相交）', () => {
  const gap = (dataset: string, start: number, end: number | null, reason = 'fetch_failed'): GapRow =>
    ({ dataset, rangeStart: String(start), rangeEnd: end === null ? null : String(end), reason, recordedAt: 'x', detail: null })

  const since = dayStart('2026-10-01')
  const until = dayStart('2026-11-01')

  it('相交的保留（含跨两端 / 端点相接），完全在区间外的排除', () => {
    const before = gap('sessions.export', since - 2 * DAY_MS, since - DAY_MS)
    const touchStart = gap('sessions.export', since - DAY_MS, since + 1)          // 与起点相接 → 相交
    const inside = gap('sessions.export', since + 3 * DAY_MS, since + 4 * DAY_MS)
    const straddle = gap('sessions.export', until - 1, until + DAY_MS)           // 跨右端
    const after = gap('sessions.export', until, until + DAY_MS)                  // 恰好落在 until → 不相交（半开）
    const out = failedWindowsInRange([before, touchStart, inside, straddle, after], since, until)
    expect(out.map((w) => w.start)).toEqual([
      shanghaiIso(since - DAY_MS), shanghaiIso(since + 3 * DAY_MS), shanghaiIso(until - 1),
    ])
  })

  it('range_end = null 视为延伸到无穷（起点在区间内即计入）', () => {
    const open = gap('sessions.export', since + DAY_MS, null)
    expect(failedWindowsInRange([open], since, until)).toHaveLength(1)
  })

  it('同区间同原因去重；同区间不同原因各自保留', () => {
    const a = gap('sessions.export', since + DAY_MS, since + 2 * DAY_MS, 'fetch_failed')
    const b = gap('sessions.export', since + DAY_MS, since + 2 * DAY_MS, 'fetch_failed')
    const c = gap('sessions.export', since + DAY_MS, since + 2 * DAY_MS, 'row_missing_key')
    const out = failedWindowsInRange([a, b, c], since, until)
    expect(out).toHaveLength(2)
    expect(out.map((w) => w.reason).sort()).toEqual(['fetch_failed', 'row_missing_key'])
  })

  it('非毫秒形态的存量行保守计入（无法判定相交 ≠ 没有缺口）', () => {
    const weird: GapRow = { dataset: 'sessions.export', rangeStart: 'unknown', rangeEnd: null, reason: 'fetch_failed', recordedAt: 'x', detail: null }
    const out = failedWindowsInRange([weird], since, until)
    expect(out).toEqual([{ start: 'unknown', end: null, reason: 'fetch_failed' }])
  })
})

// —— 命令面（本地 DuckDB） ——

describe('sync coverage 参数错误（先于任何 store 工作）', () => {
  it('缺 --table / 未知表 / 不可统计的表 → 退出 2 并点名可用集合', async () => {
    expect(await c('--month', '2026-10')).toBe(2)
    expect(out).toContain('缺少 --table')
    expect(out).toContain('sessions')

    expect(await c('--table', 'sess', '--month', '2026-10')).toBe(2)
    expect(out).toContain('候选')
    expect(out).toContain('sessions')

    // knowledge_items 有表无 windowed 同步任务 → 不可统计
    expect(await c('--table', 'knowledge_items', '--month', '2026-10')).toBe(2)
    expect(out).toContain('没有 windowed 同步任务')
  })

  it('--month 与 --since 互斥；非法月份点名 01–12；只有一端 → 需完整区间', async () => {
    expect(await c('--table', 'sessions', '--month', '2026-10', '--since', '2026-10-01')).toBe(2)
    expect(out).toContain('互斥')

    expect(await c('--table', 'sessions', '--month', '2026-13')).toBe(2)
    expect(out).toContain('01–12')

    expect(await c('--table', 'sessions', '--since', '2026-10-01')).toBe(2)
    expect(out).toContain('完整区间')

    expect(await c('--table', 'sessions', '--since', 'nonsense', '--until', '2026-11-01')).toBe(2)
    expect(out).toContain('--since 无法解析')

    expect(await c('--table', 'sessions', '--since', '2026-11-01', '--until', '2026-10-01')).toBe(2)
    expect(out).toContain('区间无效')
  })

  it('库不存在 → store_not_initialized（环境错误，排在参数错误之后）', async () => {
    expect(await c('--table', 'sessions', '--month', '2026-10')).toBe(1)
    expect(errorOf()['code']).toBe('store_not_initialized')
  })
})

describe('sync coverage 输出（2026-10，合成数据）', () => {
  it('缺 28 天 + 一个相交失败窗口 → complete=false，但退出码 0', async () => {
    await seed(
      [sessionRow('s1', dayStart('2026-10-01')), sessionRow('s2', dayStart('2026-10-02')),
        sessionRow('s3', dayStart('2026-10-03'))],
      [gapRow(dayStart('2026-10-05'), dayStart('2026-10-06'), 'fetch_failed'),
        gapRow(dayStart('2026-09-01'), dayStart('2026-09-02'), 'fetch_failed')],  // 区间外，不出现
      stateRow('sessions.export', '2026-11-01T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
    )
    expect(await c('--table', 'sessions', '--month', '2026-10')).toBe(0)
    const d = data()
    expect(d['table']).toBe('sessions')
    expect(d['task']).toBe('sessions.export')
    expect(d['range']).toEqual(['2026-10-01T00:00:00+08:00', '2026-11-01T00:00:00+08:00'])
    expect(d['days_total']).toBe(31)
    expect(d['days_covered']).toBe(3)
    expect(d['missing_dates']).toHaveLength(28)
    expect(d['missing_dates']).toContain('2026-10-04')
    expect(d['missing_dates']).not.toContain('2026-10-01')
    expect(d['failed_windows']).toEqual([
      { start: '2026-10-05T00:00:00+08:00', end: '2026-10-06T00:00:00+08:00', reason: 'fetch_failed' },
    ])
    expect(d['complete']).toBe(false)
    // sync_state 的原样字符串（UTC Z 形态）——不与 range 的 +08:00 形态混同
    expect(d['watermark']).toBe('2026-11-01T00:00:00.000Z')
    expect(d['last_synced_at']).toBe('2026-12-04T00:00:00.000Z')
  })

  it('整月每天都有数据且无缺口 → complete=true；显式 --since/--until 与 --month 等价', async () => {
    const rows: Array<Record<string, unknown>> = []
    for (let i = 0; i < 31; i++) rows.push(sessionRow(`d${i}`, dayStart('2026-10-01') + i * DAY_MS))
    await seed(rows)
    expect(await c('--table', 'sessions', '--month', '2026-10')).toBe(0)
    const d = data()
    expect(d['complete']).toBe(true)
    expect(d['days_covered']).toBe(31)
    expect(d['missing_dates']).toEqual([])
    expect(d['failed_windows']).toEqual([])
    expect(d['watermark']).toBeNull()
    expect(d['last_synced_at']).toBeNull()

    out = ''
    expect(await c('--table', 'sessions', '--since', '2026-10-01', '--until', '2026-11-01')).toBe(0)
    const e = data()
    expect(e['days_total']).toBe(31)
    expect(e['complete']).toBe(true)
    expect(e['range']).toEqual(['2026-10-01T00:00:00+08:00', '2026-11-01T00:00:00+08:00'])
  })

  it('恰好落在 until 时刻的会话属于下月，不改变本月缺失集合', async () => {
    // 只在 11-01 00:00（右开端点）有一行 → 10 月每天都缺
    await seed([sessionRow('boundary', dayStart('2026-11-01'))])
    expect(await c('--table', 'sessions', '--month', '2026-10')).toBe(0)
    const d = data()
    expect(d['days_covered']).toBe(0)
    expect(d['missing_dates']).toHaveLength(31)
    expect(d['complete']).toBe(false)
  })

  it('--table 大小写折叠与 query --table 同规则（SESSIONS 合法）', async () => {
    await seed([sessionRow('s1', dayStart('2026-10-01'))])
    expect(await c('--table', 'SESSIONS', '--month', '2026-10')).toBe(0)
    expect(data()['table']).toBe('sessions')
  })
})
