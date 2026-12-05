// src/core/db-uri.ts —— SQL 连接串（postgres / mysql）的判定与脱敏（唯一实现点）。
//
// C2-pg D2 起 `store.path` 在后端为 postgres 时承载连接串；C2-mysql D2 泛化为
// postgres(ql):// 与 mysql:// 两种 scheme。密码属于凭证：**任何输出**（正常/错误/
// hint/field_notes/日志）都不得出现，连末四位也不出现。脱敏只在本文件实现；
// 调用方（storeLocationOf、store/sync 直接输出的 path）不得各写一份。

/** 是否是 PostgreSQL 连接串（`postgres://` / `postgresql://`，大小写不敏感）。 */
export function isPostgresUri(p: string): boolean {
  return /^postgres(?:ql)?:\/\//i.test(p)
}

/** 是否是 MySQL 连接串（`mysql://`，大小写不敏感）。 */
export function isMysqlUri(p: string): boolean {
  return /^mysql:\/\//i.test(p)
}

/**
 * 是否是任一 SQL 连接串（非文件存储）。凡「path 是文件」的判据（stat、前置检查、
 * 展示形态）都必须先问它——新增后端 scheme 时在这里加一行，调用点不再各写一套。
 */
export function isSqlUri(p: string): boolean {
  return isPostgresUri(p) || isMysqlUri(p)
}

/** 连接串 scheme 的 userinfo 头（脱敏时保留 scheme 与用户名）。 */
const URI_HEAD = /^((?:postgres(?:ql)?|mysql):\/\/)/i

/**
 * 脱敏连接串里的密码：`…://user:secret@host:5432/db` → `…://user:***@host:5432/db`。
 * 非 URI（文件路径）原样返回。无密码（无 userinfo 冒号）也原样返回。
 *
 * 只替换 userinfo 里第一个 `:` 到 `@` 之间的部分：URI 中密码里的 `@` 必须百分号编码，
 * 因此第一个 `@` 一定是 userinfo 的结束符；不做 URL 解析（`new URL` 会抛错并丢掉
 * 原始形态，且会把特殊字符重编码，回显就不再是用户写的那串）。
 */
export function redactConnString(p: string): string {
  if (!isSqlUri(p)) return p
  return redactQueryPasswords(redactUserinfoPassword(p))
}

/** userinfo 里的密码：`scheme://user:secret@host/db` → `scheme://user:***@host/db`。 */
function redactUserinfoPassword(p: string): string {
  const m = /^((?:postgres(?:ql)?|mysql):\/\/)([^/]*)@/i.exec(p)
  if (m === null) return p
  const head = m[1]!
  const userinfo = m[2]!
  const colon = userinfo.indexOf(':')
  if (colon === -1) return p
  return `${head}${userinfo.slice(0, colon)}:***@${p.slice(m[0].length)}`
}

/**
 * 查询参数里的密码键：node-postgres 认 `?password=…` / `?sslpassword=…`（2026-12-04
 * 实测能直接连上）；mysql2 的 `ConnectionConfig.parseUrl` 认 `password2` / `password3`
 * / `passwordSha1` 等认证因子（2026-12-06 实测 SEKRET 探针：password2/password3/
 * passwordSha1 均被读入配置；password1 本版本不解析，仍按口令处理）。列表取并集并
 * **默认拒绝**：任何键名以 `password` 开头或等于 `sslpassword` 都脱敏。
 * 只替换**值**，其余字节原样保留（键名按解码后比较，大小写不敏感 ——
 * `?%70assword=x` 与 `?PASSWORD=x` 同样按密码处理）。
 */
function isPasswordQueryKey(k: string): boolean {
  const lower = k.toLowerCase()
  return lower === 'sslpassword' || lower.startsWith('password')
}
function redactQueryPasswords(p: string): string {
  const q = p.indexOf('?')
  if (q === -1) return p
  const hash = p.indexOf('#', q)
  const end = hash === -1 ? p.length : hash
  const parts = p.slice(q + 1, end).split('&').map((pair) => {
    const eq = pair.indexOf('=')
    if (eq === -1) return pair
    const rawKey = pair.slice(0, eq)
    let key = rawKey
    try { key = decodeURIComponent(rawKey) } catch { /* 保留原样 */ }
    const k = key.toLowerCase()
    return isPasswordQueryKey(k) ? `${rawKey}=***` : pair
  })
  return p.slice(0, q + 1) + parts.join('&') + p.slice(end)
}

/**
 * 连接串的查询参数里是否显式出现了某个键（键名按解码后、大小写不敏感比较——与
 * `redactQueryPasswords` 同一解析规则）。用途：驱动合并时**对象选项优先于 URI 参数**
 * （mysql2 `ConnectionConfig`，2026-12-05 实测），凡「用户写过就以用户为准」的选项
 * （如 `allowPublicKeyRetrieval`）在传对象选项前先问这里。
 */
export function uriHasQueryKey(p: string, key: string): boolean {
  const q = p.indexOf('?')
  if (q === -1) return false
  const hash = p.indexOf('#', q)
  const end = hash === -1 ? p.length : hash
  return p.slice(q + 1, end).split('&').some((pair) => {
    const eq = pair.indexOf('=')
    const rawKey = eq === -1 ? pair : pair.slice(0, eq)
    let k = rawKey
    try { k = decodeURIComponent(rawKey) } catch { /* 保留原样 */ }
    return k.toLowerCase() === key.toLowerCase()
  })
}

/**
 * 面向输出的位置展示：连接串脱敏、文件路径原样。
 * 所有把 `store.path` 写进人/Agent 可见文本的地方都经这里（或经 storeLocationOf，
 * 它内部调用本函数）。
 */
export function displayStorePath(p: string): string {
  return redactConnString(p)
}
