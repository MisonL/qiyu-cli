// tests/commands/store-postgres.test.ts —— PostgreSQL 下 store/status/stats 的文件面与
// 凭据卫生回归（未设置 QIYU_TEST_PG_URL 时整组 skip）。
//
// 2026-12-04 发布后自查发现并修复：
//   1. `store init --backend postgres` 仍走文件前置检查，`mkdirSync(dirname(URI))` 会在
//      当前工作目录建出 `postgres:/<user>:<password>@host:port/` 目录（目录名含明文密码）；
//   2. `store status` / `stats fields` 的缺表 message 直接拼了原始连接串。
//
// ⚠️ **环境要求**：集成批需要能**建扩展**的 PG 角色（`CREATE EXTENSION postgres_fdw`
//   —— 外部表夹具用；PG 的非可信扩展要超级用户或相应权限）。这不是本文件新增的要求：
//   `tests/store/postgres-store.test.ts` 的外部表迁移用例早就要求同一能力（CodeRabbit
//   recheck27 的提问：文档里唯一的 `QIYU_TEST_PG_URL` 是 CI 的 `postgres` 超级用户，
//   CI service 是 `postgres:16-alpine`（含 contrib）—— 都满足；本机容器同理）。
//   这里**不**按「建扩展失败就跳过」处理：跳过会把真回归藏起来（Codex 的测试质量判据）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { statsCommand } from '../../src/commands/stats.js'
import { dbCommand } from '../../src/commands/db.js'
import { createPostgresStore } from '../../src/store/postgres.js'
import { queryObjectKinds } from '../../src/store/catalog.js'

vi.setConfig({ testTimeout: 60_000 })

const PG_URL = process.env['QIYU_TEST_PG_URL']
const describePg = PG_URL === undefined ? describe.skip : describe
const PG_PACKAGE = 'pg'

let n = 0
const dbs: string[] = []
let home = ''
let out = ''
let cwd = ''
// 恢复**原始** cwd 而不是切到 tmpdir()：同进程后续用例/文件不该继承本文件的临时目录
//（CodeRabbit/独立评审 P3，2026-12-04）。
const origCwd = process.cwd()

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
  const db = `qiyu_spg_${process.pid}_${++n}`.toLowerCase()
  await adminQuery(PG_URL!, `CREATE DATABASE ${db}`)
  dbs.push(db)
  const u = new URL(PG_URL!)
  u.pathname = '/' + db
  return u.toString()
}

const passwordOf = (url: string): string => decodeURIComponent(new URL(url).password)

/** 夹具契约：口令必须足够独特，「输出不含口令」断言才有判别力。
 * 空口令会让 `not.toContain('')` 恒真（断言静默失效），过短口令会撞上输出里的
 * 正常数字/片段而假红 —— 两种情况都要求测试环境换一个真实口令（CodeRabbit 2026-12-04）。 */
function distinctivePassword(url: string): string {
  const pw = passwordOf(url)
  expect(pw.length).toBeGreaterThanOrEqual(8)
  return pw
}

beforeEach(() => {
  out = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-spg-home-'))
  cwd = mkdtempSync(join(tmpdir(), 'qiyu-spg-cwd-'))
  process.chdir(cwd)
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
  captureSinks((s) => { out += s }, () => {})
})
afterEach(async () => {
  process.chdir(origCwd)
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
  while (dbs.length > 0) {
    const db = dbs.pop()!
    try { await adminQuery(PG_URL!, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`) } catch { /* 清理不掩盖断言 */ }
  }
})

describePg('store init/status（postgres）：文件面与凭据卫生', () => {
  captureIt('store init 不在当前目录创建任何文件/目录，输出无密码', async () => {
    const url = await newDb()
    const pw = distinctivePassword(url)
    const before = readdirSync(cwd)
    expect(before).toEqual([])
    const code = await storeCommand(['init', '--backend', 'postgres', '--db', url])
    expect(code).toBe(0)
    // 回归核心：URI 不是文件，文件前置检查（lstat/mkdir 父目录）必须整体跳过
    expect(readdirSync(cwd)).toEqual([])
    expect(out).not.toContain(pw)
    expect(out).not.toContain(encodeURIComponent(pw))
  })

  captureIt('空库 store status：message/hint 均不回显密码，hint 用占位符并附替换契约', async () => {
    const url = await newDb()
    const pw = distinctivePassword(url)
    out = ''
    const code = await storeCommand(['status', '--backend', 'postgres', '--db', url])
    expect(code).toBe(1)
    expect(out).toContain('数据库结构不完整')
    expect(out).toContain('<连接串>')
    // 占位符必须带替换契约（输出出口统一追加，2026-12-04 评审 P2）
    expect(out).toContain('真实的数据库连接串')
    expect(out).not.toContain(pw)
    expect(out).not.toContain(encodeURIComponent(pw))
  })

  captureIt('空库 db tables：恢复 hint 带显式 --backend（否则照 hint 执行会落到文件后端）', async () => {
    const url = await newDb()
    const pw = distinctivePassword(url)
    out = ''
    const code = await dbCommand(['tables', '--backend', 'postgres', '--db', url])
    expect(code).toBe(1)
    const parsed = JSON.parse(out) as { error: { message: string; hint?: string } }
    expect(parsed.error.message).toContain('数据库结构不完整')
    // 2026-12-04 评审 P2：openGuardedSession 曾漏传 backendFlag，空库 hint 不带 --backend
    expect(parsed.error.hint).toContain('--backend postgres')
    expect(parsed.error.hint).toContain('<连接串>')
    expect(out).not.toContain(pw)
  })

  captureIt('缺表 stats fields：message 里的库位置已脱敏', async () => {
    const url = await newDb()
    const pw = distinctivePassword(url)
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    await adminQuery(url, 'DROP TABLE "daily_overview"')
    out = ''
    const code = await statsCommand(['fields', 'daily_overview', '--backend', 'postgres', '--db', url])
    expect(code).toBe(1)
    expect(out).toContain('数据库中缺表')
    expect(out).toContain('***')
    expect(out).not.toContain(pw)
    expect(out).not.toContain(encodeURIComponent(pw))
  })
})

describePg('db tables（postgres）：同名外部表（foreign table）进类型诊断，不当缺表', () => {
  // PG 的 information_schema.tables 里外部表的 table_type 是 'FOREIGN'。目录清单此前按
  // ('BASE TABLE','VIEW') 过滤 → 探针看不见它 → 命令层把它诊断成「声明有而库中无」
  // （缺表提示还引导重建库），与迁移侧已能点名 FOREIGN 的行为分裂（Codex recheck26 P2）。
  captureIt('外部表：目录清单保留原样类型；命令层点名「类型 FOREIGN」且不报缺表', async () => {
    const url = await newDb()
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    await adminQuery(url, 'CREATE EXTENSION IF NOT EXISTS postgres_fdw')
    await adminQuery(url, 'CREATE SERVER qiyu_fdw FOREIGN DATA WRAPPER postgres_fdw')
    await adminQuery(url, 'DROP TABLE "tags"')
    await adminQuery(url, 'CREATE FOREIGN TABLE "tags" (id text) SERVER qiyu_fdw')

    // ① 目录清单本身：外部表不得从清单里消失，且类型原样保留。
    const store = await createPostgresStore(
      { backend: 'postgres', path: url, readOnlyRetryMs: 5000, batchSize: 1000 }, 'ro')
    try {
      const kinds = await queryObjectKinds(store, 'postgres')
      const row = kinds.find((r) => String(r['table_name']) === 'tags')
      expect(row, '外部表不得从目录清单里消失').toBeDefined()
      expect(String(row!['table_type']), '外部表的类型必须原样保留（FOREIGN）').toBe('FOREIGN')
    } finally {
      await store.close()
    }

    // ② 命令层诊断：点名实际类型，且不得说成「声明有而库中无」。
    out = ''
    const code = await dbCommand(['tables', '--backend', 'postgres', '--db', url])
    expect(code, `外部表不得被执行；输出：${out.slice(0, 300)}`).toBe(0)
    const parsed = JSON.parse(out) as {
      data: { tables: Array<{ name: string }> }
      meta: { warnings: string[] }
    }
    expect(parsed.data.tables.map((t) => t.name), '外部表不是基表，不得进 tables').not.toContain('tags')
    const text = parsed.meta.warnings.join('\n')
    expect(text, '必须点名实际类型（FOREIGN）').toContain('类型 FOREIGN')
    expect(text, '不得报成「声明有而库中无」').not.toContain('声明有而库中无')
  })
})
