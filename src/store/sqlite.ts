// src/store/sqlite.ts —— SQLite 写后端（C2-core，2026-12-01）。
//
// 契约与 `duckdb.ts` 相同（`types.ts` 的 Store 接口不因后端改变）；差异全部是
// SQLite 的**真实行为**而不是我们的取舍，逐条记录在案：
//   ① 锁面更宽：回滚日志模式下读者可读、但**读事务会阻塞写者的 COMMIT**
//      （写者要 EXCLUSIVE）；所以 `store_locked` 的持有者可能是任一进程，文案不把它
//      限定成「写者」。`readOnlyRetryMs` 在本后端**没有对应阻塞面**（打开不撞锁），
//      既不生效也不假装生效；写者等锁由 `busyTimeoutMs` 约束（D4）。
//   ② 跨进程写者排他：DuckDB 由**库文件锁**天然保证；SQLite 本身允许多连接并存。
//      本实现在 rw 打开时于 `<db>.lock` 这个**只承担锁的 SQLite 数据库**里持有一个
//      `BEGIN EXCLUSIVE` 事务直到 close：锁由系统文件锁原语实现，获取是原子的、
//      进程死亡立即释放，没有 pid/时间启发（2026-12-02 Codex 复审：pid 文件协议的
//      「读 token → unlink」与「rename 复核 → 重建」两段都有 TOCTOU）。没有它，两个
//      `sync run` 可以并发全删重插同一张表并都报成功（Codex 2026-12-01 评审 major）。
//      边界：锁数据库文件在释放后保留（不是数据文件；仅在确认无人持有时删除才安全）；
//      NFS 等网络文件系统上 SQLite 锁的可靠性有限（与 SQLite 官方声明一致）。
//   ③ 类型宽度：SQLite 只有 64 位整数，超过 `Number.MAX_SAFE_INTEGER` 的值按
//      **十进制字符串**交回（JSON 安全，不丢精度，见 D5）。
//   ④ 驱动同步：better-sqlite3 是同步 API，事务回调里的 await 期间**别的调用方**
//      由本模块的串行队列挡住（`txPending`/`activeTx` + AsyncLocalStorage）。
//      ⚠️ ALS 所有权边界（2026-12-02 两轮复审后写明）：判据拒绝的是「携带已结束事务
//      令牌的续体」与「事务进行中从其他上下文发起的调用」。一个**在事务外注册**的
//      handler（Promise `.then`、`AsyncResource` 等）在事务结束后另开事务，与真正的外部
//      调用在 AsyncLocalStorage 语义上不可区分，属合法用法（测试钉住）；若业务代码希望
//      「事务失败后绝不继续写」，请在自己的回调里判断事务结果，而不是依赖本模块猜测
//      async 血缘。
//
// ⚠️ 运行时要求：better-sqlite3 13 的 engines 是 Node **≥22**。CLI 的 engines（≥20.12）
// 不因此抬升（DuckDB 后端在 20 上照常可用）；在 Node <22 上打开 SQLite 后端会得到
// `store_not_initialized` + 明确 hint，而不是底层加载报错。
// ⚠️ 并发契约：同一实例上的操作必须串行 await（与 duckdb.ts 相同）。
// ⚠️ SQL 红线：本文件 + `store/upsert.ts` 的 SQL 全部来自可信代码常量；
// 外部派生字符串（用户输入的 where/SQL）仍然禁止进 `query()`。
// ⚠️ WAL 与伴生文件：本实现**不启用 WAL**（D4 的伴生文件顾虑是 `-wal`/`-shm`）；
// 本实现自己的 `<db>.lock` 是锁数据库（非数据文件），进程崩溃由系统释放锁、
// 文件本身保留且无害）。
import { AsyncLocalStorage } from 'node:async_hooks'
import { realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { MIGRATIONS, ddlFor, tableByName, declaredNameUnder, type MigrationExec, type TableDef } from './schema.js'
import { objectKinds, isBaseTable, sameObjectName, findSchemaVersionKind, tablePresenceOf, nonBaseClaimError, recoveryOf, type ObjectKind, type TablePresence } from './object-kinds.js'
import { foreignStoreMessage, notCliCreatedHint, type StoreIdentity } from './foreign.js'
import { SQLITE_OBJECT_KINDS_SQL, SQLITE_SV_COLUMNS_SQL, mapSqliteKindRows } from './catalog.js'
import { planUpsert, upsertSql, upsertParams, assertUpsertRows } from './upsert.js'
import { isModuleNotFound } from './retry.js'
import { rawTxControlAtStart } from './tx-control.js'
import { assertSqliteNodeVersion, sqliteDepError, sqliteNotInitialized, SQLITE_DRIVER_SPEC } from './sqlite-runtime.js'
import { DEFAULTS } from './config.js'
import { storeInitCommand } from '../output.js'
import type { QueryResult, Store, StoreConfig, StoreMode, WriteTx } from './types.js'

/** better-sqlite3 的版本由 `sqlite-runtime.ts` 统一持有（读路径共用同一文案）。 */

// —— better-sqlite3 的最小结构化类型（本文件不静态 import 原生模块，与 duckdb.ts 同模式）——
interface SqliteStatement {
  readonly reader: boolean
  readonly readonly: boolean
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): { changes: number }
  columns(): Array<{ name: string }>
  raw(on?: boolean): SqliteStatement
  safeIntegers(on?: boolean): SqliteStatement
}
export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement
  exec(sql: string): void
  close(): void
  readonly inTransaction: boolean
  pragma(source: string, options?: { simple?: boolean }): unknown
}
export type SqliteCtor = new (path: string, options?: Record<string, unknown>) => SqliteDatabase

/** 可注入的导入边界 —— 单测 mock 它模拟依赖缺失（与 duckdb.ts 的 importer 同模式）。 */
export type SqliteImporter = () => Promise<unknown>
const defaultImporter: SqliteImporter = () => import('better-sqlite3')

export interface SqliteDeps { importer?: SqliteImporter }


function usage(msg: string): Error {
  const e = new Error(msg)
  ;(e as { kind?: string }).kind = 'usage'
  return e
}


const SQLITE_BUSY_CODES = new Set(['SQLITE_BUSY', 'SQLITE_LOCKED'])

/** 驱动错误 → 契约错误：BUSY/LOCKED 是 store_locked，其余原样（由调用方归类）。 */
function translate(e: unknown, path: string, profileFlag: string | undefined): never {
  const code = typeof (e as { code?: unknown })?.code === 'string'
    ? (e as { code: string }).code : undefined
  if (code !== undefined && SQLITE_BUSY_CODES.has(code)) {
    const err = new Error(`SQLite 数据库正被其他进程持有锁（${code}）：${path}。`
      + '可能有另一个 qiyu 进程正在写，或另一个读事务尚未结束（它会挡住写者的提交）—— 稍后重试')
    ;(err as { kind?: string }).kind = 'store_locked'
    ;(err as { hint?: string }).hint = '确认没有其他 qiyu 进程在用同一个库；长事务期间可适当增大配置文件的 store.options.busyTimeoutMs（sqlite 后端）'
    throw err
  }
  if (code === 'SQLITE_NOTADB') {
    throw sqliteNotInitialized('目标文件不是 SQLite 数据库文件', path,
      '确认 --db 指向 SQLite 数据库文件；若该文件是 DuckDB 库，请用 --backend duckdb（或去掉 --backend）')
  }
  if (code === 'SQLITE_CANTOPEN') {
    throw sqliteNotInitialized('无法打开 SQLite 数据库文件', path,
      '确认路径存在且是普通文件；新库请先运行 ' + storeInitCommand(path, profileFlag, 'sqlite'))
  }
  throw e
}

/** JS 安全值收敛（D5）：BigInt 在安全范围内转 number，超出转十进制字符串；BLOB 转 hex。 */
function toJsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') {
    const MAX = BigInt(Number.MAX_SAFE_INTEGER)
    return v <= MAX && v >= -MAX ? Number(v) : v.toString()
  }
  if (v instanceof Uint8Array) return '0x' + Buffer.from(v).toString('hex')
  return v
}

/**
 * 列名去重（与 @duckdb/node-api 的 `deduplicatedColumnNames()` 同规则：追加 `_1`、`_2`…）。
 * ⚠️ 候选名必须同时避开**全部原名**与已分配的生成名（CodeRabbit 2026-12-02）：
 * `SELECT 1 AS x, 2 AS x, 3 AS x_1` 若只按「出现次数」生成，会得到 `x, x_1, x_1`
 * —— 第三个列覆盖了第二个的值。原名先整体保留，生成名逐个绕开。
 */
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

/**
 * 按列声明类型归一化绑定值（D5/一致性）：better-sqlite3 把 JS number 绑成 REAL，
 * TEXT 列会存成 `'1.0'`；DuckDB 的 VARCHAR 列把 `1` 存成 `'1'`。为了两引擎一致，
 * VARCHAR 列上的 number/bigint 先转字符串。其余值原样交给驱动。
 */
function coerceRowValues(t: TableDef, row: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined
  for (const cd of t.columns) {
    const v = row[cd.name]
    if (cd.type === 'VARCHAR' && (typeof v === 'number' || typeof v === 'bigint')) {
      out ??= { ...row }
      out[cd.name] = String(v)
    }
  }
  return out ?? row
}

/**
 * SQLite 的版本值读取（init / store status 共用）：`MAX(version)` 的**存储类型**
 * 也一起取 —— 一个外来库把文本 `'oops'` 混进 version 列时，`MAX` 返回文本，
 * 直接 `Number()` 会得到 NaN 并让超前版本检查与全部迁移一起被跳过（Codex 评审 major）。
 */
export function schemaVersionOf(r: Record<string, unknown> | undefined): {
  count: number; value: bigint | number | string | null; storageType: string
} {
  const count = Number(r?.['n'] ?? 0)
  const value = (r?.['v'] ?? null) as bigint | number | string | null
  const storageType = String(r?.['tv'] ?? (value === null ? 'null' : typeof value === 'bigint' ? 'integer' : typeof value === 'number' ? 'integer' : 'text'))
  return { count, value, storageType }
}

const SCHEMA_VERSION_STAT_SQL =
  'SELECT COUNT(*) AS n, MAX(version) AS v, typeof(MAX(version)) AS tv FROM schema_version'

// —— 跨进程写者排他（本文件头 ②）：`<db>.lock` 锁数据库 ——
//
// 锁的实现选型（2026-12-02，Codex 复审 blocker）：此前的 pid 文件协议有两个 TOCTOU ——
// ① 释放时「读到自己的 token → 按路径 unlink」之间锁可被替换，旧主会删掉新主的锁；
// ② 抢占死进程时「rename → 复核 → 删除 → 重建」之间可插入新 writer。纯文件系统原语
// 没有「条件删除」，两段都无法做到真原子。改用 SQLite 自身的文件锁：`<db>.lock` 是
// 一个只承担锁的 SQLite 数据库，rw 打开时在其中持有 `BEGIN EXCLUSIVE` 直到 close。
// 获取/释放由系统锁原语保证原子；进程死亡时操作系统立即释放，不需要 pid 判定、
// 不需要陈旧回收、也不存在 pid 复用。第二个 rw 进程在 BEGIN 处得到 SQLITE_BUSY →
// store_locked（不等锁：与 DuckDB 单写者契约一致）。
// 锁身份用**真实路径**（符号链接别名共用一把锁）。
// 边界：锁数据库文件释放后保留（0 字节的合法空库）；仅在确认无人持有时删除才安全；
// NFS 等网络文件系统上 SQLite 锁的可靠性有限（SQLite 官方同样声明）。

/**
 * 锁身份用**真实路径**：`/data/alias.sqlite` 是 `/data/q.sqlite` 的符号链接时，
 * 两个字符串路径会得到两个 `.lock`，同一个库被两个 rw Store 同时打开。
 * 库文件尚不存在（首次 init）时退到「真实父目录 + 文件名」。
 */
function lockPathFor(path: string): string {
  let canonical = path
  try { canonical = realpathSync(path) } catch {
    try { canonical = join(realpathSync(dirname(path)), basename(path)) } catch { /* 父目录也不存在：用原串 */ }
  }
  return `${canonical}.lock`
}

function writerLockedError(path: string, lockPath: string): Error {
  const err = new Error(`SQLite 数据库正被另一个进程持有写锁：${path}`)
  ;(err as { kind?: string }).kind = 'store_locked'
  ;(err as { hint?: string }).hint = '另一个 qiyu 进程（同步/写入）正在使用这个库；等它结束后重试。'
    + `进程崩溃时锁由系统自动释放，锁文件本身保留无害。若长时间失败，请确认 ${lockPath} 未被其他程序占用`
  return err
}

/**
 * 锁数据库的身份标记（`PRAGMA application_id`，取值是 "qiyu" 的 ASCII）。
 * 没有它，放在 `<db>.lock` 路径上的任意一个 SQLite 数据库都会被当成锁库使用
 * （CodeRabbit/Codex 2026-12-02）——身份校验之外，外来库一律不改动。
 */
const LOCK_APP_ID = 0x71697975

/** 打开锁数据库并取得排他锁；失败按原因分形，成功的返回值是释放函数。 */
function acquireWriterLock(ctor: SqliteCtor, path: string): () => void {
  const lockPath = lockPathFor(path)
  const fail = (e: unknown): never => {
    const code = (e as { code?: unknown })?.code
    const msg = e instanceof Error ? e.message : String(e)
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') throw writerLockedError(path, lockPath)
    if (code === 'SQLITE_NOTADB') {
      throw Object.assign(
        new Error(`写锁文件不可识别：${lockPath}（不是本 CLI 的锁数据库，未被删除）`),
        {
          kind: 'store_locked',
          hint: '该路径下的锁文件不是本 CLI 写入的，可能属于其他程序 —— 请勿直接删除未知文件。'
            + '确认它不是别的工具的锁后，可手工删除它再重试',
        },
      )
    }
    // 权限 / 磁盘满 / 只读挂载等环境问题：不是「正被另一个进程持有」，不归 store_locked
    //（Codex 2026-12-02 第二轮：此前除 BUSY/LOCKED/NOTADB 外全部归 store_locked）。
    if (code === 'SQLITE_CANTOPEN' || code === 'SQLITE_PERM' || code === 'SQLITE_READONLY'
      || code === 'SQLITE_IOERR' || code === 'SQLITE_FULL' || code === 'SQLITE_NOMEM') {
      throw Object.assign(
        new Error(`无法创建或打开 SQLite 写锁数据库（${lockPath}）：${msg}`),
        {
          kind: 'store_not_initialized',
          hint: '请检查该路径所在目录的写权限与磁盘空间；库文件本身未受影响',
        },
      )
    }
    // 真正未知的错误原样交回，由命令层归 internal —— 不冒认成锁竞争。
    throw e
  }
  let lockDb: SqliteDatabase
  try { lockDb = new ctor(lockPath, { timeout: 0 }) } catch (e) { return fail(e) }
  try {
    // 身份校验：只接受「本 CLI 的锁库」或「空白的 SQLite 文件」（首次使用时盖章）。
    // 外来 SQLite 数据库（有表或非零 user_version / application_id）一律拒绝且不修改。
    const appId = Number(lockDb.pragma('application_id', { simple: true }) ?? 0)
    if (appId !== LOCK_APP_ID) {
      const tables = Number(
        (lockDb.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get() as { n?: unknown } | undefined)?.n ?? 0,
      )
      const userVersion = Number(lockDb.pragma('user_version', { simple: true }) ?? 0)
      if (tables > 0 || userVersion !== 0) {
        try { lockDb.close() } catch { /* 已坏：忽略 */ }
        throw Object.assign(
          new Error(`写锁路径上是另一个 SQLite 数据库（未被修改）：${lockPath}`),
          {
            kind: 'store_locked',
            hint: '该文件不是本 CLI 的锁库，可能是别的程序放在这里的数据库 —— 请勿删除或改写，'
              + `请换一个 --db 路径，或确认这个文件确实无主后再手工移走 ${lockPath}`,
          },
        )
      }
      lockDb.pragma(`application_id = ${LOCK_APP_ID}`)
    }
    lockDb.exec('BEGIN EXCLUSIVE')
  } catch (e) {
    try { lockDb.close() } catch { /* 已坏：忽略 */ }
    return fail(e)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try { lockDb.exec('ROLLBACK') } catch { /* 连接已坏：close 仍会释放 */ }
    try { lockDb.close() } catch { /* 尽力而为 */ }
  }
}

export async function createSqliteStore(
  cfg: StoreConfig, mode: StoreMode, deps: SqliteDeps = {},
): Promise<Store> {
  // ⚠️ better-sqlite3 会 trim 文件参数；CLI 的校验/回显用的是原串 —— 首尾空白会让
  // 「校验的路径」与「打开的路径」分叉（Codex 评审 major），在触库前拒绝。
  if (cfg.path !== cfg.path.trim()) {
    throw usage(`SQLite 数据库路径首尾含空白字符：${JSON.stringify(cfg.path)}。`
      + '请去掉首尾空白后重试（驱动会 trim 路径，与回显不一致）')
  }
  // ⚠️ 运行时要求先于 import 检查（CodeRabbit 2026-12-02）：文案与读路径共用一个实现。
  assertSqliteNodeVersion()

  let ctor: SqliteCtor
  try {
    const mod = await (deps.importer ?? defaultImporter)()
    const m = mod as { default?: SqliteCtor } & SqliteCtor
    ctor = (m.default ?? m) as SqliteCtor
    if (typeof ctor !== 'function') throw new Error('模块没有默认导出导出构造函数')
  } catch (e) {
    throw sqliteDepError(e)
  }
  const rawBusy = cfg.options?.['busyTimeoutMs']
  const busyMs = typeof rawBusy === 'number' && Number.isInteger(rawBusy) && rawBusy >= 1 && rawBusy <= 600_000
    ? rawBusy
    : DEFAULTS.busyTimeoutMs
  // rw 打开先取写者锁（跨进程排他；ro 不需要 —— 读者不写）。
  const releaseWriterLock = mode === 'rw' ? acquireWriterLock(ctor, cfg.path) : () => {}
  let db: SqliteDatabase
  let opened: SqliteDatabase | undefined
  try {
    opened = mode === 'ro'
      ? new ctor(cfg.path, { readonly: true, fileMustExist: true, timeout: busyMs })
      : new ctor(cfg.path, { timeout: busyMs })
    // ⚠️ 打开时主动探测（2026-12-01，spec §4.2）：better-sqlite3 打开任意文件都不报错，
    // 首次查询才抛 `file is not a database` —— 不探的话「不是 SQLite 库」会被拖到
    // 某条命令的中途才暴露，且带原始英文报文。
    opened.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get()
    db = opened
  } catch (e) {
    try { opened?.close() } catch { /* 清理期错误不掩盖 */ }
    releaseWriterLock()
    if (e instanceof Error && (e as { kind?: string }).kind !== undefined) throw e
    // 构造阶段的原生绑定失败（NODE_MODULE_VERSION / 找不到 binding）走同一安装 hint。
    if (/bindings|NODE_MODULE_VERSION|Could not locate/i.test(e instanceof Error ? e.message : '')) {
      throw sqliteDepError(e)
    }
    throw translate(e, cfg.path, cfg.profileFlag)
  }

  let closed = false
  const als = new AsyncLocalStorage<symbol>()
  /** 已开始执行的事务（回调进行中）。 */
  let activeTx: symbol | undefined
  /** 已进入队列、尚未开始执行的事务 —— 挡住「外部调用排在它后面、回调又在等它」的死锁。 */
  let txPending: symbol | undefined
  // 串行队列：事务回调里的 await 期间，别的调用方排在它后面；chain 自身永不 reject。
  let chain: Promise<unknown> = Promise.resolve()
  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn)
    chain = p.then(() => undefined, () => undefined)
    return p
  }
  const assertNotClosed = (): void => {
    if (closed) throw usage('数据库连接已关闭')
  }
  /**
   * 回滚未能确认 → 关闭连接并锁死本 Store（CodeRabbit 2026-12-02 major）。
   * ROLLBACK 失败且驱动仍报告 `inTransaction` 时，连接上还留着该事务的未提交写入：
   * 复用连接的话，后续读者可能看到它们、写者会在 BEGIN 处失败。此时关闭连接
   * （`closed` 挡住全部门禁）并交回 internal，让下一次运行从干净的连接开始。
   * 边界如实记录：better-sqlite3 没有 I/O 故障注入入口，本分支未通过实测触发；
   * 判据是 ROLLBACK 之后对 `db.inTransaction` 的事后复核。
   */
  const retireAfterRollbackFailure = (cause: unknown): Error => {
    try { db.close() } catch { /* 连接已坏：忽略 */ }
    closed = true
    try { releaseWriterLock() } catch { /* 尽力而为 */ }
    const msg = cause instanceof Error ? cause.message : String(cause)
    const err = new Error(`事务回滚未能确认（底层：${msg}）：为避免读到该事务的未提交数据，`
      + '连接已关闭，库文件本身未被本次操作修改。请重新运行命令')
    ;(err as { kind?: string }).kind = 'internal'
    ;(err as { hint?: string }).hint = '重新运行刚才的命令即可（新进程会重新打开库）；'
      + '若反复出现，请先备份库文件，再换 --db 新路径重建（不要指回问题文件）'
    return err
  }
  const ownsTx = (token: symbol): boolean => activeTx === token && als.getStore() === token
  const txEndedError = (): Error => {
    const err = new Error('该语句所属的事务已经结束（提交 / 回滚 / 拒绝）：它的结果与副作用都不可信，已拒绝。'
      + '不要在事务回调里下发不 await 的语句，也不要把事务里的 Promise 存到事务外再 await')
    ;(err as { kind?: string }).kind = 'internal'
    ;(err as { hint?: string }).hint = 'await 事务回调里的每一次调用，并让同一个 Store 实例上的操作串行执行'
    return err
  }
  const concurrentError = (): Error => {
    const err = new Error('同一个 Store 实例上有事务未提交时，另一条异步链又发起了操作 —— 已拒绝。'
      + 'Store 的并发契约是"同一实例上的操作必须串行 await"（见 src/store/sqlite.ts 文件头）')
    ;(err as { kind?: string }).kind = 'internal'
    ;(err as { hint?: string }).hint = '让同一个 Store 实例上的操作串行执行：不要用 Promise.all 并行调用 upsert/delete/transaction/query/count'
    return err
  }
  /** 事务存活判据：驱动可能已擅自回滚（如触发器 RAISE(ROLLBACK)），令牌仍在但事务已没了。 */
  const assertTxAlive = (): void => {
    if (activeTx !== undefined && !db.inTransaction) throw txEndedError()
  }
  /** 所有 DB 操作的入口：关库判据 + 事务归属/在途判据 + 串行队列。 */
  const withDb = <T>(fn: () => Promise<T> | T): Promise<T> => {
    assertNotClosed()
    // 事务已结束、但调用方仍带着旧令牌的异步上下文 → 迟到的续体，绝不能另开事务。
    if (activeTx === undefined && als.getStore() !== undefined) throw txEndedError()
    if (activeTx !== undefined) {
      if (!ownsTx(activeTx)) throw concurrentError()
      return Promise.resolve(fn())
    }
    // 事务已在队列里（尚未开始）：外部调用若排在它后面，而回调又 await 这个外部调用，
    // 就是死锁 —— 直接拒绝（duckdb 侧同样以 internal 拒绝并发链）。
    if (txPending !== undefined) throw concurrentError()
    return runExclusive(async () => fn())
  }

  const assertTable = (name: string): TableDef => {
    const t = tableByName(name)
    if (!t) throw usage(`未知表：${name}`)
    return t
  }

  const doExec = (sql: string, txControl = false): void => {
    if (!txControl) assertTxAlive()
    try { db.exec(sql) } catch (e) { translate(e, cfg.path, cfg.profileFlag) }
  }

  const doQuery = (sql: string, params: unknown[]): QueryResult => {
    assertTxAlive()
    let stmt: SqliteStatement
    try { stmt = db.prepare(sql) } catch (e) { translate(e, cfg.path, cfg.profileFlag) }
    // query() 只接受**只读语句**（D5）：`reader` 挡不住 `INSERT … RETURNING`（它有结果列，
    // 但 readonly=false），所以判据是 `readonly`。
    if (!stmt.readonly) {
      throw usage('query() 只接受只读查询语句（SELECT / PRAGMA 等）：'
        + '收到的是会写库或修改会话状态的语句')
    }
    const cols = dedupeColumns(stmt.columns().map((c) => c.name))
    let raw: unknown[][]
    try {
      // ⚠️ 按位置取值（raw）而不是对象行：同名列（`SELECT 1 AS x, 2 AS x`）在对象形态
      // 里会互相覆盖，而列元数据却有两个 —— 行与列对不上（Codex 评审 minor）。
      raw = stmt.safeIntegers(true).raw(true).all(...params) as unknown[][]
    } catch (e) { translate(e, cfg.path, cfg.profileFlag) }
    return {
      columns: cols,
      rows: raw.map((vals) => Object.fromEntries(cols.map((c, i) => [c, toJsonSafe(vals[i])]))),
    }
  }

  const doCount = (table: string): number => {
    assertTable(table)
    const r = doQuery(`SELECT COUNT(*) AS n FROM "${table}"`, [])
    return Number(r.rows[0]?.['n'] ?? 0)
  }

  // ⚠️ 契约（Codex recheck27 F1/F7）：**全部对象**（table/view/virtual/shadow，含 FTS5 虚表）——
  // 与读路径同一份 `SQLITE_OBJECT_KINDS_SQL`（pragma_table_list，已排除 sqlite_* 内建表）。
  // 此前用 sqlite_master type='table'：把 FTS5 虚表/影子表报成 type='table'（读路径标成
  // virtual/shadow）→ 同一对象在写路径是「表」、读路径是「非基表」。由调用方按
  // `nonBaseObjects` 判基表。
  const doTables = (): string[] => {
    const rows = mapSqliteKindRows(doQuery(SQLITE_OBJECT_KINDS_SQL, []).rows)
    return rows
      .map((x) => String(x['table_name']))
      .map((n) => declaredNameUnder(false, n))
      .sort()
  }

  const doUpsert = (t: TableDef, rows: Record<string, unknown>[]): number => {
    if (rows.length === 0) return 0
    assertTxAlive()
    const plan = planUpsert(t, rows)
    // ⚠️ 绑定参数上限：SQLite ≥3.32 的默认上限是 32766，better-sqlite3 13.x 捆绑的
    // 是 3.5x。取 30000 保守值（实施时以真驱动探针记录精确值，勿据此放大）。
    const hardCap = Math.max(1, Math.floor(30_000 / plan.cols.length))
    const rowsPerStmt = Math.max(1, Math.min(cfg.batchSize, hardCap))
    const countDelta = plan.nonKey.length === 0
    const before = countDelta ? doCount(t.name) : 0
    let written = 0
    for (let i = 0; i < plan.uniq.length; i += rowsPerStmt) {
      const batch = plan.uniq.slice(i, i + rowsPerStmt).map((r) => coerceRowValues(t, r))
      // 参数化语句走 prepare/run（SQL 形状来自 store/upsert.ts 的共享生成器）。
      let stmt: SqliteStatement
      try { stmt = db.prepare(upsertSql(t, plan, batch.length)) } catch (e) { translate(e, cfg.path, cfg.profileFlag) }
      assertTxAlive()
      try { stmt.run(...upsertParams(plan, batch)) } catch (e) { translate(e, cfg.path, cfg.profileFlag) }
      written += batch.length
    }
    return countDelta ? Math.max(0, doCount(t.name) - before) : written
  }

  const doDelete = (table: string, where: string, params: unknown[]): number => {
    const t = assertTable(table)
    assertTxAlive()
    let stmt: SqliteStatement
    try { stmt = db.prepare(`DELETE FROM "${t.name}" WHERE ${where}`) } catch (e) { translate(e, cfg.path, cfg.profileFlag) }
    try { return stmt.run(...params).changes } catch (e) { translate(e, cfg.path, cfg.profileFlag) }
  }

  /** 事务内写/读的投影（与 duckdb.ts 同形：不含 query/init/close）。 */
  const makeTx = (token: symbol): WriteTx => {
    const assertProjection = (): void => {
      if (closed) throw usage('数据库连接已关闭')
      if (!ownsTx(token)) throw txEndedError()
      assertTxAlive()
    }
    return {
      tables: async () => { assertProjection(); return doTables() },
      count: async (name: string) => { assertProjection(); return doCount(name) },
      upsert: async (name: string, rows: Record<string, unknown>[]) => {
        assertProjection(); return doUpsert(assertTable(name), rows)
      },
      delete: async (name: string, where: string, params?: unknown[]) => {
        assertProjection(); return doDelete(name, where, params ?? [])
      },
      transaction: async () => { assertProjection(); throw usage('不得嵌套事务') },
    }
  }

  const transaction = async <T>(fn: (tx: WriteTx) => Promise<T>): Promise<T> => {
    // 与 mysql/postgres 店不同，本店**不需要**「未 await 写操作」的在途计数守卫：
    // 驱动方 better-sqlite3 是同步的，tx.upsert() 在被调用的同一微任务里就把批次
    // 写完了（返回的 Promise 只是 async 外壳），回调返回时不可能还有未完成的下发；
    // 令牌型 activeTx 在这里只承担「迟到续体+并发」判据。
    assertNotClosed()
    // 事务已结束、但调用方仍带着旧令牌的异步上下文 → 迟到的续体：绝不能另开事务
    //（与 withDb 同一条判据；CodeRabbit 2026-12-02 major：此前只有 withDb 挡，transaction
    // 入口漏了这一档，延迟续体可以在旧事务回滚后开新事务并提交）。
    if (activeTx === undefined && als.getStore() !== undefined) throw txEndedError()
    if (activeTx !== undefined) {
      if (als.getStore() === activeTx) throw usage('不得嵌套事务')
      throw concurrentError()
    }
    // ⚠️ 在**入队之前**登记 pending（Codex 评审 major）：否则入队与开始执行之间，
    // 外部调用会排到事务后面，而事务回调里 await 它 → 双向等待、死锁。
    if (txPending !== undefined) throw concurrentError()
    const token = Symbol('tx')
    txPending = token
    try {
      return await runExclusive(async () => {
        activeTx = token
        try {
          return await als.run(token, async () => {
            doExec('BEGIN IMMEDIATE', true)
            try {
              const r = await fn(makeTx(token))
              assertTxAlive()
              doExec('COMMIT', true)
              return r
            } catch (e) {
              let unconfirmed = false
              try { if (db.inTransaction) doExec('ROLLBACK', true) } catch { unconfirmed = db.inTransaction }
              if (unconfirmed) throw retireAfterRollbackFailure(e)
              throw e
            }
          })
        } finally {
          activeTx = undefined
        }
      })
    } finally {
      txPending = undefined
    }
  }

  // —— 他人库指纹（D7）：与 duckdb.ts 的 detectForeignStore 五类一一对应 ——
  const sqliteObjectKinds = (): ObjectKind[] =>
    objectKinds(mapSqliteKindRows(doQuery(SQLITE_OBJECT_KINDS_SQL, []).rows))
  const schemaVersionColumns = (svName: string): string[] =>
    doQuery(SQLITE_SV_COLUMNS_SQL, [svName]).rows.map((r) => String(r['column_name']))
  const readSchemaVersion = () => schemaVersionOf(doQuery(SCHEMA_VERSION_STAT_SQL, []).rows[0])

  // 他人库判据与文案在 `store/foreign.ts`（唯一实现点，与 DuckDB 后端共用）；
  // 本文件只负责把 SQLite 的目录数据映射成 StoreIdentity。
  const readIdentity = (kinds: ObjectKind[]): StoreIdentity => {
    const svKind = findSchemaVersionKind(kinds, false)
    if (svKind === undefined || !isBaseTable(svKind)) return { kinds }
    const svColumns = schemaVersionColumns(svKind.name)
    if (!svColumns.some((c) => sameObjectName(c, 'version'))) return { kinds, svColumns }
    const sv = readSchemaVersion()
    return { kinds, svColumns, svRowCount: sv.count, svMaxVersion: sv.value ?? undefined, svVersionType: sv.storageType }
  }
  const foreignStore = (): string | null => {
    const kinds = sqliteObjectKinds()
    const latest = MIGRATIONS.reduce((m, x) => Math.max(m, x.version), 0)
    return foreignStoreMessage(readIdentity(kinds), cfg.path, latest)
  }

  const migrationExec = (): MigrationExec => Object.assign(
    async (sql: string) => { doExec(sql) },
    {
      ddl: async (t: TableDef) => {
        // view 占住声明表名时 CREATE TABLE IF NOT EXISTS 静默跳过（2026-12-21 实测）。
        // 判据/文案四后端共用（recheck27 复审 P3-2）。
        const claimErr = nonBaseClaimError(sqliteObjectKinds(), t.name, false, recoveryOf(cfg))
        if (claimErr !== undefined) throw claimErr
        doExec(ddlFor(t))
      },
      addColumnIfMissing: async (table: string, column: string, type: 'VARCHAR' | 'INTEGER') => {
        // SQLite 的 `ALTER TABLE … ADD COLUMN` 没有 IF NOT EXISTS —— 先查列再补。
        // 用 table_xinfo（含生成列/隐藏列）：生成列同名时不能再 ADD（duplicate column）。
        const cols = doQuery('SELECT name FROM pragma_table_xinfo(?)', [table]).rows.map((r) => String(r['name']))
        if (!cols.some((c) => sameObjectName(c, column))) {
          doExec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${type}`)
        }
      },
      // 迁移自恢复用（Codex recheck23 P2-3 / recheck24 P2）：走仓内**同一套**对象身份口径
      // （object-kinds.ts 的 tablePresenceOf）—— 只认基表（view/virtual/shadow 不算），
      // 名字只折叠 ASCII A–Z。SQLite 的目录行已由 mapSqliteKindRows 折成
      // information_schema 词汇，所以这里与另三个后端共用同一个判据函数。
      // quotedExactMatch=false：SQLite 的带引号标识符同样大小写不敏感，`SYNC_GAPS`
      // 就是 `sync_gaps`（报成冲突会把合法状态判红）。
      tablePresence: async (table: string): Promise<TablePresence> => {
        return tablePresenceOf(sqliteObjectKinds(), table, false)
      },
      // 显式来源旗标（schema.ts 的停手错误渲染重建命令用；recheck28 P2-1/P3-2）。
      recovery: recoveryOf(cfg),
    },
  )

  const store: Store = {
    async init(): Promise<void> {
      if (mode === 'ro') throw usage('只读模式下不能初始化（需 rw 模式）')
      // ⚠️ 身份探测单独取一次队列；迁移各自经 `store.transaction`（事务自己持队列）——
      // 把整个 init 包进一次 withDb 会在里面再调用 transaction，外层持锁等内层、死锁。
      const v = await withDb(() => {
        const foreign = foreignStore()
        if (foreign !== null) {
          // 判据与文案来自 store/foreign.ts（已含路径），这里只补 kind/hint。
          const err = new Error(foreign)
          ;(err as { kind?: string }).kind = 'store_not_initialized'
          ;(err as { hint?: string }).hint = notCliCreatedHint(cfg.path)
          throw err
        }
        const hasSv = findSchemaVersionKind(sqliteObjectKinds(), false) !== undefined
        if (!hasSv) return 0
        const sv = readSchemaVersion()
        // 版本列不是整数（外来库混入文本）：manifest 指纹已在 foreignStore 判过，这里防御。
        if (sv.storageType !== 'integer' && sv.storageType !== 'null') {
          throw Object.assign(new Error(`目标数据库不是本 CLI 创建的（schema_version 的 version 列存储类型是 ${sv.storageType}）：${cfg.path}`),
            { kind: 'store_not_initialized', hint: notCliCreatedHint(cfg.path) })
        }
        return Number(sv.value ?? 0)
      })
      for (const m of MIGRATIONS.filter((x) => x.version > v).sort((a, b) => a.version - b.version)) {
        // 迁移走托管事务：失败 → 回滚且不推进版本 → 下次 init 重放（与 duckdb 同契约）。
        await store.transaction(async () => {
          // ⚠️ 持锁后再复核当前版本（Codex 评审 major）：两个进程都先读到 v9 时，
          // 后拿到写锁的那个不能把已提交的 v10 再跑一遍（重复插版本号会失败）。
          // 全新库还没有 schema_version（v1 迁移才建它）——先看表在不在再读版本。
          const hasSv = findSchemaVersionKind(sqliteObjectKinds(), false) !== undefined
          if (hasSv) {
            const cur = readSchemaVersion()
            const curV = cur.storageType === 'integer' || cur.storageType === 'null' ? Number(cur.value ?? 0) : Number.NaN
            if (Number.isFinite(curV) && curV >= m.version) return
          }
          await m.up(migrationExec())
          doExec(`INSERT INTO schema_version (version) VALUES (${m.version})`)
        })
      }
    },
    async tables(): Promise<string[]> {
      return withDb(() => doTables())
    },
    async count(table: string): Promise<number> {
      return withDb(() => doCount(table))
    },
    async upsert(table: string, rows: Record<string, unknown>[]): Promise<number> {
      const t = assertTable(table)
      assertUpsertRows(t, rows)
      return withDb(async () => {
        if (activeTx !== undefined) return doUpsert(t, rows)
        // 自动事务：整批原子（与 duckdb 同契约）。
        doExec('BEGIN IMMEDIATE', true)
        try {
          const n = doUpsert(t, rows)
          doExec('COMMIT', true)
          return n
        } catch (e) {
          let unconfirmed = false
          try { if (db.inTransaction) doExec('ROLLBACK', true) } catch { unconfirmed = db.inTransaction }
          if (unconfirmed) throw retireAfterRollbackFailure(e)
          throw e
        }
      })
    },
    async delete(table: string, where: string, params?: unknown[]): Promise<number> {
      return withDb(async () => {
        if (activeTx !== undefined) return doDelete(table, where, params ?? [])
        doExec('BEGIN IMMEDIATE', true)
        try {
          const n = doDelete(table, where, params ?? [])
          doExec('COMMIT', true)
          return n
        } catch (e) {
          let unconfirmed = false
          try { if (db.inTransaction) doExec('ROLLBACK', true) } catch { unconfirmed = db.inTransaction }
          if (unconfirmed) throw retireAfterRollbackFailure(e)
          throw e
        }
      })
    },
    transaction,
    async query(sql: string, params?: unknown[]): Promise<QueryResult> {
      // 托管回调里 query('COMMIT') 会把写入提前提交、报错也撤不回（见 tx-control.ts）。
      // ⚠️ doQuery 的 `stmt.readonly` 判据挡不住它：better-sqlite3 对 COMMIT/BEGIN/
      // ROLLBACK 的 readonly 都是 true（2026-12-05 实测）——事务控制不是「写库」。
      if (rawTxControlAtStart(sql, 'sqlite')) {
        throw usage('query() 不接受事务控制语句（BEGIN/COMMIT/ROLLBACK/START TRANSACTION）：'
          + '事务只能由 store.transaction() 管理')
      }
      return withDb(() => doQuery(sql, params ?? []))
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      try { db.close() } catch { /* 清理期错误不掩盖 */ }
      try { als.disable() } catch { /* 老运行时不支持 disable：忽略 */ }
      releaseWriterLock()
    },
  }
  return store
}
