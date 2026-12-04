// tests/commands/query-postgres.test.ts —— PostgreSQL 下 query --table 的凭据卫生回归。
//
// 2026-12-04 自查发现：runTableQuery 手写 `{ db: input.dbPath }` 构造 StoreLocation，
// 脏值 warning 的 `query --sql … --db <连接串>` hint 会把真实密码回显进 stdout。
// 本用例在真 PG 上造一条脏时间值、跑 query --table，断言输出不含密码且 hint 用占位符。
// 未设置 QIYU_TEST_PG_URL 时整组 skip（与其他 PG 集成批同口径）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { queryCommand } from '../../src/commands/query.js'

// PG 集成（init + 查询 + 诊断计数）在负载下会超过默认 5s。
vi.setConfig({ testTimeout: 60_000 })

const PG_URL = process.env['QIYU_TEST_PG_URL']
const describePg = PG_URL === undefined ? describe.skip : describe
const PG_PACKAGE = 'pg'

let n = 0
const dbs: string[] = []
let home = ''
let out = ''

async function adminQuery(url: string, sql: string): Promise<void> {
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  const c = new Client({ connectionString: url }) as unknown as {
    connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void>
  }
  await c.connect()
  try { await (c.query as (s: string) => Promise<unknown>)(sql) } finally { await c.end() }
}

async function newDb(): Promise<string> {
  const db = `qiyu_qpg_${process.pid}_${++n}`.toLowerCase()
  await adminQuery(PG_URL!, `CREATE DATABASE ${db}`)
  dbs.push(db)
  const u = new URL(PG_URL!)
  u.pathname = '/' + db
  return u.toString()
}

beforeEach(() => {
  out = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-qpg-'))
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
  captureSinks((s) => { out += s }, () => {})
})
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
  while (dbs.length > 0) {
    const db = dbs.pop()!
    try { await adminQuery(PG_URL!, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`) } catch { /* 清理不掩盖断言 */ }
  }
})

describePg('query --table（postgres）：脏值 warning 的凭据卫生', () => {
  captureIt('hint 用 <连接串> 占位符，且输出不含密码', async () => {
    const url = await newDb()
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    // 造一条脏时间值：--since 过滤时脏值被排除，会触发 warning 的恢复 hint。
    await adminQuery(url, 'INSERT INTO "daily_overview" ("stat_date","payload") VALUES (\'not-a-date\', \'{"msgCount":1}\')')
    out = ''
    const code = await queryCommand([
      '--table', 'daily_overview', '--since', '2026-10-01T00:00:00+08:00',
      '--backend', 'postgres', '--db', url,
    ])
    expect(code).toBe(0)
    // 夹具契约：口令必须足够独特，否则「不含口令」断言没有判别力（空串恒真、短串假红）。
    const pw = decodeURIComponent(new URL(url).password)
    expect(pw.length).toBeGreaterThanOrEqual(8)
    expect(out).toContain('不符合约定形态')
    expect(out).toContain('<连接串>')
    // 成功路径的 warning 也必须带 DB 占位符契约（输出出口统一追加）。断言用只属于
    // DB_ARG_REPLACE_NOTE 的串 —— warning 里同时有 SQL_ARG_REPLACE_NOTE（同样含
    // 「整段替换」），拿那四字断言会让本修复被删掉也照样绿（复审 P2 实测）。
    expect(out).toContain('真实的 PostgreSQL 连接串')
    expect(out).not.toContain(pw)
    expect(out).not.toContain(encodeURIComponent(pw))
  })
})
