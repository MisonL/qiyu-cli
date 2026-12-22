// src/store/mysql.ts —— MySQL 写后端（C2-mysql）。
//
// 设计约束（spec 2026-12-05-C2-mysql）：
//   · `Store` 契约与 DuckDB/SQLite/PG 逐条一致；schema/迁移/upsert 规划复用共享实现。
//   · `mysql2` 是 optionalDependency，惰性加载（与 @duckdb/node-api / better-sqlite3 / pg 同模式）。
//   · 写者排他：连接级 `GET_LOCK('qiyu:<DATABASE()>', 0)` —— 原子获取、连接断开由服务端
//     释放（M6 实测）；拿不到立即 `store_locked`（单写者契约，不等锁）。
//   · 占位符：**mysql2 原生 `?`**，无翻译层（对比 PG 的 translatePlaceholders，D6）。
//   · 值归一：BIGINT/DECIMAL 保持字符串（bigNumberStrings）、DATE/DATETIME 原始文本
//     （dateStrings）、BLOB→`0x<hex>`、NaN/±Infinity→字符串 —— 与读沙箱同一套规则。
//   · 连接会话固定：`time_zone='+00:00'`（方言 CAST 语义的前提，M10）、
//     `sql_mode += ANSI_QUOTES`（共享 SQL 的双引号标识符语义，M17）。
//   · 连接串密码属于凭证：日志/错误/hint 一律经 redactConnString。
//
// ⚠️ 与 PG 的事务语义差异（spec §五）：MySQL 的语句错误**不会**把事务标记成 aborted
// （死锁等除外）——回调吞掉错误后 COMMIT 会提交此前成功的语句（PG 会整体回滚）。
// 「不得吞错」的契约由迁移/引擎的写法保证；本实现无法像 PG 那样从 COMMIT 标记识别。
//
// 并发契约与 sqlite.ts / postgres.ts 相同：同一 Store 实例上的操作必须串行 await；
// 事务回调内的 tx 投影不受队列约束（AsyncLocalStorage 令牌），迟到续体与并发链一律拒绝。

import { AsyncLocalStorage } from 'node:async_hooks'
import { MIGRATIONS, tableByName, declaredNameUnder, type MigrationExec, type TableDef } from './schema.js'
import { objectKinds, isBaseTable, sameObjectName, findSchemaVersionKind, tablePresenceOf, nonBaseClaimError, recoveryOf, type ObjectKind, type TablePresence } from './object-kinds.js'
import { MYSQL_OBJECT_KINDS_SQL, MYSQL_SV_COLUMNS_SQL, exactFromLowerCaseTableNames, MYSQL_LOWER_CASE_TABLE_NAMES_SQL } from './catalog.js'
import { foreignStoreMessage, notCliCreatedHint, type StoreIdentity } from './foreign.js'
import { planUpsert, assertUpsertRows, type UpsertPlan } from './upsert.js'
import { isModuleNotFound } from './retry.js'
import { redactConnString, uriHasQueryKey } from '../core/db-uri.js'
import { rawTxControlAtStart } from './tx-control.js'
import type { QueryResult, Store, StoreConfig, StoreMode, WriteTx } from './types.js'

/** `mysql2` 包版本写法：读路径（sandbox-mysql.ts）复用同一文案。 */
export const MYSQL_DRIVER_SPEC = 'mysql2@3'

// —— 最小结构化类型（不静态 import mysql2，未安装时仍可加载本模块）——
interface MysqlField { name: string }
type MysqlRows = unknown[][] | Record<string, unknown>[]
interface MysqlOk {
  affectedRows?: number
  fields?: MysqlField[]
}
export interface MysqlConnection {
  query(opts: { sql: string; values?: unknown[] }): Promise<[MysqlRows, unknown]>
  query(sql: string): Promise<[MysqlRows, unknown]>
  end(): Promise<void>
  on?(event: string, fn: (e: unknown) => void): void
}
export type MysqlImporter = () => Promise<unknown>
// ⚠️ 用变量做 specifier：mysql2 是可选依赖，字面量 `import('mysql2/promise')` 会让
// tsc 在未装该依赖的机器上直接报 TS2307（与 duckdb.ts / sqlite.ts / postgres.ts 同理由）。
const MYSQL_PACKAGE = 'mysql2/promise'
const defaultImporter: MysqlImporter = () => import(MYSQL_PACKAGE)

export interface MysqlDeps { importer?: MysqlImporter }

interface MysqlModule {
  createConnection(opts: Record<string, unknown>): Promise<MysqlConnection>
}

/** 服务端下限（spec D3）：JSON_TABLE 8.0.4+ / `INSERT … AS new` 8.0.19+。 */
const MIN_VERSION: readonly [number, number, number] = [8, 0, 19]

function usage(msg: string): Error {
  const e = new Error(msg)
  ;(e as { kind?: string }).kind = 'usage'
  return e
}

function mysqlError(message: string, kind: string, hint?: string): Error {
  const e = new Error(message)
  ;(e as { kind?: string }).kind = kind
  if (hint !== undefined) (e as { hint?: string }).hint = hint
  return e
}

function depError(e: unknown): Error {
  if (isModuleNotFound(e)) {
    return mysqlError('MySQL 驱动未安装（可选依赖 mysql2）', 'store_not_initialized',
      `安装后重试：npm install ${MYSQL_DRIVER_SPEC}（或全局安装对应版本）`)
  }
  return e instanceof Error ? e : new Error(String(e))
}

function errCode(e: unknown): string | undefined {
  const c = (e as { code?: unknown })?.code
  return typeof c === 'string' ? c : undefined
}

/** 连接/打开阶段的错误：按 errno / 网络码分形，文案里只出现脱敏后的连接串。 */
function openFailure(e: unknown, path: string): never {
  const code = errCode(e)
  const shown = redactConnString(path)
  const msg = e instanceof Error ? e.message : String(e)
  if (code === 'ER_ACCESS_DENIED_ERROR') {
    throw mysqlError(`MySQL 认证失败：${shown}`, 'store_not_initialized',
      '检查连接串里的用户名/密码；服务端 8.0+ 的 caching_sha2_password 在非 TLS 连接下需要 '
      + 'allowPublicKeyRetrieval（本 CLI 默认开启，连接串可显式覆盖）或为账号改用 mysql_native_password')
  }
  if (code === 'ER_BAD_DB_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR') {
    throw mysqlError(`MySQL 数据库不存在或当前用户无权访问：${shown}`, 'store_not_initialized',
      '先把连接串指向已创建且已授权的数据库；本 CLI 不负责创建数据库/账号')
  }
  if (code === 'ER_NOT_SUPPORTED_AUTH_MODE') {
    throw mysqlError(`MySQL 认证插件不受支持：${shown}`, 'store_not_initialized',
      '确认 mysql2 与服务器版本匹配；老式账号请改用 caching_sha2_password 或 mysql_native_password')
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
    || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'PROTOCOL_CONNECTION_LOST') {
    throw mysqlError(`无法连接 MySQL（${code}）：${shown}`, 'store_not_initialized',
      '检查主机/端口/网络与数据库是否在运行；TLS 需求由服务端决定（连接串 ?ssl=… 透传给驱动）')
  }
  throw mysqlError(`无法打开 MySQL 连接（${code ?? '未知'}）：${shown}：${msg}`, 'store_not_initialized',
    '确认连接串可用（mysql 客户端能连上），再重试')
}

/** 运行期错误：只把权限类翻成契约错误，其余交回命令层按 internal 归类。 */
function translate(e: unknown, path: string): never {
  const code = errCode(e)
  if (code === 'ER_TABLEACCESS_DENIED_ERROR' || code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR'
    || code === 'ER_DBACCESS_DENIED_ERROR') {
    throw mysqlError(`MySQL 权限不足：${redactConnString(path)}`,
      'store_not_initialized',
      '当前连接用户缺少所需权限；写路径需要目标库的建表/读写权限（见 README「MySQL 权限建议」）')
  }
  throw e
}

/** JSON 安全值（与 postgres.ts / sqlite.ts / sandbox-mysql 同一套规则）。 */
export function mysqlJsonSafe(v: unknown): unknown {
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

/** 绑定参数归一：bigint → 十进制串、undefined → null（mysql2 拒绝 undefined）。 */
export function mysqlParams(values: readonly unknown[]): unknown[] {
  return values.map((v) => v === undefined ? null : typeof v === 'bigint' ? v.toString() : v)
}

/** 列名去重（与 sqlite.ts / postgres.ts / DuckDB 同规则：`x`、`x_1`、`x_2`…）。 */
export function dedupeColumns(names: string[]): string[] {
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

// —— MySQL 的 DDL 映射（spec D7）——
//  · TEXT/BLOB 不能做主键（1170 实测）→ PK 列用 VARCHAR(191)（utf8mb4 下 764 字节，
//    四列复合主键 3056 < 3072 的 InnoDB 键上限）；
//  · 其余 VARCHAR → MEDIUMTEXT（16MB，承载大 payload；无索引需求）；
//  · INTEGER 是 INT 的合法别名。
/** 列在 MySQL 上的存储类型（导出供测试与迁移单测）。 */
export function mysqlColumnType(t: TableDef, colName: string, type: 'VARCHAR' | 'INTEGER'): string {
  if (type === 'INTEGER') return 'INT'
  return t.primaryKey.includes(colName) ? 'VARCHAR(191)' : 'MEDIUMTEXT'
}

/** MySQL 的建表 DDL（双引号标识符依赖会话 ANSI_QUOTES，见 open 期 SET）。 */
export function mysqlDdlFor(t: TableDef): string {
  const cols = t.columns
    .map((c) => `"${c.name}" ${mysqlColumnType(t, c.name, c.type)}${c.nullable ? '' : ' NOT NULL'}`)
    .join(', ')
  const pk = t.primaryKey.map((k) => `"${k}"`).join(', ')
  // ⚠️ 表级 COLLATE 必须显式钉死（CodeRabbit 2026-12-05 major）：不写就继承服务器/库的
  // 默认排序规则（常见 utf8mb4_0900_ai_ci —— 大小写不敏感、尾部空格 PAD）。那样
  // 「A」与「a」在唯一键上相等，ON DUPLICATE KEY UPDATE 会把两条不同的业务行静默合并。
  // 0900_bin 是二进制、NO PAD，与 PG/DuckDB 的键比较语义一致（8.0.19 与 8.4 实测
  // A / a / "A " 三个键互不冲突）。
  return `CREATE TABLE IF NOT EXISTS "${t.name}" (${cols}, PRIMARY KEY (${pk})) `
    + 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin'
}

/**
 * MySQL 的 upsert SQL（spec D7/M15）：`INSERT … AS new ON DUPLICATE KEY UPDATE …`。
 * 仅主键列的表（schema_version）用「主键自赋」当 DO NOTHING：`INSERT IGNORE` 会连
 * 数据截断等其他错误一起吞掉，不用。
 */
export function mysqlUpsertSql(t: TableDef, plan: UpsertPlan, rowCount: number): string {
  const quoted = plan.cols.map((x) => `"${x}"`).join(', ')
  const placeholders = Array.from({ length: rowCount }, () => `(${plan.cols.map(() => '?').join(', ')})`).join(', ')
  const head = `INSERT INTO "${t.name}" (${quoted}) VALUES ${placeholders}`
  if (plan.nonKey.length === 0) {
    const pk0 = t.primaryKey[0]!
    return `${head} ON DUPLICATE KEY UPDATE "${pk0}" = "${pk0}"`
  }
  return `${head} AS new ON DUPLICATE KEY UPDATE ${plan.nonKey.map((x) => `"${x}" = new."${x}"`).join(', ')}`
}

const LOCK_NAME_SQL = "SELECT GET_LOCK(CONCAT('qiyu:', DATABASE()), 0) AS got"
const UNLOCK_SQL = "SELECT RELEASE_LOCK(CONCAT('qiyu:', DATABASE())) AS freed"

// ⚠️ information_schema 的列名在 MySQL 上是**大写**（TABLE_NAME 等），必须显式
// `AS 小写别名` —— 上层按 `row.table_name`/`row.column_name` 取值（与 PG/SQLite 同口径）。
// ⚠️ 对象清单用**共享常量**（catalog.ts 的 MYSQL_OBJECT_KINDS_SQL，唯一实现点；Codex
// recheck27 F8）：此前本文件有一份私有副本，改动只会改一半。
const OBJECT_KINDS_SQL = MYSQL_OBJECT_KINDS_SQL
// ⚠️ 同为共享常量（catalog.ts 的 MYSQL_SV_COLUMNS_SQL，Codex recheck27 F3/F8）：
// 表名按**实际对象名**精确匹配（MySQL 的 information_schema 比较是二进制大小写敏感的）。
const SV_COLUMNS_SQL = MYSQL_SV_COLUMNS_SQL
const SV_STAT_SQL = 'SELECT COUNT(*) AS n, MAX(version) AS v FROM schema_version'
const COLUMN_EXISTS_SQL =
  'SELECT COLUMN_NAME AS column_name FROM information_schema.columns '
  + 'WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?'

/** `SELECT VERSION()` 的首行取主版本三元组；不可解析 → null。 */
export function parseMysqlVersion(v: unknown): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''))
  if (m === null) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function versionAtLeast(v: readonly [number, number, number], min: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (v[i]! > min[i]!) return true
    if (v[i]! < min[i]!) return false
  }
  return true
}

export async function createMysqlStore(cfg: StoreConfig, mode: StoreMode, deps: MysqlDeps = {}): Promise<Store> {
  let mod: MysqlModule
  try {
    mod = (await (deps.importer ?? defaultImporter)()) as MysqlModule
    mod = (mod as unknown as { default?: MysqlModule }).default ?? mod
  } catch (e) { throw depError(e) }

  let conn: MysqlConnection
  try {
    conn = await mod.createConnection({
      uri: cfg.path,
      // 值形态（spec M1/D13）：大整数与大数走字符串，日期时间给原始文本。
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      // 多语句面天然关闭（M3）；ANSI_QUOTES 等会话设置见下方 open 期。
      multipleStatements: false,
      // 行以数组返回：重名列可去重（对象形态会静默覆盖）。
      rowsAsArray: true,
      charset: 'utf8mb4',
      timezone: 'Z',
      connectTimeout: 15_000,
      // caching_sha2_password 在非 TLS 连接下需要取公钥（认证失败文案里已说明）。
      // 驱动合并时**对象选项优先于 URI 参数**（2026-12-05 实测 ConnectionConfig）——
      // 用户显式在连接串里写了 ?allowPublicKeyRetrieval=… 时不得覆盖（那可能是有意的
      // 防 MITM 选择：拒绝未固定的公钥交换）。
      ...(uriHasQueryKey(cfg.path, 'allowPublicKeyRetrieval') ? {} : { allowPublicKeyRetrieval: true }),
    })
  } catch (e) { openFailure(e, cfg.path) }
  // 空闲连接被服务端断开时驱动会 emit 'error'；没有监听器 Node 会终止进程（同 PG 的理由）。
  conn.on?.('error', () => {
    broken ??= mysqlError(`MySQL 连接已断开：${redactConnString(cfg.path)}`, 'internal',
      '重新运行命令即可（会话会重新连接）')
  })

  let queue: Promise<void> = Promise.resolve()
  /** 排他队列：写路径操作与事务都从这里过（与 sqlite.ts / postgres.ts 同契约）。 */
  const runExclusive = <T>(fn: () => Promise<T> | T): Promise<T> => {
    const p = queue.then(fn, fn)
    queue = p.then(() => undefined, () => undefined)
    return p
  }
  let closed = false
  let broken: Error | null = null
  // 事务令牌。用**可变对象**而不是裸 Symbol：`ended` 在事务收尾时置位，批间检查
  // （assertTxAlive）据此拒绝迟到批次 —— 回调里没 await 的写操作若在事务结束后继续
  // 下发，会以自动提交写进库、回滚也撤不回（duckdb 店的 ended 令牌同语义）。
  // `inflight` 是在途写计数（按令牌分账，跨事务不串账），回调返回时 > 0 即拒绝提交。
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
  const txEndedError = (): Error => mysqlError(
    '事务已结束，但仍有异步续体在使用事务视图（tx）—— 已拒绝',
    'internal',
    '事务回调里的异步操作必须在回调返回前完成；不要在事务结束后继续使用 tx')
  const concurrentError = (): Error => mysqlError(
    '同一个 Store 实例上有事务未提交时，另一条异步链又发起了操作 —— 已拒绝。'
      + 'Store 的并发契约是"同一实例上的操作必须串行 await"（见 src/store/mysql.ts 文件头）',
    'internal',
    '让同一个 Store 实例上的操作串行执行：不要用 Promise.all 并行调用 upsert/delete/transaction/query/count')

  const doQuery = async (sql: string, params: readonly unknown[]): Promise<QueryResult> => {
    if (broken !== null) throw broken
    let rows: MysqlRows
    let fields: MysqlField[] | undefined
    try {
      const r = await conn.query({ sql, values: mysqlParams(params) })
      rows = r[0]
      fields = r[1] as MysqlField[] | undefined
    } catch (e) { translate(e, cfg.path) }
    const raw = rows as unknown[][]
    const names = (fields as MysqlField[] | undefined)?.map((f) => f.name) ?? []
    const cols = dedupeColumns(names)
    return {
      columns: cols,
      rows: raw.map((vals) => Object.fromEntries(cols.map((c, i) => [c, mysqlJsonSafe(vals[i])]))),
    }
  }

  const doExec = async (sql: string, txControl = false): Promise<void> => {
    if (!txControl && broken !== null) throw broken
    try {
      await conn.query(sql)
    } catch (e) { translate(e, cfg.path) }
  }

  const markBroken = (e: unknown): void => {
    const code = errCode(e)
    if (code === 'PROTOCOL_CONNECTION_LOST' || code === 'ECONNRESET' || code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
      broken = mysqlError(`MySQL 连接已失效（${code}）：${displayPath}`, 'internal',
        '重新运行命令即可（会话会重新连接）')
    }
  }

  const releaseLock = async (): Promise<void> => {
    if (!lockHeld) return
    lockHeld = false
    try { await conn.query(UNLOCK_SQL) } catch { /* 断连时服务端自动释放 */ }
  }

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
      // 写类公共入口（upsert/delete/query）在事务内同样计入在途写（CodeRabbit
      // 2026-12-06 major）：`void s.upsert(...)` 与 `void tx.upsert(...)` 是同一个洞。
      return track ? trackWrite(tok, r) : r
    }
    if (txPending !== undefined) throw concurrentError()
    return runExclusive(async () => {
      assertNotClosed()
      return fn()
    })
  }

  // 写操作的在途计数（CodeRabbit 2026-12-05 major）：回调里 fire-and-forget 的
  // 写操作（没 await）会在回调返回后才下发后续批次 —— 若照常 COMMIT，那些批次会排在
  // COMMIT 之后、以自动提交落到库里，回滚也撤不回。判据：回调返回时本令牌仍有在途写
  // → 拒绝提交；事务收尾把 token.ended 置位，迟到批次在批间检查处被拒。若调用方从未
  // await 那个 Promise，它的拒绝由这里预挂的空 catch 消费，避免 unhandledRejection
  // 把进程带走（真实错误已由事务收尾统一报出）。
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

  // ⚠️ 契约（Codex recheck27 F1/F7）：**全部对象**（共享清单 BASE TABLE + VIEW），与读路径
  // 同口径；此前只列 BASE TABLE。名字归位按 MySQL 口径（lctn=0 精确拼写，不折）。
  const doTables = async (): Promise<string[]> => {
    const rows = await doQuery(OBJECT_KINDS_SQL, [])
    const exact = await quotedExactTableNames()
    return rows.rows
      .map((x) => String(x['table_name']))
      .map((n) => declaredNameUnder(exact, n))
      .sort()
  }

  const doUpsert = async (t: TableDef, rows: Record<string, unknown>[], alive?: () => void): Promise<number> => {
    if (rows.length === 0) return 0
    assertTxAlive()
    // 事务内调用时按**令牌**复查（CodeRabbit 2026-12-05 major）：assertTxAlive 只在
    // activeTx 存在时生效，事务收尾后 activeTx 已置空 —— 没被 await 的写操作若在收尾后
    // 继续下发批次，会以自动提交写库、回滚撤不回。令牌的 ended 一旦置位不再复位。
    alive?.()
    const plan = planUpsert(t, rows)
    const rowsPerStmt = Math.max(1, cfg.batchSize)
    const countDelta = plan.nonKey.length === 0
    const before = countDelta ? await doCount(t.name) : 0
    let written = 0
    for (let i = 0; i < plan.uniq.length; i += rowsPerStmt) {
      const batch = plan.uniq.slice(i, i + rowsPerStmt)
      assertTxAlive()
      alive?.()
      const params = batch.flatMap((r) => plan.cols.map((k) => r[k] ?? null))
      try {
        if (broken !== null) throw broken
        await conn.query({ sql: mysqlUpsertSql(t, plan, batch.length), values: mysqlParams(params) })
      } catch (e) { translate(e, cfg.path) }
      written += batch.length
    }
    return countDelta ? Math.max(0, (await doCount(t.name)) - before) : written
  }

  const doDelete = async (table: string, where: string, params: readonly unknown[]): Promise<number> => {
    const t = assertTable(table)
    assertTxAlive()
    try {
      if (broken !== null) throw broken
      const r = await conn.query({ sql: `DELETE FROM "${t.name}" WHERE ${where}`, values: mysqlParams(params) })
      const ok = r[0] as unknown as MysqlOk
      return Number(ok.affectedRows ?? 0)
    } catch (e) { translate(e, cfg.path) }
  }

  const makeTx = (token: TxToken): WriteTx => {
    const track = <T>(p: Promise<T>): Promise<T> => trackWrite(token, p)
    const assertProjection = (): void => {
      assertNotClosed()
      if (!als.getStore() || als.getStore() !== token) throw txEndedError()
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
      // 非 async 的理由同公共入口（trackWrite 交回的 Promise 才有预挂 catch；
      // 同步判据抛错转成 rejected Promise，保持 awaited 调用方收到拒绝的契约）。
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
            await doExec('START TRANSACTION', true)
            try {
              const r = await fn(makeTx(token))
              assertTxAlive()
              if (token.inflight > 0) {
                throw mysqlError(
                  '事务回调返回时仍有未 await 的写操作 —— 已拒绝提交并回滚',
                  'internal',
                  '在事务回调里 await 每个写操作（tx.upsert/delete 或 store.upsert/delete/query）；'
                    + '不要 fire-and-forget（写操作会继续下发批次，越过事务边界以自动提交落库）')
              }
              // 在途检查通过后立即封口再发 COMMIT：COMMIT 待定的往返窗口内若有延迟
              // 续体发起写，withDb/事务视图都会因 ended 拒绝它，不会排到 COMMIT 之后
              // 自动提交（CodeRabbit 2026-12-06 major）。
              token.ended = true
              await doExec('COMMIT', true)
              return r
            } catch (e) {
              // 先置 ended 再 ROLLBACK：迟到批次若在回滚之后才被下发，必须被拒绝
              // （ROLLBACK 之前的已下发批次仍在事务内，回滚会一并撤销）。
              token.ended = true
              markBroken(e)
              try { await doExec('ROLLBACK', true) } catch (rollbackErr) {
                markBroken(rollbackErr)
                broken ??= mysqlError('事务回滚失败，连接状态不可信；请重新运行命令', 'internal')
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

  // —— 他人库指纹（与另三后端同判据，foreign.ts 唯一实现点）——
  const readKinds = async (): Promise<ObjectKind[]> =>
    objectKinds((await doQuery(OBJECT_KINDS_SQL, [])).rows)
  const readSvColumns = async (svName: string): Promise<string[]> =>
    (await doQuery(SV_COLUMNS_SQL, [svName])).rows.map((r) => String(r['column_name']))
  const readSchemaVersion = async (): Promise<{ count: number; value: string | number | null }> => {
    const r = (await doQuery(SV_STAT_SQL, [])).rows[0]
    return { count: Number(r?.['n'] ?? 0), value: (r?.['v'] ?? null) as string | number | null }
  }
  const readIdentity = async (kinds: ObjectKind[]): Promise<StoreIdentity> => {
    // 精确拼写优先；lctn=0 下变体名是另一个对象（Codex recheck27 F2/F6）。
    const svKind = findSchemaVersionKind(kinds, await quotedExactTableNames())
    if (svKind === undefined || !isBaseTable(svKind)) return { kinds }
    const svColumns = await readSvColumns(svKind.name)
    if (!svColumns.some((c) => sameObjectName(c, 'version'))) return { kinds, svColumns }
    const sv = await readSchemaVersion()
    return { kinds, svColumns, svRowCount: sv.count, svMaxVersion: sv.value ?? undefined }
  }
  const foreignStore = async (): Promise<string | null> => {
    const kinds = await readKinds()
    const latest = MIGRATIONS.reduce((m, x) => Math.max(m, x.version), 0)
    return foreignStoreMessage(await readIdentity(kinds), displayPath, latest, await quotedExactTableNames())
  }

  // 表名大小写口径：服务端 `lower_case_table_names`（spec M7：Linux 默认 0）。
  //   0 → 名字按原样存、比较**区分**大小写 → 迁移的带引号精确名命不中变体名；
  //   1 → 名字存成小写；2 → 按原样存但比较**不区分**大小写。
  // 只有 0 需要 quotedExactMatch=true。惰性读一次（只有迁移问存在形态时才查这行）。
  let quotedExactTableNamesCache: boolean | undefined
  const quotedExactTableNames = async (): Promise<boolean> => {
    if (quotedExactTableNamesCache === undefined) {
      const raw = (await doQuery(MYSQL_LOWER_CASE_TABLE_NAMES_SQL, [])).rows[0]?.['v']
      // 取值白名单与错误文案的唯一实现点（recheck27 复审 P2-2：此前三处各写一份）。
      quotedExactTableNamesCache = exactFromLowerCaseTableNames(raw)
    }
    return quotedExactTableNamesCache
  }

  const migrationExec = (): MigrationExec => Object.assign(
    async (sql: string) => { await doExec(sql) },
    {
      ddl: async (t: TableDef) => {
        // 声明表名被非基表对象占住时 CREATE TABLE IF NOT EXISTS 直接返回成功、表没建出来
        // （2026-12-21 真 MySQL 8.4 实测：view 占名后建表静默跳过）。判据/文案四后端共用
        // （`nonBaseClaimError`；recheck27 复审 P3-2）。
        const claimErr = nonBaseClaimError(await readKinds(), t.name, await quotedExactTableNames(), recoveryOf(cfg))
        if (claimErr !== undefined) throw claimErr
        await doExec(mysqlDdlFor(t))
      },
      addColumnIfMissing: async (table: string, column: string, type: 'VARCHAR' | 'INTEGER') => {
        // MySQL 没有 ADD COLUMN IF NOT EXISTS（1170/1064 实测）——先查 information_schema 再补。
        const t = assertTable(table)
        const r = await doQuery(COLUMN_EXISTS_SQL, [table, column])
        if (r.rows.length === 0) {
          await doExec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${mysqlColumnType(t, column, type)}`)
        }
      },
      // 迁移自恢复用（Codex recheck23 P2-3 / recheck24 P2）：走仓内**同一套**对象身份口径
      // （object-kinds.ts 的 tablePresenceOf）—— 只认基表（同名 view 不算「表」），
      // 名字只折叠 ASCII A–Z。
      // ⚠️ 不用 SQL 的 `LOWER(table_name) = LOWER(?)`：那是按排序规则的 Unicode 折叠，比
      // sameObjectName 宽（MySQL 上非 ASCII 字母会被折成同名）—— 折宽了就会把 DDL
      // 指不到的对象当成「这张表在」。
      // ⚠️ 大小写口径由服务端 `lower_case_table_names` 决定（spec M7：Linux 默认 0）：
      // 只有 0 下带引号的精确名命不中变体名（报 'conflict' 点名）；1 存成小写、
      // 2 若存原样但比较不区分大小写 —— 变体名就是同一个对象，按基表判定即可。
      tablePresence: async (table: string): Promise<TablePresence> => {
        return tablePresenceOf(await readKinds(), table, await quotedExactTableNames())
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
        const hasSv = findSchemaVersionKind(await readKinds(), await quotedExactTableNames()) !== undefined
        if (!hasSv) return 0
        const sv = await readSchemaVersion()
        return Number(sv.value ?? 0)
      })
      for (const m of MIGRATIONS.filter((x) => x.version > v).sort((a, b) => a.version - b.version)) {
        await store.transaction(async () => {
          const hasSv = findSchemaVersionKind(await readKinds(), await quotedExactTableNames()) !== undefined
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
    // 非 async（CodeRabbit 2026-12-06 major）：交回给调用方的就是 trackWrite 预挂过
    // catch 的那个 Promise；async 包装会多出一层无 handler 的 adopting Promise，
    // 事务回调里 fire-and-forget 时拒绝照样把进程带走。同步判据抛错转成 rejected
    // Promise，保持「awaited 调用方收到的是拒绝」这一契约。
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
          await doExec('START TRANSACTION', true)
          try {
            const n = await doUpsert(t, rows)
            await doExec('COMMIT', true)
            return n
          } catch (e) {
            markBroken(e)
            try { await doExec('ROLLBACK', true) } catch (rollbackErr) {
              markBroken(rollbackErr)
              broken ??= mysqlError('事务回滚失败，连接状态不可信；请重新运行命令', 'internal')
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
          await doExec('START TRANSACTION', true)
          try {
            const n = await doDelete(table, where, params ?? [])
            await doExec('COMMIT', true)
            return n
          } catch (e) {
            markBroken(e)
            try { await doExec('ROLLBACK', true) } catch (rollbackErr) {
              markBroken(rollbackErr)
              broken ??= mysqlError('事务回滚失败，连接状态不可信；请重新运行命令', 'internal')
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
        if (rawTxControlAtStart(sql, 'mysql')) {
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
      try { await conn.end() } catch { /* 清理期错误不掩盖 */ }
      try { als.disable() } catch { /* 老运行时无 disable：忽略 */ }
    },
  }

  // 打开期探测 + 加固（写者）：版本 ≥8.0.19、会话 UTC + ANSI_QUOTES、会话默认只读（ro）、
  // 命名锁（rw）。
  try {
    const ver = await doQuery('SELECT VERSION() AS v', [])
    const parsed = parseMysqlVersion(ver.rows[0]?.['v'])
    if (parsed === null || !versionAtLeast(parsed, MIN_VERSION)) {
      throw mysqlError(`MySQL 版本过低：${String(ver.rows[0]?.['v'])}（需要 ≥8.0.19）：${displayPath}`,
        'store_not_initialized',
        '升级到 MySQL 8.0.19+（读路径依赖 JSON_TABLE 与 INSERT … AS new）')
    }
    // ⚠️ 顺序敏感：CAST AS DATETIME 的 Z/偏移归一依赖会话时区为 UTC（spec M10）。
    await doExec("SET time_zone = '+00:00'", true)
    // 共享 SQL 的双引号标识符语义（spec M17）；dirty 时保留原 sql_mode 追加。
    // ⚠️ 同时剥掉 NO_BACKSLASH_ESCAPES：驱动的值转义恒按「反斜杠是转义符」生成，
    // 该模式开着会让写入值里的反斜杠变成两个、方言正则里的 `\\.` 语义翻转
    // （CodeRabbit 2026-12-05 major；8.0.19 与 8.4 实测剥离后设置可接受）。
    await doExec("SET SESSION sql_mode = CONCAT(REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), ',ANSI_QUOTES')", true)
    if (mode === 'ro') {
      // 只读会话的第二道防线（同 PG）：默认事务只读；显式 START TRANSACTION READ WRITE
      // 仍可翻转，故它只是纵深防御的一层。
      await doExec('SET SESSION TRANSACTION READ ONLY', true)
    }
    if (mode === 'rw') {
      const got = await doQuery(LOCK_NAME_SQL, [])
      if (Number(got.rows[0]?.['got'] ?? 0) !== 1) {
        throw mysqlError(`MySQL 数据库正被另一个进程持有写锁：${displayPath}`, 'store_locked',
          '另一个 qiyu 进程（同步/写入）正在使用这个数据库；等它结束后重试。'
          + '进程崩溃时锁由服务端自动释放')
      }
      lockHeld = true
    }
  } catch (e) {
    try { await conn.end() } catch { /* 忽略 */ }
    throw e instanceof Error && (e as { kind?: string }).kind !== undefined ? e : openFailure(e, cfg.path)
  }

  return store
}
