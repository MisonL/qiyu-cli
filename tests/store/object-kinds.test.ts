// tests/store/object-kinds.test.ts —— 表名匹配规则的两处实现（store/object-kinds 与
// schema.tableByName）必须同规则（Codex PR#76：后者是本模块内的就地实现）。
import { describe, it, expect } from 'vitest'
import { sameObjectName, tablePresenceOf, type ObjectKind } from '../../src/store/object-kinds.js'
import { TABLES, tableByName } from '../../src/store/schema.js'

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
