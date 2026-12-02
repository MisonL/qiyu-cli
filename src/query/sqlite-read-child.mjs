// src/query/sqlite-read-child.mjs —— SQLite 只读沙箱的**执行子进程**（C2-read D1/D2/D3）。
//
// 为什么是一个子进程而不是 worker_threads：better-sqlite3 是同步 API，长查询会把
// 线程卡在原生调用里；实测 `worker.terminate()` 无法打断这种调用（5M 行递归 CTE
// 请求终止后仍等到查询跑完），而 `SIGKILL` 是内核级终止（实测 35ms 退出、文件锁
// 随即释放、库可立即重开）。超时因此由父进程计时 + 杀进程实现。
//
// 本文件是**纯 JS**（不经 tsc）：vitest 直接运行 `src/query/sqlite-read-child.mjs`，
// 发布包由 `scripts/copy-assets.mjs` 复制到 `dist/query/`。父进程用 import.meta.url
// 相对定位，两种形态都成立。
//
// 三层防护（与 query/sandbox.ts 的 DuckDB 实现等效）：
//   layer3：`readonly + fileMustExist` 打开；
//   layer2：`query_only=ON` + `trusted_schema=OFF` + `hard_heap_limit=1GiB` +
//           `busy_timeout=0`，加固后**回读自检**，不符即拒绝（不降级）；
//   layer1：语句关键字白名单在**父进程**（唯一实现，`sandbox-sqlite.ts`）；本进程
//           不重复实现，只负责执行与报错。
//
// 值归一（D7）：INTEGER 安全范围 → number、超出 → 十进制字符串；REAL → number
// （非有限值 → null，JSON 无法表示）；BLOB → `0x<hex>`；TEXT/NULL 原样。
//
// 协议（JSON IPC）：
//   父→子 { type:'open', path }           子→父 { type:'ready' } | { type:'open-failed', code, message, stage }
//   父→子 { type:'query', id, sql, params, limit }
//                                         子→父 { type:'result', id, columns, rows, truncated } | { type:'error', id, code, message }
//   父→子 { type:'close' }                子退出
import { createRequire } from 'node:module'

/** 1 GiB，对齐 DuckDB 沙箱的 memory_limit（spec D3）。 */
const HARD_HEAP_LIMIT = 1073741824
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

let DatabaseCtor = null
let db = null

function send(msg) {
  try { process.send?.(msg) } catch { /* 父进程已死：随 disconnect 退出 */ }
}

function openFailed(stage, e) {
  send({
    type: 'open-failed',
    stage,
    code: typeof e?.code === 'string' ? e.code : 'SQLITE_ERROR',
    message: e instanceof Error ? e.message : String(e),
  })
}

function loadDriver() {
  if (DatabaseCtor !== null) return DatabaseCtor
  const require = createRequire(import.meta.url)
  const mod = require('better-sqlite3')
  DatabaseCtor = mod?.default ?? mod
  return DatabaseCtor
}

function inInt64(b) {
  return b >= INT64_MIN && b <= INT64_MAX
}

/** 时间/数值解析 UDF：语义对齐 DuckDB 的 TRY_CAST（脏值 → NULL，不抛错）。 */
function registerFunctions(database) {
  database.function('regexp_matches', { deterministic: true }, (s, p) =>
    (s === null || p === null ? null : new RegExp(String(p)).test(String(s)) ? 1 : 0))
  database.function('qiyu_try_int', { deterministic: true }, (x) => {
    if (x === null) return null
    if (typeof x === 'bigint') return inInt64(x) ? x : null
    if (typeof x === 'number') {
      if (!Number.isInteger(x)) return null
      const b = BigInt(x)
      return inInt64(b) ? b : null
    }
    const t = String(x).trim()
    if (!/^[+-]?\d+$/.test(t)) return null
    let b
    try { b = BigInt(t) } catch { return null }
    return inInt64(b) ? b : null
  })
  database.function('qiyu_try_double', { deterministic: true }, (x) => {
    if (x === null) return null
    if (typeof x === 'number') return Number.isFinite(x) ? x : null
    if (typeof x === 'bigint') {
      const n = Number(x)
      return Number.isFinite(n) ? n : null
    }
    const t = String(x).trim()
    if (t === '') return null
    const n = Number(t)
    return Number.isFinite(n) ? n : null
  })
}

function openDatabase(path) {
  let retry = false
  try {
    const Database = loadDriver()
    // 打开阶段的锁冲突交给父进程按 readOnlyRetryMs 重试（busy_timeout 在连接上设置，
    // 打开本身撞 EXCLUSIVE 时由驱动直接报 SQLITE_BUSY）。
    db = new Database(path, { readonly: true, fileMustExist: true })
    db.pragma('query_only = ON')
    db.pragma('trusted_schema = OFF')
    db.pragma('hard_heap_limit = ' + HARD_HEAP_LIMIT)
    db.pragma('busy_timeout = 0')
    registerFunctions(db)
    // 打开期主动探测（C2-core §4.2 同款理由）：better-sqlite3 打开任意文件都不报错，
    // 非 SQLite 文件要到第一次真正读页面时才报 SQLITE_NOTADB；同时这也让「写者持
    // EXCLUSIVE」在打开阶段就以 SQLITE_BUSY 交回父进程（进入 readOnlyRetryMs 重试）。
    db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get()
    const qo = db.pragma('query_only', { simple: true })
    const ts = db.pragma('trusted_schema', { simple: true })
    const hl = db.pragma('hard_heap_limit', { simple: true })
    if (qo !== 1 || ts !== 0 || Number(hl) !== HARD_HEAP_LIMIT) {
      throw Object.assign(
        new Error(`只读沙箱自检失败：query_only=${qo}, trusted_schema=${ts}, hard_heap_limit=${hl}`),
        { code: 'SELF_CHECK_FAILED' },
      )
    }
    send({ type: 'ready' })
  } catch (e) {
    try { db?.close() } catch { /* 清理期错误不掩盖原异常 */ }
    db = null
    const code = typeof e?.code === 'string' ? e.code : 'SQLITE_ERROR'
    // 锁冲突是父进程可重试的；其余（依赖缺失/文件不存在/非 SQLite）不重试。
    retry = code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
    const stage = /Cannot find (?:package|module)|bindings|NODE_MODULE_VERSION/i.test(
      e instanceof Error ? e.message : '',
    ) ? 'driver' : (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' ? 'locked' : 'open')
    send({ type: 'open-failed', stage, retryable: retry, code, message: e instanceof Error ? e.message : String(e) })
  }
}

/** JSON 无法表示的 JS 值在这里收敛（D7）；INTEGER 用 safeIntegers 读成 BigInt 后判定。 */
function normalizeValue(v) {
  if (v === null || v === undefined) return null
  if (typeof v === 'bigint') {
    return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(v) : v.toString()
  }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (Buffer.isBuffer(v)) return '0x' + v.toString('hex')
  if (typeof v === 'string') return v
  return String(v)
}

function runQuery(m) {
  if (db === null) {
    send({ type: 'error', id: m.id, code: 'SESSION_CLOSED', message: '数据库会话未打开' })
    return
  }
  try {
    const st = db.prepare(m.sql)
    // 非只读语句（如 `WITH … INSERT`）没有结果列：用 run() 触发执行，让库层的
    // 「attempt to write a readonly database」原样交回（关键词闸门放行 WITH 是
    // 有意的，写由只读 + query_only 兜底）。
    if (!st.reader) {
      try { st.run(...(Array.isArray(m.params) ? m.params : [])) } catch (e) {
        send({
          type: 'error', id: m.id,
          code: typeof e?.code === 'string' ? e.code : 'SQLITE_ERROR',
          message: e instanceof Error ? e.message : String(e),
        })
        return
      }
      send({ type: 'error', id: m.id, code: 'NON_READER_EXECUTED', message: '只读沙箱内执行了没有结果列的语句' })
      return
    }
    const columns = st.columns().map((c) => c.name)
    const params = Array.isArray(m.params) ? m.params : []
    const limit = m.limit
    const rows = []
    let truncated = false
    // safeIntegers：INTEGER 读成 BigInt，避免驱动默认的 double 转换丢精度（D7）。
    const it = st.raw(true).safeIntegers(true).iterate(...params)
    for (const row of it) {
      if (rows.length >= limit) { truncated = true; break }
      rows.push(row.map(normalizeValue))
    }
    send({ type: 'result', id: m.id, columns, rows, truncated })
  } catch (e) {
    send({
      type: 'error', id: m.id,
      code: typeof e?.code === 'string' ? e.code : 'SQLITE_ERROR',
      message: e instanceof Error ? e.message : String(e),
    })
  }
}

process.on('message', (m) => {
  if (m === null || typeof m !== 'object') return
  if (m.type === 'open') openDatabase(m.path)
  else if (m.type === 'query') runQuery(m)
  else if (m.type === 'close') {
    try { db?.close() } catch { /* 关闭期错误不掩盖退出码 */ }
    process.exit(0)
  }
})
// 父进程死亡（SIGKILL/崩溃）→ IPC 断开 → 自行退出，不留孤儿。
process.on('disconnect', () => {
  try { db?.close() } catch { /* 同上 */ }
  process.exit(0)
})
