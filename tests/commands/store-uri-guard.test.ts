// tests/commands/store-uri-guard.test.ts —— 「--db 传 URI 但后端不是 postgres」的逆守卫回归。
//
// 2026-12-04 独立评审 P1（已实测复现）：漏带 --backend postgres 时，旧实现把连接串当
// 相对路径拼到 HOME 下（前缀不再是 postgres://），随后 mkdirSync 建出**目录名含明文
// 密码**的目录，path 与缺库 message 原样回显密码，并在 duckdb/sqlite 后端上建出一个
// 垃圾库。修复在 resolveStoreConfig（唯一解析点）拒绝，一处覆盖全部命令。
//
// 本文件不依赖 PostgreSQL：错误发生在连接之前，未设置 QIYU_TEST_PG_URL 也会运行。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { dbCommand } from '../../src/commands/db.js'

// 哨兵口令：断言「输出不含口令」必须能区分（不是真实凭据）。
const PW = 'SENTINELPW_uri_guard_9527'
const URI = `postgres://alice:${PW}@127.0.0.1:1/qiyu`

let dir = ''
let home = ''
let out = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-uri-guard-'))
  home = mkdtempSync(join(tmpdir(), 'qiyu-uri-guard-home-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_DB_PATH', ''); vi.stubEnv('QIYU_STORE_BACKEND', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
})

describe('URI 漏带 --backend postgres：解析点拒绝（P1 回归）', () => {
  captureIt('store init --db <URI>（默认 duckdb）→ 退出 2，点名来源与后端，不建任何文件', async () => {
    const cwdBefore = process.cwd()
    process.chdir(dir)
    try {
      const code = await storeCommand(['init', '--db', URI])
      expect(code).toBe(2)
      expect(out).toContain('但当前后端是 duckdb')
      expect(out).toContain('--backend postgres')
      expect(out).not.toContain(PW)
      // 回归核心：旧实现会在 cwd 与 HOME 下各建出 postgres:/<user>:<password>@host/ 目录
      expect(readdirSync(dir)).toEqual([])
      expect(readdirSync(home)).toEqual([])
    } finally { process.chdir(cwdBefore) }
  })

  captureIt('显式 --backend sqlite + URI → 同样拒绝，报错点名 sqlite', async () => {
    const code = await storeCommand(['init', '--backend', 'sqlite', '--db', URI])
    expect(code).toBe(2)
    expect(out).toContain('当前后端是 sqlite')
    expect(out).not.toContain(PW)
    expect(readdirSync(dir)).toEqual([])
  })

  captureIt('QIYU_DB_PATH=<URI>（环境来源）→ 拒绝且点名 QIYU_DB_PATH', async () => {
    vi.stubEnv('QIYU_DB_PATH', URI)
    const code = await storeCommand(['init'])
    expect(code).toBe(2)
    expect(out).toContain('来自 QIYU_DB_PATH')
    expect(out).not.toContain(PW)
    expect(readdirSync(dir)).toEqual([])
    expect(readdirSync(home)).toEqual([])
  })

  captureIt('db tables --db <URI>（漏 backend）→ 同样在连接前拒绝，不回显口令', async () => {
    const code = await dbCommand(['tables', '--db', URI])
    expect(code).toBe(2)
    expect(out).toContain('但当前后端是 duckdb')
    expect(out).not.toContain(PW)
  })
})
