// tests/commands/read-path-gate.test.ts —— 读路径能力闸门（C2-core D8 → C2-read 放行 sqlite）。
//
// C2-read 起 sqlite 有只读沙箱实现：读命令**不再**被闸门拒绝，而是照常做前置检查
// （库不存在 → store_not_initialized，退出码 1，不创建文件）。闸门本身仍须挡住闭集
// 之外的后端（C2-pg/mysql 未交付）—— 那时 `--backend postgres` 不会走到「按 DuckDB
// 打开连接串」的假能力。
// ticket 的纯数字 id 调用不受影响（数字 id 不查本地库，惰性开库契约）。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dbCommand } from '../../src/commands/db.js'
import { queryCommand } from '../../src/commands/query.js'
import { statsCommand } from '../../src/commands/stats.js'
import { resolveCommand } from '../../src/commands/resolve.js'
import { ticketCommand } from '../../src/commands/ticket.js'
import { assertReadPathBackend, READ_SANDBOX_BACKENDS } from '../../src/store/capabilities.js'
import { __resetBuckets } from '../../src/core/http.js'

vi.setConfig({ testTimeout: 30_000 })

let home = ''
let out = ''
let err = ''
beforeEach(() => {
  out = ''; err = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-gate-'))
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test'); vi.stubEnv('QIYU_APP_SECRET', 's-test')
  __resetBuckets()
  captureSinks((s) => { out += s }, (s) => { err += s })
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})
const errorOf = (): Record<string, unknown> => (JSON.parse(out) as { error: Record<string, unknown> }).error

describe('能力闸门：闭集内放行、闭集外拒绝', () => {
  it('duckdb 与 sqlite 都在放行集里', () => {
    expect([...READ_SANDBOX_BACKENDS].sort()).toEqual(['duckdb', 'sqlite'])
    expect(() => assertReadPathBackend(
      { backend: 'duckdb', path: '/tmp/x.duckdb', readOnlyRetryMs: 30000, batchSize: 1000 }, 'query',
    )).not.toThrow()
    expect(() => assertReadPathBackend(
      { backend: 'sqlite', path: '/tmp/x.sqlite', readOnlyRetryMs: 30000, batchSize: 1000 }, 'query',
    )).not.toThrow()
  })

  it('闭集外后端（未来 C2-pg）：usage + 点名后端与两条出路', () => {
    let caught: unknown
    try {
      assertReadPathBackend(
        { backend: 'postgres' as never, path: 'conn', readOnlyRetryMs: 30000, batchSize: 1000 }, 'db',
      )
    } catch (e) { caught = e }
    const e = caught as { kind?: string; message?: string; hint?: string }
    expect(e.kind).toBe('usage')
    expect(String(e.message)).toContain('postgres')
    expect(String(e.message)).toContain('db')
    expect(String(e.hint)).toContain('--backend duckdb')
    expect(String(e.hint)).toContain('--backend sqlite')
  })
})

describe('sqlite 读命令：不再被闸门拒绝，前置检查照常（库不存在 → store_not_initialized）', () => {
  /** 断言：退出码 1、kind store_not_initialized、不创建库文件。 */
  function expectNotInitialized(code: number, dbPath: string): void {
    expect(code).toBe(1)
    expect(existsSync(dbPath), '前置检查先于任何写入（文件不得被创建）').toBe(false)
    expect(errorOf().kind).toBe('store_not_initialized')
  }

  it('db tables', async () => {
    const db = join(home, 'read.sqlite')
    expectNotInitialized(await dbCommand(['tables', '--backend', 'sqlite', '--db', db]), db)
  })

  it('db describe', async () => {
    const db = join(home, 'read.sqlite')
    expectNotInitialized(await dbCommand(['describe', 'tickets', '--backend', 'sqlite', '--db', db]), db)
  })

  it('query --sql', async () => {
    const db = join(home, 'read.sqlite')
    expectNotInitialized(await queryCommand(['--sql', 'SELECT 1', '--backend', 'sqlite', '--db', db]), db)
  })

  it('query --table', async () => {
    const db = join(home, 'read.sqlite')
    expectNotInitialized(await queryCommand(['--table', 'tags', '--backend', 'sqlite', '--db', db]), db)
  })

  it('stats fields', async () => {
    const db = join(home, 'read.sqlite')
    expectNotInitialized(await statsCommand(['fields', 'daily_overview', '--backend', 'sqlite', '--db', db]), db)
  })

  it('resolve', async () => {
    const db = join(home, 'read.sqlite')
    expectNotInitialized(await resolveCommand(['--name', '张三', '--backend', 'sqlite', '--db', db]), db)
  })

  it('ticket 的名字解析（名字参数）', async () => {
    const db = join(home, 'read.sqlite')
    const code = await ticketCommand(['apply', '--ticket-id', '1', '--staff', '张三',
      '--backend', 'sqlite', '--db', db])
    expect(code).toBe(1)
    expect(existsSync(db)).toBe(false)
    expect(errorOf().kind).toBe('store_not_initialized')
  })
})

describe('ticket 纯数字 id 不受影响（数字 id 不查本地库）', () => {
  it('sqlite 后端 + 数字 id：照常构造 preview（fetch 零调用、库文件未创建）', async () => {
    const spy = vi.fn()
    vi.stubGlobal('fetch', spy)
    const db = join(home, 'read.sqlite')
    const code = await ticketCommand(['apply', '--ticket-id', '7', '--staff', '1001',
      '--backend', 'sqlite', '--db', db])
    expect(code).toBe(4) // needs_confirmation：参数校验与 preview 都通过了
    expect(spy).not.toHaveBeenCalled()
    expect(existsSync(db)).toBe(false)
    expect(errorOf().preview).toMatchObject({ ticketId: 7, staffId: 1001 })
  })
})
