// tests/commands/credentials-single-read.test.ts —— 凭证解析对配置文件的**读取次数**（2026-12-17）。
//
// 为什么需要这一条：kb 写族把快照 `profile` 字段与删除指纹 `snapshot_hash` 的绑定压在
// 「标签与凭证同源」上。同源有两层：
//   ① 调用方不许在取到凭证之后再读一次配置算标签（由 `resolveCredentialsWithLabel` 的
//      出口形状保证，`tests/commands/kb.test.ts` 的「读期间配置文件被改档」用例钉住）；
//   ② **解析内部**也不许把「取凭证」和「取档名」拆成两次选档 —— 一次命令里读两遍配置，
//      两遍之间 `defaultProfile` 被并发改写，就会返回「A 档的凭证 + B 档的标签」，
//      调用方再怎么只用一次结果也照样错档（CodeRabbit 2026-12-17 正是问的这一条）。
// ②靠读代码能确认（`fileProfile` 只调一次 `loadConfigChecked`，`profileName` 与 `profile`
// 出自同一个内存对象），但**确认不了就不会被发现的回归**得由测试兜：本文件按路径统计
// `readFileSync` 的调用次数，把「一次解析 = 至多一遍配置文件读取」钉成断言。
//
// ⚠️ 边界（如实写）：本文件只数**读取次数**，不证明读取的内容一致，也不覆盖
// `checkPermissions` 的 stat/lstat（那不是取值通道）。窗口期改档的真正语义由
// `tests/commands/kb.test.ts` 那条用例负责。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 每次 readFileSync 的目标路径（node:fs 被 mock 后由本文件的 spy 填入）。 */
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

const { resolveCredentialsWithLabel } = await import('../../src/commands/credentials-source.js')

let home = ''
let cfg = ''

beforeEach(() => {
  readLog.length = 0
  home = mkdtempSync(join(tmpdir(), 'qiyu-cread-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
  // 计数只在打桩之后清零：夹具自身的写入不在此列（writeFileSync 是真实实现）。
  readLog.length = 0
})
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })

function writeCfg(obj: unknown): void {
  const dir = join(home, '.config', 'qiyu')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  cfg = join(dir, 'config.json')
  writeFileSync(cfg, JSON.stringify(obj))
  chmodSync(cfg, 0o600)
  readLog.length = 0
}

const cfgReads = (): number => readLog.filter((p) => p === cfg).length

describe('一次凭证解析 = 至多一遍配置文件读取', () => {
  it('从文件选档的成功路径：配置文件恰好被读一次（凭证与档名同一次选档）', () => {
    writeCfg({ defaultProfile: 'prod', profiles: {
      prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
      beta: { credentials: { appKey: 'bk', appSecret: 'bs' } },
    } })
    const r = resolveCredentialsWithLabel({ appKey: 'pk-half' }, { configPath: cfg, envProfile: undefined })
    expect((r as { ok: boolean }).ok).toBe(true)
    // ⚠️ 必须是 1，不是「≤1」：0 意味着凭证并非来自文件（本用例的前提就假了），
    // 2 意味着「取凭证」与「取档名」分成了两次选档 —— 那正是被否掉的形态。
    expect(fs.existsSync(cfg)).toBe(true)
    expect(cfgReads(), `配置文件被读了 ${cfgReads()} 次；拆成两次选档就有 TOCTOU 窗口`).toBe(1)
  })

  it('环境凭证齐备 → 一遍都不读（既有契约「env 完整时不读文件」在计数口径下同样成立）', () => {
    writeCfg({ defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    const r = resolveCredentialsWithLabel({ appKey: 'ek', appSecret: 'es' }, { configPath: cfg })
    expect((r as { ok: boolean }).ok).toBe(true)
    expect(cfgReads()).toBe(0)
  })

  it('解析失败（两处都缺凭证）→ 也只读一次，不产生第二个取值通道', () => {
    writeCfg({ profiles: { other: { credentials: { appKey: 'ok', appSecret: 'os' } } } })
    const r = resolveCredentialsWithLabel({}, { configPath: cfg, envProfile: undefined })
    expect((r as { ok: boolean }).ok).toBe(false)
    expect(cfgReads()).toBe(1)
  })
})
