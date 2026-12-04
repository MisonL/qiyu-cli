// tests/store/pg-config.test.ts —— C2-pg：非文件后端的配置路径、连接串脱敏、statGuard。
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { resolveStoreConfig } from '../../src/store/config.js'
import { isPostgresUri, redactConnString } from '../../src/store/pg-uri.js'
import { storeLocationOf, storeInitCommand, syncRunCommand } from '../../src/output.js'
import { statGuard } from '../../src/commands/store-precheck.js'

let home = ''
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'qiyu-pgcfg-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const URI = 'postgres://alice:s3cr3t@db.example.com:5432/qiyu'

describe('pg-uri', () => {
  it('识别 postgres / postgresql 前缀', () => {
    expect(isPostgresUri('postgres://u:p@h/d')).toBe(true)
    expect(isPostgresUri('postgresql://u@h/d')).toBe(true)
    expect(isPostgresUri('/tmp/q.duckdb')).toBe(false)
    expect(isPostgresUri('POSTGRES://u:p@h/d')).toBe(true)
  })

  it('脱敏密码，保留用户、主机与库名', () => {
    expect(redactConnString(URI)).toBe('postgres://alice:***@db.example.com:5432/qiyu')
    expect(redactConnString('postgres://u@h/d')).toBe('postgres://u@h/d')
    expect(redactConnString('/tmp/q.db')).toBe('/tmp/q.db')
  })
})

describe('resolveStoreConfig：postgres 连接串', () => {
  it('连接串原样保留，不做 home 展开/绝对化', () => {
    const { config } = resolveStoreConfig({
      home, env: { QIYU_STORE_BACKEND: 'postgres', QIYU_DB_PATH: URI },
    })
    expect(config.backend).toBe('postgres')
    expect(config.path).toBe(URI)
  })

  it('三来源都没给 path 时报错点名「必须提供连接串」', () => {
    expect(() => resolveStoreConfig({ home, flags: { backend: 'postgres' } }))
      .toThrow(/必须提供连接串/)
  })

  it('给文件路径或 key=value 形态 → 拒绝并点名合法形态', () => {
    expect(() => resolveStoreConfig({
      home, flags: { backend: 'postgres', db: '/tmp/q.db' },
    })).toThrow(/必须以 postgres:\/\/ 或 postgresql:\/\//)
    expect(() => resolveStoreConfig({
      home, flags: { backend: 'postgres', db: 'host=x user=y' },
    })).toThrow(/必须以 postgres:\/\/ 或 postgresql:\/\//)
  })

  it('sqlite 的相对路径仍按 home 展开（回归）', () => {
    const { config } = resolveStoreConfig({
      home, flags: { backend: 'sqlite', db: 'data/q.sqlite' },
    })
    expect(config.path).toBe(join(home, 'data/q.sqlite'))
  })
})

describe('位置回显与 statGuard', () => {
  it('storeLocationOf 回显的连接串不含密码', () => {
    const loc = storeLocationOf(URI, undefined, 'postgres')
    expect(loc.db).toBe('postgres://alice:***@db.example.com:5432/qiyu')
    expect(JSON.stringify(loc)).not.toContain('s3cr3t')
  })

  it('恢复命令 hint 里的连接串已脱敏', () => {
    // shellArg 会对含 `:`/`/` 的值加单引号（与所有路径 hint 同一引号规则）。
    expect(storeInitCommand(URI)).toBe("qiyu store init --db 'postgres://alice:***@db.example.com:5432/qiyu'")
    expect(syncRunCommand(URI, undefined, 'postgres')).toBe(
      "qiyu sync run --db 'postgres://alice:***@db.example.com:5432/qiyu' --backend postgres")
  })

  it('statGuard 对连接串直接放行（不再 stat 出「文件不存在」）', () => {
    expect(statGuard(URI)).toBeNull()
    expect(statGuard(URI, 'postgres')).toBeNull()
  })
})