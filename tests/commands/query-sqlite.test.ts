// tests/commands/query-sqlite.test.ts —— 读命令在 SQLite 后端上的错误翻译、沙箱与脱敏。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { dbCommand } from '../../src/commands/db.js'
import { queryCommand } from '../../src/commands/query.js'

vi.setConfig({ testTimeout: 60_000 })
const NODE_OK = Number(process.versions.node.split('.')[0]) >= 22

let home = ''
let out = ''
let err = ''
const dbPath = (): string => join(home, 'q.sqlite')
const DB = (): string[] => ['--backend', 'sqlite', '--db', dbPath()]

beforeEach(async () => {
  out = ''; err = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-read-sqlite-'))
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('测试禁止触网：fetch 被调用') }))
  captureSinks((s) => { out += s }, (s) => { err += s })
  if (NODE_OK) {
    expect(await storeCommand(['init', ...DB()])).toBe(0)
    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath())
    db.prepare('INSERT INTO "sessions" ("session_id","userPhone","userName","startTime","session_type") VALUES (?,?,?,?,?)')
      .run('s1', '13800138000', '张三', '1760352000000', 'human')
    db.prepare('INSERT INTO "staff" ("id","realname","status") VALUES (?,?,?)').run('1001', '张三', '1')
    db.close()
    out = ''
  }
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

const json = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const errOf = (): Record<string, unknown> => json().error as Record<string, unknown>
const data = (): Record<string, unknown> => json().data as Record<string, unknown>
const meta = (): Record<string, unknown> => (json().meta ?? {}) as Record<string, unknown>

describe.skipIf(!NODE_OK)('SQLite 读路径：错误翻译', () => {
  it('未知表 → 表不存在 + 候选（来自 TABLES）', async () => {
    const code = await queryCommand(['--sql', 'SELECT * FROM "sessons"', ...DB()])
    expect(code).toBe(2)
    expect(errOf().kind).toBe('usage')
    const e = errOf()
    expect(String(e.message)).toContain('表 sessons 不存在')
    expect(String(e.hint)).toContain('sessions')
  })

  it('未知列 → 列不存在 + 候选', async () => {
    const code = await queryCommand(['--sql', 'SELECT "paylod" FROM "sessions"', ...DB()])
    expect(code).toBe(2)
    expect(String(errOf().message)).toContain('列 paylod 不存在')
    expect(String(errOf().hint)).toContain('payload')
  })

  it('语法错 → SQL 语法错误（不是「表不存在」）', async () => {
    const code = await queryCommand(['--sql', 'SELEC 1', ...DB()])
    expect(code).toBe(2)
    expect(errOf().kind).toBe('usage')
    expect(String(errOf().message)).toContain('SQL 语法错误')
  })

  it('写语句 → sandbox_blocked；ATTACH/VACUUM/PRAGMA 同样被拦', async () => {
    for (const sql of [
      'INSERT INTO "tags" ("id","name","color") VALUES (\'x\',\'x\',\'x\')',
      "ATTACH DATABASE ':memory:' AS m",
      "PRAGMA table_info('sessions')",
      "VACUUM INTO '/tmp/qiyu-read-vac.db'",
    ]) {
      out = ''
      const code = await queryCommand(['--sql', sql, ...DB()])
      expect(code, sql).toBe(2)
      expect(errOf().code, sql).toBe('sandbox_blocked')
    }
  })

  it('参数占位符 → usage（参数化查询仅供 CLI 内部）', async () => {
    const code = await queryCommand(['--sql', 'SELECT * FROM "sessions" WHERE "session_id" = ?', ...DB()])
    expect(code).toBe(2)
    expect(String(errOf().message)).toContain('参数个数不匹配')
  })

  it('非 SQLite 文件 → store_not_initialized，不裸透底层报文', async () => {
    const fake = join(home, 'fake.db')
    writeFileSync(fake, 'not a database'.repeat(200))
    const code = await queryCommand(['--sql', 'SELECT 1', '--backend', 'sqlite', '--db', fake])
    expect(code).toBe(1)
    expect(errOf().kind).toBe('store_not_initialized')
    expect(String(errOf().message)).toContain('不是 SQLite 数据库文件')
    expect(String(errOf().message)).not.toContain('file is not a database')
  })
})

describe.skipIf(!NODE_OK)('SQLite 读路径：EXPLAIN 穿透面', () => {
  it('EXPLAIN PRAGMA query_only=OFF → sandbox_blocked；会话未被降级（下一条查询仍被只读保护）', async () => {
    const code = await queryCommand(['--sql', 'EXPLAIN PRAGMA query_only=OFF', ...DB()])
    expect(code).toBe(2)
    expect(errOf().code).toBe('sandbox_blocked')
    // 若 PRAGMA 被执行，query_only 会被关掉；用一条写语句确认它仍是只读（仍被拦）。
    out = ''
    const w = await queryCommand(['--sql', "INSERT INTO \"tags\" (\"id\",\"name\",\"color\") VALUES ('x','x','x')", ...DB()])
    expect(w).toBe(2)
    expect(errOf().code).toBe('sandbox_blocked')
  })

  it('EXPLAIN ANALYZE（SQLite 无此语法）→ SQL 语法错误，而不是「沙箱不接受」', async () => {
    const code = await queryCommand(['--sql', 'EXPLAIN ANALYZE SELECT 1', ...DB()])
    expect(code).toBe(2)
    expect(String(errOf().message)).toContain('SQL 语法错误')
  })
})

describe.skipIf(!NODE_OK)('SQLite 读路径：脱敏两通道', () => {
  it('--sql 列名级：userPhone 被脱敏，masked_columns 点名', async () => {
    const code = await queryCommand(['--sql', 'SELECT "userPhone" FROM "sessions"', ...DB()])
    expect(code).toBe(0)
    const rows = data().rows as Array<Record<string, unknown>>
    expect(rows[0]?.userPhone).not.toBe('13800138000')
    expect(meta().masked).toBe(true)
    expect((meta().masked_columns as string[])).toContain('userPhone')
  })

  it('--sql 别名绕过 → 值级兜底命中，并给缺口警告', async () => {
    const code = await queryCommand(['--sql', 'SELECT "userPhone" AS p FROM "sessions"', ...DB()])
    expect(code).toBe(0)
    const rows = data().rows as Array<Record<string, unknown>>
    expect(rows[0]?.p).not.toBe('13800138000')
    expect(meta().masked).toBe(true)
    expect((meta().mask_warnings as string[] | undefined)?.join(' ')).toBeTruthy()
  })

  it('--no-mask → 原值 + 风险警告', async () => {
    const code = await queryCommand(['--sql', 'SELECT "userPhone" FROM "sessions"', '--no-mask', ...DB()])
    expect(code).toBe(0)
    const rows = data().rows as Array<Record<string, unknown>>
    expect(rows[0]?.userPhone).toBe('13800138000')
    expect((meta().warnings as string[]).join(' ')).toContain('未脱敏')
  })

  it('--table 通道：PII 列整列脱敏（与 DuckDB 同一出口）', async () => {
    const code = await queryCommand(['--table', 'sessions', ...DB()])
    expect(code).toBe(0)
    const rows = data().rows as Array<Record<string, unknown>>
    expect(rows[0]?.userPhone).not.toBe('13800138000')
    expect(meta().masked).toBe(true)
  })
})

describe.skipIf(!NODE_OK)('SQLite 读路径：db tables 对坏对象降级', () => {
  it('引用已删底表的 view：其余表照常列出，warnings 点名该对象', async () => {
    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath())
    db.exec('CREATE VIEW "broken_v" AS SELECT * FROM "gone_table"')
    db.close()
    out = ''
    const code = await dbCommand(['tables', ...DB()])
    expect(code).toBe(0)
    const tables = data().tables as Array<{ name: string }>
    expect(tables.some((t) => t.name === 'sessions')).toBe(true)
    const warnings = (meta().warnings as string[] | undefined)?.join('\n') ?? ''
    expect(warnings).toContain('列无法读取')
    expect(warnings).toContain('broken_v')
  })
})

describe.skipIf(!NODE_OK)('SQLite 读路径：db tables 的漂移与脏值警告', () => {
  it('删掉声明表后 db tables 进 warnings（声明有而库中无）', async () => {
    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath())
    db.exec('DROP TABLE "tags"')
    db.close()
    out = ''
    const code = await dbCommand(['tables', ...DB()])
    expect(code).toBe(0)
    const warnings = (meta().warnings as string[] | undefined)?.join('\n') ?? ''
    expect(warnings).toContain('声明有而库中无')
    expect(warnings).toContain('tags')
  })
})
