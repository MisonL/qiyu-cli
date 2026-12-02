import { describe, expect, it } from 'vitest'
import { deduplicateNames } from '../../src/query/column-names.js'

describe('deduplicateNames（查询结果列名去重的唯一实现）', () => {
  it('无重名时原样返回', () => {
    expect(deduplicateNames(['a', 'b'])).toEqual(['a', 'b'])
  })

  it('第 N 次出现加 :N-1 后缀（与 DuckDB 驱动规则一致）', () => {
    expect(deduplicateNames(['x', 'x', 'x'])).toEqual(['x', 'x:1', 'x:2'])
    expect(deduplicateNames(['x', 'y', 'x', 'x'])).toEqual(['x', 'y', 'x:1', 'x:2'])
  })

  it('字面量列名与生成后缀撞名时继续递增（输出名互不相同）', () => {
    // 驱动自己的 deduplicatedColumnNames() 对同一输入产出 ["x","x:1","x:1"]，
    // 行对象会因此丢一列；这里保证名称唯一，调用方的自有键核对会 fail-closed。
    expect(deduplicateNames(['x', 'x:1', 'x'])).toEqual(['x', 'x:1', 'x:2'])
    expect(deduplicateNames(['x', 'x', 'x:1'])).toEqual(['x', 'x:1', 'x:1:1'])
  })

  it('__proto__ 不会被原型链吃掉计数（Set 判重）', () => {
    expect(deduplicateNames(['__proto__', '__proto__'])).toEqual(['__proto__', '__proto__:1'])
  })
})
