// tests/store/pg-config.test.ts —— C2-pg：非文件后端的配置路径、连接串脱敏、statGuard。
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { resolveStoreConfig } from '../../src/store/config.js'
import { isPostgresUri, redactConnString } from '../../src/core/db-uri.js'
import { storeLocationOf, storeLocationFromFlags, storeInitCommand, syncRunCommand, dbTablesCommand } from '../../src/output.js'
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

  it('查询参数里的密码同样脱敏（node-postgres 接受 ?password= / ?sslpassword=）', () => {
    expect(redactConnString('postgres://u@h/d?password=sentinel_q1')).toBe('postgres://u@h/d?password=***')
    expect(redactConnString('postgres://u@h/d?sslmode=require&password=sentinel_q2&x=1'))
      .toBe('postgres://u@h/d?sslmode=require&password=***&x=1')
    expect(redactConnString('postgres://u@h/d?sslpassword=sentinel_q3')).toBe('postgres://u@h/d?sslpassword=***')
    // 键名大小写不敏感、百分号编码的键也按密码处理
    expect(redactConnString('postgres://u@h/d?PASSWORD=sentinel_q4')).toBe('postgres://u@h/d?PASSWORD=***')
    expect(redactConnString('postgres://u@h/d?%70assword=sentinel_q5')).toBe('postgres://u@h/d?%70assword=***')
    // userinfo 与查询参数同时出现：两处都脱敏，其余参数原样
    expect(redactConnString('postgres://u:p@h/d?password=q&sslmode=require'))
      .toBe('postgres://u:***@h/d?password=***&sslmode=require')
  })

  it('恢复命令对含密码的连接串用占位符，不回显 ***', () => {
    // 展示字段仍是脱敏形态
    const loc = storeLocationOf(URI, 'alpha', 'postgres')
    expect(loc.db).toBe('postgres://alice:***@db.example.com:5432/qiyu')
    // 命令参数是占位符（*** 会覆盖 PGPASSWORD、认证必失败）
    expect(storeInitCommand(URI, 'alpha', 'postgres'))
      .toBe("qiyu store init --db '<连接串>' --profile alpha --backend postgres")
    expect(syncRunCommand(URI, undefined, 'postgres'))
      .toBe("qiyu sync run --db '<连接串>' --backend postgres")
    // 无密码连接串与文件路径原样进入命令
    expect(storeInitCommand('postgres://u@h/d')).toBe('qiyu store init --db postgres://u@h/d')
    expect(syncRunCommand('/tmp/q.db')).toBe('qiyu sync run --db /tmp/q.db')
  })

  it('前置阶段（storeLocationFromFlags）同样用占位符且不泄露密码', () => {
    const loc = storeLocationFromFlags({ db: URI, backend: 'postgres' })
    expect(JSON.stringify(loc)).not.toContain('s3cr3t')
    expect(loc?.db).toBe('postgres://alice:***@db.example.com:5432/qiyu')
    expect(loc?.dbArg).toBe('<连接串>')
    expect(dbTablesCommand(loc)).toBe("qiyu db tables --db '<连接串>' --backend postgres")
    // 无密码/文件路径不受影响，可直接执行
    expect(dbTablesCommand(storeLocationFromFlags({ db: 'postgres://u@h/d' })))
      .toBe('qiyu db tables --db postgres://u@h/d')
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

  it('URI 但后端不是 postgres → 解析点拒绝，点名来源与后端（2026-12-04 评审 P1）', () => {
    // 旧行为把 URI 当相对路径拼到 home 下，随后 store init 建出目录名含明文密码的目录
    expect(() => resolveStoreConfig({ home, flags: { db: URI } }))
      .toThrow(/PostgreSQL 连接串（来自 --db），但当前后端是 duckdb/)
    expect(() => resolveStoreConfig({ home, flags: { db: URI, backend: 'sqlite' } }))
      .toThrow(/当前后端是 sqlite/)
    expect(() => resolveStoreConfig({ home, env: { QIYU_DB_PATH: URI } }))
      .toThrow(/来自 QIYU_DB_PATH/)
  })
})

describe('位置回显与 statGuard', () => {
  it('storeLocationOf 回显的连接串不含密码', () => {
    const loc = storeLocationOf(URI, undefined, 'postgres')
    expect(loc.db).toBe('postgres://alice:***@db.example.com:5432/qiyu')
    expect(JSON.stringify(loc)).not.toContain('s3cr3t')
  })

  it('恢复命令 hint 对含密码连接串用占位符（*** 会覆盖 PGPASSWORD 且认证必失败）', () => {
    // shellArg 会对占位符/含特殊字符的值加单引号（与所有路径 hint 同一引号规则）。
    expect(storeInitCommand(URI)).toBe("qiyu store init --db '<连接串>'")
    expect(syncRunCommand(URI, undefined, 'postgres')).toBe(
      "qiyu sync run --db '<连接串>' --backend postgres")
  })

  it('statGuard 对连接串直接放行（不再 stat 出「文件不存在」）', () => {
    expect(statGuard(URI)).toBeNull()
    expect(statGuard(URI, undefined, 'postgres')).toBeNull()
  })
})