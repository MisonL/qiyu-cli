// src/core/pg-uri.ts —— PostgreSQL 连接串的判定与脱敏（唯一实现点）。
//
// C2-pg D2：`store.path` 在后端为 postgres 时承载连接串。密码属于凭证：
// **任何输出**（正常/错误/hint/field_notes/日志）都不得出现，连末四位也不出现。
// 脱敏只在本文件实现；调用方（storeLocationOf、store/sync 直接输出的 path）不得各写一份。

/** 是否是 PostgreSQL 连接串（`postgres://` / `postgresql://`，大小写不敏感）。 */
export function isPostgresUri(p: string): boolean {
  return /^postgres(?:ql)?:\/\//i.test(p)
}

/**
 * 脱敏连接串里的密码：`postgres://user:secret@host:5432/db` → `postgres://user:***@host:5432/db`。
 * 非 URI（文件路径）原样返回。无密码（无 userinfo 冒号）也原样返回。
 *
 * 只替换 userinfo 里第一个 `:` 到 `@` 之间的部分：URI 中密码里的 `@` 必须百分号编码，
 * 因此第一个 `@` 一定是 userinfo 的结束符；不做 URL 解析（`new URL` 会抛错并丢掉
 * 原始形态，且会把特殊字符重编码，回显就不再是用户写的那串）。
 */
export function redactConnString(p: string): string {
  if (!isPostgresUri(p)) return p
  return redactQueryPasswords(redactUserinfoPassword(p))
}

/** userinfo 里的密码：`postgres://user:secret@host/db` → `postgres://user:***@host/db`。 */
function redactUserinfoPassword(p: string): string {
  const m = /^(postgres(?:ql)?:\/\/)([^/]*)@/i.exec(p)
  if (m === null) return p
  const head = m[1]!
  const userinfo = m[2]!
  const colon = userinfo.indexOf(':')
  if (colon === -1) return p
  return `${head}${userinfo.slice(0, colon)}:***@${p.slice(m[0].length)}`
}

/**
 * 查询参数里的密码：node-postgres 会把 `?password=…`（及 `sslpassword`）当连接配置，
 * 实测能直接连上（2026-12-04）。只替换**值**，其余字节原样保留（键名按解码后比较，
 * 大小写不敏感 —— `?%70assword=x` 与 `?PASSWORD=x` 同样按密码处理）。
 */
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
    return k === 'password' || k === 'sslpassword' ? `${rawKey}=***` : pair
  })
  return p.slice(0, q + 1) + parts.join('&') + p.slice(end)
}

/**
 * 面向输出的位置展示：连接串脱敏、文件路径原样。
 * 所有把 `store.path` 写进人/Agent 可见文本的地方都经这里（或经 storeLocationOf，
 * 它内部调用本函数）。
 */
export function displayStorePath(p: string): string {
  return redactConnString(p)
}