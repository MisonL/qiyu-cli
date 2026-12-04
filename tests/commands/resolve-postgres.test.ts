// tests/commands/resolve-postgres.test.ts —— resolve 的 not_found warning 凭据卫生回归。
//
// 2026-12-04 复审 P2：not_found 走**单数** `meta.warning`（resolve.ts），此前占位符
// 替换契约只覆盖 `meta.warnings` 数组。该 warning 里含 syncStatus / syncRun / dbTables
// 三条命令，PG 下都会渲染 `--db '<连接串>'`。
// 未设置 QIYU_TEST_PG_URL 时整组 skip（与其他 PG 集成批同口径）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { resolveCommand } from '../../src/commands/resolve.js'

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
  const db = `qiyu_rpg_${process.pid}_${++n}`.toLowerCase()
  await adminQuery(PG_URL!, `CREATE DATABASE ${db}`)
  dbs.push(db)
  const u = new URL(PG_URL!)
  u.pathname = '/' + db
  return u.toString()
}

const passwordOf = (url: string): string => decodeURIComponent(new URL(url).password)

beforeEach(() => {
  out = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-rpg-home-'))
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

describePg('resolve not_found（postgres）：单数 meta.warning 的占位符契约', () => {
  captureIt('0 命中 warning：<连接串> 带替换契约且不含口令', async () => {
    const url = await newDb()
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    const pw = passwordOf(url)
    expect(pw.length).toBeGreaterThanOrEqual(8)
    out = ''
    const code = await resolveCommand(['--name', '绝不存在的名字_9527', '--backend', 'postgres', '--db', url])
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as { ok: boolean; meta: { not_found?: boolean; warning?: string } }
    expect(parsed.ok).toBe(true)
    expect(parsed.meta.not_found).toBe(true)
    expect(parsed.meta.warning).toContain('<连接串>')
    // 只属于 DB_ARG_REPLACE_NOTE 的串（warning 里没有 SQL note，这条断言直接钉住 DB 契约）
    expect(parsed.meta.warning).toContain('真实的 PostgreSQL 连接串')
    expect(out).not.toContain(pw)
    expect(out).not.toContain(encodeURIComponent(pw))
  })
})
