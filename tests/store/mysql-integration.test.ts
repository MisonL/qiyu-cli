// tests/store/mysql-integration.test.ts —— C2-mysql 真容器集成（零七鱼请求）。
// 开关：QIYU_TEST_MYSQL_URL=mysql://user:pass@host:3306/db；未设置时整批 skip 并注明。
// 每个用例自建独立 database（随机后缀），跑完 DROP；口令/连接串不进 stdout。
import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { storeCommand } from '../../src/commands/store.js'
import { syncCommand } from '../../src/commands/sync.js'
import { queryCommand } from '../../src/commands/query.js'
import { createMysqlStore } from '../../src/store/mysql.js'
import { openMysqlSandbox } from '../../src/query/sandbox-mysql.js'
import { analyzeStatement } from '../../src/query/sandbox-mysql.js'
import type { Store } from '../../src/store/types.js'

const BASE_URL = process.env.QIYU_TEST_MYSQL_URL ?? ''
const HAS_MYSQL = BASE_URL.startsWith('mysql://')
let out = ''
let err = ''

/** 从 URL 构造一个独立 database（保留 userinfo/host/port）。 */
function dbUrl(suffix: string): string {
  const u = new URL(BASE_URL)
  u.pathname = '/' + suffix
  return u.toString()
}

function parse(url: string): Record<string, unknown> {
  try { return JSON.parse(out) as Record<string, unknown> } catch { throw new Error(`非 JSON 输出：${out.slice(0, 300)} (${err.slice(0, 100)})`) }
}

/** 用 mysql2 管理测试库（独立 admin 连接，不经 CLI）。 */
async function admin(databaseUrl = BASE_URL): Promise<{
  query(sql: string): Promise<unknown>
  end(): Promise<void>
}> {
  const mod = (await import('mysql2/promise')).default as {
    createConnection(opts: { uri: string; allowPublicKeyRetrieval?: boolean }): Promise<{
      query(sql: string): Promise<unknown>
      end(): Promise<void>
    }>
  }
  return mod.createConnection({ uri: databaseUrl, allowPublicKeyRetrieval: true })
}

describe.skipIf(!HAS_MYSQL)('MySQL 8.4 集成（QIYU_TEST_MYSQL_URL）', () => {
  let dbs: string[] = []
  const origWrite = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)

  beforeAll(async () => {
    process.stdout.write = ((s: string | Uint8Array): boolean => { out += String(s); return true }) as typeof process.stdout.write
    process.stderr.write = ((s: string | Uint8Array): boolean => { err += String(s); return true }) as typeof process.stderr.write
  })
  afterAll(async () => {
    process.stdout.write = origWrite
    process.stderr.write = origErr
    const c = await admin()
    for (const db of dbs) {
      try { await c.query(`DROP DATABASE IF EXISTS \`${db}\``) } catch { /* 清理不掩盖 */ }
    }
    await c.end()
  })

  /** 新建独立库；返回连接串。 */
  async function fresh(): Promise<string> {
    const suffix = 'qiyu_t_' + randomBytes(6).toString('hex')
    dbs.push(suffix)
    const c = await admin()
    await c.query(`CREATE DATABASE \`${suffix}\``)
    await c.end()
    return dbUrl(suffix)
  }

  async function cmd(fn: () => Promise<number>): Promise<Record<string, unknown>> {
    out = ''; err = ''
    await fn()
    return parse(out)
  }

  it('store init / status / db tables：25 表、schema_version=10、password 不回显', async () => {
    const url = await fresh()
    const pwd = new URL(url).password
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    expect(out).not.toContain(pwd)
    const st = await cmd(() => storeCommand(['status', '--backend', 'mysql', '--db', url]))
    expect(st.ok).toBe(true)
    expect((st.data as Record<string, unknown>)['schema_version']).toBe(10)
    expect(((st.data as Record<string, unknown>)['tables'] as unknown[]).length).toBe(25)
    const tb = await cmd(() => import('../../src/commands/db.js').then((m) => m.dbCommand(['tables', '--backend', 'mysql', '--db', url])))
    expect(tb.ok).toBe(true)
    expect(((tb.data as Record<string, unknown>)['tables'] as unknown[]).length).toBeGreaterThan(0)
    expect(out).not.toContain(pwd)
  })

  it('upsert 收敛 / 事务原子（Store 契约）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const s: Store = await createMysqlStore({
      backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000,
    }, 'rw')
    try {
      const row = (version: number): Record<string, unknown> => ({ version })
      // init 已写入 v1..v10：9001/9002 是未使用的新键；同批重复键收敛后再与存量比较。
      const before = await s.count('schema_version')
      expect(await s.upsert('schema_version', [row(9001), row(9001), row(9002)])).toBe(2)
      expect(await s.count('schema_version')).toBe(before + 2)
      // 已存在的键不重复计（与 duckdb.test.ts 的同款语义）
      expect(await s.upsert('schema_version', [row(9001)])).toBe(0)
      await expect(s.transaction(async (tx) => {
        await tx.upsert('schema_version', [row(9003)])
        throw new Error('rollback probe')
      })).rejects.toThrow('rollback probe')
      expect(await s.count('schema_version')).toBe(before + 2)
    } finally { await s.close() }
  })

  it('他人库指纹：非空他库拒绝且不写', async () => {
    const url = await fresh()
    const c = await admin(url)
    await c.query('CREATE TABLE foreign_table (id INT)')
    await c.end()
    out = ''; err = ''
    const code = await storeCommand(['init', '--backend', 'mysql', '--db', url])
    expect(code).toBe(1)
    const o = parse(out)
    expect((o.error as Record<string, unknown>)['code']).toBe('store_not_initialized')
  })

  it('读沙箱：真查询 + 拒绝集（多语句/DDL/EXPLAIN ANALYZE/OUTFILE）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const s = await openMysqlSandbox({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000 })
    try {
      const r = await s.run('SELECT 1 AS n')
      expect(r.rows).toEqual([{ n: 1 }])
      for (const sql of ['SELECT 1; SELECT 2', 'EXPLAIN ANALYZE SELECT 1',
        "SELECT 1 INTO OUTFILE '/tmp/x'", 'DELETE FROM sessions']) {
        await expect(s.run(sql), sql).rejects.toMatchObject({ kind: 'usage' })
      }
      // 超时后连接仍可用（327=MAX_EXECUTION_TIME 由沙箱自动设置；这里用服务端 SLEEP）
      await expect(s.run('SELECT SLEEP(2)', { timeoutMs: 100 })).rejects.toMatchObject({ kind: 'query_timeout' })
      expect((await s.run('SELECT 1 AS n')).rows).toEqual([{ n: 1 }])
    } finally { await s.close() }
  })

  it('sync coverage / query --table / --custom-field（空库 10 月）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const cov = await cmd(() => syncCommand(['coverage', '--table', 'sessions', '--month', '2026-10',
      '--backend', 'mysql', '--db', url]))
    expect(cov.ok).toBe(true)
    expect((cov.data as Record<string, unknown>)['days_total']).toBe(31)
    expect((cov.data as Record<string, unknown>)['days_covered']).toBe(0)
    const q = await cmd(() => queryCommand(['--table', 'sessions', '--month', '2026-10',
      '--backend', 'mysql', '--db', url]))
    expect(q.ok).toBe(true)
    const cf = await cmd(() => queryCommand(['--custom-field', 'category', '--month', '2026-10',
      '--backend', 'mysql', '--db', url]))
    expect(cf.ok).toBe(true)
    expect((cf.data as Record<string, unknown>)['rows']).toEqual([])
  })

  it('读沙箱词法纯函数（本文件也跑一遍，不依赖容器）', () => {
    expect(() => analyzeStatement('SELECT 1')).not.toThrow()
    expect(() => analyzeStatement('SELECT 1; SELECT 2')).toThrow()
  })
})
