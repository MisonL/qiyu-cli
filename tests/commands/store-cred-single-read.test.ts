// tests/commands/store-cred-single-read.test.ts —— 库路径与凭证必须来自**同一份配置修订**
// （工单/会话族；CodeRabbit recheck26 major 的同族缺陷，recheck27 由 Orca Claude worker 复评发现）。
//
// 为什么需要这一条：recheck26 已把「库侧（`resolveStoreConfig`）与凭证侧
// （`resolveCredentialsUsingFile`）各读一次配置文件」在 **sync 族**收敛成一次读取
// （`LoadedConfig` 贯穿两侧，见 `tests/commands/sync-config-single-read.test.ts`）。
// 但 **ticket / ticket-read / session 族**没有跟上：两侧仍各读一次 —— 两次读之间
// `defaultProfile` 或某档的凭证被改写（`auth login` 是原子 rename 换入）就会得到
// 「A 的库 + B 的凭证」：凭证本身有效、错误检查拦不住，工单就发到了另一个租户。
//
// 防线：按路径统计 `readFileSync` 的调用次数 —— 一次命令 = 一遍配置读取。
// ⚠️ 凭证必须来自**文件**：环境变量齐备时凭证侧按契约不读文件 → 计数恒为 1 → 假绿。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { it as captureIt, captureSinks } from '../helpers/capture.js'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { __resetBuckets } from '../../src/core/http.js'
import { __resetPermissionWarnings } from '../../src/core/config.js'

vi.setConfig({ testTimeout: 20_000 })

/** 每次 readFileSync 的目标路径（node:fs 被 mock 后由本文件的桩填入）。 */
const readLog: string[] = []

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((p: unknown, ...rest: unknown[]) => {
      readLog.push(String(p))
      return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
    }) as typeof actual.readFileSync,
  }
})

// ⚠️ 顶层 await 动态导入（与 `tests/commands/credentials-single-read.test.ts` 同款）：
// 工单命令的模块图在**导入期**就会读 params 注册表（`api.ts` → validation-overrides），
// 静态 import 会在 node:fs 的打桩装好之前跑那次读 → 误报「params 缺失或损坏」。
const { ticketCommand } = await import('../../src/commands/ticket.js')

let home = ''
let cfg = ''
let out = ''

beforeEach(() => {
  readLog.length = 0
  out = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-storecred-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
  // ⚠️ 凭证必须来自文件：环境变量齐备时凭证侧不读文件（计数恒 1 → 假绿）。
  vi.stubEnv('QIYU_APP_KEY', '')
  vi.stubEnv('QIYU_APP_SECRET', '')
  __resetBuckets()
  __resetPermissionWarnings()
  captureSinks((s) => { out += s }, () => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

/** 写一份「默认档 = prod、凭证在文件里、库指向本地 DuckDB」的合法配置。 */
function writeCfg(storePath: string): void {
  const dir = join(home, '.config', 'qiyu')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  cfg = join(dir, 'config.json')
  writeFileSync(cfg, JSON.stringify({
    defaultProfile: 'prod',
    profiles: {
      prod: {
        credentials: { appKey: 'pk', appSecret: 'ps' },
        store: { path: storePath, backend: 'duckdb' },
      },
      beta: {
        credentials: { appKey: 'bk', appSecret: 'bs' },
        store: { path: join(home, 'beta.duckdb'), backend: 'duckdb' },
      },
    },
  }))
  chmodSync(cfg, 0o600)
  readLog.length = 0
}

const cfgReads = (): number => readLog.filter((p) => p === cfg).length

/** 本地库夹具：两名客服（名字解析要读本地库 → 触发库侧配置读取）。 */
async function seed(): Promise<string> {
  const p = join(home, 'q.duckdb')
  const s = await createDuckDbStore({ backend: 'duckdb', path: p, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  await s.init()
  const row = (id: string, username: string) => ({
    id, username, realname: username, nickname: null, role: '0', roleId: null, status: '1',
    createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
    maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
    synchronized_at: '2026-12-01T00:00:00.000Z',
  })
  await s.upsert('staff', [row('1001', 'u001'), row('3002', 'u002')])
  await s.close()
  return p
}

/** fetch 打桩：绝不打真实七鱼服务。 */
function stubFetch(): void {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code: 200, data: { id: 1 } }),
    { status: 200, headers: { 'content-type': 'application/json' } }))))
}

describe('一次 ticket 写命令 = 一遍配置读取（库与凭证同源同修订）', () => {
  captureIt('工单转派（名字解析 + 发送）：配置文件恰好被读一次', async () => {
    const p = await seed()
    writeCfg(p)
    stubFetch()
    const code = await ticketCommand([
      'transfer', '--ticket-id', '5', '--staff', 'u001', '--assignee', 'u002', '--yes',
    ])
    expect(code, `工单写命令必须成功；输出：${out.slice(0, 300)}`).toBe(0)
    expect(cfgReads(), `配置文件被读了 ${cfgReads()} 次；两次各读一遍就有「A 的库 + B 的凭证」的窗口`).toBe(1)
  })
})
