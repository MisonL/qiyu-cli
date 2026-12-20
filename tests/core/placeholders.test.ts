// tests/core/placeholders.test.ts —— C2-pg：`?` → `$n` 的词法感知翻译。
import { describe, it, expect } from 'vitest'
import { translatePlaceholders } from '../../src/core/placeholders.js'

describe('translatePlaceholders', () => {
  it('普通占位符按出现顺序编号', () => {
    expect(translatePlaceholders('SELECT * FROM t WHERE a = ? AND b > ?')).toBe(
      'SELECT * FROM t WHERE a = $1 AND b > $2')
  })

  it('字符串里的 ? 不翻译（含标准字符串的 \'\' 转义）', () => {
    expect(translatePlaceholders("SELECT 'a?b', 'it''s ?' , ?")).toBe(
      "SELECT 'a?b', 'it''s ?' , $1")
  })

  it('E-string 的转义引号不会提前结束字符串', () => {
    // E'a\'?b' 是一个字符串：反斜杠转义的单引号不结束它，里面的 ? 不翻译。
    expect(translatePlaceholders("SELECT E'a\\'?b', ?")).toBe("SELECT E'a\\'?b', $1")
  })

  it('双引号标识符里的 ? 不翻译（含 "" 转义）', () => {
    expect(translatePlaceholders('SELECT "a?b", "c""?d" FROM t WHERE x = ?')).toBe(
      'SELECT "a?b", "c""?d" FROM t WHERE x = $1')
  })

  it('行注释与块注释（可嵌套）里的 ? 不翻译', () => {
    expect(translatePlaceholders('SELECT 1 -- ?\n, ? /* ? /* nested ? */ ? */')).toBe(
      'SELECT 1 -- ?\n, $1 /* ? /* nested ? */ ? */')
  })

  it('美元引用里的 ? 不翻译（含带标签形态）', () => {
    expect(translatePlaceholders('SELECT $$?$$, $tag$? $x$?$tag$, ?')).toBe(
      'SELECT $$?$$, $tag$? $x$?$tag$, $1')
  })

  it('操作数形态不改变判据：词法单元外的 `?` 一律按占位符编号（recheck27 复审 P2-3）', () => {
    // 历史上有一个「中缀操作数之间视为 JSONB 运算符」的启发式，已删除：它把
    // `LIKE ? ESCAPE` 留成字面 `?`（真 PG 上 `type "escape" does not exist`，整条 resolve
    // 失败），而 `BETWEEN ? AND ?` / `LIMIT ? OFFSET ?` / `ORDER BY ? DESC` 同形却没有
    // 判据可依。生成式 SQL 不使用 JSONB 运算符（用户 `--sql` 带 `?` 在 layer1-③ 就被拒），
    // 保护一个走不到的死面不如单一规则。
    expect(translatePlaceholders('SELECT 1 WHERE a BETWEEN ? AND ?')).toBe(
      'SELECT 1 WHERE a BETWEEN $1 AND $2')
    expect(translatePlaceholders('SELECT 1 LIMIT ? OFFSET ?')).toBe('SELECT 1 LIMIT $1 OFFSET $2')
    expect(translatePlaceholders('SELECT a FROM t ORDER BY ? DESC')).toBe(
      'SELECT a FROM t ORDER BY $1 DESC')
    expect(translatePlaceholders('SELECT "id" FROM "g" WHERE "name" LIKE ? ESCAPE \'!\'')).toBe(
      'SELECT "id" FROM "g" WHERE "name" LIKE $1 ESCAPE \'!\'')
  })

  it('关键字之后的占位符仍按占位符处理（WHERE ? = 1）', () => {
    expect(translatePlaceholders('SELECT 1 WHERE ? = 1')).toBe('SELECT 1 WHERE $1 = 1')
  })
})
