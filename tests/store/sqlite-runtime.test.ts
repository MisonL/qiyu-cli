import { describe, expect, it } from 'vitest'
import { assertSqliteNodeVersion, sqliteDepError, SQLITE_DRIVER_SPEC, SQLITE_MIN_NODE_MAJOR } from '../../src/store/sqlite-runtime.js'

describe('SQLite 运行时预检（写/读路径唯一实现）', () => {
  it('Node 版本达标时不抛', () => {
    expect(() => assertSqliteNodeVersion(SQLITE_MIN_NODE_MAJOR)).not.toThrow()
    expect(() => assertSqliteNodeVersion(SQLITE_MIN_NODE_MAJOR + 3)).not.toThrow()
  })

  it('低于下限：kind=store_not_initialized，点名版本与 duckdb 出路', () => {
    let caught: unknown
    try { assertSqliteNodeVersion(SQLITE_MIN_NODE_MAJOR - 1) } catch (e) { caught = e }
    const err = caught as { kind?: string; message?: string; hint?: string }
    expect(err.kind).toBe('store_not_initialized')
    expect(err.message).toContain(`>= ${SQLITE_MIN_NODE_MAJOR}`)
    expect(err.hint).toContain('duckdb')
  })

  it('依赖缺失：hint 给出安装命令', () => {
    const e = Object.assign(new Error("Cannot find module 'better-sqlite3'"), { code: 'MODULE_NOT_FOUND' })
    const err = sqliteDepError(e) as { kind?: string; hint?: string }
    expect(err.kind).toBe('store_not_initialized')
    expect(err.hint).toContain(`npm install ${SQLITE_DRIVER_SPEC}`)
  })

  it('原生绑定不匹配：hint 点名 Node 版本要求', () => {
    const err = sqliteDepError(new Error('NODE_MODULE_VERSION 137 mismatch')) as { hint?: string }
    expect(err.hint).toContain(`Node.js ≥${SQLITE_MIN_NODE_MAJOR}`)
  })
})
