// src/core/win-env.ts
/**
 * 启动 Windows 子进程（PowerShell）时允许继承的**系统变量白名单**。
 *
 * ⚠️ 不能 `{...process.env}`：`auth login` 的 secret 来源之一就是 `QIYU_APP_SECRET`
 * 环境变量（`src/commands/auth.ts`），整份继承会把明文 secret 随环境交给子进程，
 * 违背「secret 只经 stdin」这条约束。读面 probe 与写序脚本必须共用这一份清单
 * （两处各写一份会漂移：CodeRabbit 2026-11-28 发现 probe 仍在整份继承）。
 */
const SAFE_ENV_KEYS = [
  'PATH', 'PATHEXT', 'COMSPEC', 'SystemRoot', 'windir',
  'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
] as const

export function pickSafeEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of SAFE_ENV_KEYS) {
    const v = source[k]
    if (typeof v === 'string') out[k] = v
  }
  return out
}

/**
 * PowerShell 可执行文件的**绝对路径**（读面 probe 与写序脚本共用）。
 *
 * ⚠️ 裸 `powershell.exe` 交给 CreateProcess 的搜索顺序是「应用目录 → 当前目录 →
 * 系统目录 …」：工作目录里投放一个同名程序就会以当前用户身份被执行。
 * 只有 SystemRoot/windir 都缺失（非 Windows 或异常环境）才回退裸名。
 */
export function powershellPath(source: NodeJS.ProcessEnv = process.env): string {
  const root = source.SystemRoot ?? source.windir
  if (typeof root === 'string' && root !== '') {
    return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  }
  return 'powershell.exe'
}

/**
 * 依赖 `Add-Type` 的脚本的**共用前置守卫**：判定系统临时目录只对可信主体可写。
 *
 * 为什么（真机 2026-11-28 实测）：`Add-Type` 经 CodeDom 把 C# 编译到
 * `Path.GetTempPath()` 下的随机目录，再 `LoadFile` 加载——编译与加载之间，能写入
 * `%TEMP%` 的另一主体可以替换产物，以当前用户身份执行。写序脚本随后要经 stdin
 * 接收 secret，读面探测的结论也要被信任，所以两侧都必须在 `Add-Type` **之前**判定。
 *
 * 判据：目录 DACL 存在且非 null；**属主受信**（不受信属主持隐含 WRITE_DAC，能随时改写
 * 这份 DACL）；并且**任意** Allow ACE（显式/继承/仅继承给子项都算）若带写类掩码，其主体
 * 必须是当前用户、SYSTEM、Administrators。仅继承给子项的 ACE 同样致命：Add-Type 的编译
 * 产物正是子对象，别人可以编译后、加载前改它；OWNER RIGHTS / CREATOR OWNER 对子对象解析
 * 为我们自己，按受信处理。判不了（访问器抛错、TEMP 缺失）= 拒绝，不放行。
 *
 * 守卫自带 `exit 0`：`refuseLine` 是脚本自己约定的拒绝输出（写序是固定 JSON 结果行，
 * 读面是拒绝标记），守卫拒绝时只输出它。
 */
export function tempGuardPs(refuseLine: string): string {
  return [
    '# Add-Type compiles through the system temp dir: if an untrusted principal can write',
    '# there, it can swap the compiled assembly between compile and load.',
    '# Pure .NET on purpose: Get-Acl/Set-Acl live in Microsoft.PowerShell.Security, which some',
    '# hosts cannot load (GitHub Windows runner, 2026-11-29: "module could not be loaded"),',
    '# and a guard that fails there would refuse every write for the wrong reason.',
    "$qgTmpDir = [System.IO.Path]::GetTempPath().TrimEnd('\\')",
    '$qgOk = $false',
    'try {',
    '  $qgAcl = [System.IO.DirectoryInfo]::new($qgTmpDir).GetAccessControl()',
    '  # A null DACL (no D: section / NO_ACCESS_CONTROL) grants every principal full access;',
    '  # an empty ACE list must not read as "nobody else can write".',
    '  $qgSddl = $qgAcl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)',
    '  if (($qgSddl -match "D:") -and ($qgSddl -notmatch "NO_ACCESS_CONTROL")) { $qgOk = $true }',
    '  $qgOwner = $qgAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    "  $qgTrust = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')",
    '  # An untrusted owner holds implied WRITE_DAC: it can rewrite this DACL at any time,',
    '  # so the ACE list below is only as trustworthy as the owner.',
    '  if (-not ($qgTrust -contains $qgOwner)) { $qgOk = $false }',
    "  $qgTrust += 'S-1-3-4'",
    "  $qgTrust += 'S-1-3-0'",
    '  # SID-typed rules: no name translation, so an unresolvable account can never masquerade.',
    '  foreach ($qgAce in $qgAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {',
    "    if ($qgAce.AccessControlType -ne 'Allow') { continue }",
    '    # Write-class mask: GENERIC_ALL/WRITE, write/append data, write EA/attributes, delete, WRITE_DAC/OWNER.',
    '    if (([int]$qgAce.FileSystemRights -band 0x500D0116) -eq 0) { continue }',
    '    # Inherit-only ACEs still matter: the compiled artifacts ARE children, so an ACE that',
    '    # grants another principal write to children lets it alter the assembly after compile',
    '    # and before load. (OWNER RIGHTS / CREATOR OWNER above resolve to us for those children.)',
    '    if (-not ($qgTrust -contains $qgAce.IdentityReference.Value)) { $qgOk = $false }',
    '  }',
    '} catch { $qgOk = $false }',
    `if (-not $qgOk) { ${refuseLine}; exit 0 }`,
  ].join('\n')
}
