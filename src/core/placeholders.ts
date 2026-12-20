// src/core/placeholders.ts —— PostgreSQL 的 `?` → `$n` 占位符翻译（唯一实现点）。
//
// Store 契约的 SQL 用 `?`（DuckDB/SQLite 方言），pg 只认 `$n`。翻译必须词法感知：
//   · 字符串字面量（含 E-string 的反斜杠转义、标准字符串的 '' 转义）
//   · 双引号标识符（"" 转义）
//   · 行注释 `-- …` 与**可嵌套**的块注释 `/* … */`（PostgreSQL 允许嵌套）
//   · 美元引用 `$$…$$` / `$tag$…$tag$`
// 里的 `?` 一律不翻译。
//
// **词法单元之外的所有 `?` 都是占位符**（含 `?|` / `?&` 这类形态）：本函数的输入只有可信代码
// 生成的 SQL（upsertSql、方言层、沙箱生成式查询），其中从未使用 PostgreSQL 的 JSONB
// `?` / `?|` / `?&` 运算符（全仓 grep 可核）；用户 `--sql` 带 `?` 在 layer1-③ 就被拒绝
// （参数占位符不匹配），走不到这里。
//
// ⚠️ 历史（Codex recheck27 复审 P2-3）：此前有一个「中缀操作数之间视为 JSONB 运算符」的
// 启发式。它把 `LIKE ? ESCAPE` 误判成运算符（左邻 `LIKE` 的 E、右邻 `ESCAPE` 的 E 都是
// 操作数形态），字面 `?` 进了 PG 的 SQL，真 PG 上整条 resolve 报 `type "escape" does not
// exist`；同形的 `BETWEEN ? AND ?` / `LIMIT ? OFFSET ?` / `ORDER BY ? DESC` 也无判据。
// 保护的是一个走不到的死面（JSONB 运算符无路可走），代价却是一类真故障 —— 已删除，
// 回到单一规则。生成式 SQL 若真需要 JSONB 运算符，必须换写法（引号/函数），不能写裸 `?`。

/** 把 `?` 依次替换为 `$1..$n`；只跳过字符串/标识符/注释/美元引用里的 `?`。 */
export function translatePlaceholders(sql: string): string {
  let out = ''
  let i = 0
  let n = 0
  const len = sql.length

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