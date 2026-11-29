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
