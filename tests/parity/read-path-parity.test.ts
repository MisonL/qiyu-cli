// tests/parity/read-path-parity.test.ts —— C2-read 的核心验收：同一份逻辑数据在两个后端上
// 跑同一批读命令，输出必须逐字段相等（后端专属的图例差异除外）。
//
// 夹具刻意覆盖：两种 ISO 写法、`+08:00`、脏时间值、`-1` 哨兵、JSON 文本数字、JSON null、
// 坏 JSON、空键、PII 列（脱敏两通道）、非法日历日 `2026-02-30`（SQLite 原生会滚动成
// 3 月 2 日，严格比较键必须与 DuckDB 一样判脏）。不触网：所有命令只读本地库。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { dbCommand } from '../../src/commands/db.js'
import { queryCommand } from '../../src/commands/query.js'
import { statsCommand } from '../../src/commands/stats.js'
import { resolveCommand } from '../../src/commands/resolve.js'
import { DB_ARG_REPLACE_NOTE } from '../../src/output.js'
import type { BackendName } from '../../src/store/types.js'
import { redactConnString } from '../../src/core/db-uri.js'

vi.setConfig({ testTimeout: 120_000 })

const NODE_OK = Number(process.versions.node.split('.')[0]) >= 22

let home = ''
let out = ''
beforeEach(() => {
  out = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-parity-'))
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('测试禁止触网：fetch 被调用') }))
  captureSinks((s) => { out += s }, () => {})
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

const DAILY: Array<{ d: string | null; payload: string | null }> = [
  {
    d: '2026-10-13T16:00:00.000Z',
    payload: JSON.stringify({ msgCount: 10, humanRatio: 0.5, sentinel: -1, none: null, textNum: '12', flag: true }),
  },
  {
    d: '2026-10-14T16:00:00.000Z',
    payload: JSON.stringify({ msgCount: 20, sentinel: -1, nested: { a: 1 } }),
  },
  { d: 'not-a-date', payload: JSON.stringify({ msgCount: 5 }) },
  { d: '2026-02-30T16:00:00.000Z', payload: JSON.stringify({ msgCount: 3 }) },
  // ⚠️ `T24:00` / JSON5 尾逗号不在夹具里：DuckDB 接受、SQLite 拒绝（2026-12-02 实测），
  // 属已知边界（spec「开放问题」），放进来就变成两后端合法性的差异断言。
  // JSON5 里的尾逗号：DuckDB 的 json_valid 接受、SQLite 拒绝（2026-12-02 实测）——
  // 属已知边界，不放进 parity（否则这一行就变成两后端合法性的差异断言）。
  { d: '2026-10-17T16:00:00.000Z', payload: '{"v":"10","w":2,"t":3.5,"e":1e3,"i":5}' },
  { d: '2026-10-15T16:00:00.000Z', payload: 'not-json' },
  { d: '2026-10-16T16:00:00.000Z', payload: JSON.stringify({ '': 1 }) },
]
// staff_attendance：`staff_id` 是文字型分组列（db tables 也靠它算 PII 列之外的列集）。
const ATTENDANCE: Array<{ staff: string; hour: string }> = [
  { staff: '1001', hour: '2026-10-13T08:00:00.000Z' },
  { staff: '1002', hour: '2026-10-13T09:00:00.000Z' },
  { staff: '1001', hour: '2026-10-14T08:00:00.000Z' },
]
const SESSIONS: Array<{ id: string; phone: string; name: string; start: string | null; type: string | null; payload: string | null }> = [
  { id: 's1', phone: '13800138000', name: '张三', start: '1760352000000', type: 'human', payload: JSON.stringify({ userPhone: '13800138000' }) },
  { id: 's2', phone: '13900139000', name: '李四', start: '1760438400000', type: 'robot', payload: JSON.stringify({ userPhone: '13900139000' }) },
  { id: 's3', phone: '', name: '', start: '-1', type: null, payload: null },
]

async function buildDb(backend: BackendName): Promise<string> {
  const path = join(home, `q.${backend}`)
  const code = await storeCommand(['init', '--backend', backend, '--db', path])
  expect(code, `store init ${backend}`).toBe(0)
  if (backend === 'sqlite') {
    const Database = (await import('better-sqlite3')).default
    const db = new Database(path)
    try {
      for (const r of DAILY) db.prepare('INSERT INTO "daily_overview" ("stat_date","payload") VALUES (?,?)').run(r.d, r.payload)
      for (const r of SESSIONS) db.prepare('INSERT INTO "sessions" ("session_id","userPhone","userName","startTime","session_type","payload") VALUES (?,?,?,?,?,?)').run(r.id, r.phone, r.name, r.start, r.type, r.payload)
      for (const r of ATTENDANCE) db.prepare('INSERT INTO "staff_attendance" ("staff_id","hour_ts","stat_date") VALUES (?,?,?)').run(r.staff, r.hour, r.hour.slice(0, 10))
      db.prepare('INSERT INTO "staff" ("id","realname","status") VALUES (?,?,?)').run('1001', '张三', '1')
      db.prepare('INSERT INTO "tags" ("id","name","color") VALUES (?,?,?)').run('t1', '标签', '#fff')
    } finally { db.close() }
  } else {
    const { DuckDBInstance } = await import('@duckdb/node-api')
    const inst = await DuckDBInstance.create(path)
    try {
      const conn = await inst.connect()
      try {
        for (const r of DAILY) await conn.run('INSERT INTO "daily_overview" ("stat_date","payload") VALUES (?,?)', [r.d, r.payload])
        for (const r of SESSIONS) await conn.run('INSERT INTO "sessions" ("session_id","userPhone","userName","startTime","session_type","payload") VALUES (?,?,?,?,?,?)', [r.id, r.phone, r.name, r.start, r.type, r.payload])
        for (const r of ATTENDANCE) await conn.run('INSERT INTO "staff_attendance" ("staff_id","hour_ts","stat_date") VALUES (?,?,?)', [r.staff, r.hour, r.hour.slice(0, 10)])
        await conn.run('INSERT INTO "staff" ("id","realname","status") VALUES (?,?,?)', ['1001', '张三', '1'])
        await conn.run('INSERT INTO "tags" ("id","name","color") VALUES (?,?,?)', ['t1', '标签', '#fff'])
      } finally { conn.closeSync() }
    } finally { inst.closeSync() }
  }
  return path
}

async function run(cmd: (argv: string[]) => Promise<number>, argv: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  out = ''
  const code = await cmd(argv)
  return { code, json: JSON.parse(out) as Record<string, unknown> }
}

const loc = (backend: BackendName, path: string): string[] => ['--backend', backend, '--db', path]

/**
 * 归一化后端专属文本（库路径与 `--backend …` 出现在诊断 hint 里，是**应该**不同的）——
 * 除这些字样外，两个后端的输出必须逐字相同。
 */
function norm(
  json: Record<string, unknown>, backend: BackendName, path: string, altPath?: string,
): Record<string, unknown> {
  const text = JSON.stringify(json)
    // JSON 里的反斜杠是成对的（Windows 路径 `C:\\dir`）：先把两种转义形态都归一，
    // 否则 `.split(path)` 永远落空，parity 在 Windows 上是假绿（2026-12-02 真机抓到）。
    // shellArg 会对含 `:`/`/` 的值加单引号：引号属于「复现本次选择」的引号规则，
    // 与库路径本身无关 —— **带引号形态必须先替换**（否则裸路径先被换掉，`'<db>'` 留下）。
    .split(`'${altPath ?? path}'`).join('<db>')
    .split(`'${path}'`).join('<db>')
    .split(JSON.stringify(path).slice(1, -1)).join('<db>')
    .split(path).join('<db>')
    // C2-pg：hint 里的连接串是**脱敏形态**（密码替换为 ***），与 path 原文不同 ——
    // 两种形态都要归一（脱敏是契约，不能为了让测试好写就回显密码）。
    .split(JSON.stringify(altPath ?? path).slice(1, -1)).join('<db>')
    .split(altPath ?? path).join('<db>')
    .split(`--backend ${backend}`).join('--backend <backend>')
    // 2026-12-04 评审 P2：占位符的替换契约在**输出出口**统一追加，只出现在 PG 一侧
    //（文件后端 hint 没有占位符）。它属于 PG 专属契约文本，同 `--backend` 一样归一掉。
    // ⚠️ 必须先于下一行的占位符替换：NOTE 文本自身含 `'<连接串>'`，先替换占位符会
    // 让这一步的模式再也匹配不到（复审 P3-1 实测）。
    .split('（' + DB_ARG_REPLACE_NOTE + '）').join('')
    // CodeRabbit 2026-12-04：含密码连接串的恢复命令改用 `'<连接串>'` 占位符，
    // 而 duckdb / sqlite 后端仍回显库路径 —— 两侧的命令形态都要归一成 <db>。
    .split("'<连接串>'").join("<db>")
  return JSON.parse(text) as Record<string, unknown>
}

const MYSQL_URL = process.env['QIYU_TEST_MYSQL_URL']
const MYSQL_PACKAGE = 'mysql2/promise'

/** MySQL 臂的数据装载/管理（参数化，值只来自测试夹具）。 */
async function mysqlQuery(cs: string, sql: string, params: unknown[]): Promise<void> {
  const mod = await import(MYSQL_PACKAGE) as { default?: { createConnection: (o: unknown) => Promise<unknown> }; createConnection?: (o: unknown) => Promise<unknown> }
  const create = (mod.default as { createConnection: (o: unknown) => Promise<unknown> } | undefined)?.createConnection ?? mod.createConnection!
  const c = await create({ uri: cs, allowPublicKeyRetrieval: true }) as {
    query(o: { sql: string; values?: unknown[] }): Promise<unknown>
    end(): Promise<void>
  }
  await c.query({ sql, values: params })
  await c.end()
}

async function mysqlAdmin(cs: string, sql: string): Promise<void> {
  await mysqlQuery(cs, sql, [])
}

describe.skipIf(!NODE_OK)('读路径跨后端 parity（duckdb / sqlite / postgres）', () => {
  // C2-pg：PG 臂只在 QIYU_TEST_PG_URL 存在时执行（CI service / 真机容器）。
  // PG 臂在独立数据库里建数据：写者咨询锁按数据库名加锁，schema 级隔离在分片并行时会
  // 互相 store_locked（2026-12-04 实测 2/4 片失败）；需要 QIYU_TEST_PG_URL 的用户有 CREATEDB。
  const PG_URL = process.env['QIYU_TEST_PG_URL']
  const PG_PACKAGE = 'pg'
  const pgDatabases: string[] = []
  async function pgAdmin(sql: string): Promise<void> {
    const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
    const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
    const c = new Client({ connectionString: PG_URL }) as unknown as {
      connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void>
    }
    await c.connect()
    await (c.query as (sql: string) => Promise<unknown>)(sql)
    await c.end()
  }
  afterEach(async () => {
    while (pgDatabases.length > 0) {
      try { await pgAdmin(`DROP DATABASE IF EXISTS ${pgDatabases.pop()!} WITH (FORCE)`) } catch { /* 清理不掩盖断言 */ }
    }
  })

  it('db tables / db describe / query --table / stats fields / resolve 输出一致', async () => {
    const duck = await buildDb('duckdb')
    const sqlite = await buildDb('sqlite')

    const tables = {
      duck: await run(dbCommand, ['tables', ...loc('duckdb', duck)]),
      sqlite: await run(dbCommand, ['tables', ...loc('sqlite', sqlite)]),
    }
    expect(tables.duck.code).toBe(0)
    expect(tables.sqlite.code).toBe(0)
    expect(norm(tables.sqlite.json, 'sqlite', sqlite)).toEqual(norm(tables.duck.json, 'duckdb', duck))

    for (const table of ['daily_overview', 'sessions', 'staff']) {
      const d = await run(dbCommand, ['describe', table, ...loc('duckdb', duck)])
      const s = await run(dbCommand, ['describe', table, ...loc('sqlite', sqlite)])
      expect(s.code, table).toBe(0)
      expect(norm(s.json, 'sqlite', sqlite), table).toEqual(norm(d.json, 'duckdb', duck))
    }

    const since = ['--since', '2026-10-10', '--until', '2026-10-20']
    const qDaily = {
      duck: await run(queryCommand, ['--table', 'daily_overview', ...since, ...loc('duckdb', duck)]),
      sqlite: await run(queryCommand, ['--table', 'daily_overview', ...since, ...loc('sqlite', sqlite)]),
    }
    expect(qDaily.sqlite.code).toBe(0)
    expect(norm(qDaily.sqlite.json, 'sqlite', sqlite)).toEqual(norm(qDaily.duck.json, 'duckdb', duck))

    const qSessions = {
      duck: await run(queryCommand, ['--table', 'sessions', ...since, ...loc('duckdb', duck)]),
      sqlite: await run(queryCommand, ['--table', 'sessions', ...since, ...loc('sqlite', sqlite)]),
    }
    expect(qSessions.sqlite.code).toBe(0)
    expect(norm(qSessions.sqlite.json, 'sqlite', sqlite)).toEqual(norm(qSessions.duck.json, 'duckdb', duck))

    const grouped = {
      duck: await run(queryCommand, ['--table', 'sessions', ...since, '--group-by', 'session_type', ...loc('duckdb', duck)]),
      sqlite: await run(queryCommand, ['--table', 'sessions', ...since, '--group-by', 'session_type', ...loc('sqlite', sqlite)]),
    }
    expect(grouped.sqlite.code).toBe(0)
    expect(norm(grouped.sqlite.json, 'sqlite', sqlite)).toEqual(norm(grouped.duck.json, 'duckdb', duck))

    // 文字型分组列（不再是 1000 量级的数值/double 隐式转换）：SQLite 的 json_each 数字变
    // 整数时，DuckDB 仍是文本；parity 必须证明两边的 `"1001"` 一模一样。
    const groupedText = {
      duck: await run(queryCommand, ['--table', 'staff_attendance', '--group-by', 'staff_id', ...loc('duckdb', duck)]),
      sqlite: await run(queryCommand, ['--table', 'staff_attendance', '--group-by', 'staff_id', ...loc('sqlite', sqlite)]),
    }
    expect(groupedText.sqlite.code).toBe(0)
    expect(norm(groupedText.sqlite.json, 'sqlite', sqlite)).toEqual(norm(groupedText.duck.json, 'duckdb', duck))

    const stats = {
      duck: await run(statsCommand, ['fields', 'daily_overview', ...loc('duckdb', duck)]),
      sqlite: await run(statsCommand, ['fields', 'daily_overview', ...loc('sqlite', sqlite)]),
    }
    expect(stats.sqlite.code).toBe(0)
    expect(norm(stats.sqlite.json, 'sqlite', sqlite)).toEqual(norm(stats.duck.json, 'duckdb', duck))

    const resolved = {
      duck: await run(resolveCommand, ['--name', '张三', ...loc('duckdb', duck)]),
      sqlite: await run(resolveCommand, ['--name', '张三', ...loc('sqlite', sqlite)]),
    }
    expect(resolved.sqlite.code).toBe(resolved.duck.code)
    expect(norm(resolved.sqlite.json, 'sqlite', sqlite)).toEqual(norm(resolved.duck.json, 'duckdb', duck))

    if (PG_URL === undefined) return
    // PG 臂：与 duckdb 逐字段比对（norm() 把连接串/后端字样归一）。
    // 独立数据库（写者咨询锁按数据库名加锁；schema 级隔离在分片并行时会互相 store_locked）。
    const db = `qiyu_parity_${process.pid}_${Date.now()}`.toLowerCase()
    await pgAdmin(`CREATE DATABASE ${db}`)
    pgDatabases.push(db)
    const pgUrl = new URL(PG_URL)
    pgUrl.pathname = '/' + db
    const pg = pgUrl.toString()
    const pgStore = await storeCommand(['init', '--backend', 'postgres', '--db', pg])
    expect(pgStore, 'store init postgres').toBe(0)
    for (const r of DAILY) {
      await pgQuery(pg, 'INSERT INTO "daily_overview" ("stat_date","payload") VALUES ($1,$2)', [r.d, r.payload])
    }
    for (const r of SESSIONS) {
      await pgQuery(pg, 'INSERT INTO "sessions" ("session_id","userPhone","userName","startTime","session_type","payload") VALUES ($1,$2,$3,$4,$5,$6)', [r.id, r.phone, r.name, r.start, r.type, r.payload])
    }
    for (const r of ATTENDANCE) {
      await pgQuery(pg, 'INSERT INTO "staff_attendance" ("staff_id","hour_ts","stat_date") VALUES ($1,$2,$3)', [r.staff, r.hour, r.hour.slice(0, 10)])
    }
    await pgQuery(pg, 'INSERT INTO "staff" ("id","realname","status") VALUES ($1,$2,$3)', ['1001', '张三', '1'])
    await pgQuery(pg, 'INSERT INTO "tags" ("id","name","color") VALUES ($1,$2,$3)', ['t1', '标签', '#fff'])

    const pgTables = await run(dbCommand, ['tables', '--backend', 'postgres', '--db', pg])
    expect(pgTables.code).toBe(0)
    expect(norm(pgTables.json, 'postgres', pg, redactConnString(pg))).toEqual(norm(tables.duck.json, 'duckdb', duck))
    for (const table of ['daily_overview', 'sessions', 'staff']) {
      const d = await run(dbCommand, ['describe', table, ...loc('duckdb', duck)])
      const p = await run(dbCommand, ['describe', table, '--backend', 'postgres', '--db', pg])
      expect(norm(p.json, 'postgres', pg, redactConnString(pg)), table).toEqual(norm(d.json, 'duckdb', duck))
    }
    const qPg = await run(queryCommand, ['--table', 'daily_overview', ...since, '--backend', 'postgres', '--db', pg])
    expect(norm(qPg.json, 'postgres', pg, redactConnString(pg))).toEqual(norm(qDaily.duck.json, 'duckdb', duck))
    const qPg2 = await run(queryCommand, ['--table', 'sessions', ...since, '--backend', 'postgres', '--db', pg])
    expect(norm(qPg2.json, 'postgres', pg, redactConnString(pg))).toEqual(norm(qSessions.duck.json, 'duckdb', duck))
    const groupedPg = await run(queryCommand, ['--table', 'sessions', ...since, '--group-by', 'session_type', '--backend', 'postgres', '--db', pg])
    expect(norm(groupedPg.json, 'postgres', pg, redactConnString(pg))).toEqual(norm(grouped.duck.json, 'duckdb', duck))
    const groupedTextPg = await run(queryCommand, ['--table', 'staff_attendance', '--group-by', 'staff_id', '--backend', 'postgres', '--db', pg])
    expect(norm(groupedTextPg.json, 'postgres', pg, redactConnString(pg))).toEqual(norm(groupedText.duck.json, 'duckdb', duck))
    const statsPg = await run(statsCommand, ['fields', 'daily_overview', '--backend', 'postgres', '--db', pg])
    expect(norm(statsPg.json, 'postgres', pg, redactConnString(pg))).toEqual(norm(stats.duck.json, 'duckdb', duck))
    const resolvedPg = await run(resolveCommand, ['--name', '张三', '--backend', 'postgres', '--db', pg])
    expect(norm(resolvedPg.json, 'postgres', pg, redactConnString(pg))).toEqual(norm(resolved.duck.json, 'duckdb', duck))

  })
})

const PG_PACKAGE = 'pg'

/** PG 臂的数据装载（参数化 INSERT，值只来自测试夹具）。 */
async function pgQuery(cs: string, sql: string, params: unknown[]): Promise<void> {
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  const c = new Client({ connectionString: cs }) as unknown as {
    connect(): Promise<void>; query(sql: string, params: unknown[]): Promise<unknown>; end(): Promise<void>
  }
  await c.connect()
  await (c.query as (sql: string, params: unknown[]) => Promise<unknown>)(sql, params)
  await c.end()
}

// MySQL 臂独立成 describe（Codex 2026-12-06 P2 复核）：
//   · 不受 NODE_OK 遮蔽 —— DuckDB/SQLite 臂因 better-sqlite3 需要 Node 22 而跳过，
//     但 MySQL 臂只依赖 mysql2，Node 20 CI job 也必须真跑它；
//   · 不再与前面臂共用同一个 it —— 前置臂断言失败会 return 短路，MySQL 臂从未执行。
// 比对方式不变：独立 database + 同夹具，与同一时刻构建的 duckdb 参考库逐字段比。
describe.skipIf(MYSQL_URL === undefined)('MySQL 读路径 parity（对 duckdb 逐字段）', () => {
  const mysqlDatabases: string[] = []
  afterEach(async () => {
    while (mysqlDatabases.length > 0) {
      try { await mysqlAdmin(MYSQL_URL!, `DROP DATABASE IF EXISTS \`${mysqlDatabases.pop()!}\``) } catch { /* 清理不掩盖断言 */ }
    }
  })

  it('db tables / db describe / query --table / stats fields / resolve 输出一致', async () => {
    const duck = await buildDb('duckdb')
    const since = ['--since', '2026-10-10', '--until', '2026-10-20']
    // duckdb 侧参考输出（与 duckdb/sqlite 臂同一批命令、同一夹具）
    const tables = await run(dbCommand, ['tables', ...loc('duckdb', duck)])
    expect(tables.code).toBe(0)
    const describes: Record<string, Record<string, unknown>> = {}
    for (const table of ['daily_overview', 'sessions', 'staff']) {
      const d = await run(dbCommand, ['describe', table, ...loc('duckdb', duck)])
      expect(d.code, table).toBe(0)
      describes[table] = d.json
    }
    const qDaily = await run(queryCommand, ['--table', 'daily_overview', ...since, ...loc('duckdb', duck)])
    const qSessions = await run(queryCommand, ['--table', 'sessions', ...since, ...loc('duckdb', duck)])
    const grouped = await run(queryCommand, ['--table', 'sessions', ...since, '--group-by', 'session_type', ...loc('duckdb', duck)])
    const groupedText = await run(queryCommand, ['--table', 'staff_attendance', '--group-by', 'staff_id', ...loc('duckdb', duck)])
    const stats = await run(statsCommand, ['fields', 'daily_overview', ...loc('duckdb', duck)])
    const resolved = await run(resolveCommand, ['--name', '张三', ...loc('duckdb', duck)])

    // mysql 侧：独立 database + 同夹具
    const myDb = `qiyu_parity_${process.pid}_${Date.now()}`.toLowerCase()
    await mysqlAdmin(MYSQL_URL!, `CREATE DATABASE \`${myDb}\``)
    mysqlDatabases.push(myDb)
    const myUrl = new URL(MYSQL_URL!)
    myUrl.pathname = '/' + myDb
    const my = myUrl.toString()
    const myStoreCode = await run(storeCommand, ['init', '--backend', 'mysql', '--db', my])
    expect(myStoreCode.code, 'store init mysql').toBe(0)
    for (const r of DAILY) {
      await mysqlQuery(my, 'INSERT INTO `daily_overview` (`stat_date`,`payload`) VALUES (?,?)', [r.d, r.payload])
    }
    for (const r of SESSIONS) {
      await mysqlQuery(my, 'INSERT INTO `sessions` (`session_id`,`userPhone`,`userName`,`startTime`,`session_type`,`payload`) VALUES (?,?,?,?,?,?)', [r.id, r.phone, r.name, r.start, r.type, r.payload])
    }
    for (const r of ATTENDANCE) {
      await mysqlQuery(my, 'INSERT INTO `staff_attendance` (`staff_id`,`hour_ts`,`stat_date`) VALUES (?,?,?)', [r.staff, r.hour, r.hour.slice(0, 10)])
    }
    await mysqlQuery(my, 'INSERT INTO `staff` (`id`,`realname`,`status`) VALUES (?,?,?)', ['1001', '张三', '1'])
    await mysqlQuery(my, 'INSERT INTO `tags` (`id`,`name`,`color`) VALUES (?,?,?)', ['t1', '标签', '#fff'])

    const myTables = await run(dbCommand, ['tables', '--backend', 'mysql', '--db', my])
    expect(myTables.code).toBe(0)
    expect(norm(myTables.json, 'mysql', my, redactConnString(my))).toEqual(norm(tables.json, 'duckdb', duck))
    for (const table of ['daily_overview', 'sessions', 'staff']) {
      const m = await run(dbCommand, ['describe', table, '--backend', 'mysql', '--db', my])
      expect(norm(m.json, 'mysql', my, redactConnString(my)), table).toEqual(norm(describes[table]!, 'duckdb', duck))
    }
    const qMy = await run(queryCommand, ['--table', 'daily_overview', ...since, '--backend', 'mysql', '--db', my])
    expect(norm(qMy.json, 'mysql', my, redactConnString(my))).toEqual(norm(qDaily.json, 'duckdb', duck))
    const qMy2 = await run(queryCommand, ['--table', 'sessions', ...since, '--backend', 'mysql', '--db', my])
    expect(norm(qMy2.json, 'mysql', my, redactConnString(my))).toEqual(norm(qSessions.json, 'duckdb', duck))
    const groupedMy = await run(queryCommand, ['--table', 'sessions', ...since, '--group-by', 'session_type', '--backend', 'mysql', '--db', my])
    expect(norm(groupedMy.json, 'mysql', my, redactConnString(my))).toEqual(norm(grouped.json, 'duckdb', duck))
    const groupedTextMy = await run(queryCommand, ['--table', 'staff_attendance', '--group-by', 'staff_id', '--backend', 'mysql', '--db', my])
    expect(norm(groupedTextMy.json, 'mysql', my, redactConnString(my))).toEqual(norm(groupedText.json, 'duckdb', duck))
    const statsMy = await run(statsCommand, ['fields', 'daily_overview', '--backend', 'mysql', '--db', my])
    expect(norm(statsMy.json, 'mysql', my, redactConnString(my))).toEqual(norm(stats.json, 'duckdb', duck))
    const resolvedMy = await run(resolveCommand, ['--name', '张三', '--backend', 'mysql', '--db', my])
    expect(norm(resolvedMy.json, 'mysql', my, redactConnString(my))).toEqual(norm(resolved.json, 'duckdb', duck))
  })
})
