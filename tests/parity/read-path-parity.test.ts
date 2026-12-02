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
import type { BackendName } from '../../src/store/types.js'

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
function norm(json: Record<string, unknown>, backend: BackendName, path: string): Record<string, unknown> {
  const text = JSON.stringify(json)
    // JSON 里的反斜杠是成对的（Windows 路径 `C:\\dir`）：先把两种转义形态都归一，
    // 否则 `.split(path)` 永远落空，parity 在 Windows 上是假绿（2026-12-02 真机抓到）。
    .split(JSON.stringify(path).slice(1, -1)).join('<db>')
    .split(path).join('<db>')
    .split(`--backend ${backend}`).join('--backend <backend>')
  return JSON.parse(text) as Record<string, unknown>
}

describe.skipIf(!NODE_OK)('读路径跨后端 parity（duckdb vs sqlite）', () => {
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
  })
})
