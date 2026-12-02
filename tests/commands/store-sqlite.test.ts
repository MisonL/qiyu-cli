// tests/commands/store-sqlite.test.ts —— C2-core：写路径命令族在 SQLite 后端上的端到端面。
//
// 覆盖：store init/status（目录查询走 sqlite_master/pragma）、sync status/verify 在
// SQLite 库上的前置检查与输出（不得出现 information_schema 类错误）。
// 不触网：sync 只读本地库；不调用 sync run（其网络面由既有 fetch 桩测试覆盖）。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeCommand } from '../../src/commands/store.js'
import { syncCommand } from '../../src/commands/sync.js'

vi.setConfig({ testTimeout: 30_000 })
// better-sqlite3 13 要求 Node >=22；CI 的 20.12 job 跳过（后端在 Node 20 上按依赖错误拒绝）。
const SQLITE_OK = Number(process.versions.node.split('.')[0]) >= 22

let home = ''
let out = ''
let err = ''
const dbPath = (): string => join(home, 'q.db')
const DB = (): string[] => ['--backend', 'sqlite', '--db', dbPath()]

beforeEach(() => {
  out = ''; err = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-sqlite-cmd-'))
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  // ⚠️ 红线：绝不触网。凭证显式置空（拒绝从宿主环境继承真实凭证），且 fetch 被替换成
  // 「一调用就炸」——sync 命令若真的试图发请求，测试会以硬失败暴露，而不是静默触网。
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('测试禁止触网：fetch 被调用') }))
  captureSinks((s) => { out += s }, (s) => { err += s })
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})
const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const data = (): Record<string, unknown> => parsed().data as Record<string, unknown>
const meta = (): Record<string, unknown> => (parsed().meta ?? {}) as Record<string, unknown>

describe.skipIf(!SQLITE_OK)('SQLite 后端：store init / status', () => {
  it('init 建库并如实回显 backend=sqlite 与表清单', async () => {
    expect(await storeCommand(['init', ...DB()])).toBe(0)
    expect(existsSync(dbPath())).toBe(true)
    expect(data().backend).toBe('sqlite')
    const tables = data().tables as string[]
    expect(tables).toContain('tickets')
    expect(tables).toContain('sync_state')
  })

  it('status 在 SQLite 上输出表与行数（目录查询不依赖 information_schema）', async () => {
    expect(await storeCommand(['init', ...DB()])).toBe(0)
    out = ''
    expect(await storeCommand(['status', ...DB()])).toBe(0)
    expect(data().backend).toBe('sqlite')
    const tables = data().tables as Array<{ name: string; rows: number }>
    expect(tables.some((t) => t.name === 'schema_version' && t.rows > 0)).toBe(true)
    // 图例说清读路径仅 duckdb（契约诚实性）
    const notes = meta().field_notes as Record<string, string>
    expect(notes.backend).toContain('sqlite')
    expect(notes.backend).toContain('duckdb')
  })

  it('未 init 的 SQLite 文件（空库）→ store_not_initialized（引导 init 带本次路径）', async () => {
    expect(await storeCommand(['status', ...DB()])).toBe(1)
    const e = parsed().error as Record<string, unknown>
    expect(e.kind).toBe('store_not_initialized')
    expect(String(e.hint)).toContain('store init')
    expect(String(e.hint)).toContain(dbPath())
    // 显式 `--backend sqlite` 必须随恢复命令回显：省略会按配置默认（duckdb）建出错误格式的库
    expect(String(e.hint)).toContain('--backend sqlite')
  })

  it('schema_version 混入文本时 status 不输出 NaN→null，按 0 + warning 点名真实读数', async () => {
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(dbPath())
    // version 列没有 PRIMARY KEY（本 CLI 的列有）：SQLite 的动态类型允许文本混入，
    // MAX(version) 因此返回文本 —— 旧实现 Number('oops')=NaN，JSON 序列化写成 null。
    raw.exec("CREATE TABLE schema_version (version INTEGER); INSERT INTO schema_version VALUES (11); "
      + "INSERT INTO schema_version VALUES ('oops')")
    raw.close()
    expect(await storeCommand(['status', ...DB()])).toBe(0)
    expect(data().schema_version).toBe(0)
    const warnings = meta().warnings as string[]
    expect(warnings.some((w) => w.includes('不是安全范围内的整数') && w.includes('"oops"'))).toBe(true)
  })

  it('他人库（有表无 schema_version）在 SQLite 上同样被拒', async () => {
    const Database = (await import('better-sqlite3')).default as new (p: string) => {
      exec: (s: string) => void; close: () => void
    }
    const raw = new Database(dbPath())
    raw.exec('CREATE TABLE secret (x INTEGER)')
    raw.close()
    expect(await storeCommand(['init', ...DB()])).toBe(1)
    const e = parsed().error as Record<string, unknown>
    expect(e.kind).toBe('store_not_initialized')
    expect(String(e.message)).toContain('不是本 CLI 创建的')
  })
})

describe.skipIf(!SQLITE_OK)('SQLite 后端：sync status / verify 的前置检查', () => {
  it('sync status 在已初始化的 SQLite 库上可读（无 information_schema 错误）', async () => {
    expect(await storeCommand(['init', ...DB()])).toBe(0)
    out = ''
    const code = await syncCommand(['status', ...DB()])
    const body = parsed()
    if (code === 0) {
      expect(meta().field_notes).toBeTruthy()
    } else {
      // 已成功 init 过的库必须被 sync 认出：只允许「尚未同步过」（sync_not_run）。
      // 把 store_not_initialized 也算可接受会放过「sync 认不出已初始化的 SQLite 目录」回归
      //（CodeRabbit 2026-12-02）。
      const e = body.error as Record<string, unknown>
      expect(e.kind).toBe('sync_not_run')
      expect(String(e.message)).not.toMatch(/information_schema|Catalog Error|Binder Error/i)
    }
  })

  it('sync verify 在 SQLite 上不得落 internal（目录查询方言正确）且不触网', async () => {
    expect(await storeCommand(['init', ...DB()])).toBe(0)
    out = ''
    const code = await syncCommand(['verify', ...DB()])
    const body = parsed()
    if (code !== 0) {
      const e = body.error as Record<string, unknown>
      expect(e.kind).not.toBe('internal')
      expect(String(e.message)).not.toMatch(/information_schema|Catalog Error|Binder Error/i)
    }
    // sentinel 凭证下若 verify 真的发起请求，stub 的 fetch 会抛错并让命令失败——
    // 这里再显式钉一次「零调用」。
    expect(vi.mocked(globalThis.fetch as unknown as (...a: unknown[]) => unknown).mock?.calls?.length ?? 0).toBe(0)
  })
})
