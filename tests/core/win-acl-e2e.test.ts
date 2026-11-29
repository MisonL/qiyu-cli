// tests/core/win-acl-e2e.test.ts —— Windows 上**真的执行**写序脚本（Windows CI 专用）
//
// 为什么需要：win-acl-write.test.ts 用注入的假子进程钉协议/判据，26KB 的 PowerShell 正文
// 在 CI 里从未被执行过（Codex 复查 P3）。本文件在 windows-latest 上跑真实 PowerShell：
//   - 复用档：判据全过 → done，且文件内容、属主、受保护单 ACE、配方掩码都对；
//   - 宽松父目录：probe 阶段 STOP，**且不落盘任何文件**（安全的写序不写「半个配置」）。
// 首次登录（无 ~/.config）需要判 %TEMP% 的祖先，宿主的 ACL 决定结果，不适合做固定断言——
// 那条路径由 Windows 真机五档手工覆盖。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runWriteInteractive, judgeCheckpoint, renderWriteScript } from '../../src/core/win-acl-write.js'
import { powershellPath } from '../../src/core/win-env.js'

const IS_WIN = process.platform === 'win32'

/**
 * 夹具子进程的环境：继承当前环境，但把 `PSModulePath` 钉到 **PowerShell 5.1 自己的**模块目录
 * （runner 用 pwsh 7 跑步骤，继承的模块路径指向 PS7 的模块）。
 */
const PS_ENV = (): NodeJS.ProcessEnv => ({
  ...process.env,
  PSModulePath: join(dirname(powershellPath()), 'Modules'),
})

/**
 * 夹具只用 .NET 访问器，**不用** `Get-Acl`/`Set-Acl`。
 *
 * 这两个 cmdlet 来自 `Microsoft.PowerShell.Security`；GitHub 的 Windows runner 加载不了该模块
 * （2026-11-29 两次 CI 实测："module could not be loaded"，与 `PSModulePath` 无关），
 * 而 `System.IO.*Info` 的访问器没有模块依赖。产品代码同口径（`win-acl.ts` 的探测脚本、
 * `win-env.ts` 的 %TEMP% 守卫也改成了 .NET）。
 */
function setPrivateAcl(paths: string[], withInherit: boolean): void {
  const ps = [
    "$ErrorActionPreference='Stop'",
    '$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl=[System.Security.AccessControl.DirectorySecurity]::new()',
    // 属主必须显式设成当前用户：提权会话的默认属主是 Administrators 组，`mkdir` 建出来的
    // 目录属主就不是自己，产品的目录配方（属主==当前用户）会判 untrusted-owner（CI 实测）。
    '$acl.SetOwner($sid)',
    '$acl.SetAccessRuleProtection($true,$false)',
    withInherit
      ? "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit, ObjectInherit','None','Allow'))"
      : "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','None','None','Allow'))",
    ...paths.map((p) => `[System.IO.DirectoryInfo]::new('${p.replace(/'/g, "''")}').SetAccessControl($acl)`),
  ].join('; ')
  execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 60_000, env: PS_ENV() })
}

/** 读某个路径的 ACL 事实（独立于产品代码的断言通道；同样只用 .NET 访问器）。 */
function aclFacts(path: string): {
  owner: string; protected: boolean; aces: number; self: string; aclOwner: boolean
  aceSid: string; aceMask: number; aceType: string
} {
  const q = path.replace(/'/g, "''")
  const ps = [
    "$ErrorActionPreference='Stop'",
    `if ([System.IO.File]::Exists('${q}')) { $a=[System.IO.FileInfo]::new('${q}').GetAccessControl() }`
      + ` else { $a=[System.IO.DirectoryInfo]::new('${q}').GetAccessControl() }`,
    '$x=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))',
    '$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$aceSid=""; $aceMask=-1; $aceType=""',
    'if ($x.Count -gt 0) {',
    '  $aceSid=$x[0].IdentityReference.Value',
    '  $aceMask=[int]$x[0].FileSystemRights',
    '  $aceType=[string]$x[0].AccessControlType',
    '}',
    '[ordered]@{ owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;'
      + ' protected=$a.AreAccessRulesProtected; aces=$x.Count; self=$sid;'
      + ' aceSid=$aceSid; aceMask=$aceMask; aceType=$aceType }'
      + ' | ConvertTo-Json -Compress',
  ].join('; ')
  const raw = execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 60_000, encoding: 'utf8', env: PS_ENV() })
  const o = JSON.parse(raw) as {
    owner: string; protected: boolean; aces: number; self: string
    aceSid: string; aceMask: number; aceType: string
  }
  return {
    ...o,
    aclOwner: o.owner === o.self,
  }
}

describe.runIf(IS_WIN)('写序脚本在真实 PowerShell 上端到端', () => {
  const roots: string[] = []
  const restores: Array<() => void> = []
  afterEach(() => {
    for (const r of restores.splice(0)) r()
    for (const r of roots.splice(0)) { try { rmSync(r, { recursive: true, force: true }) } catch { /* 忽略 */ } }
  })

  /**
   * 子进程的 %TEMP% 也必须是私有的：脚本在 Add-Type 之前先判定它（temp-insecure），
   * 而 CI 的 TEMP 与开发机的 TEMP 都可能对额外主体可写。这里换成夹具目录并恢复。
   */
  function privateTemp(): void {
    const dir = mkdtempSync(join(tmpdir(), 'qiyu-e2e-temp-'))
    roots.push(dir)
    setPrivateAcl([dir], true)
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP }
    process.env.TEMP = dir
    process.env.TMP = dir
    restores.push(() => {
      if (saved.TEMP === undefined) delete process.env.TEMP
      else process.env.TEMP = saved.TEMP
      if (saved.TMP === undefined) delete process.env.TMP
      else process.env.TMP = saved.TMP
    })
  }

  /** 搭一套「复用档」目录：.config 与 qiyu 都是受保护、单 ACE 的私有目录。 */
  function fixture(): { cfg: string; parent: string; tmp: string } {
    const root = mkdtempSync(join(tmpdir(), 'qiyu-e2e-'))
    roots.push(root)
    const home = join(root, 'home')
    const conf = join(home, '.config')
    const parent = join(conf, 'qiyu')
    for (const p of [home, conf, parent]) execFileSync('cmd', ['/c', 'mkdir', p])
    setPrivateAcl([home], true)
    setPrivateAcl([conf], true)
    setPrivateAcl([parent], true)
    return { cfg: join(parent, 'config.json'), parent, tmp: join(parent, '.config.json.tmp-e2e-1') }
  }

  it('复用档全绿 → done：内容逐字、属主=当前用户、受保护、单 ACE 授予当前用户且掩码=配方值', async () => {
    if (!IS_WIN) return
    privateTemp()
    const { cfg, parent, tmp } = fixture()
    const config = JSON.stringify({ profiles: { default: { credentials: { appKey: 'k', appSecret: 'SENTINEL-e2e' } } } })
    const phases: string[] = []
    // stderr 只进断言消息（失败排查用），不进产品文案。
    let stderrTail = ''
    const r = await runWriteInteractive({
      script: renderWriteScript({ configPath: cfg, parentDir: parent, tmpPath: tmp }),
      configPath: cfg, parentDir: parent, tmpPath: tmp, config,
      onCheckpoint: (cp) => { phases.push(cp.phase as string); return judgeCheckpoint(cp) },
      onStderr: (text) => { stderrTail = (stderrTail + text).slice(-4000) },
      // 冷启动的 Windows runner 上，第一次 Add-Type 编译（含 csc 与 Defender 扫描）实测
      // 超过 60s：60s 超时把「正在编译」判成 script-failed（2026-11-29 CI）。这是夹具的
      // 耐心问题，不是产品行为——放宽到 180s，断言本身不变。
      timeoutMs: 180_000,
    })
    // 失败时把结果与已完成相位写进断言消息（CI 日志只显示被截断的对象）。
    expect(r, `result=${JSON.stringify(r)} phases=${JSON.stringify(phases)} stderr=${stderrTail}`).toMatchObject({ ok: true, stage: 'done' })
    expect(phases).toEqual(['parent'])
    expect(readFileSync(cfg, 'utf8')).toBe(config)
    const f = aclFacts(cfg)
    expect(f.aclOwner).toBe(true)
    expect(f.protected).toBe(true)
    expect(f.aces).toBe(1)
    // 单 ACE 的**主体与掩码**也要钉住：只数 ACE 个数时，一条授给 Everyone 的 ACE
    // 同样能通过（Codex 复查 P2）。配方掩码与 win-acl.ts 的写面判据同值。
    expect(f.aceType).toBe('Allow')
    expect(f.aceSid).toBe(f.self)
    expect(f.aceMask).toBe(0x13019f)
    // tmp 不得残留，目录里只剩 config.json
    expect(readdirSync(parent)).toEqual(['config.json'])
  }, 300_000)

  it('父目录对 Everyone 有写权限 → probe 阶段 STOP，且不落盘（没有半个配置）', async () => {
    if (!IS_WIN) return
    privateTemp()
    const { cfg, parent, tmp } = fixture()
    // 让 .config 对 Everyone 可写：父目录写面判据必须拒绝
    execFileSync('icacls', [join(parent, '..'), '/grant', '*S-1-1-0:(OI)(CI)M'], { timeout: 20_000 })
    const config = JSON.stringify({ profiles: {} })
    const r = await runWriteInteractive({
      script: renderWriteScript({ configPath: cfg, parentDir: parent, tmpPath: tmp }),
      configPath: cfg, parentDir: parent, tmpPath: tmp, config,
      onCheckpoint: (cp) => judgeCheckpoint(cp),
      timeoutMs: 120_000,
    })
    expect(r).toMatchObject({ ok: false, stage: 'probe', problem: 'parent-writable' })
    expect(readdirSync(parent)).toEqual([])
  }, 300_000)

  it('%TEMP% 对 Everyone 可写 → 在 Add-Type 之前拒绝（temp-insecure），不落盘', async () => {
    if (!IS_WIN) return
    const { cfg, parent, tmp } = fixture()
    const open = mkdtempSync(join(tmpdir(), 'qiyu-e2e-temp-open-'))
    roots.push(open)
    execFileSync('icacls', [open, '/grant', '*S-1-1-0:(OI)(CI)M'], { timeout: 20_000 })
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP }
    process.env.TEMP = open
    process.env.TMP = open
    restores.push(() => {
      if (saved.TEMP === undefined) delete process.env.TEMP
      else process.env.TEMP = saved.TEMP
      if (saved.TMP === undefined) delete process.env.TMP
      else process.env.TMP = saved.TMP
    })
    const config = JSON.stringify({ profiles: {} })
    const r = await runWriteInteractive({
      script: renderWriteScript({ configPath: cfg, parentDir: parent, tmpPath: tmp }),
      configPath: cfg, parentDir: parent, tmpPath: tmp, config,
      onCheckpoint: (cp) => judgeCheckpoint(cp),
      timeoutMs: 120_000,
    })
    expect(r).toMatchObject({ ok: false, stage: 'probe', problem: 'temp-insecure' })
    expect(readdirSync(parent)).toEqual([])
  }, 300_000)
})
