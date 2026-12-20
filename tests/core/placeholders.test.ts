// tests/query/placeholders.test.ts —— C2-pg：`?` → `$n` 的词法感知翻译。
import { describe, it, expect, vi } from 'vitest'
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

  it('关键字之后的占位符仍按占位符处理（WHERE ? = 1）', () => {
    expect(translatePlaceholders('SELECT 1 WHERE ? = 1')).toBe('SELECT 1 WHERE $1 = 1')
  })
})
// ————————————————————————————————————————————————————————————————
// 生成式 SQL 的 LIKE 模式位必须写成 `LIKE (?)`（源码漂移守卫）
//
// 背景（2026-12-20 recheck27 实测）：`WHERE "name" LIKE ? ESCAPE '!'` 的 `?` 左邻是
// `LIKE` 的 E、右邻是 `ESCAPE` 的 E —— 中缀操作数判据把它当成 JSONB 运算符保留，
// 字面 `?` 进了 PG 的 SQL（`type "escape" does not exist`，整条 resolve 失败）。
// 修法是生成端消歧：模式位加括号（`LIKE (?)`），翻译器回到无例外的单一规则。
// 这条守卫钉住「全仓不得再出现裸 LIKE ?」；LIKE/ILIKE 带占位符的生成式 SQL 目前
// 只有 staff_groups 叶子下推一处。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// 全仓源码扫描属仓库既定的负载敏感类（同 missing-table-causes.test.ts）：本机 loadavg
// 100+ 时 28 个文件 + 目录遍历可超默认 5s。
vi.setConfig({ testTimeout: 120_000 })

describe('生成式 SQL 的 LIKE 模式位（源码漂移守卫）', () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n)
      return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []
    })
  /** 去掉注释成分、保留同行可执行代码：整行注释（`//`、块注释续行 `*`、未闭合的 `/*` 开头）
   *  整行丢弃；行内 `/* … *\/` 与行尾 `// …` 只去掉注释文本本身。
   *  ⚠️ 不能按行首前缀整行丢弃（CodeRabbit recheck27 delta 复审 minor）：`/* q *\/ const s =
   *  '… LIKE ?'` 这类行会连代码一起删，裸占位符从守卫下逃逸。 */
  const stripComments = (text: string): string =>
    text.split('\n').flatMap((line) => {
      if (/^\s*\/\//.test(line) || /^\s*\*/.test(line)) return []
      if (/^\s*\/\*/.test(line) && !line.includes('*/')) return []
      return [line.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '')]
    }).join('\n')
  // 只认「LIKE + 空白 + 裸 ?」：`LIKE (?)` 的 `(` 挡住匹配，不需要负向断言；
  // 带负向断言反而放过 `WHERE ("name" LIKE ?)` 这种括号包住**谓词**的裸形态（同轮复审 minor）。
  const BARE_LIKE_PLACEHOLDER = /\bI?LIKE\s+\?/

  it('src 里不得出现裸 `LIKE ?` / `ILIKE ?`（会被 JSONB 运算符判据留下，PG 直接语法错）', () => {
    const offenders: string[] = []
    for (const f of walk(SRC)) {
      const code = stripComments(readFileSync(f, 'utf8'))
      if (BARE_LIKE_PLACEHOLDER.test(code)) offenders.push(relative(SRC, f))
    }
    expect(offenders).toEqual([])
  })

  it('自检：守卫能抓裸形态（含括号包住谓词、注释后同行代码），放过括号模式位', () => {
    expect(BARE_LIKE_PLACEHOLDER.test('... WHERE "name" LIKE ? ESCAPE \'!\'')).toBe(true)
    // 负向断言会漏掉这一形态（括号包住的是谓词，不是占位符）
    expect(BARE_LIKE_PLACEHOLDER.test('... WHERE ("name" LIKE ?)')).toBe(true)
    expect(BARE_LIKE_PLACEHOLDER.test('... WHERE "name" LIKE (?) ESCAPE \'!\'')).toBe(false)
    expect(BARE_LIKE_PLACEHOLDER.test('... WHERE "name" ILIKE ?')).toBe(true)
    // 整行注释与块注释续行被丢掉（本仓库自己的解释性注释含裸形态）
    expect(stripComments('// 旧写法 LIKE ? ESCAPE').includes('LIKE ? ESCAPE')).toBe(false)
    expect(stripComments(' * 旧写法 LIKE ? ESCAPE').includes('LIKE ? ESCAPE')).toBe(false)
    // 但注释之后的同行可执行代码必须保留（整行按前缀删会漏掉这一形态）
    expect(BARE_LIKE_PLACEHOLDER.test(stripComments("/* q */ const s = 'SELECT 1 WHERE a LIKE ?'"))).toBe(true)
  })
})
