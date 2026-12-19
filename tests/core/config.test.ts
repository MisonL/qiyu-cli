// tests/core/config.test.ts —— 配置文件通用层（G1 抽取出来的那一层，PR 3）
//
// ⚠️ 全部在临时 HOME 里构造，**绝不碰真实 `~`**：`auth login` 会写
// `~/.config/qiyu/config.json`，而一个没隔离 HOME 的用例曾在开发机上真的写出了
// 一份带夹具凭证（`appKey: "k"`）的配置（2026-10-25 实测踩到并清理）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  __resetPermissionWarnings, checkPermissions, configHasCredentials, configPathFor,
  fileCredentials, fileProfile, insecureConfigError, loadConfigChecked, loadConfigFile, parseConfig,
  readConfigRaw,
  resolveProfileName, serializeConfig, writeConfigFile,
  aclFixCommand,
} from '../../src/core/config.js'
import { shellArg } from '../../src/output.js'

let home = ''
const cfgPath = (): string => join(home, '.config', 'qiyu', 'config.json')

/** 写配置并显式设权限（默认 0600 —— 含凭证的文件权限过宽会被拒绝）。 */
function writeCfg(obj: unknown, mode = 0o600): void {
  const dir = join(home, '.config', 'qiyu')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // ⚠️ 目录权限同样显式收紧：`mkdirSync` 不传 mode = `0777 & ~umask`，umask 0002 的机器
  // 上得到 0775（group 写位）→ checkPermissions 正当告警，断言「无警告」的用例假红
  // （2026-11-23 Linux 真机实测）。夹具只该考实现，不该考宿主 umask。
  chmodSync(dir, 0o700)
  writeFileSync(cfgPath(), typeof obj === 'string' ? obj : JSON.stringify(obj))
  chmodSync(cfgPath(), mode)
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'qiyu-corecfg-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
})
afterEach(() => {
  vi.unstubAllEnvs(); vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

describe('路径与空文件', () => {
  it('默认路径是 ~/.config/qiyu/config.json', () => {
    expect(configPathFor(home)).toBe(cfgPath())
  })

  it('文件不存在时返回空结构且 exists=false —— 不是错误', () => {
    const r = loadConfigFile(cfgPath())
    expect(r.exists).toBe(false)
    expect(r.file).toEqual({ defaultProfile: undefined, profiles: {} })
  })
})

describe('结构校验（fail-closed，点名键路径）', () => {
  it('未知顶层键被拒绝', () => {
    expect(() => parseConfig({ bogus: 1 })).toThrow(/未知键：bogus/)
  })

  // 2026-11-14（历史审查 PR#4 的复核）：顶层不是对象时此前**静默当成空配置** ——
  // `Object.keys(42)` 是 `[]`、`raw.profiles` 是 undefined，于是所有调用方回落默认库/默认 robots；
  // `null` 更糟：`Object.keys(null)` 抛 TypeError，经 `failFromTagged` 变成「用法错误」退出码 2，
  // Agent 会以为是自己参数写错。两种都是「写坏了配置 ≠ 没配」。
  it('顶层不是对象时明确拒绝（标量与 null 都不得当成空配置）', () => {
    for (const bad of [42, 'x', true, [], null]) {
      expect(() => parseConfig(bad as unknown as Record<string, unknown>), `顶层 ${JSON.stringify(bad)}`)
        .toThrow(/配置文件 顶层 必须是对象/)
    }
    // 双向自检：合法的空对象照常通过（不能把「必须有键」当成判据）
    expect(parseConfig({})).toEqual({ defaultProfile: undefined, profiles: {} })
  })

  it('profile 内未知键被拒绝，且点名到 profiles.<name>.<key>', () => {
    expect(() => parseConfig({ profiles: { p: { credential: {} } } }))
      .toThrow(/profiles\.p\.credential/)
  })

  it('credentials 块：appKey/appSecret 必须是非空字符串', () => {
    expect(() => parseConfig({ profiles: { p: { credentials: { appKey: '', appSecret: 's' } } } }))
      .toThrow(/credentials\.appKey/)
    expect(() => parseConfig({ profiles: { p: { credentials: { appKey: 'k', appSecret: 123 } } } }))
      .toThrow(/credentials\.appSecret/)
  })

  it('credentials 块本身必须是对象（数组/标量拒绝）', () => {
    expect(() => parseConfig({ profiles: { p: { credentials: ['k', 's'] } } }))
      .toThrow(/profiles\.p\.credentials 必须是对象/)
  })

  it('robots 块：键必须是数字 id、值必须是非空字符串', () => {
    expect(() => parseConfig({ profiles: { p: { robots: { abc: '甲' } } } }))
      .toThrow(/robots 的键.*必须是十进制整数 id/)
    expect(() => parseConfig({ profiles: { p: { robots: { '1': '  ' } } } }))
      .toThrow(/robots\.1 必须是非空字符串/)
  })

  it('robots 键必须是**可精确表示的正安全整数**（Codex recheck23 P2-2）', () => {
    // 旧判据只查 `/^\d+$/`，放行了 0 与 9007199254740993；后者的 Number() 值是
    // 9007199254740992 —— whoami 回显的确认值和 sync 发送的 robotId 都成了另一个机器人。
    const bad = (key: string, reason: RegExp): void => {
      expect(() => parseConfig({ profiles: { p: { robots: { [key]: '甲' } } } }))
        .toThrow(reason)
    }
    bad('0', /必须是正整数 id/)
    bad('9007199254740993', /超出可精确表示的整数范围/)
    bad('9007199254740992', /超出可精确表示的整数范围/)
    // 合法边界：1 与 2^53−1（Number.MAX_SAFE_INTEGER）原样保留，不再被改写。
    const okCfg = parseConfig({ profiles: { p: {
      robots: { '1': '甲', '9007199254740991': '乙' },
    } } })
    expect(Object.keys(okCfg.profiles.p.robots ?? {})).toEqual(['1', '9007199254740991'])
  })

  it('store 块只校验「是对象」—— 语义（backend 枚举等）归 store/config.ts', () => {
    // 这条钉的是**分工**：本层不知道 backend 的合法取值，所以不拒绝。
    expect(parseConfig({ profiles: { p: { store: { backend: '不存在的后端' } } } }).profiles.p.store)
      .toEqual({ backend: '不存在的后端' })
    expect(() => parseConfig({ profiles: { p: { store: [1, 2] } } }))
      .toThrow(/profiles\.p\.store 必须是对象/)
  })

  it('defaultProfile 必须是字符串', () => {
    expect(() => parseConfig({ defaultProfile: 1 })).toThrow(/defaultProfile 必须是字符串/)
  })

  it('JSON 畸形时报错并点名路径', () => {
    writeCfg('{ 坏 JSON')
    expect(() => loadConfigFile(cfgPath())).toThrow(/不是合法 JSON/)
  })

  it('JSON 畸形时不得回显文件内容（配置文件里可能有凭证）', () => {
    // V8 的 JSON.parse 报错会把出错位置附近的**原文**带进 message
    // （实测 `Unexpected token 'X', "FAKESECRET…" is not valid JSON`）。
    // 配置文件里就有 appSecret —— 回显等于把凭据前若干字符写进 stdout。
    writeCfg('{"FAKESECRET-abc123": oops')
    let msg = ''
    try { loadConfigFile(cfgPath()) } catch (e) { msg = (e as Error).message }
    expect(msg).toMatch(/不是合法 JSON/)
    expect(msg).not.toContain('FAKESECRET')
    // V8 的「Unexpected token」形态只给出错字面量、不给 position —— 那时只保留类别描述；
    // 两种形态都不得把带内容的片段带出来（上面的 not.toContain 是主断言）。
    expect(msg).toMatch(/^配置文件 .+ 不是合法 JSON(。语法错误在 position \d+（第 \d+ 行第 \d+ 列）|。语法错误在 position \d+)?$/)
  })
})

describe('权限裁决（loadConfigChecked）', () => {
  it('含凭证且文件 0644 → 抛带 kind 的 config_insecure，hint 点名 chmod 600', () => {
    writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } }, 0o644)
    let caught: unknown
    try { loadConfigChecked(cfgPath()) } catch (e) { caught = e }
    const t = caught as { kind?: string; hint?: string }
    expect(t.kind).toBe('config_insecure')
    expect(t.hint).toMatch(/chmod 600/)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '文件不可读（EACCES）→ 与权限过宽同一条 config_insecure（Codex 2026-11-10 第四轮 P2）', () => {
      // 事故形态：读失败被 readConfigRaw 包成无 kind 的普通 Error，于是调用方的
      // 「权限拒绝」分支是死代码；这条状态由 loadConfigChecked 统一分流。
      writeCfg({ profiles: {} }, 0o000)
      let caught: unknown
      try { loadConfigChecked(cfgPath()) } catch (e) { caught = e }
      const t = caught as { kind?: string; message?: string; hint?: string }
      expect(t.kind).toBe('config_insecure')
      expect(t.hint).toMatch(/chmod 600/)
      // 成因错误是另一种契约不诚实（CR/Codex 第六轮）：文件不含凭证、group/other 全零，
      // 文案若说「含凭证且权限过宽」就是假归因。
      expect(String(t.message)).not.toContain('过宽')
    })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '父目录不可搜索（配置目录 000）→ 同样是 config_insecure，而非「配置不存在」（Codex 第十轮 P2）', () => {
      // 事故形态（实测）：目录 000 时 `existsSync(文件)` 返回 **false**（穿过不可搜索目录的
      // stat 被 EACCES 吞掉），旧的「不存在就提前返回」把真配置当成缺失 —— auth whoami 报
      // auth_missing、store 回落默认库。成因是**目录**不可进入，修法也必须是 chmod 目录。
      writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } })
      const dir = dirname(cfgPath())
      chmodSync(dir, 0o000)
      try {
        let caught: unknown
        try { loadConfigChecked(cfgPath()) } catch (e) { caught = e }
        const t = caught as { kind?: string; message?: string; hint?: string }
        expect(t.kind).toBe('config_insecure')
        expect(String(t.message)).toContain('配置目录')
        // 修法必须真的能修：文件 chmod 在这里执行不了（目录进不去）
        expect(t.hint).toMatch(/chmod 700/)
      } finally {
        chmodSync(dir, 0o700)
      }
    })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '祖先目录不可搜索时点名**真正挡路的那一层**（Codex 第十一轮 P2）', () => {
      // 事故形态（实测）：`~/.config` 是 000、`~/.config/qiyu` 本身 700 时，
      // `accessSync(qiyu, X_OK)` 照样 EACCES（穿不过 .config），旧实现于是把 qiyu 当成
      // 挡路的目录，hint 建议 `chmod 700 …/qiyu` —— 这条命令本身都执行不了
      //（实测 `chmod: … Permission denied`），用户照做后依然读不到配置。
      writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } })
      const blocked = dirname(dirname(cfgPath()))   // ~/.config
      chmodSync(blocked, 0o000)
      try {
        let caught: unknown
        try { loadConfigChecked(cfgPath()) } catch (e) { caught = e }
        const t = caught as { kind?: string; message?: string; hint?: string }
        expect(t.kind).toBe('config_insecure')
        expect(String(t.message)).toContain(`配置目录 ${blocked} `)
        expect(String(t.hint)).toContain(`chmod 700 ${blocked}`)
        // hint 里的目录不得是被祖先挡住、自己其实好好的那一层
        expect(String(t.hint)).not.toContain(`${blocked}/qiyu`)
        // 修法必须真能执行：照 hint 做之后配置读得出来
        chmodSync(blocked, 0o700)
        expect(loadConfigChecked(cfgPath()).exists).toBe(true)
      } finally {
        chmodSync(blocked, 0o700)
      }
    })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '文件不可读时 fileProfile 给的是 fatal 而不是 warn（api/sync 走 fatal 分支）', () => {
      writeCfg({ profiles: {} }, 0o000)
      const r = fileProfile(cfgPath())
      expect((r.fatal as { kind?: string } | undefined)?.kind).toBe('config_insecure')
      expect(r.warn).toBeUndefined()
    })

  it('**无**凭证且 0644 → 只警告不阻断（C1 既有口径）', () => {
    writeCfg({ profiles: { default: { store: { batchSize: 5 } } } }, 0o644)
    // A8（2026-11-06 审查）：此前的 `msgs` 数组从未被 push，`expect(msgs).toEqual([])`
    // 恒真 —— 把警告整段删掉它也绿。警告走 stderr（loadConfigChecked 的 onWarn），
    // 这里真的捕获它。
    const written: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((s) => {
      written.push(String(s)); return true
    })
    __resetPermissionWarnings()
    try {
      const r = loadConfigChecked(cfgPath())
      expect(r.exists).toBe(true)
      expect(written.join('')).toMatch(/权限过宽/)
      expect(written.join('')).toMatch(/chmod 600/)
    } finally {
      spy.mockRestore()
    }
  })

  it('父目录 group/other 可写且含凭证 → 拒绝（文件可被整体替换）', () => {
    writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } })
    chmodSync(join(home, '.config', 'qiyu'), 0o777)
    let caught: unknown
    try { loadConfigChecked(cfgPath()) } catch (e) { caught = e }
    expect((caught as { kind?: string }).kind).toBe('config_insecure')
  })

  it('父目录 0755（常规 umask 产物）不阻断 —— 只查 group/other **写**位', () => {
    writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } })
    chmodSync(join(home, '.config', 'qiyu'), 0o755)
    expect(() => loadConfigChecked(cfgPath())).not.toThrow()
  })

  it('文件不存在时不做权限裁决（首次运行不是安全问题）', () => {
    expect(loadConfigChecked(cfgPath()).exists).toBe(false)
  })

  it('同一条警告一个进程内只说一次（sync run 会读两遍配置）', () => {
    // ⚠️ 实测来源：`sync run` 依次读两遍配置 —— 凭证合流（credentials-source）
    // 与 resolveStoreConfig 各查一次权限，于是不含凭证但 0644 的文件会打印**两遍**
    // 同一条「权限过宽」，用户会以为有两个不同的问题。
    __resetPermissionWarnings()
    writeCfg({ profiles: { default: { store: {} } } }, 0o644)
    const seen: string[] = []
    const onWarn = (m: string): void => { seen.push(m) }
    const file = loadConfigFile(cfgPath()).file
    for (let i = 0; i < 3; i++) {
      checkPermissions(cfgPath(), { hasCredentials: configHasCredentials(file), onWarn })
    }
    expect(seen.length).toBe(1)
    // 换个路径仍要警告（去重按路径记键，不是全局只说一次）
    const other = configPathFor(join(home, 'otherhome'))
    mkdirSync(dirname(other), { recursive: true })
    // 目录同样收紧（umask 0002 下默认 0775 会多出一条「配置目录」警告，把计数抬到 3）
    chmodSync(dirname(other), 0o700)
    writeFileSync(other, JSON.stringify({ profiles: { default: { store: {} } } }))
    chmodSync(other, 0o644)
    checkPermissions(other, { hasCredentials: false, onWarn })
    expect(seen.length).toBe(2)
  })

  it('拒绝路径不受警告去重影响（含凭证时每次都抛）', () => {
    __resetPermissionWarnings()
    writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } }, 0o644)
    for (let i = 0; i < 2; i++) {
      expect(() => loadConfigChecked(cfgPath())).toThrow(/权限过宽/)
    }
  })
})

describe('原子写入（writeConfigFile）', () => {
  const content = { profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } }

  it('文件 0600、新建目录 0700、内容为规范化 JSON + 尾换行', () => {
    writeConfigFile(cfgPath(), content)
    expect(statSync(cfgPath()).mode & 0o777).toBe(0o600)
    expect(statSync(join(home, '.config', 'qiyu')).mode & 0o777).toBe(0o700)
    expect(readFileSync(cfgPath(), 'utf8')).toBe(serializeConfig(content))
    expect(readFileSync(cfgPath(), 'utf8').endsWith('\n')).toBe(true)
  })

  it('已有 0755 目录能写入（writeConfigFile 不改变已存在目录的权限）', () => {
    // ⚠️ `mkdirSync({ mode })` 会被进程 umask 收紧（`umask 077` 下得到 0700），
    // 所以夹具必须显式 chmod —— 否则这条用例在 umask 077 的 shell 里假失败（Codex PR #69）。
    mkdirSync(join(home, '.config', 'qiyu'), { recursive: true, mode: 0o755 })
    chmodSync(join(home, '.config', 'qiyu'), 0o755)
    writeConfigFile(cfgPath(), content)
    expect(statSync(cfgPath()).mode & 0o777).toBe(0o600)
    expect(statSync(join(home, '.config', 'qiyu')).mode & 0o777).toBe(0o755)
  })

  it('覆盖已有 0644 文件后权限收紧为 0600', () => {
    writeCfg(content, 0o644)
    writeConfigFile(cfgPath(), content)
    expect(statSync(cfgPath()).mode & 0o777).toBe(0o600)
  })

  it('符号链接 → 拒绝写入，链接目标原样不变', () => {
    const target = join(home, 'elsewhere.json')
    writeFileSync(target, '{"profiles":{}}')
    mkdirSync(join(home, '.config', 'qiyu'), { recursive: true, mode: 0o700 })
    symlinkSync(target, cfgPath())
    expect(() => writeConfigFile(cfgPath(), content)).toThrow(/符号链接/)
    expect(readFileSync(target, 'utf8')).toBe('{"profiles":{}}')
  })

  it('无临时文件残留（rename 换入后目录里只有 config.json）', async () => {
    writeConfigFile(cfgPath(), content)
    const { readdirSync } = await import('node:fs')
    expect(readdirSync(join(home, '.config', 'qiyu'))).toEqual(['config.json'])
    expect(existsSync(cfgPath())).toBe(true)
  })

  it('**换入**而非原地改写：目标 inode 变号（原子替换的直接证据）', () => {
    // ⚠️ 这条是"原子写"这个说法的**唯一可观测证据**。其余断言（权限、内容、
    // 无残留）在 `writeFileSync(configPath, …)` 直写版本下**全都照样通过** ——
    // 变异验证实测：把 rename 换回直写，24 条里 0 条红。
    // rename 换入会换 inode；原地改写保持同一个 inode。磁盘上这一点区分得出来。
    writeCfg(content)
    const before = statSync(cfgPath()).ino
    writeConfigFile(cfgPath(), content)
    expect(statSync(cfgPath()).ino, '原地改写会保留 inode —— 那就不是原子换入').not.toBe(before)
  })

  it('序列化失败时目标文件一字未动（不留半写的 config.json）', () => {
    // 可达的失败形态：内容里有循环引用 → JSON.stringify 抛。
    // 直写版本会在"开始写"之后才发现写不完；临时文件版本连目标都没碰过。
    writeCfg(content)
    const original = readFileSync(cfgPath(), 'utf8')
    const circular: Record<string, unknown> = { profiles: {} }
    circular.self = circular
    expect(() => writeConfigFile(cfgPath(), circular as never)).toThrow()
    expect(readFileSync(cfgPath(), 'utf8')).toBe(original)
  })
})

describe('fileProfile / fileCredentials（凭证与 robots 的共用出口）', () => {
  it('按 QIYU_PROFILE 取 profile；未设时取 defaultProfile；再退 default', () => {
    writeCfg({ defaultProfile: 'prod', profiles: {
      prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
      staging: { credentials: { appKey: 'sk', appSecret: 'ss' } },
    } })
    expect(fileCredentials(cfgPath(), 'staging').creds).toEqual({ appKey: 'sk', appSecret: 'ss' })
    expect(fileCredentials(cfgPath(), undefined).profileName).toBe('prod')
    writeCfg({ profiles: {} })
    expect(fileCredentials(cfgPath(), undefined).profileName).toBe('default')
  })

  it('配置里没有该 profile → 无 creds，也不算错误', () => {
    writeCfg({ profiles: { other: {} } })
    const r = fileCredentials(cfgPath(), 'absent')
    expect(r.creds).toBeUndefined()
    expect(r.fatal).toBeUndefined()
  })

  it('权限拒绝 → fatal（带 kind）；畸形 JSON → 只有 warn（env 齐备时命令仍应能跑）', () => {
    writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } }, 0o644)
    expect((fileProfile(cfgPath()).fatal as { kind?: string }).kind).toBe('config_insecure')

    writeCfg('{ 坏')
    const r = fileProfile(cfgPath())
    expect(r.fatal).toBeUndefined()
    expect(r.warn).toMatch(/不是合法 JSON/)
  })

  it('robots 经由 profile 读出（auth whoami 与 sync run 共用同一份）', () => {
    writeCfg({ profiles: { default: {
      credentials: { appKey: 'k', appSecret: 's' },
      robots: { '1000001': '甲', '1000002': '乙' },
    } } })
    expect(fileProfile(cfgPath()).profile?.robots).toEqual({ '1000001': '甲', '1000002': '乙' })
  })

  it('configHasCredentials 是权限升级的判据（任一 profile 有就算）', () => {
    writeCfg({ profiles: { a: {}, b: { credentials: { appKey: 'k', appSecret: 's' } } } })
    expect(configHasCredentials(loadConfigFile(cfgPath()).file)).toBe(true)
    writeCfg({ profiles: { a: { store: {} } } })
    expect(configHasCredentials(loadConfigFile(cfgPath()).file)).toBe(false)
  })
})

describe('resolveProfileName —— profile 名的唯一解析点（2026-10-29）', () => {
  // ⚠️ 为什么值得单测：whoami / login / fileProfile / resolveStoreConfig 四处共用它。
  // 空串口径（`QIYU_PROFILE=` 与 `"defaultProfile": ""` 视为未设置）此前在
  // whoami / login 里各用一条 `??` 链重写过，而 `''` 不是 null/undefined ——
  // 同一份配置在「写凭证的命令」与「读凭证的命令」上解出两个档名。
  it('优先级：--profile > QIYU_PROFILE > defaultProfile > 内置 default', () => {
    expect(resolveProfileName({ flag: 'f', envProfile: 'e', defaultProfile: 'd' }))
      .toEqual({ name: 'f', source: '--profile' })
    expect(resolveProfileName({ envProfile: 'e', defaultProfile: 'd' }))
      .toEqual({ name: 'e', source: 'QIYU_PROFILE' })
    expect(resolveProfileName({ defaultProfile: 'd' }))
      .toEqual({ name: 'd', source: 'defaultProfile' })
    expect(resolveProfileName({})).toEqual({ name: 'default' })
  })

  it('空串一律当未设置（三层各自成立）—— 不得选中一个名叫空串的档', () => {
    expect(resolveProfileName({ envProfile: '' }), 'QIYU_PROFILE=').toEqual({ name: 'default' })
    expect(resolveProfileName({ defaultProfile: '' }), '"defaultProfile": ""').toEqual({ name: 'default' })
    expect(resolveProfileName({ envProfile: '', defaultProfile: 'prod' }))
      .toEqual({ name: 'prod', source: 'defaultProfile' })
    // `--profile ''` 在调用方就是 usage 错误；即使漏到这一层，也不得变成空串档名
    expect(resolveProfileName({ flag: '', envProfile: 'e' }))
      .toEqual({ name: 'e', source: 'QIYU_PROFILE' })
  })

  it('无人点名时 source 为 undefined（调用方据此决定要不要查「档是否存在」）', () => {
    expect(resolveProfileName({}).source).toBeUndefined()
    expect(resolveProfileName({ defaultProfile: 'd' }).source).toBe('defaultProfile')
  })
})

describe('profiles 是 null 原型对象（2026-10-27，原型链绕过守卫）', () => {
  // 普通 `{}` 上 `profiles['constructor']` 命中的是 `Object.prototype.constructor`，
  // 「未知 profile 必须拒绝」的判据会被原型链绕过（`--profile constructor` 静默回落默认库）；
  // 且 `profiles['__proto__'] = block` 会改掉原型而不是建键。
  it('继承属性名不算 profile，`__proto__` 是普通键名', () => {
    const f = parseConfig({ profiles: { prod: {} } })
    expect(Object.hasOwn(f.profiles, 'prod')).toBe(true)
    expect(f.profiles['constructor']).toBeUndefined()
    expect(f.profiles['toString']).toBeUndefined()

    const g = parseConfig(JSON.parse('{"profiles":{"__proto__":{"robots":{"1000001":"甲"}}}}'))
    expect(Object.getPrototypeOf(g.profiles)).toBe(null)
    expect(Object.keys(g.profiles)).toEqual(['__proto__'])
    expect(g.profiles['__proto__'].robots).toEqual({ '1000001': '甲' })
  })
})

describe('Windows ACL 拒绝的平台化修法（Codex 第十二轮 P2）', () => {
  // 事故形态：Windows 上 ACL 拒绝同样让 `accessSync` 抛 EACCES/EPERM，旧实现一律给
  // POSIX `chmod` hint —— chmod 在 Windows 上不存在，用户拿不到任何可执行的恢复步骤
  // （README 约定 Windows 跳过「过宽」检查，但读拒绝分流出 config_insecure 后照样走到 hint）。
  // 判据用注入的 platform 参数钉住（macOS 上造不出真 ACL 拒绝，行为面按平台分流验证）。
  const winPath = 'C:\\Users\\测试用户\\config.json'
  const winDir = 'C:\\Users\\测试用户\\.config'

  it('unreadable → icacls /reset，不再给 chmod', () => {
    const e = insecureConfigError(winPath, 'unreadable', undefined, 'win32') as unknown as Record<string, string>
    expect(e.kind).toBe('config_insecure')
    expect(e.message).toContain('Windows ACL')
    expect(e.message, '「权限位」是 POSIX 语义，Windows 上是假归因').not.toContain('权限位')
    expect(e.hint).toContain('icacls')
    expect(e.hint).toContain('/reset')
    expect(e.hint, 'chmod 在 Windows 上不存在').not.toContain('chmod')
    // 路径按 win32 方言引号化（shellArg 的唯一实现点）
    expect(e.hint).toContain(shellArg(winPath, 'win32'))
  })

  it('dir-unreadable → icacls 指向被挡的那一层', () => {
    const e = insecureConfigError(`${winDir}\\qiyu\\config.json`, 'dir-unreadable', winDir, 'win32') as unknown as Record<string, string>
    expect(e.message).toContain(winDir)
    expect(e.hint).toContain('icacls')
    expect(e.hint).toContain(shellArg(winDir, 'win32'))
    expect(e.hint).not.toContain('chmod')
  })

  it('POSIX 口径不变（chmod 文件 / chmod 目录）', () => {
    // ⚠️ 显式传 'linux'（CodeRabbit 第十七轮 major）：`platform` 默认取 `process.platform`，
    // 在 Windows 上跑本用例会拿到 `icacls` hint、这两条无条件 chmod 断言必红。本用例验的是
    // POSIX 分支，不该随宿主平台漂移（三条 Windows 用例各自显式传 'win32'，同款）。
    expect(String((insecureConfigError('/tmp/x/cfg', 'unreadable', undefined, 'linux') as unknown as { hint: string }).hint)).toMatch(/chmod 600/)
    expect(String((insecureConfigError('/tmp/x/cfg', 'dir-unreadable', '/tmp/x', 'linux') as unknown as { hint: string }).hint)).toMatch(/chmod 700 \/tmp\/x/)
  })
})

describe('读点上的权限拒绝同样分流（CodeRabbit 第十三轮 minor）', () => {
  // Node 的 fs.access 在 Windows 上不评估 NTFS ACL：探测点 accessSync 可能成功，
  // 真拒绝发生在 readConfigRaw 的 readFileSync —— 旧实现把它包成无 kind 的普通
  // Error，login 报 config_invalid、store 族报 usage 2，Windows 的 icacls hint
  // 成了不可达分支。POSIX 上用 chmod 000 直接调 readConfigRaw 复现同一形态。
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'readConfigRaw 遇 EACCES → config_insecure + chmod 600，不再是普通 Error', () => {
      writeCfg({ profiles: {} }, 0o000)
      let caught: unknown
      try { readConfigRaw(cfgPath()) } catch (e) { caught = e }
      const t = caught as { kind?: string; hint?: string; message?: string }
      expect(t.kind).toBe('config_insecure')
      expect(t.hint).toMatch(/chmod 600/)
      expect(String(t.message)).not.toContain('无法读取配置文件')
    })

  it('其它读错误（EISDIR：配置路径本身是目录）保持既有普通 Error 口径', () => {
    // ⚠️ 反例构造的限制（实测）：`<cfg>/x/y` 的 ENOTDIR 会被开头的 `existsSync` 吞成
    // 「不存在」（返回 {}、不抛）；要在 readFileSync 上造出非权限错误，只能让配置路径
    // **本身是目录** —— readFileSync(目录) 报 EISDIR，走普通 Error 分支。
    mkdirSync(cfgPath(), { recursive: true })
    let caught: unknown
    try { readConfigRaw(cfgPath()) } catch (e) { caught = e }
    const t = caught as { kind?: string; message?: string }
    expect(t.kind).toBeUndefined()
    expect(String(t.message)).toContain('无法读取配置文件')
  })
})

describe('aclFixCommand：修复目标必须是真正出事的对象', () => {
  const CFG = 'C:\\Users\\t\\.config\\qiyu\\config.json'
  const DIR = 'C:\\Users\\t\\.config\\qiyu'
  const SID = 'S-1-5-21-1-2-3-1001'
  // 路径不进命令文本（不做任何引号转义）：UTF-8 Base64 嵌入，命令里解码。
  // 所以「修哪个对象」的断言必须解回路径再比，而不是在命令里搜路径子串。
  const targets = (cmd: string): string[] => {
    const marker = "FromBase64String('"
    const out: string[] = []
    let i = cmd.indexOf(marker)
    while (i >= 0) {
      const start = i + marker.length
      const end = cmd.indexOf("'", start)
      out.push(Buffer.from(cmd.slice(start, end), 'base64').toString('utf8'))
      i = cmd.indexOf(marker, end)
    }
    return out
  }
  it('parent-* 修 qiyu 目录的上一级（~/.config），用 DirectorySecurity 重建', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'parent-writable', selfSid: SID })
    expect(targets(cmd)).toEqual(['C:\\Users\\t\\.config'])
    expect(cmd).not.toContain('config.json')
    expect(cmd).toContain('DirectorySecurity')
    expect(cmd).toContain('ContainerInherit, ObjectInherit')
  })
  it('写序 probe 阶段的目录成因修 qiyu 目录本身', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'dacl-inherited', selfSid: SID, onDir: true })
    expect(targets(cmd)).toEqual([DIR])
    expect(cmd).not.toContain('config.json')
    expect(cmd).toContain('DirectorySecurity')
  })
  it('文件级成因修 config.json，用 FileSecurity 单 ACE', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'untrusted-allow', selfSid: SID })
    expect(targets(cmd)).toEqual([CFG])
    expect(cmd).toContain('FileSecurity')
    expect(cmd).not.toContain('ContainerInherit')
  })
  it('路径含 PowerShell 弯引号（U+2018/U+2019）也不进命令文本，解码后逐字一致', () => {
    const weird = "C:\\Users\\o\\u2019brien\\u2018x\\u2019\\\.config\\qiyu\\config.json".replace(/\\u2019/g, '\u2019').replace(/\\u2018/g, '\u2018')
    const cmd = aclFixCommand(weird, DIR, { problem: 'untrusted-allow', selfSid: SID })
    expect(cmd).not.toContain('\u2019')
    expect(cmd).not.toContain('\u2018')
    expect(targets(cmd)).toEqual([weird])
  })
  it('SID 形状不可信时不给命令（SID 会被原样拼进 PowerShell）', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'untrusted-owner', selfSid: "S-1-5-21-1'); Remove-Item C:\\ (" })
    expect(cmd).toContain('属性 → 安全 → 高级')
    expect(cmd).not.toContain('Remove-Item')
  })
  it('修法是整体重建 DACL（受保护、单 ACE）；不无条件改属主', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'untrusted-allow', selfSid: SID })
    expect(cmd).toContain('SetAccessRuleProtection($true,$false)')
    expect(cmd).toContain('Set-Acl -LiteralPath $aclPath')
    expect(cmd).not.toContain('SetOwner(')
    expect(cmd).not.toContain('/setowner')
  })
  it('属主类成因才追加独立的 /setowner 一步（需管理员权限）', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'untrusted-owner', selfSid: SID })
    expect(cmd).toContain('/setowner "*' + SID + '"')
    // 这一步必须能**单独复制执行**：不能引用上一行命令里的 $aclPath（未定义时空参）。
    expect(cmd).not.toContain('icacls $aclPath')
    expect(cmd).toContain('icacls ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(')
    // 两个解码点（重建 DACL、改属主）解出的都必须是同一个对象。
    expect(targets(cmd)).toEqual([CFG, CFG])
  })
  it('读面的 parent-* 指的是 qiyu 目录本身（parentIsDir），不是 ~/.config', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'parent-writable', selfSid: SID, parentIsDir: true })
    expect(targets(cmd)).toEqual([DIR])
  })
  it('ancestor-* 修首个既有祖先（上两级，HOME），不是 ~/.config', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'ancestor-writable', selfSid: SID })
    expect(targets(cmd)).toEqual(['C:\\Users\\t'])
    expect(cmd).toContain('DirectorySecurity')
  })
  it('拿不到 SID 时不给可能半途失败的命令', () => {
    const cmd = aclFixCommand(CFG, DIR, { problem: 'untrusted-allow' })
    expect(cmd).toContain('属性 → 安全 → 高级')
  })
})
