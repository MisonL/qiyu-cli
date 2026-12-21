// tests/store/backend-parity.test.ts —— C1 验收第 4 条（跨引擎一致性）的 C2-core 落地。
//
// 同一组操作在 DuckDB 与 SQLite 上各跑一遍，结果必须一致；**记录在案的差异**单独断言
// （不许静默跳过）：readOnlyRetryMs 在 SQLite 的读者侧没有对应重试面（阻塞方向相反 ——
// 读者会挡住写者的提交，由 busy_timeout 约束）、busy_timeout 仅 SQLite。
import { describe, expect, it, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { createSqliteStore } from '../../src/store/sqlite.js'
import { createPostgresStore } from '../../src/store/postgres.js'
import { thrownToExit } from '../../src/commands/store.js'
import { LATEST_VERSION, TABLES } from '../../src/store/schema.js'
import type { BackendName, Store } from '../../src/store/types.js'

// DuckDB 冷启动偶发 >5s（与 tests/commands/db.test.ts 同款放宽）。
vi.setConfig({ testTimeout: 60_000 })
// better-sqlite3 13 要求 Node >=22：CI 的 20.12 job 上整个 parity 跳过（后端在 Node 20
// 上以依赖错误拒绝，不是假能力；DuckDB 单独的一致性由 duckdb.test.ts 全覆盖）。
const SQLITE_OK = Number(process.versions.node.split('.')[0]) >= 22
// PG 臂需要真库：设置 QIYU_TEST_PG_URL（PostgreSQL ≥16，用户需 CREATEDB）后运行；缺失时整臂 skip。
const PG_URL = process.env['QIYU_TEST_PG_URL']
const describePg = PG_URL === undefined ? describe.skip : describe

let dirs: string[] = []
let pgDbs: string[] = []
let pgN = 0
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'qiyu-parity-'))
  dirs.push(d)
  return d
}

const PG_PACKAGE = 'pg'
async function pgAdmin(sql: string): Promise<void> {
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  const c = new Client({ connectionString: PG_URL }) as unknown as {
    connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void>
  }
  await c.connect()
  try { await (c.query as (s: string) => Promise<unknown>)(sql) } finally { await c.end() }
}

/** 每个用例一个独立数据库：写者咨询锁按数据库名加锁，schema 级隔离在分片并行时会互相 store_locked。 */
async function newPgDatabase(): Promise<string> {
  const db = `qiyu_bp_${process.pid}_${++pgN}`.toLowerCase()
  await pgAdmin(`CREATE DATABASE ${db}`)
  pgDbs.push(db)
  const u = new URL(PG_URL!)
  u.pathname = '/' + db
  return u.toString()
}

afterEach(async () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
  while (pgDbs.length > 0) {
    const db = pgDbs.pop()!
    try { await pgAdmin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`) } catch { /* 清理不掩盖断言 */ }
  }
})

const open = async (backend: BackendName, path: string): Promise<Store> => {
  const cfg = { backend, path, readOnlyRetryMs: 30000, batchSize: 1000 }
  if (backend === 'postgres') return createPostgresStore(cfg, 'rw')
  return backend === 'sqlite' ? createSqliteStore(cfg, 'rw') : createDuckDbStore(cfg, 'rw')
}

const staffRow = (id: string, username: string, realname: string | null = null) => ({
  id, username, realname, nickname: null, role: '0', roleId: null, status: '1',
  createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
  maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
  synchronized_at: '2026-12-01T00:00:00.000Z',
})

/** 各引擎同一剧本：返回可比较的快照。 */
async function scenario(backend: BackendName, path: string): Promise<Record<string, unknown>> {
  const s = await open(backend, path)
  await s.init()
  const tables = await s.tables()
  const svCount = await s.count('schema_version')
  // 同批重复主键：后出现获胜
  const written = await s.upsert('staff', [
    staffRow('1', 'a'), staffRow('2', 'b'), staffRow('1', 'a2'),
  ])
  const rows = (await s.query('SELECT id, username FROM staff ORDER BY id')).rows
  // 事务回滚
  await s.transaction(async (tx) => {
    await tx.upsert('staff', [staffRow('9', 'z')])
    throw new Error('rollback')
  }).catch(() => undefined)
  const afterRollback = await s.count('staff')
  const deleted = await s.delete('staff', 'id = ?', ['2'])
  const finalCount = await s.count('staff')
  await s.close()
  return { tables, svCount, written, rows, afterRollback, deleted, finalCount }
}

describe.skipIf(!SQLITE_OK)('跨引擎一致性（DuckDB vs SQLite）', () => {
  it('同一剧本两引擎输出逐项一致', async () => {
    const duck = await scenario('duckdb', join(tmp(), 'q.duckdb'))
    const sqlite = await scenario('sqlite', join(tmp(), 'q.db'))
    expect(sqlite.tables).toEqual(duck.tables)
    expect(sqlite.svCount).toBe(duck.svCount)
    expect(sqlite.svCount).toBe(LATEST_VERSION)
    expect(sqlite.tables).toEqual(TABLES.map((t) => t.name).sort())
    expect(sqlite.written).toBe(2) // 3 行收敛成 2 行（id=1 后出现获胜）
    expect(duck.written).toBe(2)
    expect(sqlite.rows).toEqual(duck.rows)
    expect(sqlite.rows).toEqual([{ id: '1', username: 'a2' }, { id: '2', username: 'b' }])
    expect(sqlite.afterRollback).toBe(2)
    expect(duck.afterRollback).toBe(2)
    expect(sqlite.deleted).toBe(1)
    expect(duck.deleted).toBe(1)
    expect(sqlite.finalCount).toBe(1)
    expect(duck.finalCount).toBe(1)
  })

  it('同名 view 占住声明表名 → init 必须拒绝并点名，不得静默跳过（DuckDB / SQLite；recheck27 复审 P3-2）', async () => {
    // 2026-12-21 实测：DuckDB 与 SQLite 的 `CREATE TABLE IF NOT EXISTS` 在存在同名 view 时
    // 直接返回成功、表一张没建 —— 迁移若不管，init 会报 ok 而声明表永久缺失。判据与文案
    // 收口到 `object-kinds.ts` 的 `nonBaseClaimError`（四后端同一份）。
    // 场景必须落在**迁移中段**：全新库只放一条同 view 会先被「他人库指纹」拦下
    // （目标库不是本 CLI 创建的），到不了迁移。这里先完整 init，再把版本退回 v5、
    // 用同名 view 换掉 `tickets`（v6 要建它）—— 与 PG 的物化视图用例同一剧本。
    for (const [backend, file] of [['duckdb', 'q.duckdb'], ['sqlite', 'q.db']] as const) {
      const path = join(tmp(), file)
      const s = await open(backend, path)
      try { await s.init() } finally { await s.close() }
      // Store 的 query() 是只读面（写语句会被 usage 拒绝）—— 这里直接用驱动改库。
      if (backend === 'duckdb') {
        const { DuckDBInstance } = await import('@duckdb/node-api') as {
          DuckDBInstance: { create(p: string): Promise<{
            connect(): Promise<{ run(s: string): Promise<unknown>; closeSync(): void }>; closeSync(): void
          }> }
        }
        const inst = await DuckDBInstance.create(path)
        try {
          const c = await inst.connect()
          try {
            await c.run('DELETE FROM schema_version WHERE version > 5')
            await c.run('DROP TABLE tickets')
            await c.run('CREATE VIEW tickets AS SELECT 1 AS id')
          } finally {
            c.closeSync()
          }
        } finally {
          // 驱动文档不建议对同一文件保留两个实例（CR 复审）：重开前确定性释放。
          inst.closeSync()
        }
      } else {
        const Database = (await import('better-sqlite3')).default as new (p: string) => {
          exec(s: string): unknown; close(): void
        }
        const db = new Database(path)
        db.exec('DELETE FROM schema_version WHERE version > 5')
        db.exec('DROP TABLE tickets')
        db.exec('CREATE VIEW tickets AS SELECT 1 AS id')
        db.close()
      }
      const s2 = await open(backend, path)
      try {
        const err = await s2.init().then(
          () => { throw new Error(`${backend}：init 必须拒绝（同名 view 占名）`) },
          (e: unknown) => e,
        )
        expect(String((err as Error).message), backend).toMatch(/迁移无法建表 tickets/)
        // kind 必须分类到库状态问题（Claude recheck27 P2）：裸 Error 会落 thrownToExit 的
        // internal 兜底，报文化成「存储操作失败（底层：…）」+ 文件型 hint。
        expect((err as { kind?: string }).kind, `${backend}：kind 必须是 store_not_initialized`)
          .toBe('store_not_initialized')
        expect(thrownToExit(err), `${backend}：存状态问题退出码是 1`).toBe(1)
      } finally { await s2.close() }
    }
  })

  it('记录在案的差异：SQLite 的 busy_timeout 只约束写者，readOnlyRetryMs 不生效', async () => {
    // 这不是「不想测」：readOnlyRetryMs 约束的是「读者打开库时撞上写者」这一面，
    // SQLite 的阻塞方向相反（读者会挡住写者的提交，由 busy_timeout 约束）——
    // SQLite 的读者侧没有对应的重试面（spec D4③）。图例（field_notes.backend）如实说明。
    const path = join(tmp(), 'q.db')
    const s = await createSqliteStore({ backend: 'sqlite', path, readOnlyRetryMs: 1, batchSize: 1000 }, 'rw')
    await s.init()
    // readOnlyRetryMs=1 的读者照样能读（没有锁竞争面）
    await s.close()
    const ro = await createSqliteStore({ backend: 'sqlite', path, readOnlyRetryMs: 1, batchSize: 1000 }, 'ro')
    expect(await ro.count('schema_version')).toBe(LATEST_VERSION)
    await ro.close()
  })
})

describePg('跨引擎一致性（DuckDB vs PostgreSQL）', () => {
  it('同一剧本两引擎输出逐项一致', async () => {
    const duck = await scenario('duckdb', join(tmp(), 'q.duckdb'))
    const pg = await scenario('postgres', await newPgDatabase())
    expect(pg.tables).toEqual(duck.tables)
    expect(pg.svCount).toBe(duck.svCount)
    expect(pg.svCount).toBe(LATEST_VERSION)
    expect(pg.written).toBe(2) // 3 行收敛成 2 行（id=1 后出现获胜）
    expect(duck.written).toBe(2)
    expect(pg.rows).toEqual(duck.rows)
    expect(pg.rows).toEqual([{ id: '1', username: 'a2' }, { id: '2', username: 'b' }])
    expect(pg.afterRollback).toBe(2)
    expect(duck.afterRollback).toBe(2)
    expect(pg.deleted).toBe(1)
    expect(duck.deleted).toBe(1)
    expect(pg.finalCount).toBe(1)
    expect(duck.finalCount).toBe(1)
  })
})
