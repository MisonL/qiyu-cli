// tests/store/sqlite.test.ts —— C2-core：SQLite 写后端（`src/store/sqlite.ts`）。
//
// 形态沿 tests/store/duckdb.test.ts：临时目录、真实 better-sqlite3 驱动（原生模块已装）。
// **不触网**；所有库文件在临时目录，测完删除。
import { describe, expect, it, afterEach, vi } from 'vitest'

// 首例要跑完全部迁移并重开库；宿主机被外部负载压满时实测 >7s（2026-12-02 分片实测
// 1239s 总耗时、setup 789s），默认 5s 会超时。与 duckdb/parity 同款放宽。
vi.setConfig({ testTimeout: 30_000 })

// better-sqlite3 13 的 engines 是 Node >=22；CI 的 20.12 job 上这些用例跳过（后端本身
// 在 Node 20 上会以 store_not_initialized + hint 拒绝，不是假能力）。
const SQLITE_OK = Number(process.versions.node.split('.')[0]) >= 22
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createSqliteStore } from '../../src/store/sqlite.js'
import { LATEST_VERSION, TABLES } from '../../src/store/schema.js'
import type { Store } from '../../src/store/types.js'

let dirs: string[] = []
/** 锁身份是真实路径派生的 `<db>.lock`（与实现同源，避免测试按字符串路径算错）。 */
const lockOf = (db: string): string => `${join(realpathSync(dirname(db)), basename(db))}.lock`
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'qiyu-sqlite-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})

const cfg = (path: string, extra: Record<string, unknown> = {}) => ({
  backend: 'sqlite' as const, path, readOnlyRetryMs: 30000, batchSize: 1000, ...(Object.keys(extra).length ? { options: extra } : {}),
})
const open = (path: string, mode: 'rw' | 'ro' = 'rw', extra: Record<string, unknown> = {}): Promise<Store> =>
  createSqliteStore(cfg(path, extra), mode)

const staffRow = (id: string, username: string, realname: string | null = null) => ({
  id, username, realname, nickname: null, role: '0', roleId: null, status: '1',
  createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
  maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
  synchronized_at: '2026-12-01T00:00:00.000Z',
})

describe.skipIf(!SQLITE_OK)('init 与迁移', () => {
  it('全新库：init 建到 LATEST_VERSION，重跑幂等（版本不重复插入）', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p)
    await s.init()
    expect(await s.tables()).toEqual(TABLES.map((t) => t.name).sort())
    expect(await s.count('schema_version')).toBe(LATEST_VERSION)
    await s.close()
    const s2 = await open(p)
    await s2.init()
    expect(await s2.count('schema_version')).toBe(LATEST_VERSION)
    await s2.close()
  })

  it('ro 模式不能 init', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init(); await s.close()
    const ro = await open(p, 'ro')
    await expect(ro.init()).rejects.toMatchObject({ kind: 'usage' })
    await ro.close()
  })

  it('他人库指纹①：有表但无 schema_version → store_not_initialized', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p)
    await s.init()
    await s.query("SELECT 1 AS x") // 保持连接；用第二个连接造外来库
    await s.close()
    const s2 = await open(p)
    await s2.close()
    // 直接用 better-sqlite3 造一个「有表、无 schema_version」的库
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(p)
    raw.exec('DROP TABLE schema_version; CREATE TABLE secret (x INTEGER)')
    raw.close()
    const s3 = await open(p)
    await expect(s3.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    await s3.close()
  })

  it('他人库指纹②：schema_version 是 view → 拒绝', async () => {
    const p = join(tmp(), 'q.db')
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(p)
    raw.exec("CREATE TABLE t (x INTEGER); CREATE VIEW schema_version AS SELECT 1 AS version")
    raw.close()
    const s = await open(p)
    await expect(s.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    await s.close()
  })

  it('他人库指纹③：schema_version 缺 version 列 → 拒绝', async () => {
    const p = join(tmp(), 'q.db')
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(p)
    raw.exec('CREATE TABLE schema_version (v INTEGER)')
    raw.close()
    const s = await open(p)
    await expect(s.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    await s.close()
  })

  it('他人库指纹④：schema_version 空表 → 拒绝', async () => {
    const p = join(tmp(), 'q.db')
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(p)
    raw.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY)')
    raw.close()
    const s = await open(p)
    await expect(s.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    await s.close()
  })

  it('他人库指纹⑤：版本号高于 LATEST → 拒绝', async () => {
    const p = join(tmp(), 'q.db')
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(p)
    raw.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
      INSERT INTO schema_version VALUES (${LATEST_VERSION + 1})`)
    raw.close()
    const s = await open(p)
    await expect(s.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    await s.close()
  })
})

describe.skipIf(!SQLITE_OK)('upsert / delete / count', () => {
  it('同批重复主键：后出现获胜，结果与 batchSize 无关', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await s.upsert('staff', [staffRow('1', 'a'), staffRow('1', 'b')])
    const r = await s.query('SELECT username FROM staff WHERE id = ?', ['1'])
    expect(r.rows).toEqual([{ username: 'b' }])
    await s.close()
    const s2 = await createSqliteStore({ ...cfg(p), batchSize: 1 }, 'rw')
    await s2.upsert('staff', [staffRow('2', 'a'), staffRow('2', 'b')])
    const r2 = await s2.query('SELECT username FROM staff WHERE id = ?', ['2'])
    expect(r2.rows).toEqual([{ username: 'b' }])
    await s2.close()
  })

  it('仅主键列的表（schema_version）走 DO NOTHING：重复不报错，返回值按新增行计', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    const before = await s.count('schema_version')
    expect(await s.upsert('schema_version', [{ version: 99 }])).toBe(1)
    expect(await s.upsert('schema_version', [{ version: 99 }])).toBe(0)
    expect(await s.count('schema_version')).toBe(before + 1)
    await s.close()
  })

  it('未知列 / 缺列 / 非空列 null → usage', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await expect(s.upsert('staff', [{ id: '1' }])).rejects.toMatchObject({ kind: 'usage' })
    await expect(s.upsert('staff', [{ ...staffRow('1', 'a'), nope: 1 }])).rejects.toMatchObject({ kind: 'usage' })
    await expect(s.upsert('staff', [{ ...staffRow('1', 'a'), id: null }])).rejects.toMatchObject({ kind: 'usage' })
    await s.close()
  })

  it('delete 返回删除行数', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await s.upsert('staff', [staffRow('1', 'a'), staffRow('2', 'b')])
    expect(await s.delete('staff', 'id = ?', ['1'])).toBe(1)
    expect(await s.count('staff')).toBe(1)
    await s.close()
  })
})

describe.skipIf(!SQLITE_OK)('transaction', () => {
  it('回调抛错 → 零写入（原子回滚）', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await expect(s.transaction(async (tx) => {
      await tx.upsert('staff', [staffRow('1', 'a')])
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await s.count('staff')).toBe(0)
    await s.close()
  })

  it("query('COMMIT') 被拒：readonly 判据挡不住事务控制（better-sqlite3 实测 readonly=true）", async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    for (const sql of ['COMMIT', 'begin', '  /* x */ ROLLBACK', 'START TRANSACTION']) {
      await expect(s.query(sql), sql).rejects.toMatchObject({ kind: 'usage' })
    }
    expect((await s.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }])
    await s.close()
  })

  it('嵌套 → usage', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await expect(s.transaction(async (tx) => tx.transaction(async () => 1)))
      .rejects.toMatchObject({ kind: 'usage' })
    await s.close()
  })

  it('事务内读得到自己的未提交写入', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    const n = await s.transaction(async (tx) => {
      await tx.upsert('staff', [staffRow('1', 'a')])
      return tx.count('staff')
    })
    expect(n).toBe(1)
    await s.close()
  })
})

describe.skipIf(!SQLITE_OK)('query / 类型', () => {
  it('只读判据：写语句 → usage', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await expect(s.query('DELETE FROM staff')).rejects.toMatchObject({ kind: 'usage' })
    await s.close()
  })

  it('INTEGER 在安全范围内是 number，超出是十进制字符串（不丢精度）', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await s.upsert('schema_version', [{ version: '1152921504606846976' }])
    const big = await s.query('SELECT version FROM schema_version WHERE version > 1000')
    expect(big.rows).toEqual([{ version: '1152921504606846976' }])
    const small = await s.query('SELECT version FROM schema_version WHERE version = ?', [LATEST_VERSION])
    expect(small.rows).toEqual([{ version: LATEST_VERSION }])
    await s.close()
  })

  it('空结果集也给出真实列名', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    const r = await s.query('SELECT id, username FROM staff WHERE id = ?', ['nope'])
    expect(r.columns).toEqual(['id', 'username'])
    expect(r.rows).toEqual([])
    await s.close()
  })
})

describe.skipIf(!SQLITE_OK)('锁与打开失败', () => {
  it('另一连接持写锁时，busy_timeout 耗尽 → store_locked（不无限阻塞）', async () => {
    const p = join(tmp(), 'q.db')
    const a = await open(p); await a.init(); await a.close()
    // 用**裸驱动**连接持写锁（同一 Store 实例的第二份 rw 会被本实现的 .lock 挡住，
    // 那是另一条独立判据；这里要测的是 SQLite 自身的 SQLITE_BUSY 面）。
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(p)
    raw.exec('BEGIN IMMEDIATE')
    const b = await open(p, 'rw', { busyTimeoutMs: 100 })
    const started = Date.now()
    await expect(b.upsert('staff', [staffRow('2', 'b')])).rejects.toMatchObject({ kind: 'store_locked' })
    expect(Date.now() - started).toBeLessThan(5000) // 有界，不是无限阻塞
    raw.exec('ROLLBACK')
    raw.close()
    await b.close()
  })

  it('外来 SQLite 数据库放在锁路径：拒绝且不修改（身份校验 application_id）', async () => {
    const p = join(tmp(), 'q.db')
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; prepare: (s: string) => { get: () => unknown }; close: () => void
    }
    const raw = new Database(lockOf(p))
    raw.exec('CREATE TABLE theirs (x INTEGER); INSERT INTO theirs VALUES (1)')
    raw.close()
    await expect(open(p)).rejects.toMatchObject({ kind: 'store_locked' })
    const check = new Database(lockOf(p))
    expect(check.prepare('SELECT COUNT(*) AS n FROM theirs').get(), '外来库必须原样保留')
      .toMatchObject({ n: 1 })
    check.close()
  })

  it('无法识别的锁文件 → store_locked，且不删除（可能是别的程序的同名文件）', async () => {
    const p = join(tmp(), 'q.db')
    writeFileSync(lockOf(p), 'not-json-other-tool')
    await expect(open(p)).rejects.toMatchObject({ kind: 'store_locked' })
    expect(readFileSync(lockOf(p), 'utf8'), '不可识别的锁文件不得被删除/改写').toBe('not-json-other-tool')
    rmSync(lockOf(p))
  })

  it('锁由 SQLite 排他事务持有：另一连接持 EXCLUSIVE 时拒绝，释放后可开', async () => {
    const p = join(tmp(), 'q.db')
    const Database = (await import('better-sqlite3')).default as new (p: string, o?: { timeout?: number }) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(lockOf(p), { timeout: 0 })
    raw.exec('BEGIN EXCLUSIVE')
    await expect(open(p)).rejects.toMatchObject({ kind: 'store_locked' })
    raw.exec('ROLLBACK'); raw.close()
    const s = await open(p); await s.init(); await s.close()
  })

  it('锁数据库残留（无持有者）不阻挡下一次打开（崩溃后由系统释放锁）', async () => {
    const p = join(tmp(), 'q.db')
    // 造一个「上次运行留下的」锁库文件：打开后直接关闭，不持有任何锁。
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(lockOf(p)); raw.close()
    expect(existsSync(lockOf(p))).toBe(true)
    const s = await open(p); await s.init(); await s.close()
  })

  it('事务外注册的 handler：事务进行中被拒，事务结束后另开事务是合法外部调用', async () => {
    // ⚠️ 这是**写明的边界**（Codex 2026-12-02 两轮追问）：事务外注册的 .then handler
    // 在 AsyncLocalStorage 语义上属于外部调用方；它在事务进行中发起写入必须被拒（并发链），
    // 在事务结束后另开事务与任何外部调用不可区分，允许提交 —— 若业务要求「事务失败后
    // 绝不继续写」，要在自己的回调里判断事务结果。
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    const row = { ...staffRow('9', 'external'), realname: null }
    let resolveOuter!: () => void
    const outer = new Promise<void>((res) => { resolveOuter = res })
    let duringTx = 'not-run'
    let afterTx = 'pending'
    outer.then(() => {
      void s.upsert('staff', [row]).then(
        () => { duringTx = 'committed' },
        (e) => { duringTx = 'rejected:' + String((e as { kind?: string }).kind) },
      )
      setTimeout(() => {
        s.transaction(async (tx) => tx.upsert('staff', [row])).then(
          () => { afterTx = 'committed' },
          (e) => { afterTx = 'rejected:' + String((e as { kind?: string }).kind) },
        )
      }, 0)
    })
    await s.transaction(async () => {
      resolveOuter()
      throw new Error('rollback')
    }).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 30))
    expect(duringTx, '事务进行中的外部写入必须被拒').toBe('rejected:internal')
    expect(afterTx, '事务结束后的外部事务是合法用法').toBe('committed')
    expect(await s.count('staff')).toBe(1)
    await s.close()
  })

  it('旧事务结束后，带着旧令牌的延迟续体不得另开事务（ALS 判据）', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    let later: Promise<unknown> | undefined
    let fire!: () => void
    const timerFired = new Promise<void>((res) => { fire = res })
    await s.transaction(async () => {
      // 在事务上下文中创建的定时器继承 ALS 令牌 —— 事务回滚后它才触发
      setTimeout(() => { later = s.transaction(async () => 1); fire() }, 0)
      throw new Error('boom')
    }).catch(() => undefined)
    await timerFired
    expect(later).toBeDefined()
    await expect(later).rejects.toMatchObject({ kind: 'internal' })
    expect(await s.count('staff')).toBe(0)
    await s.close()
  })

  it('跨进程写者排他：同一库的第二个 rw 打开被挡；关闭后可用', async () => {
    const p = join(tmp(), 'q.db')
    const a = await open(p); await a.init()
    await expect(open(p, 'rw')).rejects.toMatchObject({ kind: 'store_locked' })
    await a.close()
    const b = await open(p); await b.init(); await b.close()
  })

  it('query() 拒绝带 RETURNING 的写语句（readonly 判据，不是 reader）', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await expect(s.query("INSERT INTO staff (id) VALUES ('x') RETURNING id"))
      .rejects.toMatchObject({ kind: 'usage' })
    expect(await s.count('staff')).toBe(0)
    await s.close()
  })

  it('同名列按位置保留，行与列元数据一致', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    const r = await s.query('SELECT 1 AS x, 2 AS x')
    expect(r.columns).toEqual(['x', 'x_1'])
    expect(r.rows).toEqual([{ x: 1, x_1: 2 }])
    await s.close()
  })

  it('生成名要避开全部原名：`x, x, x_1` 不得产生两个 x_1 覆盖值', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    const r = await s.query('SELECT 1 AS x, 2 AS x, 3 AS x_1')
    expect(r.columns).toEqual(['x', 'x_2', 'x_1'])
    expect(r.rows).toEqual([{ x: 1, x_2: 2, x_1: 3 }])
    await s.close()
  })

  it('TEXT 列绑定数字按字符串存（与 DuckDB 一致：\'1\' 不是 \'1.0\'）', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await s.upsert('staff', [{ ...staffRow('1', 'a'), id: 1 }])
    const r = await s.query("SELECT id, typeof(id) AS t FROM staff")
    expect(r.rows).toEqual([{ id: '1', t: 'text' }])
    await s.close()
  })

  it('undefined 值在触库前拒绝（SQLite 的 INTEGER PK 会把 NULL 当自动行号）', async () => {
    const p = join(tmp(), 'q.db')
    const s = await open(p); await s.init()
    await expect(s.upsert('schema_version', [{ version: undefined }]))
      .rejects.toMatchObject({ kind: 'usage' })
    await s.close()
  })

  it('版本列被文本污染 → 他人库拒绝（NaN 不能绕过超前版本检查）', async () => {
    // 外来库的 version 列可以没有 PRIMARY KEY（本 CLI 的版本列是 INTEGER PRIMARY KEY，
    // 文本会被 datatype mismatch 挡住）——正是这种「非严格」形态让 MAX 返回文本，
    // 旧实现 Number() 得 NaN 后同时跳过超前版本检查与全部迁移并报 ok。
    const p = join(tmp(), 'foreign.db')
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(p)
    raw.exec("CREATE TABLE schema_version (version INTEGER); "
      + "INSERT INTO schema_version VALUES (11); INSERT INTO schema_version VALUES ('oops')")
    raw.close()
    // ⚠️ 打开成功、init 被拒：Store 必须显式 close（Windows 上打开中的库文件删不掉，
    // 泄漏会让 afterEach 的 rmSync 报 EPERM 并把后续用例一起拖红）。
    const s = await open(p)
    await expect(s.init()).rejects.toMatchObject({ kind: 'store_not_initialized' })
    await s.close()
  })

  it('非 SQLite 文件 → store_not_initialized，文案点名「不是 SQLite 数据库文件」', async () => {
    const p = join(tmp(), 'not-a-db.txt')
    writeFileSync(p, 'hello, not a database')
    await expect(open(p)).rejects.toMatchObject({ kind: 'store_not_initialized' })
    await expect(open(p)).rejects.toThrow(/不是 SQLite 数据库文件/)
  })

  it('ro 打开不存在的文件 → store_not_initialized，hint 带回本次档名与 --backend sqlite（recheck28 delta2 P3-1）', async () => {
    const p = join(tmp(), 'missing.db')
    // 恢复命令必须指回 sqlite 后端（否则会按配置默认建出 DuckDB 库）
    await expect(open(p, 'ro')).rejects.toMatchObject({
      kind: 'store_not_initialized',
      hint: expect.stringContaining('--backend sqlite'),
    })
    // 档名同样要带出：丢掉 profileFlag 会让恢复命令落回默认档（另一组 robots / store.options）
    await expect(createSqliteStore({ ...cfg(p), profileFlag: 'alpha' }, 'ro')).rejects.toMatchObject({
      kind: 'store_not_initialized',
      hint: expect.stringContaining('--profile alpha --backend sqlite'),
    })
  })

  it('依赖缺失（import 失败）→ store_not_initialized + 安装 hint', async () => {
    await expect(createSqliteStore(cfg(join(tmp(), 'q.db')), 'rw', {
      importer: async () => { throw Object.assign(new Error("Cannot find module 'better-sqlite3'"),
        { code: 'ERR_MODULE_NOT_FOUND' }) },
    })).rejects.toMatchObject({ kind: 'store_not_initialized' })
  })
})
