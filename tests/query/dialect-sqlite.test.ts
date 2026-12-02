// tests/query/dialect-sqlite.test.ts —— SQLite 方言的**执行级**等价验证。
//
// 同一份逻辑数据分别建 DuckDB 与 SQLite 库，用 `query/table-query.ts` 的同一批构造器
// （同一 TableDef、同一 since/until）执行，比较解析后的时刻、自然日数与脏值计数 ——
// 字符串形态可能因后端而不同（原始 ISO 写法），语义必须一致。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCoverageQuery, buildDirtyCountQuery, buildDirtyTimeQuery, buildMinQuery,
  buildRangeQuery, buildTableQuery,
} from '../../src/query/table-query.js'
import { openSandbox } from '../../src/query/sandbox.js'
import type { SandboxSession } from '../../src/query/session.js'
import type { BackendName, StoreConfig } from '../../src/store/types.js'
import type { TableDef } from '../../src/store/schema.js'

vi.setConfig({ testTimeout: 60_000 })

// better-sqlite3 在 Node < 22 上不安装（CI 的 Node 20 矩阵会收集本文件）。
const NODE_OK = Number(process.versions.node.split('.')[0]) >= 22

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

const cfgFor = (backend: BackendName, path: string): StoreConfig =>
  ({ backend, path, readOnlyRetryMs: 5000, batchSize: 1000 })

const tDay: TableDef = {
  name: 't_day', grain: '日', primaryKey: ['stat_date'],
  columns: [{ name: 'stat_date', type: 'VARCHAR', nullable: true }],
  timeColumn: { name: 'stat_date', kind: 'iso-day' },
}
const tInstant: TableDef = {
  name: 't_instant', grain: '条', primaryKey: ['id'],
  columns: [{ name: 'id', type: 'VARCHAR', nullable: false }, { name: 'startTime', type: 'VARCHAR', nullable: true }],
  timeColumn: { name: 'startTime', kind: 'iso-instant' },
}
const tEpoch: TableDef = {
  name: 't_epoch', grain: '小时', primaryKey: ['hour_ts'],
  columns: [{ name: 'hour_ts', type: 'VARCHAR', nullable: true }],
  timeColumn: { name: 'hour_ts', kind: 'epoch-ms' },
}

// 同一份逻辑数据：两种 ISO 写法（同一时刻）、+08:00 写法、脏值、空串、NULL、哨兵与秒级。
const DAY_VALUES: Array<string | null> = [
  '2026-10-13T16:00:00.000Z',
  '2026-10-14T16:00:00.000Z',
  '2026-10-14T16:00:00Z', // 与上一行同一时刻（无毫秒写法）
  'not-a-date',
  '',
  null,
]
const INSTANT_VALUES: Array<string | null> = [
  '2026-10-12T16:00:00+08:00',
  '2026-10-14T16:00:00.000Z',
  'garbage',
  null,
]
const EPOCH_VALUES: Array<string | null> = [
  '1760352000000',
  '1760438400000',
  '-1',
  '1760352000',
  'abc',
  null,
]

async function mkDuckDb(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'qiyu-dialect-duck-'))
  dirs.push(dir)
  const path = join(dir, 'q.duckdb')
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const inst = await DuckDBInstance.create(path)
  try {
    const conn = await inst.connect()
    try {
      await conn.run('CREATE TABLE "t_day" ("stat_date" VARCHAR)')
      for (const v of DAY_VALUES) await conn.run('INSERT INTO "t_day" VALUES (?)', [v])
      await conn.run('CREATE TABLE "t_instant" ("id" VARCHAR, "startTime" VARCHAR)')
      for (const [i, v] of INSTANT_VALUES.entries()) await conn.run('INSERT INTO "t_instant" VALUES (?, ?)', [String(i), v])
      await conn.run('CREATE TABLE "t_epoch" ("hour_ts" VARCHAR)')
      for (const v of EPOCH_VALUES) await conn.run('INSERT INTO "t_epoch" VALUES (?)', [v])
    } finally {
      conn.closeSync()
    }
  } finally {
    inst.closeSync()
  }
  return path
}

async function mkSqlite(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'qiyu-dialect-sqlite-'))
  dirs.push(dir)
  const path = join(dir, 'q.sqlite')
  const Database = (await import('better-sqlite3')).default
  const db = new Database(path)
  try {
    db.exec('CREATE TABLE "t_day" ("stat_date" TEXT)')
    for (const v of DAY_VALUES) db.prepare('INSERT INTO "t_day" VALUES (?)').run(v)
    db.exec('CREATE TABLE "t_instant" ("id" TEXT, "startTime" TEXT)')
    for (const [i, v] of INSTANT_VALUES.entries()) db.prepare('INSERT INTO "t_instant" VALUES (?, ?)').run(String(i), v)
    db.exec('CREATE TABLE "t_epoch" ("hour_ts" TEXT)')
    for (const v of EPOCH_VALUES) db.prepare('INSERT INTO "t_epoch" VALUES (?)').run(v)
  } finally {
    db.close()
  }
  return path
}

async function withSession<T>(backend: BackendName, path: string, fn: (s: SandboxSession) => Promise<T>): Promise<T> {
  const s = await openSandbox(cfgFor(backend, path))
  try { return await fn(s) } finally { await s.close() }
}

/** 区间极值行 → 可跨后端比较的语义值（ISO 解析成 epoch；epoch 列保持数字）。 */
function rangeSemantics(row: Record<string, unknown>, kind: string): { mn: number | null; mx: number | null } {
  const conv = (v: unknown): number | null => {
    if (v === null || v === undefined) return null
    return kind === 'epoch-ms' ? Number(v) : Date.parse(String(v))
  }
  return { mn: conv(row.mn), mx: conv(row.mx) }
}

describe.skipIf(!NODE_OK)('SQLite 方言 · 与 DuckDB 的执行级等价', () => {
  it('iso-day：区间极值、自然日数、脏值计数一致（两种写法同一天不重复计）', async () => {
    const [duckPath, sqlitePath] = [await mkDuckDb(), await mkSqlite()]
    const run = async (backend: BackendName, path: string) => withSession(backend, path, async (s) => {
      const range = (await s.run(buildRangeQuery(tDay, backend)!.sql)).rows[0] ?? {}
      const cov = (await s.run(buildCoverageQuery({
        table: tDay, backend, now: 0,
      }).sql)).rows[0] ?? {}
      const dirty = Number((await s.run(buildDirtyCountQuery(tDay, backend)!.sql)).rows[0]?.n)
      return { ...rangeSemantics(range, 'iso-day'), days: Number(cov.days), dirty }
    })
    expect(await run('sqlite', sqlitePath)).toEqual(await run('duckdb', duckPath))
    // 语义自检：最早 = 10-13T16:00Z、最晚 = 10-14T16:00Z；两个自然日；2 个脏值（not-a-date、''）。
    expect(await run('sqlite', sqlitePath)).toEqual({
      mn: Date.parse('2026-10-13T16:00:00.000Z'),
      mx: Date.parse('2026-10-14T16:00:00.000Z'),
      days: 2,
      dirty: 2,
    })
  })

  it('iso-instant：+08:00 写法按时刻排序，脏值不进极值', async () => {
    const [duckPath, sqlitePath] = [await mkDuckDb(), await mkSqlite()]
    const run = async (backend: BackendName, path: string) => withSession(backend, path, async (s) => {
      const range = (await s.run(buildRangeQuery(tInstant, backend)!.sql)).rows[0] ?? {}
      const dirty = Number((await s.run(buildDirtyCountQuery(tInstant, backend)!.sql)).rows[0]?.n)
      return { ...rangeSemantics(range, 'iso-instant'), dirty }
    })
    expect(await run('sqlite', sqlitePath)).toEqual(await run('duckdb', duckPath))
    expect(await run('sqlite', sqlitePath)).toEqual({
      mn: Date.parse('2026-10-12T16:00:00+08:00'),
      mx: Date.parse('2026-10-14T16:00:00.000Z'),
      dirty: 1,
    })
  })

  it('epoch-ms：-1 哨兵/秒级/非数字都被排除，极值为数字', async () => {
    const [duckPath, sqlitePath] = [await mkDuckDb(), await mkSqlite()]
    const run = async (backend: BackendName, path: string) => withSession(backend, path, async (s) => {
      const range = (await s.run(buildRangeQuery(tEpoch, backend)!.sql)).rows[0] ?? {}
      const dirty = Number((await s.run(buildDirtyCountQuery(tEpoch, backend)!.sql)).rows[0]?.n)
      return { ...rangeSemantics(range, 'epoch-ms'), dirty }
    })
    expect(await run('sqlite', sqlitePath)).toEqual(await run('duckdb', duckPath))
    expect(await run('sqlite', sqlitePath)).toEqual({
      mn: 1760352000000, mx: 1760438400000, dirty: 3,
    })
  })

  it('时间过滤（since/until）与缺省下界查询在 sqlite 上返回同一批行', async () => {
    const sqlitePath = await mkSqlite()
    const since = Date.parse('2026-10-13T00:00:00Z')
    const until = Date.parse('2026-10-13T23:59:59.999Z')
    const got = await withSession('sqlite', sqlitePath, async (s) => {
      const q = buildTableQuery({ table: tInstant, backend: 'sqlite', since, until, now: 0 })
      const rows = (await s.run(q.sql, { params: q.params })).rows
      const minQ = buildMinQuery(tInstant, 'sqlite')
      const mn = (await s.run(minQ.sql)).rows[0]
      const dirtyQ = buildDirtyTimeQuery({ table: tInstant, backend: 'sqlite', since, until, now: 0 })
      const dirty = dirtyQ === null ? null : (await s.run(dirtyQ.sql, { params: dirtyQ.params })).rows[0]
      return { ids: rows.map((r) => r.id), mn, dirty }
    })
    // 只有 10-12T16:00+08:00 = 10-12T08:00Z 落在 10-13 窗外；10-13T00:00Z..23:59Z 无行
    expect(got.ids).toEqual([])
    expect(Date.parse(String(got.mn?.mn))).toBe(Date.parse('2026-10-12T16:00:00+08:00'))
    expect(Number(got.dirty?.n)).toBe(1)
  })
})
