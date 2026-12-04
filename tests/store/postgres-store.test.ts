// tests/store/postgres-store.test.ts —— C2-pg 写路径集成测试。
//
// 需要真实 PostgreSQL ≥16：设置 QIYU_TEST_PG_URL（例如
// `postgres://postgres:***@127.0.0.1:15432/postgres`）后运行；未设置时整组 skip。
// 每个用例在独立 schema 中跑（连接串 `options=-csearch_path=<schema>`），互不污染；
// 结束后 DROP SCHEMA CASCADE。写者咨询锁按**数据库**加锁，因此每个用例在 afterEach
// 必须 close（同一数据库同时只能有一个 rw Store —— 这正是被验证的契约）。
import { describe, it, expect, afterEach } from 'vitest'
import { createPostgresStore } from '../../src/store/postgres.js'
import type { Store, StoreConfig } from '../../src/store/types.js'

const PG_URL = process.env['QIYU_TEST_PG_URL']
const describePg = PG_URL === undefined ? describe.skip : describe

const PG_PACKAGE = 'pg'
async function pgClient(cs: string): Promise<{
  query(sql: string): Promise<{ rows: unknown[][] }>
  end(): Promise<void>
}> {
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  const c = new Client({ connectionString: cs }) as unknown as {
    connect(): Promise<void>
    query(sql: string): Promise<{ rows: unknown[][] }>
    end(): Promise<void>
  }
  await c.connect()
  return c
}

let n = 0
const stores: Store[] = []
const schemas: string[] = []

async function setup(): Promise<{ cfg: StoreConfig; schema: string }> {
  const schema = `qiyu_t_${process.pid}_${++n}`
  const admin = await pgClient(PG_URL!)
  await admin.query(`CREATE SCHEMA ${schema}`)
  await admin.end()
  schemas.push(schema)
  const u = new URL(PG_URL!)
  u.searchParams.set('options', `-csearch_path=${schema}`)
  const cfg: StoreConfig = {
    backend: 'postgres', path: u.toString(), readOnlyRetryMs: 5000, batchSize: 1000,
  }
  return { cfg, schema }
}

async function open(cfg: StoreConfig, mode: 'ro' | 'rw' = 'rw'): Promise<Store> {
  const s = await createPostgresStore(cfg, mode)
  stores.push(s)
  return s
}

afterEach(async () => {
  while (stores.length > 0) { try { await stores.pop()!.close() } catch { /* 忽略清理错误 */ } }
  while (schemas.length > 0) {
    const schema = schemas.pop()!
    const admin = await pgClient(PG_URL!)
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) } finally { await admin.end() }
  }
})

describePg('PostgreSQL Store 写路径', () => {
  it('init 幂等：建 25 张表、schema_version=10，再 init 不报错', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    const tables = await s.tables()
    expect(tables.length).toBe(25)
    expect(tables).toContain('schema_version')
    expect(tables).toContain('sessions')
    expect(await s.count('schema_version')).toBe(10)
    await s.init()
    expect(await s.count('schema_version')).toBe(10)
  })

  it('upsert / count / query 往返；同批重复主键后者胜', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    const n1 = await s.upsert('tags', [
      { id: 't1', name: '旧', color: '#000' },
      { id: 't1', name: '新', color: '#fff' },
      { id: 't2', name: '另一个', color: '#111' },
    ])
    expect(n1).toBe(2)
    expect(await s.count('tags')).toBe(2)
    const r = await s.query('SELECT "id","name" FROM "tags" ORDER BY "id"')
    expect(r.rows).toEqual([{ id: 't1', name: '新' }, { id: 't2', name: '另一个' }])
  })

  it('事务失败整体回滚', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    await expect(s.transaction(async (tx) => {
      await tx.upsert('tags', [{ id: 'x1', name: '写入', color: '#fff' }])
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await s.count('tags')).toBe(0)
  })

  it('第二个 rw Store 立即 store_locked；ro Store 可打开', async () => {
    const { cfg } = await setup()
    const first = await open(cfg)
    await first.init()
    await expect(open(cfg)).rejects.toMatchObject({ kind: 'store_locked' })
    const ro = await open(cfg, 'ro')
    expect(await ro.tables()).toContain('tags')
  })

  it('非空他人 schema（有表无 schema_version）→ store_not_initialized，且不建任何 qiyu 表', async () => {
    const { cfg, schema } = await setup()
    const admin = await pgClient(cfg.path)
    await admin.query('CREATE TABLE foreign_tbl (x int)')
    await admin.end()
    const s = await open(cfg)
    await expect(s.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    const check = await pgClient(cfg.path)
    const rows = (await check.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()")).rows
    expect(rows.map((r) => String((r as unknown as Record<string, unknown>)['table_name']))).toEqual(['foreign_tbl'])
    await check.end()
    expect(schema).toContain('qiyu_t_')
  })

  it('值归一：BIGINT/NUMERIC 字符串、BYTEA 0x、时间原始文本、NaN/Infinity 字符串', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    const r = await s.query(`SELECT 9223372036854775807::bigint AS b,
      1.5::numeric AS n, 'hi'::bytea AS byt, TIMESTAMPTZ '2026-10-13T10:00:00.123456+08:00' AS ts,
      'NaN'::float8 AS nan, 'Infinity'::float8 AS inf, 42::int4 AS i`)
    expect(r.rows[0]).toEqual({
      b: '9223372036854775807', n: '1.5', byt: '0x6869',
      ts: '2026-10-13 02:00:00.123456+00', nan: 'NaN', inf: 'Infinity', i: 42,
    })
  })

  it('连接失败的错误不包含密码', async () => {
    const { cfg } = await setup()
    const u = new URL(cfg.path)
    u.password = 'sentinel_pw_9f3a'
    u.port = '1' // 立即连接失败
    await expect(createPostgresStore({ ...cfg, path: u.toString() }, 'rw'))
      .rejects.toSatisfy((e: unknown) => {
        const err = e as Error & { hint?: string }
        return !err.message.includes('sentinel_pw_9f3a') && !err.hint?.includes('sentinel_pw_9f3a')
      })
  })
})