// src/store/postgres.ts —— PostgreSQL 写后端（C2-pg）。
//
// 设计约束（spec 2026-12-03-C2-pg）：
//   · `Store` 契约与 DuckDB/SQLite 逐条一致；schema/迁移/upsert 规划复用共享实现。
//   · `pg` 是 optionalDependency，惰性加载（与 @duckdb/node-api / better-sqlite3 同模式）。
//   · 写者排他：会话级咨询锁 `pg_try_advisory_lock(1904251765, hashtext(current_database()))`
//     —— 原子获取、进程死亡由服务端释放；拿不到立即 `store_locked`（单写者契约，不等锁）。
//   · 占位符：`Store` 的 SQL 用 `?`，经 `translatePlaceholders` 转 `$n`（唯一实现点）。
//   · 值归一：BIGINT/NUMERIC 保持字符串、DATE/TIMESTAMP 原始文本、BYTEA→`0x<hex>`、
//     NaN/±Infinity→字符串 —— 与读沙箱（sandbox-postgres.ts）同一套规则。
//   · 连接串密码属于凭证：日志/错误/hint 一律经 redactConnString。
//
// 并发契约与 sqlite.ts 相同：同一 Store 实例上的操作必须串行 await；事务回调内的
// tx 投影不受队列约束（AsyncLocalStorage 令牌），迟到续体与并发链一律拒绝。

import { AsyncLocalStorage } from 'node:async_hooks'
import { MIGRATIONS, ddlFor, tableByName, declaredNameUnder, type MigrationExec, type TableDef } from './schema.js'
import { objectKinds, isBaseTable, sameObjectName, findSchemaVersionKind, tablePresenceOf, nonBaseClaimError, recoveryOf, type ObjectKind, type TablePresence } from './object-kinds.js'
import { foreignStoreMessage, notCliCreatedHint, type StoreIdentity } from './foreign.js'
import { pinPostgresSearchPath } from '../core/pg-session.js'
import { PG_OBJECT_KINDS_SQL, PG_RELATION_CLAIMS_SQL, PG_SV_COLUMNS_SQL } from './catalog.js'
import { planUpsert, upsertSql, upsertParams, assertUpsertRows } from './upsert.js'
import { isModuleNotFound } from './retry.js'
import { translatePlaceholders } from '../core/placeholders.js'
import { redactConnString } from '../core/db-uri.js'
import { rawTxControlAtStart } from './tx-control.js'
import { storeInitCommand } from '../output.js'
import type { QueryResult, Store, StoreConfig, StoreMode, WriteTx } from './types.js'

/** `pg` 包版本：读路径（sandbox-postgres.ts）复用同一文案。 */
export const PG_DRIVER_SPEC = 'pg@8'

// —— 最小结构化类型（不静态 import pg，未安装时仍可加载本模块）——
interface PgField { name: string }
interface PgResult { rows: unknown[][]; fields: PgField[]; rowCount: number | null; command?: string }
export interface PgClient {
  connect(): Promise<void>
  query(cfg: { text: string; values?: unknown[]; rowMode?: 'array' }): Promise<PgResult>
  end(): Promise<void>
}
export type PgImporter = () => Promise<unknown>
// ⚠️ 用变量做 specifier：pg 是可选依赖且不带类型声明，字面量 `import('pg')` 会让 tsc
// 在未装 @types/pg 的机器上直接报 TS2307（与 duckdb.ts / sqlite.ts 的惰性载入同理由）。
const PG_PACKAGE = 'pg'
const defaultImporter: PgImporter = () => import(PG_PACKAGE)

export interface PgDeps { importer?: PgImporter }

interface PgModule {
  Client: new (cfg: Record<string, unknown>) => PgClient
  types?: { setTypeParser(oid: number, fn: (v: string) => unknown): void }
}

const MIN_SERVER_VERSION_NUM = 160000

function usage(msg: string): Error {
  const e = new Error(msg)
  ;(e as { kind?: string }).kind = 'usage'
  return e
}

function pgError(message: string, kind: string, hint?: string): Error {
  const e = new Error(message)
  ;(e as { kind?: string }).kind = kind
  if (hint !== undefined) (e as { hint?: string }).hint = hint
  return e
}

function depError(e: unknown): Error {
  if (isModuleNotFound(e)) {
    return pgError('PostgreSQL 驱动未安装（可选依赖 pg）', 'store_not_initialized',
      `安装后重试：npm install ${PG_DRIVER_SPEC}（或全局安装对应版本）`)
  }
  return e instanceof Error ? e : new Error(String(e))
}

/** 连接/打开阶段的错误：按 SQLSTATE / errno 分形，文案里只出现脱敏后的连接串。 */
function openFailure(e: unknown, path: string): never {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
  const shown = redactConnString(path)
  const msg = e instanceof Error ? e.message : String(e)
  if (code === '28P01') {
    throw pgError(`PostgreSQL 认证失败：${shown}`, 'store_not_initialized',
      '检查连接串里的用户名/密码（可用环境变量 PGPASSWORD 或 ~/.pgpass 代替明文密码）')
  }
  if (code === '3D000') {
    throw pgError(`PostgreSQL 数据库不存在：${shown}`, 'store_not_initialized',
      '先把连接串指向已创建的数据库；本 CLI 不负责创建数据库')
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH') {
    throw pgError(`无法连接 PostgreSQL（${code}）：${shown}`, 'store_not_initialized',
      '检查主机/端口/网络与数据库是否在运行；连接串里的 sslmode 按服务端要求设置')
  }
  throw pgError(`无法打开 PostgreSQL 连接（${code ?? '未知'}）：${shown}：${msg}`, 'store_not_initialized',
    '确认连接串可用（psql 能连上），再重试')
}

/** 运行期错误：只把锁/权限类翻成契约错误，其余交回命令层按 internal 归类。 */
function translate(e: unknown, path: string): never {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
  if (code === '42501') {
    // 权限不足是「部署/账号配置」问题，不是锁竞争：retry 无意义，按 store_not_initialized 交回。
    throw pgError(`PostgreSQL 权限不足：${redactConnString(path)}`,
      'store_not_initialized',
      '当前连接用户缺少所需权限；写路径需要目标 schema 的建表/读写权限（见 README「PostgreSQL 权限建议」）')
  }
  throw e
}

/** JSON 安全值（与 sandbox-postgres 的归一规则一致）。 */
export function toJsonSafe(v: unknown): unknown {
  if (typeof v === 'number') {
    if (Number.isFinite(v)) return v
    return Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity'
  }
  if (typeof v === 'bigint') {
    const MAX = BigInt(Number.MAX_SAFE_INTEGER)
    return v <= MAX && v >= -MAX ? Number(v) : v.toString()
  }
  if (v instanceof Uint8Array) return '0x' + Buffer.from(v).toString('hex')
  return v
}

/** 绑定参数归一：bigint → 十进制串、undefined → null（pg 不接受 undefined）。 */
export function pgParams(values: readonly unknown[]): unknown[] {
  return values.map((v) => v === undefined ? null : typeof v === 'bigint' ? v.toString() : v)
}

/** 列名去重（与 sqlite.ts / DuckDB 同规则：`x`、`x_1`、`x_2`…，生成名避开原名）。 */
function dedupeColumns(names: string[]): string[] {
  const reserved = new Set(names)
  const seen = new Map<string, number>()
  const used: string[] = []
  return names.map((n) => {
    const k = seen.get(n) ?? 0
    seen.set(n, k + 1)
    if (k === 0) { used.push(n); return n }
    let i = k
    let cand = `${n}_${i}`
    while (reserved.has(cand) || used.includes(cand)) { i++; cand = `${n}_${i}` }
    used.push(cand)
    return cand
  })
}

const ADVISORY_LOCK_KEY = 1904251765 // `'qiyu'` 的 ASCII；第二键 = hashtext(database)
const LOCK_SQL = `SELECT pg_try_advisory_lock(${ADVISORY_LOCK_KEY}, hashtext(current_database())) AS got`
const UNLOCK_SQL = `SELECT pg_advisory_unlock(${ADVISORY_LOCK_KEY}, hashtext(current_database())) AS freed`

// ⚠️ 对象清单用**共享常量**（catalog.ts 的 PG_OBJECT_KINDS_SQL，唯一实现点）：此前有
// **两份**且口径不同（Codex recheck26 P2）—— 命令层目录查询用的那一份按 table_type 过滤
// （外部表不可见），本文件这份不按类型过滤；两条通道对同一个库给出不同诊断。共享后：
// 判据层（object-kinds.ts 的 isBaseTable）统一分类，只有 'BASE TABLE' 算基表，
// 其余（view / 外部表）一律进非基表诊断（`nonBaseTablesWarning` 按「占用声明名」与
// 「未声明」两段渲染，recheck27 复审 P3-3）。
// （Codex recheck27 独立评审 P3-2：上一版注释把「哪一侧曾按类型过滤」写反了，已订正。）
const OBJECT_KINDS_SQL = PG_OBJECT_KINDS_SQL
// ⚠️ 同为共享常量（catalog.ts 的 PG_SV_COLUMNS_SQL，Codex recheck27 F3/F8）：
// 表名按**实际对象名**精确匹配（PG 的 information_schema 比较是大小写敏感的）。
const SV_COLUMNS_SQL = PG_SV_COLUMNS_SQL
const SV_STAT_SQL = 'SELECT COUNT(*) AS n, MAX(version) AS v FROM schema_version'

export async function createPostgresStore(cfg: StoreConfig, mode: StoreMode, deps: PgDeps = {}): Promise<Store> {
  let mod: PgModule
  try {
    mod = (await (deps.importer ?? defaultImporter)()) as PgModule
    mod = (mod as unknown as { default?: PgModule }).default ?? mod
  } catch (e) { throw depError(e) }

  // 类型解析：BIGINT/NUMERIC 保持文本（驱动默认）；日期时间给原始文本（避免 JS Date 的
  // 毫秒截断）；BYTEA → `0x<hex>`（与 SQLite 读路径同形）。
  mod.types?.setTypeParser(1082, (v) => v) // date
  mod.types?.setTypeParser(1114, (v) => v) // timestamp
  mod.types?.setTypeParser(1184, (v) => v) // timestamptz
  mod.types?.setTypeParser(17, (v) => '0x' + Buffer.from(v.replace(/^\\x/, ''), 'hex').toString('hex'))

  const client = new mod.Client({
    connectionString: cfg.path,
    connectionTimeoutMillis: 15_000,
  })
  // 空闲连接被服务端断开时 pg.Client 会 emit 'error'；没有监听器 Node 会终止进程
  //（2026-12-04 CodeRabbit major）。统一标记 broken，后续操作按连接失效交回。
  ;(client as unknown as { on?: (ev: string, fn: (e: unknown) => void) => void }).on?.('error', () => {
    broken ??= pgError(`PostgreSQL 连接已断开：${redactConnString(cfg.path)}`, 'internal',
      '重新运行命令即可（会话会重新连接）')
  })
  try {
    await client.connect()
  } catch (e) { openFailure(e, cfg.path) }

  let queue: Promise<void> = Promise.resolve()
  const runExclusive = <T>(fn: () => Promise<T> | T): Promise<T> => {
    const p = queue.then(fn, fn)
    // 队列自身吞掉拒绝，避免一次失败让后续所有操作都被同一条拒绝击中。
    queue = p.then(() => undefined, () => undefined)
    return p
  }
  let closed = false
  let broken: Error | null = null
  // 事务令牌（与 mysql 店同契约）：ended 一旦置位不再复位；inflight 按令牌分账
  // （跨事务不串账）。回调里没 await 的写操作会带着令牌继续下发批次，靠令牌判据
  // （assertTxAlive/alive）与在途计数拒绝。
  interface TxToken { ended: boolean; inflight: number }
  let activeTx: TxToken | undefined
  let txPending: TxToken | undefined
  let lockHeld = false
  const als = new AsyncLocalStorage<TxToken>()

  const displayPath = redactConnString(cfg.path)
  const assertNotClosed = (): void => {
    if (broken !== null) throw broken
    if (closed) throw usage('数据库连接已关闭')
  }
  const txEndedError = (): Error => pgError(
    '事务已结束，但仍有异步续体在使用事务视图（tx）—— 已拒绝',
    'internal',
    '事务回调里的异步操作必须在回调返回前完成；不要在事务结束后继续使用 tx')
  const concurrentError = (): Error => pgError(
    '同一个 Store 实例上有事务未提交时，另一条异步链又发起了操作 —— 已拒绝。'
      + 'Store 的并发契约是"同一实例上的操作必须串行 await"（见 src/store/postgres.ts 文件头）',
    'internal',
    '让同一个 Store 实例上的操作串行执行：不要用 Promise.all 并行调用 upsert/delete/transaction/query/count')

  const doQuery = async (sql: string, params: readonly unknown[]): Promise<QueryResult> => {
    if (broken !== null) throw broken
    let res: PgResult
    try {
      res = await client.query({
        text: translatePlaceholders(sql),
        values: pgParams(params),
        rowMode: 'array',
      })
    } catch (e) { translate(e, cfg.path) }
    const cols = dedupeColumns(res.fields.map((f) => f.name))
    return {
      columns: cols,
      rows: res.rows.map((vals) => Object.fromEntries(cols.map((c, i) => [c, toJsonSafe(vals[i])]))),
    }
  }

  const doExec = async (sql: string, txControl = false): Promise<PgResult> => {
    if (!txControl && broken !== null) throw broken
    try {
      return await client.query({ text: sql })
    } catch (e) { translate(e, cfg.path) }
  }

  /** 连接级致命错误（57P01 等）：标记 broken，后续操作统一交回。 */
  const markBroken = (e: unknown): void => {
    const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
    if (code === '57P01' || code === '08006' || code === '08003') {
      broken = pgError(`PostgreSQL 连接已失效（${code}）：${displayPath}`, 'internal',
        '重新运行命令即可（会话会重新连接）')
    }
  }

  const releaseLock = async (): Promise<void> => {
    if (!lockHeld) return
    lockHeld = false
    try { await client.query({ text: UNLOCK_SQL }) } catch { /* 断连时服务端自动释放 */ }
  }

  /** 事务存活判据：事务已结束但令牌仍在 → 迟到续体。 */
  const assertTxAlive = (): void => {
    if (activeTx === undefined) return
    if (activeTx.ended) throw txEndedError()
    if (broken !== null) throw broken
  }

  const withDb = <T>(fn: () => Promise<T> | T, track = false): Promise<T> => {
    assertNotClosed()
    if (activeTx === undefined && als.getStore() !== undefined) throw txEndedError()
    if (activeTx !== undefined) {
      if (als.getStore() !== activeTx) throw concurrentError()
      const tok = activeTx
      // 事务已进入收尾（COMMIT 已排上或正在 ROLLBACK）→ 不再接受新语句：它的 SQL
      // 会排在 COMMIT/ROLLBACK 之后按自动提交单独落库（CodeRabbit 2026-12-06 major；
      // 延迟续体/定时器保留着事务令牌与 ALS 上下文，单靠在途计数挡不住收尾窗口）。
      if (tok.ended) throw txEndedError()
      const r = Promise.resolve(fn())
      // 写类公共入口（upsert/delete/query）在事务内也计入在途写（CodeRabbit
      // 2026-12-06 major）：回调里 `void s.upsert(...)` 与 `void tx.upsert(...)`
      // 是同一个洞——不计账时回调返回即提交，后续批次越过事务边界自动提交。
      return track ? trackWrite(tok, r) : r
    }
    if (txPending !== undefined) throw concurrentError()
    return runExclusive(async () => {
      assertNotClosed()
      return fn()
    })
  }

  // 事务内在途写的分账户计数（与 mysql 店同契约，CodeRabbit 2026-12-05 major）：
  // 回调里 fire-and-forget 的写会在回调返回后才下发后续批次 —— 若照常 COMMIT，
  // 那些批次会排在 COMMIT 之后、以自动提交落到库里，回滚也撤不回。判据：回调返回
  // 时本令牌仍有在途写 → 拒绝提交；事务收尾把 token.ended 置位，迟到批次在批间
  // 检查处被拒。若调用方从未 await 那个 Promise，它的拒绝由这里预挂的空 catch
  // 消费，避免 unhandledRejection 把进程带走（真实错误已由事务收尾统一报出）。
  const trackWrite = <T>(token: TxToken, p: Promise<T>): Promise<T> => {
    token.inflight++
    const settled = p.finally(() => { token.inflight-- })
    void settled.catch(() => { /* 见上：可能被丢弃的 Promise，错误由事务收尾统一报出 */ })
    return settled
  }

  // 非 async 的入口要自己维持「Promise 拒绝」契约（awaited/.rejects 调用方行为不变）；
  // 预挂 catch 让被丢弃的拒绝不产生 unhandledRejection（等方仍收到原错误）。
  const rejectSilently = <T>(e: unknown): Promise<T> => {
    const p = Promise.reject(e)
    void p.catch(() => { /* 丢弃的调用不另行告警 */ })
    return p
  }

  const assertTable = (name: string): TableDef => {
    const t = tableByName(name)
    if (!t) throw usage(`未知表：${name}`)
    return t
  }

  const doCount = async (table: string): Promise<number> => {
    assertTable(table)
    const r = await doQuery(`SELECT COUNT(*) AS n FROM "${table}"`, [])
    return Number(r.rows[0]?.['n'] ?? 0)
  }

  // ⚠️ 契约（Codex recheck27 F1/F7）：**全库对象**（含 view/外部表），与读路径
  // `queryObjectKinds` 同一份共享清单（PG_OBJECT_KINDS_SQL）—— 此前只列 BASE TABLE，
  // 与读路径口径分叉，「同名 view」会被同时报成缺表与不是基表。由调用方按
  // `nonBaseObjects` 判基表。名字归位按 PG 口径（精确拼写：变体名是另一个对象，不折）。
  const doTables = async (): Promise<string[]> => {
    const rows = await doQuery(OBJECT_KINDS_SQL, [])
    return rows.rows
      .map((x) => String(x['table_name']))
      .map((n) => declaredNameUnder(true, n))
      .sort()
  }

  const doUpsert = async (t: TableDef, rows: Record<string, unknown>[], alive?: () => void): Promise<number> => {
    if (rows.length === 0) return 0
    assertTxAlive()
    // 事务内调用时按**令牌**复查（与 mysql 店同判据）：assertTxAlive 只看 activeTx，
    // 事务收尾后 activeTx 已置空 —— 没被 await 的写操作若在收尾后继续下发批次，
    // 会以自动提交写库、回滚撤不回。令牌的 ended 一旦置位不再复位。
    alive?.()
    const plan = planUpsert(t, rows)
    // PG 单条语句参数上限 65535；按列数折算每批行数（cfg.batchSize 再夹一次）。
    const hardCap = Math.max(1, Math.floor(65_535 / plan.cols.length))
    const rowsPerStmt = Math.max(1, Math.min(cfg.batchSize, hardCap))
    const countDelta = plan.nonKey.length === 0
    const before = countDelta ? await doCount(t.name) : 0
    let written = 0
    for (let i = 0; i < plan.uniq.length; i += rowsPerStmt) {
      const batch = plan.uniq.slice(i, i + rowsPerStmt)
      assertTxAlive()
      alive?.()
      try {
        await client.query({ text: translatePlaceholders(upsertSql(t, plan, batch.length)), values: pgParams(upsertParams(plan, batch)) })
      } catch (e) { translate(e, cfg.path) }
      written += batch.length
    }
    return countDelta ? Math.max(0, (await doCount(t.name)) - before) : written
  }

  const doDelete = async (table: string, where: string, params: readonly unknown[]): Promise<number> => {
    const t = assertTable(table)
    assertTxAlive()
    try {
      const res = await client.query({
        text: translatePlaceholders(`DELETE FROM "${t.name}" WHERE ${where}`),
        values: pgParams(params),
      })
      return res.rowCount ?? 0
    } catch (e) { translate(e, cfg.path) }
  }

  const makeTx = (token: TxToken): WriteTx => {
    const track = <T>(p: Promise<T>): Promise<T> => trackWrite(token, p)
    const assertProjection = (): void => {
      assertNotClosed()
      if (!als.getStore() || als.getStore() !== token) throw txEndedError()
      // 只比对 ALS 令牌不够：迟到续体保留着本事务的令牌，但 activeTx 已结束或已换成
      // 另一个事务（CodeRabbit 2026-12-04 major）。事务视图的每次操作都必须落在
      // 「本事务仍是当前活动事务」时。
      if (activeTx !== token) throw txEndedError()
      assertTxAlive()
    }
    return {
      tables: async () => { assertProjection(); return doTables() },
      count: async (name: string) => { assertProjection(); return doCount(name) },
      upsert: (name: string, rows: Record<string, unknown>[]) => {
        try {
          assertProjection()
          const t = assertTable(name)
          assertUpsertRows(t, rows)
          return track(doUpsert(t, rows, () => {
            if (token.ended) throw txEndedError()
          }))
        } catch (e) { return rejectSilently(e) }
      },
      // 非 async：async 包装会返回一个**新的** adopting Promise，调用方丢弃时它的
      // 拒绝仍是 unhandledRejection —— 预挂 catch 只保护 trackWrite 交回的那个
      // （CodeRabbit 2026-12-06 major）。同步判据抛错转成 rejected Promise，保持
      // 「awaited 调用方收到的是拒绝」这一契约。
      delete: (name: string, where: string, params?: unknown[]) => {
        try {
          assertProjection()
          return track(doDelete(name, where, params ?? []))
        } catch (e) { return rejectSilently(e) }
      },
      transaction: async () => { assertProjection(); throw usage('不得嵌套事务') },
    }
  }

  const transaction = async <T>(fn: (tx: WriteTx) => Promise<T>): Promise<T> => {
    assertNotClosed()
    if (activeTx === undefined && als.getStore() !== undefined) throw txEndedError()
    if (activeTx !== undefined) {
      if (als.getStore() === activeTx) throw usage('不得嵌套事务')
      throw concurrentError()
    }
    if (txPending !== undefined) throw concurrentError()
    const token: TxToken = { ended: false, inflight: 0 }
    txPending = token
    try {
      return await runExclusive(async () => {
        activeTx = token
        try {
          return await als.run(token, async () => {
            await doExec('BEGIN', true)
            try {
              const r = await fn(makeTx(token))
              assertTxAlive()
              if (token.inflight > 0) {
                throw pgError(
                  '事务回调返回时仍有未 await 的写操作 —— 已拒绝提交并回滚',
                  'internal',
                  '在事务回调里 await 每个写操作（tx.upsert/delete 或 store.upsert/delete/query）；'
                    + '不要 fire-and-forget（写操作会继续下发批次，越过事务边界以自动提交落库）')
              }
              // 在途检查通过后立即封口再发 COMMIT：COMMIT 待定的往返窗口内若有延迟
              // 续体发起写，withDb/事务视图都会因 ended 拒绝它，不会排到 COMMIT 之后
              // 自动提交（CodeRabbit 2026-12-06 major）。
              token.ended = true
              const committed = await doExec('COMMIT', true)
              // 中止状态的事务上 COMMIT 返回的完成标记是 ROLLBACK（2026-12-04 实测）：
              // 回调吞掉了事务内的语句错误时必须如实报「已回滚」，不能静默成功。
              if (committed.command !== 'COMMIT') {
                throw pgError('事务已被 PostgreSQL 回滚：回调吞掉了事务内的语句错误', 'internal',
                  '不要在事务回调里 catch 掉 SQL 错误后继续返回；让错误冒泡或显式重试')
              }
              return r
            } catch (e) {
              // 先置 ended 再 ROLLBACK：迟到批次若在回滚之后才被下发，必须被拒绝
              // （ROLLBACK 之前的已下发批次仍在事务内，回滚会一并撤销）。
              token.ended = true
              markBroken(e)
              try { await doExec('ROLLBACK', true) } catch (rollbackErr) {
                markBroken(rollbackErr)
                // ROLLBACK 都失败：连接状态不可信，关闭它，后续操作统一报 broken。
                broken ??= pgError('事务回滚失败，连接状态不可信；请重新运行命令', 'internal')
                throw broken
              }
              throw e
            }
          })
        } finally {
          activeTx = undefined
        }
      })
    } finally {
      token.ended = true
      txPending = undefined
    }
  }

  // —— 他人库指纹（与 duckdb/sqlite 同判据，foreign.ts 唯一实现点）——
  const readKinds = async (): Promise<ObjectKind[]> =>
    objectKinds((await doQuery(OBJECT_KINDS_SQL, [])).rows)
  /**
   * **迁移/建表专用**的对象清单：`readKinds()` 再并上 `information_schema` 看不见、但会占住
   * 表名的关系（序列 / 索引 / 分区索引 / 复合类型，Claude recheck28 P3-3，PG 16 实测这四类
   * 会让 `CREATE TABLE IF NOT EXISTS` 只发 NOTICE 就跳过）。
   *
   * ⚠️ 只给占名判据用（`ddl` 与 `tablePresence`），**不要**换成 `readKinds()` 用在
   * `tables()` / 他人库指纹 / `db tables` 的对象清单上：库里普遍存在别人建的索引与序列，
   * 把它们算进「库中已有的表」会把正常库判成他人库、把合法空库判成非空（过严判据）。
   * ⚠️ 不做缓存：迁移是「建一张、再问一次」的循环，缓存会让刚建出来的基表看不见。
   */
  const readMigrationKinds = async (): Promise<ObjectKind[]> => [
    ...await readKinds(),
    ...objectKinds((await doQuery(PG_RELATION_CLAIMS_SQL, [])).rows),
  ]
  const readSvColumns = async (svName: string): Promise<string[]> =>
    (await doQuery(SV_COLUMNS_SQL, [svName])).rows.map((r) => String(r['column_name']))
  const readSchemaVersion = async (): Promise<{ count: number; value: string | number | null }> => {
    const r = (await doQuery(SV_STAT_SQL, [])).rows[0]
    return { count: Number(r?.['n'] ?? 0), value: (r?.['v'] ?? null) as string | number | null }
  }
  const readIdentity = async (kinds: ObjectKind[]): Promise<StoreIdentity> => {
    // 精确拼写优先（Codex recheck27 F2）：PG 的带引号标识符按精确拼写比较，大小写变体是另一个对象。
    const svKind = findSchemaVersionKind(kinds, true)
    if (svKind === undefined || !isBaseTable(svKind)) return { kinds }
    const svColumns = await readSvColumns(svKind.name)
    if (!svColumns.some((c) => sameObjectName(c, 'version'))) return { kinds, svColumns }
    const sv = await readSchemaVersion()
    return { kinds, svColumns, svRowCount: sv.count, svMaxVersion: sv.value ?? undefined }
  }
  const foreignStore = async (): Promise<string | null> => {
    const kinds = await readKinds()
    const latest = MIGRATIONS.reduce((m, x) => Math.max(m, x.version), 0)
    return foreignStoreMessage(await readIdentity(kinds), displayPath, latest, true)
  }

  const migrationExec = (): MigrationExec => Object.assign(
    async (sql: string) => { await doExec(sql) },
    {
      ddl: async (t: TableDef) => {
        // 「同名非基表对象占位」时 `CREATE TABLE IF NOT EXISTS` 会**静默跳过**（PG 只发
        // NOTICE；Codex recheck27 F4 实测 init 报 ok 但声明表从没建出来）。判据与文案
        // 已收口到 `object-kinds.ts` 的 `nonBaseClaimError`，四后端同一份（复审 P3-2）。
        const claimErr = nonBaseClaimError(await readMigrationKinds(), t.name, true, recoveryOf(cfg))
        if (claimErr !== undefined) throw claimErr
        await doExec(ddlFor(t))
      },
      addColumnIfMissing: async (table: string, column: string, type: 'VARCHAR' | 'INTEGER') => {
        // PostgreSQL 原生支持 IF NOT EXISTS（与 DuckDB 同款）。
        await doExec(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" ${type}`)
      },
      // 迁移自恢复用（Codex recheck23 P2-3 / recheck24 P2）：走仓内**同一套**对象身份口径
      // （object-kinds.ts 的 tablePresenceOf）—— 只认基表（同名 view 不算「表」），
      // 名字只折叠 ASCII A–Z（不用 SQL 的 lower()：那是 Unicode 折叠）。
      // ⚠️ PG 的 information_schema.tables 的 table_type 取值是 'BASE TABLE' / 'VIEW' /
      // 'FOREIGN'（'LOCAL TEMPORARY' 在 pg_temp 里，current_schema() 过滤后不可见）；
      // 目录查询不按类型过滤，isBaseTable 只认 'BASE TABLE'，其余一律判成「不是基表」，
      // 迁移据此停手并点名（Codex recheck27 P3-3：旧注释取值写成 'FOREIGN TABLE' 且称
      // 目录查询按类型取，两处都已过时）。
      // ⚠️ PG 的带引号标识符按**精确拼写**比较（`"sync_gaps"` 命不中 `SYNC_GAPS`）→
      // quotedExactMatch=true：大小写变体既不是迁移要动的对象，也不能报「不存在」
      // 让迁移继续跑到拷贝才炸 —— 报成冲突才能点名成因。
      tablePresence: async (table: string): Promise<TablePresence> => {
        return tablePresenceOf(await readMigrationKinds(), table, true)
      },
      // 显式来源旗标（schema.ts 的停手错误渲染重建命令用；recheck28 P2-1/P3-2）。
      recovery: recoveryOf(cfg),
    },
  )

  const store: Store = {
    async init(): Promise<void> {
      if (mode === 'ro') throw usage('只读模式下不能初始化（需 rw 模式）')
      const v = await withDb(async () => {
        const foreign = await foreignStore()
        if (foreign !== null) {
          const err = new Error(foreign)
          ;(err as { kind?: string }).kind = 'store_not_initialized'
          ;(err as { hint?: string }).hint = notCliCreatedHint(cfg.path)
          throw err
        }
        const hasSv = findSchemaVersionKind(await readKinds(), true) !== undefined
        if (!hasSv) return 0
        const sv = await readSchemaVersion()
        return Number(sv.value ?? 0)
      })
      for (const m of MIGRATIONS.filter((x) => x.version > v).sort((a, b) => a.version - b.version)) {
        await store.transaction(async () => {
          const hasSv = findSchemaVersionKind(await readKinds(), true) !== undefined
          if (hasSv) {
            const cur = await readSchemaVersion()
            const curV = Number(cur.value ?? 0)
            if (Number.isFinite(curV) && curV >= m.version) return
          }
          await m.up(migrationExec())
          await doExec(`INSERT INTO schema_version (version) VALUES (${m.version})`)
        })
      }
    },
    async tables(): Promise<string[]> {
      return withDb(() => doTables())
    },
    async count(table: string): Promise<number> {
      return withDb(() => doCount(table))
    },
    // 非 async（同 makeTx.delete 的理由，CodeRabbit 2026-12-06 major）：交回给调用方
    // 的就是 trackWrite 预挂过 catch 的那个 Promise；async 包装会多出一层无 handler 的
    // adopting Promise，事务回调里 fire-and-forget 时拒绝照样把进程带走。同步判据抛错
    // 转成 rejected Promise，保持「awaited 调用方收到的是拒绝」这一契约。
    upsert(table: string, rows: Record<string, unknown>[]): Promise<number> {
      try {
        const t = assertTable(table)
        assertUpsertRows(t, rows)
        return withDb(async () => {
          if (activeTx !== undefined) {
            return doUpsert(t, rows, () => {
              const tok = als.getStore()
              if (tok !== undefined && tok.ended) throw txEndedError()
            })
          }
          await doExec('BEGIN', true)
          try {
            const n = await doUpsert(t, rows)
            await doExec('COMMIT', true)
            return n
          } catch (e) {
            markBroken(e)
            try { await doExec('ROLLBACK', true) } catch (rollbackErr) {
              markBroken(rollbackErr)
              broken ??= pgError('事务回滚失败，连接状态不可信；请重新运行命令', 'internal')
              throw broken
            }
            throw e
          }
        }, true)
      } catch (e) { return rejectSilently(e) }
    },
    // 非 async 的理由同 upsert。
    delete(table: string, where: string, params?: unknown[]): Promise<number> {
      try {
        assertTable(table)
        return withDb(async () => {
          if (activeTx !== undefined) return doDelete(table, where, params ?? [])
          await doExec('BEGIN', true)
          try {
            const n = await doDelete(table, where, params ?? [])
            await doExec('COMMIT', true)
            return n
          } catch (e) {
            markBroken(e)
            try { await doExec('ROLLBACK', true) } catch (rollbackErr) {
              markBroken(rollbackErr)
              broken ??= pgError('事务回滚失败，连接状态不可信；请重新运行命令', 'internal')
              throw broken
            }
            throw e
          }
        }, true)
      } catch (e) { return rejectSilently(e) }
    },
    transaction,
    // 非 async 的理由同 upsert；事务内同样计入在途语句（query 是任意语句的载体，
    // 无法区分读写，统一按写对待）。
    query(sql: string, params?: unknown[]): Promise<QueryResult> {
      try {
        // 托管回调里 query('COMMIT') 会把写入提前提交、报错也撤不回（见 tx-control.ts）。
        if (rawTxControlAtStart(sql, 'postgres')) {
          throw usage('query() 不接受事务控制语句（BEGIN/COMMIT/ROLLBACK/START TRANSACTION）：'
            + '事务只能由 store.transaction() 管理')
        }
        return withDb(() => doQuery(sql, params ?? []), true)
      } catch (e) { return rejectSilently(e) }
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      try { await releaseLock() } catch { /* 清理期错误不掩盖 */ }
      try { await client.end() } catch { /* 清理期错误不掩盖 */ }
      try { als.disable() } catch { /* 老运行时无 disable：忽略 */ }
    },
  }

  // 打开期探测 + 加固（写者）：版本 ≥16、会话 UTC、咨询锁（仅 rw）。
  try {
    const ver = await client.query({ text: 'SHOW server_version_num', rowMode: 'array' })
    const num = Number(ver.rows[0]?.[0] ?? 0)
    if (!Number.isFinite(num) || num < MIN_SERVER_VERSION_NUM) {
      throw pgError(`PostgreSQL 版本过低：${String(ver.rows[0]?.[0])}（需要 ≥16）：${displayPath}`,
        'store_not_initialized',
        '升级到 PostgreSQL 16 或更新版本（读路径依赖 pg_input_is_valid）')
    }
    await client.query({ text: "SET TIME ZONE 'UTC'" })
    // ⚠️ 名称解析范围必须与目录查询范围一致（Codex recheck25 P1 / recheck26 P2，PG 特有）：
    // PG 的未限定名按**整条 search_path** 解析，而目录查询只查 current_schema()。
    // search_path = "qiyu,public" 时，迁移的 `DROP TABLE "sync_gaps"` 会打到 public 里
    // 的同名表（实测：用户自己的表被静默删掉、数据被拷进本 CLI 的表、init 仍报 ok）。
    // 钉死逻辑在 core/pg-session.ts（唯一实现点；读沙箱同款）。
    await pinPostgresSearchPath((sql) => client.query({ text: sql, rowMode: 'array' }))
    if (mode === 'ro') {
      // 只读会话的第二道防线（CodeRabbit 2026-12-04 major）：不拿咨询锁的 ro Store
      // 此前仍是可写会话 —— 内部 query() 若执行写语句会绕过写者排他。会话默认只读
      // 让服务端直接拒绝（25006）；显式 SET 仍可翻转，故它只是纵深防御的一层。
      await client.query({ text: 'SET default_transaction_read_only = on' })
    }
    if (mode === 'rw') {
      const got = await client.query({ text: LOCK_SQL, rowMode: 'array' })
      if (got.rows[0]?.[0] !== true) {
        throw pgError(`PostgreSQL 数据库正被另一个进程持有写锁：${displayPath}`, 'store_locked',
          '另一个 qiyu 进程（同步/写入）正在使用这个数据库；等它结束后重试。'
          + '进程崩溃时锁由服务端自动释放')
      }
      lockHeld = true
    }
  } catch (e) {
    try { await client.end() } catch { /* 忽略 */ }
    throw e instanceof Error && (e as { kind?: string }).kind !== undefined ? e : openFailure(e, cfg.path)
  }

  return store
}