// src/query/sandbox-postgres.ts —— PostgreSQL 只读沙箱会话（C2-pg D9–D13）。
//
// 与 sandbox.ts（DuckDB）/ sandbox-sqlite.ts 实现同一个 `SandboxSession` 契约。
// 与 SQLite 不同：PG 查询可被**服务端** statement_timeout 取消且连接可继续用
//（2026-12-03 实测 57014 后 SELECT 仍正常），所以不需要子进程。
//
// 三层防护（spec D10）：
//   ① 语句层：词法级单语句判据（PG 的简单协议会**执行多条语句**，实测）+ 语句头白名单
//      SELECT/WITH/VALUES/EXPLAIN + EXPLAIN ... ANALYZE 拒绝（会执行内层）。
//   ② 事务层：每次 run 在会话串行临界区内发三条协议消息 BEGIN READ ONLY → 语句 → ROLLBACK；
//      当前事务的只读性无法被 `set_config` 翻转（实测），会话默认值却可以（实测），
//      所以不能只依赖 `SET default_transaction_read_only`。
//   ③ 权限层：README 的最小权限角色契约（本 CLI 不管理服务端账号）。
import type { StoreConfig } from '../store/types.js'
import type { SandboxResult, SandboxRunOptions, SandboxSession } from './session.js'
import { DEFAULT_TIMEOUT_HINT } from './session.js'
import { sandboxError } from './sandbox-error.js'
import { deduplicateNames } from './column-names.js'
import { isModuleNotFound } from '../store/retry.js'
import { redactConnString } from '../core/db-uri.js'
import { pinPostgresSearchPath } from '../core/pg-session.js'
import { translatePlaceholders } from '../core/placeholders.js'
import { PG_DRIVER_SPEC } from '../store/postgres.js'

const PG_PACKAGE = 'pg'

/** 允许的语句头（与 SQLite/DuckDB 沙箱同一集合）。 */
const ALLOWED_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES', 'EXPLAIN'])

/** 单次结果归一化后的字节上限（D12；LIMIT 只限行，单行巨值仍可暴涨）。 */
export const MAX_RESULT_BYTES = 32 * 1024 * 1024
const DEFAULT_LIMIT = 1000

interface PgField { name: string }
interface PgResult { rows: unknown[][]; fields: PgField[] }
interface PgClient {
  connect(): Promise<void>
  query(cfg: { text: string; values?: unknown[]; rowMode?: 'array' }): Promise<PgResult>
  end(): Promise<void>
}
interface PgTypes { setTypeParser(oid: number, fn: (v: string) => unknown): void }
interface PgModule {
  Client: new (cfg: Record<string, unknown>) => PgClient
  types?: PgTypes
}
export type PgSandboxImporter = () => Promise<unknown>

export interface PgSandboxDeps { importer?: PgSandboxImporter }

// ---------------------------------------------------------------------------
// 语句分析（纯函数，单测不依赖 PG）
// ---------------------------------------------------------------------------

export interface StatementAnalysis {
  keyword: string
  /** EXPLAIN 的目标语句是否是 ANALYZE（会执行内层）→ 闸门拒绝。 */
  explainAnalyze: boolean
}

/**
 * 词法扫描：跳过字符串（含 E-string 与美元引用）、标识符、注释；返回
 * `{ keyword, semicolons, afterSemicolonTokens }` 所需的记号流。
 * 本函数只服务于「语句头 + 是否单语句 + EXPLAIN ANALYZE」三件事。
 */
function scanTokens(sql: string): { words: string[]; statements: number } {
  const words: string[] = []
  let statements = 1
  let afterSemicolon = false
  let i = 0
  const len = sql.length
  const pushWord = (w: string): void => {
    if (afterSemicolon) {
      // 分号之后又出现记号 → 真的多语句（结尾分号/分号后仅有注释不算）。
      statements++
      afterSemicolon = false
    }
    words.push(w)
  }
  while (i < len) {
    const ch = sql[i]!
    if (/\s/.test(ch)) { i++; continue }
    // 行注释：PostgreSQL 的 non_newline = [^\n\r] —— **\r 也终止注释**
    // （2026-12-04 实测：`SELECT 1 --x\r; SELECT 2` 在服务端是两条语句）。
    if (ch === '-' && sql[i + 1] === '-') {
      const m = /[\r\n]/.exec(sql.slice(i))
      i = m === null ? len : i + m.index + 1
      continue
    }
    // 块注释（可嵌套）
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 0
      let j = i
      while (j < len) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; continue }
        if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; if (depth === 0) break; continue }
        j++
      }
      i = j
      continue
    }
    // E-string
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'") {
      i += 2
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
    if (ch === "'") {
      i++
      while (i < len) {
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
      // 带 Q: 前缀保留内容：语句头判据仍把它当「非关键字」（`"SELECT"` 不会被误放行），
      // 而 EXPLAIN 选项判据需要看见 `"analyze"` 这类带引号的选项名（2026-12-04 实测
      // `EXPLAIN ("analyze") SELECT …` 会真的执行内层）。
      pushWord('Q:' + sql.slice(start, Math.max(start, i - 1)))
      continue
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (m !== null) {
        const tag = m[0]
        const close = sql.indexOf(tag, i + tag.length)
        i = close === -1 ? len : close + tag.length
        pushWord('S')
        continue
      }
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

/** 语句头白名单 + 单语句 + EXPLAIN ANALYZE 判据。违反时抛 sandbox_blocked。 */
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
      hint: '这是只读查询通道；写语句/事务控制/DDL/COPY/SET 一律拒绝。'
        + '需要写入请用同步命令（qiyu sync run）或 store 写接口',
    })
  }
  if (statements > 1) {
    throw sandboxError('usage', '一次只接受一条语句（检测到多条）', {
      code: 'sandbox_blocked',
      hint: '把多条语句拆成多次调用：一次只发一条语句（PostgreSQL 的简单协议会真的执行多条，沙箱必须在发送前拒绝）',
    })
  }
  let explainAnalyze = false
  if (keyword === 'EXPLAIN') {
    // EXPLAIN [ ( option [, ...] ) ] statement —— 只看括号参数与紧随的关键字。
    // ⚠️ PostgreSQL 同时接受 **ANALYSE** 拼写与**带引号的选项名**（`EXPLAIN ("analyze") …`），
    // 两者都会真的执行内层（2026-12-04 实测）；判据必须按规范化后的选项名比较。
    const isAnalyze = (w: string): boolean => {
      const name = w.startsWith('Q:') ? w.slice(2) : w
      const up = name.toUpperCase()
      return up === 'ANALYZE' || up === 'ANALYSE'
    }
    let k = 1
    if (words[k] === '(') {
      k++
      while (k < words.length && words[k] !== ')') {
        if (isAnalyze(words[k]!)) explainAnalyze = true
        k++
      }
      k++ // 跳过 ')'
    }
    if (words[k] !== undefined && isAnalyze(words[k]!)) explainAnalyze = true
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
 * 剥掉最后一条语句之后的结尾分号（LIMIT 包裹前）。
 *
 * ⚠️ 不能只看末尾字符：`SELECT 1; -- note` / `SELECT 1; 块注释` / `SELECT 1;;` 都是
 * analyzeStatement 放行的合法单语句（分号后只有空白/注释/分号），但包装成
 * `SELECT * FROM (<sql>) …` 后分号在子查询里是非法的（2026-12-04 独立复核实测）。
 * 这里按词法正向扫描记录最后一个有效记号（字符串/标识符/数字/标点）的结束位置，
 * 结尾的分号与仅跟其后的空白/注释都不算有效记号；字符串/美元引用体内的 `;` 不会误剥。
 */
function stripTrailingSemicolon(sql: string): string {
  let last = 0
  let i = 0
  const len = sql.length
  while (i < len) {
    const ch = sql[i]!
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '-' && sql[i + 1] === '-') {
      const m = /[\r\n]/.exec(sql.slice(i))
      i = m === null ? len : i + m.index + 1
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 0
      let j = i
      while (j < len) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; continue }
        if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; if (depth === 0) break; continue }
        j++
      }
      i = j
      continue
    }
    if (ch === "'" || ch === '"' || ((ch === 'E' || ch === 'e') && sql[i + 1] === "'")) {
      if (ch !== "'" && ch !== '"') i++
      const quote = sql[i]!
      i++
      while (i < len) {
        if (sql[i] === '\\' && quote === "'") { i += 2; continue }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue }
          i++; break
        }
        i++
      }
      last = i
      continue
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (m !== null) {
        const tag = m[0]
        const close = sql.indexOf(tag, i + tag.length)
        i = close === -1 ? len : close + tag.length
        last = i
        continue
      }
    }
    if (ch === ';') { i++; continue }
    last = i + 1
    i++
  }
  return sql.slice(0, last)
}

/** JSON 安全值（与 store/postgres.ts 同一规则）。 */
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

function translatePgParams(values: readonly unknown[]): unknown[] {
  return values.map((v) => v === undefined ? null : typeof v === 'bigint' ? v.toString() : v)
}

export async function openPostgresSandbox(cfg: StoreConfig, deps: PgSandboxDeps = {}): Promise<SandboxSession> {
  let mod: PgModule
  try {
    mod = (await (deps.importer ?? (() => import(PG_PACKAGE)))()) as PgModule
    mod = (mod as unknown as { default?: PgModule }).default ?? mod
  } catch (e) {
    if (isModuleNotFound(e)) {
      throw sandboxError('store_not_initialized', 'PostgreSQL 驱动未安装（可选依赖 pg）', {
        code: 'store_not_initialized',
        hint: `安装后重试：npm install ${PG_DRIVER_SPEC}`,
      })
    }
    throw e
  }

  mod.types?.setTypeParser(1082, (v) => v)
  mod.types?.setTypeParser(1114, (v) => v)
  mod.types?.setTypeParser(1184, (v) => v)
  mod.types?.setTypeParser(17, (v) => '0x' + Buffer.from(v.replace(/^\\x/, ''), 'hex').toString('hex'))

  const shown = redactConnString(cfg.path)
  let client: PgClient | null = null
  let closed = false
  let queue: Promise<void> = Promise.resolve()

  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn)
    queue = p.then(() => undefined, () => undefined)
    return p
  }

  const connect = async (): Promise<PgClient> => {
    if (client !== null) return client
    const c = new mod.Client({ connectionString: cfg.path, connectionTimeoutMillis: 15_000 })
    // 服务端在两次查询之间断开时，pg.Client 会 emit 'error'；没有监听器 Node 会直接
    // 终止进程（2026-12-04 CodeRabbit major）。监听器只把当前 client 标记为失效，
    // 下一次 run 走 connect() 重连。
    ;(c as unknown as { on?: (ev: string, fn: (e: unknown) => void) => void }).on?.('error', () => {
      if (client === c) client = null
      try { void c.end() } catch { /* 忽略 */ }
    })
    try {
      await c.connect()
      await c.query({ text: "SET TIME ZONE 'UTC'" })
      await c.query({ text: 'SET default_transaction_read_only = on' })
      // ⚠️ schema 作用域与写路径一致（Codex recheck26 P2；唯一实现点 core/pg-session.ts）：
      // PG 的未限定名按整条 search_path 解析 —— 不钉死时，`query --sql 'SELECT … FROM tags'`
      // 会读到**别的 schema** 的同名表，而同一个库的 Store 侧报「表不存在」，
      // 同一张表名在两条通道得到两个答案（实测：search_path=qiyu_scope,public 时
      // 读到 public.tags 的一行，退出码 0）。显式 schema 限定的 SQL 不受影响。
      await pinPostgresSearchPath((sql) => c.query({ text: sql, rowMode: 'array' }))
    } catch (e) {
      try { await c.end() } catch { /* 忽略 */ }
      throw openError(e, shown)
    }
    client = c
    return c
  }

  const dropClient = async (): Promise<void> => {
    const c = client
    client = null
    if (c !== null) { try { await c.end() } catch { /* 忽略 */ } }
  }

  const closedError = (): Error => sandboxError('usage', '查询会话已关闭', { code: 'query_error' })

  const run = async (sql: string, opts: SandboxRunOptions = {}): Promise<SandboxResult> => {
    if (closed) throw closedError()
    const limit = opts.limit ?? DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
      throw sandboxError('usage', `limit 必须是 1–10000 的整数（收到 ${String(opts.limit)}）`, { code: 'query_error' })
    }
    // 与 duckdb / sqlite 沙箱同口径：默认 30s（0 仅由调用方显式传入）。
    // 元数据命令（db tables / stats fields / resolve）不传 timeoutMs —— 默认 0 会让
    // statement_timeout=0 完全关掉服务端超时（CodeRabbit 2026-12-04 major）。
    const timeoutMs = opts.timeoutMs ?? 30_000
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
      throw sandboxError('usage', `timeoutMs 必须是非负数（0 = 无超时，收到 ${String(opts.timeoutMs)}）`, { code: 'query_error' })
    }
    const analysis = analyzeStatement(sql)
    const isExplain = analysis.keyword === 'EXPLAIN'
    const body = stripTrailingSemicolon(sql)
    const text = isExplain ? body : `SELECT * FROM (${body}) AS qiyu_sub LIMIT ${limit + 1}`
    const params = translatePgParams(opts.params ?? [])

    return runExclusive(async () => {
      if (closed) throw closedError()
      const c = await connect()
      const timeoutHint = opts.timeoutHint ?? DEFAULT_TIMEOUT_HINT
      try {
        // ② 事务层：三条消息构成不可分割的临界区（runExclusive 保证不交错）。
        await c.query({ text: 'BEGIN READ ONLY' })
      } catch (e) {
        // BEGIN 失败（连接已断）时缓存的 client 不可再用：丢弃，下一次 run 重连。
        await dropClient()
        throw openError(e, shown)
      }
      try {
        await c.query({ text: `SET LOCAL statement_timeout = ${timeoutMs}` })
        let res: PgResult
        try {
          // 生成式 SQL 的 `?` 占位符 → `$n`（D6 唯一实现点）。只在带参数时翻译：
          // 用户 `--sql` 里的 `?` 不静默改写，仍由「参数个数不匹配」拒绝。
          res = await c.query({
            text: params.length > 0 ? translatePlaceholders(text) : text,
            values: params,
            rowMode: 'array',
          })
        } catch (e) {
          throw mapExecError(e, shown, timeoutMs, timeoutHint)
        }
        const cols = res.fields.map((f) => f.name)
        if (cols.includes('__proto__')) {
          throw sandboxError('internal', '查询结果含无法安全表示的列名 __proto__',
            { code: 'internal', hint: '给该列起别名（AS "其它名字"）后再查询' })
        }
        const names = deduplicateNames(cols)
        let bytes = 0
        const rows: Record<string, unknown>[] = []
        for (let r = 0; r < res.rows.length; r++) {
          if (r >= limit) break
          const vals = res.rows[r]!
          if (vals.length !== names.length) {
            throw sandboxError('internal', '查询结果的行宽与列数不一致', { code: 'internal' })
          }
          const row: Record<string, unknown> = {}
          for (let i = 0; i < names.length; i++) {
            const v = toJsonSafe(vals[i])
            bytes += cellBytes(v)
            if (bytes > MAX_RESULT_BYTES) {
              throw sandboxError('usage',
                `查询结果超过 ${MAX_RESULT_BYTES / 1024 / 1024} MiB 上限（PostgreSQL 通道）`,
                {
                  code: 'query_error',
                  hint: '缩小结果：减少列/行（加 WHERE、LIMIT），或把大字段排除在 SELECT 列表外',
                })
            }
            row[names[i]!] = v
          }
          rows.push(row)
        }
        return { columns: names, rows, truncated: res.rows.length > limit }
      } finally {
        // 成功/失败/超时都回滚（只读事务；ROLLBACK 在释放队列前 await）。
        try { await c.query({ text: 'ROLLBACK' }) } catch (e) {
          // ROLLBACK 失败说明连接状态不可信：丢弃连接，下一次 run 重连。
          await dropClient()
          void e
        }
      }
    })
  }

  return {
    backend: 'postgres',
    run,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await runExclusive(async () => { await dropClient() })
    },
  }
}

function openError(e: unknown, shown: string): Error {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
  if (code === '28P01' || code === '3D000' || code === 'ECONNREFUSED' || code === 'ENOTFOUND'
    || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'EAI_AGAIN') {
    return sandboxError('store_not_initialized', `无法连接 PostgreSQL（${code}）：${shown}`, {
      code: 'store_not_initialized',
      hint: '检查连接串（主机/端口/库名/账号）与数据库是否在运行；只读命令建议使用只有 SELECT 权限的角色',
    })
  }
  const msg = e instanceof Error ? e.message : String(e)
  return sandboxError('internal', `无法打开 PostgreSQL 只读会话（${code ?? '未知'}）：${msg}`, {
    code: 'internal', hint: '重新运行命令重试；持续失败请检查连接串与服务端状态',
  })
}

function mapExecError(e: unknown, shown: string, timeoutMs: number, timeoutHint: string): Error {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
  const msg = e instanceof Error ? e.message : String(e)
  if (code === '57014') {
    return sandboxError('query_timeout', `查询超过 ${timeoutMs}ms 未完成，已中断`, {
      code: 'query_timeout', hint: timeoutHint,
    })
  }
  // 只读事务拒绝写（SELECT 里调用写函数、WITH … INSERT 等）。
  if (code === '25006') {
    return sandboxError('usage', `该语句需要写入数据库，已被只读沙箱拒绝：${msg}`, {
      code: 'sandbox_blocked',
      hint: '只读通道不允许任何写操作；写入请用同步命令（qiyu sync run）或 store 写接口',
    })
  }
  if (code === '42501') {
    return sandboxError('usage', `权限不足：${msg}`, {
      code: 'query_error',
      hint: '当前连接角色缺少对该对象的 SELECT 权限；请让 DBA 授予最小只读权限',
    })
  }
  if (code === '42P01' || code === '42703' || code === '42601' || code === '42883') {
    // 交给 errors.ts 细化：表/列候选、语法错措辞、函数不可见（cause 原文）。
    // ⚠️ 42883 与 42P01/42703/42601 一起走这条路，但 errors.ts 的已分类分支里
    // **只补算**表/列不存在与原生语法错 —— 函数不可见那一支此前**永远走不到**
    // （`classifyDuckDbError` 见到已分类错误就早退，2026-12-20 全项目复评 recheck27 P3-5）。
    // 补算加在 `errors.ts` 的已分类分支里（与本处同一套 cause 原文）。
    return sandboxError('usage', `查询执行失败（底层：${msg}）`, { code: 'query_error', cause: e })
  }
  if (code === '57P01' || code === '08006' || code === '08003') {
    return sandboxError('internal', `PostgreSQL 连接已失效（${code}）：${shown}`, {
      code: 'internal', hint: '重新运行命令（会话会重新连接）',
    })
  }
  return sandboxError('internal', `查询执行失败（底层：${msg}）`, { code: 'internal' })
}