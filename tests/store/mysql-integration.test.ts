// tests/store/mysql-integration.test.ts —— C2-mysql 真容器集成（零七鱼请求）。
// 开关：QIYU_TEST_MYSQL_URL=mysql://user:pass@host:3306/db；未设置时整批 skip 并注明。
// 每个用例自建独立 database（随机后缀），跑完 DROP；口令/连接串不进 stdout。
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest'
// 每条用例都要建库 + `store init`（25 表 DDL）+ 数次 CLI 子进程。2026-12-05 本机实测
// （Docker Desktop VM、外部负载下）：init 15s、status 5.4s —— vitest 默认 5s 会把合法
// 集成用例按负载误报成超时。真容器用例一律给足预算，CI 上只会更快。
// afterAll 按库逐个 DROP（现在 18 条用例各建独立库），默认 10s 的 hookTimeout 在负载
// 高的机器上同样会被顶穿（recheck27 实测 Hook timed out in 10000ms，全部用例已通过）。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { storeCommand } from '../../src/commands/store.js'
import { syncCommand } from '../../src/commands/sync.js'
import { queryCommand } from '../../src/commands/query.js'
import { createMysqlStore } from '../../src/store/mysql.js'
import { openMysqlSandbox } from '../../src/query/sandbox-mysql.js'
import { dialectFor } from '../../src/query/dialect.js'
import { analyzeStatement } from '../../src/query/sandbox-mysql.js'
import type { Store } from '../../src/store/types.js'

const BASE_URL = process.env.QIYU_TEST_MYSQL_URL ?? ''
const HAS_MYSQL = BASE_URL.startsWith('mysql://')
let out = ''
let err = ''

/** 从 URL 构造一个独立 database（保留 userinfo/host/port）。 */
function dbUrl(suffix: string): string {
  const u = new URL(BASE_URL)
  u.pathname = '/' + suffix
  return u.toString()
}

function parse(url: string): Record<string, unknown> {
  try { return JSON.parse(out) as Record<string, unknown> } catch { throw new Error(`非 JSON 输出：${out.slice(0, 300)} (${err.slice(0, 100)})`) }
}

/** 用 mysql2 管理测试库（独立 admin 连接，不经 CLI）。 */
async function admin(databaseUrl = BASE_URL): Promise<{
  query(sql: string | { sql: string; values?: unknown[] }): Promise<unknown>
  end(): Promise<void>
}> {
  const mod = (await import('mysql2/promise')).default as {
    createConnection(opts: { uri: string; allowPublicKeyRetrieval?: boolean }): Promise<{
      query(sql: string | { sql: string; values?: unknown[] }): Promise<unknown>
      end(): Promise<void>
    }>
  }
  return mod.createConnection({ uri: databaseUrl, allowPublicKeyRetrieval: true })
}

describe.skipIf(!HAS_MYSQL)('MySQL 8.4 集成（QIYU_TEST_MYSQL_URL）', () => {
  let dbs: string[] = []
  const origWrite = process.stdout.write.bind(process.stdout)
  const origErr = process.stderr.write.bind(process.stderr)

  beforeAll(async () => {
    process.stdout.write = ((s: string | Uint8Array): boolean => { out += String(s); return true }) as typeof process.stdout.write
    process.stderr.write = ((s: string | Uint8Array): boolean => { err += String(s); return true }) as typeof process.stderr.write
  })
  afterAll(async () => {
    process.stdout.write = origWrite
    process.stderr.write = origErr
    const c = await admin()
    for (const db of dbs) {
      try { await c.query(`DROP DATABASE IF EXISTS \`${db}\``) } catch { /* 清理不掩盖 */ }
    }
    await c.end()
  })

  /** 新建独立库；返回连接串。 */
  async function fresh(): Promise<string> {
    const suffix = 'qiyu_t_' + randomBytes(6).toString('hex')
    dbs.push(suffix)
    const c = await admin()
    await c.query(`CREATE DATABASE \`${suffix}\``)
    await c.end()
    return dbUrl(suffix)
  }

  async function cmd(fn: () => Promise<number>): Promise<Record<string, unknown>> {
    out = ''; err = ''
    await fn()
    return parse(out)
  }

  it('store init / status / db tables：25 表、schema_version=10、password 不回显', async () => {
    const url = await fresh()
    const pwd = new URL(url).password
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    expect(out).not.toContain(pwd)
    const st = await cmd(() => storeCommand(['status', '--backend', 'mysql', '--db', url]))
    expect(st.ok).toBe(true)
    expect((st.data as Record<string, unknown>)['schema_version']).toBe(10)
    expect(((st.data as Record<string, unknown>)['tables'] as unknown[]).length).toBe(25)
    const tb = await cmd(() => import('../../src/commands/db.js').then((m) => m.dbCommand(['tables', '--backend', 'mysql', '--db', url])))
    expect(tb.ok).toBe(true)
    expect(((tb.data as Record<string, unknown>)['tables'] as unknown[]).length).toBeGreaterThan(0)
    expect(out).not.toContain(pwd)
  })

  it('upsert 收敛 / 事务原子（Store 契约）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const s: Store = await createMysqlStore({
      backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000,
    }, 'rw')
    try {
      const row = (version: number): Record<string, unknown> => ({ version })
      // init 已写入 v1..v10：9001/9002 是未使用的新键；同批重复键收敛后再与存量比较。
      const before = await s.count('schema_version')
      expect(await s.upsert('schema_version', [row(9001), row(9001), row(9002)])).toBe(2)
      expect(await s.count('schema_version')).toBe(before + 2)
      // 已存在的键不重复计（与 duckdb.test.ts 的同款语义）
      expect(await s.upsert('schema_version', [row(9001)])).toBe(0)
      await expect(s.transaction(async (tx) => {
        await tx.upsert('schema_version', [row(9003)])
        throw new Error('rollback probe')
      })).rejects.toThrow('rollback probe')
      expect(await s.count('schema_version')).toBe(before + 2)
    } finally { await s.close() }
  })

  it('他人库指纹：非空他库拒绝且不写', async () => {
    const url = await fresh()
    const c = await admin(url)
    await c.query('CREATE TABLE foreign_table (id INT)')
    await c.end()
    out = ''; err = ''
    const code = await storeCommand(['init', '--backend', 'mysql', '--db', url])
    expect(code).toBe(1)
    const o = parse(out)
    expect((o.error as Record<string, unknown>)['code']).toBe('store_not_initialized')
  })

  it('v10 重建被中断后重跑 init：非破坏性恢复（Codex recheck23 P2-3）', async () => {
    // MySQL 的 DDL 是**隐式提交**的：v10 重建迁移（建临时表 → 拷数据 → 删旧表 → 改名）
    // 被中途杀掉时，前面的 DDL 已经落库、回滚不回来。这里造出两个中断形态：
    //   ① 旧表已删、只剩临时表 —— 数据**只在**临时表里（重做会丢数据，只能改名收尾）；
    //   ② 旧表完好 + 残留临时表 —— 残留必须丢弃后重建（否则往残留里再灌一份）。
    // 两种形态都必须由 `store init` 自己恢复，**不需要删库重建**（旧实现的唯一出路）。
    for (const mode of ['only_temp', 'stale_temp'] as const) {
      const url = await fresh()
      expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url])))
        .toMatchObject({ ok: true })
      const c = await admin(url)
      await c.query({
        sql: 'INSERT INTO sync_gaps (dataset, range_start, range_end, reason, recorded_at, detail) VALUES (?, ?, ?, ?, ?, ?)',
        values: ['reports.overview', '0', '1', 'fetch_failed', '2026-01-01T00:00:00.000Z', '注入的缺口'],
      })
      if (mode === 'only_temp') {
        await c.query('RENAME TABLE sync_gaps TO sync_gaps_v10')
      } else {
        await c.query('CREATE TABLE sync_gaps_v10 AS SELECT * FROM sync_gaps')
      }
      await c.query('DELETE FROM schema_version WHERE version = 10')
      await c.end()

      // 重跑 init：必须自己认出处在哪一步并恢复。
      expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url])),
        `中断形态 ${mode} 必须能非破坏性恢复`).toMatchObject({ ok: true })
      const s: Store = await createMysqlStore({
        backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000,
      }, 'rw')
      try {
        expect(await s.count('sync_gaps'), `中断形态 ${mode}：缺口行必须一条不少`).toBe(1)
        const names = await s.tables()
        expect(names.includes('sync_gaps_v10'), `中断形态 ${mode}：临时表不得残留`).toBe(false)
        expect(names.includes('sync_gaps'), `中断形态 ${mode}：正式表必须在`).toBe(true)
      } finally { await s.close() }
    }
  })

  it('v10 自恢复的形态判据：同名 view / 大小写变体 → init 停手点名（Codex recheck24 P2）', async () => {
    // ① 同名 view：旧实现数 information_schema 的行数当「表在」，随后对 view 发 DROP TABLE
    //    → 只得到「对象类型不对」的困惑报错。现在必须在任何 DDL 前停手并点名。
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    await c.query('CREATE VIEW `sync_gaps_v10` AS SELECT * FROM `sync_gaps`')
    await c.query('DELETE FROM schema_version WHERE version = 10')
    await c.end()

    out = ''; err = ''
    expect(await storeCommand(['init', '--backend', 'mysql', '--db', url]), '同名 view 必须被拒').toBe(1)
    const env1 = parse(out).error as Record<string, unknown>
    expect(String(env1['message'] ?? ''))
      .toMatch(/同名但不是基表的对象 sync_gaps_v10（实际是 sync_gaps_v10，类型 VIEW）/)
    // Claude recheck28 P2-1：kind 必须是 store_not_initialized（不是 internal 兜底）；
    // P3-2：hint 里的重建命令必须带本次显式的 --backend（否则逐字执行会建出 duckdb 库）。
    expect(env1['code']).toBe('store_not_initialized')
    const hint1 = String(env1['hint'] ?? '')
    expect(hint1).toContain('这属于库状态问题，迁移已停手')
    expect(hint1).toContain("--backend mysql 建库")
    expect(hint1).toContain("--backend mysql 重新拉取")
    // 连接串库不得拿到文件型措辞（Claude recheck28 P2-2 的同族缺陷）
    expect(hint1).not.toContain('库文件')
    // view 原样还在（没有对它发 DROP/RENAME），版本没有推进
    const c2 = await admin(url)
    const vt = (await c2.query(
      "SELECT TABLE_TYPE AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'sync_gaps_v10'",
    )) as Array<Array<{ t: string }>>
    expect(vt[0]?.[0]?.t).toBe('VIEW')
    const sv = (await c2.query('SELECT MAX(version) AS v FROM schema_version')) as Array<Array<{ v: number }>>
    expect(Number(sv[0]?.[0]?.v)).toBe(9)
    await c2.end()

    // ② 大小写变体（lctn=0：带引号的精确名命不中它）→ 停手并报出实际拼写。
    const url2 = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url2]))).toMatchObject({ ok: true })
    const c3 = await admin(url2)
    await c3.query('RENAME TABLE `sync_gaps` TO `SYNC_GAPS`')
    await c3.query('DELETE FROM schema_version WHERE version = 10')
    await c3.end()
    out = ''; err = ''
    expect(await storeCommand(['init', '--backend', 'mysql', '--db', url2]), '大小写变体必须停手').toBe(1)
    const env2 = parse(out).error as Record<string, unknown>
    expect(String(env2['message'] ?? '')).toMatch(/sync_gaps 实际拼作 SYNC_GAPS/)
    expect(env2['code']).toBe('store_not_initialized')
    expect(String(env2['hint'] ?? '')).toContain('请先人工改名对齐（把 SYNC_GAPS 改成 sync_gaps）')
  })

  it('命令层的占名修法按库形态给措辞：连接串库不得拿到「备份旧库文件」（Claude recheck28 P2-2）', async () => {
    // 声明表被同名 view 顶掉时，`query --table` 的 hint 与迁移层必须同一族修法：
    // 先给人工处理该对象，再给**按库形态**的重建命令（此前四处命令出口一律写文件型措辞，
    // 对 mysql:// 连接串不成立 —— 没有本地文件可备份）。
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    await c.query('DROP TABLE `tickets`')
    await c.query('CREATE VIEW `tickets` AS SELECT 1 AS id')
    await c.end()
    out = ''; err = ''
    expect(await queryCommand(['--table', 'tickets', '--backend', 'mysql', '--db', url])).toBe(1)
    const env = parse(out).error as Record<string, unknown>
    expect(env['code']).toBe('store_not_initialized')
    const h = String(env['hint'] ?? '')
    expect(h).toContain('请先人工处理该对象（改名或删除）')
    expect(h).toContain('在服务端新建一个空库，再把 --db 换成新库的连接串跑')
    expect(h).toContain('把 <新连接串> 整段替换成新连接串')
    expect(h).toContain('--backend mysql 建库')
    expect(h, '连接串库里不得出现文件型措辞').not.toContain('库文件')
    expect(h, 'MySQL 没有 search_path 这层可选范围').not.toContain('search_path')
  })

  it('读沙箱：真查询 + 拒绝集（多语句/DDL/EXPLAIN ANALYZE/OUTFILE）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const s = await openMysqlSandbox({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000 })
    try {
      const r = await s.run('SELECT 1 AS n')
      expect(r.rows).toEqual([{ n: 1 }])
      for (const sql of ['SELECT 1; SELECT 2', 'EXPLAIN ANALYZE SELECT 1',
        "SELECT 1 /*! INTO OUTFILE '/tmp/x' */",
        'SELECT /*+ SET_VAR(max_execution_time=0) */ SLEEP(1)',
        "SELECT 1 INTO OUTFILE '/tmp/x'", 'DELETE FROM sessions']) {
        await expect(s.run(sql), sql).rejects.toMatchObject({ kind: 'usage' })
      }
      // 超时后连接仍可用（327=MAX_EXECUTION_TIME 由沙箱自动设置；这里用服务端 SLEEP）
      await expect(s.run('SELECT SLEEP(2)', { timeoutMs: 100 })).rejects.toMatchObject({ kind: 'query_timeout' })
      expect((await s.run('SELECT 1 AS n')).rows).toEqual([{ n: 1 }])
    } finally { await s.close() }
  })

  it('sync coverage / query --table / --custom-field（空库 10 月）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const cov = await cmd(() => syncCommand(['coverage', '--table', 'sessions', '--month', '2026-10',
      '--backend', 'mysql', '--db', url]))
    expect(cov.ok).toBe(true)
    expect((cov.data as Record<string, unknown>)['days_total']).toBe(31)
    expect((cov.data as Record<string, unknown>)['days_covered']).toBe(0)
    const q = await cmd(() => queryCommand(['--table', 'sessions', '--month', '2026-10',
      '--backend', 'mysql', '--db', url]))
    expect(q.ok).toBe(true)
    const cf = await cmd(() => queryCommand(['--custom-field', 'category', '--month', '2026-10',
      '--backend', 'mysql', '--db', url]))
    expect(cf.ok).toBe(true)
    expect((cf.data as Record<string, unknown>)['rows']).toEqual([])
  })

  it('custom-field 聚合（M19 回归钉）：无 description 的会话仍计 sessions、descriptions 无 NULL', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    const p = (v: unknown): string => JSON.stringify(v)
    const rows: Array<[string, string]> = [
      ['s1', p({ customFiled: [{ name: 'f', value: 'A', description: [{ text: 'A-alpha' }] }] })],
      // s2 同 code 但**没有** description：sessions 必须仍计它（旧 JSON_ARRAYAGG 形态不丢，
      // 但把 NULL 编进 descriptions 数组 —— 真库整月实测 637KB 全 null，见 dialect.ts）。
      ['s2', p({ customFiled: [{ name: 'f', value: 'A' }] })],
      ['s3', p({ customFiled: [{ name: 'f', value: 'B' }] })],
      ['s4', '{bad json'],
      // 对象形态（非数组）：JSON_TABLE 展开守卫必须挡掉，'BAD' 不得出现。
      ['s5', p({ customFiled: { entry: { name: 'f', value: 'BAD' } } })],
      // 与 s1 的 description 原文相同：DISTINCT 去重后只保留一份，sessions 不重复计。
      ['s6', p({ customFiled: [{ name: 'f', value: 'A', description: [{ text: 'A-alpha' }] }] })],
      // 显式 JSON null（Codex 2026-12-06 P2）：CAST 会给 'null' 字符串，必须映射回
      // SQL NULL —— descriptions 里不得出现 "null"。
      ['s7', p({ customFiled: [{ name: 'f', value: 'A', description: null }] })],
    ]
    for (const [sid, payload] of rows) {
      await c.query({ sql: 'INSERT INTO `sessions` (`session_id`, `payload`) VALUES (?, ?)', values: [sid, payload] })
    }
    await c.end()
    const s = await openMysqlSandbox({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000 })
    try {
      // 直接跑方言 SQL（与 query --custom-field 同一实现点），拿原始聚合行断言形状。
      const sql = dialectFor('mysql').customFieldAggSql([])
      const r = await s.run(sql, { params: ['f'] })
      expect(r.rows.map((x) => String(x.code))).toEqual(['A', 'B'])
      const [a, b] = r.rows as Array<Record<string, unknown>>
      expect(Number(a!.sessions)).toBe(4) // s1/s2/s6/s7 —— 含无 description 的 s2 与 JSON null 的 s7
      expect(Number(b!.sessions)).toBe(1)
      const da = a!.descriptions as unknown[]
      expect(Array.isArray(da)).toBe(true)
      expect(da.some((d) => d === null || d === undefined)).toBe(false)
      expect(da.map((d) => JSON.parse(String(d)))).toEqual([[{ text: 'A-alpha' }]])
      expect(b!.descriptions).toEqual([])
    } finally { await s.close() }
  })

  it('query() 拒绝事务控制；fire-and-forget 写操作被拒绝提交（CodeRabbit 2026-12-05）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    // batchSize=1 → 多批写；不 await 时后续批次原本会越过 COMMIT 以自动提交落库。
    const s: Store = await createMysqlStore({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1 }, 'rw')
    try {
      await expect(s.query('COMMIT')).rejects.toMatchObject({ kind: 'usage' })
      await expect(s.query('  /* x */ ROLLBACK')).rejects.toMatchObject({ kind: 'usage' })
      await expect(s.query('start transaction')).rejects.toMatchObject({ kind: 'usage' })
      // 复评 2026-12-06 P1 实测形态：MySQL 块注释不嵌套，COMMIT 在第一个 */ 之后执行 ——
      // 闸门必须按非嵌套语义判（旧实现按 PG 嵌套语义把它漏成注释内容）。
      await expect(s.query('/* outer /* inner */ COMMIT')).rejects.toMatchObject({ kind: 'usage' })
      // 注：store 直查整数文法是 LONGLONG → bigNumberStrings 下给 '1'；沙箱的 LIMIT
      // 包裹会把派生表物化成 INT → 数字 1。断言与形态无关。
      expect(Number((await s.query('SELECT 1 AS n')).rows[0]!['n'])).toBe(1)
      const before = await s.count('schema_version')
      await expect(s.transaction(async (tx) => {
        void tx.upsert('schema_version', [{ version: 9101 }, { version: 9102 }, { version: 9103 }])
        return 'early'
      })).rejects.toMatchObject({ kind: 'internal' })
      // 迟到续体必须自拒：给本机容器一个网络往返的余量后，库内不得出现任何新行。
      await new Promise((resolve) => setTimeout(resolve, 1000))
      expect(await s.count('schema_version')).toBe(before)
    } finally { await s.close() }
  })

  it('事务回调里经 Store 公共入口的 fire-and-forget 写同样被拒（CodeRabbit 2026-12-06）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const s: Store = await createMysqlStore({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1 }, 'rw')
    try {
      // 每个入口单独一个事务：组合在一起时任一守卫都能让断言通过，测不出另一个入口有没有计数。
      const guard = { kind: 'internal', message: expect.stringContaining('未 await 的写操作') } as const
      await expect(s.transaction(async () => {
        void s.upsert('tags', [
          { id: 'q1', name: 'a', color: '#111' },
          { id: 'q2', name: 'b', color: '#222' },
          { id: 'q3', name: 'c', color: '#333' },
        ])
        return 'early'
      })).rejects.toMatchObject(guard)
      await expect(s.transaction(async () => {
        void s.query("INSERT INTO `tags` (`id`, `name`, `color`) VALUES ('q4', 'd', '#000')")
        return 'early'
      })).rejects.toMatchObject(guard)
      await expect(s.transaction(async () => {
        void s.delete('tags', 'id = ?', ['q1'])
        return 'early'
      })).rejects.toMatchObject(guard)
      // 迟到续体必须自拒：给本机容器一个网络往返的余量后，库内不得出现任何新行。
      await new Promise((resolve) => setTimeout(resolve, 1000))
      expect(await s.count('tags')).toBe(0)
    } finally { await s.close() }
  })

  it('丢弃的 tx.delete（携 SQL 错误）不产生未处理拒绝，且提交被在途守卫拒绝', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const s: Store = await createMysqlStore({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    try {
      await expect(s.transaction(async (tx) => {
        await tx.upsert('tags', [{ id: 'w1', name: 'a', color: '#111' }])
        // 丢弃（不 await）且会因 SQL 错误而拒绝：若交回的是 async 包装的 adopting
        // Promise，这层拒绝就是 unhandledRejection —— vitest 会把整轮判失败。
        void tx.delete('tags', 'no_such_column = ?', [1])
        return 'early'
      })).rejects.toMatchObject({ kind: 'internal', message: expect.stringContaining('未 await 的写操作') })
      await new Promise((resolve) => setTimeout(resolve, 1000))
      expect(await s.count('tags')).toBe(0)
    } finally { await s.close() }
  })

  it('COMMIT/ROLLBACK 收尾窗口内到达的延迟写被拒（CodeRabbit 2026-12-06）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const s: Store = await createMysqlStore({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    try {
      // 用微任务门闩把「延迟续体」钉在收尾同步块之后、COMMIT/ROLLBACK 应答之前执行：
      // 它保留事务令牌与 ALS 上下文，若没有令牌 ended 判据，语句会排在 COMMIT/ROLLBACK
      // 之后按自动提交落库（实测 0ms 定时器做不到这种确定性）。
      const runDelayed = async (sql: string, fail: boolean): Promise<unknown> => {
        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        let probe!: Promise<unknown>
        try {
          await s.transaction(async () => {
            if (!fail) await s.upsert('tags', [{ id: 'ok1', name: 'y', color: '#111' }])
            // probe 必须在事务回调**内部**创建：只有这样它才继承 ALS 令牌上下文，
            // 收尾窗口内恢复时才走「in-tx」判据（建在外面拿到的是无上下文，被并发
            // 判据 concurrentError 拦截，测不出窗口守卫）。
            probe = (async () => { await gate; return await s.query(sql) })()
              .then(() => 'landed' as const, (e: unknown) => e)
            queueMicrotask(() => release())
            if (fail) throw new Error('boom')
            return 'done'
          })
        } catch { /* fail 分支的 boom 由调用方预期 */ }
        return await probe
      }
      const commitProbe = await runDelayed("INSERT INTO `tags` (`id`, `name`, `color`) VALUES ('late1', 'x', '#000')", false)
      expect((commitProbe as { kind?: string }).kind).toBe('internal')
      const rollbackProbe = await runDelayed("INSERT INTO `tags` (`id`, `name`, `color`) VALUES ('late2', 'x', '#000')", true)
      expect((rollbackProbe as { kind?: string }).kind).toBe('internal')
      const ids = (await s.query('SELECT `id` FROM `tags` ORDER BY `id`')).rows.map((r) => r['id'])
      expect(ids).toEqual(['ok1'])
    } finally { await s.close() }
  })

  it('表排序规则为二进制 NO PAD：A 与 a 是不同主键（CodeRabbit 2026-12-05）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    await c.query({ sql: 'INSERT INTO `sessions` (`session_id`) VALUES (?)', values: ['A'] })
    await c.query({ sql: 'INSERT INTO `sessions` (`session_id`) VALUES (?)', values: ['a'] })
    await c.end()
    const s: Store = await createMysqlStore({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    try { expect(await s.count('sessions')).toBe(2) } finally { await s.close() }
  })

  it('GROUP_CONCAT 边界截断必须响亮报错，不静默少元素（Codex 2026-12-06 P2）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    const rows = [
      ['s1', JSON.stringify({ customFiled: [{ name: 'f', value: 'A', description: [{ text: '1' }] }] })],
      ['s2', JSON.stringify({ customFiled: [{ name: 'f', value: 'A', description: [{ text: '2' }] }] })],
      ['s3', JSON.stringify({ customFiled: [{ name: 'f', value: 'A', description: [{ text: '3' }] }] })],
    ]
    for (const [sid, payload] of rows) {
      await c.query({ sql: 'INSERT INTO `sessions` (`session_id`, `payload`) VALUES (?, ?)', values: [sid, payload] })
    }
    // 方言 SQL 用双引号标识符：管理连接必须与 CLI 会话同款 sql_mode
    await c.query("SET SESSION sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')")
    // 阳性对照（复评 2026-12-06 P1）：仅大小写不同的合法 description ——
    // COUNT(DISTINCT t.d) 会按连接 ci 排序规则把 x/X 合成一个、哨兵误报截断；
    // d_count 必须与 GROUP_CONCAT 的 JSON_QUOTE（binary）同一判据。
    const c2 = await admin(url)
    await c2.query("SET SESSION sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')")
    for (const [sid, text] of [['x1', 'x'], ['x2', 'X']] as const) {
      await c2.query({ sql: 'INSERT INTO `sessions` (`session_id`, `payload`) VALUES (?, ?)', values: [sid, JSON.stringify({ customFiled: [{ name: 'g', value: 'C', description: [{ text }] }] })] })
    }
    const [okRows] = await c2.query({ sql: dialectFor('mysql').customFieldAggSql([]), values: ['g'] }) as unknown as [Array<Record<string, unknown>>]
    expect((okRows[0]!.descriptions as unknown[]).map((d) => JSON.parse(String(d)))).toEqual([{ text: 'X' }, { text: 'x' }].map((x) => [x]).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)))
    await c2.end()
    // 把 max_len 压到元素边界以下（沙箱会话是 16 MiB，这里直接管理连接制造截断）
    await c.query('SET SESSION group_concat_max_len = 7')
    await expect(c.query({
      sql: dialectFor('mysql').customFieldAggSql([]), values: ['f'],
    })).rejects.toThrow(/Invalid JSON text/)
    await c.end()
  })

  it('init 不再把 MySQL URI 当文件路径（cwd 不得出现 mysql: 目录；Codex 2026-12-06 P1）', async () => {
    const url = await fresh()
    const { mkdtempSync, readdirSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'qiyu-cwd-'))
    const prev = process.cwd()
    process.chdir(dir)
    try {
      expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
      expect(readdirSync(dir)).toEqual([])
    } finally {
      process.chdir(prev)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('读沙箱：重名列的 JOIN 不再被派生表包装弄坏（Codex recheck27 F5）', async () => {
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    await c.query('CREATE TABLE j1 (id INT, v VARCHAR(8))')
    await c.query('CREATE TABLE j2 (id INT, w VARCHAR(8))')
    await c.query("INSERT INTO j1 VALUES (1,'a')")
    await c.query("INSERT INTO j2 VALUES (1,'b'),(2,'c'),(3,'d')")
    await c.end()
    const s = await openMysqlSandbox({ backend: 'mysql', path: url, readOnlyRetryMs: 30000, batchSize: 1000 })
    try {
      // 这条 SQL 在 MySQL 服务端本身合法（顶层 SELECT 允许重名列）；此前被
      // `SELECT * FROM (…) AS qiyu_sub LIMIT n+1` 的派生表包装打成 ER_DUP_FIELDNAME(1060)
      // → 落 internal。现在被包装弄坏时退回不包装执行。
      const r = await s.run('SELECT * FROM j1 JOIN j2 ON j1.id = j2.id')
      expect(r.rows.length).toBe(1)
      expect(r.columns).toEqual(['id', 'v', 'id:1', 'w'])
      // 不包装路径的读取必须**有界**（CodeRabbit recheck27 delta major）：此前用 promise
      // 的整块缓冲，结果集大小只受 SQL 自身 LIMIT 约束（这条 SQL 没有），大 JOIN 会打爆
      // 内存。现在走行流只取 limit+1 行 —— 截断如实上报，行数按 limit 收口。
      const big = await s.run('SELECT * FROM j1, j2', { limit: 2 })
      expect(big.columns).toEqual(['id', 'v', 'id:1', 'w'])
      expect(big.rows.length).toBe(2)
      expect(big.truncated).toBe(true)
      // 结果装得下时不截断（同一路径的另一半）
      const all = await s.run('SELECT * FROM j1, j2', { limit: 10 })
      expect(all.rows.length).toBe(3)
      expect(all.truncated).toBe(false)
      // 截断会关断已超限的连接（让剩余传输不再挡路）：会话必须能自动重连继续用
      const after = await s.run('SELECT 1 AS x')
      expect(after.rows).toEqual([{ x: 1 }])
      // 用户自己写的派生表重名列仍是 SQL 写法错误 → usage（不是 internal）
      await expect(s.run('SELECT * FROM (SELECT 1 AS a, 2 AS a) x')).rejects.toMatchObject({ kind: 'usage' })
    } finally { await s.close() }
  })

  it('schema_version 基表 + SCHEMA_VERSION view 并存：MySQL 的 utf8mb3_bin 排序下仍以精确表为准（Codex recheck27 F2/F6）', async (ctx) => {
    // 只在 lower_case_table_names=0（大小写敏感比较，Linux 默认）的服务器上成立：
    // lctn=1/2 时服务端按不敏感比较判重名，`SCHEMA_VERSION` view 与既有 `schema_version`
    // 基表冲突，CREATE VIEW 直接失败 —— 先探明再决定跑不跑（CodeRabbit recheck27 复审）。
    const probe = await admin()
    const [lrows] = await probe.query('SELECT @@lower_case_table_names AS v') as [Array<{ v: unknown }>, unknown]
    await probe.end()
    if (Number(lrows[0]?.v) !== 0) {
      // 用 `return` 兜底（Codex recheck27 复评 P3-A）：d.ts 的 `skip(note): never` 注明会抛
      // 异常，正常路径本来就中断；这里的 return 是防御性写法 —— 同一声明还有
      // `skip(condition, note): void` 重载，condition 为 false 时**正常返回**，将来谁把写法
      // 简化成 `ctx.skip(v !== 0, note)` 再删掉 return 才会漏。
      return ctx.skip(`lower_case_table_names=${String(lrows[0]?.v)}（大小写不敏感比较）：`
        + 'SCHEMA_VERSION view 与 schema_version 基表按服务端口径同名冲突，CREATE VIEW 无法建立，本用例跳过')
    }
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    await c.query('CREATE VIEW `SCHEMA_VERSION` AS SELECT 1 AS version')
    await c.end()
    const st = await cmd(() => storeCommand(['status', '--backend', 'mysql', '--db', url]))
    expect(st.ok, `status 不得被同名变体 view 判成非 CLI 库：${out.slice(0, 300)}`).toBe(true)
    expect((st.data as Record<string, unknown>)['schema_version']).toBe(10)
    const re = await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))
    expect(re.ok, '同名变体 view 不得把一个合法库拒成他人库').toBe(true)
  })

  it('同名 view 占住声明表名 → init 必须拒绝并点名，不得被 CREATE TABLE IF NOT EXISTS 静默跳过（recheck27 复审 P3-2）', async () => {
    // 2026-12-21 真 MySQL 8.4 实测：view 占名后 `CREATE TABLE IF NOT EXISTS` 返回成功、表没建。
    // 先把库完整 init，再把版本退回 v5 并用同名 view 换掉 `tickets`（v6 要建它）。
    const url = await fresh()
    expect(await cmd(() => storeCommand(['init', '--backend', 'mysql', '--db', url]))).toMatchObject({ ok: true })
    const c = await admin(url)
    await c.query('DELETE FROM `schema_version` WHERE `version` > 5')
    await c.query('DROP TABLE `tickets`')
    await c.query('CREATE VIEW `tickets` AS SELECT 1 AS id')
    await c.end()
    out = ''; err = ''
    const code = await storeCommand(['init', '--backend', 'mysql', '--db', url])
    expect(code, `迁移不得静默成功：${out.slice(0, 300)}`).toBe(1)
    const re = parse(out)
    expect(re.ok).toBe(false)
    expect(JSON.stringify(re)).toContain('迁移无法建表 tickets')
    // kind 必须分类到库状态问题（Claude recheck27 P2）：裸 Error 会落 internal 兜底，
    // 报文被包一层、hint 变成文件型的「备份该文件 / 换 --db 路径」—— 对 MySQL 连接串不成立。
    expect((re.error as Record<string, unknown>)['code'],
      'kind 必须是 store_not_initialized，不能落 internal').toBe('store_not_initialized')
  })

  it('读沙箱词法纯函数（本文件也跑一遍，不依赖容器）', () => {
    expect(() => analyzeStatement('SELECT 1')).not.toThrow()
    expect(() => analyzeStatement('SELECT 1; SELECT 2')).toThrow()
  })
})
