// tests/store/postgres-store.test.ts —— C2-pg 写路径集成测试。
//
// 需要真实 PostgreSQL ≥16：设置 QIYU_TEST_PG_URL（例如
// `postgres://postgres:***@127.0.0.1:15432/postgres`）后运行；未设置时整组 skip。
// 每个用例在独立**数据库**中跑（写者咨询锁按数据库名加锁，schema 级隔离在分片并行时
// 仍会互相 store_locked），结束后 DROP DATABASE WITH (FORCE)。同一数据库同时只能有
// 一个 rw Store —— 这正是被验证的契约，所以每个用例在 afterEach 必须 close。
import { describe, it, expect, afterEach } from 'vitest'
import { createPostgresStore } from '../../src/store/postgres.js'
import type { Store, StoreConfig, WriteTx } from '../../src/store/types.js'

const PG_URL = process.env['QIYU_TEST_PG_URL']
const describePg = PG_URL === undefined ? describe.skip : describe

const PG_PACKAGE = 'pg'
async function pgClient(cs: string): Promise<{
  query(sql: string): Promise<{ rows: unknown[][] }>
  end(): Promise<void>
}> {
  const mod = await import(PG_PACKAGE) as { default?: { Client: new (cfg: unknown) => never }; Client?: new (cfg: unknown) => never }
  const Client = (mod.default as { Client: new (cfg: unknown) => never } | undefined)?.Client ?? mod.Client!
  const c = new Client({ connectionString: cs }) as unknown as {
    connect(): Promise<void>
    query(sql: string): Promise<{ rows: unknown[][] }>
    end(): Promise<void>
  }
  await c.connect()
  return c
}

let n = 0
const stores: Store[] = []
const databases: string[] = []

/**
 * 每个用例一个**独立数据库**（不是 schema）：写者咨询锁按数据库名加锁，同一数据库里的
 * 两个 schema 仍会互相 store_locked —— 测试分片并行跑时会假红（2026-12-04 实测 2/4 片）。
 * 需要 QIYU_TEST_PG_URL 的用户有 CREATEDB（CI 与本机容器都是超级用户）。
 */
async function setup(): Promise<{ cfg: StoreConfig; db: string }> {
  const db = `qiyu_t_${process.pid}_${++n}`.toLowerCase()
  const admin = await pgClient(PG_URL!)
  await admin.query(`CREATE DATABASE ${db}`)
  await admin.end()
  databases.push(db)
  const u = new URL(PG_URL!)
  u.pathname = '/' + db
  const cfg: StoreConfig = {
    backend: 'postgres', path: u.toString(), readOnlyRetryMs: 5000, batchSize: 1000,
  }
  return { cfg, db }
}

async function open(cfg: StoreConfig, mode: 'ro' | 'rw' = 'rw'): Promise<Store> {
  const s = await createPostgresStore(cfg, mode)
  stores.push(s)
  return s
}

afterEach(async () => {
  while (stores.length > 0) { try { await stores.pop()!.close() } catch { /* 忽略清理错误 */ } }
  while (databases.length > 0) {
    const db = databases.pop()!
    const admin = await pgClient(PG_URL!)
    try { await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`) } finally { await admin.end() }
  }
})

describePg('PostgreSQL Store 写路径', () => {
  it('init 幂等：建 25 张表、schema_version=10，再 init 不报错', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    const tables = await s.tables()
    expect(tables.length).toBe(25)
    expect(tables).toContain('schema_version')
    expect(tables).toContain('sessions')
    expect(await s.count('schema_version')).toBe(10)
    await s.init()
    expect(await s.count('schema_version')).toBe(10)
  })

  it('upsert / count / query 往返；同批重复主键后者胜', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    const n1 = await s.upsert('tags', [
      { id: 't1', name: '旧', color: '#000' },
      { id: 't1', name: '新', color: '#fff' },
      { id: 't2', name: '另一个', color: '#111' },
    ])
    expect(n1).toBe(2)
    expect(await s.count('tags')).toBe(2)
    const r = await s.query('SELECT "id","name" FROM "tags" ORDER BY "id"')
    expect(r.rows).toEqual([{ id: 't1', name: '新' }, { id: 't2', name: '另一个' }])
  })

  it('事务失败整体回滚', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    await expect(s.transaction(async (tx) => {
      await tx.upsert('tags', [{ id: 'x1', name: '写入', color: '#fff' }])
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await s.count('tags')).toBe(0)
  })

  it('query() 拒绝事务控制；PG 嵌套注释形态不得漏判（复评 2026-12-06 P1）', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    for (const sql of [
      'COMMIT', 'begin', '  /* x */ ROLLBACK',
      // PG 块注释**可嵌套**：第一个 */ 只是内层结束，外层闭合后才是 COMMIT。
      // 真实 PG 15 容器执行该串成功（复评实测）——闸门必须按嵌套语义判。
      '/* outer /* inner */ */ COMMIT',
    ]) {
      await expect(s.query(sql), sql).rejects.toMatchObject({ kind: 'usage' })
    }
    expect((await s.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }])
  })

  it('事务回调吞掉语句错误 → COMMIT 实为 ROLLBACK，transaction 必须拒绝', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    // 回调里 catch 掉一条会失败的 SQL 后继续返回：PG 的事务处于中止态，
    // COMMIT 返回的完成标记是 ROLLBACK（2026-12-04 实测）——不得静默成功。
    await expect(s.transaction(async (tx) => {
      try { await tx.delete('tags', 'no_such_column = ?', [1]) } catch { /* 吞掉 */ }
      return 'ok'
    })).rejects.toMatchObject({ kind: 'internal' })
    expect(await s.count('tags')).toBe(0)
  })

  it('迟到的事务续体在事务结束后被拒（不得变成自动提交写）', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    let late: WriteTx | undefined
    await s.transaction(async (tx) => {
      late = tx
      await tx.upsert('tags', [{ id: 'x1', name: 'a', color: '#fff' }])
    })
    await expect(late!.delete('tags', 'id = ?', ['x1'])).rejects.toMatchObject({ kind: 'internal' })
    expect(await s.count('tags')).toBe(1)
  })

  it('事务回调里未 await 的写操作 → 拒绝提交并回滚，迟到批次不落库（与 mysql 店同契约）', async () => {
    const { cfg } = await setup()
    // batchSize=1 → 三行拆成三批；不 await 时后续批次原本会越过 COMMIT 以自动提交落库。
    const s = await open({ ...cfg, batchSize: 1 })
    await s.init()
    const before = await s.count('schema_version')
    await expect(s.transaction(async (tx) => {
      void tx.upsert('schema_version', [{ version: 9101 }, { version: 9102 }, { version: 9103 }])
      return 'early'
    })).rejects.toMatchObject({ kind: 'internal' })
    // 迟到续体必须自拒：给本机容器一个网络往返的余量后，库内不得出现任何新行。
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(await s.count('schema_version')).toBe(before)
  })

  it('事务回调里经 Store 公共入口的 fire-and-forget 写同样被拒（CodeRabbit 2026-12-06）', async () => {
    const { cfg } = await setup()
    // 每个入口单独一个事务：组合在一起时任一守卫都能让断言通过，测不出另一个入口有没有计数。
    const s = await open({ ...cfg, batchSize: 1 })
    await s.init()
    const guard = { kind: 'internal', message: expect.stringContaining('未 await 的写操作') } as const
    // s.upsert：tags 无计数列 → 回调返回前第一批已下发（batchSize=1，共三批）。
    await expect(s.transaction(async () => {
      void s.upsert('tags', [
        { id: 'q1', name: 'a', color: '#111' },
        { id: 'q2', name: 'b', color: '#222' },
        { id: 'q3', name: 'c', color: '#333' },
      ])
      return 'early'
    })).rejects.toMatchObject(guard)
    // s.query：任意语句载体（读写不可分，统一按写计入）。
    await expect(s.transaction(async () => {
      void s.query("INSERT INTO \"tags\" (\"id\", \"name\", \"color\") VALUES ('q4', 'd', '#000')")
      return 'early'
    })).rejects.toMatchObject(guard)
    // s.delete：单语句同样计入。
    await expect(s.transaction(async () => {
      void s.delete('tags', 'id = ?', ['q1'])
      return 'early'
    })).rejects.toMatchObject(guard)
    // 迟到续体必须自拒：给本机容器一个网络往返的余量后，库内不得出现任何新行。
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(await s.count('tags')).toBe(0)
  })

  it('丢弃的 tx.delete（携 SQL 错误）不产生未处理拒绝，且提交被在途守卫拒绝', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    await expect(s.transaction(async (tx) => {
      await tx.upsert('tags', [{ id: 'w1', name: 'a', color: '#111' }])
      // 丢弃（不 await）且会因 SQL 错误而拒绝：若交回的是 async 包装的 adopting
      // Promise，这层拒绝就是 unhandledRejection —— vitest 会把整轮判失败，
      // 语句本身就是判据（CodeRabbit 2026-12-06 major）。
      void tx.delete('tags', 'no_such_column = ?', [1])
      return 'early'
    })).rejects.toMatchObject({ kind: 'internal', message: expect.stringContaining('未 await 的写操作') })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(await s.count('tags')).toBe(0)
  })

  it('COMMIT/ROLLBACK 收尾窗口内到达的延迟写被拒（CodeRabbit 2026-12-06）', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    // 用微任务门闩把「延迟续体」钉在收尾同步块之后、COMMIT/ROLLBACK 应答之前执行：
    // 它保留事务令牌与 ALS 上下文，若没有令牌 ended 判据，语句会排在 COMMIT/ROLLBACK
    // 之后按自动提交落库（实测 0ms 定时器做不到这种确定性 —— 往往在事务结束后才触发，
    // 命中的是「activeTx 已清空」的旧判据，变异不红）。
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
    const commitProbe = await runDelayed("INSERT INTO \"tags\" (\"id\", \"name\", \"color\") VALUES ('late1', 'x', '#000')", false)
    expect((commitProbe as { kind?: string }).kind).toBe('internal')
    const rollbackProbe = await runDelayed("INSERT INTO \"tags\" (\"id\", \"name\", \"color\") VALUES ('late2', 'x', '#000')", true)
    expect((rollbackProbe as { kind?: string }).kind).toBe('internal')
    const ids = (await s.query('SELECT "id" FROM "tags" ORDER BY "id"')).rows.map((r) => r['id'])
    expect(ids).toEqual(['ok1'])
  })

  it('ro Store 的会话默认只读：写语句被服务端拒绝', async () => {
    const { cfg } = await setup()
    const rw = await open(cfg)
    await rw.init()
    await rw.close()
    const ro = await open(cfg, 'ro')
    await expect(ro.query('DELETE FROM tags')).rejects.toBeTruthy()
    expect(await ro.count('tags')).toBe(0)
  })

  it('第二个 rw Store 立即 store_locked；ro Store 可打开', async () => {
    const { cfg } = await setup()
    const first = await open(cfg)
    await first.init()
    await expect(open(cfg)).rejects.toMatchObject({ kind: 'store_locked' })
    const ro = await open(cfg, 'ro')
    expect(await ro.tables()).toContain('tags')
  })

  it('非空他人 schema（有表无 schema_version）→ store_not_initialized，且不建任何 qiyu 表', async () => {
    const { cfg } = await setup()
    const admin = await pgClient(cfg.path)
    await admin.query('CREATE TABLE foreign_tbl (x int)')
    await admin.end()
    const s = await open(cfg)
    await expect(s.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    const check = await pgClient(cfg.path)
    const rows = (await check.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()")).rows
    expect(rows.map((r) => String((r as unknown as Record<string, unknown>)['table_name']))).toEqual(['foreign_tbl'])
    await check.end()
  })

  it('v10 自恢复的形态判据：同名 view → 停手点名；大小写变体 → 报出实际拼写（Codex recheck24 P2）', async () => {
    // ① 同名 view：旧实现按名字命中就当成「表在」，随后对 view 发 DROP TABLE/RENAME
    //    → 只得到「对象类型不对」的困惑报错。现在必须在任何 DDL 前停手并点名。
    {
      const { cfg } = await setup()
      const s = await open(cfg)
      await s.init()
      await s.close()
      const admin = await pgClient(cfg.path)
      await admin.query('CREATE VIEW "sync_gaps_v10" AS SELECT * FROM "sync_gaps"')
      await admin.query('DELETE FROM "schema_version" WHERE "version" = 10')
      await admin.end()
      const s2 = await open(cfg)
      await expect(s2.init()).rejects
        .toThrow(/同名但不是基表的对象 sync_gaps_v10（实际是 sync_gaps_v10，类型 VIEW）/)
      // view 原样还在（没有对它发 DROP/RENAME），版本没有推进
      const chk = await pgClient(cfg.path)
      const vt = (await chk.query(
        "SELECT table_type FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'sync_gaps_v10'",
      )).rows
      expect(vt.length).toBe(1)
      const sv = (await chk.query('SELECT MAX(version) AS v FROM "schema_version"')).rows
      expect(Number((sv[0] as unknown as Record<string, unknown>)['v'])).toBe(9)
      await chk.end()
    }
    // ② 大小写变体：PG 的带引号标识符按精确拼写比较 → `"sync_gaps"` 命不中 `SYNC_GAPS`，
    //    必须在任何 DDL 前停手并报出实际拼写（不像旧实现那样撞「表不存在」）。
    {
      const { cfg } = await setup()
      const s = await open(cfg)
      await s.init()
      await s.close()
      const admin = await pgClient(cfg.path)
      await admin.query('ALTER TABLE "sync_gaps" RENAME TO "SYNC_GAPS"')
      await admin.query('DELETE FROM "schema_version" WHERE "version" = 10')
      await admin.end()
      const s2 = await open(cfg)
      await expect(s2.init()).rejects.toThrow(/sync_gaps 实际拼作 SYNC_GAPS/)
    }
  })

  it('值归一：BIGINT/NUMERIC 字符串、BYTEA 0x、时间原始文本、NaN/Infinity 字符串', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    const r = await s.query(`SELECT 9223372036854775807::bigint AS b,
      1.5::numeric AS n, 'hi'::bytea AS byt, TIMESTAMPTZ '2026-10-13T10:00:00.123456+08:00' AS ts,
      'NaN'::float8 AS nan, 'Infinity'::float8 AS inf, 42::int4 AS i`)
    expect(r.rows[0]).toEqual({
      b: '9223372036854775807', n: '1.5', byt: '0x6869',
      ts: '2026-10-13 02:00:00.123456+00', nan: 'NaN', inf: 'Infinity', i: 42,
    })
  })

  it('连接失败的错误不包含密码', async () => {
    const { cfg } = await setup()
    const u = new URL(cfg.path)
    u.password = 'sentinel_pw_9f3a'
    u.port = '1' // 立即连接失败
    await expect(createPostgresStore({ ...cfg, path: u.toString() }, 'rw'))
      .rejects.toSatisfy((e: unknown) => {
        const err = e as Error & { hint?: string }
        return !err.message.includes('sentinel_pw_9f3a') && !err.hint?.includes('sentinel_pw_9f3a')
      })
  })
})