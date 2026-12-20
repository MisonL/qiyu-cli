// src/query/sandbox-mysql.ts —— MySQL 只读沙箱会话（C2-mysql D9–D13）。
//
// 与 sandbox.ts（DuckDB）/ sandbox-sqlite.ts / sandbox-postgres.ts 实现同一个
// `SandboxSession` 契约。与 SQLite 不同：MySQL 查询可被服务端 MAX_EXECUTION_TIME
// 取消且连接可继续用（2026-12-05 实测 3024 后 SELECT 仍正常），所以不需要子进程。
//
// 三层防护（spec D9/D10）：
//   ① 语句层：词法级单语句判据（多语句本会被服务端 1064 拒绝，本层只为干净报错）+
//      语句头白名单 SELECT/WITH/VALUES/EXPLAIN + EXPLAIN ANALYZE 拒绝（会真的执行内层）+
//      `INTO OUTFILE`/`INTO DUMPFILE` 拒绝（SELECT 尾部的服务端文件写）。
//   ② 事务层：每次 run 在会话串行临界区内 `START TRANSACTION READ ONLY` → 语句 →
//      `ROLLBACK`。**诚实边界**：MySQL 的只读事务挡不住 DDL（DDL 隐式提交，实测），
//      语句白名单才是主防线；权限层（只读账号）是最终边界。
//   ③ 权限层：README 的最小权限角色契约（本 CLI 不管理服务端账号）。
//
// ⚠️ 内建函数无 schema 前缀可加（MySQL 无 pg_catalog 对等物）：库内同名存储函数
// 可遮盖内建函数——由白名单挡住 CLI 侧创建，权限层兜底（spec §五 如实记录）。
import type { StoreConfig } from '../store/types.js'
import type { SandboxResult, SandboxRunOptions, SandboxSession } from './session.js'
import { DEFAULT_TIMEOUT_HINT } from './session.js'
import { sandboxError } from './sandbox-error.js'
import { deduplicateNames } from './column-names.js'
import { isModuleNotFound } from '../store/retry.js'
import { redactConnString, uriHasQueryKey } from '../core/db-uri.js'
import { MYSQL_DRIVER_SPEC } from '../store/mysql.js'

const MYSQL_PACKAGE = 'mysql2/promise'

/** 允许的语句头（与其余沙箱同一集合）。 */
const ALLOWED_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES', 'EXPLAIN'])

/** 单次结果归一化后的字节上限（D12；LIMIT 只限行，单行巨值仍可暴涨）。 */
export const MAX_RESULT_BYTES = 32 * 1024 * 1024
const DEFAULT_LIMIT = 1000

interface MysqlField { name: string }
/** 底层（非 promise）连接的查询命令：`stream()` 给对象模式行流（mysql2 3.x 内部形态）。 */
interface MysqlCoreQuery {
  stream(): MysqlRowStream
}
/** 行流（object-mode Readable）：可 `for await` 消费；`fields` 事件带列描述。 */
interface MysqlRowStream extends AsyncIterable<unknown> {
  destroy(): void
  on(event: 'fields', fn: (fields: MysqlField[]) => void): void
}
interface MysqlCoreConnection {
  query(opts: { sql: string; values?: unknown[] }): MysqlCoreQuery
  /** 底层 TCP socket（mysql2 的 `connection.stream`）—— 截断后彻底关断用。 */
  stream?: { destroy(): void }
}
interface MysqlConnection {
  query(opts: { sql: string; values?: unknown[] }): Promise<[unknown, unknown]>
  end(): Promise<void>
  on?(event: string, fn: (e: unknown) => void): void
  /** `PromiseConnection.connection`（底层连接）—— 有界行流读取的唯一入口。 */
  connection?: MysqlCoreConnection
  /** 同步关断底层连接（close 的别名）：截断读取后让后续命令立即失败而不是排在队列里。 */
  destroy?(): void
}
interface MysqlModule {
  createConnection(opts: Record<string, unknown>): Promise<MysqlConnection>
}
export type MysqlSandboxImporter = () => Promise<unknown>

export interface MysqlSandboxDeps { importer?: MysqlSandboxImporter }

// ---------------------------------------------------------------------------
// 语句分析（纯函数，单测不依赖 MySQL）
// ---------------------------------------------------------------------------

/**
 * MySQL 词法扫描：跳过字符串/标识符/注释；返回记号流与语句数。
 *
 * MySQL 方言要点（spec D10）：
 *   · `'…'`：`\` 是转义符（NO_BACKSLASH_ESCAPES 默认关）+ `''` 双写；
 *   · `"…"`：会话强制 ANSI_QUOTES → 标识符，`""` 双写（反斜杠不转义）；
 *     未开 ANSI_QUOTES 时它是字符串——本扫描器按「可跳过的引号体」处理两种形态，
 *     与哪个语义一致都不影响「分号在引号内不算语句结束」这个判据；
 *   · `` `…` ``：标识符，`` `` `` 双写；
 *   · 注释：`#` 到行尾、`-- `（其后须空白/控制符，MySQL 的硬规则）、`/* *\/`（不嵌套）。
 */
function scanTokens(sql: string): { words: string[]; statements: number } {
  const words: string[] = []
  let statements = 1
  let afterSemicolon = false
  let i = 0
  const len = sql.length
  const pushWord = (w: string): void => {
    if (afterSemicolon) {
      statements++
      afterSemicolon = false
    }
    words.push(w)
  }
  const skipToEol = (from: number): number => {
    const m = /[\r\n]/.exec(sql.slice(from))
    return m === null ? len : from + m.index + 1
  }
  while (i < len) {
    const ch = sql[i]!
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '#') { i = skipToEol(i); continue }
    if (ch === '-' && sql[i + 1] === '-') {
      const next = sql[i + 2]
      // MySQL：`--` 后必须跟空白/控制符才是注释；`--x` 是减号。
      if (next === undefined || /[\s\u0000-\u001f]/.test(next)) { i = skipToEol(i); continue }
    }
    if (ch === '/' && sql[i + 1] === '*') {
      // ⚠️ `/*! … */` 是**可执行**注释：服务端把内容按 SQL 执行（`/*!40101 … */` 是
      // dump 形态）。若当普通注释跳过，`SELECT 1 /*! INTO OUTFILE '/x' */` 会躲过
      // INTO 判据却被执行；若它出现在语句尾部，stripTrailingSemicolon 还会把它当注释
      // 从重写后的 SQL 里剥掉、静默改变语义（CodeRabbit 2026-12-05 major）。一律拒绝。
      if (sql[i + 2] === '!') {
        throw sandboxError('usage', 'MySQL 可执行注释 `/*! … */` 的内容会被服务端按 SQL 执行，只读沙箱不支持', {
          code: 'sandbox_blocked',
          hint: '把注释里的 SQL 直接写出来（去掉 `/*!` 与 `*/`）；版本条件注释 `/*!40101 … */` 请改写为普通语句',
        })
      }
      const close = sql.indexOf('*/', i + 2)
      if (sql[i + 2] === '+') {
        // 优化器提示 `/*+ … */`（Codex 2026-12-06 P1）。两种必须拒绝：
        // · MAX_EXECUTION_TIME(n) 直接抬高本语句的预算；
        // · SET_VAR(…) 可在语句内存改任意会话系统变量 —— 实测 `SET_VAR(max_execution_time=0)`
        //   让 SLEEP 跑满、会话超时失效；`SET_VAR(sql_mode=…)` 还能翻转 ANSI_QUOTES
        //   语义。其余提示（JOIN 顺序等）只影响计划，放行。
        const body = sql.slice(i + 3, close === -1 ? len : close)
        if (/\bSET_VAR\s*\(/i.test(body) || /\bMAX_EXECUTION_TIME\s*\(/i.test(body)) {
          throw sandboxError('usage', '会改写执行预算或会话语义的优化器提示（SET_VAR / MAX_EXECUTION_TIME）已被只读沙箱拒绝', {
            code: 'sandbox_blocked',
            hint: '去掉该提示；超时由沙箱的 --timeout 控制，会话变量由 CLI 固定',
          })
        }
        i = close === -1 ? len : close + 2
        continue
      }
      // MySQL 块注释不嵌套（PostgreSQL 可嵌套——两个扫描器不共用是刻意的）。
      i = close === -1 ? len : close + 2
      continue
    }
    if (ch === "'") {
      i++
      while (i < len) {
        if (sql[i] === '\\') { i += 2; continue }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue }
          i++; break
        }
        i++
      }
      pushWord('S')
      continue
    }
    if (ch === '"') {
      const start = i + 1
      i++
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue }
          i++; break
        }
        i++
      }
      // 保留内容：`"OUTFILE"` 在 ANSI_QUOTES 下是标识符，但仍不应绕过独立词判据。
      pushWord('Q:' + sql.slice(start, Math.max(start, i - 1)))
      continue
    }
    if (ch === '`') {
      const start = i + 1
      i++
      while (i < len) {
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') { i += 2; continue }
          i++; break
        }
        i++
      }
      // 带反引号的标识符保留内容：OUTFILE/ANALYZE 等独立词判据不应被 `` `analyze` `` 绕过。
      pushWord('B:' + sql.slice(start, Math.max(start, i - 1)))
      continue
    }
    if (ch === ';') {
      afterSemicolon = true
      i++
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < len && /[A-Za-z0-9_$]/.test(sql[j]!)) j++
      pushWord(sql.slice(i, j))
      i = j
      continue
    }
    pushWord(ch)
    i++
  }
  return { words, statements }
}

export interface StatementAnalysis {
  keyword: string
  /** EXPLAIN 的目标语句是否是 ANALYZE（会执行内层）→ 闸门拒绝。 */
  explainAnalyze: boolean
}

/** 语句头白名单 + 单语句 + EXPLAIN ANALYZE + INTO OUTFILE/DUMPFILE 判据。 */
export function analyzeStatement(sql: string): StatementAnalysis {
  const { words, statements } = scanTokens(sql)
  if (words.length === 0) {
    throw sandboxError('usage', 'SQL 为空或无有效语句', {
      code: 'query_error',
      hint: '`--sql` 要传给工具的是 SQL 文本本身；空串/纯注释没有可执行的语句',
    })
  }
  const keyword = words[0]!.toUpperCase()
  if (!ALLOWED_KEYWORDS.has(keyword)) {
    throw sandboxError('usage', `只读沙箱只放行 ${[...ALLOWED_KEYWORDS].join(' / ')} 开头的语句`, {
      code: 'sandbox_blocked',
      hint: '这是只读查询通道；写语句/事务控制/DDL/SET/CALL 一律拒绝。'
        + '需要写入请用同步命令（qiyu sync run）或 store 写接口',
    })
  }
  if (statements > 1) {
    throw sandboxError('usage', '一次只接受一条语句（检测到多条）', {
      code: 'sandbox_blocked',
      hint: '把多条语句拆成多次调用：一次只发一条语句',
    })
  }
  // SELECT … INTO OUTFILE/DUMPFILE：语句头是 SELECT，但把服务端文件写藏在尾部。
  const norm = (w: string): string =>
    (w.startsWith('Q:') || w.startsWith('B:') ? w.slice(2) : w).toUpperCase()
  for (let k = 1; k < words.length; k++) {
    if (norm(words[k]!) === 'INTO'
      && (norm(words[k + 1] ?? '') === 'OUTFILE' || norm(words[k + 1] ?? '') === 'DUMPFILE')) {
      throw sandboxError('usage', 'INTO OUTFILE / INTO DUMPFILE 会向服务端磁盘写文件，已被只读沙箱拒绝', {
        code: 'sandbox_blocked',
        hint: '只读通道不允许任何服务端文件写；需要导出请把结果读回来后在本地保存',
      })
    }
  }
  let explainAnalyze = false
  if (keyword === 'EXPLAIN') {
    // MySQL 只有前缀形态 `EXPLAIN ANALYZE <stmt>`（没有括号选项语法）；`EXPLAIN ANALYZE`
    // 会真的执行内层（2026-12-05 实测）。FORMAT=JSON 等非 ANALYZE 形态放行。
    if (words.length > 1 && norm(words[1]!) === 'ANALYZE') explainAnalyze = true
    if (explainAnalyze) {
      throw sandboxError('usage', 'EXPLAIN ANALYZE 会执行内层语句，已被只读沙箱拒绝', {
        code: 'sandbox_blocked',
        hint: '去掉 ANALYZE 只看计划（`EXPLAIN SELECT …`）；需要真实执行代价请用其他环境',
      })
    }
  }
  return { keyword, explainAnalyze }
}

/**
 * 剥掉最后一条语句之后的结尾分号（LIMIT 包裹前）。判据与 PG 版同构：按词法正向
 * 扫描记录最后一个有效记号结束位置；字符串/标识符/注释里的 `;` 不误剥。
 */
function stripTrailingSemicolon(sql: string): string {
  let last = 0
  let i = 0
  const len = sql.length
  const skipToEol = (from: number): number => {
    const m = /[\r\n]/.exec(sql.slice(from))
    return m === null ? len : from + m.index + 1
  }
  while (i < len) {
    const ch = sql[i]!
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '#') { i = skipToEol(i); continue }
    if (ch === '-' && sql[i + 1] === '-') {
      const next = sql[i + 2]
      if (next === undefined || /[\s\u0000-\u001f]/.test(next)) { i = skipToEol(i); continue }
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2)
      i = close === -1 ? len : close + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < len) {
        if (quote === "'" && sql[i] === '\\') { i += 2; continue }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue }
          i++; break
        }
        i++
      }
      last = i
      continue
    }
    if (ch === ';') { i++; continue }
    last = i + 1
    i++
  }
  return sql.slice(0, last)
}

/** JSON 安全值（与 store/mysql.ts 同一规则）。 */
function toJsonSafe(v: unknown): unknown {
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

function cellBytes(v: unknown): number {
  if (typeof v === 'string') return Buffer.byteLength(v, 'utf8')
  if (v === null || v === undefined) return 0
  try { return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8') } catch { return 0 }
}

function mysqlSandboxParams(values: readonly unknown[]): unknown[] {
  return values.map((v) => v === undefined ? null : typeof v === 'bigint' ? v.toString() : v)
}

/**
 * 不包装执行的**有界**读取（重名列 JOIN 的退路口，见 run() 里的注释）。
 *
 * 为什么不直接用 promise 的 `c.query(body)`：那会把**整个结果集**缓冲进客户端
 * （`rowsAsArray` 的整块行数组），而这条路径没有被服务端 `LIMIT` 收口 —— 一条重名列的
 * 大 JOIN 就能把进程内存打爆（CodeRabbit recheck27 delta major）。这里改走底层连接的
 * 对象模式行流：凑满 `limit + 1` 行就停，行数与内存都与包装路径同一上限（`truncated`
 * 判据不变）；确认截断后立刻关断连接 —— 剩余传输不再挡在本次 ROLLBACK 前面（下一
 * 条查询会自动重连）。
 */
async function runUnwrappedBounded(
  c: MysqlConnection, body: string, params: unknown[], limit: number,
): Promise<{ rows: unknown[][]; fields: MysqlField[] | undefined }> {
  const core = c.connection
  if (core === undefined) {
    // mysql2 3.x 的 promise Connection 一定暴露 `connection`；拿不到说明驱动形态变了 ——
    // 按错误报出，不退回无界缓冲（那正是本条要修的问题）。
    throw new Error('mysql2 驱动未暴露底层连接，无法有界读取重名列结果（请确认 mysql2 版本 ≥ 3）')
  }
  const q = core.query(params.length > 0 ? { sql: body, values: params } : { sql: body })
  const stream = q.stream()
  const rows: unknown[][] = []
  let fields: MysqlField[] | undefined
  // `fields` 事件先于首行到达；列描述与包装路径同源（同一个 parser）。
  stream.on('fields', (f) => { fields = f })
  try {
    for await (const row of stream) {
      rows.push(row as unknown[])
      if (rows.length > limit) break
    }
  } finally {
    stream.destroy()
  }
  if (rows.length > limit) {
    // 截断时彻底关断传输。只调 `c.destroy()`（close 的别名）不够：它发 FIN 后停在
    // 半关闭状态，且 mysql2 3.x 早期版本的流销毁不会 resume 被背压 pause 的连接 ——
    // 残留 socket 可能拖住事件循环（CodeRabbit recheck27 delta 复审 major）。直接销毁
    // 底层 socket，挂起的读取一并中止；本次 run 的 ROLLBACK 会因连接已关闭立刻失败，
    // 由 finally 丢弃这个连接，下一条查询自动重连。
    core.stream?.destroy()
    c.destroy?.()
  }
  return { rows, fields }
}

export async function openMysqlSandbox(cfg: StoreConfig, deps: MysqlSandboxDeps = {}): Promise<SandboxSession> {
  let mod: MysqlModule
  try {
    mod = (await (deps.importer ?? (() => import(MYSQL_PACKAGE)))()) as MysqlModule
    mod = (mod as unknown as { default?: MysqlModule }).default ?? mod
  } catch (e) {
    if (isModuleNotFound(e)) {
      throw sandboxError('store_not_initialized', 'MySQL 驱动未安装（可选依赖 mysql2）', {
        code: 'store_not_initialized',
        hint: `安装后重试：npm install ${MYSQL_DRIVER_SPEC}`,
      })
    }
    throw e
  }

  const shown = redactConnString(cfg.path)
  let conn: MysqlConnection | null = null
  let closed = false
  let queue: Promise<void> = Promise.resolve()

  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn)
    queue = p.then(() => undefined, () => undefined)
    return p
  }

  const connect = async (): Promise<MysqlConnection> => {
    if (conn !== null) return conn
    let c: MysqlConnection
    try {
      c = await mod.createConnection({
        uri: cfg.path,
        supportBigNumbers: true,
        bigNumberStrings: true,
        dateStrings: true,
        multipleStatements: false,
        rowsAsArray: true,
        charset: 'utf8mb4',
        timezone: 'Z',
        connectTimeout: 15_000,
        // 用户显式在连接串里写了 ?allowPublicKeyRetrieval=… 时不得覆盖（对象选项优先于
        // URI —— 2026-12-05 实测 ConnectionConfig；那可能是有意的防 MITM 选择）。
        ...(uriHasQueryKey(cfg.path, 'allowPublicKeyRetrieval') ? {} : { allowPublicKeyRetrieval: true }),
      })
    } catch (e) { throw openError(e, shown) }
    c.on?.('error', () => {
      if (conn === c) conn = null
      try { void c.end() } catch { /* 忽略 */ }
    })
    try {
      // 会话前提：UTC 墙钟（方言 CAST 语义）+ ANSI_QUOTES（双引号标识符）+ 默认只读。
      await c.query({ sql: "SET time_zone = '+00:00'" })
      // 同时剥掉 NO_BACKSLASH_ESCAPES（CodeRabbit 2026-12-05 major）：扫描器与
      // mysqlRegexBody 都以「反斜杠是转义符」为前提；该模式开着会让 `\\.` 形态的
      // 正则字面量语义翻转（8.0.19/8.4 实测分数秒时间值会被形态判据静默排除）。
      await c.query({ sql: "SET SESSION sql_mode = CONCAT(REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), ',ANSI_QUOTES')" })
      // custom-field 的 descriptions 聚合用 GROUP_CONCAT（它原生跳过 NULL，JSON_ARRAYAGG
      // 不跳）；默认 1024 字节会截断。上限抬到远高于现实值（去重后的 description 原文
      // 条数）；截断本身不靠这条 SET 兜底 —— dialect 侧有「JSON 元素数 == DISTINCT 非空
      // description 数」的校验，截断（哪怕恰好落在元素边界）会让服务端报无效 JSON。
      await c.query({ sql: 'SET SESSION group_concat_max_len = 16777216' })
      await c.query({ sql: 'SET SESSION TRANSACTION READ ONLY' })
    } catch (e) {
      try { await c.end() } catch { /* 忽略 */ }
      throw openError(e, shown)
    }
    conn = c
    return c
  }

  const dropConn = async (): Promise<void> => {
    const c = conn
    conn = null
    if (c !== null) { try { await c.end() } catch { /* 忽略 */ } }
  }

  const closedError = (): Error => sandboxError('usage', '查询会话已关闭', { code: 'query_error' })

  const run = async (sql: string, opts: SandboxRunOptions = {}): Promise<SandboxResult> => {
    if (closed) throw closedError()
    const limit = opts.limit ?? DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
      throw sandboxError('usage', `limit 必须是 1–10000 的整数（收到 ${String(opts.limit)}）`, { code: 'query_error' })
    }
    const timeoutMs = opts.timeoutMs ?? 30_000
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
      throw sandboxError('usage', `timeoutMs 必须是非负数（0 = 无超时，收到 ${String(opts.timeoutMs)}）`, { code: 'query_error' })
    }
    const analysis = analyzeStatement(sql)
    const isExplain = analysis.keyword === 'EXPLAIN'
    const body = stripTrailingSemicolon(sql)
    const text = isExplain ? body : `SELECT * FROM (${body}) AS qiyu_sub LIMIT ${limit + 1}`
    const params = mysqlSandboxParams(opts.params ?? [])

    return runExclusive(async () => {
      if (closed) throw closedError()
      const c = await connect()
      const timeoutHint = opts.timeoutHint ?? DEFAULT_TIMEOUT_HINT
      try {
        await c.query({ sql: `SET SESSION MAX_EXECUTION_TIME = ${timeoutMs}` })
      } catch (e) {
        await dropConn()
        throw openError(e, shown)
      }
      // ② 事务层：START … ROLLBACK 构成不可分割的临界区（runExclusive 保证不交错）。
      try {
        await c.query({ sql: 'START TRANSACTION READ ONLY' })
      } catch (e) {
        await dropConn()
        throw openError(e, shown)
      }
      try {
        let rows: unknown[][]
        let fields: MysqlField[] | undefined
        try {
          // mysql2 原生 `?`（D6）：无论有无参数都直接绑定，不做占位符翻译。
          const r = await c.query(params.length > 0 ? { sql: text, values: params } : { sql: text })
          rows = r[0] as unknown[][]
          fields = r[1] as MysqlField[] | undefined
        } catch (e) {
          // ⚠️ MySQL 的派生表**不允许重名列**（ER_DUP_FIELDNAME 1060），而顶层 SELECT 允许
          // —— `SELECT * FROM a JOIN b ON …`（两边都有同名列，最常见的写法）在包装下必然
          // 失败，服务端裸跑同一条 SQL 却是成功的（Codex recheck27 F5，实测）。被包装
          // 弄坏时退回**不包装**执行，但读取**有界**：结果不再被服务端 LIMIT 收口，
          // 所以走行流只取 `limit + 1` 行（与包装路径同一上限，CodeRabbit recheck27
          // delta major —— 此前的整块缓冲会被一条重名列的大 JOIN 打爆内存）。用户 SQL
          // 自身的重名列错误（如他把重名列查询又套进自己的派生表）照常抛出并按用法错归因。
          if (!isExplain && (e as { code?: unknown })?.code === 'ER_DUP_FIELDNAME') {
            try {
              const r = await runUnwrappedBounded(c, body, params, limit)
              rows = r.rows
              fields = r.fields
            } catch (e2) {
              throw mapExecError(e2, shown, timeoutMs, timeoutHint)
            }
          } else {
            throw mapExecError(e, shown, timeoutMs, timeoutHint)
          }
        }
        const cols = fields?.map((f) => f.name) ?? []
        if (cols.includes('__proto__')) {
          throw sandboxError('internal', '查询结果含无法安全表示的列名 __proto__',
            { code: 'internal', hint: '给该列起别名（AS `其它名字`）后再查询' })
        }
        const names = deduplicateNames(cols)
        let bytes = 0
        const out: Record<string, unknown>[] = []
        for (let r = 0; r < rows.length; r++) {
          if (r >= limit) break
          const vals = rows[r]!
          if (vals.length !== names.length) {
            throw sandboxError('internal', '查询结果的行宽与列数不一致', { code: 'internal' })
          }
          const row: Record<string, unknown> = {}
          for (let i = 0; i < names.length; i++) {
            const v = toJsonSafe(vals[i])
            bytes += cellBytes(v)
            if (bytes > MAX_RESULT_BYTES) {
              throw sandboxError('usage',
                `查询结果超过 ${MAX_RESULT_BYTES / 1024 / 1024} MiB 上限（MySQL 通道）`,
                {
                  code: 'query_error',
                  hint: '缩小结果：减少列/行（加 WHERE、LIMIT），或把大字段排除在 SELECT 列表外',
                })
            }
            row[names[i]!] = v
          }
          out.push(row)
        }
        return { columns: names, rows: out, truncated: rows.length > limit }
      } finally {
        // 成功/失败/超时都回滚（只读事务；ROLLBACK 在释放队列前 await）。
        try { await c.query({ sql: 'ROLLBACK' }) } catch (e) {
          await dropConn()
          void e
        }
      }
    })
  }

  return {
    backend: 'mysql',
    run,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await runExclusive(async () => { await dropConn() })
    },
  }
}

function openError(e: unknown, shown: string): Error {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
  if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_BAD_DB_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR'
    || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH'
    || code === 'EAI_AGAIN' || code === 'ER_NOT_SUPPORTED_AUTH_MODE') {
    return sandboxError('store_not_initialized', `无法连接 MySQL（${code}）：${shown}`, {
      code: 'store_not_initialized',
      hint: '检查连接串（主机/端口/库名/账号）与数据库是否在运行；只读命令建议使用只有 SELECT 权限的账号',
    })
  }
  const msg = e instanceof Error ? e.message : String(e)
  return sandboxError('internal', `无法打开 MySQL 只读会话（${code ?? '未知'}）：${msg}`, {
    code: 'internal', hint: '重新运行命令重试；持续失败请检查连接串与服务端状态',
  })
}

function mapExecError(e: unknown, shown: string, timeoutMs: number, timeoutHint: string): Error {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
  const msg = e instanceof Error ? e.message : String(e)
  if (code === 'ER_QUERY_TIMEOUT') {
    return sandboxError('query_timeout', `查询超过 ${timeoutMs}ms 未完成，已中断`, {
      code: 'query_timeout', hint: timeoutHint,
    })
  }
  // 只读事务拒绝写（1792）。
  if (code === 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION') {
    return sandboxError('usage', `该语句需要写入数据库，已被只读沙箱拒绝：${msg}`, {
      code: 'sandbox_blocked',
      hint: '只读通道不允许任何写操作；写入请用同步命令（qiyu sync run）或 store 写接口',
    })
  }
  if (code === 'ER_TABLEACCESS_DENIED_ERROR' || code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR'
    || code === 'ER_COLUMNACCESS_DENIED_ERROR') {
    return sandboxError('usage', `权限不足：${msg}`, {
      code: 'query_error',
      hint: '当前连接账号缺少对该对象的 SELECT 权限；请让 DBA 授予最小只读权限',
    })
  }
  if (code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR'
    || code === 'ER_PARSE_ERROR' || code === 'ER_SP_DOES_NOT_EXIST'
    // 重名列（1060）：包装层的重名列已由 run 的不包装重试兜住；仍走到这里的是用户
    // 自己的派生表重名 —— 是 SQL 写法问题（usage），不是 CLI 内部故障（Codex recheck27 F5）。
    || code === 'ER_DUP_FIELDNAME') {
    // 交给 errors.ts 细化：表/列候选、语法错措辞（cause 原文）。
    return sandboxError('usage', `查询执行失败（底层：${msg}）`, { code: 'query_error', cause: e })
  }
  if (code === 'PROTOCOL_CONNECTION_LOST' || code === 'ECONNRESET' || code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
    return sandboxError('internal', `MySQL 连接已失效（${code}）：${shown}`, {
      code: 'internal', hint: '重新运行命令（会话会重新连接）',
    })
  }
  return sandboxError('internal', `查询执行失败（底层：${msg}）`, { code: 'internal' })
}
