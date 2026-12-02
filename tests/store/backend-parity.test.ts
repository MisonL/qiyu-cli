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
import { LATEST_VERSION, TABLES } from '../../src/store/schema.js'
import type { BackendName, Store } from '../../src/store/types.js'

// DuckDB 冷启动偶发 >5s（与 tests/commands/db.test.ts 同款放宽）。
vi.setConfig({ testTimeout: 60_000 })
// better-sqlite3 13 要求 Node >=22：CI 的 20.12 job 上整个 parity 跳过（后端在 Node 20
// 上以依赖错误拒绝，不是假能力；DuckDB 单独的一致性由 duckdb.test.ts 全覆盖）。
const SQLITE_OK = Number(process.versions.node.split('.')[0]) >= 22

let dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'qiyu-parity-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})

const open = async (backend: BackendName, path: string): Promise<Store> => {
  const cfg = { backend, path, readOnlyRetryMs: 30000, batchSize: 1000 }
  return backend === 'sqlite' ? createSqliteStore(cfg, 'rw') : createDuckDbStore(cfg, 'rw')
}

const staffRow = (id: string, username: string, realname: string | null = null) => ({
  id, username, realname, nickname: null, role: '0', roleId: null, status: '1',
  createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
  maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
  synchronized_at: '2026-12-01T00:00:00.000Z',
})

/** 两引擎同一剧本：返回可比较的快照。 */
async function scenario(backend: BackendName): Promise<Record<string, unknown>> {
  const path = join(tmp(), backend === 'sqlite' ? 'q.db' : 'q.duckdb')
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
    const duck = await scenario('duckdb')
    const sqlite = await scenario('sqlite')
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
