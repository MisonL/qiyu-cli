// tests/commands/store-uri-guard.test.ts —— 「--db 传 URI 但后端不是 postgres」的逆守卫回归。
//
// 2026-12-04 独立评审 P1（已实测复现）：漏带 --backend postgres 时，旧实现把连接串当
// 相对路径拼到 HOME 下（前缀不再是 postgres://），随后 mkdirSync 建出**目录名含明文
// 密码**的目录，path 与缺库 message 原样回显密码，并在 duckdb/sqlite 后端上建出一个
// 垃圾库。修复在 resolveStoreConfig（唯一解析点）拒绝，一处覆盖全部命令。
//
// 另钉住两条复审 P2/P3：
//   - openGuardedSession → statGuard 的恢复 hint 必须带显式 --backend（sqlite 兄弟出口）；
//   - 前导空白的 URI 不得绕过逆守卫（trim 后再判）。
//
// 本文件不依赖 PostgreSQL：错误发生在连接之前，未设置 QIYU_TEST_PG_URL 也会运行。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
const origCwd = process.cwd()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-uri-guard-'))
  home = mkdtempSync(join(tmpdir(), 'qiyu-uri-guard-home-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_DB_PATH', ''); vi.stubEnv('QIYU_STORE_BACKEND', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
  // 每条用例都站在 dir 里：旧实现建目录发生在**实际 cwd**，不 chdir 断言就是恒真（复审 P3-4）。
  process.chdir(dir)
})
afterEach(() => {
  process.chdir(origCwd)
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
})

describe('URI 漏带 --backend postgres：解析点拒绝（P1 回归）', () => {
  captureIt('store init --db <URI>（默认 duckdb）→ 退出 2，点名来源与后端，不建任何文件', async () => {
    const code = await storeCommand(['init', '--db', URI])
    expect(code).toBe(2)
    expect(out).toContain('但当前后端是 duckdb')
    expect(out).toContain('--backend postgres')
    expect(out).not.toContain(PW)
    // 回归核心：旧实现会在 cwd 与 HOME 下各建出 postgres:/<user>:<password>@host/ 目录
    expect(readdirSync(dir)).toEqual([])
    expect(readdirSync(home)).toEqual([])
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

  captureIt('配置文件 store.path 是 URI（后端默认 duckdb）→ 同样拒绝并点名配置键', async () => {
    const cfgDir = join(home, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true })
    // 0600：配置含凭证时权限过宽会被 config_insecure 拦下，那样就测不到本守卫了
    writeFileSync(join(cfgDir, 'config.json'),
      JSON.stringify({ profiles: { default: { store: { path: URI } } } }), { mode: 0o600 })
    const code = await storeCommand(['init'])
    expect(code).toBe(2)
    expect(out).toContain('来自 配置文件 profiles.default.store.path')
    expect(out).not.toContain(PW)
    expect(readdirSync(dir)).toEqual([])
    // 旧实现把配置里的「路径」join 到 HOME 下 —— 目录会落在 home，这里也要钉住
    expect(readdirSync(home).filter((n) => n !== '.config')).toEqual([])
  })

  captureIt('前导空白的 URI 也不能绕过守卫（复审 P3-2）', async () => {
    const code = await storeCommand(['init', '--db', ' ' + URI])
    expect(code).toBe(2)
    expect(out).toContain('但当前后端是 duckdb')
    expect(out).not.toContain(PW)
    expect(readdirSync(dir)).toEqual([])
  })

  captureIt('db tables --db <URI>（漏 backend）→ 同样在连接前拒绝，不回显口令', async () => {
    const code = await dbCommand(['tables', '--db', URI])
    expect(code).toBe(2)
    expect(out).toContain('但当前后端是 duckdb')
    expect(out).not.toContain(PW)
  })
})

describe('恢复 hint 必须复现本次显式后端（复审 P2，statGuard 兄弟出口）', () => {
  captureIt('db tables --backend sqlite --db <不存在的文件>：hint 带 --backend sqlite', async () => {
    const missing = join(dir, 'missing.sqlite')
    const code = await dbCommand(['tables', '--backend', 'sqlite', '--db', missing])
    // 退出 1 = statGuard 的 store_not_initialized；能力闸门是 usage（退出 2）且 hint 不含
    // store init 命令 —— 两个判据一起把「用例真的走到 statGuard」钉死。
    expect(code).toBe(1)
    const parsed = JSON.parse(out) as { error: { hint?: string } }
    expect(parsed.error.hint).toContain('qiyu store init')
    // 照 hint 执行若缺 --backend，会在 sqlite 目标上建出一个 DuckDB 库（恢复动作更糟）
    expect(parsed.error.hint).toContain('--backend sqlite')
    expect(readdirSync(dir)).toEqual([])
  })
})
