// tests/commands/sync-coverage.test.ts —— `sync coverage`（月报取数的覆盖自检）。
//
// 三层：
//   1. 纯函数（expectedDayKeys / dayCountBetween / dayIndexToKey / failedWindowsInRange）
//      —— 半开区间、算术天数与枚举长度交叉、日索引换算的边界、缺口相交与去重，零 IO；
//   2. 命令面（本地 DuckDB 临时库，真实读沙箱路径）：上海自然月的期望日 vs 实际覆盖、
//      sync_gaps 相交、watermark 原样透传、参数错误先于任何 store 工作、脏值诊断 warning；
//   3. SQLite 端到端：时间谓词/分桶依赖读子进程注册的 UDF —— 2026-12-04 评审 F1
//      的回归钉子（原 store 读路径没有这些 UDF，命令在 sqlite 上完全不可用）。
// 全部合成数据；不触网、不调七鱼接口。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncCommand } from '../../src/commands/sync.js'
import { storeCommand } from '../../src/commands/store.js'
import { dayCountBetween, dayIndexToKey, expectedDayKeys, failedWindowsInRange } from '../../src/commands/sync-coverage.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { DAY_MS, shanghaiIso } from '../../src/core/time.js'
import type { Store } from '../../src/store/types.js'
import type { GapRow } from '../../src/sync/state.js'

// DuckDB 冷启动偶发 >5s（与 tests/commands/query.test.ts 同款放宽）。
vi.setConfig({ testTimeout: 30_000 })
const NODE_OK = Number(process.versions.node.split('.')[0]) >= 22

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
const meta = (): Record<string, unknown> => JSON.parse(out).meta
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

describe('dayCountBetween（算术天数，上限预检用；与枚举长度恒等）', () => {
  const cases: Array<[string, number, number]> = [
    ['整月', dayStart('2026-10-01'), dayStart('2026-11-01')],
    ['单日', dayStart('2026-10-01'), dayStart('2026-10-02')],
    ['首末非整日', dayStart('2026-10-01') + 12 * 3_600_000, dayStart('2026-10-03') + 12 * 3_600_000],
    ['跨年', dayStart('2026-12-15'), dayStart('2027-02-01')],
    ['闰年二月', dayStart('2028-02-01'), dayStart('2028-03-01')],
  ]
  it.each(cases)('%s：数量 = expectedDayKeys 的长度', (_name, since, until) => {
    expect(dayCountBetween(since, until)).toBe(expectedDayKeys(since, until).length)
  })
})

describe('dayIndexToKey（方言日索引 → 上海日期键）', () => {
  /** 与方言 SQL 相同的算式：day = FLOOR((epoch_ms + 8h) / 24h)。 */
  const dayIndexOf = (ms: number): number => Math.floor((ms + 28_800_000) / DAY_MS)

  it('上海日内的任一时刻（含首尾毫秒）都落到同一键', () => {
    const d1 = dayStart('2026-10-15')
    expect(dayIndexToKey(dayIndexOf(d1))).toBe('2026-10-15')
    expect(dayIndexToKey(dayIndexOf(d1 + DAY_MS - 1))).toBe('2026-10-15')
    expect(dayIndexToKey(dayIndexOf(d1 + DAY_MS))).toBe('2026-10-16')
  })

  it('iso-day 的库内形态（UTC 前一日 16:00Z）按真实时刻落次日键', () => {
    // 2026-10-14T16:00:00Z = 上海 2026-10-15 00:00 —— 按 UTC 日期切片的错误实现会得 10-14
    expect(dayIndexToKey(dayIndexOf(Date.parse('2026-10-14T16:00:00.000Z')))).toBe('2026-10-15')
  })

  it('不可表示的值 → null（防御，不抛）', () => {
    expect(dayIndexToKey(Number.NaN)).toBeNull()
    expect(dayIndexToKey(Infinity)).toBeNull()
    expect(dayIndexToKey(1e15)).toBeNull()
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

    // knowledge_items 是快照型任务 → 「没有 windowed 同步任务」支
    expect(await c('--table', 'knowledge_items', '--month', '2026-10')).toBe(2)
    expect(out).toContain('没有 windowed 同步任务')

    // tickets 有 windowed 任务（tickets.search）但没有时间列 → 第三支文案（2026-12-04 评审 F12）
    expect(await c('--table', 'tickets', '--month', '2026-10')).toBe(2)
    expect(out).toContain('没有时间列声明')
    expect(out).not.toContain('未知')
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

  it('区间天数超上限 → usage（算术预检，无需枚举；评审 F5）', async () => {
    // 30 年 ≈ 10958 天 > 3660：预检必须在枚举前挡住（枚举 3.6M 键要 6s+/199MB）
    expect(await c('--table', 'sessions', '--since', '2000-01-01', '--until', '2030-01-01')).toBe(2)
    expect(out).toContain('单次统计上限')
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

  it('每天都有数据、但区间内有一条缺口记录 → complete=false（失败窗半边不得失守；评审 F8）', async () => {
    const rows: Array<Record<string, unknown>> = []
    for (let i = 0; i < 31; i++) rows.push(sessionRow(`d${i}`, dayStart('2026-10-01') + i * DAY_MS))
    await seed(rows, [gapRow(dayStart('2026-10-10'), dayStart('2026-10-11'), 'fetch_failed')])
    expect(await c('--table', 'sessions', '--month', '2026-10')).toBe(0)
    const d = data()
    expect(d['missing_dates']).toEqual([])
    expect(d['failed_windows']).toHaveLength(1)
    expect(d['complete']).toBe(false)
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

  it('iso-day 表（daily_overview）：库内 16:00Z 形态按上海日分桶，不按 UTC 日期切', async () => {
    const s: Store = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    try {
      await s.init()
      const dayRow = (utcIso: string, id: string): Record<string, unknown> =>
        ({ stat_date: utcIso, payload: JSON.stringify({ id }), synchronized_at: '2026-12-04T00:00:00.000Z' })
      await s.upsert('daily_overview', [
        dayRow('2026-09-30T16:00:00.000Z', 'a'),  // 上海 10-01
        dayRow('2026-10-01T16:00:00.000Z', 'b'),  // 上海 10-02
        dayRow('2026-10-30T16:00:00.000Z', 'c'),  // 上海 10-31
      ])
    } finally { await s.close() }
    expect(await c('--table', 'daily_overview', '--month', '2026-10')).toBe(0)
    const d = data()
    expect(d['days_covered']).toBe(3)   // 按 UTC 日期切片的错误实现会得 0 或错位日期
    expect(d['days_total']).toBe(31)
    expect(d['missing_dates']).toHaveLength(28)
    expect(d['missing_dates']).not.toContain('2026-10-01')
    expect(d['missing_dates']).not.toContain('2026-10-31')
  })

  it('时间列有脏值时发诊断 warning（脏值被排除，所在日可能被误报缺失；评审 F6）', async () => {
    const bad = { ...sessionRow('bad', 0), startTime: 'not-a-date' }
    await seed([sessionRow('ok', dayStart('2026-10-01')), bad])
    expect(await c('--table', 'sessions', '--month', '2026-10')).toBe(0)
    const d = data()
    expect(d['days_covered']).toBe(1)
    const warnings = (meta()['warnings'] as string[]).join('\n')
    expect(warnings).toContain('不符合约定形态')
    expect(warnings).toContain('误报为缺失')
  })

  it('--table 大小写折叠与 query --table 同规则（SESSIONS 合法）', async () => {
    await seed([sessionRow('s1', dayStart('2026-10-01'))])
    expect(await c('--table', 'SESSIONS', '--month', '2026-10')).toBe(0)
    expect(data()['table']).toBe('sessions')
  })
})

// —— SQLite 端到端（2026-12-04 评审 F1 的回归钉子） ——

describe.skipIf(!NODE_OK)('sync coverage（SQLite 后端）', () => {
  it('时间谓词/日分桶走读子进程 UDF：与 DuckDB 一致的覆盖判定', async () => {
    const sp = join(dir, 'q.sqlite')
    expect(await storeCommand(['init', '--backend', 'sqlite', '--db', sp])).toBe(0)
    const Database = (await import('better-sqlite3')).default
    const db = new Database(sp)
    const ins = db.prepare('INSERT INTO "sessions" ("session_id","payload","startTime","session_type") VALUES (?,?,?,?)')
    ins.run('s1', '{}', String(dayStart('2026-10-01')), 'human')
    ins.run('s2', '{}', String(dayStart('2026-10-03')), 'human')
    db.close()
    out = ''
    expect(await syncCommand(['coverage', '--table', 'sessions', '--month', '2026-10',
      '--backend', 'sqlite', '--db', sp])).toBe(0)
    const d = data()
    expect(d['days_total']).toBe(31)
    expect(d['days_covered']).toBe(2)
    expect(d['missing_dates']).toContain('2026-10-02')
    expect(d['missing_dates']).not.toContain('2026-10-01')
  })
})
