// tests/commands/sync-config-single-read.test.ts —— 库路径与凭证必须来自**同一份配置修订**
// （CodeRabbit recheck26 major）。
//
// 为什么需要这一条：库侧（`resolveStoreConfig`）与凭证侧（`resolveCredentialsUsingFile`）
// 此前各读一次配置文件。两次读之间 `defaultProfile` 被改写（`auth login` 是原子 rename
// 换入）就会得到「A 的库 + B 的凭证」—— 凭证本身有效，错误检查拦不住，于是用 B 租户的
// 凭证往 A 的库里写（跨租户串数据）。现在两侧共用**同一次读取**。
//
// 防线：按路径统计 `readFileSync` 的调用次数 —— 一次 `sync run` = 一遍配置读取。
// （计数口径与 `tests/commands/credentials-single-read.test.ts` 同款：node:fs 被 mock 后
// 由本文件的计数桩填入；夹具自身的写入走真实实现，不计入。）
//
// ⚠️ 前提：凭证来自**文件**（环境变量齐备时凭证侧按契约不读文件 → 计数恒为 1，
// 那样这条用例就假绿了，故本文件显式不设 QIYU_APP_KEY/QIYU_APP_SECRET）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncCommand } from '../../src/commands/sync.js'
import { __resetPermissionWarnings } from '../../src/core/config.js'

// 成功路径要真开 DuckDB 库 + 跑迁移（冷启动在负载高的机器上可超过缺省 5s 超时，
// 那是环境慢不是回归 —— 与同目录其它真库用例一样显式放宽；recheck27 实测 5010ms 超时）。
vi.setConfig({ testTimeout: 60_000 })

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

let home = ''
let cfg = ''

beforeEach(() => {
  readLog.length = 0
  home = mkdtempSync(join(tmpdir(), 'qiyu-syncpair-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  // ⚠️ 凭证必须来自文件：环境变量齐备时凭证侧按契约不读文件（计数恒 1 → 假绿）。
  vi.stubEnv('QIYU_APP_KEY', '')
  vi.stubEnv('QIYU_APP_SECRET', '')
  vi.stubEnv('QIYU_PROFILE', '')
  __resetPermissionWarnings()
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

/** 写一份「默认档 = prod、凭证在文件里」的合法配置（含凭证 → 权限必须 0600）。 */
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

describe('一次 sync run = 一遍配置读取（库与凭证同源同修订）', () => {
  it('库路径与凭证来自同一份读取：配置文件恰好被读一次', async () => {
    // 库路径指向一个**目录** → 打开必然失败（命令在凭证解析之后退出），
    // 于是计数窗口正好覆盖「库侧读 + 凭证侧读」这两次。
    const asDir = join(home, 'not-a-file')
    mkdirSync(asDir, { recursive: true })
    writeCfg(asDir)

    const code = await syncCommand(['run', 'dim.staff'])
    expect(code, '库打不开时命令必须失败（用例的前提）').not.toBe(0)
    expect(cfgReads(), `配置文件被读了 ${cfgReads()} 次；两次各读一遍就有「A 的库 + B 的凭证」的窗口`).toBe(1)
  })

  it('凭证来自环境变量时也不额外读配置（既有契约「env 完整时不读文件」）', async () => {
    const asDir = join(home, 'not-a-file-2')
    mkdirSync(asDir, { recursive: true })
    writeCfg(asDir)
    vi.stubEnv('QIYU_APP_KEY', 'ek')
    vi.stubEnv('QIYU_APP_SECRET', 'es')

    const code = await syncCommand(['run', 'dim.staff'])
    expect(code).not.toBe(0)
    expect(cfgReads(), '环境凭证齐备 → 凭证侧不读文件').toBe(1)
  })

  it('成功路径（robots 兜底也复用同一次读取）：一次 sync run 仍只读一遍配置', async () => {
    // ⚠️ 前两条的夹具把 store.path 指向目录 → openStore 必然失败，**走不到**
    // robotsFromConfig 的调用点（Codex recheck27 评审 P2-2：robots 兜底此前不带 loaded，
    // 会在成功路径上再读一次配置 —— robots 与库/凭证来自两份不同的修订）。
    // 这里用能成功打开的库路径 + fetch 桩，让命令走完**成功路径**再数读次数。
    const p = join(home, 'ok.duckdb')
    writeCfg(p)
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, message: 'OK', data: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      const code = await syncCommand(['run', 'dim.staff', '--full', '--quiet', '--db', p])
      expect(code, '成功路径必须跑完（用例的前提）').toBe(0)
      expect(cfgReads(), `成功路径配置被读了 ${cfgReads()} 次`).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
