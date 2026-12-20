// tests/query/placeholders.test.ts —— C2-pg：`?` → `$n` 的词法感知翻译。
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

  it('JSONB 运算符 ? / ?| / ?& 不当作占位符', () => {
    expect(translatePlaceholders("SELECT payload ? 'k' FROM t WHERE id = ?")).toBe(
      "SELECT payload ? 'k' FROM t WHERE id = $1")
    expect(translatePlaceholders("SELECT payload ?| array['a'] FROM t WHERE id = ?")).toBe(
      "SELECT payload ?| array['a'] FROM t WHERE id = $1")
    expect(translatePlaceholders("SELECT payload ?& array['a'] FROM t WHERE id = ?")).toBe(
      "SELECT payload ?& array['a'] FROM t WHERE id = $1")
  })

  it('占位符后紧跟子句关键字（LIKE ? ESCAPE）按占位符翻译（recheck27 CodeRabbit delta 实测缺陷）', () => {
    // 缺陷形态：`?` 左邻是 `LIKE` 的 E、右邻是 `ESCAPE` 的 E —— 两个「操作数形态」把
    // 它误判成 JSONB 运算符，字面 `?` 进了 PG 的 SQL 文本（实测 type "escape" does not exist，
    // 组名的叶子匹配整条失败）。
    expect(translatePlaceholders(
      `SELECT "id", "name" FROM "staff_groups" WHERE "name" LIKE ? ESCAPE '!' ORDER BY "id"`))
      .toBe(`SELECT "id", "name" FROM "staff_groups" WHERE "name" LIKE $1 ESCAPE '!' ORDER BY "id"`)
    // 关键字大小写不敏感（生成式 SQL 也可能小写）
    expect(translatePlaceholders("SELECT 1 WHERE a LIKE ? escape '!'")).toBe(
      'SELECT 1 WHERE a LIKE $1 escape \'!\'')
    // 判定只看左邻：`LIKE ?` 的 `?` 必然是模式位，后接 AND / ) 等同样按占位符翻译
    // （「后一个词是 ESCAPE」的窄判据会漏掉这一族）
    expect(translatePlaceholders('SELECT 1 WHERE a LIKE ? AND b = 2')).toBe(
      'SELECT 1 WHERE a LIKE $1 AND b = 2')
    // 封闭集合之外的「操作数 ? 操作数」仍按 JSONB 运算符保留（上面的 payload ? 'k' 同款）
    expect(translatePlaceholders("SELECT a ? b FROM t")).toBe('SELECT a ? b FROM t')
    // 判据按 LIKE 上下文而非仅认 ESCAPE 词（CodeRabbit recheck27 delta 复审 minor）：
    // ESCAPE 是合法未加引号列名 —— `payload ? escape` 必须保留为运算符，不能改写成参数。
    expect(translatePlaceholders('SELECT payload ? escape FROM t')).toBe('SELECT payload ? escape FROM t')
    // 含 $ 的标识符（escape$key）整体不是 ESCAPE 关键字（词法必须含 $）
    expect(translatePlaceholders('SELECT payload ? escape$key FROM t')).toBe('SELECT payload ? escape$key FROM t')
  })

  it('关键字之后的占位符仍按占位符处理（WHERE ? = 1）', () => {
    expect(translatePlaceholders('SELECT 1 WHERE ? = 1')).toBe('SELECT 1 WHERE $1 = 1')
  })
})