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
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runWriteInteractive, judgeCheckpoint, renderWriteScript } from '../../src/core/win-acl-write.js'
import { powershellPath } from '../../src/core/win-env.js'

const IS_WIN = process.platform === 'win32'

/** 用独立的最小 PowerShell 调用做夹具：受保护、单 ACE、全权给当前用户。 */
function setPrivateAcl(paths: string[], withInherit: boolean): void {
  const ps = [
    "$ErrorActionPreference='Stop'",
    '$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl=New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetAccessRuleProtection($true,$false)',
    withInherit
      ? "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit, ObjectInherit','None','Allow')))"
      : "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','None','None','Allow')))",
    ...paths.map((p) => `Set-Acl -LiteralPath '${p.replace(/'/g, "''")}' -AclObject $acl`),
  ].join('; ')
  execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20_000 })
}

/** 读某个路径的 ACL 事实（独立于产品代码的断言通道）。 */
function aclFacts(path: string): { owner: string; protected: boolean; aces: number; self: string; aclOwner: boolean } {
  const ps = [
    "$ErrorActionPreference='Stop'",
    `$a=Get-Acl -LiteralPath '${path.replace(/'/g, "''")}'`,
    '$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '[ordered]@{ owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; protected=$a.AreAccessRulesProtected; aces=@($a.Access).Count; self=$sid }'
      + ' | ConvertTo-Json -Compress',
  ].join('; ')
  const raw = execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20_000, encoding: 'utf8' })
  const o = JSON.parse(raw) as { owner: string; protected: boolean; aces: number; self: string }
  return { owner: o.owner, protected: o.protected, aces: o.aces, self: o.self, aclOwner: o.owner === o.self }
}

describe.runIf(IS_WIN)('写序脚本在真实 PowerShell 上端到端', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const r of roots.splice(0)) { try { rmSync(r, { recursive: true, force: true }) } catch { /* 忽略 */ } }
  })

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

  it('复用档全绿 → done：内容逐字、属主=当前用户、受保护、单 ACE', async () => {
    if (!IS_WIN) return
    const { cfg, parent, tmp } = fixture()
    const config = JSON.stringify({ profiles: { default: { credentials: { appKey: 'k', appSecret: 'SENTINEL-e2e' } } } })
    const phases: string[] = []
    const r = await runWriteInteractive({
      script: renderWriteScript({ configPath: cfg, parentDir: parent, tmpPath: tmp }),
      configPath: cfg, parentDir: parent, tmpPath: tmp, config,
      onCheckpoint: (cp) => { phases.push(cp.phase as string); return judgeCheckpoint(cp) },
      timeoutMs: 60_000,
    })
    expect(r).toMatchObject({ ok: true, stage: 'done' })
    expect(phases).toEqual(['parent'])
    expect(readFileSync(cfg, 'utf8')).toBe(config)
    const f = aclFacts(cfg)
    expect(f.aclOwner).toBe(true)
    expect(f.protected).toBe(true)
    expect(f.aces).toBe(1)
    // tmp 不得残留，目录里只剩 config.json
    expect(readdirSync(parent)).toEqual(['config.json'])
  })

  it('父目录对 Everyone 有写权限 → probe 阶段 STOP，且不落盘（没有半个配置）', async () => {
    if (!IS_WIN) return
    const { cfg, parent, tmp } = fixture()
    // 让 .config 对 Everyone 可写：父目录写面判据必须拒绝
    execFileSync('icacls', [join(parent, '..'), '/grant', '*S-1-1-0:(OI)(CI)M'], { timeout: 20_000 })
    const config = JSON.stringify({ profiles: {} })
    const r = await runWriteInteractive({
      script: renderWriteScript({ configPath: cfg, parentDir: parent, tmpPath: tmp }),
      configPath: cfg, parentDir: parent, tmpPath: tmp, config,
      onCheckpoint: (cp) => judgeCheckpoint(cp),
      timeoutMs: 60_000,
    })
    expect(r).toMatchObject({ ok: false, stage: 'probe', problem: 'parent-writable' })
    expect(readdirSync(parent)).toEqual([])
  })
})
