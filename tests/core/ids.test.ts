// tests/core/ids.test.ts
// core/ids.ts 是「十进制 id 能否精确表示成正安全整数」的**唯一判定点**
// （Codex recheck23 P2-2）：配置 robots 键、knowledgeRobotIds、knowledge_items.robot_id、
// flag 的 parsePositiveInt / parseNonNegativeInt 全走它。本文件钉住判据自身的边界。
import { describe, it, expect } from 'vitest'
import { judgeId, idProblemText } from '../../src/core/ids.js'

describe('judgeId：十进制 id 的唯一判定点（Codex recheck23 P2-2）', () => {
  it('字符串：正安全整数原样转成精确的 number（含两侧边界）', () => {
    expect(judgeId('1')).toEqual({ ok: true, value: 1 })
    expect(judgeId('1000009')).toEqual({ ok: true, value: 1000009 })
    // 2^53−1 = Number.MAX_SAFE_INTEGER：最后一个能精确表示的整数
    expect(judgeId('9007199254740991')).toEqual({ ok: true, value: 9007199254740991 })
  })

  it('字符串：0 与越界值各自点名不同成因（不能把 0 说成越界）', () => {
    expect(judgeId('0')).toEqual({ ok: false, problem: 'not_positive' })
    // 9007199254740993 → Number() 舍入成 9007199254740992（整数但非安全）→ 拒绝而不是发舍入值
    expect(judgeId('9007199254740993')).toEqual({ ok: false, problem: 'not_safe_integer' })
    expect(judgeId('9007199254740992')).toEqual({ ok: false, problem: 'not_safe_integer' })
    expect(judgeId('99999999999999999999999')).toEqual({ ok: false, problem: 'not_safe_integer' })
  })

  it('字符串：非纯十进制写法一律 not_decimal（含空串、符号、空白、小数、十六进制）', () => {
    for (const raw of ['', 'abc', '-1', '+1', ' 12', '12 ', '1.5', '1e3', '0x10', '1_000', '12a']) {
      expect(judgeId(raw), `judgeId(${JSON.stringify(raw)})`).toEqual({ ok: false, problem: 'not_decimal' })
    }
  })

  it('数字载体：已过 JSON.parse 的数组元素按界判定（1.5 不是「越界」，是「不是整数」）', () => {
    expect(judgeId(7)).toEqual({ ok: true, value: 7 })
    expect(judgeId(1.5)).toEqual({ ok: false, problem: 'not_decimal' })
    expect(judgeId(9007199254740992)).toEqual({ ok: false, problem: 'not_safe_integer' })
    expect(judgeId(1e300)).toEqual({ ok: false, problem: 'not_safe_integer' })
    expect(judgeId(0)).toEqual({ ok: false, problem: 'not_positive' })
    expect(judgeId(-1)).toEqual({ ok: false, problem: 'not_positive' })
  })

  it('其它形态（null/对象/布尔）→ not_decimal，不抛也不放行', () => {
    for (const raw of [null, undefined, true, {}, []]) {
      expect(judgeId(raw)).toEqual({ ok: false, problem: 'not_decimal' })
    }
  })

  it('allowZero：0 是合法业务值（ticket 读族 status/offset 口径），负数仍不是', () => {
    expect(judgeId('0', { allowZero: true })).toEqual({ ok: true, value: 0 })
    expect(judgeId(0, { allowZero: true })).toEqual({ ok: true, value: 0 })
    expect(judgeId('-1', { allowZero: true })).toEqual({ ok: false, problem: 'not_decimal' })
    expect(judgeId(-1, { allowZero: true })).toEqual({ ok: false, problem: 'not_positive' })
  })

  it('requireNumber：JSON 数字数组的载体约束 —— 写成字符串不算数（not_number）', () => {
    expect(judgeId('1000009', { requireNumber: true })).toEqual({ ok: false, problem: 'not_number' })
    expect(judgeId(1000009, { requireNumber: true })).toEqual({ ok: true, value: 1000009 })
    expect(judgeId(1.5, { requireNumber: true })).toEqual({ ok: false, problem: 'not_decimal' })
    expect(judgeId(9007199254740992, { requireNumber: true })).toEqual({ ok: false, problem: 'not_safe_integer' })
    expect(judgeId(0, { requireNumber: true })).toEqual({ ok: false, problem: 'not_positive' })
  })

  it('成因措辞彼此不同且各点名自己的事实', () => {
    expect(idProblemText('not_decimal')).toMatch(/十进制整数/)
    expect(idProblemText('not_safe_integer')).toMatch(/超出可精确表示/)
    expect(idProblemText('not_positive')).toMatch(/正整数/)
    expect(idProblemText('not_number')).toMatch(/字符串/)
    const all = (['not_decimal', 'not_safe_integer', 'not_positive', 'not_number'] as const)
      .map(idProblemText)
    expect(new Set(all).size).toBe(4)
  })
})
