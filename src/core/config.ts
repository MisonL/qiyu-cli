// src/core/config.ts
//
// 配置文件的**通用层**（G1 第三批抽取）：路径解析、读文件、JSON 解析、
// 键白名单校验、credentials/robots 块校验、权限检查、原子写。
// 只 import node 内置与 **core 层内的纯模块**（`core/shell.js` 的 shellArg、`core/ids.js` 的
// judgeId、`core/win-acl*.js` 的权限裁决）—— 绝不 import `output.js` / `store/` / `sync/`。
// 这是「commands/auth.ts 与 commands/api.ts 不得加载 store/」这条分层红线（layering.test.ts
// 钉着）的解法：auth/api 只 import 本文件，`store/config.ts` 内部也走这里。
//
// ⚠️ 与 `store/config.ts` 的分工：本文件不知道任何 **store 专属**字段
// （backend/path/readOnlyRetryMs/batchSize/options 的语义校验仍在 store 侧），
// 只提供「配置文件作为载体」的全部通用能力。错误文案与 C1 逐字兼容 ——
// 现有 25 条 config.test.ts 一条不改地全绿是本次抽取的验收线。

import { readFileSync, writeFileSync, lstatSync, statSync, existsSync, mkdirSync, renameSync, chmodSync, accessSync, constants as fsConstants } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, isAbsolute, win32 } from 'node:path'
import { shellArg } from './shell.js'
import { judgeId, idProblemText } from './ids.js'
import { checkWinAcl, describeAclProblem, isWellFormedSid, type AclProblem } from './win-acl.js'
import { writeConfigFileWin32 } from './win-acl-write.js'

/** 顶层已知键 —— 未知键 fail-closed（spec §3.3）。 */
export const KNOWN_TOP = new Set(['defaultProfile', 'profiles'])
/** profile 内已知键：store（C1）+ credentials/robots（G1 起，`auth login` 写入）。 */
export const KNOWN_PROFILE = new Set(['store', 'credentials', 'robots'])

/** profile 级凭证块。写入方（auth login）与读取方（whoami/api）共用这一形态。 */
export interface CredentialsBlock { appKey: string; appSecret: string }

/** 某个 profile 的完整配置块（store 部分的语义校验在 store/config.ts）。 */
export interface ProfileBlock {
  store?: Record<string, unknown>
  credentials?: CredentialsBlock
  robots?: Record<string, string>
}

/** 整份配置文件（解析并校验后的形态）。 */
export interface QiyuConfigFile {
  defaultProfile?: string
  profiles: Record<string, ProfileBlock>
}

/** 配置文件的默认路径（`~/.config/qiyu/config.json`）。 */
export function configPathFor(home: string = homedir()): string {
  return join(home, '.config', 'qiyu', 'config.json')
}

/** 读出配置文件原文并解析为普通对象；文件不存在返回 `{}`。校验由 `parseConfig` 做。 */
export function readConfigRaw(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {}
  let raw: string
  try {
    raw = readFileSync(configPath, 'utf8')
  } catch (e) {
    // ⚠️ EACCES/EPERM 不包成普通 Error：Windows 上 fs.access 不评估 NTFS ACL，
    // 真拒绝可能出现在这里（CodeRabbit 第十三轮），必须与探测点同口径给
    // config_insecure + 平台化修法（见 `permissionReadError`）。
    const code = (e as { code?: string }).code
    if (code === 'EACCES' || code === 'EPERM') throw permissionReadError(configPath)
    throw new Error(`无法读取配置文件 ${configPath}：${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch (e) {
    // ⚠️ 绝不能把 `e.message` 附上：V8 的 JSON.parse 报错**自带出错位置附近的原文片段**
    // （`Unexpected token 'F', "FAKESECRET…" is not valid JSON`）。配置文件里就有凭证，
    // 原样带出等于把 appKey/appSecret 的前若干字符写进 stdout —— 违反「凭据绝不出现在
    // stdout」这条红线（与 store 层 stripSqlEcho 同类：外部字节进报文前必须先剥离）。
    // 只保留**位置信息**（`at position N (line L column C)`），它对定位语法错误足够，
    // 且不含任何文件内容；取不到位置时退化为纯类别描述。
    throw new Error(`配置文件 ${configPath} 不是合法 JSON${jsonErrorPosition(e)}`)
  }
}

/**
 * 从 `JSON.parse` 的报错里**只**抽出位置后缀（`。语法错误在 position 12（第 1 行第 13 列）`）。
 * 报错文本里的原文片段一律丢弃 —— 那是文件内容，可能含凭证（见 `readConfigRaw` 的说明）。
 * V8 的两种形态都覆盖：新式 `… in JSON at position 5 (line 1 column 6)` 与
 * 旧式 `… at position 5`；两者都无则返回空串（只留类别描述）。
 */
function jsonErrorPosition(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  const m = /\bat position (\d+)(?:\s*\(line (\d+) column (\d+)\))?/.exec(msg)
  if (!m) return ''
  return m[2] !== undefined
    ? `。语法错误在 position ${m[1]}（第 ${m[2]} 行第 ${m[3]} 列）`
    : `。语法错误在 position ${m[1]}`
}

function assertObject(v: unknown, label: string): Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error(`配置文件 ${label} 必须是对象`)
  }
  return v as Record<string, unknown>
}

/**
 * 结构校验：顶层/profile/credentials/robots 的形态与类型。
 * ⚠️ **不**校验 store 块的内容（backend 枚举、正整数上界等）—— 那是
 * `store/config.ts` 的领域知识，本文件只保证「它是一个对象、键已知」。
 */
export function parseConfig(raw: Record<string, unknown>): QiyuConfigFile {
  // ⚠️ 顶层形态必须先验（2026-11-14，历史审查 PR#4 复核）：`readConfigRaw` 只保证
  // 「是合法 JSON」，`as Record<string, unknown>` 是**强转**。此前标量（`42` / `"x"`）
  // 的 `Object.keys` 是 `[]`，被静默当成空配置 → 所有调用方回落默认库/默认 robots；
  // `null` 更糟：`Object.keys(null)` 抛 TypeError，经 `failFromTagged` 成「用法错误」，
  // Agent 会以为自己参数写错了。配置文件写坏 ≠ 没配。
  assertObject(raw, '顶层')
  for (const k of Object.keys(raw)) {
    if (!KNOWN_TOP.has(k)) throw new Error(`配置文件未知键：${k}`)
  }
  // ⚠️ null 原型（2026-10-27，CodeRabbit 实测复现）：普通 `{}` 上
  // `profiles['constructor']` 命中的是 `Object.prototype.constructor`（非 undefined）——
  // 拼错成 `--profile constructor` 会绕过「未知 profile 必须拒绝」的守卫，静默回落默认库；
  // 而 `profiles['__proto__'] = block` 会**改掉原型**而不是建键。两个入口都由这一行关掉：
  // 查不到继承属性，`__proto__` 也只是个普通键名。
  const profiles: Record<string, ProfileBlock> = Object.create(null)
  if (raw.profiles !== undefined) {
    const profObj = assertObject(raw.profiles, 'profiles')
    for (const [name, prof] of Object.entries(profObj)) {
      const p = assertObject(prof, `profiles.${name}`)
      for (const k of Object.keys(p)) {
        if (!KNOWN_PROFILE.has(k)) throw new Error(`配置文件未知键：profiles.${name}.${k}`)
      }
      const block: ProfileBlock = {}
      if (p.store !== undefined) block.store = assertObject(p.store, `profiles.${name}.store`)
      if (p.credentials !== undefined) {
        const c = assertObject(p.credentials, `profiles.${name}.credentials`)
        if (typeof c.appKey !== 'string' || !c.appKey) {
          throw new Error(`配置文件 profiles.${name}.credentials.appKey 必须是非空字符串`)
        }
        if (typeof c.appSecret !== 'string' || !c.appSecret) {
          throw new Error(`配置文件 profiles.${name}.credentials.appSecret 必须是非空字符串`)
        }
        block.credentials = { appKey: c.appKey, appSecret: c.appSecret }
      }
      if (p.robots !== undefined) {
        const r = assertObject(p.robots, `profiles.${name}.robots`)
        for (const [rid, rname] of Object.entries(r)) {
          // 键必须是能精确表示成**正安全整数**的十进制 id（唯一判据 core/ids.ts 的 judgeId）。
          // 此前只判 `/^\d+$/` 会放行 `0` 与 `9007199254740993` 这类越界值：后者被 `Number()`
          // 舍入成 9007199254740992 —— whoami 的确认值与 sync 的注入目标就都成了另一个
          // 机器人（Codex recheck23 P2-2）。
          const j = judgeId(rid)
          if (!j.ok) {
            throw new Error(
              `配置文件 profiles.${name}.robots 的键 ${JSON.stringify(rid)} ${idProblemText(j.problem)}`)
          }
          if (typeof rname !== 'string' || rname.trim() === '') {
            throw new Error(`配置文件 profiles.${name}.robots.${rid} 必须是非空字符串`)
          }
        }
        block.robots = r as Record<string, string>
      }
      profiles[name] = block
    }
  }
  let defaultProfile: string | undefined
  if (raw.defaultProfile !== undefined) {
    if (typeof raw.defaultProfile !== 'string') throw new Error('配置文件 defaultProfile 必须是字符串')
    defaultProfile = raw.defaultProfile
  }
  return { defaultProfile, profiles }
}

/**
 * 读 + 解析一步完成（文件不存在返回空结构）。**不含权限过宽的裁决**（见 `loadConfigChecked`）。
 *
 * ⚠️ 但「读不出来**是因为权限**」在这里就要分流（Codex 2026-11-10 第四轮 P2）：
 * `readConfigRaw` 把读失败包成无 kind 的普通 Error，与「畸形 JSON」同一个出口 ——
 * 调用方各自的「权限拒绝」分支于是全是死代码（login 报 config_invalid、store 侧被
 * 包成 usage 退出码 2，而 api/sync 走另一条路报 config_insecure：同一状态三种说法）。
 * 探测放在**唯一读取点**，所有调用方（auth/api/sync/store）自动同口径。
 */
export function loadConfigFile(configPath: string): { file: QiyuConfigFile; exists: boolean } {
  assertConfigReadable(configPath)
  const exists = existsSync(configPath)
  const raw = readConfigRaw(configPath)
  return { file: parseConfig(raw), exists }
}

/**
 * 把路径渲染成**可直接粘贴进 shell** 的形态（含空白或 shell 特殊字符时加双引号）。
 *
 * ⚠️ 为什么 hint 里要引号（CodeRabbit 2026-10-26）：配置路径来自 `HOME`，而 `HOME`
 * 可以含空格（如 `/Users/John Doe`）。不引号时 hint 里的 `chmod 600 /Users/John Doe/...`
 * 会被 shell 拆成多个参数 —— 用户照着抄反而得到一条 `chmod: 无法访问 'Doe/...'`，
 * 而这条 hint 的全部价值就是"照着执行就能修好"。
 *
 * ⚠️ 导出给 `commands/auth.ts` 的写后自检用：那是**唯一**不走 `insecureConfigError`
 * 的权限 hint（消息不同：凭证已经写进去了），引号规则必须同源，否则同一个 chmod
 * 在一处可执行、在另一处不可执行。
 */
export function shellPath(p: string): string {
  return /[\s"'`$\\]/.test(p) ? `"${p.replace(/[\\"`$]/g, '\\$&')}"` : p
}

/** 权限拒绝的成因档：前四档是 POSIX 语义，后两档是 win32 ACL 三态（见 `checkPermissions`）。 */
export type PermReason = 'file' | 'dir' | 'unreadable' | 'dir-unreadable' | 'acl' | 'acl-unchecked'

/**
 * ACL 不合格时的**修法**（win32）：按 SID 重建「受保护 + 只授当前用户」的 DACL。
 *
 * 为什么带 SID 而不是 `%USERNAME%`：hint 会被原样执行，`%USERNAME%` 只在 cmd 展开、
 * Git Bash 与 pwsh 下是字面量；SID 在各 shell 下含义一致。
 *
 * ⚠️ 为什么不用 `icacls /inheritance:r /grant:r`（CodeRabbit 2026-11-28）：`/inheritance:r`
 * 会把继承来的 ACE 转成显式 ACE **保留**，`/grant:r` 只替换当前 SID 的授权——名单外账户的
 * 显式/继承授权都删不掉，跑了也修不好；它也改不了属主。这里用 PowerShell 新建一个
 * 受保护、单 ACE、属主=当前用户的 ACL 整体写回，才真正满足契约。
 *
 * ⚠️ 片段本身在 **PowerShell** 里执行（`$` 变量在外面被展开会坏）。
 * ⚠️ 路径**不做单引号转义**：PowerShell 5 把 U+2018/U+2019（智能引号）也当作字符串
 * 定界符，`'` 的转义规则挡不住它们——HOME 里出现一个弯引号就能让 hint 在用户机器上
 * 变成另一条命令。路径一律以 UTF-8 Base64 嵌入，命令里解码；SID 只接受
 * `S-\d+(-\d+)+` 形状（`isWellFormedSid`），否则不给命令。
 */
export function aclFixCommand(
  configPath: string, dir: string,
  acl?: { problem: AclProblem; selfSid?: string; onDir?: boolean; parentIsDir?: boolean },
): string {
  const onAncestor = acl?.problem.startsWith('ancestor-') ?? false
  const onParent = !onAncestor && (acl?.problem.startsWith('parent-') ?? false)
  const onDir = !onAncestor && !onParent && (acl?.onDir ?? false)
  // 三层语境三种目标：祖先（HOME）→ 上两级；父目录（~/.config）→ 上一级；目录/文件按 flag。
  // 语境里「parent」指谁随调用面而变：读面 parent 就是 qiyu 目录本身（parentIsDir），
  // 写序 parent 是 qiyu 的上一级 ~/.config。
  const target = onAncestor
    ? win32.dirname(win32.dirname(dir))
    : onParent ? (acl?.parentIsDir === true ? dir : win32.dirname(dir))
      : onDir ? dir : configPath
  // 路径经 Base64 注入：不需要任何引号规则，也就不存在「哪种引号被 PS 当成定界符」的问题。
  const b64 = (v: string): string => Buffer.from(v, 'utf8').toString('base64')
  if (acl?.selfSid === undefined || !isWellFormedSid(acl.selfSid)) {
    return `用「属性 → 安全 → 高级」把 ${target} 的 DACL 重建为只授当前账户（受保护、断开继承）——`
      + `判定拿不到可信的当前用户 SID，不给出可能半途失败的命令`
  }
  const isDir = onAncestor || onParent || onDir
  const aclType = isDir ? 'DirectorySecurity' : 'FileSecurity'
  const rule = isDir
    ? `New-Object System.Security.AccessControl.FileSystemAccessRule($aclSid,'FullControl','ContainerInherit, ObjectInherit','None','Allow')`
    : `New-Object System.Security.AccessControl.FileSystemAccessRule($aclSid,'FullControl','Allow')`
  let cmd = '在 PowerShell 中执行（若提示权限不足，改用管理员 PowerShell）：'
    + `$aclPath=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(target)}')); `
    + `$aclSid=New-Object System.Security.Principal.SecurityIdentifier('${acl.selfSid}'); `
    + `$aclObj=New-Object System.Security.AccessControl.${aclType}; `
    + '$aclObj.SetAccessRuleProtection($true,$false); '
    + `$aclObj.AddAccessRule((${rule})); `
    + 'Set-Acl -LiteralPath $aclPath -AclObject $aclObj'
  // 改属主需要额外权限（SeRestorePrivilege）；只有 WRITE_DAC 的普通账户只能重建 DACL——
  // 把它拆成独立一步，别让整条修复命令因 SetOwner 失败而全废。路径在这个独立步骤里
  // **重新解码**：`$aclPath` 只定义在上一行命令里，单独复制本步执行时它是空的
  // （Codex 复查 P2 实测：`icacls` 收到空路径只会报参数错误，修法等于没给）。
  if (acl.problem === 'untrusted-owner' || acl.problem === 'parent-untrusted-owner' || acl.problem === 'ancestor-untrusted-owner') {
    const pathExpr = `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(target)}')))`
    cmd += `；随后修属主（需管理员）：icacls ${pathExpr} /setowner "*${acl.selfSid}"`
  }
  return cmd
}

/**
 * 权限拒绝的**唯一构造点**（两个配置解析入口共用同一句话）。
 *
 * ⚠️ 为什么必须共用（2026-10-26 实测）：此前 `loadConfigChecked`（auth/api 走）抛带
 * `kind: config_insecure` 的错误，而 `store/config.ts`（store/db/query/stats/sync 走）
 * 抛**无 kind** 的普通 Error，各命令 catch 又一律 `usageFail(...)` —— 同一个危险状态
 * 因此有两种行为：`auth whoami` 是退出码 1 + `kind: config_insecure` + `chmod` hint；
 * 其余六条命令是退出码 2 + `kind: usage`（语义是"改参数重来"）且 hint 丢失。
 * Agent 会照退出码去改参数，而这件事只能由人去 chmod —— 设计稿 §3.4 与 README
 * 写的都是前者，所以 store 那条路径是缺陷，不是另一种口径。
 */
export function insecureConfigError(
  configPath: string, reason: PermReason,
  /** `dir-unreadable` 专用：路径上**最外层**被权限挡住的目录（见 `blockedAncestor`）。 */
  blockedDir?: string,
  /** 测试可注入；生产恒为 `process.platform`。 */
  platform: string = process.platform,
  /** `acl` / `acl-unchecked` 专用：具体的清单成因与当前用户 SID（hint 要生成可执行的 icacls）。 */
  acl?: { problem: AclProblem; selfSid?: string },
): Error {
  const dir = dirname(configPath)
  // ⚠️ 每种成因必须是各自的一句话（CR/Codex 2026-11-10 第六轮 + 第十轮；0.2.4 增两档 win32 ACL）：
  // `unreadable` 是**当前
  // 用户读不了**，与「含凭证且过宽」相反（那说的是别人能读）—— 套用过宽的文案会把
  // 「权限位全零、不含凭证的文件」说成凭证暴露风险，Agent 会去查一个不存在的泄露面；
  // `dir-unreadable` 又是另一层（目录进不去），修法与文案都不能套用文件那一档。
  // ⚠️ `dir-unreadable` 点名的必须是**真正挡路的目录**（Codex 2026-11-10 第十一轮 P2）：
  // `~/.config` 000 时 `accessSync(~/.config/qiyu, X_OK)` 同样 EACCES，照 `dirname` 报会
  // 让人 chmod 一条**本身都执行不了**的路径（实测 `chmod: … Permission denied`）。
  // ⚠️ Windows 上 EACCES/EPERM 的成因是 **ACL**（不是 POSIX 权限位），`chmod` 不存在于
  // Windows —— 修法必须平台化（Codex 2026-11-10 第十二轮 P2）：`icacls /reset` 恢复继承的
  // ACL；引号按 win32 方言走 `shellArg`（hint 会被真的执行，引号规则只许一个实现点）。
  const blocked = blockedDir ?? dir
  const win = platform === 'win32'
  const aclText = acl !== undefined ? describeAclProblem(acl.problem) : ''
  const what = reason === 'file'
    ? `配置文件 ${configPath} 含凭证但权限过宽（group/other 有权限位；可读时其他用户就能读到 appSecret）`
    : reason === 'dir'
      ? `配置目录 ${dir} 权限过宽（group/other 可写，文件可被整体替换）且配置含凭证`
      : reason === 'acl'
        ? `配置文件 ${configPath} 的 Windows ACL 不处于受信状态（${aclText}）`
        : reason === 'acl-unchecked'
          ? `无法判定配置文件 ${configPath} 的 Windows ACL 是否安全（${aclText}；按不安全处理，不冒认通过）`
          : reason === 'dir-unreadable'
            ? win
              ? `配置路径上的目录 ${blocked} 被 Windows ACL 拒绝访问（不是 POSIX 权限位，chmod 修不了它）`
              : `配置目录 ${blocked} 当前用户不可搜索（它挡在配置路径上，因此读不到其中的配置文件；`
                + `若它下面还有不可进入的层，修好这一层后重跑会重新点名；与文件里有没有凭证无关）`
            : win
              ? `配置文件 ${configPath} 被 Windows ACL 拒绝读取（不是 POSIX 权限语义，chmod 修不了它；与文件里有没有凭证无关）`
              : `配置文件 ${configPath} 当前用户没有读取权限（权限位拒绝了本次读取；与文件里有没有凭证无关）`
  const fix = reason === 'acl'
    ? aclFixCommand(configPath, dir, acl === undefined ? undefined : { ...acl, parentIsDir: true })
    : reason === 'acl-unchecked'
      ? acl?.problem === 'temp-insecure'
        ? '把 TEMP 与 TMP 指到一个仅当前用户、SYSTEM、Administrators 可写的目录后重试'
          + '（探测要在 %TEMP% 里编译辅助代码；目录可被他人改写时探测结论不可信，按不安全处理）'
        : `icacls ${shellArg(configPath, 'win32')}（先查看当前 ACL；本判据需要 PowerShell 可用且配置放在 NTFS 卷上）`
      : win && (reason === 'unreadable' || reason === 'dir-unreadable')
        ? `icacls ${shellArg(reason === 'dir-unreadable' ? blocked : configPath, 'win32')} /reset`
          + `（恢复继承的 ACL；也可在「属性 → 安全」里给当前用户授予读取权限）`
        : reason === 'dir' || reason === 'dir-unreadable'
          ? `chmod 700 ${shellPath(blocked)}`
          : `chmod 600 ${shellPath(configPath)}`
  return Object.assign(
    new Error(`${what}，已拒绝读取`),
    {
      code: 'config_insecure', kind: 'config_insecure', retryable: false,
      hint: `这是配置文件的权限问题，重试无用 —— 请执行：${fix}`,
    },
  )
}

/**
 * 路径上**最外层**不可进入（不可搜索）的目录 —— 修法必须落在它身上。
 *
 * ⚠️ 为什么不能直接用 `dirname(configPath)`（Codex 2026-11-10 第十一轮 P2，实测）：
 * `~/.config` 是 000、`~/.config/qiyu` 本身 700 时，`accessSync(qiyu, X_OK)` 照样 EACCES
 * （穿不过 .config），于是会被误当成「qiyu 挡路」。hint 因此建议 `chmod 700 …/qiyu` ——
 * 这条命令本身都执行不了（`chmod: … Permission denied`），照做后仍读不到配置。
 *
 * 从配置目录逐层向上探，记下**最后一个** EACCES/EPERM 的目录（即最外层挡路者）：
 * 它的父目录一定是能进入的（否则循环会继续往上），所以 `chmod 700` 对它的父目录有效、
 * 一定可执行。更深的层若也被挡，等这层修好后重跑会重新点名（文案里已说明）。
 * 上面某一层是**别的**错误（如 ENOTDIR）时停在那里，交回既有口径。
 */
function blockedAncestor(dir: string): string | null {
  let blocked: string | null = null
  let cur = dir
  for (;;) {
    try {
      accessSync(cur, fsConstants.X_OK)
      return blocked   // 这一层进得去：上面记下的最深不可进入者就是真正挡路的
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code !== 'EACCES' && code !== 'EPERM') return blocked
      blocked = cur
      const parent = dirname(cur)
      if (parent === cur) return blocked   // 到根了
      cur = parent
    }
  }
}

/**
 * 「配置文件读不出来**是因为权限**」→ 转成 `insecureConfigError`（同一个 kind，但成因文案与
 * 修法按「挡在哪一层」区分：读不了 ≠ 别人能读；**目录不可进入** ≠ 文件本身读不了）。
 *
 * ⚠️ 不能用 `existsSync` 判「有没有配置」（Codex 2026-11-10 第十轮 P2，实测）：父目录
 * `chmod 000` 时穿过它的 `stat` 被 EACCES 吞掉，`existsSync(文件)` 返回 **false** ——
 * 于是真配置被当成「不存在」，`auth whoami` 报 `auth_missing`、store/query 回落默认库，
 * 而用户真正要做的是 chmod 目录。改为直接 `accessSync`：**只有 ENOENT 才是「没有配置」**。
 *
 * 只按 errno 属性分流（EACCES / EPERM），不拿报文文本去挑 —— 见
 * `tests/open-failure-single-source.test.ts` 的同款规则。其余 errno（如 ENOTDIR）沿用
 * 旧口径「按缺失处理」：这条判据只回答「权限挡没挡住」，别的读失败不在这里另立成因。
 */
export function assertConfigReadable(configPath: string): void {
  try {
    accessSync(configPath, fsConstants.R_OK)
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code !== 'EACCES' && code !== 'EPERM') return
    // 同样是 EACCES，挡在哪一层决定修法：目录不可进入时对文件 chmod 本身就会失败，
    // 而目录又可能不是直接父目录（祖先被挡时子目录的 accessSync 一样报 EACCES）。
    throw permissionReadError(configPath)
  }
}

/**
 * 读点上 EACCES/EPERM 的**唯一分类出口**（`assertConfigReadable` 与 `readConfigRaw` 共用）。
 *
 * ⚠️ 为什么读点也要分流（CodeRabbit 2026-11-11 第十三轮）：Node 的 `fs.access` 在 Windows
 * 上**不评估 NTFS ACL** —— ACL 拒绝时 `accessSync(R_OK)` 可能成功、真拒绝发生在后面的
 * `readFileSync`。只靠探测点分流，`config_insecure`（含 icacls hint）在 Windows 上就是
 * **不可达分支**：拒绝被 `readConfigRaw` 包成无 kind 的普通 Error，login 报 config_invalid、
 * store 族报 usage 2 —— 「同一个危险状态，多种行为」的旧乱象全数复活。POSIX 上这也是
 * 竞态的兜底（access 通过后、读之前权限被改）。
 */
function permissionReadError(configPath: string): Error {
  const blocked = blockedAncestor(dirname(configPath))
  return blocked !== null
    ? insecureConfigError(configPath, 'dir-unreadable', blocked)
    : insecureConfigError(configPath, 'unreadable')
}

/**
 * 读 + 解析 + **权限裁决**（含凭证且过宽 → 抛带 kind 的错误）。
 *
 * ⚠️ 这是所有「按配置取凭证」的入口（auth/api/sync/store）应走的函数 ——
 * 权限裁决必须与读取同源，否则会出现「某条命令查了、另一条没查」的不一致，
 * 而那正是「同一个危险状态，两种行为」。无凭证的文件维持警告（C1 既有口径）。
 *
 * 抛出的错误带 `code/kind: 'config_insecure'`（退出码 1，重试无用）——
 * 调用方用 `failFromTagged` 原样转成信封；**不要**用 usageFail 包它
 * （那是"改参数重来"的语义，而这件事只能由人去 chmod）。
 */
export function loadConfigChecked(configPath: string): { file: QiyuConfigFile; exists: boolean } {
  const loaded = loadConfigFile(configPath)
  if (!loaded.exists) return loaded
  const perm = checkPermissions(configPath, {
    hasCredentials: configHasCredentials(loaded.file),
    onWarn: (m) => process.stderr.write(`${m}\n`),
  })
  if (!perm.ok) {
    throw insecureConfigError(configPath, perm.reason, undefined, process.platform,
      perm.aclProblem === undefined ? undefined : { problem: perm.aclProblem, selfSid: perm.selfSid })
  }
  return loaded
}

/**
 * 本进程内已发出过警告的路径 —— **警告去重**。
 *
 * ⚠️ 为什么需要（G1 实测）：`sync run` 一次执行读**两遍**配置 —— 凭证合流
 * （`credentials-source.ts`）与 `resolveStoreConfig` 各调一次权限检查。文件不含凭证
 * 但权限过宽时，同一条「权限过宽（建议 chmod 600）」会在 stderr 出现**两次**，
 * 用户会以为有两个不同的问题。拒绝路径不受影响（第一次就直接抛了）。
 * 按「检查项 + 路径」记键，同进程只说一次；跨进程（下一次命令调用）仍会提醒 ——
 * 警告的职责是"这次运行的环境有问题"，不是"这台机器上只许提一次"。
 */
const warnedPermissionPaths = new Set<string>()
/** 测试用：清空警告去重表（同 `__resetBuckets` 的先例 —— 模块级状态必须可重置）。 */
export function __resetPermissionWarnings(): void { warnedPermissionPaths.clear() }

/**
 * 权限检查（spec §3.4）。G1 起**含凭证即拒绝**（不再只是警告）：
 * 文件 0644 落盘的 appSecret 对同机其他用户可读 —— 「警告不阻断」是
 * C1 无凭证时代的口径，写入凭证后继续沿用等于每次调用都打印一句
 * 没人执行的提示。
 *
 * ⚠️ 拒绝判据 = 文件 group/other 有**任何**位 && 至少一个 profile 含 credentials。
 * 无 credentials 的文件维持警告（既有行为，C1 测试钉着）。
 * ⚠️ `auth login` 的写入路径（`writeConfigFile`）总是产出 0600 文件 —— 所以
 * 「含凭证且过宽」只会在用户手工 chmod 放宽时出现，此时拒绝并提示收紧。
 */
export type PermCheck =
  | { ok: true; checked: boolean }
  | { ok: false; checked: boolean; reason: PermReason; aclProblem?: AclProblem; selfSid?: string }

export function checkPermissions(
  configPath: string,
  opts: { hasCredentials: boolean; onWarn: (msg: string) => void },
  /** 测试可注入（在非 Windows 上覆盖 win32 三态接线，而不只靠真机 CI）；生产恒为 `process.platform`。 */
  platform: string = process.platform,
  /** 测试可注入的 ACL 探测（真实实现在 `core/win-acl.ts`）。 */
  winAcl: (configPath: string, dirPath: string) => ReturnType<typeof checkWinAcl> = checkWinAcl,
): PermCheck {
  // Windows：POSIX 权限位不成立（普通文件回读 666），改真探测 NTFS ACL（三态）。
  // ⚠️ 「不安全」与「判不了」必须分开：前者清 ACL，后者查环境（PowerShell/NTFS/受限令牌）。
  // 无凭证的文件维持「警告不阻断」的既有口径（与 POSIX 分支同构）；含凭证时两档都 fail closed。
  if (platform === 'win32') {
    const { verdict, userSid } = winAcl(configPath, dirname(configPath))
    if (verdict.ok) return { ok: true, checked: true }
    if (!opts.hasCredentials) {
      const key = `acl:${configPath}`
      if (!warnedPermissionPaths.has(key)) {
        warnedPermissionPaths.add(key)
        opts.onWarn(
          `配置文件 ${configPath} 的 Windows ACL 不处于受信状态`
            + `（${describeAclProblem(verdict.problem)}；建议用 icacls 收紧）`,
        )
      }
      return { ok: true, checked: verdict.checked }
    }
    return {
      ok: false,
      checked: verdict.checked,
      reason: verdict.checked ? 'acl' : 'acl-unchecked',
      aclProblem: verdict.problem,
      selfSid: userSid,
    }
  }
  const mode = statSync(configPath).mode & 0o777
  const fileWide = (mode & 0o077) !== 0
  if (fileWide) {
    if (opts.hasCredentials) return { ok: false, checked: true, reason: 'file' }
    const key = `file:${configPath}`
    if (!warnedPermissionPaths.has(key)) {
      warnedPermissionPaths.add(key)
      opts.onWarn(`配置文件 ${configPath} 权限过宽（建议 chmod 600）`)
    }
  }
  // 父目录：只查 group/other **写位**（0o755 是常规 umask 产物，不警告）；
  // 目录可整体替换文件 → 含凭证时同样拒绝。
  const dirMode = statSync(dirname(configPath)).mode & 0o777
  if ((dirMode & 0o022) !== 0) {
    if (opts.hasCredentials) return { ok: false, checked: true, reason: 'dir' }
    const dirKey = `dir:${dirname(configPath)}`
    if (!warnedPermissionPaths.has(dirKey)) {
      warnedPermissionPaths.add(dirKey)
      opts.onWarn(`配置目录 ${dirname(configPath)} 权限过宽（建议 chmod 700）`)
    }
  }
  return { ok: true, checked: true }
}

/** 配置文件是否含任何 credentials 块（权限升级判据）。 */
export function configHasCredentials(file: QiyuConfigFile): boolean {
  return Object.values(file.profiles).some((p) => p.credentials !== undefined)
}

/** 读某个 profile 的结果（凭证/robots 的共用出口）。 */
export interface FileProfileResult {
  profileName: string
  profile?: ProfileBlock
  /** 带 kind 的致命错误（权限拒绝）—— 调用方**必须** `failFromTagged` 转出，不能当"没读到"。 */
  fatal?: unknown
  /** 非致命问题（JSON 畸形/未知键）—— env 齐备时命令仍应工作，所以不阻断。 */
  warn?: string
}

/** `resolveProfileName` 的结果：生效的档名 + 是谁点名的（无人点名时 `source` 为 undefined）。 */
export interface ProfileNameChoice {
  name: string
  source?: '--profile' | 'QIYU_PROFILE' | 'defaultProfile'
}

/**
 * 「环境变量里的空串 = 未设置」的**唯一实现**（2026-10-29）。
 *
 * `export QIYU_DB_PATH=` 是 shell 里「变量没填」的典型形态，不是「把值设成空串」。
 * `''` 不是 null/undefined，`??` 链会把它当有效值放行 —— 于是它**遮蔽**下一层的真实值：
 *   · 档名：`QIYU_PROFILE=` 让 `auth login` 把凭证写进 `profiles[""]`（没人读的档）；
 *   · 库路径：`QIYU_DB_PATH=` 遮蔽配置文件里配好的 `store.path`，命令以「路径不能为空」
 *     失败，而报错还声称 `store.path` 也是空的（真库实测）。
 *
 * 调用方：`resolveProfileName` / `resolveStoreConfig` / `storeArgsFor`（sync install）/
 * `credentials-source` / `auth login`。新增环境变量读取一律用它，不要手写
 * `x !== undefined && x !== ''`（`tests/empty-string-single-source.test.ts` 会红）。
 *
 * ⚠️ 只有**恰好**空串算未设置；空白串（`'   '`）是非法值，凭证路径用
 * `isWhitespaceOnly` 拒绝并点名来源（2026-11-06 审查：此前没有一处拒绝）。
 * ⚠️ **显式 flag**（`--db ''`）不走这里：把用户明确给出的空值悄悄换成另一份资源，
 * 是「静默回落」缺陷本体，不是修复。
 */
export function nonEmptyValue(v: string | undefined): string | undefined {
  return v !== undefined && v !== '' ? v : undefined
}

/**
 * 「值只有空白字符」的**唯一实现**（2026-11-06 审查 A12）。
 *
 * 与 `nonEmptyValue`（只认**恰好**空串）分工：空串 = 未设置（回落下一层），
 * 纯空白 = 用户确实给了值、但那个值不可能是凭证（`export QIYU_APP_KEY=" "`、
 * 复制粘贴带上了空格）。此前注释说「由各调用方按自己的规则拒绝」，而凭证路径
 * **一处都没拒绝** —— `auth whoami` 报 `configured: true`、`api call` 拿它去签名，
 * 直到服务端 14001 才暴露。
 *
 * 凭证路径统一用它**拒绝并点名来源**（谁给的坏值修谁）；路径类参数不要用它
 * （`--db '   '` 有自己的报错，见 store/config.ts）。
 */
export function isWhitespaceOnly(v: string | undefined): boolean {
  return v !== undefined && v !== '' && v.trim() === ''
}

/**
 * profile 名的**唯一解析点**：`--profile` > `QIYU_PROFILE` > `defaultProfile` > 内置 `default`。
 *
 * ⚠️ 空串一律当**未设置**：`export QIYU_PROFILE=`（变量未设的典型形态）与
 * `"defaultProfile": ""`（JSON 里清空字段）都不该选中一个名叫空串的档。
 *
 * ⚠️ **为什么必须只有一处**（2026-10-29 真库实测）：`auth whoami` 与 `auth login` 曾各自
 * 用 `??` 链重写了一遍，而 `''` 不是 null/undefined、`??` 会把它放行 —— 于是同一份配置
 * 在不同命令上解出两个档名：
 *   · `"defaultProfile": ""` 时 `auth login` 把凭证写进 `profiles[""]`，而 `api call` /
 *     `store` / `sync` 按 `default` 读 —— login 报 `configured: true`、whoami 也报
 *     `configured: true`，可第一次真实调用报 `缺少 appKey`（凭证写进了没人读的档）；
 *   · `QIYU_PROFILE=` 时 `auth whoami` 选中空串档 → 报 `auth_missing`，而 `api call`
 *     照样从 `defaultProfile` 的档里读到凭证并发出请求 —— 同一台机器上两个命令给出
 *     相反的"凭证有没有配"。
 * README「配置文件」一节的空串口径（`QIYU_PROFILE=` 与 `"defaultProfile": ""` 视为未设置）
 * 就是本函数的规格；四个调用点（fileProfile / resolveStoreConfig / whoami / login）共用它，
 * 不得再各自写 `??` 链。
 */
export function resolveProfileName(opts: {
  flag?: string | undefined
  envProfile?: string | undefined
  defaultProfile?: string | undefined
} = {}): ProfileNameChoice {
  const flag = nonEmptyValue(opts.flag)
  if (flag !== undefined) return { name: flag, source: '--profile' }
  const env = nonEmptyValue(opts.envProfile)
  if (env !== undefined) return { name: env, source: 'QIYU_PROFILE' }
  const def = nonEmptyValue(opts.defaultProfile)
  if (def !== undefined) return { name: def, source: 'defaultProfile' }
  return { name: 'default' }
}

/**
 * 已读入的配置文件（**一次读取**的配对载体）。
 *
 * ⚠️ 为什么需要它（CodeRabbit recheck26 major）：库路径与凭证若各读一次配置，
 * 两次读之间配置被改写（`auth login` 是原子 rename 换入）就会**配错对**：
 * 库取自修订 A（defaultProfile=A）、凭证取自修订 B（defaultProfile=B）→
 * 用 B 租户的凭证往 A 的库里写。调用方读一次、把这份 `loaded` 同时交给两侧，
 * 两侧的取值就出自同一份修订。
 */
export interface LoadedConfig {
  file: QiyuConfigFile
  /** 配置文件是否存在（不存在 = 读到的空配置）。 */
  exists: boolean
}

/**
 * 读配置里某个 profile 的块（G1：凭证与 robots 都从这里取）。
 *
 * ⚠️ 走 `loadConfigChecked` —— **权限裁决与读取同源**，否则会出现
 * 「auth 查了、api 没查」的不一致：同一个危险状态两种行为。
 * ⚠️ 畸形配置**不抛**（只记 `warn`）：环境变量齐备时 `api call` 仍应能工作 ——
 * 把一个坏掉的配置文件升级成"所有命令都不可用"是过度反应。
 * 但**缺凭证**的最终判定仍由 `resolveCredentials` 做，本函数不越权下结论。
 *
 * ⚠️ `flagProfile` 是命令行的 `--profile`，必须与 store 侧 `resolveStoreConfig`
 * 走同一个 `resolveProfileName`：`QIYU_PROFILE=staging qiyu sync run --profile prod`
 * 若凭证据 env 选档、库按 flag 选档，就会拿 staging 的凭证往 prod 的库里写。
 * 优先级 flag > env > defaultProfile 由 `resolveProfileName` 保证（唯一实现）。
 *
 * ⚠️ `loaded` 是**同一次读取**的配对载体（见 `LoadedConfig`）：给了它就不再读文件 ——
 * 调用方负责把两侧的取值钉在同一份修订上。⚠️ 给了 `loaded` 时本函数**不再做权限裁决**
 * （裁决随读取同源，见上）；调用方必须自己裁决过（sync 命令族由 store 侧裁决）。
 */
export function fileProfile(
  configPath: string = configPathFor(),
  envProfile: string | undefined = process.env.QIYU_PROFILE,
  flagProfile?: string | undefined,
  loaded?: LoadedConfig,
): FileProfileResult {
  let file: QiyuConfigFile
  try {
    file = loaded?.file ?? loadConfigChecked(configPath).file
  } catch (e) {
    // 配置读不出来时只能按 flag/env 判档名（defaultProfile 也读不到）—— 空串口径与下面同源。
    const name = resolveProfileName({ flag: flagProfile, envProfile }).name
    // 权限拒绝带 kind（`config_insecure`）→ 致命；畸形配置无 kind → 非致命。
    return (e as { kind?: string }).kind !== undefined
      ? { profileName: name, fatal: e }
      : { profileName: name, warn: (e as Error).message }
  }
  const profileName = resolveProfileName({ flag: flagProfile, envProfile, defaultProfile: file.defaultProfile }).name
  const profile = file.profiles[profileName]
  return profile === undefined ? { profileName } : { profileName, profile }
}

/** 配置里某个 profile 的凭证（`fileProfile` 的便捷视图，供 `resolveCredentials` 的第三参）。 */
export function fileCredentials(
  configPath?: string,
  envProfile?: string,
  flagProfile?: string,
  loaded?: LoadedConfig,
): FileProfileResult & { creds?: CredentialsBlock } {
  const r = fileProfile(configPath, envProfile, flagProfile, loaded)
  return r.profile?.credentials === undefined ? r : { ...r, creds: r.profile.credentials }
}

/**
 * 原子写配置文件：**新建**目录 0700 + 0600 临时文件 + rename 换入。
 *
 * ⚠️ 已存在的目录**不改权限**（0755 是常规 umask 产物）：含凭证时真正的门禁是
 * 「文件 0600 + 目录不可 group/other 写」（`checkPermissions`），目录位宽只暴露文件名、
 * 读不到 appSecret。文档里「目录 0700」的措辞已按此收窄。
 *
 * ⚠️ **绝不用 writeFileSync 直写**：写一半崩溃会留下一个被截断的 config.json，
 * 下一次任何命令都起不来。临时文件与目标同目录（rename 跨文件系统才原子）。
 * ⚠️ config 是符号链接时拒绝 —— 写入会穿透到链接目标（可能是任意路径）。
 * ⚠️ 合并语义由调用方先算好完整内容；本函数只负责「安全落盘」。
 */
export function writeConfigFile(configPath: string, content: QiyuConfigFile): void | Promise<void> {
  // Windows：POSIX 权限位不映射 NTFS ACL，走写序 ⓪–⑥（异步：需要 checkpoint 往返）。
  // POSIX 分支逐字节不变（现有用例是验收线）。
  if (process.platform === 'win32') {
    return writeConfigFileWin32(configPath, serializeConfig(content))
  }
  const dir = dirname(configPath)
  // ⚠️ lstat 不跟随链接：statSync 会穿透到目标，探测不到「config 本身是链接」。
  // 文件不存在（首次 login）是正常路径 —— ENOENT 放行，其余 errno 照常抛。
  try {
    if (lstatSync(configPath).isSymbolicLink()) {
      throw new Error(`配置文件 ${configPath} 是符号链接，拒绝写入（写入会穿透到链接目标）`)
    }
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') throw e
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.config.json.tmp-${process.pid}-${Date.now()}`)
  writeFileSync(tmp, serializeConfig(content), { mode: 0o600 })
  chmodSync(tmp, 0o600)   // mkdir 的 umask 不作用于文件，显式 chmod 兜住 0o600
  renameSync(tmp, configPath)
}

/** 读出的整份配置序列化回 JSON（保存时的规范形态：缩进 2 + 尾换行）。 */
export function serializeConfig(content: QiyuConfigFile): string {
  return JSON.stringify(content, null, 2) + '\n'
}
