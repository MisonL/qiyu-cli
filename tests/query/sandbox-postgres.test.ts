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

  it('拒绝 ANALYSE 拼写与带引号的选项名（2026-12-04 实测：两者都会真的执行内层）', () => {
    expect(() => analyzeStatement('EXPLAIN ANALYSE SELECT 1')).toThrowError(/EXPLAIN ANALYZE/)
    expect(() => analyzeStatement('EXPLAIN (ANALYSE) SELECT 1')).toThrowError(/EXPLAIN ANALYZE/)
    expect(() => analyzeStatement('EXPLAIN ("analyze") SELECT 1')).toThrowError(/EXPLAIN ANALYZE/)
    // 引号名出现在语句体里（不是选项位）不算 —— 不得误伤
    expect(() => analyzeStatement('EXPLAIN SELECT "analyze" FROM t')).not.toThrow()
    expect(() => analyzeStatement('EXPLAIN (COSTS OFF) SELECT "analyze" FROM t')).not.toThrow()
  })

  it('行注释在 \r 也终止（PG 的 non_newline = [^\n\r]；2026-12-04 实测服务端会看到第二条语句）', () => {
    expect(() => analyzeStatement('SELECT 1 --x\r; SELECT 2')).toThrowError(/一次只接受一条语句/)
    expect(() => analyzeStatement('SELECT 1 --x\r')).not.toThrow()
  })

  it('结尾分号后的空白/注释/多余分号在包装前被剥掉（独立复核 P2 的回归）', () => {
    for (const sql of ['SELECT 1;', 'SELECT 1; -- note', 'SELECT 1; /* c */', 'SELECT 1;;']) {
      expect(() => analyzeStatement(sql), sql).not.toThrow()
    }
  })

  it('空串/纯注释 → 查询错误（不是 sandbox_blocked）', () => {
    expect(() => analyzeStatement('')).toThrowError(/SQL 为空或无有效语句/)
    expect(() => analyzeStatement('-- 只有注释')).toThrowError(/SQL 为空或无有效语句/)
  })
})

// —— 连接管理（fake 客户端，不依赖真 PG）——
// 这些用例钉的是「连接失效后的行为」：BEGIN 失败必须丢弃缓存连接、空闲 'error' 后必须重连、
// 默认超时必须与另两后端同为 30s（2026-12-04 CodeRabbit major 的回归）。
describe('连接管理（fake 客户端）', () => {
  const fakeState = { instances: [] as FakeClient[], failBeginOn: new Set<number>() }

  class FakeClient {
    texts: string[] = []
    errorHandlers: Array<(e: unknown) => void> = []
    ended = false
    constructor() { fakeState.instances.push(this) }
    on(ev: string, fn: (e: unknown) => void): void { if (ev === 'error') this.errorHandlers.push(fn) }
    async connect(): Promise<void> {}
    async end(): Promise<void> { this.ended = true }
    async query(cfg: { text: string }): Promise<{ rows: unknown[][]; fields: unknown[]; rowCount: number | null; command?: string }> {
      this.texts.push(cfg.text)
      if (cfg.text === 'BEGIN READ ONLY' && fakeState.failBeginOn.has(fakeState.instances.indexOf(this))) {
        const e = new Error('Connection terminated unexpectedly') as Error & { code?: string }
        e.code = '08006'
        throw e
      }
      return { rows: [], fields: [], rowCount: null, command: cfg.text.split(' ')[0]?.toUpperCase() }
    }
  }

  const fakeDeps = () => ({
    importer: async () => ({ default: { Client: FakeClient, types: { setTypeParser() { /* 忽略 */ } } } }),
  })

  const fresh = (): void => { fakeState.instances = []; fakeState.failBeginOn = new Set() }

  it('未传 timeoutMs 时默认 30000（与 duckdb / sqlite 同口径，不是 0 = 无超时）', async () => {
    fresh()
    const s = await openPostgresSandbox({ backend: 'postgres', path: 'postgres://u:p@h/d', readOnlyRetryMs: 1000, batchSize: 100 }, fakeDeps() as never)
    await s.run('SELECT 1')
    const texts = fakeState.instances[0]!.texts
    expect(texts).toContain('SET LOCAL statement_timeout = 30000')
    await s.close()
  })

  it('BEGIN 失败 → 丢弃该连接，下一次 run 自动重连', async () => {
    fresh()
    fakeState.failBeginOn.add(0)
    const s = await openPostgresSandbox({ backend: 'postgres', path: 'postgres://u:p@h/d', readOnlyRetryMs: 1000, batchSize: 100 }, fakeDeps() as never)
    await expect(s.run('SELECT 1')).rejects.toBeTruthy()
    expect(fakeState.instances[0]!.ended).toBe(true)
    await s.run('SELECT 1')
    expect(fakeState.instances.length).toBe(2)
    await s.close()
  })

  it("空闲连接的 'error' 事件 → 标记失效，下一次 run 重连", async () => {
    fresh()
    const s = await openPostgresSandbox({ backend: 'postgres', path: 'postgres://u:p@h/d', readOnlyRetryMs: 1000, batchSize: 100 }, fakeDeps() as never)
    await s.run('SELECT 1')
    fakeState.instances[0]!.errorHandlers.forEach((fn) => fn(new Error('boom')))
    await s.run('SELECT 1')
    expect(fakeState.instances.length).toBe(2)
    await s.close()
  })
})

let n = 0
const sessions: Array<{ close(): Promise<void> }> = []
const databases: string[] = []
const PG_PACKAGE = 'pg'

async function adminClient(): Promise<{ connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void> }> {
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  return new Client({ connectionString: PG_URL }) as unknown as {
    connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void>
  }
}

// 每用例独立数据库（写者咨询锁按数据库名加锁，schema 级隔离仍会互相 store_locked）。
async function setup(): Promise<StoreConfig> {
  const db = `qiyu_s_${process.pid}_${++n}`.toLowerCase()
  const admin = await adminClient()
  await admin.connect()
  await (admin.query as (sql: string) => Promise<unknown>)(`CREATE DATABASE ${db}`)
  await admin.end()
  databases.push(db)
  const u = new URL(PG_URL!)
  u.pathname = '/' + db
  return { backend: 'postgres', path: u.toString(), readOnlyRetryMs: 5000, batchSize: 1000 }
}

afterEach(async () => {
  while (sessions.length > 0) { try { await sessions.pop()!.close() } catch { /* 忽略 */ } }
  while (databases.length > 0) {
    const db = databases.pop()!
    const admin = await adminClient()
    await admin.connect()
    await (admin.query as (sql: string) => Promise<unknown>)(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)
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

  it('合法单语句的结尾分号 + 注释能正常执行（不被包装成非法子查询）', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    for (const sql of ['SELECT 1 AS x;', 'SELECT 2 AS x; -- note', 'SELECT 3 AS x; /* c */', 'SELECT 4 AS x;;']) {
      const r = await s.run(sql)
      expect(r.rows[0]?.[sql.includes('2') ? 'x' : 'x'], sql).toBeDefined()
    }
  })

  it('缺表 → usage/query_error（cause 保留原生原文）', async () => {
    const cfg = await setup()
    const s = await openPostgresSandbox(cfg)
    sessions.push(s)
    await expect(s.run('SELECT * FROM sessons')).rejects.toMatchObject({ kind: 'usage', code: 'query_error' })
  })
})