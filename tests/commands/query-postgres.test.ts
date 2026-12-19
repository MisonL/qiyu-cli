// tests/commands/query-postgres.test.ts —— PostgreSQL 集成批：query 读路径与 sync 覆盖自检。
//
// 2026-12-04 自查发现：runTableQuery 手写 `{ db: input.dbPath }` 构造 StoreLocation，
// 脏值 warning 的 `query --sql … --db <连接串>` hint 会把真实密码回显进 stdout。
// 本用例在真 PG 上造一条脏时间值、跑 query --table，断言输出不含密码且 hint 用占位符。
// 未设置 QIYU_TEST_PG_URL 时整组 skip（与其他 PG 集成批同口径）。
//
// 月报取数（2026-12-04）：`query --custom-field` 的方言 SQL（pg_input_is_valid /
// jsonb_array_elements 两层 CASE 守卫）与 `sync coverage` 的时间列取数（PG 的
// timeKey/shapePredicates + store.query）只能在真 PG 上验证，一并放本批。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { queryCommand } from '../../src/commands/query.js'
import { syncCommand } from '../../src/commands/sync.js'

// PG 集成（init + 查询 + 诊断计数）在负载下会超过默认 5s。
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
  const db = `qiyu_qpg_${process.pid}_${++n}`.toLowerCase()
  await adminQuery(PG_URL!, `CREATE DATABASE ${db}`)
  dbs.push(db)
  const u = new URL(PG_URL!)
  u.pathname = '/' + db
  return u.toString()
}

beforeEach(() => {
  out = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-qpg-'))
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

describePg('query --table（postgres）：脏值 warning 的凭据卫生', () => {
  captureIt('hint 用 <连接串> 占位符，且输出不含密码', async () => {
    const url = await newDb()
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    // 造一条脏时间值：--since 过滤时脏值被排除，会触发 warning 的恢复 hint。
    await adminQuery(url, 'INSERT INTO "daily_overview" ("stat_date","payload") VALUES (\'not-a-date\', \'{"msgCount":1}\')')
    out = ''
    const code = await queryCommand([
      '--table', 'daily_overview', '--since', '2026-10-01T00:00:00+08:00',
      '--backend', 'postgres', '--db', url,
    ])
    expect(code).toBe(0)
    // 夹具契约：口令必须足够独特，否则「不含口令」断言没有判别力（空串恒真、短串假红）。
    const pw = decodeURIComponent(new URL(url).password)
    expect(pw.length).toBeGreaterThanOrEqual(8)
    expect(out).toContain('不符合约定形态')
    expect(out).toContain('<连接串>')
    // 成功路径的 warning 也必须带 DB 占位符契约（输出出口统一追加）。断言用只属于
    // DB_ARG_REPLACE_NOTE 的串 —— warning 里同时有 SQL_ARG_REPLACE_NOTE（同样含
    // 「整段替换」），拿那四字断言会让本修复被删掉也照样绿（复审 P2 实测）。
    expect(out).toContain('真实的数据库连接串')
    expect(out).not.toContain(pw)
    expect(out).not.toContain(encodeURIComponent(pw))
  })
})

describePg('query --custom-field（postgres）：JSON 守卫与聚合', () => {
  captureIt('展开 payload.customFiled → code/label/sessions；坏 JSON 行不炸查询', async () => {
    const url = await newDb()
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    const OCT1 = Date.parse('2026-10-01T00:00:00+08:00')
    const ins = (id: string, payload: string, startMs: number): string =>
      `INSERT INTO "sessions" ("session_id","payload","startTime") VALUES `
      + `('${id}', '${payload.replace(/'/g, "''")}', '${startMs}')`
    await adminQuery(url, ins('s1', JSON.stringify({ customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }, { text: 'C2-beta' }] }] }), OCT1))
    await adminQuery(url, ins('s2', JSON.stringify({ customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }] }] }), OCT1 + 1000))
    await adminQuery(url, ins('s3', JSON.stringify({ customFiled: [{ name: 'category', value: 'C2', description: [] }] }), OCT1 + 2000))
    // 坏 JSON：payload::jsonb 守卫（pg_input_is_valid）必须挡住它
    await adminQuery(url, ins('s4', '{not json', OCT1 + 3000))
    // 非数组 customFiled：jsonb_typeof 守卫必须挡住它
    await adminQuery(url, ins('s5', JSON.stringify({ customFiled: 'abc' }), OCT1 + 4000))
    // 同 code 两份原文（一份无 label 一份可解析）→ label 取可解析那份（评审 F17 的 PG 形态）
    await adminQuery(url, ins('s6', JSON.stringify({ customFiled: [
      { name: 'category', value: 'C3', description: [] },
      { name: 'category', value: 'C3', description: [{ text: 'C3-gamma' }] },
    ] }), OCT1 + 5000))
    // JSON 字符串元素：三后端一致忽略（评审 F16 的 PG 形态）
    await adminQuery(url, ins('s7', JSON.stringify({ customFiled: [
      JSON.stringify({ name: 'category', value: 'C8', description: [{ text: 'C8-x' }] }),
    ] }), OCT1 + 6000))
    out = ''
    expect(await queryCommand(['--custom-field', 'category', '--month', '2026-10',
      '--backend', 'postgres', '--db', url])).toBe(0)
    const d = JSON.parse(out) as { data: { rows: unknown[] }; meta: Record<string, unknown> }
    expect(d.data.rows).toEqual([
      { code: 'C1', label: 'alpha', sessions: 2 },
      { code: 'C2', label: null, sessions: 1 },
      { code: 'C3', label: 'gamma', sessions: 1 },
      // C8（JSON 字符串元素）不出现
    ])
    expect(d.meta['resolved_range']).toEqual(['2026-10-01T00:00:00+08:00', '2026-10-31T23:59:59.999+08:00'])
  })
})

describePg('sync coverage（postgres）：时间列取数与缺口相交', () => {
  captureIt('缺日 + 相交缺口 → complete=false；覆盖口径与 DuckDB 一致', async () => {
    const url = await newDb()
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    const OCT1 = Date.parse('2026-10-01T00:00:00+08:00')
    const DAY = 86_400_000
    const ins = (id: string, startMs: number): string =>
      `INSERT INTO "sessions" ("session_id","payload","startTime") VALUES ('${id}', '{}', '${startMs}')`
    await adminQuery(url, ins('d1', OCT1 + 1000))
    await adminQuery(url, ins('d2', OCT1 + DAY + 1000))
    // 一条相交的失败窗口（区间 10-05）
    await adminQuery(url, 'INSERT INTO "sync_gaps" ("dataset","range_start","range_end","reason","recorded_at","detail") '
      + `VALUES ('sessions.export', '${OCT1 + 4 * DAY}', '${OCT1 + 5 * DAY}', 'fetch_failed', '2026-12-04T00:00:00.000Z', 'PG 集成用例')`)
    out = ''
    expect(await syncCommand(['coverage', '--table', 'sessions', '--month', '2026-10',
      '--backend', 'postgres', '--db', url])).toBe(0)
    const d = JSON.parse(out) as { data: Record<string, unknown> }
    expect(d.data['days_total']).toBe(31)
    expect(d.data['days_covered']).toBe(2)
    expect((d.data['missing_dates'] as string[])).toHaveLength(29)
    expect(d.data['complete']).toBe(false)
    expect(d.data['failed_windows']).toEqual([
      { start: '2026-10-05T00:00:00+08:00', end: '2026-10-06T00:00:00+08:00', reason: 'fetch_failed' },
    ])
  })
})

describePg('query --sql（postgres）：读沙箱的 schema 范围与 Store 一致（Codex recheck26 P2）', () => {
  captureIt('search_path 含 public 时，未限定的表名不得落到别的 schema', async () => {
    // 复现 Codex recheck26 P2：连接串带 search_path=qiyu_scope,public，CLI 自己的表在
    // qiyu_scope。删掉 qiyu_scope."tags" 并在 public."tags" 放一条合成行 ——
    // 旧行为（读沙箱不钉 schema）里 `query --sql 'SELECT id FROM "tags"'` 会**静默读到
    // public 的那一行**并以成功信封交给 Agent（Store 侧却如实报「表不存在」，
    // 两边口径分裂）。现在读沙箱也把 search_path 钉到 current_schema() → 如实报错。
    const db = `qiyu_scope_${process.pid}_${++n}`.toLowerCase()
    await adminQuery(PG_URL!, `CREATE DATABASE ${db}`)
    dbs.push(db)
    const u = new URL(PG_URL!)
    u.pathname = '/' + db
    u.searchParams.set('options', '-c search_path=qiyu_scope,public')
    const url = u.toString()
    await adminQuery(url, 'CREATE SCHEMA qiyu_scope')
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    await adminQuery(url, 'DROP TABLE qiyu_scope."tags"')
    await adminQuery(url, 'CREATE TABLE public."tags" ("id" text)')
    await adminQuery(url, `INSERT INTO public."tags" VALUES ('foreign_tag')`)
    out = ''
    const code = await queryCommand(['--sql', 'SELECT id FROM "tags"', '--backend', 'postgres', '--db', url])
    // 绝不把别的 schema 的行当成查询结果交出去。
    expect(code).not.toBe(0)
    expect(out).not.toContain('foreign_tag')
  })
})

describePg('query --sql（postgres）：函数不可见的成因要说准（2026-12-20 全项目复评 recheck27 P1-1）', () => {
  captureIt('扩展函数在别的 schema 时，报文点破「搜索路径」而非「函数不存在」', async () => {
    // PG 用**同一条** search_path 解析表名与函数名。本 CLI 把它钉到 current_schema() →
    // 装在 public 的 pgcrypto digest 在未限定调用下不可见，而 PG 一律报
    // `function digest(...) does not exist` —— 真实成因是「不在搜索路径里」，不是「不存在」。
    // 照原文说会把 Agent 引向错误结论（改函数名 / 放弃调用），必须点破并给出显式 schema 名的改法。
    const db = `qiyu_fn_${process.pid}_${++n}`.toLowerCase()
    await adminQuery(PG_URL!, `CREATE DATABASE ${db}`)
    dbs.push(db)
    const u = new URL(PG_URL!)
    u.pathname = '/' + db
    u.searchParams.set('options', '-c search_path=qiyu_scope,public')
    const url = u.toString()
    await adminQuery(url, 'CREATE SCHEMA qiyu_scope')
    await adminQuery(url, 'CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public') // 装在 public
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    out = ''
    const code = await queryCommand(['--sql', "SELECT digest('x','sha256')", '--backend', 'postgres', '--db', url])
    expect(code, '未限定调用当前 schema 之外的函数必须失败').not.toBe(0)
    // 报文要点破真实成因（搜索路径），而不是照抄 PG 的「does not exist」。
    expect(out, '必须点破是搜索路径问题').toContain('搜索路径')
    // ⚠️ 只断言「不照抄 does not exist」是不够的 —— PG 原文就含它；本 CLI 的文案把
    // 原文嵌在报文里（给排查用），所以判据落在**本 CLI 自己那句成因**上。
    expect(out, '不得把成因说成「函数不存在」').not.toContain('不存在的函数')
    // 必须给出唯一可用的改法：显式写 schema 名。
    expect(out, '必须给出显式 schema 名的改法').toContain('public.digest')
  })

  captureIt('显式写 schema 名后，同一个函数调用成功（证明函数确实存在）', async () => {
    const db = `qiyu_fn2_${process.pid}_${++n}`.toLowerCase()
    await adminQuery(PG_URL!, `CREATE DATABASE ${db}`)
    dbs.push(db)
    const u = new URL(PG_URL!)
    u.pathname = '/' + db
    u.searchParams.set('options', '-c search_path=qiyu_scope,public')
    const url = u.toString()
    await adminQuery(url, 'CREATE SCHEMA qiyu_scope')
    await adminQuery(url, 'CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public')
    expect(await storeCommand(['init', '--backend', 'postgres', '--db', url])).toBe(0)
    out = ''
    const code = await queryCommand(['--sql', "SELECT public.digest('x','sha256') IS NOT NULL", '--backend', 'postgres', '--db', url])
    expect(code, `显式写 schema 名后必须成功；输出：${out.slice(0, 400)}`).toBe(0)
    expect(out).toContain('true')
  })
})
