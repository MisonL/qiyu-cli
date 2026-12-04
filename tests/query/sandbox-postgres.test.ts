// tests/query/sandbox-postgres.test.ts —— C2-pg 只读沙箱：语句判据（纯函数）+ 集成。
import { describe, it, expect, afterEach } from 'vitest'
import { analyzeStatement, openPostgresSandbox, MAX_RESULT_BYTES } from '../../src/query/sandbox-postgres.js'
import type { StoreConfig } from '../../src/store/types.js'

const PG_URL = process.env['QIYU_TEST_PG_URL']
const describePg = PG_URL === undefined ? describe.skip : describe

describe('analyzeStatement（纯函数，不依赖 PG）', () => {
  it('放行 SELECT / WITH / VALUES / EXPLAIN', () => {
    expect(analyzeStatement('SELECT 1').keyword).toBe('SELECT')
    expect(analyzeStatement('  with x as (select 1) select * from x').keyword).toBe('WITH')
    expect(analyzeStatement('VALUES (1)').keyword).toBe('VALUES')
    expect(analyzeStatement('EXPLAIN SELECT 1').keyword).toBe('EXPLAIN')
  })

  it('拒绝写语句与事务控制（sandbox_blocked）', () => {
    for (const sql of [
      'INSERT INTO t VALUES (1)', 'UPDATE t SET a = 1', 'DELETE FROM t',
      'CREATE TABLE t (x int)', 'DROP TABLE t', 'ALTER TABLE t ADD COLUMN y int',
      'SET default_transaction_read_only = off', 'BEGIN', 'COMMIT', 'ROLLBACK',
      'COPY (SELECT 1) TO PROGRAM \'id\'', 'VACUUM', 'TRUNCATE t',
    ]) {
      expect(() => analyzeStatement(sql), sql).toThrowError(/只读沙箱只放行/)
    }
  })

  it('拒绝多语句（PG 简单协议会真的执行多条）', () => {
    expect(() => analyzeStatement('SELECT 1; SELECT 2')).toThrowError(/一次只接受一条语句/)
    expect(() => analyzeStatement("SELECT 1; -- 注释\n")).not.toThrow()
    expect(() => analyzeStatement('SELECT 1;')).not.toThrow()
  })

  it('字符串/注释里的分号不算多语句', () => {
    expect(() => analyzeStatement("SELECT 'a;b'")).not.toThrow()
    expect(() => analyzeStatement('SELECT 1 -- ; drop table t')).not.toThrow()
    expect(() => analyzeStatement('SELECT /* ; */ 1')).not.toThrow()
    expect(() => analyzeStatement('SELECT $$a;b$$')).not.toThrow()
  })

  it('拒绝 EXPLAIN ANALYZE（会执行内层）', () => {
    expect(() => analyzeStatement('EXPLAIN ANALYZE SELECT 1')).toThrowError(/EXPLAIN ANALYZE/)
    expect(() => analyzeStatement('EXPLAIN (ANALYZE) SELECT 1')).toThrowError(/EXPLAIN ANALYZE/)
    expect(() => analyzeStatement('EXPLAIN (COSTS OFF) SELECT 1')).not.toThrow()
  })

  it('空串/纯注释 → 查询错误（不是 sandbox_blocked）', () => {
    expect(() => analyzeStatement('')).toThrowError(/SQL 为空或无有效语句/)
    expect(() => analyzeStatement('-- 只有注释')).toThrowError(/SQL 为空或无有效语句/)
  })
})

let n = 0
const sessions: Array<{ close(): Promise<void> }> = []
const schemas: string[] = []

async function setup(): Promise<StoreConfig> {
  const schema = `qiyu_s_${process.pid}_${++n}`
  const PG_PACKAGE = 'pg'
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  const admin = new Client({ connectionString: PG_URL }) as unknown as {
    connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void>
  }
  await admin.connect()
  await (admin.query as (sql: string) => Promise<unknown>)(`CREATE SCHEMA ${schema}`)
  await admin.end()
  schemas.push(schema)
  const u = new URL(PG_URL!)
  u.searchParams.set('options', `-csearch_path=${schema}`)
  return { backend: 'postgres', path: u.toString(), readOnlyRetryMs: 5000, batchSize: 1000 }
}

afterEach(async () => {
  while (sessions.length > 0) { try { await sessions.pop()!.close() } catch { /* 忽略 */ } }
  const PG_PACKAGE = 'pg'
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  while (schemas.length > 0) {
    const schema = schemas.pop()!
    const admin = new Client({ connectionString: PG_URL }) as unknown as {
      connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void>
    }
    await admin.connect()
    await (admin.query as (sql: string) => Promise<unknown>)(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.end()
  }
})

describePg('PostgreSQL 只读沙箱（集成）', () => {
  it('只读事务挡住写入：set_config 翻转会话默认值后仍拒写', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    await expect(s.run('CREATE TEMP TABLE t (x int)')).rejects.toMatchObject({ kind: 'usage' })
    await expect(s.run("SELECT set_config('default_transaction_read_only','off',false)")).resolves.toBeTruthy()
    // 会话默认值已被翻转，但每次 run 都在显式只读事务里 → 仍拒写。
    await expect(s.run('CREATE TEMP TABLE t2 (x int)')).rejects.toMatchObject({ kind: 'usage' })
    await expect(s.run('INSERT INTO pg_catalog.pg_class VALUES (1)')).rejects.toMatchObject({ kind: 'usage' })
  })

  it('超时 → query_timeout，且会话随后仍可用', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    await expect(s.run('SELECT pg_sleep(2)', { timeoutMs: 150 })).rejects.toMatchObject({ kind: 'query_timeout' })
    const r = await s.run('SELECT 1 AS ok')
    expect(r.rows[0]).toEqual({ ok: 1 })
  })

  it('行截断与列名去重', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    const r = await s.run('SELECT 1 AS x, 2 AS x')
    expect(r.columns).toEqual(['x', 'x:1'])
    expect(r.rows[0]).toEqual({ x: 1, 'x:1': 2 })
    const many = await s.run('SELECT generate_series(1, 10) AS n', { limit: 3 })
    expect(many.rows.length).toBe(3)
    expect(many.truncated).toBe(true)
  })

  it('结果字节上限：单行巨值被拒（query_error）', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    await expect(s.run(`SELECT repeat('x', ${MAX_RESULT_BYTES + 1024}) AS big`))
      .rejects.toMatchObject({ kind: 'usage' })
  })

  it('并发 run 不交错：两个查询各自在独立只读事务里', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    const [a, b] = await Promise.all([s.run('SELECT 1 AS a'), s.run('SELECT 2 AS b')])
    expect(a.rows[0]).toEqual({ a: 1 })
    expect(b.rows[0]).toEqual({ b: 2 })
  })

  it('缺表 → usage/query_error（cause 保留原生原文）', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    await expect(s.run('SELECT * FROM sessons')).rejects.toMatchObject({ kind: 'usage', code: 'query_error' })
  })
})