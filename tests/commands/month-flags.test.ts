// tests/commands/month-flags.test.ts —— `--month` 在命令面的接线（零外呼）。
//
// sync run 的三条参数错误必须在**任何 store/凭证工作之前**返回（参数错误先于环境
// 错误，仓内既有裁决）；query --table 的月份换算用本地 DuckDB 空库端到端钉住。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSyncRun } from '../../src/commands/sync-run.js'
import { storeCommand } from '../../src/commands/store.js'
import { queryCommand } from '../../src/commands/query.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'

// 真 DuckDB 端到端（init/写/查询）：2026-12-14 本机 loadavg 170–258 时两条 e2e 用例
// 在默认 5s 预算下超时（该文件 setup 的 DuckDB 预热实测 97.9s）；与 session/ticket-read
// 的真库用例同一处置，文件级 60s。纯参数用例仍会很快返回，不受影响。
vi.setConfig({ testTimeout: 60_000 })

let dir = ''
let home = ''
let out = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-month-'))
  home = mkdtempSync(join(tmpdir(), 'qiyu-month-home-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_DB_PATH', ''); vi.stubEnv('QIYU_STORE_BACKEND', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
})

describe('sync run --month（参数错误先于任何 I/O）', () => {
  captureIt('非法月份 → 退出 2 且点名 01–12', async () => {
    const code = await runSyncRun(['sessions.export', '--month', '2026-13'])
    expect(code).toBe(2)
    expect(out).toContain('01–12')
  })

  captureIt('--month 与 --since 互斥 → 退出 2', async () => {
    const code = await runSyncRun(['sessions.export', '--month', '2026-10', '--since', '2026-10-01'])
    expect(code).toBe(2)
    expect(out).toContain('互斥')
  })

  captureIt('--full 与 --month 互斥 → 退出 2', async () => {
    const code = await runSyncRun(['sessions.export', '--full', '--month', '2026-10'])
    expect(code).toBe(2)
    expect(out).toContain('--full 与 --month 互斥')
  })
})

describe('query --table --month（本地 DuckDB 端到端）', () => {
  captureIt('resolved_range 为上海自然月的闭区间右端（本月最后一刻）', async () => {
    const db = join(dir, 'q.duckdb')
    expect(await storeCommand(['init', '--db', db])).toBe(0)
    out = ''
    const code = await queryCommand(['--table', 'sessions', '--month', '2026-10', '--db', db])
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as { meta: { resolved_range: string[] } }
    // query 族的谓词是闭区间 `<=`：右端回退 1ms 到本月最后一刻。直接给次月 1 日 0 点
    // 会把它那一瞬的行算进本月（2026-12-04 实测缺陷）。
    expect(parsed.meta.resolved_range).toEqual([
      '2026-10-01T00:00:00+08:00', '2026-10-31T23:59:59.999+08:00',
    ])
  })

  captureIt('次月 1 日 0 点的行不计入本月（iso-day 与 epoch-ms 两种时间列）', async () => {
    const db = join(dir, 'q.duckdb')
    expect(await storeCommand(['init', '--db', db])).toBe(0)
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: db, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    try {
      // epoch-ms：恰在 11-01T00:00:00.000+08:00 的会话属于 11 月
      await s.upsert('sessions', [
        { session_id: 'oct', payload: '{}', staffId: null, startTime: String(Date.parse('2026-10-31T23:59:59.999+08:00')),
          endTime: null, session_type: null, categoryDetail: null, userPhone: null, userName: null,
          userEmail: null, userAddress: null, fromIp: null, userIpCity: null, userCrmInfo: null, synchronized_at: null },
        { session_id: 'nov', payload: '{}', staffId: null, startTime: String(Date.parse('2026-11-01T00:00:00+08:00')),
          endTime: null, session_type: null, categoryDetail: null, userPhone: null, userName: null,
          userEmail: null, userAddress: null, fromIp: null, userIpCity: null, userCrmInfo: null, synchronized_at: null },
      ])
      // iso-day：stat_date=11-01 的行属于 11 月
      await s.upsert('daily_overview', [
        { stat_date: '2026-10-31T16:00:00.000Z', payload: '{}', synchronized_at: null },  // 上海 11-01 00:00
      ])
    } finally { await s.close() }
    out = ''
    expect(await queryCommand(['--table', 'sessions', '--month', '2026-10', '--db', db])).toBe(0)
    const sess = JSON.parse(out) as { data: { rows: Array<{ session_id: string }> } }
    expect(sess.data.rows.map((r) => r.session_id)).toEqual(['oct'])
    out = ''
    expect(await queryCommand(['--table', 'daily_overview', '--month', '2026-10', '--db', db])).toBe(0)
    const daily = JSON.parse(out) as { data: { rows: unknown[] } }
    expect(daily.data.rows).toEqual([])
  })

  captureIt('--sql 与 --month 同用 → usage；--month 与 --since 同用 → usage', async () => {
    const db = join(dir, 'q.duckdb')
    expect(await storeCommand(['init', '--db', db])).toBe(0)
    out = ''
    expect(await queryCommand(['--sql', 'SELECT 1', '--month', '2026-10', '--db', db])).toBe(2)
    expect(out).toContain('--month 只适用于 --table')
    out = ''
    expect(await queryCommand(['--table', 'sessions', '--month', '2026-10', '--since', '2026-10-01', '--db', db])).toBe(2)
    expect(out).toContain('互斥')
  })
})
