import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { fork, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openSqliteSandbox } from '../../src/query/sandbox-sqlite.js'

// better-sqlite3 在 Node < 22 上不安装（C2-core 的运行时预检）；CI 的 Node 20 矩阵会收集
// 本文件 —— 显式跳过，而不是让 beforeEach 的 import 直接炸。
const NODE_OK = Number(process.versions.node.split('.')[0]) >= 22

// 真实子进程 + 真实 better-sqlite3：这些是安全面测试，不 mock 驱动。
vi.setConfig({ testTimeout: 60_000 })

interface Failure { kind?: string; code?: string; message: string; hint?: string }

let dir: string
let dbPath: string
let Database: typeof import('better-sqlite3')

function cfg(overrides: { readOnlyRetryMs?: number } = {}) {
  return {
    backend: 'sqlite' as const,
    path: dbPath,
    readOnlyRetryMs: overrides.readOnlyRetryMs ?? 5000,
    batchSize: 1000,
  }
}

async function failureOf(p: Promise<unknown>): Promise<Failure> {
  try { await p } catch (e) { return e as Failure }
  throw new Error('期望失败，但成功了')
}

beforeEach(async () => {
  if (!NODE_OK) return
  dir = mkdtempSync(join(tmpdir(), 'qiyu-c2read-'))
  dbPath = join(dir, 'qiyu.sqlite')
  Database = (await import('better-sqlite3')).default as unknown as typeof import('better-sqlite3')
  const d = new Database(dbPath)
  d.exec('CREATE TABLE "sessions" ("id" TEXT, "userPhone" TEXT)')
  d.exec(`INSERT INTO "sessions" VALUES ('1','13800138000'), ('2', NULL)`)
  d.exec('CREATE TABLE "big" ("v" INTEGER)')
  d.exec('CREATE TABLE "blob" ("b" BLOB)')
  d.prepare('INSERT INTO "big" VALUES (?)').run(9007199254740993n)
  d.prepare('INSERT INTO "blob" VALUES (?)').run(Buffer.from([0x00, 0xff, 0x10]))
  d.close()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(!NODE_OK)('SQLite 只读沙箱：打开与依赖', () => {
  it('库文件不存在 → store_not_initialized，hint 指向 store init --backend sqlite（带本次档名）', async () => {
    const missing = join(dir, 'nope.sqlite')
    const f = await failureOf(openSqliteSandbox({ ...cfg(), path: missing, profileFlag: 'alpha' }))
    expect(f.kind).toBe('store_not_initialized')
    expect(f.message).toContain('无法打开 SQLite 数据库文件')
    expect(f.hint).toContain('store init')
    expect(f.hint).toContain('--backend sqlite')
    // recheck28 delta2 P3-1：旧实现自己拼命令且丢了档名 —— 恢复命令会落回默认档
    expect(f.hint).toContain('--profile alpha --backend sqlite')
  })

  it('非 SQLite 文件 → store_not_initialized（点名「不是 SQLite 数据库文件」）', async () => {
    const fake = join(dir, 'fake.db')
    writeFileSync(fake, 'this is not a database'.repeat(100))
    const f = await failureOf(openSqliteSandbox({ ...cfg(), path: fake }))
    expect(f.kind).toBe('store_not_initialized')
    expect(f.message).toContain('不是 SQLite 数据库文件')
  })

  it('会话后端标记为 sqlite', async () => {
    const s = await openSqliteSandbox(cfg())
    expect(s.backend).toBe('sqlite')
    await s.close()
  })
})

describe.skipIf(!NODE_OK)('SQLite 只读沙箱：语句闸门', () => {
  const blocked = [
    'INSERT INTO "sessions" VALUES (\'3\', \'x\')',
    'UPDATE "sessions" SET "id" = \'x\'',
    'DELETE FROM "sessions"',
    'CREATE TABLE "x" ("a")',
    'DROP TABLE "sessions"',
    'ALTER TABLE "sessions" RENAME TO "s2"',
    'REPLACE INTO "sessions" VALUES (\'3\', \'x\')',
    'PRAGMA journal_mode = WAL',
    "PRAGMA table_info('sessions')",
    "ATTACH DATABASE ':memory:' AS m",
    'DETACH DATABASE m',
    'VACUUM',
    'ANALYZE',
    'REINDEX',
    'BEGIN',
    'COMMIT',
    'SAVEPOINT s1',
    'LOAD EXTENSION \'x\'',
  ]

  it.each(blocked)('拒绝 %s（sandbox_blocked，且不发生副作用）', async (sql) => {
    const s = await openSqliteSandbox(cfg())
    try {
      const f = await failureOf(s.run(sql))
      expect(f.kind).toBe('usage')
      expect(f.code).toBe('sandbox_blocked')
      // 副作用核对：写语句/DDL 绝不能落到库上。
      const check = new Database(dbPath)
      const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      check.close()
      expect(tables.map((r) => (r as { name: string }).name)).toEqual(['big', 'blob', 'sessions'])
    } finally {
      await s.close()
    }
  })

  it('VACUUM INTO 不会创建目标文件', async () => {
    const target = join(dir, 'vacuum-copy.db')
    const s = await openSqliteSandbox(cfg())
    try {
      const f = await failureOf(s.run(`VACUUM INTO '${target}'`))
      expect(f.code).toBe('sandbox_blocked')
      expect(existsSync(target)).toBe(false)
    } finally {
      await s.close()
    }
  })

  it('CTE 包住的 INSERT 被库层只读拒绝（映射为 sandbox_blocked）', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      // 关键字闸门放行 WITH；写由只读 + query_only 在库层拒绝。
      const f = await failureOf(s.run('WITH c AS (SELECT 1 AS x) INSERT INTO "sessions" SELECT CAST(x AS TEXT), NULL FROM c'))
      expect(f.kind).toBe('usage')
      expect(f.code).toBe('sandbox_blocked')
    } finally {
      await s.close()
    }
  })

  it('load_extension 被禁用（not authorized → sandbox_blocked）', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const f = await failureOf(s.run("SELECT load_extension('evil')"))
      expect(f.kind).toBe('usage')
      expect(f.code).toBe('sandbox_blocked')
      expect(f.message).toContain('扩展加载')
    } finally {
      await s.close()
    }
  })

  it('多语句 → sandbox_blocked（一次只接受一条）', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const f = await failureOf(s.run('SELECT 1; SELECT 2'))
      expect(f.kind).toBe('usage')
      expect(f.code).toBe('sandbox_blocked')
      expect(f.message).toContain('一次只接受一条语句')
    } finally {
      await s.close()
    }
  })

  it('空串 / 纯注释 → usage', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      for (const sql of ['', '   ', '-- 只有注释', '/* 块注释 */']) {
        const f = await failureOf(s.run(sql))
        expect(f.kind).toBe('usage')
        expect(f.message).toContain('SQL 为空')
      }
    } finally {
      await s.close()
    }
  })

  it('CR 不是行注释的结束（SQLite：只认 LF），闸门与库执行看到同一条语句头', async () => {
    // CodeRabbit 2026-12-02 指出：若按 `\r` 结束注释，扫描器会看到 `SELECT` 而库看到 `PRAGMA`
    // （整段 `--\rSELECT` 是注释）。实测 SQLite 报「`PRAGMA …=OFF` 的 near "=" 语法错」，
    // 即执行的是 PRAGMA 那行 —— 闸门必须同样剥到 LF。
    const { firstSqlKeyword } = await import('../../src/query/sandbox-sqlite.js')
    expect(firstSqlKeyword('--\rSELECT\nPRAGMA query_only=OFF')).toBe('PRAGMA')
    expect(firstSqlKeyword('--\r\nSELECT\n')).toBe('SELECT')
    const s = await openSqliteSandbox(cfg())
    try {
      const f = await failureOf(s.run('--\rSELECT\nPRAGMA query_only=OFF'))
      expect(f.code).toBe('sandbox_blocked')
      // 会话仍可用（query_only 未被关掉、子进程未被重启成半状态）。
      const r = await s.run('SELECT COUNT(*) AS n FROM "sessions"')
      expect(r.rows[0]).toEqual({ n: 2 })
    } finally {
      await s.close()
    }
  })

  it('EXPLAIN 之后的 PRAGMA/ATTACH/DETACH/VACUUM 一律拒绝；EXPLAIN SELECT / QUERY PLAN 放行', async () => {
    // 实测（2026-12-02）：`EXPLAIN PRAGMA query_only=OFF` 在只读连接上**真的执行**了 PRAGMA
    // （会话 query_only 变成 0），结果却是满行表格 —— 必须拒绝。
    const s = await openSqliteSandbox(cfg())
    try {
      for (const sql of [
        'EXPLAIN PRAGMA query_only=OFF',
        'EXPLAIN -- 注释\n PRAGMA query_only=OFF',
        'EXPLAIN QUERY PLAN PRAGMA table_info("sessions")',
        "EXPLAIN QUERY PLAN ATTACH DATABASE ':memory:' AS m",
        "EXPLAIN QUERY PLAN VACUUM INTO '/tmp/qiyu-c2read-never.db'",
      ]) {
        const f = await failureOf(s.run(sql))
        expect(f.code, sql).toBe('sandbox_blocked')
      }
      // 合法计划查询照常放行；`EXPLAIN ANALYZE …`（SQLite 无此语法）交 prepare 报语法错。
      const plan = await s.run('EXPLAIN QUERY PLAN SELECT * FROM "sessions"')
      expect(plan.rows.length).toBeGreaterThan(0)
      const ex = await s.run('EXPLAIN SELECT 1')
      expect(ex.rows.length).toBeGreaterThan(0)
      // 沙箱层只做分类（cause 带原生原文）；「SQL 语法错误：…」的中文纠正是命令层
      // `query/errors.ts` 的出口（`tests/commands/query-sqlite.test.ts` 钉着）。
      const an = await failureOf(s.run('EXPLAIN ANALYZE SELECT 1'))
      expect(an.code).toBe('query_error')
      expect((an as unknown as { cause?: Error }).cause?.message).toContain('syntax error')
      // 会话仍完好。
      const r = await s.run('SELECT COUNT(*) AS n FROM "sessions"')
      expect(r.rows[0]).toEqual({ n: 2 })
    } finally {
      await s.close()
    }
  })

  it('前导注释后的 SELECT 放行', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const r = await s.run('-- 注释\n/* 块 */ SELECT COUNT(*) AS n FROM "sessions"')
      expect(r.rows[0]).toEqual({ n: 2 })
    } finally {
      await s.close()
    }
  })

  it('PRAGMA 的替代写法（pragma_table_info 表值函数）可用', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const r = await s.run("SELECT name FROM pragma_table_info('sessions') ORDER BY cid")
      expect(r.rows.map((x) => x.name)).toEqual(['id', 'userPhone'])
    } finally {
      await s.close()
    }
  })
})

describe.skipIf(!NODE_OK)('SQLite 只读沙箱：结果形态', () => {
  it('行截断（limit+1 探测）与 truncated 语义', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const r = await s.run('SELECT * FROM "sessions" ORDER BY "id"', { limit: 1 })
      expect(r.rows).toEqual([{ id: '1', userPhone: '13800138000' }])
      expect(r.truncated).toBe(true)
      const all = await s.run('SELECT * FROM "sessions" ORDER BY "id"', { limit: 2 })
      expect(all.rows).toHaveLength(2)
      expect(all.truncated).toBe(false)
    } finally {
      await s.close()
    }
  })

  it('重名列去重为 x / x:1', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const r = await s.run('SELECT 1 AS x, 2 AS x')
      expect(r.columns).toEqual(['x', 'x:1'])
      expect(r.rows[0]).toEqual({ x: 1, 'x:1': 2 })
    } finally {
      await s.close()
    }
  })

  it('__proto__ 列与 DuckDB 路径同一条 internal 错误', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const f = await failureOf(s.run('SELECT 1 AS "__proto__"'))
      expect(f.kind).toBe('internal')
      expect(f.message).toContain('无法安全表示的列名 __proto__')
    } finally {
      await s.close()
    }
  })

  it('BIGINT 超安全范围 → 十进制字符串；BLOB → 0x hex；NULL 原样', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const big = await s.run('SELECT "v" FROM "big"')
      expect(big.rows[0]).toEqual({ v: '9007199254740993' })
      const blob = await s.run('SELECT "b" FROM "blob"')
      expect(blob.rows[0]).toEqual({ b: '0x00ff10' })
      const nul = await s.run('SELECT "userPhone" FROM "sessions" WHERE "id" = \'2\'')
      expect(nul.rows[0]).toEqual({ userPhone: null })
    } finally {
      await s.close()
    }
  })

  it('参数绑定可用（CLI 内部 SQL）', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const r = await s.run('SELECT "id" FROM "sessions" WHERE "userPhone" = ?', { params: ['13800138000'] })
      expect(r.rows).toEqual([{ id: '1' }])
    } finally {
      await s.close()
    }
  })
})

describe.skipIf(!NODE_OK)('SQLite 只读沙箱：严格时间比较键与上海日历日', () => {
  it('qiyu_julianday 是精确到毫秒的比较键；与原生 julianday×86400000 一致，但拒绝非法日期/时刻', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const ok = [
        '2026-10-13T10:00:00Z', '2026-10-13T16:00:00Z', '2026-10-14T01:00:00+08:00',
        '2026-10-13T10:00:00.5Z', '2026-10-13T10:00:00.123Z',
        '2026-10-13', '2024-02-29T12:00:00Z', '2026-10-13 10:00:00Z',
      ]
      for (const v of ok) {
        const r = await s.run('SELECT qiyu_julianday(?) AS a, (julianday(?) - 2440587.5) * 86400000 AS b', { params: [v, v] })
        // 原生 julianday 只有毫秒精度：比较键 ÷ 1000 后与它对齐到毫秒。
        expect(Math.round(Number(r.rows[0]?.a) / 1000), v).toBe(Math.round(Number(r.rows[0]?.b)))
      }
      // 原生会把它们滚成合法时刻；严格键（与 DuckDB TIMESTAMPTZ 同口径）为 NULL。
      // 无时区的 `2026-10-13T10:00:00` 形态：DuckDB 把裸时间当本会话时区（非 UTC），
      // SQLite 按 UTC —— 两边都可能判合法，取决于运行时 TZ，不能作为稳定判据，故不测。
      for (const v of ['2026-02-30T00:00:00Z', '2026-02-29T00:00:00Z',
        '2026-10-13T23:60:00Z', '2026-10-13T10:00:00+08:99', '2026-10-13T10:00:00+25:00', 'abc']) {
        const r = await s.run('SELECT qiyu_julianday(?) AS a', { params: [v] })
        expect(r.rows[0]?.a, v).toBeNull()
      }
      // 微秒精度：比较键按微秒计（毫秒级边界精确，毫秒以下也保留先后）。
      const r = await s.run("SELECT qiyu_julianday('2026-10-13T10:00:00.123456Z') - qiyu_julianday('2026-10-13T10:00:00Z') AS d")
      expect(r.rows[0]?.d).toBe(123456)
    } finally { await s.close() }
  })

  it('qiyu_shanghai_date 按北京时间取自然日（与原生 date(x,\'+8 hours\') 一致）', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const cases = ['2026-10-13T15:59:59Z', '2026-10-13T16:00:00Z', '2026-10-14T01:00:00+08:00', '2026-10-13T17:00:00Z']
      for (const v of cases) {
        const r = await s.run("SELECT qiyu_shanghai_date(?) AS a, date(?, '+8 hours') AS b", { params: [v, v] })
        expect(r.rows[0]?.a, v).toBe(r.rows[0]?.b)
      }
      const bad = await s.run("SELECT qiyu_shanghai_date('2026-02-30T00:00:00Z') AS d")
      expect(bad.rows[0]?.d).toBeNull()
      // 紧贴午夜的毫微秒：必须在上海日「取整」后判日，双精度噪声不得把它推过午夜。
      const edge = await s.run(`SELECT qiyu_shanghai_date('2026-10-13T15:59:59.999999Z') AS a,
        qiyu_shanghai_date('2026-10-13T16:00:00.000001Z') AS b`)
      expect(edge.rows[0]).toEqual({ a: '2026-10-13', b: '2026-10-14' })
    } finally { await s.close() }
  })
})

describe.skipIf(!NODE_OK)('SQLite 只读沙箱：解析 UDF 与 DuckDB TRY_CAST 同语义', () => {
  it('qiyu_try_int 接受与拒绝的形态（2026-12-02 对 DuckDB 实测）', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const cases: Array<[string, unknown]> = [
        ['0x10', 16], ['0b10', 2], ['012', 12], ['1.0', 1], ['1e3', 1000],
        [' 1 ', 1], ['+1', 1], ['-0.5', -1], ['Infinity', null], ['NaN', null], ['abc', null],
        // 与 DuckDB TRY_CAST 对拍（2026-12-02 实测）：分组下划线、2^53 以上小数、远离零取整
        ['1_0', 10], ['1_000_000', 1000000],
        ['9007199254740993.0', '9007199254740993'],
        ['9007199254740992.5', '9007199254740993'],
        ['9223372036854775807', '9223372036854775807'], ['9223372036854775808', null],
        ['-1.5', -2], ['0.4', 0], ['1.5e1', 15], ['1e20', null],
        ['1__0', null], ['_1', null], ['1_', null],
        // 极端指数：归零/溢出（不得抛 RangeError 或做无界补零）。
        // ⚠️ DuckDB 2026-12-02 实测：**整数部分先于指数**查 int64 —— `'1'+19个0+'e-19'` 的
        // 数值是 1 却返回 NULL（整数部分 10^19 越界），所以超长尾数一律 NULL 而非数学值。
        ['1e-999', 0], ['5e-401', 0], ['2e-401', 0], ['1e999', null],
        ['1' + '0'.repeat(401) + 'e-401', null], ['9' + '0'.repeat(400) + 'e-401', null],
        ['-9' + '0'.repeat(400) + 'e-401', null],
        ['1' + '0'.repeat(19) + 'e-19', null], ['1' + '0'.repeat(18) + 'e-18', 1],
        // 指数本身溢出成 ±Infinity → NULL；可表示的长尾数（小数部分 + 指数回移）仍精确。
        ['1e' + '9'.repeat(309), null], ['0e' + '9'.repeat(309), null],
        ['0.' + '0'.repeat(400) + '9007199254740993e416', '9007199254740993'],
        // 取整后越界的边界：正数不进位到 2^63，负数恰好到 int64 下限。
        ['9223372036854775807.6', null], ['-9223372036854775808.4', '-9223372036854775808'],
        ['9223372036854775808e-1', null], ['-9223372036854775808e-1', '-922337203685477581'],
      ]
      for (const [input, want] of cases) {
        const r = await s.run('SELECT qiyu_try_int(?) AS v', { params: [input] })
        expect(r.rows[0]?.v, input).toBe(want)
      }
    } finally { await s.close() }
  })

  it('qiyu_try_double 只认十进制/科学计数法；非有限值按 DuckDB 的 JSON 形态输出字符串', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const cases: Array<[string, unknown]> = [
        ['0x10', null], ['0b10', null], ['012', 12], ['1e3', 1000], [' 1.5 ', 1.5],
        ['1.2.3', null], ['Infinity', 'Infinity'], ['-inf', '-Infinity'], ['NaN', 'NaN'],
        // DuckDB 实测：`TRY_CAST('1_0' AS DOUBLE)` → 10；非法下划线位置 → NULL。
        ['1_0', 10], ['1_000.5', 1000.5], ['1__0', null], ['_1', null],
      ]
      for (const [input, want] of cases) {
        const r = await s.run('SELECT qiyu_try_double(?) AS v', { params: [input] })
        expect(r.rows[0]?.v, input).toBe(want)
      }
    } finally { await s.close() }
  })
})

describe.skipIf(!NODE_OK)('SQLite 只读沙箱：错误与资源', () => {
  it('未知表 → usage/query_error 且 cause 保留原生原文（供候选补算）', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const f = await failureOf(s.run('SELECT * FROM "sessions_nope"'))
      expect(f.kind).toBe('usage')
      expect(f.code).toBe('query_error')
      expect((f as unknown as { cause?: Error }).cause?.message).toContain('no such table')
    } finally {
      await s.close()
    }
  })

  it('超时：长查询在 --timeout 后被 SIGKILL 中断，之后会话可继续用', async () => {
    const s = await openSqliteSandbox(cfg())
    try {
      const started = Date.now()
      const f = await failureOf(s.run(
        'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 40000000) SELECT COUNT(*) FROM c',
        { timeoutMs: 500 },
      ))
      const elapsed = Date.now() - started
      expect(f.kind).toBe('query_timeout')
      expect(f.code).toBe('query_timeout')
      expect(elapsed).toBeLessThan(10_000)
      // 子进程随后重启：下一条查询正常。
      const r = await s.run('SELECT COUNT(*) AS n FROM "sessions"')
      expect(r.rows[0]).toEqual({ n: 2 })
    } finally {
      await s.close()
    }
  })

  it('写者持 EXCLUSIVE 时读会话按 readOnlyRetryMs 重试，耗尽 → store_locked', async () => {
    const writer = new Database(dbPath)
    writer.exec('BEGIN EXCLUSIVE')
    try {
      const f = await failureOf(openSqliteSandbox(cfg({ readOnlyRetryMs: 400 })))
      expect(f.kind).toBe('store_locked')
      expect(f.hint).toContain('readOnlyRetryMs')
    } finally {
      writer.exec('ROLLBACK')
      writer.close()
    }
  })

  it('close 后子进程已退出（无残留）', async () => {
    const spawned: ChildProcess[] = []
    const s = await openSqliteSandbox(cfg(), {
      forkChild: (p) => {
        const c = fork(p, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] })
        spawned.push(c)
        return c
      },
    })
    await s.run('SELECT 1')
    expect(spawned).toHaveLength(1)
    await s.close()
    for (let i = 0; i < 50; i++) {
      if (spawned.every((c) => c.exitCode !== null || c.signalCode !== null)) break
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(spawned.every((c) => c.exitCode !== null || c.signalCode !== null)).toBe(true)
  })

  it('close 与惰性重启同时发生：就绪后被关闭的替代子进程被杀、查询被拒', async () => {
    // 超时 → 子进程死、current 为空；下一条查询启动替代子进程；在它就绪前 close。
    const spawned: ChildProcess[] = []
    const s = await openSqliteSandbox(cfg(), {
      forkChild: (p) => {
        const c = fork(p, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] })
        spawned.push(c)
        return c
      },
    })
    await failureOf(s.run(
      'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 40000000) SELECT COUNT(*) FROM c',
      { timeoutMs: 300 },
    ))
    const pending = failureOf(s.run('SELECT 1'))
    // 轮等替代子进程真的启动（有界；不靠固定延时）。
    for (let i = 0; i < 500 && spawned.length < 2; i++) await new Promise((r) => setTimeout(r, 10))
    expect(spawned.length).toBeGreaterThanOrEqual(2)
    const closing = s.close()
    const f = await pending
    // 时序相关的两种结果都合法：close 先到 → usage「已关闭」；替代子进程先被 close 杀掉、
    // 查询撞上被杀的子进程 → internal「意外退出」。
    expect(['usage', 'internal']).toContain(f.kind)
    if (f.kind === 'usage') expect(f.message).toContain('数据库连接已关闭')
    await closing
    for (let i = 0; i < 100; i++) {
      if (spawned.every((c) => c.exitCode !== null || c.signalCode !== null)) break
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(spawned.length).toBeGreaterThanOrEqual(2)
    expect(spawned.every((c) => c.exitCode !== null || c.signalCode !== null)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('父进程收到 SIGINT/SIGTERM：子进程被清理，进程按默认语义退出', async () => {
    // Node 24 的默认信号终止**不跑** `exit` 监听器（实测），子进程组也收不到前台 SIGINT ——
    // 沙箱自己接管信号、走 close 清理后以 130/143 退出。
    // 子进程跑的是构建产物（`dist/query/sandbox-sqlite.js`，require 相对定位同款）：
    // 没 build 时跳过，而不是让这条用例失败。
    const { spawn } = await import('node:child_process')
    const { writeFileSync, existsSync } = await import('node:fs')
    const distSandbox = new URL('../../dist/query/sandbox-sqlite.js', import.meta.url).pathname
    // 只跑**当前构建**：没有 dist，或 dist 比源码旧（改了源码没 build），说明断言的不是
    // 这份代码 —— 跳过并把判据交给本地/CI 的「先 build 再测」流程，免得拿旧产物算绿/算红。
    const { statSync } = await import('node:fs')
    const srcNewest = Math.max(...['sandbox-sqlite.ts', 'sqlite-read-child.mjs', 'session.ts']
      .map((f) => statSync(new URL(`../../src/query/${f}`, import.meta.url).pathname).mtimeMs))
    if (!existsSync(distSandbox) || statSync(distSandbox).mtimeMs < srcNewest) return
    for (const [sig, want] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
      const srcPath = join(dir, `parent-${sig}.mjs`)
      // 同进程内多处 `process.on` 会累积 MaxListeners 警告，这里允许出现。
      writeFileSync(srcPath, `
process.setMaxListeners(0)
const { openSqliteSandbox } = await import(${JSON.stringify(distSandbox)})
const { createRequire } = await import('node:module')
const Req = createRequire(${JSON.stringify(new URL('../../package.json', import.meta.url).pathname)})
const D = Req('better-sqlite3')
const d = new D(${JSON.stringify(dbPath)}); d.exec('CREATE TABLE IF NOT EXISTS t(a)'); d.close()
const s = await openSqliteSandbox({ backend: 'sqlite', path: ${JSON.stringify(dbPath)}, readOnlyRetryMs: 1000, batchSize: 1000 })
// 钉住实例（同 tests/helpers/lock-holder.ts 的 GC 教训，2026-12-07）：模块顶层 const 不是
// 强引用，全量 GC 可回收实例并触发原生终结器——当前断言只看退出码不受影响，但将来若有断言
// 依赖「沙箱仍打开/仍持库」就会被回收时机左右。
globalThis.__qiyuSignalSandboxPin = s
void s.run('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c', { timeoutMs: 0 }).catch(() => {})
process.stdout.write('READY\\n')
setInterval(() => {}, 1000)
`)
      const parent = spawn(process.execPath, [srcPath], { stdio: ['ignore', 'pipe', 'pipe'], cwd: dir })
      try {
        await new Promise<void>((resolve, reject) => {
          let buf = ''
          const t = setTimeout(() => reject(new Error('子进程 10s 内未就绪')), 10_000)
          parent.stdout.on('data', (d) => {
            buf += String(d)
            if (buf.includes('READY')) { clearTimeout(t); resolve() }
          })
          let err = ''
          parent.stderr.on('data', (d) => { err += String(d) })
          parent.on('exit', (c) => { clearTimeout(t); reject(new Error(`父进程提前退出（code=${String(c)}）：${err.slice(0, 400)}`)) })
        })
        await new Promise((r) => setTimeout(r, 300))
        process.kill(parent.pid as number, sig)
        const { exitCode, signalCode } = await new Promise<{ exitCode: number | null; signalCode: string | null }>(
          (resolve) => parent.on('exit', (c, s) => resolve({ exitCode: c, signalCode: s })),
        )
        // `process.exit(130)` 在 POSIX 上仍是正常退出（code=130）；若信号先到达而被信号终止，
        // Naive 结论是 signalCode=SIGTERM/SIGINT —— 那说明没接管信号，必须失败。
        expect(exitCode, `${sig} exit code（signal=${String(signalCode)}）`).toBe(want)
      } finally {
        try { parent.kill('SIGKILL') } catch { /* 已退出 */ }
      }
    }
  })

  it('close 后不再接受查询', async () => {
    const s = await openSqliteSandbox(cfg())
    await s.close()
    const f = await failureOf(s.run('SELECT 1'))
    expect(f.kind).toBe('usage')
    expect(f.message).toContain('数据库连接已关闭')
    await s.close() // 幂等
  })
})
