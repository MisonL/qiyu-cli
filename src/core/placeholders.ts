// src/core/placeholders.ts —— PostgreSQL 的 `?` → `$n` 占位符翻译（唯一实现点）。
//
// Store 契约的 SQL 用 `?`（DuckDB/SQLite 方言），pg 只认 `$n`。翻译必须词法感知：
//   · 字符串字面量（含 E-string 的反斜杠转义、标准字符串的 '' 转义）
//   · 双引号标识符（"" 转义）
//   · 行注释 `-- …` 与**可嵌套**的块注释 `/* … */`（PostgreSQL 允许嵌套）
//   · 美元引用 `$$…$$` / `$tag$…$tag$`
// 里的 `?` 一律不翻译；JSONB 运算符 `?`、`?|`、`?&` 也保留（`?` 处于中缀操作数之间）。
// ⚠️ 例外见 likePatternPlaceholderAt：`LIKE ? ESCAPE '!'` 的占位符字符类别与中缀
// 运算符无法区分，按占位符翻译（判据按 LIKE 上下文，不按单独的 ESCAPE 词）。
//
// 适用范围：可信代码生成的 SQL（upsertSql、方言层、沙箱生成式查询）。用户 `--sql`
// 仍按既有规则拒绝占位符（参数个数不匹配），不经过本函数的输出。
//
// ⚠️ 中缀判定是**保守启发式**：`?` 两侧（跳过空白）都是操作数形态时才视为运算符。
// 生成式 SQL 只用 `col = ?` / `IN (?, ?)` 这类前缀位置，不受影响；`WHERE ? = 1`
// 这种「占位符在关键字后」也按前缀位置处理（前一字符是字母但后一字符不是操作数）。

const OPERAND_END = /[A-Za-z0-9_\])"']/
const OPERAND_START = /[A-Za-z0-9_\[("']/

/**
 * `?` 是否处于「LIKE 模式位」——即它的**前一个词**是 `LIKE` / `ILIKE`
 * （`expr LIKE ? [ESCAPE '!']`；生成式 SQL 里唯一需要破例的邻接形态，目前只有
 * `staff_groups` 的叶子后缀下推）。
 *
 * ⚠️ 为什么需要（recheck27 CodeRabbit delta 实测）：`WHERE "name" LIKE ? ESCAPE '!'` 的
 * `?` 左邻是 `LIKE` 的 `E`（操作数形态）、右邻是 `ESCAPE` 的 `E`（也是操作数形态）——
 * 仅凭字符类别与 JSONB 的 `?` 运算符（`payload ? 'k'`）无法区分，翻译器会把这个
 * **占位符**保留成字面 `?`，PG 收到后按语法错拒绝（实测 `type "escape" does not exist`，
 * 整条 resolve 失败）。
 *
 * 判据只看**左**邻（CodeRabbit recheck27 delta 复审 minor）：`ESCAPE` 也是合法列名
 * （`payload ? escape`）、`escape$key` 这类含 `$` 的标识符同样以 escape 开头 —— 若要求
 * 「后一个词是 ESCAPE」会把这两种 JSONB 运算符形态改写成参数；而 `LIKE` 自身不可能
 * 是 JSONB 运算符的左操作数（`LIKE` 是关键字，`LIKE ?` 的 `?` 只能是模式位），所以
 * 「前一个词是 LIKE/ILIKE」即可判定，后接 `ESCAPE`、`AND`、`)` 等都不影响。
 */
function likePatternPlaceholderAt(sql: string, at: number): boolean {
  let k = at - 1
  while (k >= 0 && /\s/.test(sql[k]!)) k--
  const end = k + 1
  while (k >= 0 && /[A-Za-z0-9_$]/.test(sql[k]!)) k--
  const prev = sql.slice(k + 1, end).toUpperCase()
  return prev === 'LIKE' || prev === 'ILIKE'
}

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
      if (OPERAND_END.test(prevNonSpace(i)) && OPERAND_START.test(nextNonSpace(i))
          && !likePatternPlaceholderAt(sql, i)) {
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