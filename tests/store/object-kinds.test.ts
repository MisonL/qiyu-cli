// tests/store/object-kinds.test.ts —— 表名匹配规则的两处实现（store/object-kinds 与
// schema.tableByName）必须同规则（Codex PR#76：后者是本模块内的就地实现）。
import { describe, it, expect } from 'vitest'
import { sameObjectName, tablePresenceOf, nonBaseClaimError, nonBaseTypeLabelOf, type ObjectKind } from '../../src/store/object-kinds.js'
import { TABLES, tableByName } from '../../src/store/schema.js'

/** 文件后端的恢复上下文（措辞按文件形态分岔）；连接串形态的用例各自给 `path`。 */
const FILE = { path: '/tmp/qiyu-fake.duckdb' }

describe('表名匹配规则（DuckDB 标识符：只折叠 ASCII A–Z）', () => {
  it('声明名的大小写变体都解析到同一张表', () => {
    for (const t of TABLES) {
      expect(tableByName(t.name.toUpperCase())?.name, t.name).toBe(t.name)
    }
  })

  it('Unicode 折叠不算同名（ticKets 不是 tickets）—— 两处实现一致', () => {
    expect(sameObjectName('ticKets', 'tickets')).toBe(false)
    expect(tableByName('TICKETS')).toBeUndefined()
  })

  it('未声明的名字仍返回 undefined（不误伤）', () => {
    expect(tableByName('nope')).toBeUndefined()
  })
})

describe('tablePresenceOf —— 迁移自恢复的存在形态判据（Codex recheck24 P2）', () => {
  const T = (name: string): ObjectKind => ({ name, type: 'BASE TABLE' })
  const V = (name: string): ObjectKind => ({ name, type: 'VIEW' })

  it('没有同一个对象 → absent', () => {
    expect(tablePresenceOf([T('other')], 'sync_gaps', false)).toEqual({ kind: 'absent' })
    expect(tablePresenceOf([], 'sync_gaps', true)).toEqual({ kind: 'absent' })
  })

  it('精确拼写的基表 → table，原样带回名字与类型', () => {
    expect(tablePresenceOf([V('other'), T('sync_gaps')], 'sync_gaps', true))
      .toEqual({ kind: 'table', name: 'sync_gaps', type: 'BASE TABLE' })
  })

  it('精确拼写但是 view → other（不是「表在」），检测文案要用到 type', () => {
    expect(tablePresenceOf([V('sync_gaps')], 'sync_gaps', true))
      .toEqual({ kind: 'other', name: 'sync_gaps', type: 'VIEW' })
    expect(tablePresenceOf([V('sync_gaps')], 'sync_gaps', false))
      .toEqual({ kind: 'other', name: 'sync_gaps', type: 'VIEW' })
  })

  it('大小写不敏感后端（DuckDB/SQLite，quotedExactMatch=false）：变体就是同一个对象', () => {
    expect(tablePresenceOf([T('SYNC_GAPS')], 'sync_gaps', false))
      .toEqual({ kind: 'table', name: 'SYNC_GAPS', type: 'BASE TABLE' })
    expect(tablePresenceOf([V('SYNC_GAPS')], 'sync_gaps', false))
      .toEqual({ kind: 'other', name: 'SYNC_GAPS', type: 'VIEW' })
  })

  it('精确拼写后端（PG / MySQL lctn=0，quotedExactMatch=true）：变体名 → conflict，不误报 table', () => {
    expect(tablePresenceOf([T('SYNC_GAPS')], 'sync_gaps', true))
      .toEqual({ kind: 'conflict', name: 'SYNC_GAPS', type: 'BASE TABLE' })
    expect(tablePresenceOf([V('SYNC_GAPS')], 'sync_gaps', true))
      .toEqual({ kind: 'conflict', name: 'SYNC_GAPS', type: 'VIEW' })
  })

  it('精确拼写与变体同时在库 → 精确的优先（迁移的 DDL 动的是精确名那个）', () => {
    const kinds = [T('SYNC_GAPS'), T('sync_gaps')]
    expect(tablePresenceOf(kinds, 'sync_gaps', true))
      .toEqual({ kind: 'table', name: 'sync_gaps', type: 'BASE TABLE' })
    expect(tablePresenceOf(kinds, 'sync_gaps', false))
      .toEqual({ kind: 'table', name: 'sync_gaps', type: 'BASE TABLE' })
  })

  it('只折叠 ASCII A–Z：Unicode 变体（KELVIN SIGN）不算同一个对象 → absent', () => {
    expect(tablePresenceOf([T('sync_gapK')], 'sync_gaps', false)).toEqual({ kind: 'absent' })
  })
})

describe('nonBaseTypeLabelOf —— 类型标签的唯一渲染点（Claude recheck28 P3-1）', () => {
  it('空串/空白/缺省 → 「类型未知」（不是「类型 」也不是「类型 undefined」）', () => {
    expect(nonBaseTypeLabelOf('')).toBe('类型未知')
    expect(nonBaseTypeLabelOf('  ')).toBe('类型未知')
    expect(nonBaseTypeLabelOf(undefined)).toBe('类型未知')
  })

  it('有类型 → 「类型 X」原样带出', () => {
    expect(nonBaseTypeLabelOf('VIEW')).toBe('类型 VIEW')
    expect(nonBaseTypeLabelOf('FOREIGN')).toBe('类型 FOREIGN')
  })

  it('nonBaseClaimError 走同一渲染：空类型渲染「（类型未知）」，不再出「（类型 ）」', () => {
    const err = nonBaseClaimError([{ name: 'tickets', type: '' }], 'tickets', false, FILE)
    expect(err?.message).toContain('（类型未知）')
    expect(err?.message).not.toContain('（类型 ）')
  })
})

describe('nonBaseClaimError —— 占名停手错误的 kind 与修法 hint（Claude recheck28 P2-1/P3-2）', () => {
  const view = (name: string): ObjectKind => ({ name, type: 'VIEW' })

  it('kind 挂 store_not_initialized；hint 里是渲染器产出的重建命令 + <新路径> 替换契约', () => {
    const err = nonBaseClaimError([view('tickets')], 'tickets', false, FILE) as Error & { kind?: string; hint?: string }
    expect(err.kind).toBe('store_not_initialized')
    expect(err.hint).toMatch(/^这属于库状态问题，迁移已停手。请先人工处理该对象（改名或删除），或换一个 --db 重建/)
    // 无旗标 → 命令不带 --profile/--backend
    expect(err.hint).toContain("qiyu store init --db '<新路径>' 建库、qiyu sync run --db '<新路径>' 重新拉取")
    expect(err.hint).toContain('把 <新路径> 整段替换成新的 --db 取值，不要指回出问题的库')
    // 文件库：措辞说文件（对它成立），不说「在服务端新建空库」
    expect(err.hint).toContain('先备份旧库文件，再把 --db 换成新的数据库文件路径跑')
    expect(err.hint).not.toContain('在服务端新建一个空库')
    // 两档动作的代价都要说（Codex recheck27 复审 P3-3 的理由）
    expect(err.hint).toContain('新库里不会带过去未声明表与超出 API 回补窗口的本地历史')
  })

  it('postgres 连接串库：措辞按服务端给，命令回显本次显式旗标（不丢 --profile/--backend）', () => {
    const err = nonBaseClaimError([view('tickets')], 'tickets', true, {
      path: 'postgres://qiyu-fake@127.0.0.1:1/db', profileFlag: 'alpha', backendFlag: 'postgres',
    }) as Error & { hint?: string }
    // 对连接串说「备份旧库文件」是让它备份一个不存在的东西（Claude recheck28 P2-2 的同族）
    expect(err.hint).not.toContain('库文件')
    expect(err.hint).toContain('在服务端新建一个空库（或把连接串的 search_path 指到另一个 schema —— 本 CLI 没有独立的 --schema 开关），再把 --db 换成新库的连接串跑')
    expect(err.hint).toContain(
      "qiyu store init --db '<新连接串>' --profile alpha --backend postgres 建库、"
      + "qiyu sync run --db '<新连接串>' --profile alpha --backend postgres 重新拉取")
    expect(err.hint).toContain('把 <新连接串> 整段替换成新连接串，不要指回原库')
  })

  it('mysql 连接串库：不提 search_path（MySQL 没有 schema 这层可选范围）', () => {
    const err = nonBaseClaimError([view('tickets')], 'tickets', true, {
      path: 'mysql://qiyu-fake@127.0.0.1:1/db', backendFlag: 'mysql',
    }) as Error & { hint?: string }
    expect(err.hint).toContain('在服务端新建一个空库，再把 --db 换成新库的连接串跑')
    expect(err.hint).not.toContain('search_path')
    expect(err.hint).toContain("qiyu store init --db '<新连接串>' --backend mysql 建库")
  })

  it('没有占名（基表/缺席/冲突）→ 不抛（冲突不是占名：精确后端上变体是另一个对象）', () => {
    expect(nonBaseClaimError([{ name: 'tickets', type: 'BASE TABLE' }], 'tickets', true, FILE)).toBeUndefined()
    expect(nonBaseClaimError([], 'tickets', true, FILE)).toBeUndefined()
    expect(nonBaseClaimError([view('TICKETS')], 'tickets', true, FILE)).toBeUndefined()
  })
})
