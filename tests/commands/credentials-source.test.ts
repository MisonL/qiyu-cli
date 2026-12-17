// tests/commands/credentials-source.test.ts —— 凭证来源合流（G1 / PR 3）
//
// 三处调用点（api / sync / sync-run）共用这一份合流逻辑。此前它们各自手写
// `resolveCredentials({}, { appKey: process.env.QIYU_APP_KEY, … })`，配置文件
// 在 G1 之前根本不是来源 —— `auth login` 写进去的凭证因而对谁都不可见。
//
// ⚠️ 每条用例都在临时 HOME 里跑（不隔离就会读开发机真实的配置文件）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCredentialsUsingFile, resolveCredentialsWithLabel, profileFlagProblem } from '../../src/commands/credentials-source.js'

let home = ''
const cfgPath = (): string => join(home, '.config', 'qiyu', 'config.json')

function writeCfg(obj: unknown, mode = 0o600): void {
  mkdirSync(join(home, '.config', 'qiyu'), { recursive: true, mode: 0o700 })
  writeFileSync(cfgPath(), JSON.stringify(obj))
  chmodSync(cfgPath(), mode)
}

const FILE_OK = { profiles: { default: { credentials: { appKey: 'fk', appSecret: 'fs' } } } }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'qiyu-credsrc-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
})
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })

describe('环境变量 > 配置文件', () => {
  it('两个都齐 → 用 env，且**不读**文件（文件就算是坏的不影响）', () => {
    // ⚠️ 这条是"env 完整时不读文件"契约的直接证明：文件被写成畸形 JSON，
    // 若实现无条件读文件，这里会带出「配置文件不是合法 JSON」的 warn 或直接失败。
    writeFileSync(join(home, 'x'), '')
    mkdirSync(join(home, '.config', 'qiyu'), { recursive: true, mode: 0o700 })
    writeFileSync(cfgPath(), '{ 坏 JSON')
    const r = resolveCredentialsUsingFile({ appKey: 'ek', appSecret: 'es' }, { configPath: cfgPath() })
    expect(r).toEqual({ ok: true, creds: { appKey: 'ek', appSecret: 'es' } })
  })

  it('env 只给一个 → 另一个从文件补（合法组合，不是错误）', () => {
    writeCfg(FILE_OK)
    const r = resolveCredentialsUsingFile({ appKey: 'ek' }, { configPath: cfgPath() })
    expect(r).toEqual({ ok: true, creds: { appKey: 'ek', appSecret: 'fs' } })
  })

  it('env 全缺 → 两个都来自文件（`auth login` 写入后的典型形态）', () => {
    writeCfg(FILE_OK)
    const r = resolveCredentialsUsingFile({}, { configPath: cfgPath() })
    expect(r).toEqual({ ok: true, creds: { appKey: 'fk', appSecret: 'fs' } })
  })

  it('env 的空串视为未设置（shell 里 `export X=` 的形态）', () => {
    writeCfg(FILE_OK)
    const r = resolveCredentialsUsingFile({ appKey: '', appSecret: '' }, { configPath: cfgPath() })
    expect(r).toEqual({ ok: true, creds: { appKey: 'fk', appSecret: 'fs' } })
  })

  it('按 QIYU_PROFILE 选 profile', () => {
    writeCfg({ profiles: {
      prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
      staging: { credentials: { appKey: 'sk', appSecret: 'ss' } },
    } })
    vi.stubEnv('QIYU_PROFILE', 'staging')
    const r = resolveCredentialsUsingFile({}, { configPath: cfgPath() })
    expect(r).toEqual({ ok: true, creds: { appKey: 'sk', appSecret: 'ss' } })
  })

  it('--profile 压过 QIYU_PROFILE 与 defaultProfile（凭证与 store 必须同档）', () => {
    // 事故形态：QIYU_PROFILE=staging 且 defaultProfile=staging，命令行 --profile prod
    // 却按 staging 读凭证、按 prod 选库 → staging 的数据写进 prod 的库。
    writeCfg({ defaultProfile: 'staging', profiles: {
      prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
      staging: { credentials: { appKey: 'sk', appSecret: 'ss' } },
    } })
    vi.stubEnv('QIYU_PROFILE', 'staging')
    const opts = { configPath: cfgPath(), envProfile: 'staging' }
    expect(resolveCredentialsUsingFile({}, opts))
      .toEqual({ ok: true, creds: { appKey: 'sk', appSecret: 'ss' } })
    expect(resolveCredentialsUsingFile({}, { ...opts, profile: 'prod' }))
      .toEqual({ ok: true, creds: { appKey: 'pk', appSecret: 'ps' } })
  })

  it('--profile 为空串：合流层也拒（与命令层同一条判据、同一句文案）', () => {
    // 旧行为：合流层把 '' 当「未设置」静默回落。命令层（profileFlagProblem）从来是拒的，
    // 2026-12-17 起判据收进合流层（唯一实现点），于是直接调合流层也拿得到同一句解释——
    // 而不是「命令层拒、直调静默回落」两种解读。
    writeCfg({ defaultProfile: 'prod', profiles: {
      prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
      staging: { credentials: { appKey: 'sk', appSecret: 'ss' } },
    } })
    const opts = { configPath: cfgPath(), envProfile: '' }
    const r = resolveCredentialsUsingFile({}, { ...opts, profile: '' })
    expect(r.ok).toBe(false)
    const e = (r as { error: { kind: string; message: string } }).error
    expect(e.kind).toBe('usage')
    expect(e.message).toContain('--profile 不能为空')
  })

  it('环境凭证 + QIYU_PROFILE：合流层拒（此前只有 --profile 被挡，环境变量这一载体静默分叉）', () => {
    // 事故形态：QIYU_PROFILE=staging + 一套指向 prod 的环境凭证。
    // 凭证来自环境变量（那一档的凭证不生效），而 QIYU_PROFILE 仍决定本地库路径与
    // 写族的档位标签 → 库/标签与凭证可能指向不同租户（2026-12-17 审计 P1）。
    writeCfg({ defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    for (const env of [{ appKey: 'ek', appSecret: 'es' }, { appKey: 'ek' }, { appSecret: 'es' }]) {
      const r = resolveCredentialsUsingFile(env, { configPath: cfgPath(), envProfile: 'staging' })
      expect(r.ok, `env=${JSON.stringify(Object.keys(env))} 必须被拒`).toBe(false)
      const e = (r as { error: { kind: string; message: string; hint: string } }).error
      expect(e.kind).toBe('usage')
      expect(e.message).toContain('QIYU_PROFILE')
      // hint 里的清除命令会被 Agent 真的执行 —— 必须点名两个变量名。
      expect(e.hint).toContain('unset')
      expect(e.hint).toContain('QIYU_PROFILE')
    }
  })

  it('QIYU_PROFILE 为空串 / 未设：与环境凭证共存不冲突（`export QIYU_PROFILE=` 是「没填」）', () => {
    writeCfg({ defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    for (const envProfile of ['', undefined]) {
      expect(resolveCredentialsUsingFile({ appKey: 'ek', appSecret: 'es' }, { configPath: cfgPath(), envProfile }))
        .toEqual({ ok: true, creds: { appKey: 'ek', appSecret: 'es' } })
    }
  })

  it('文件凭证 + QIYU_PROFILE：不冲突（档位就是凭证来源，正是它该工作的形态）', () => {
    writeCfg({ defaultProfile: 'prod', profiles: {
      prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
      staging: { credentials: { appKey: 'sk', appSecret: 'ss' } },
    } })
    expect(resolveCredentialsUsingFile({}, { configPath: cfgPath(), envProfile: 'staging' }))
      .toEqual({ ok: true, creds: { appKey: 'sk', appSecret: 'ss' } })
  })

  it('空白环境变量 + QIYU_PROFILE：报空白成因，不把矛头指向 QIYU_PROFILE', () => {
    // 判据顺序：空白检查先于冲突检查 —— 空白值不是有效凭证，拿它谈「档位冲突」
    // 会指控一个无辜的变量（与「报错必须点名真正给坏值的来源」同一口径）。
    writeCfg({ profile: {}, defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    const r = resolveCredentialsUsingFile({ appKey: '   ' }, { configPath: cfgPath(), envProfile: 'staging' })
    expect(r.ok).toBe(false)
    const e = (r as { error: { kind: string; message: string } }).error
    expect(e.kind).toBe('auth_missing')
    expect(e.message).toContain('QIYU_APP_KEY')
    expect(e.message).toContain('空白字符')
    expect(e.message).not.toContain('QIYU_PROFILE')
  })
})

describe('resolveCredentialsWithLabel（写族快照/指纹的档位标签必须与凭证同源）', () => {
  // 判别联合上直接取 `profileLabel` 过不了 typecheck（失败分支没有该属性）。
  const labelOf = (r: ReturnType<typeof resolveCredentialsWithLabel>): string | undefined =>
    (r as { profileLabel?: string }).profileLabel


  it('环境凭证齐备 → 无 profileLabel（不读文件：凭证不来自任何档，标签由调用方自给）', () => {
    writeCfg({ defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    const r = resolveCredentialsWithLabel({ appKey: 'ek', appSecret: 'es' }, { configPath: cfgPath() })
    expect(r).toEqual({ ok: true, creds: { appKey: 'ek', appSecret: 'es' } })
    // ⚠️ 键**不存在**（不是 undefined 值）：toEqual 会把两者都判等，但
    // 「这个标签从哪来」的审计口径要求环境凭证时根本不产出标签字段。
    expect(Object.keys(r)).not.toContain('profileLabel')
  })

  it('env 缺项 → 标签取配置 defaultProfile 指向的档名（此前写族把它记成 default，标签与凭证错档）', () => {
    writeCfg({ defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    const r = resolveCredentialsWithLabel({}, { configPath: cfgPath(), envProfile: undefined })
    expect(r).toEqual({
      ok: true,
      creds: { appKey: 'pk', appSecret: 'ps' },
      profileLabel: 'prod',
    })
  })

  it('优先级 flag > QIYU_PROFILE > defaultProfile > default（与 resolveProfileName 同口径）', () => {
    // ⚠️ 每一档都要**带凭证**：标签只随成功的凭证解析产出（见下面那条用例），
    // 指向一个没有凭证的档会让整次解析失败、拿不到标签，测的就不是优先级了。
    writeCfg({ defaultProfile: 'prod', profiles: {
      prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
      beta: { credentials: { appKey: 'bk', appSecret: 'bs' } },
      'env-x': { credentials: { appKey: 'xk', appSecret: 'xs' } },
    } })
    const opts = { configPath: cfgPath() }
    expect(labelOf(resolveCredentialsWithLabel({}, { ...opts, profile: 'beta', envProfile: 'env-x' }))).toBe('beta')
    expect(labelOf(resolveCredentialsWithLabel({}, { ...opts, envProfile: 'env-x' }))).toBe('env-x')
    expect(labelOf(resolveCredentialsWithLabel({}, { ...opts, envProfile: '' }))).toBe('prod')
    writeCfg({ profiles: { default: { credentials: { appKey: 'dk', appSecret: 'ds' } } } })
    expect(labelOf(resolveCredentialsWithLabel({}, { ...opts, envProfile: '' }))).toBe('default')
  })

  it('标签与凭证出自同一次解析：凭证失败时不产出标签（标签不会指向一个没生效的档）', () => {
    // defaultProfile 指向一个没有凭证块的档 → 环境凭证也缺 → 解析失败，没有标签可给。
    writeCfg({ defaultProfile: 'prod', profiles: { other: { credentials: { appKey: 'ok', appSecret: 'os' } } } })
    const r = resolveCredentialsWithLabel({}, { configPath: cfgPath(), envProfile: undefined })
    expect(r.ok).toBe(false)
    // 对比：旧实现 credentialProfileLabel 会在这里返回 'prod'（另行读配置算的标签），
    // 与失败的凭证解析脱节 —— 同源实现不存在这种"凭证没成、标签先有"的裂缝。
  })

  it('标签点名的那一档，凭证块必须逐键等于返回的 creds（钉住内部单次选档）', () => {
    // CodeRabbit 2026-12-17 的反问：`fileCredentials` 的 creds 与 profileName 是不是出自
    // **同一次**选档？若是两次独立选档，`defaultProfile` 在两次之间从 prod 改成 beta，
    // 就会返回「prod 的凭证 + beta 的标签」——调用方再怎么不二次读也挡不住。
    // 判据取磁盘上那份配置：标签指向的档的 credentials 必须正好是拿到的凭证。
    const cfg = {
      defaultProfile: 'prod',
      profiles: {
        prod: { credentials: { appKey: 'pk', appSecret: 'ps' } },
        beta: { credentials: { appKey: 'bk', appSecret: 'bs' } },
        other: { credentials: { appKey: 'ok', appSecret: 'os' } },
      },
    }
    writeCfg(cfg)
    const r = resolveCredentialsWithLabel({ appKey: 'pk-half' }, { configPath: cfgPath(), envProfile: undefined })
    expect(r.ok).toBe(true)
    const ok = r as { creds: { appKey: string; appSecret: string }; profileLabel?: string }
    const label = ok.profileLabel
    expect(typeof label).toBe('string')
    const named = (cfg.profiles as Record<string, { credentials: Record<string, string> }>)[label as string]
    expect(named, `标签 ${label} 必须指向配置里真实存在的一档`).toBeDefined()
    // env 覆盖了 appKey，因此只有 appSecret 必须来自该档；appKey 必须**不是**别的档的值。
    expect(ok.creds.appSecret).toBe(named.credentials.appSecret)
    for (const [name, block] of Object.entries(cfg.profiles)) {
      if (name === label) continue
      expect(ok.creds.appSecret, `appSecret 来自 ${name} 档、标签却记 ${label} = 两次选档`).not.toBe(
        block.credentials.appSecret,
      )
    }
  })

  it('去标签视图：resolveCredentialsUsingFile 不泄露 profileLabel 字段', () => {
    // ⚠️ 共享契约的形状不许变：kb / ticket / api / sync 等 10 处调用点按
    // `{ ok: true, creds }` 解构，多一个字段就是一次契约变更。
    writeCfg({ defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    const r = resolveCredentialsUsingFile({}, { configPath: cfgPath() })
    expect(r).toEqual({ ok: true, creds: { appKey: 'pk', appSecret: 'ps' } })
  })
})

describe('失败路径', () => {
  it('两处都没有 → auth_missing（退出码 1），hint 同时给 login 与环境变量', () => {
    const r = resolveCredentialsUsingFile({}, { configPath: cfgPath() })
    expect(r.ok).toBe(false)
    const e = (r as { error: { kind: string; hint: string } }).error
    expect(e.kind).toBe('auth_missing')
    // ⚠️ G1 起 hint **可以**指向 auth login —— 它真的存在了（旧文案只能提环境变量）。
    expect(e.hint).toMatch(/auth login/)
    expect(e.hint).toMatch(/QIYU_APP_KEY/)
  })

  it('含凭证且权限过宽 → config_insecure 原样透出（不被降级成 auth_missing）', () => {
    // ⚠️ 这条钉的是"安全问题不许被瞒下"：env 缺项时才读文件，所以这正是
    // 用户真的要用的那份文件 —— 它权限过宽必须拒绝，而不是"读不到就当没配"。
    writeCfg(FILE_OK, 0o644)
    const r = resolveCredentialsUsingFile({}, { configPath: cfgPath() })
    expect(r.ok).toBe(false)
    const e = (r as { error: { kind: string; hint?: string } }).error
    expect(e.kind).toBe('config_insecure')
    expect(e.hint).toMatch(/chmod 600/)
  })

  it('配置文件畸形 → 仍报 auth_missing，但把真正的原因说出来', () => {
    mkdirSync(join(home, '.config', 'qiyu'), { recursive: true, mode: 0o700 })
    writeFileSync(cfgPath(), '{ 坏 JSON')
    const r = resolveCredentialsUsingFile({}, { configPath: cfgPath() })
    expect(r.ok).toBe(false)
    const e = (r as { error: { kind: string; message: string } }).error
    expect(e.kind).toBe('auth_missing')
    // 只说"请设置环境变量"的话，用户照做后仍然可能被坏文件挡住，而它无从知道原因。
    expect(e.message).toMatch(/配置文件/)
  })
})

describe('纯空白凭证（A12，2026-11-06）', () => {
  it('env 纯空白 → auth_missing 并点名变量，**不回落**到配置文件', () => {
    // `' '` 是 truthy：此前被当成已配置 —— 既不读文件也不报缺凭证，
    // 直到服务端 14001。它也不是「未设置」：用户确实给了值，给错了。
    writeCfg(FILE_OK)
    const r = resolveCredentialsUsingFile({ appKey: '   ' }, { configPath: cfgPath() })
    expect(r.ok).toBe(false)
    const e = (r as { error: { kind: string; message: string; hint: string } }).error
    expect(e.kind).toBe('auth_missing')
    expect(e.message).toContain('QIYU_APP_KEY')
    expect(e.message).toContain('空白')
    // 不能悄悄用文件里的 fk/fs —— 那会让用户以为 export 生效了
    expect(e.message).not.toContain('appSecret')
    expect(e.hint).toContain('unset QIYU_APP_KEY')
  })

  it('appSecret 纯空白同样拒绝，且两个变量都为空白时一起点名', () => {
    const one = resolveCredentialsUsingFile({ appKey: 'ek', appSecret: '\t' }, { configPath: cfgPath() })
    expect((one as { error: { message: string } }).error.message).toContain('QIYU_APP_SECRET')
    const both = resolveCredentialsUsingFile({ appKey: ' ', appSecret: ' ' }, { configPath: cfgPath() })
    const m = (both as { error: { message: string } }).error.message
    expect(m).toContain('QIYU_APP_KEY、QIYU_APP_SECRET')
  })
})

describe('profileFlagProblem：--profile 前置校验（读族与写族 10 条共用）', () => {
  it('未给 --profile → 放行（undefined）', () => {
    expect(profileFlagProblem(undefined, {})).toBeUndefined()
  })

  it('空串与纯空白都拒绝，且报「不能为空」（判据 trim，与 store 侧同口径）', () => {
    for (const bad of ['', '   ', '\t']) {
      const r = profileFlagProblem(bad, {})
      expect(r, `--profile ${JSON.stringify(bad)} 必须被拒`).toBeDefined()
      expect(r!.message).toContain('不能为空')
      expect(r!.hint).toContain('--profile')
    }
  })

  it('只设一个环境变量：hint 不给「去掉 --profile 用环境凭证」——那会拼出混合来源', () => {
    // 合流是 env 优先、缺项由文件补：只设 QIYU_APP_KEY 时去掉 --profile 会拿
    // 环境 appKey + 文件 appSecret —— 两个租户的凭证拼在一起（2026-12-10 复评 P2-2）。
    const one = profileFlagProblem('beta', { appKey: 'k' })
    expect(one).toBeDefined()
    expect(one!.message).toContain('QIYU_APP_KEY')
    expect(one!.message).not.toContain('QIYU_APP_SECRET')
    expect(one!.hint).toContain('都设为环境变量')
    expect(one!.hint).toContain('混合来源')
  })

  it('两个环境变量都设：hint 才是「去掉 --profile 使用环境凭证」', () => {
    const two = profileFlagProblem('beta', { appKey: 'k', appSecret: 's' })
    expect(two).toBeDefined()
    expect(two!.message).toContain('QIYU_APP_KEY、QIYU_APP_SECRET')
    expect(two!.hint).toContain('去掉 --profile 使用环境凭证')
    expect(two!.hint).not.toContain('混合来源')
    expect(two!.hint).not.toContain('都设为环境变量')
  })

  it('hint 的清除命令按平台给可执行方言（POSIX unset / Windows 双方言）', () => {
    // hint 里的命令会被 Agent 真的执行：PowerShell 没有 unset，Git Bash 没有
    // Remove-Item —— win32 必须两种方言都给并各自标注（2026-12-10 复评 P3-7 /
    // CodeRabbit 复审：只给 Remove-Item 在 Git Bash 下不可执行）。
    const hint = profileFlagProblem('beta', { appKey: 'k', appSecret: 's' })!.hint!
    if (process.platform === 'win32') {
      expect(hint).toContain('Remove-Item Env:QIYU_APP_KEY, Env:QIYU_APP_SECRET')
      expect(hint).toContain('（PowerShell）')
      expect(hint).toContain('unset QIYU_APP_KEY QIYU_APP_SECRET')
      expect(hint).toContain('（Git Bash）')
    } else {
      expect(hint).toContain('unset QIYU_APP_KEY QIYU_APP_SECRET')
      expect(hint).not.toContain('Remove-Item')
    }
  })

  it('win32 方言分支在任意平台都能被钉住（伪造 process.platform，两个出口都走 unsetHint）', () => {
    // 本机通常是 POSIX，win32 分支在常规跑里永远不执行 —— 不钉住的话，
    // 有人把某个出口改回硬编码 `unset` 也全绿（方言守卫形同虚设）。
    // process.platform 是 configurable 的数据属性（不是 getter），defineProperty 伪造，
    // finally 里按原描述符还原。
    const orig = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const conflict = profileFlagProblem('beta', { appKey: 'k', appSecret: 's' })!.hint!
      expect(conflict).toContain('Remove-Item Env:QIYU_APP_KEY, Env:QIYU_APP_SECRET')
      expect(conflict).toContain('（PowerShell）')
      expect(conflict).toContain('unset QIYU_APP_KEY QIYU_APP_SECRET')
      expect(conflict).toContain('（Git Bash）')

      const blank = resolveCredentialsUsingFile({ appKey: '   ' }, { configPath: cfgPath() })
      const hint = (blank as { error: { hint: string } }).error.hint
      expect(hint).toContain('Remove-Item Env:QIYU_APP_KEY')
      expect(hint).toContain('unset QIYU_APP_KEY') // 只断言标签会漏掉 Git Bash 命令缺失
      expect(hint).toContain('（Git Bash）')
    } finally {
      Object.defineProperty(process, 'platform', orig)
    }
  })

  it('环境变量为恰好空串视为未设置（不算环境凭证上下文）', () => {
    // 与 resolveCredentialsUsingFile 的 has()（nonEmptyValue）同口径。
    expect(profileFlagProblem('beta', { appKey: '', appSecret: '' })).toBeUndefined()
  })

  it('环境变量纯空白：让位给合流层的空白检查，不把矛头指向档位信号（2026-12-18 双路评审）', () => {
    // 事故形态：QIYU_APP_SECRET='   '（纯空白）+ QIYU_PROFILE=prod 走读族前置校验。
    // 空白值不是有效凭证 —— 前置层拿它建立「环境凭证上下文」再谈档位冲突（退出码 2），
    // 会指控 QIYU_PROFILE，而真正给坏值的是那个空白变量。两个载体都必须让位：合流层
    // 会报 auth_missing 并点名空白变量（判据顺序：空白先于冲突，见下方最终出口断言）。
    expect(profileFlagProblem(undefined, { appKey: 'ek', appSecret: '   ' }, 'prod')).toBeUndefined()
    expect(profileFlagProblem('beta', { appKey: 'ek', appSecret: '   ' })).toBeUndefined()
    expect(profileFlagProblem('beta', { appKey: '   ', appSecret: 'es' })).toBeUndefined()
    // 让位后的最终出口（前置校验放行 → 命令推进到合流）。
    writeCfg({ profile: {}, defaultProfile: 'prod', profiles: { prod: { credentials: { appKey: 'pk', appSecret: 'ps' } } } })
    const r = resolveCredentialsUsingFile({ appKey: 'ek', appSecret: '   ' }, { configPath: cfgPath(), envProfile: 'prod' })
    expect(r.ok).toBe(false)
    const e = (r as { error: { kind: string; message: string } }).error
    expect(e.kind).toBe('auth_missing')
    expect(e.message).toContain('QIYU_APP_SECRET')
    expect(e.message).toContain('空白字符')
    expect(e.message).not.toContain('QIYU_PROFILE')
  })
})
