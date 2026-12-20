// tests/store/catalog-read.test.ts —— 读路径目录查询的两个后端出口（C2-read D9）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  catalogColumnFailures, catalogObjectKinds, catalogObjectNames, catalogColumns, catalogSchemaVersionColumns,
} from '../../src/commands/store-precheck.js'
import { openSqliteSandbox } from '../../src/query/sandbox-sqlite.js'
import { openSandbox } from '../../src/query/sandbox.js'
import type { BackendName } from '../../src/store/types.js'

vi.setConfig({ testTimeout: 60_000 })

// better-sqlite3 在 Node < 22 上不安装（CI 的 Node 20 矩阵会收集本文件）。
const NODE_OK = Number(process.versions.node.split('.')[0]) >= 22

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

async function mkSqlite(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'qiyu-cat-sqlite-'))
  dirs.push(dir)
  const path = join(dir, 'q.sqlite')
  const Database = (await import('better-sqlite3')).default
  const db = new Database(path)
  db.exec('CREATE TABLE "schema_version" ("version" INTEGER NOT NULL)')
  db.exec('CREATE TABLE "sessions" ("id" TEXT, "userPhone" TEXT)')
  db.exec('CREATE TABLE "tags" ("id" TEXT)')
  db.exec('CREATE VIEW "daily_overview" AS SELECT id FROM "tags"')
  db.close()
  return path
}

async function mkDuckDb(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'qiyu-cat-duck-'))
  dirs.push(dir)
  const path = join(dir, 'q.duckdb')
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const inst = await DuckDBInstance.create(path)
  try {
    const conn = await inst.connect()
    try {
      await conn.run('CREATE TABLE "schema_version" ("version" INTEGER NOT NULL)')
      await conn.run('CREATE TABLE "sessions" ("id" VARCHAR, "userPhone" VARCHAR)')
      await conn.run('CREATE TABLE "tags" ("id" VARCHAR)')
      await conn.run('CREATE VIEW "daily_overview" AS SELECT id FROM "tags"')
    } finally { conn.closeSync() }
  } finally { inst.closeSync() }
  return path
}

async function kindsOf(backend: BackendName, path: string) {
  const s = backend === 'sqlite'
    ? await openSqliteSandbox({ backend, path, readOnlyRetryMs: 5000, batchSize: 1000 })
    : await openSandbox({ backend, path, readOnlyRetryMs: 30000, batchSize: 1000 })
  try {
    const kinds = await catalogObjectKinds(s)
    return {
      names: (await catalogObjectNames(s)).sort(),
      kinds: kinds.map((r) => `${String(r.table_name)}:${String(r.table_type)}`).sort(),
      cols: (await catalogColumns(s)).map((r) => `${String(r.table_name)}.${String(r.column_name)}`).sort(),
      sessionCols: (await catalogColumns(s, 'sessions')).map((r) => String(r.column_name)).sort(),
      // svName 现在必填（recheck27 复审 P2-1：默认值指向错误口径）；本用例只验证默认名。
      sv: await catalogSchemaVersionColumns(s, 'schema_version'),
    }
  } finally { await s.close() }
}

describe.skipIf(!NODE_OK)('读路径目录查询 · 坏对象只降级不拖垮', () => {
  it('SQLite：一条引用已删底表的 view 让全库列清单出现 error 行，其余表照常', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qiyu-cat-broken-'))
    dirs.push(dir)
    const path = join(dir, 'q.qsqlite')
    const Database = (await import('better-sqlite3')).default
    const db = new Database(path)
    db.exec('CREATE TABLE "good" ("a" TEXT)')
    db.exec('CREATE VIEW "broken" AS SELECT * FROM "gone"')
    db.close()
    const s = await openSqliteSandbox({ backend: 'sqlite', path, readOnlyRetryMs: 5000, batchSize: 1000 })
    try {
      const rows = await catalogColumns(s)
      expect(rows.filter((r) => r.error === undefined).map((r) => `${String(r.table_name)}.${String(r.column_name)}`))
        .toEqual(['good.a'])
      expect(catalogColumnFailures(rows)).toEqual(['broken'])
      expect(String(rows.find((r) => r.table_name === 'broken')?.error)).toContain('no such table')
    } finally { await s.close() }
  })
})

describe.skipIf(!NODE_OK)('读路径目录查询 · 运行状况失败不降级', () => {
  it('写者在列查询阶段持 EXCLUSIVE 直到重试预算耗尽：catalogColumns 原样抛出 store_locked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qiyu-cat-locked-'))
    dirs.push(dir)
    const path = join(dir, 'q.sqlite')
    const Database = (await import('better-sqlite3')).default
    const db = new Database(path)
    db.exec('CREATE TABLE "good" ("a" TEXT)')
    db.close()
    // 预算 10s（2026-12-14 实测）：本机 loadavg 171–315 时，打开沙箱要新建 SQLite 读子进程，
    // 1.5s 的旧预算在 open 阶段就被耗尽（报 1500ms 超时），用例假红；10s 给子进程启动留余量，
    // 同时保留「写者持 EXCLUSIVE 直到预算耗尽」的语义（该阶段固定等满这个预算）。
    const s = await openSqliteSandbox({ backend: 'sqlite', path, readOnlyRetryMs: 10_000, batchSize: 1000 })
    // 先在空闲连接上完成目录对象查询，再让写者独占：列查询撞锁并耗尽预算。
    const writer = new Database(path)
    try {
      writer.exec('BEGIN EXCLUSIVE')
      let caught: unknown
      try { await catalogColumns(s) } catch (e) { caught = e }
      expect((caught as { kind?: string }).kind).toBe('store_locked')
    } finally {
      writer.exec('ROLLBACK')
      writer.close()
      await s.close()
    }
  }, 60_000)
})

describe.skipIf(!NODE_OK)('读路径目录查询 · 两后端同形', () => {
  it('SQLite 与 DuckDB 的对象/列/schema_version 结果一致（含 view 的 VIEW 词汇）', async () => {
    const sqlite = await kindsOf('sqlite', await mkSqlite())
    const duck = await kindsOf('duckdb', await mkDuckDb())
    expect(sqlite).toEqual(duck)
    expect(sqlite.kinds).toEqual([
      'daily_overview:VIEW', 'schema_version:BASE TABLE', 'sessions:BASE TABLE', 'tags:BASE TABLE',
    ])
    expect(sqlite.sv).toEqual(['version'])
  })
})
