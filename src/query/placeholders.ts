// src/query/placeholders.ts —— PostgreSQL 的 `?` → `$n` 占位符翻译（唯一实现点）。
//
// Store 契约的 SQL 用 `?`（DuckDB/SQLite 方言），pg 只认 `$n`。翻译必须词法感知：
//   · 字符串字面量（含 E-string 的反斜杠转义、标准字符串的 '' 转义）
//   · 双引号标识符（"" 转义）
//   · 行注释 `-- …` 与**可嵌套**的块注释 `/* … */`（PostgreSQL 允许嵌套）
//   · 美元引用 `$$…$$` / `$tag$…$tag$`
// 里的 `?` 一律不翻译；JSONB 运算符 `?`、`?|`、`?&` 也保留（`?` 处于中缀操作数之间）。
//
// 适用范围：可信代码生成的 SQL（upsertSql、方言层、沙箱生成式查询）。用户 `--sql`
// 仍按既有规则拒绝占位符（参数个数不匹配），不经过本函数的输出。
//
// ⚠️ 中缀判定是**保守启发式**：`?` 两侧（跳过空白）都是操作数形态时才视为运算符。
// 生成式 SQL 只用 `col = ?` / `IN (?, ?)` 这类前缀位置，不受影响；`WHERE ? = 1`
// 这种「占位符在关键字后」也按前缀位置处理（前一字符是字母但后一字符不是操作数）。

const OPERAND_END = /[A-Za-z0-9_\])"']/
const OPERAND_START = /[A-Za-z0-9_\[("']/

/** 把 `?` 依次替换为 `$1..$n`；跳过字符串/标识符/注释/美元引用与 JSONB `?` 运算符。 */
export function translatePlaceholders(sql: string): string {
  let out = ''
  let i = 0
  let n = 0
  const len = sql.length

  const prevNonSpace = (at: number): string => {
    for (let k = at - 1; k >= 0; k--) if (!/\s/.test(sql[k]!)) return sql[k]!
    return ''
  }
  const nextNonSpace = (at: number): string => {
    for (let k = at + 1; k < len; k++) if (!/\s/.test(sql[k]!)) return sql[k]!
    return ''
  }

  while (i < len) {
    const ch = sql[i]!
    // E-string：E'…'（反斜杠转义 + '' 转义）
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'" &&
        (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]!))) {
      out += ch + "'"
      i += 2
      while (i < len) {
        const c = sql[i]!
        if (c === '\\') { out += c + (sql[i + 1] ?? ''); i += 2; continue }
        if (c === "'") {
          if (sql[i + 1] === "'") { out += "''"; i += 2; continue }
          out += c; i++; break
        }
        out += c; i++
      }
      continue
    }
    if (ch === "'") {
      out += ch; i++
      while (i < len) {
        const c = sql[i]!
        if (c === "'") {
          if (sql[i + 1] === "'") { out += "''"; i += 2; continue }
          out += c; i++; break
        }
        out += c; i++
      }
      continue
    }
    if (ch === '"') {
      out += ch; i++
      while (i < len) {
        const c = sql[i]!
        if (c === '"') {
          if (sql[i + 1] === '"') { out += '""'; i += 2; continue }
          out += c; i++; break
        }
        out += c; i++
      }
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      if (nl === -1) { out += sql.slice(i); i = len } else { out += sql.slice(i, nl + 1); i = nl + 1 }
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      // PostgreSQL 块注释可嵌套。
      let depth = 0
      let j = i
      while (j < len) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; continue }
        if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; if (depth === 0) break; continue }
        j++
      }
      out += sql.slice(i, j); i = j
      continue
    }
    if (ch === '$') {
      // 美元引用：`$tag$`；tag 为标识符或空。
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (m !== null) {
        const tag = m[0]
        const close = sql.indexOf(tag, i + tag.length)
        if (close === -1) { out += sql.slice(i); i = len } else { out += sql.slice(i, close + tag.length); i = close + tag.length }
        continue
      }
    }
    if (ch === '?') {
      const nxt = sql[i + 1]
      if (nxt === '|' || nxt === '&') { out += ch; i++; continue }
      if (OPERAND_END.test(prevNonSpace(i)) && OPERAND_START.test(nextNonSpace(i))) {
        out += ch; i++; continue
      }
      n++
      out += `$${n}`
      i++
      continue
    }
    out += ch
    i++
  }
  return out
}