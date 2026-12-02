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
//   父进程死亡：IPC 断开 → 退出（同步查询进行中时 disconnect 要等查询返回，见 D15 边界）
import { createRequire } from 'node:module'

/** 1 GiB，对齐 DuckDB 沙箱的 memory_limit（spec D3）。 */
const HARD_HEAP_LIMIT = 1073741824
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

let DatabaseCtor = null
let db = null

function send(msg) {
  try { process.send?.(msg) } catch { /* 父进程已死：由 IPC 错误回调退出 */ }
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
  // 时间比较键：与 DuckDB 的 TIMESTAMPTZ 同口径的**严格**解析。原生 julianday() 会把
  // 非法日期滚动（`2026-02-30` → 3 月 2 日、`T24:00` → 次日，2026-12-02 实测），同一
  // 脏值会一边算合法、一边算脏值。小数秒按十进制精确叠加（原生只有毫秒精度、5 位以上
  // 截断）。纯 JS 计算（UDF 内不能经驱动 prepare/查询：同一连接「busy executing a
  // query」，实测；也不能借 `db.prepare()` 复用语句）。返回值单位与 julianday 一致
  // （天，1970-01-01 00:00Z = 2440587.5）；无法严格解析 → null。数值输入 → null
  // （时间比较键只用于 ISO 文本列；epoch-ms 走 `qiyu_try_int`）。
  // 数字分组下划线（DuckDB 风格 `1_0`）：合法位置是「数字之间」，其余位置（开头/结尾/
  // 连续/紧邻小数点）不剥 —— 剥了会把 `_1` 之类错误地解析成数字。
  const stripDigitSeparators = (t) => t.replace(/(\d)_(?=\d)/g, '$1')
  /**
   * 十进制文本（无符号，已剥分组下划线）→ BigInt，按「远离零」取整（DuckDB 的 BIGINT 转换
   * 规则）。科学计数法转成数字串后走同一路径。指数超过 ±400 时用 double 兜底（那时必然
   * 超出 int64 或归零）。
   */
  const parseDecimal = (body, neg) => {
    let mantissa = body; let exp = 0
    const e = /[eE]([+-]?\d+)$/.exec(body)
    if (e !== null) { mantissa = body.slice(0, e.index); exp = Number(e[1]) }
    // 指数先夹到 ±400，且**保持有效位置不变**：夹断时把尾数同一数量级的位数一起裁掉
    //（`1` + 401 个 0 + `e-401` = 1，夹到 e-400 会变成 10）。尾数指数 ≥ 401 位时结果
    // 必然越出 int64 或归零；此处先判，免得做无界补零（`1e999` / `1e-999`）。
    if (!Number.isFinite(exp)) return 0n
    if (exp > 400) return null
    if (exp < -400) {
      // 有效数字从 0 起、指数 ≤ -401：|x| < 10^-400，只有「尾数 ≥ 0.5·10^(-exp)」才能
      // 取整到 1 —— 尾数位数与 -exp 同量级（调用方允许几百位），不能直接归零。
      const [ip0, fp0 = ''] = mantissa.split('.')
      const raw0 = ((ip0 ?? '') + fp0).replace(/^0+/, '')
      const lead0 = raw0.length === 0 ? 0 : (((ip0 ?? '') + fp0).length - raw0.length)
      // x = raw0 × 10^(exp - lead0 - fp0.length + 1)…：直接比较 raw0 与 5·10^(位数-1)。
      return raw0.length > 0 && raw0[0] >= '5' ? 1n : 0n
    }
    const [ip, fp = ''] = mantissa.split('.')
    // 去掉两端多余前导零后，第 point 个字符（0 起）就是小数点所在处。
    const raw = (ip ?? '') + fp
    if (raw === '') return null
    const leadZeros = raw.search(/[^0]/) === -1 ? raw.length : raw.search(/[^0]/)
    const digits = raw.slice(leadZeros) || '0'
    const point = (ip ?? '').length + exp - leadZeros
    const mag = (() => {
      if (point <= 0) {
        // |x| < 1：远离零取整 → 0.5 及以上为 1，否则 0。
        const lead = '0'.repeat(-point) + digits
        return lead[0] >= '5' ? 1n : 0n
      }
      if (point >= digits.length) return BigInt(digits + '0'.repeat(point - digits.length))
      const intPart = BigInt(digits.slice(0, point))
      return intPart + (digits[point] >= '5' ? 1n : 0n)
    })()
    return neg ? -mag : mag
  }
  const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const parseIsoStrict = (x) => {
    if (x === null || typeof x !== 'string') return null
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2}))?$/.exec(x.trim())
    if (m === null) return null
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3])
    if (mo < 1 || mo > 12 || d < 1) return null
    const dim = mo === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[mo - 1]
    if (d > dim) return null
    let hh = 0; let mi = 0; let ss = 0
    let zoneMin = 0
    if (m[4] !== undefined) {
      hh = Number(m[4]); mi = Number(m[5]); ss = Number(m[6])
      if (hh > 23 || mi > 59 || ss > 59) return null
      if (m[8] !== 'Z') {
        const z = /^([+-])(\d{2}):?(\d{2})$/.exec(m[8])
        if (z === null || Number(z[2]) > 23 || Number(z[3]) > 59) return null
        zoneMin = (z[1] === '-' ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3]))
      }
    }
    // 儒略日：JDN 是当日正午的整数；午夜 = JDN - 0.5，再做北京时间/时区偏移。
    const a = Math.floor((14 - mo) / 12)
    const y2 = y + 4800 - a
    const m2 = mo + 12 * a - 3
    const jdn = d + Math.floor((153 * m2 + 2) / 5) + 365 * y2
      + Math.floor(y2 / 4) - Math.floor(y2 / 100) + Math.floor(y2 / 400) - 32045
    // ⚠️ 精度：被比较/排序的量是 `epochMilli` —— 相对 epoch 的**整毫秒**（~1.8e12，双精度
    // 能精确表示到 ~0.1ms），小数秒超过毫秒的部分只在同一字段内决定先后时由 `frac` 兜底。
    // 不把 2.4e6 的儒略日乘进秒数里（双精度噪声会在午夜边界算错一天）。
    const epochSec = (jdn - 2440588) * 86400 + hh * 3600 + mi * 60 + ss - zoneMin * 60
    // 小数秒按**微秒**并入比较键：整秒 × 1e6 + 微秒，双精度可精确表示到 2^53 微秒
    // （≈ 285 年），毫秒/微秒级边界都能精确比较；第 7 位以后的小数秒不进入比较键
    // （同微秒内的先后不区分 —— 已知边界）。
    const fraction = m[7] === undefined ? 0 : Number('0.' + m[7])
    const micros = m[7] === undefined ? 0 : Number(m[7].padEnd(6, '0').slice(0, 6))
    return { epochSec, fraction, epochMilli: epochSec * 1000000 + micros }
  }
  // ⚠️ 比较键是**毫秒**（不是 julianday 的天数）：方言层的列都叫 `qiyu_julianday`，语义是
  // 「按时刻可比较的数」；毫秒是双精度精确量级，`--since/--until` 的毫秒级边界也能精确比较。
  database.function('qiyu_julianday', { deterministic: true }, (x) => {
    const p = parseIsoStrict(x)
    return p === null ? null : p.epochMilli
  })
  // 上海日历日（`YYYY-MM-DD`）：北京时间 = UTC + 8 小时；JDN 减 2440588 即
  // 1970-01-01 起的天数。Asia/Shanghai 自 1991 年起无夏令时，早于该年的历史时间戳
  // 会与 DuckDB 的 tz 数据库差 1 小时（已知边界，七鱼数据不涉及）。
  // ⚠️ 先把时刻**精确到秒**地取整到上海日，再加小数秒判定是否越过午夜 —— 直接对
  // 儒略日（~2.46e6）加 8/24 再取整，双精度误差会在 `…T15:59:59.999999Z` 这类紧贴
  // 午夜的输入上把日算错一天（CodeRabbit 2026-12-02 实测）。用 UTC 毫秒数：儒略日
  // 相对 1970-01-01 的整秒再换算，避免把儒略日本身乘进毫秒量级。
  database.function('qiyu_shanghai_date', { deterministic: true }, (x) => {
    const p = parseIsoStrict(x)
    if (p === null) return null
    // 与 julianday 的「按原始序列取整」口径一致：整数秒相对 epoch（~1.8e9）计算，
    // 不经过儒略日（~2.4e6）的乘除。
    const days = Math.floor((p.epochSec + 8 * 3600) / 86400)
    return new Date(days * 86400000).toISOString().slice(0, 10)
  })
  // 语义对齐 DuckDB 的 TRY_CAST(text AS BIGINT)（2026-12-02 实测：'0x10'→16、'0b10'→2、
  // '1.0'→1、'1e3'→1000、' 1 '→1、'+1'→1、'-0.5'→-1（远离零取整）、'Infinity'/'NaN'→NULL）。
  // 这些形态若与 DuckDB 分叉，同一列值会在一个后端算「合格时间」、在另一个后端算脏值。
  const roundHalfAway = (n) => (n < 0 ? -Math.round(-n) : Math.round(n))
  const toBigIntFromDouble = (n) => {
    if (!Number.isFinite(n)) return null
    const b = BigInt(roundHalfAway(n))
    return inInt64(b) ? b : null
  }
  database.function('qiyu_try_int', { deterministic: true }, (x) => {
    if (x === null) return null
    if (typeof x === 'bigint') return inInt64(x) ? x : null
    if (typeof x === 'number') return toBigIntFromDouble(x)
    const t = String(x).trim()
    if (t === '') return null
    const neg = t.startsWith('-')
    const sign = neg ? -1n : 1n
    // DuckDB 的 TRY_CAST 接受数字分组下划线（`1_0` → 10，实测）：只允许夹在数字之间；
    // 抽掉分组下划线后按原规则解析。
    const body = stripDigitSeparators(t.replace(/^[+-]/, ''))
    let b
    try {
      if (/^0[xX][0-9a-fA-F]+$/.test(body)) b = BigInt(body)
      else if (/^0[bB][01]+$/.test(body)) b = BigInt(body)
      else if (/^\d+$/.test(body)) b = BigInt(body)
      else if (/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(body)) {
        // 十进制/科学计数：用 BigInt 精确解析（不能先转 double —— `9007199254740993.0`
        // 会丢成 9007199254740992），再按 DuckDB 的**远离零**规则取整。
        const dec = parseDecimal(body, neg)
        if (dec !== null) return inInt64(dec) ? dec : null
        return toBigIntFromDouble(Number(body))
      } else return null
      b *= sign
    } catch { return null }
    return inInt64(b) ? b : null
  })
  // 语义对齐 DuckDB 的 TRY_CAST(text AS DOUBLE)：只认十进制/科学计数法（'0x10'/'0b10' 是
  // **NULL**，而 JS 的 Number() 会把它们解析成 16/2 —— 不收紧就会把非数值字段统计成数字），
  // 'Infinity'/'NaN' 按 DuckDB 接受（输出经 normalizeValue 变成字符串，与 DuckDB 的 JSON 形态一致）。
  database.function('qiyu_try_double', { deterministic: true }, (x) => {
    if (x === null) return null
    if (typeof x === 'number') return x
    if (typeof x === 'bigint') return Number(x)
    const t = String(x).trim()
    if (t === '') return null
    if (/^[+-]?(?:inf|infinity)$/i.test(t)) return t.startsWith('-') ? -Infinity : Infinity
    // ⚠️ 不能返回 JS 的 NaN：SQLite 把 NaN 存成 NULL（与 DuckDB 的 DOUBLE NaN 语义不同）。
    // 返回字符串 'NaN' 让它在 MIN/MAX 里按「文本排序高于一切数字」参与 —— 恰好与 DuckDB
    // 的 NaN 全序（NaN > 所有数字）和 JSON 形态（'NaN'）一致。
    if (/^[+-]?nan$/i.test(t)) return 'NaN'
    const t2 = stripDigitSeparators(t)
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t2)) return null
    return Number(t2)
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
  // DuckDB 的 JSON 形态把非有限 DOUBLE 表示成字符串（实测 'Infinity' / '-Infinity' / 'NaN'）；
  // 这里与它对齐（JSON 本身无法表示这些值）。
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v)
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
    // ⚠️ `EXPLAIN PRAGMA query_only=OFF` 在这条连接上真的执行了 PRAGMA（实测：会话 query_only
    // 变成 0，返回的是 PRAGMA 的满行结果）；`EXPLAIN ATTACH …` 会挂上临时库。父进程的闸门已
    // 拒绝这一家（`EXPLAIN_BLOCKED_INNER`），这里是纵深：执行后核对三条加固 PRAGMA 未被改掉，
    // 被改掉就以 SELF_CHECK_FAILED 交回（映射为 internal），不降级放行。
    const qo = db.pragma('query_only', { simple: true })
    if (qo !== 1) {
      send({ type: 'error', id: m.id, code: 'SELF_CHECK_FAILED', message: `执行后 query_only=${qo}（只读沙箱被关闭）` })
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
// 父进程死亡（SIGKILL/崩溃/正常退出）关闭 IPC 通道 → disconnect → 退出。
// ⚠️ 已知边界（CodeRabbit 2026-12-02 实测，见 spec D15）：子进程**正卡在同步原生调用**
// （长查询）期间收不到 disconnect，会等查询跑完才退出。修复它需要 C 侧父进程句柄监视
// （POSIX 无内建，「再起一个独立进程当看门狗」也要保活手段，不可行）；超时本身会把
// 子进程 SIGKILL，残留窗口只在「父进程被杀且子进程正在长查询」时出现。
process.on('disconnect', () => {
  try { db?.close() } catch { /* 关闭期错误不掩盖退出码 */ }
  process.exit(0)
})
