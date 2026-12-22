// src/query/sandbox-sqlite.ts —— SQLite 只读沙箱会话（C2-read D1–D8/D11）。
//
// 与 `query/sandbox.ts`（DuckDB）实现同一个 `SandboxSession` 契约，差别全部来自
// SQLite 的真实行为：
//   · better-sqlite3 是同步 API，进程内无法打断长查询（`worker.terminate()` 实测
//     也要等原生调用返回）—— 所以查询在**子进程**（`sqlite-read-child.mjs`）里执行，
//     超时由父进程 `SIGKILL` 实现（实测 35ms 退出、文件锁随内核释放）。
//   · 三层防护的等效形态见子进程文件头；本文件负责**父进程侧**的唯一实现：
//     关键字白名单闸门、串行队列、超时计时、BUSY/LOCKED 重试、错误翻译、行组装。
//   · 生成式 SQL 的方言差异不在这里（`query/dialect.ts` 与 `store/catalog.ts`）。
import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { BackendName, StoreConfig } from '../store/types.js'
import {
  DEFAULT_TIMEOUT_HINT,
  type SandboxResult,
  type SandboxRunOptions,
  type SandboxSession,
} from './session.js'
import { sandboxError } from './sandbox-error.js'
import { deduplicateNames } from './column-names.js'
import { retryWithBackoff } from '../store/retry.js'
import { assertSqliteNodeVersion, sqliteDepError, sqliteNotInitialized } from '../store/sqlite-runtime.js'
import { storeInitCommand } from '../output.js'

/** 子进程入口：vitest（src/query/…）与发布包（dist/query/…）两态都用相对定位。 */
export const SQLITE_READ_CHILD_PATH = fileURLToPath(new URL('./sqlite-read-child.mjs', import.meta.url))

export interface SqliteSandboxDeps {
  /** 测试注入（默认 `child_process.fork`）。 */
  forkChild?: (path: string) => ChildProcess
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** 允许的语句头（C2-read D4；`stmt.readonly` 不可作判据，见设计文档 P3）。 */
const ALLOWED_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES', 'EXPLAIN'])

/**
 * `EXPLAIN` 之后是否紧跟 `PRAGMA` / `ATTACH` / `DETACH` / `VACUUM`（C2-read D16）。
 *
 * ⚠️ 实测（2026-12-02）：`EXPLAIN PRAGMA query_only=OFF` 返回 `reader=true` 满行结果 ——
 * 它**真的执行**了 PRAGMA（会话 `query_only` 变成 0 可回读），且结果列是 PRAGMA 的输出，
 * `SANDBOX-BLOCKED` 被当成数据。即「EXPLAIN 不执行正文」不适用于这些语句；`VACUUM INTO` /
 * `ATTACH` 经 `EXPLAIN QUERY PLAN` 不执行、普通 `EXPLAIN` 是语法错。只读 + query_only 挡住
 * 写，但挡不住同一个只读连接上的query_only 关闭、临时库 ATTACH 与内建文件读写（只读连接上
 * `load_extension` 失败，但 `pragma_*` 覆盖 sqlite3 内建虚拟表）。所以这一家（PRAGMA/ATTACH/
 * DETACH/VACUUM）在闸门处直接拒绝，hint 指向表值函数写法。
 */
const EXPLAIN_BLOCKED_INNER = new Set(['PRAGMA', 'ATTACH', 'DETACH', 'VACUUM'])

/**
 * EXPLAIN 的「目标语句」关键字。SQLite 的 EXPLAIN 语法是 `EXPLAIN [QUERY ]PLAN <语句>`
 * （沿 statement-start，`EXPLAIN` 自身也可再嵌套一次）—— 取过程前缀之后再读目标关键字，
 * 不能再把 `PLAN` 当成目标（否则 `EXPLAIN QUERY PLAN PRAGMA …` 会漏判）。
 */
export function explainTarget(sql: string): string | null {
  if (firstSqlKeyword(sql) !== 'EXPLAIN') return null
  // 从首个非注释字符起，依次吃掉前置的 EXPLAIN / QUERY PLAN 记号。
  let i = 0
  const skipSpaceComments = (): void => {
    for (;;) {
      while (i < sql.length && /\s/.test(sql[i])) i += 1
      if (sql.startsWith('--', i)) { while (i < sql.length && sql[i] !== '\n') i += 1; continue }
      if (sql.startsWith('/*', i)) { const e = sql.indexOf('*/', i + 2); i = e === -1 ? sql.length : e + 2; continue }
      return
    }
  }
  const word = (): string | null => {
    skipSpaceComments()
    const m = /^[A-Za-z_]+/.exec(sql.slice(i))
    return m === null ? null : m[0].toUpperCase()
  }
  const eat = (): void => { const m = /^[A-Za-z_]+/.exec(sql.slice(i)); i += m === null ? 0 : m[0].length }
  for (;;) {
    const w = word()
    if (w === 'EXPLAIN') { eat(); continue }
    if (w === 'QUERY') {
      eat()
      if (word() === 'PLAN') { eat(); continue }
      return 'QUERY'
    }
    if (w === 'PLAN') { eat(); continue }
    return w
  }
}

/** 剥注释/空白后的「下一个非注释单词」；无则 null。 */
function keywordAfter(text: string): string | null {
  let i = 0
  const skip = (): void => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i += 1
      if (text.startsWith('--', i)) { while (i < text.length && text[i] !== '\n') i += 1; continue }
      if (text.startsWith('/*', i)) { const e = text.indexOf('*/', i + 2); i = e === -1 ? text.length : e + 2; continue }
      break
    }
  }
  skip()
  if (i >= text.length) return null
  const m = /^[A-Za-z_]+/.exec(text.slice(i))
  return m === null ? null : m[0].toUpperCase()
}

/**
 * 已知的**危险语句头**：这些在 prepare 之前就拒绝，并给出 sandbox_blocked。
 * 其余未知单词交给 prepare 报语法错（`SELEC 1` 应得到「SQL 语法错误」而不是
 * 「沙箱不接受 SELEC 语句」——后者把拼写错误说成沙箱限制，Agent 会去改写法而不是改拼写）。
 * 这条分支不承担安全责任：未知语句到了库层也会被只读 + query_only 挡住。
 */
const KNOWN_BLOCKED_KEYWORDS = new Set([
  // 事务控制：只读会话里没有可写事务，BEGIN 只会撞 query_only，直接拒绝并说明。
  'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'DROP', 'ALTER', 'TRUNCATE',
  'ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'ANALYZE', 'REINDEX', 'BEGIN', 'COMMIT',
  'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'LOAD', 'INSTALL', 'COPY', 'EXPORT',
])

/**
 * 剥掉前导空白与 SQL 注释后取第一个关键字（**唯一实现点**）。
 * 返回 null 表示「没有有效内容」（空串 / 纯空白 / 纯注释）。
 * 不处理引号里的伪关键字：语句头位置不可能出现字面量，`prepare` 会先报语法错。
 */
export function firstSqlKeyword(sql: string): string | null {
  let i = 0
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i])) i += 1
    if (sql.startsWith('--', i)) {
      // ⚠️ SQLite 的行注释**只到 LF**（`\r` 不算结束；实测 `--\rSELECT\nPRAGMA …` 的
      // prepare 报文是「PRAGMA 那行」的语法错，说明整段 `--\rSELECT` 只是注释）。
      // 把 `\r` 当行尾会让扫描器把注释内容当成语句头，与真正交给库执行的语句不一致。
      while (i < sql.length && sql[i] !== '\n') i += 1
      continue
    }
    if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2)
      if (end === -1) return null // 未闭合块注释：没有可执行内容
      i = end + 2
      continue
    }
    break
  }
  const m = /^[A-Za-z_]+/.exec(sql.slice(i))
  return m === null ? null : m[0].toUpperCase()
}

interface ChildReply {
  type: string
  id?: number
  columns?: string[]
  rows?: unknown[][]
  truncated?: boolean
  code?: string
  message?: string
  stage?: string
  retryable?: boolean
}

interface Pending {
  resolve: (r: SandboxResult) => void
  reject: (e: unknown) => void
  timer?: ReturnType<typeof setTimeout>
  timeoutMs: number
  timeoutHint?: string
}

function busyError(cfg: StoreConfig): Error {
  return sandboxError(
    'store_locked',
    `数据库被写进程占用（等待 ${cfg.readOnlyRetryMs}ms 后超时）：${cfg.path}`,
    {
      retryable: true,
      hint: '请稍后重试；等待上限可经配置文件 profiles.<name>.store.readOnlyRetryMs（默认 30000 毫秒）调整，或用 --db 指向其他数据库文件',
    },
  )
}

/** 子进程错误码 → 契约错误（busy 类带 retryable，交给重试预算）。 */
function mapChildError(cfg: StoreConfig, code: string, msg: string): Error {
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return busyError(cfg)
  if (code === 'SQLITE_READONLY' || /attempt to write a readonly database/.test(msg)) {
    return sandboxError('usage', '该语句需要写入数据库，已被只读沙箱拒绝', {
      code: 'sandbox_blocked',
      hint: '只读沙箱只允许 SELECT / WITH / VALUES / EXPLAIN；写操作、ATTACH/DETACH、PRAGMA、'
        + 'VACUUM 与临时表都会被拒绝。查看表结构请用 SELECT * FROM pragma_table_info(\'表名\')',
    })
  }
  if (/more than one statement/.test(msg)) {
    return sandboxError('usage', '一次只接受一条语句（检测到多条）', {
      code: 'sandbox_blocked',
      hint: '多语句会被逐条执行；请拆成多次查询',
    })
  }
  if (/contains no statements/.test(msg)) {
    // 走到这里语句头已过闸门（合法形态如 `EXPLAIN -- x` 后面没有正文）：prepared 才是权威判据。
    return sandboxError('usage', 'SQL 为空或无有效语句', {
      code: 'query_error',
      hint: '语句头之后没有可执行的正文；请补全查询，例如 SELECT 1',
    })
  }
  if (/parameter values were provided/.test(msg)) {
    return sandboxError('usage', `SQL 参数个数不匹配：${msg}`, {
      code: 'query_error',
      hint: '请把过滤条件写成字面量；参数化查询仅供 CLI 内部代码使用',
    })
  }
  if (/not authorized/.test(msg)) {
    return sandboxError('usage', '扩展加载已被只读沙箱禁用', {
      code: 'sandbox_blocked',
      hint: 'load_extension() 与任何扩展安装/加载在只读沙箱里都不可用；请改用库内的表与内置函数',
    })
  }
  // `unrecognized token: "…"` / `malformed JSON` / `no such module` 也是用户 SQL 或数据层面的
  // 可读错误（Codex spec 评审 M5：此前落到 internal 兜底）。判据锚报文**开头**，只认 SQLite
  // 自己的类别前缀，避免回显文本伪造（与 `query/native-error.ts` 同一条纪律）。
  if (/^\s*(?:near\s|no such (?:table|column|function|module)\b|unrecognized token\b|incomplete input\b|malformed\b|syntax error\b)/i.test(msg)) {
    // cause 挂原生原文：`query/errors.ts` 从原文补算表/列候选与中文消息（裁决 R9 同款）。
    return sandboxError('usage', `SQL 无法执行：${msg}`, {
      code: 'query_error',
      hint: '请检查表名、列名与 SQL 语法',
      cause: Object.assign(new Error(msg), { code }),
    })
  }
  if (code === 'SELF_CHECK_FAILED') {
    return sandboxError('internal', `只读沙箱自检失败：${msg}`, {
      code: 'internal',
      hint: '当前 SQLite 版本的 PRAGMA 行为可能已变化；请报告此问题，不要在只读沙箱里执行改配置的语句',
    })
  }
  if (code === 'NON_READER_EXECUTED') {
    return sandboxError('internal', '只读沙箱内执行了没有结果列的语句（应已被只读层拒绝）', {
      code: 'internal',
      hint: '请报告此问题；不要在只读沙箱里执行写语句',
    })
  }
  return sandboxError('internal', `查询执行失败（底层：${msg}）`, {
    code: 'internal',
    hint: '请检查查询条件；若反复出现请报告此问题',
    cause: Object.assign(new Error(msg), { code }),
  })
}

/** open-failed → 契约错误。 */
function mapOpenFailed(cfg: StoreConfig, m: ChildReply): Error {
  const code = m.code ?? 'SQLITE_ERROR'
  const msg = m.message ?? ''
  if (m.stage === 'driver') {
    const e = Object.assign(new Error(msg), { code: m.code ?? 'MODULE_NOT_FOUND' })
    return sqliteDepError(e)
  }
  if (m.stage === 'locked' || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return busyError(cfg)
  if (code === 'SQLITE_NOTADB' || /file is not a database/.test(msg)) {
    return sqliteNotInitialized('目标文件不是 SQLite 数据库文件', cfg.path,
      '确认 --db 指向 SQLite 数据库文件；若该文件是 DuckDB 库，请用 --backend duckdb（或去掉 --backend）')
  }
  if (code === 'SELF_CHECK_FAILED') {
    return sandboxError('internal', `只读沙箱自检失败：${msg}`, {
      code: 'internal',
      hint: '当前 SQLite 版本的 PRAGMA 行为可能已变化；请报告此问题，不要在此状态下查询',
    })
  }
  return sqliteNotInitialized('无法打开 SQLite 数据库文件', cfg.path,
    '确认路径存在且是普通文件；新库请先运行 ' + storeInitCommand(cfg.path, cfg.profileFlag, 'sqlite'))
}

/**
 * 目录查询里「单个对象查不出列」是否只是**对象定义本身**的问题（SQLite：引用已删底表的
 * view → `no such table` / `no such column` / `malformed database schema`）。其余成因
 * （撞锁耗尽、超时、子进程崩溃）是运行状况问题，调用方必须原样抛出、不得降级成
 * 「该对象列未知」（CodeRabbit 2026-12-02：写者持锁期间 `db tables` 会把每张表都说成缺列）。
 * 唯一实现点：`store-precheck.ts` 的 catalogColumns 用它分流。
 */
export function isObjectDefinitionFailure(e: unknown): boolean {
  // 先排除结构化运行状况错误：它们自带 kind/retryable，而外层 message 会拼进用户给的
  // 路径（路径里可以有 `no such table` 字样，CodeRabbit 2026-12-02）。
  // 有 cause 时以 cause 为准（sandbox 把原生报文挂在 cause 上，外层 kind 是分类结果）；
  // 没有 cause 时，带 kind 的错误就是已分类的运行状况错误，不是对象定义问题。
  const tagged = (e !== null && typeof e === 'object' ? e : {}) as { kind?: unknown; retryable?: unknown; cause?: unknown }
  if (tagged.cause === undefined) {
    if (tagged.kind !== undefined) return false
    if (tagged.retryable === true) return false
  } else if (tagged.retryable === true && !(tagged.cause instanceof Error)) {
    return false
  }
  // 只看原生报文本身（sandbox 会把原文挂在 cause 上）。
  const native = tagged?.cause instanceof Error ? tagged.cause.message : (e instanceof Error ? e.message : String(e))
  return /^\s*no such (table|column):|malformed database schema/.test(native)
}

export async function openSqliteSandbox(
  cfg: StoreConfig, deps: SqliteSandboxDeps = {},
): Promise<SandboxSession> {
  const backend: BackendName = 'sqlite'
  assertSqliteNodeVersion()
  const forkChild = deps.forkChild ?? ((p: string) => fork(p, [], {
    // stdout/stderr 必须 ignore：子进程输出会污染父进程「stdout 只出 JSON」的契约。
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    // 不继承 vitest/调试器的 execArgv：`--experimental-vm-modules` 等会改变子进程行为。
    execArgv: [],
    // 独立进程组：父进程被 SIGINT 打断（Ctrl-C 发往前台进程组）时子进程不跟着死，
    // 由父进程的 `close()` / 退出钩子统一 SIGKILL —— 否则「事件循环空闲时断开」与
    // 「子进程组被连坐」两条路径会互相干扰。
    detached: process.platform !== 'win32',
  }))
  // 父进程退出时杀掉当前/启动中的子进程。`exit` 钩子在正常返回与 `process.exit()` 时都跑；
  // ⚠️ **默认的 SIGINT（Ctrl-C）/ SIGTERM 不会触发 `exit` 事件**（2026-12-02 实测：Node 24
  // 收到 SIGINT 直接终止，exit 监听器不执行），而子进程以独立进程组启动、也收不到前台组的
  // SIGINT —— 所以必须自己接管这两个信号：先清理（走与 close 相同的路径），再按 Node
  // 默认语义退出（SIGINT → 130、SIGTERM → 143）。
  const onParentExit = (): void => {
    if (current !== null) kill(current)
    for (const c of starting) kill(c)
  }
  const onSignal = (sig: 'SIGINT' | 'SIGTERM'): void => {
    // 启动阶段收到信号时真实 close 还没赋值（默认桩只置关闭标志）：清理交给 onParentExit。
    if (!closed) void close()
    process.removeListener('exit', onParentExit)
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    process.exit(sig === 'SIGINT' ? 130 : 143)
  }
  const onSigint = (): void => onSignal('SIGINT')
  const onSigterm = (): void => onSignal('SIGTERM')
  const untrack = (): void => {
    process.removeListener('exit', onParentExit)
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
  }
  process.once('exit', onParentExit)
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)

  let closed = false
  let close: () => Promise<void> = async () => { closed = true }
  let current: ChildProcess | null = null
  /** 已启动、尚未就绪的子进程（超时后惰性重启期间的 `spawnOnce` 在这里可见）。 */
  const starting = new Set<ChildProcess>()
  let nextId = 0
  const pending = new Map<number, Pending>()
  let chain: Promise<unknown> = Promise.resolve()

  const kill = (child: ChildProcess): void => {
    try { child.kill('SIGKILL') } catch { /* 已退出 */ }
  }

  const failAllPending = (reason: Error): void => {
    for (const [id, p] of pending) {
      pending.delete(id)
      if (p.timer !== undefined) clearTimeout(p.timer)
      p.reject(reason)
    }
  }

  const settle = (id: number, fn: (p: Pending) => void): void => {
    const p = pending.get(id)
    if (p === undefined) return
    pending.delete(id)
    if (p.timer !== undefined) clearTimeout(p.timer)
    fn(p)
  }

  const toResult = (reply: ChildReply): SandboxResult => {
    const columns = deduplicateNames(reply.columns ?? [])
    if (columns.includes('__proto__')) {
      // 与 DuckDB 路径同一条错误：驱动把 `__proto__` 映射成原型属性，取不到值。
      throw sandboxError('internal', '查询结果含无法安全表示的列名 __proto__'
        + '（驱动把该名字映射成了对象原型属性，取不到值）', {
        code: 'internal',
        hint: '请给该列起别名后重试，例如 SELECT "__proto__" AS proto_col …',
      })
    }
    const rawRows = reply.rows ?? []
    const rows: Record<string, unknown>[] = rawRows.map((arr) => {
      if (arr.length !== columns.length) {
        throw sandboxError('internal', '查询结果的行宽与列数不一致', {
          code: 'internal',
          hint: '请报告此问题（子进程协议异常）',
        })
      }
      const row: Record<string, unknown> = {}
      for (let i = 0; i < columns.length; i++) row[columns[i]] = arr[i]
      return row
    })
    return { columns, rows, truncated: reply.truncated === true }
  }

  const closedError = (): Error => sandboxError('usage', '数据库连接已关闭', { code: 'query_error' })


  const route = (msg: ChildReply): void => {
    if (msg.type === 'result' && typeof msg.id === 'number') {
      settle(msg.id, (p) => {
        try { p.resolve(toResult(msg)) } catch (e) { p.reject(e) }
      })
    } else if (msg.type === 'error' && typeof msg.id === 'number') {
      settle(msg.id, (p) => p.reject(mapChildError(cfg, msg.code ?? 'SQLITE_ERROR', msg.message ?? '')))
    }
  }

  /** 启动一个子进程并等待 ready；失败时杀掉它并抛已分类错误。 */
  const spawnOnce = (): Promise<ChildProcess> => new Promise((resolve, reject) => {
    let child: ChildProcess
    try { child = forkChild(SQLITE_READ_CHILD_PATH) } catch (e) { reject(sqliteDepError(e)); return }
    starting.add(child)
    let settled = false
    const fail = (err: unknown): void => {
      if (settled) return
      settled = true
      starting.delete(child)
      kill(child)
      reject(err)
    }
    child.on('error', (e) => fail(sqliteDepError(e)))
    child.on('exit', (code, signal) => {
      if (!settled) {
        fail(sandboxError('internal', `SQLite 读子进程在就绪前退出（code=${String(code)}, signal=${String(signal)}）`, {
          code: 'internal',
          hint: '请重试；若反复出现请报告此问题',
        }))
        return
      }
      if (child !== current) return
      current = null
      failAllPending(sandboxError('internal', `SQLite 读子进程意外退出（code=${String(code)}, signal=${String(signal)}）`, {
        code: 'internal',
        hint: '请重试；若反复出现请报告此问题',
      }))
    })
    child.on('message', (m: ChildReply) => {
      if (!settled) {
        if (m?.type === 'ready') {
          settled = true
          starting.delete(child)
          // 就绪与 close 同时发生（CodeRabbit 2026-12-02）：会话已关就杀掉这个替代子进程，
          // 不能装进 current 再让它执行查询。
          if (closed) {
            kill(child)
            reject(closedError())
            return
          }
          resolve(child)
        }
        else if (m?.type === 'open-failed') fail(mapOpenFailed(cfg, m))
        return
      }
      route(m)
    })
    try { child.send({ type: 'open', path: cfg.path }) } catch (e) { fail(sandboxError('internal', `无法与 SQLite 读子进程通信：${String(e)}`, { code: 'internal' })) }
  })

  /** 打开：撞锁按 readOnlyRetryMs 重试；其余失败直接交回。 */
  const openWithRetry = async (): Promise<ChildProcess> => retryWithBackoff({
    tryOpen: spawnOnce,
    isRetryable: (e) => (e as { retryable?: boolean }).retryable === true,
    maxMs: cfg.readOnlyRetryMs,
    attemptMs: cfg.readOnlyRetryMs,
    onAbandoned: (child) => kill(child),
    sleep: deps.sleep,
    now: deps.now,
  })

  try {
    current = await openWithRetry()
  } catch (e) {
    // 打开失败就没有会话、调用方也不会 close()：在重抛前撤掉 exit 钩子并杀掉启动中的子进程，
    // 否则同一进程里反复失败会累积监听器与闭包（CodeRabbit 2026-12-02）。
    untrack()
    for (const c of starting) kill(c)
    starting.clear()
    // 打开超时与撞锁是同一类后果（等不到库）——与 DuckDB 侧 `openSandbox` 同口径。
    if ((e as { timedOut?: boolean }).timedOut === true) throw busyError(cfg)
    throw e
  }

  /** 一次查询交换（不含重试）。 */
  /** 惰性重启的并发共享：多条请求同时撞上「子进程已死」时只启动一个替代子进程。 */
  let spawning: Promise<ChildProcess> | null = null
  const ensureCurrent = async (): Promise<ChildProcess> => {
    if (current !== null) return current
    if (spawning === null) {
      spawning = spawnOnce().finally(() => { spawning = null })
    }
    current = await spawning
    if (closed) { kill(current); current = null; throw closedError() }
    return current
  }

  const attempt = async (sql: string, opts: SandboxRunOptions): Promise<SandboxResult> => {
    const child = await ensureCurrent()
    const params = opts.params ?? []
    const limit = opts.limit ?? 1000
    const timeoutMs = opts.timeoutMs ?? 30000
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
      throw sandboxError('usage', `limit 必须是 1–10000 的整数（收到 ${String(opts.limit)}）`, { code: 'query_error' })
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw sandboxError('usage', `timeoutMs 必须是非负数（0 = 无超时，收到 ${String(opts.timeoutMs)}）`, { code: 'query_error' })
    }
    return await new Promise<SandboxResult>((resolve, reject) => {
      const id = ++nextId
      const entry: Pending = { resolve, reject, timeoutMs, ...(opts.timeoutHint !== undefined ? { timeoutHint: opts.timeoutHint } : {}) }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          // 同步原生调用无法从进程内打断 —— 唯一有界手段是杀掉子进程（设计文档 P1/P2）。
          pending.delete(id)
          if (current === child) { current = null; kill(child) }
          reject(sandboxError('query_timeout', `查询超过 ${timeoutMs}ms 未完成，已中断`, {
            code: 'query_timeout',
            hint: opts.timeoutHint ?? DEFAULT_TIMEOUT_HINT,
          }))
        }, timeoutMs)
      }
      pending.set(id, entry)
      try {
        child.send({ type: 'query', id, sql, params, limit })
      } catch (e) {
        settle(id, (p) => p.reject(sandboxError('internal', `无法与 SQLite 读子进程通信：${String(e)}`, {
          code: 'internal', hint: '请重试；若反复出现请报告此问题',
        })))
      }
    })
  }

  const run = (sql: string, opts: SandboxRunOptions = {}): Promise<SandboxResult> => {
    const task = chain.then(async (): Promise<SandboxResult> => {
      if (closed) throw sandboxError('usage', '数据库连接已关闭', { code: 'query_error' })
      const keyword = firstSqlKeyword(sql)
      if (keyword === null) {
        throw sandboxError('usage', 'SQL 为空或无有效语句', {
          code: 'query_error',
          hint: '请提供一条查询；--sql 要传给工具的是 SQL 文本本身，注释与空白不算语句',
        })
      }
      if (keyword === 'EXPLAIN') {
        // 尾部语句是 unknown 词（如 `EXPLAIN ANALYZE …`）时直接交 prepare：SQLite 会报
        // 语法错，比在这里编一个「沙箱不接受」的成因更诚实。
        const inner = explainTarget(sql)
        if (inner !== null && EXPLAIN_BLOCKED_INNER.has(inner)) {
          throw sandboxError('usage', `只读沙箱不接受 EXPLAIN ${inner} 语句`, {
            code: 'sandbox_blocked',
            hint: 'EXPLAIN 只接受查询计划（EXPLAIN SELECT … / EXPLAIN QUERY PLAN SELECT …）；'
              + '查看表结构请用 SELECT * FROM pragma_table_info(\'表名\')',
          })
        }
      }
      if (!ALLOWED_KEYWORDS.has(keyword) && KNOWN_BLOCKED_KEYWORDS.has(keyword)) {
        throw sandboxError('usage', `只读沙箱不接受 ${keyword} 语句`, {
          code: 'sandbox_blocked',
          hint: '只允许只读查询：SELECT / WITH / VALUES / EXPLAIN；'
            + 'ATTACH/DETACH、PRAGMA、VACUUM、写语句与多语句一律拦截。'
            + '查看表结构请用 SELECT * FROM pragma_table_info(\'表名\')',
        })
      }
      return await retryWithBackoff({
        tryOpen: () => attempt(sql, opts),
        isRetryable: (e) => (e as { retryable?: boolean }).retryable === true,
        maxMs: cfg.readOnlyRetryMs,
        sleep: deps.sleep,
        now: deps.now,
      })
    })
    chain = task.then(() => undefined, () => undefined)
    return task
  }

  close = async (): Promise<void> => {
    if (closed) return
    closed = true
    untrack()
    failAllPending(sandboxError('usage', '数据库连接已关闭', { code: 'query_error' }))
    // 启动中的替代子进程连同当前子进程一起杀，并**一起**做有界等待（CodeRabbit
    // 2026-12-02：只杀不等会让 close() 返回时进程还活着）。
    const all: ChildProcess[] = [...starting]
    if (current !== null) all.push(current)
    starting.clear()
    current = null
    const exits = all.map((c) => new Promise<void>((resolve) => {
      if (c.exitCode !== null || c.signalCode !== null) { resolve(); return }
      c.once('exit', () => resolve())
      kill(c)
    }))
    // 有界等待：子进程已被 SIGKILL，正常 1s 内退出；卡住也不拖住命令退出。
    await Promise.race([
      Promise.all(exits).then(() => undefined),
      new Promise<void>((r) => setTimeout(r, 1000)),
    ])
  }

  return { backend, run, close }
}
