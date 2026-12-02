// tests/commands/read-path-gate.test.ts —— C2-core D8：读路径在 SQLite 后端上**触库前**拒绝。
//
// 判据（spec §五.3）：每个入口都必须是退出码 2 + kind usage + 文案点名命令族与两条出路；
// `--db` 指向不存在的路径时得到**同一条**拒绝（证明闸门先于 statGuard/打开，零副作用）。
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

/** 断言一次「闸门拒绝」：退出码 2、kind usage、点名后端与出路、未创建库文件。 */
function expectGateRejected(code: number, dbPath: string, purposeWord: string): void {
  expect(code).toBe(2)
  expect(existsSync(dbPath), '闸门必须先于任何库操作（文件不得被创建）').toBe(false)
  const e = errorOf()
  expect(e.kind).toBe('usage')
  expect(String(e.message)).toContain('duckdb')
  expect(String(e.message)).toContain('sqlite')
  expect(String(e.message)).toContain(purposeWord)
  expect(String(e.hint)).toContain('--backend duckdb')
}

describe('读路径闸门：backend=sqlite 一律触库前拒绝', () => {
  it('db tables', async () => {
    const db = join(home, 'gate.db')
    expectGateRejected(await dbCommand(['tables', '--backend', 'sqlite', '--db', db]), db, 'db')
  })

  it('db describe', async () => {
    const db = join(home, 'gate.db')
    expectGateRejected(await dbCommand(['describe', 'tickets', '--backend', 'sqlite', '--db', db]), db, 'db')
  })

  it('query --sql', async () => {
    const db = join(home, 'gate.db')
    expectGateRejected(await queryCommand(['--sql', 'SELECT 1', '--backend', 'sqlite', '--db', db]), db, 'query')
  })

  it('query --table', async () => {
    const db = join(home, 'gate.db')
    expectGateRejected(await queryCommand(['--table', 'tags', '--backend', 'sqlite', '--db', db]), db, 'query')
  })

  it('stats fields', async () => {
    const db = join(home, 'gate.db')
    expectGateRejected(await statsCommand(['fields', 'daily_overview', '--backend', 'sqlite', '--db', db]), db, 'stats')
  })

  it('resolve', async () => {
    const db = join(home, 'gate.db')
    expectGateRejected(await resolveCommand(['--name', '张三', '--backend', 'sqlite', '--db', db]), db, 'resolve')
  })

  it('ticket 的名字解析（名字参数）', async () => {
    const db = join(home, 'gate.db')
    const code = await ticketCommand(['apply', '--ticket-id', '1', '--staff', '张三',
      '--backend', 'sqlite', '--db', db])
    expect(code).toBe(2)
    expect(existsSync(db)).toBe(false)
    const e = errorOf()
    expect(e.kind).toBe('usage')
    expect(String(e.message)).toContain('ticket')
    expect(String(e.hint)).toContain('数字 id')
    expect(String(e.hint)).toContain('--backend duckdb')
  })
})

describe('ticket 纯数字 id 不受闸门影响（数字 id 不查本地库）', () => {
  it('sqlite 后端 + 数字 id：照常构造 preview（fetch 零调用、库文件未创建）', async () => {
    const spy = vi.fn()
    vi.stubGlobal('fetch', spy)
    const db = join(home, 'gate.db')
    const code = await ticketCommand(['apply', '--ticket-id', '7', '--staff', '1001',
      '--backend', 'sqlite', '--db', db])
    expect(code).toBe(4) // needs_confirmation：参数校验与 preview 都通过了
    expect(spy).not.toHaveBeenCalled()
    expect(existsSync(db)).toBe(false)
    expect(errorOf().preview).toMatchObject({ ticketId: 7, staffId: 1001 })
  })
})
