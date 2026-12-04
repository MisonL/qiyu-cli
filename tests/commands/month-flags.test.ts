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
  captureIt('resolved_range 恰为上海自然月两端（左闭右开）', async () => {
    const db = join(dir, 'q.duckdb')
    expect(await storeCommand(['init', '--db', db])).toBe(0)
    out = ''
    const code = await queryCommand(['--table', 'sessions', '--month', '2026-10', '--db', db])
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as { meta: { resolved_range: string[] } }
    expect(parsed.meta.resolved_range).toEqual([
      '2026-10-01T00:00:00+08:00', '2026-11-01T00:00:00+08:00',
    ])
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
