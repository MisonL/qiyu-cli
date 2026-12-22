// tests/store/postgres-store.test.ts —— C2-pg 写路径集成测试。
//
// 需要真实 PostgreSQL ≥16：设置 QIYU_TEST_PG_URL（例如
// `postgres://postgres:***@127.0.0.1:15432/postgres`）后运行；未设置时整组 skip。
// 每个用例在独立**数据库**中跑（写者咨询锁按数据库名加锁，schema 级隔离在分片并行时
// 仍会互相 store_locked），结束后 DROP DATABASE WITH (FORCE)。同一数据库同时只能有
// 一个 rw Store —— 这正是被验证的契约，所以每个用例在 afterEach 必须 close。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createPostgresStore } from '../../src/store/postgres.js'
import { exitCodeOf } from '../helpers/cli-exit.js'
import type { Store, StoreConfig, WriteTx } from '../../src/store/types.js'

// 每条用例建独立数据库 + `store init`（25 表迁移）+ 若干净库若干次 ACL 探测；外部负载下
// 单条可超默认 5s（recheck27 合并批实测 10 条 5s 超时，单文件跑同批 20/20 全过）。与同批
// 其它真容器用例同口径显式放宽；afterEach 的逐个 DROP 同样按 hookTimeout 放宽。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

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
      const e1 = await s2.init().then(() => {
        throw new Error('init 必须拒绝：同名 view 占住 sync_gaps_v10')
      }, (e: unknown) => e)
      expect(String((e1 as Error).message))
        .toMatch(/同名但不是基表的对象 sync_gaps_v10（实际是 sync_gaps_v10，类型 VIEW）/)
      // kind 必须挂库状态类（Claude recheck28 P2-1）：裸 Error 会落 thrownToExit 的
      // internal 兜底 + 文件型 hint，与 errors.md 承诺的 store_not_initialized 成因相反。
      expect((e1 as { kind?: string }).kind).toBe('store_not_initialized')
      expect(String((e1 as { hint?: string }).hint ?? ''))
        .toContain("qiyu store init --db '<新连接串>' 建库、qiyu sync run --db '<新连接串>' 重新拉取")
      // 连接串库不得拿到文件型措辞（Claude recheck28 P2-2 的同族缺陷）
      expect(String((e1 as { hint?: string }).hint ?? '')).not.toContain('库文件')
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
      const e2 = await s2.init().then(() => {
        throw new Error('init 必须拒绝：大小写变体占住 sync_gaps')
      }, (e: unknown) => e)
      expect(String((e2 as Error).message)).toMatch(/sync_gaps 实际拼作 SYNC_GAPS/)
      expect((e2 as { kind?: string }).kind).toBe('store_not_initialized')
    }
  })

  it('search_path 多 schema：迁移不得打到别的 schema 的同名表（Codex recheck25 P1）', async () => {
    // PG 的未限定名按**整条 search_path** 解析，而目录查询只查 current_schema()：
    // search_path = "qiyu,public" 时，旧实现的迁移会把 public 里的同名表拷走并 DROP 掉
    // （实测：用户自己的表被静默删除、数据被拷进本 CLI 的表、init 仍报 ok:true）。
    // 现在会话 search_path 钉到 current_schema()：未限定名只可能命中自己的对象。
    const db = `qiyu_t_${process.pid}_${++n}`.toLowerCase()
    const admin = await pgClient(PG_URL!)
    await admin.query(`CREATE DATABASE ${db}`)
    await admin.end()
    databases.push(db)
    const u = new URL(PG_URL!)
    u.pathname = '/' + db
    u.searchParams.set('options', '-c search_path=qiyu,public')
    const cfg: StoreConfig = {
      backend: 'postgres', path: u.toString(), readOnlyRetryMs: 5000, batchSize: 1000,
    }
    const setup2 = await pgClient(u.toString())
    await setup2.query('CREATE SCHEMA qiyu')
    await setup2.query(`CREATE TABLE public.sync_gaps (dataset text, range_start text, range_end text,
      reason text, recorded_at text, detail text)`)
    await setup2.query(`INSERT INTO public.sync_gaps VALUES ('user.data','0','1','kept',
      '2026-01-01T00:00:00.000Z','用户自己的表')`)
    await setup2.end()

    // 第一次 init：CLI 的表建在 qiyu（search_path 的第一个存在的 schema）。
    const s = await open(cfg)
    await s.init()
    await s.close()
    const placed = await pgClient(u.toString())
    const where = (await placed.query(
      "SELECT table_schema FROM information_schema.tables WHERE table_name = 'sync_gaps' ORDER BY table_schema",
    )).rows
    expect(where.map((r) => (r as unknown as Record<string, unknown>)['table_schema']))
      .toEqual(['public', 'qiyu'])
    await placed.end()

    // 造 v10 重放的前置：qiyu.sync_gaps 没了（CLI 的表被手工删过），版本退回 9；
    // public.sync_gaps 仍在 —— 旧实现会把它拷走并删掉。
    const edit = await pgClient(u.toString())
    await edit.query('DROP TABLE qiyu.sync_gaps')
    await edit.query('DELETE FROM qiyu.schema_version WHERE version = 10')
    await edit.end()

    const s2 = await open(cfg)
    const eAbsent = await s2.init().then(() => {
      throw new Error('init 必须拒绝：qiyu.sync_gaps 不存在')
    }, (e: unknown) => e)
    expect(String((eAbsent as Error).message)).toMatch(/既没有 sync_gaps 也没有 sync_gaps_v10/)
    expect((eAbsent as { kind?: string }).kind).toBe('store_not_initialized')
    // 用户的表必须原样还在（不被拷走、不被删）
    const chk = await pgClient(u.toString())
    const rows = (await chk.query('SELECT dataset, detail FROM public.sync_gaps')).rows
    expect(rows.length, '用户自己的表不得被迁移动过').toBe(1)
    expect(rows[0]).toEqual({ dataset: 'user.data', detail: '用户自己的表' })
    await chk.end()
  })

  it('未限定名不得落到别的 schema：CLI 的表缺失时报错，不得静默读另一个 schema 的同名表（Codex recheck25 P1）', async () => {
    // search_path = "qiyu,public" 时，PG 的未限定名会**逐个 schema 往后找**。
    // 旧行为：qiyu.tags 缺失 → `SELECT COUNT(*) FROM "tags"` 命中 public.tags ——
    // 另一个 schema 的数据被当成 CLI 自己的表读走（静默错数据）。现在会话 search_path
    // 钉到 current_schema()，解析范围与目录范围一致 → 缺表就如实报错。
    const db = `qiyu_t_${process.pid}_${++n}`.toLowerCase()
    const admin = await pgClient(PG_URL!)
    await admin.query(`CREATE DATABASE ${db}`)
    await admin.end()
    databases.push(db)
    const u = new URL(PG_URL!)
    u.pathname = '/' + db
    u.searchParams.set('options', '-c search_path=qiyu,public')
    const cfg: StoreConfig = {
      backend: 'postgres', path: u.toString(), readOnlyRetryMs: 5000, batchSize: 1000,
    }
    const setup2 = await pgClient(u.toString())
    await setup2.query('CREATE SCHEMA qiyu')
    await setup2.end()
    const s = await open(cfg)
    await s.init()
    await s.close()
    const edit = await pgClient(u.toString())
    await edit.query('DROP TABLE qiyu.tags')
    await edit.query('CREATE TABLE public.tags (id text)')
    await edit.query(`INSERT INTO public.tags VALUES ('别人的标签')`)
    await edit.end()

    const s2 = await open(cfg)
    // 缺表必须报错（不得读到 public.tags 的 1 行）
    await expect(s2.count('tags')).rejects.toThrow(/tags/)
  })

  it('同名外部表（foreign table）→ 迁移停手点名类型，不发 DROP（Codex recheck25 P1）', async () => {    // PG 的 information_schema.tables 里外部表的 table_type 是 'FOREIGN'；目录查询此前按
    // ('BASE TABLE','VIEW') 过滤 → 探针看不见它 → 迁移对它发 DROP TABLE 只会得到
    // 「"sync_gaps" is not a table」（PG 要求 DROP FOREIGN TABLE）的困惑报错。
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    await s.close()
    const admin = await pgClient(cfg.path)
    await admin.query('CREATE EXTENSION IF NOT EXISTS postgres_fdw')
    await admin.query('CREATE SERVER qiyu_fdw FOREIGN DATA WRAPPER postgres_fdw')
    await admin.query('DROP TABLE "sync_gaps"')
    await admin.query(`CREATE FOREIGN TABLE "sync_gaps" (dataset text, range_start text, range_end text,
      reason text, recorded_at text, detail text) SERVER qiyu_fdw`)
    await admin.query('DELETE FROM "schema_version" WHERE "version" = 10')
    await admin.end()
    const s2 = await open(cfg)
    await expect(s2.init()).rejects
      .toThrow(/同名但不是基表的对象 sync_gaps（实际是 sync_gaps，类型 FOREIGN）/)
    // 外部表必须还在（没有对它发 DROP）
    const chk = await pgClient(cfg.path)
    const t = (await chk.query(
      "SELECT table_type FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'sync_gaps'",
    )).rows
    expect(t[0]).toEqual({ table_type: 'FOREIGN' })
    await chk.end()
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
describePg('PostgreSQL 对象清单补物化视图（Codex recheck27 独立评审 F4）', () => {
  it('同名物化视图占声明表位：迁移建表不得被 CREATE TABLE IF NOT EXISTS 静默跳过', async () => {
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    await s.close()
    const admin = await pgClient(cfg.path)
    // 回到 v5（v6 要建 tickets），把 tickets 换成同名物化视图
    await admin.query('DELETE FROM "schema_version" WHERE "version" > 5')
    await admin.query('DROP TABLE "tickets"')
    await admin.query('CREATE MATERIALIZED VIEW "tickets" AS SELECT 1 AS id')
    await admin.end()
    const s2 = await open(cfg)
    const err = await s2.init().then(
      () => { throw new Error('init 必须拒绝：同名物化视图占名') },
      (e: unknown) => e,
    )
    expect(String((err as Error).message)).toMatch(/迁移无法建表 tickets/)
    // kind 必须是库状态类（与「他人库」同档、退出码 1）：裸 Error 会落 thrownToExit 的
    // internal 兜底，报文被包成「存储操作失败（底层：…）」（recheck27 复评 P3；
    // skill 的 errors.md 现在承诺了这条成因，文档与实况必须一致）。
    expect((err as { kind?: string }).kind).toBe('store_not_initialized')
    expect(exitCodeOf(err)).toBe(1)
    // tickets 还是物化视图（没有被换成空表冒充）；版本没有推进到 6
    const chk = await pgClient(cfg.path)
    const t = (await chk.query(
      "SELECT c.relkind::text AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
      + "WHERE n.nspname = current_schema() AND c.relname = 'tickets'",
    )).rows
    expect(t[0]).toEqual({ k: 'm' })
    const v = (await chk.query('SELECT MAX(version) AS v FROM "schema_version"')).rows
    expect(Number((v[0] as unknown as Record<string, unknown>)['v'])).toBe(5)
    await chk.end()
  })
})

describePg('PG 占名对象不止 information_schema 那几类（Claude recheck28 P3-3）', () => {
  // 真机实测（本容器 PG 16，2026-12-22 逐个跑过）：名字被**序列 / 索引 / 分区索引 / 复合类型**
  // 占住时 `CREATE TABLE IF NOT EXISTS tickets` 只回一条
  // `NOTICE: relation "tickets" already exists, skipping` 就成功返回，pg_class 里的 relkind
  // 仍是 S / i / I / c（表没建出来）。而 `information_schema.tables` 对这四类**零行**
  // （分区索引那条实测 count=0）—— 旧的对象清单看不见它，`store init` 报 ok、后续 upsert 才炸。
  const OCCUPIERS: Array<{ label: string; type: string; relkind: string; ddl: string[] }> = [
    { label: '序列', type: 'SEQUENCE', relkind: 'S', ddl: ['CREATE SEQUENCE "tickets"'] },
    {
      label: '索引',
      type: 'INDEX',
      relkind: 'i',
      ddl: ['CREATE TABLE "idx_host" (id int)', 'CREATE INDEX "tickets" ON "idx_host" (id)'],
    },
    {
      label: '分区索引',
      type: 'PARTITIONED INDEX',
      relkind: 'I',
      ddl: ['CREATE TABLE "part_host" (a int) PARTITION BY RANGE (a)',
        'CREATE INDEX "tickets" ON ONLY "part_host" (a)'],
    },
    { label: '复合类型', type: 'COMPOSITE TYPE', relkind: 'c', ddl: ['CREATE TYPE "tickets" AS (x int)'] },
  ]
  for (const o of OCCUPIERS) {
    it(`${o.label}占声明表名：迁移必须停手点名，且对象清单不因此多报一张表`, async () => {
      const { cfg } = await setup()
      const s = await open(cfg)
      await s.init()
      await s.close()
      const admin = await pgClient(cfg.path)
      await admin.query('DELETE FROM "schema_version" WHERE "version" > 5')
      await admin.query('DROP TABLE "tickets"')
      for (const d of o.ddl) await admin.query(d)
      // 缺陷的前提也要钉住：旧清单确实看不见这个占名对象（不是修辞）
      const blind = (await admin.query(
        'SELECT count(*) AS c FROM information_schema.tables '
        + "WHERE table_schema = current_schema() AND table_name = 'tickets'",
      )).rows
      expect(Number((blind[0] as unknown as Record<string, unknown>)['c']),
        `information_schema 看得见 ${o.label}，本用例不再是回归样本`).toBe(0)
      await admin.end()

      const s2 = await open(cfg)
      const err = await s2.init().then(
        () => { throw new Error(`init 必须拒绝：${o.label}占名`) },
        (e: unknown) => e,
      )
      expect(String((err as Error).message)).toMatch(/迁移无法建表 tickets/)
      expect(String((err as Error).message), '要点名占名对象的类型').toContain(`类型 ${o.type}`)
      expect((err as { kind?: string }).kind).toBe('store_not_initialized')
      expect(exitCodeOf(err)).toBe(1)

      // 占名对象原样还在（没被换成空表冒充），版本没推进到 6
      const chk = await pgClient(cfg.path)
      const k = (await chk.query(
        'SELECT c.relkind::text AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
        + "WHERE n.nspname = current_schema() AND c.relname = 'tickets'",
      )).rows
      expect(k[0]).toEqual({ k: o.relkind })
      const v = (await chk.query('SELECT MAX(version) AS v FROM "schema_version"')).rows
      expect(Number((v[0] as unknown as Record<string, unknown>)['v'])).toBe(5)
      await chk.end()

      // ⚠️ 反向钉住分岔：迁移清单**不外溢**到 `tables()` —— 真库里普遍有别人建的索引与序列，
      // 把它们算进「库中已有的表」会把正常库判成他人库、把合法空库判成非空（过严判据）。
      const names = await s2.tables()
      expect(names, 'tables() 不得把迁移专用的占名对象算成表').not.toContain('tickets')
    })
  }

  it('判据边界 = 被钉住的 current_schema：另一个 schema 的同名序列不算占名', async () => {
    // CR delta 复评质疑「`PG_RELATION_CLAIMS_SQL` 是否限定到目标 schema」—— 质疑本身不成立
    // （SQL 写的是 `nspname = current_schema()`，而 `pinPostgresSearchPath` 把会话
    // `search_path` 钉成 `current_schema()`，两者同一个范围），但边界要落成用例才不会被
    // 下一次「顺手改成不限 schema」悄悄放大：不限的话，别处（如审计 schema）放的同名序列
    // 会让一次合法升级被判停手 —— 过严判据。
    const { cfg } = await setup()
    const s = await open(cfg)
    await s.init()
    await s.close()
    const admin = await pgClient(cfg.path)
    await admin.query('DELETE FROM "schema_version" WHERE "version" > 5')
    await admin.query('DROP TABLE "tickets"')
    await admin.query('CREATE SCHEMA other_r28')
    await admin.query('CREATE SEQUENCE other_r28."tickets"')
    await admin.end()
    const s2 = await open(cfg)
    await s2.init()   // 必须成功：占名判据看不见别的 schema，也不该看见
    const chk = await pgClient(cfg.path)
    const v = (await chk.query('SELECT MAX(version) AS v FROM "schema_version"')).rows
    expect(Number((v[0] as unknown as Record<string, unknown>)['v']), '升级必须推进过 v5')
      .toBeGreaterThan(5)
    const own = (await chk.query(
      'SELECT c.relkind::text AS k FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
      + "WHERE n.nspname = current_schema() AND c.relname = 'tickets'",
    )).rows
    expect(own[0], 'tickets 必须建在会话 schema 里（声明表真的建出来了）').toEqual({ k: 'r' })
    await chk.end()
  })
})
