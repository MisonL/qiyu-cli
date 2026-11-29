// auth login 的 Windows 写序错误渲染：win32 分支在 macOS 上跑不到，这里用模块替身钉住文案契约。
//
// 判据都是「同一事实的两种说法」问题（CodeRabbit 2026-11-28 / Codex 65）：
// - 换入已发生、只是复核失败 → 不能说「凭证未写入」；
// - 载荷已发出后进程消失 → 只能说「结果未知」，两种断言都不许下；
// - 自检炸了 → 成功可以给，但必须带 warnings 说「没查成」。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'

const { writeConfigFile, checkPermissions } = vi.hoisted(() => ({
  writeConfigFile: vi.fn(),
  checkPermissions: vi.fn(),
}))

vi.mock('../../src/core/config.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/core/config.js')>()
  return { ...mod, writeConfigFile, checkPermissions }
})

import { authCommand } from '../../src/commands/auth.js'
import { WinWriteError } from '../../src/core/win-acl-write.js'

let out = ''
let err = ''
const ORIG_KEY = process.env.QIYU_APP_KEY
const ORIG_SECRET = process.env.QIYU_APP_SECRET
const ORIG_HOME = process.env.HOME
const ORIG_USERPROFILE = process.env.USERPROFILE
let home = ''

beforeEach(() => {
  out = ''; err = ''
  captureSinks((s) => { out += s }, (s) => { err += s })
  // 隔离 HOME：login 会读 ~/.config/qiyu/config.json，不隔离就依赖开发机真实配置。
  home = mkdtempSync(join(tmpdir(), 'qiyu-authwin-'))
  process.env.HOME = home
  // Windows 上 os.homedir() 取 USERPROFILE，两个变量一起隔离。
  process.env.USERPROFILE = home
  process.env.QIYU_APP_KEY = 'key-sentinel'
  process.env.QIYU_APP_SECRET = 'secret-sentinel'
  writeConfigFile.mockReset()
  checkPermissions.mockReset()
  checkPermissions.mockReturnValue({ ok: true })
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (ORIG_HOME === undefined) delete process.env.HOME; else process.env.HOME = ORIG_HOME
  if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = ORIG_USERPROFILE
  if (ORIG_KEY === undefined) delete process.env.QIYU_APP_KEY; else process.env.QIYU_APP_KEY = ORIG_KEY
  if (ORIG_SECRET === undefined) delete process.env.QIYU_APP_SECRET; else process.env.QIYU_APP_SECRET = ORIG_SECRET
})

const login = async (): Promise<number> => authCommand(['login'])
const json = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const errorOf = (): { message: string; hint: string; kind: string } =>
  (json() as { error: { message: string; hint: string; kind: string } }).error

describe('auth login：Windows 写序失败的如实报告', () => {
  it('载荷发出后进程消失 → 结果未知（不得断言已写入或未写入）', async () => {
    writeConfigFile.mockRejectedValue(new WinWriteError('write-secret', 'interrupted', undefined, undefined, undefined, true))
    expect(await login()).toBe(1)
    const e = errorOf()
    expect(e.kind).toBe('config_insecure')
    expect(e.message).toContain('写入结果未知')
    expect(e.message).not.toContain('凭证未写入')
    expect(e.message).not.toContain('凭证已写入')
    expect(e.hint).toContain('复核其 DACL')
  })

  it('换入后目标身份不符 → 目标可能被替换，不说「已写入」', async () => {
    writeConfigFile.mockRejectedValue(new WinWriteError('verify-target', 'target-identity-mismatch'))
    expect(await login()).toBe(1)
    const e = errorOf()
    expect(e.message).toContain('不是本次写入的文件')
    expect(e.message).not.toContain('凭证已写入 ')
  })

  it('换入成功、复核失败 → 已写入（wroteTarget）', async () => {
    writeConfigFile.mockRejectedValue(new WinWriteError('verify-target', 'target-sddl-mismatch'))
    expect(await login()).toBe(1)
    const e = errorOf()
    expect(e.message).toContain('凭证已写入')
    // 文案用的人话（walked through WRITE_REJECTION），不是把成因码原样抛给 Agent。
    expect(e.message).toContain('实际权限与受限权限不一致')
    expect(e.hint).toContain('Get-Acl')
  })

  it('换入前失败且有 tmp 残留 → 未写入，并点名残留文件', async () => {
    writeConfigFile.mockRejectedValue(
      new WinWriteError('replace', 'replace-failed', undefined, 'C:\\Users\\t\\.config\\qiyu\\.config.json.tmp-1', true),
    )
    expect(await login()).toBe(1)
    const e = errorOf()
    expect(e.message).toContain('凭证未写入')
    expect(e.hint).toContain('临时文件可能仍残留')
    expect(e.hint).toContain('.config.json.tmp-1')
    // 身份未确认的残留不能无条件叫人删除同名文件
    expect(e.hint).toContain('无法确认时不要删')
  })

  it('win32 自检抛异常 → 与 acl-unchecked 同为 config_insecure（退出 1）', async () => {
    const orig = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      writeConfigFile.mockResolvedValue(undefined)
      checkPermissions.mockImplementation(() => { throw new Error('probe output null') })
      expect(await login()).toBe(1)
      const e = errorOf()
      expect(e.kind).toBe('config_insecure')
      expect(e.message).toContain('复核未完成')
    } finally {
      if (orig) Object.defineProperty(process, 'platform', orig)
    }
  })

  it('写后自检抛异常 → 成功但带 warnings（不能把「没查成」说成「查过且合格」）', async () => {
    // 显式钉住非 win32：这条测的是 POSIX 分支（win32 的同一异常走 config_insecure）
    const orig = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      writeConfigFile.mockResolvedValue(undefined)
      checkPermissions.mockImplementation(() => { throw new Error('probe output null') })
      expect(await login()).toBe(0)
      const o = json() as { ok: boolean; meta?: { warnings?: string[] } }
      expect(o.ok).toBe(true)
      expect(o.meta?.warnings?.join('\n')).toContain('权限自检未完成')
    } finally {
      if (orig) Object.defineProperty(process, 'platform', orig)
    }
  })
})

describe('auth login：非 ACL 类写序拒绝指向真正的成因', () => {
  it('目录是重解析点 → message 点名重解析点，hint 给 fsutil，而不是「盘符可用」', async () => {
    writeConfigFile.mockRejectedValue(new WinWriteError('probe', 'dir-is-reparse', 'S-1-5-21-1-2-3-1001'))
    expect(await login()).toBe(1)
    const e = errorOf()
    expect(e.message).toContain('重解析点')
    expect(e.message).not.toContain('dir-is-reparse') // 内部标识不得直接给 Agent
    expect(e.hint).toContain('fsutil reparsepoint query')
    expect(e.hint).not.toContain('盘符可用')
    expect(e.hint).not.toContain('SetAccessRuleProtection') // 不是 ACL 成因，别给 DACL 重建
  })

  it('受限令牌 → 说明「判不了」，修法是换会话而不是改 ACL', async () => {
    writeConfigFile.mockRejectedValue(new WinWriteError('probe', 'restricted-token'))
    expect(await login()).toBe(1)
    const e = errorOf()
    expect(e.message).toContain('受限令牌')
    // 判不了 ≠ ACL 不合规：不给 DACL 重建命令
    expect(e.hint).toContain('判定不了')
    expect(e.hint).not.toContain('SetAccessRuleProtection')
  })

  it.each(['parent-open-failed', 'ancestor-open-failed', 'missing-paths'])('%s 仍走路径兜底（这几条真的是路径/IO 问题）', async (problem) => {
    writeConfigFile.mockRejectedValue(new WinWriteError('probe', problem))
    expect(await login()).toBe(1)
    const e = errorOf()
    expect(e.message).toContain('凭证未写入')
  })
})
