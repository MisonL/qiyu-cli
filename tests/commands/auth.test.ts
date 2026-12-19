import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authCommand } from '../../src/commands/auth.js'
import { fileCredentials } from '../../src/core/config.js'

let out = ''
// ⚠️ stderr 也统一捕获（2026-10-05 加）—— 与 api/cli 两个测试文件一致。
// 此前本文件只捕获 stdout，于是"用法错误是否双通道"这件事在这里无法断言：
// 各用例若要看 stderr 得自己临时 spy，容易漏（「未知子命令」那条就只断言了退出码）。
let err = ''
let home = ''
const cfgPath = (): string => join(home, '.config', 'qiyu', 'config.json')

/**
 * API 侧解出的档名（`fileCredentials` 与 api/sync 的凭证路径同源）。
 * 用来断言「写凭证的命令」与「读凭证的命令」对同一份配置解出同一个档。
 */
const fileCredentialsForTest = (): { profileName: string; hasCreds: boolean } => {
  const r = fileCredentials(cfgPath())
  return { profileName: r.profileName, hasCreds: r.creds !== undefined }
}

/** 写配置文件并把权限收紧到 0600（含凭证的文件权限过宽会被拒绝，见 checkPermissions）。 */
function writeCfg(obj: unknown, mode = 0o600): string {
  const dir = join(home, '.config', 'qiyu')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const p = cfgPath()
  writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2))
  chmodSync(p, mode)
  return p
}

beforeEach(() => {
  out = ''; err = ''
  // ⚠️ **必须隔离 HOME**（G1 起 auth 会读写 `~/.config/qiyu/config.json`）：
  // 不隔离就会读开发机真实的配置文件，测试结果取决于本机环境。
  home = mkdtempSync(join(tmpdir(), 'qiyu-auth-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  captureSinks((s) => { out += s }, (s) => { err += s })
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe('auth whoami', () => {
  it('环境变量齐备时报告 configured/source=env，且不泄露任何凭证内容', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'abcdef123456')
    vi.stubEnv('QIYU_APP_SECRET', 'topsecret')
    expect(await authCommand(['whoami'])).toBe(0)
    expect(out).not.toContain('topsecret')
    expect(out).not.toContain('abcdef123456')
    const d = JSON.parse(out).data
    expect(d.configured).toBe(true)
    expect(d.source).toBe('env')
    expect(d.robots).toEqual([])
    expect(JSON.parse(out).meta.field_notes.configured).toMatch(/不代表.*有效/)
  })

  it('凭证拼错但非空时，whoami 仍然报 configured —— 这是已知局限，不是 bug', async () => {
    // 把这条**已知的局限**写成测试，而不是留一句注释：
    // 它钉住"whoami 不做真实性校验"这个事实，任何人想让它变成校验
    // 都必须先改这条断言，也就必须先看见设计稿 §4.2 的说明。
    vi.stubEnv('QIYU_APP_KEY', '这不是一个有效的 appKey')
    vi.stubEnv('QIYU_APP_SECRET', '也不是')
    expect(await authCommand(['whoami'])).toBe(0)
    expect(JSON.parse(out).data.configured).toBe(true)
  })

  it('凭证只来自配置文件时 source=file；env 与文件各出一个时 source=mixed', async () => {
    // ⚠️ `mixed` 不是凑数的第三态：export 了 appKey、appSecret 留在配置里是
    // 完全合法的组合，只报 'env' 或 'file' 都是谎报 —— Agent 会据此判断
    // "我 export 的那个到底生效了没有"。
    writeCfg({ profiles: { default: { credentials: { appKey: 'fk', appSecret: 'fs' } } } })
    expect(await authCommand(['whoami'])).toBe(0)
    expect(JSON.parse(out).data.source).toBe('file')

    out = ''
    vi.stubEnv('QIYU_APP_KEY', 'ek')          // env 只给一半
    expect(await authCommand(['whoami'])).toBe(0)
    expect(JSON.parse(out).data.source).toBe('mixed')
  })

  it('robots 映射如实输出（未校验），无配置时是空数组', async () => {
    writeCfg({ profiles: { default: {
      credentials: { appKey: 'k', appSecret: 's' },
      robots: { '1000001': '机器人A', '1000002': '机器人B' },
    } } })
    expect(await authCommand(['whoami'])).toBe(0)
    const d = JSON.parse(out).data
    expect(d.robots).toEqual([{ id: 1000001, name: '机器人A' }, { id: 1000002, name: '机器人B' }])
    expect(JSON.parse(out).meta.field_notes.robots).toMatch(/未校验/)
  })

  it('robots 键越界 → 配置读不出来，whoami 绝不回显被舍入的 id（Codex recheck23 P2-2）', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test')
    vi.stubEnv('QIYU_APP_SECRET', 's-test')
    // 键 9007199254740993 的 Number() 值是 9007199254740992：旧判据（/^\d+$/）放行它，
    // whoami 于是把 9007199254740992 回显成「机器人 id」—— 给 Agent 的确认值本身是假的。
    writeCfg({ profiles: { default: {
      credentials: { appKey: 'fk', appSecret: 'fs' },
      robots: { '9007199254740993': '机器人A' },
    } } })
    out = ''
    expect(await authCommand(['whoami'])).toBe(0)
    const j = JSON.parse(out)
    expect(j.data.robots, '配置读不出来时不得回显任何 robot id').toEqual([])
    expect(JSON.stringify(j.data.robots), '更不得出现舍入后的 id').not.toContain('9007199254740992')
    expect(String(j.meta.warnings ?? []), '必须点名配置读取失败').toContain('配置文件读取失败')
    expect(String(j.meta.warnings ?? []), '警告里要点名越界成因').toMatch(/超出可精确表示/)
  })

  it('凭证缺失时返回业务错误码，并给出可操作指引（不再是「未实现」的 login）', async () => {
    const code = await authCommand(['whoami'])
    expect(code).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('auth_missing')
    expect(e.message).toMatch(/QIYU_APP_KEY|未检测到完整凭证/)
    // ⚠️ hint 现在**可以**指向 `auth login` —— G1 起它真的存在（此前指向它是悬空引用）。
    expect(e.hint).toMatch(/auth login|QIYU_APP_KEY/)
  })

  it('配置文件坏了不等于「凭证没配」—— 如实分流，不把配置事故说成缺环境变量', async () => {
    writeCfg('{ 不是 JSON')
    const code = await authCommand(['whoami'])
    expect(code).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('auth_missing')
    // ⚠️ 必须把真正的原因说出来：只说"请设置环境变量"的话，用户照做后仍然失败
    // （坏文件还在），而它无从知道问题在哪。
    expect(e.message, '必须提及配置文件读取失败').toMatch(/配置文件/)
  })

  it('含凭证但权限过宽（0644）→ config_insecure 拒绝，hint 点名 chmod', async () => {
    writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } }, 0o644)
    const code = await authCommand(['whoami'])
    expect(code).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('config_insecure')
    expect(e.hint).toMatch(/chmod 600/)
  })

  it('未知子命令返回用法错误码，且点名 token、双通道都有说明', async () => {
    expect(await authCommand(['未知'])).toBe(2)
    expect(err, 'stderr 要给人读').toContain('未知子命令')
    const e = JSON.parse(out).error
    expect(e, 'stdout 要给 Agent 读').toMatchObject({ code: 'usage', kind: 'usage' })
    expect(e.message, '必须点名那个 token').toContain('未知子命令')
    // 无参数是另一件事 —— 不能报成"未知子命令：undefined"（事实错误）
    out = ''; err = ''
    expect(await authCommand([])).toBe(2)
    expect(JSON.parse(out).error.message).not.toContain('undefined')
    expect(err).toContain('用法')
    // ⚠️ 纯空白同样必须点名（2026-10-08 修）：`auth " "` 此前报「未知子命令： 」
    // —— 名字不可见（describeArgs 的空白渲染，见 output.ts）。
    out = ''; err = ''
    expect(await authCommand([' '])).toBe(2)
    expect(err, '空白子命令必须渲染成可见形式').toContain("未知子命令：' '")
  })

  it('whoami 后面跟任何参数都报用法错误，而不是静默忽略', async () => {
    // ⚠️ 实测：此前 `whoami extra` / `--bod` / `--pretty` / `--yes`
    // **全部返回退出码 0 与 `{"ok":true,"data":{"configured":true}}`**。
    // 与 `api list`/`api call` 是同族问题（那两个已修），这是第三个漏网的子命令 ——
    // 参数校验只在两个命令上做，第三个就没人管。
    // ⚠️ 必须断言 stderr 文本 —— 只断言退出码区分不出是哪条分支拦下的。
    vi.stubEnv('QIYU_APP_KEY', 'k')
    vi.stubEnv('QIYU_APP_SECRET', 's')
    for (const extra of ['extra', '--bod', '--yes']) {
      out = ''; err = ''
      expect(await authCommand(['whoami', extra]), `whoami ${extra} 应报用法错误`).toBe(2)
      // ⚠️ stdout 也必须是合法 JSON（2026-10-05 修）—— 此前这里断言 stdout 为空，
      // 与全局约束「stdout 一律是合法 JSON」矛盾。两个通道都断言。
      expect(JSON.parse(out).error).toMatchObject({ code: 'usage', kind: 'usage' })
      expect(err).toContain(`未知参数：${extra}`)
    }
    // ⚠️ `--pretty` 单独一条（G1 2026-10-24 起**已实现**）：whoami 是合法叶命令，
    // `whoami --pretty` 必须成功并输出缩进 JSON —— 旧断言（报「尚未实现」）已翻转。
    out = ''; err = ''
    expect(await authCommand(['whoami', '--pretty'])).toBe(0)
    expect(err).not.toContain('未知参数')
    expect(out.startsWith('{\n  "ok": true,'), 'whoami --pretty 必须缩进').toBe(true)
    // 下一条（不带 --pretty）回到紧凑 —— 守入口 setPretty(false) 重置
    out = ''
    expect(await authCommand(['whoami'])).toBe(0)
    expect(out.startsWith('{"ok":true,')).toBe(true)
  })

  it('auth --help 走 stdout、退出码 0，且列出已实现的 login', async () => {
    expect(await authCommand(['--help'])).toBe(0)
    expect(out).toContain('用法：qiyu auth')
    // ⚠️ G1 起 login **已实现** —— 旧的 `not.toContain('auth login')` 断言翻转。
    // 用法里必须列出它（列一个跑不通的命令才是承诺，列一个真命令是基本要求）。
    expect(out).toContain('auth login')
    // ⚠️ `--help` 不吞额外参数（2026-10-08 修）：此前 `auth --help --bod` /
    // `auth --help extra` 返回 0，把拼错的 flag / 多余的位置参数静默吞掉
    // （`auth --bod` 单独跑是 2）。与叶子命令同一条次序：未知/位置参数 → help。
    out = ''; err = ''
    expect(await authCommand(['--help', '--bod'])).toBe(2)
    expect(err).toContain('未知参数：--bod')
    expect(JSON.parse(out).error.message).toContain('--help 不接受额外参数')
    out = ''; err = ''
    expect(await authCommand(['--help', 'extra'])).toBe(2)
    expect(err).toContain('未知参数：extra')
    // `--help --help` 仍给帮助（--help/-h 是这条伪命令仅有的合法 token）
    out = ''; err = ''
    expect(await authCommand(['--help', '--help'])).toBe(0)
    expect(out).toContain('用法：qiyu auth')
    expect(err).toBe('')
  })

  it('auth whoami --help 也给帮助 —— 与其余 help 入口一致（2026-10-07 修）', async () => {
    // ⚠️ 此前 `auth whoami --help` 落到"多余参数"分支报「未知参数：--help」——
    // 而 `--help` 是合法 flag，那是一句**事实错误**的说明。
    // ⚠️ 必须断言 stdout 有用法文本 —— 只断言退出码 0 区分不出"给了帮助"
    // 与"别的原因恰好返回 0"。
    for (const flag of ['--help', '-h']) {
      out = ''; err = ''
      expect(await authCommand(['whoami', flag]), `whoami ${flag} 应给帮助`).toBe(0)
      expect(out, `whoami ${flag} 的帮助必须走 stdout`).toContain('用法：qiyu auth')
      expect(err, `whoami ${flag} 是帮助，不该写 stderr`).toBe('')
      expect(out, 'AUTH_USAGE 必须告知按 kind 分支').toMatch(/按 kind 分支/)
    }
    // ⚠️ 次序必须与 list() 相同：未知参数**先于** help 报错 —— 否则
    // `whoami --bod --help` 会因为带了 --help 而返回 0，把 `--bod` 无声吞掉。
    out = ''; err = ''
    expect(await authCommand(['whoami', '--bod', '--help'])).toBe(2)
    expect(err).toContain('未知参数：--bod')
    // help 先于 --pretty（list() 的 ② 条）
    out = ''; err = ''
    expect(await authCommand(['whoami', '--pretty', '--help'])).toBe(0)
    expect(out).toContain('用法：qiyu auth')
  })
})

describe('auth login', () => {
  it('从环境变量写入配置：0600、目录 0700、不回显凭证', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'mykey123456')
    vi.stubEnv('QIYU_APP_SECRET', 'mysecret789')
    expect(await authCommand(['login'])).toBe(0)
    const d = JSON.parse(out).data
    expect(d.configured).toBe(true)
    expect(d.profile).toBe('default')
    expect(d.config_path).toBe(cfgPath())
    // ⚠️ 绝不回显凭证 —— 连末四位都不（与 whoami 同一条约束）。
    expect(out).not.toContain('mykey123456')
    expect(out).not.toContain('mysecret789')
    // 落盘内容与权限
    const written = JSON.parse(readFileSync(cfgPath(), 'utf8'))
    expect(written.profiles.default.credentials).toEqual({ appKey: 'mykey123456', appSecret: 'mysecret789' })
    expect(statSync(cfgPath()).mode & 0o777).toBe(0o600)
    expect(statSync(join(home, '.config', 'qiyu')).mode & 0o777).toBe(0o700)
  })

  it('--profile 指定 profile；默认取 defaultProfile；其它键被合并保留', async () => {
    writeCfg({
      defaultProfile: 'prod',
      profiles: { prod: { store: { batchSize: 250 }, robots: { '1': '甲' } } },
    })
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    expect(await authCommand(['login'])).toBe(0)
    expect(JSON.parse(out).data.profile).toBe('prod')
    const written = JSON.parse(readFileSync(cfgPath(), 'utf8'))
    // ⚠️ 覆盖式写入会把用户手工配的 store/robots 一起抹掉 —— 必须合并。
    expect(written.profiles.prod.store).toEqual({ batchSize: 250 })
    expect(written.profiles.prod.robots).toEqual({ '1': '甲' })
    expect(written.profiles.prod.credentials).toEqual({ appKey: 'k', appSecret: 's' })

    out = ''
    vi.stubEnv('QIYU_APP_KEY', 'k2')
    expect(await authCommand(['login', '--profile', 'staging'])).toBe(0)
    expect(JSON.parse(out).data.profile).toBe('staging')
  })

  it('缺任一环境变量 → usage 2，并点名要 export 什么', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k')   // 只给一个
    expect(await authCommand(['login'])).toBe(2)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('usage')
    expect(e.message).toMatch(/QIYU_APP_SECRET/)
  })

  it('**不接受** --app-key / --app-secret（argv 会留在 ps 与 shell 历史里）', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    out = ''; err = ''
    expect(await authCommand(['login', '--app-key', 'leak'])).toBe(2)
    expect(err).toContain('未知参数：--app-key')
  })

  it('配置文件畸形时拒绝覆盖 —— 不静默丢掉用户手写的内容', async () => {
    writeCfg('{ 坏 JSON')
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    // 退出码必须是 1 不是 2（2026-11-09 审计）：退出码 2 = 「改参数重来」，
    // 而换环境变量修不好损坏的 JSON；kind 点名真正成因 config_invalid。
    expect(await authCommand(['login'])).toBe(1)
    expect(JSON.parse(out).error.kind).toBe('config_invalid')
    expect(JSON.parse(out).error.message).toMatch(/无法读取现有配置文件/)
    expect(String(JSON.parse(out).error.hint)).toMatch(/修好或移走该文件/)
    // stderr 不再有（2026-11-09 审计裁决）：这条路径从 usageFail（stderr + stdout 双通道）
    // 改走 fail（退出码 1 的业务错误，与其他 fail 出口一致，只写 stdout JSON）。
    // 人的原因说明改由 stdout 的 message + hint 承担 —— 上面已逐条断言。
    expect(err).toBe('')
    // 文案不得带 Markdown 标记（2026-10-26 变异实测的守卫保留，只是挪到 stdout 上钉）
    expect(out).not.toMatch(/\*\*/)
    // 坏文件必须**原样没动**（没有被覆盖成一个"看起来成功"的新文件）
    expect(readFileSync(cfgPath(), 'utf8')).toBe('{ 坏 JSON')
  })

  it('配置文件是符号链接 → 拒绝写入（防止穿透到任意路径）', async () => {
    const target = join(home, 'elsewhere.json')
    writeFileSync(target, JSON.stringify({ profiles: {} }))
    mkdirSync(join(home, '.config', 'qiyu'), { recursive: true, mode: 0o700 })
    symlinkSync(target, cfgPath())
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    const code = await authCommand(['login'])
    expect(code).toBe(1)
    expect(JSON.parse(out).error.kind).toBe('config_insecure')
    // 链接目标不得被写入
    expect(readFileSync(target, 'utf8')).toBe(JSON.stringify({ profiles: {} }))
  })

  it('值位守卫：--profile 缺值 / 重复给 / 多余位置参数 → usage 2', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    out = ''; err = ''
    expect(await authCommand(['login', '--profile'])).toBe(2)
    expect(err).toContain('--profile 后面缺少取值')
    out = ''; err = ''
    expect(await authCommand(['login', '--profile', 'a', '--profile', 'b'])).toBe(2)
    expect(err).toContain('--profile 只能出现一次')
    out = ''; err = ''
    expect(await authCommand(['login', 'extra'])).toBe(2)
    expect(err).toContain('未知参数：extra')
  })

  it('login --pretty → 缩进 JSON（G1）', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    expect(await authCommand(['login', '--pretty'])).toBe(0)
    expect(out.startsWith('{\n  "ok": true,')).toBe(true)
  })

  it('profile 选取次序与全局优先级一致：--profile > QIYU_PROFILE > defaultProfile > default', async () => {
    // ⚠️ `QIYU_PROFILE` 必须**先于** `defaultProfile`（spec §3.2 的优先级，
    // 与 store/config.ts 的取法一致）。此前实现把它排在 defaultProfile 之后 ——
    // 于是 export 了 QIYU_PROFILE 的用户发现凭证写进了另一个 profile，
    // 而之后的命令（按 QIYU_PROFILE 解析）读不到它，报"凭证没配"。
    writeCfg({ defaultProfile: 'prod', profiles: { prod: {}, staging: {} } })
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    vi.stubEnv('QIYU_PROFILE', 'staging')
    expect(await authCommand(['login'])).toBe(0)
    expect(JSON.parse(out).data.profile).toBe('staging')

    out = ''
    expect(await authCommand(['login', '--profile', 'prod'])).toBe(0)
    expect(JSON.parse(out).data.profile, '--profile 优先于 QIYU_PROFILE').toBe('prod')
  })

  it('--pretty 之后的用法错误仍是紧凑 JSON（契约：用法错误永远紧凑）', async () => {
    // 同 api.test.ts 那条：`auth login --pretty` 缺环境变量时，`setPretty(true)` 已经执行过。
    out = ''; err = ''
    expect(await authCommand(['login', '--pretty'])).toBe(2)
    expect(out).not.toContain('\n  ')
    out = ''; err = ''
    expect(await authCommand(['whoami', 'extra', '--pretty'])).toBe(2)
    expect(out).not.toContain('\n  ')
  })

  it('环境变量为空串 → 视为缺失（不让空凭证落盘）', async () => {
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', 's')
    expect(await authCommand(['login'])).toBe(2)
    expect(JSON.parse(out).error.message).toMatch(/QIYU_APP_KEY/)
    // 什么都没写出去
    expect(existsSync(cfgPath())).toBe(false)
  })
})

describe('空串档名：读写两个方向必须解出同一个档（2026-10-29 实测缺陷）', () => {
  // ⚠️ 缺陷实证：`whoami` 与 `login` 各自用 `??` 链解档名，而 `''` 不是 null/undefined、
  // `??` 会把它放行。后果（两条都在真库上复现过）：
  //   ① `"defaultProfile": ""`（JSON 里清空字段）→ `login` 把凭证写进 `profiles[""]`，
  //      而 store / api / sync 按内置 `default` 读：login 与 whoami 都报 configured: true，
  //      第一次真实调用却报「缺少 appKey」—— 凭证写进了**没人读的档**；
  //   ② `QIYU_PROFILE=`（变量未设的典型形态）→ `whoami` 选中空串档报 auth_missing，
  //      而 `api call` 照样从 `defaultProfile` 的档读到凭证并发出请求 ——
  //      同一台机器上两个命令给出相反的「凭证有没有配」。
  it('QIYU_PROFILE= 时 whoami 的档名与 fileCredentials 一致（env 空串视为未设置）', async () => {
    writeCfg({ defaultProfile: 'prod', profiles: {
      prod: { credentials: { appKey: 'fk', appSecret: 'fs' }, robots: { '7': '丙' } },
      '': { credentials: { appKey: 'ek', appSecret: 'es' } },
    } })
    vi.stubEnv('QIYU_PROFILE', '')
    expect(await authCommand(['whoami'])).toBe(0)
    const d = JSON.parse(out).data
    // 修复前这里报 auth_missing（选中了 '' 档）或报 profile: ''
    expect(d.profile, '空串当未设置 → 落到 defaultProfile 的 prod').toBe('prod')
    // 与 API 侧（fileCredentials）解出的档名必须一致
    expect(fileCredentialsForTest().profileName).toBe('prod')
    // robots 也来自同一档（'' 档没有 robots，选错档会得到空数组）
    expect(d.robots).toEqual([{ id: 7, name: '丙' }])
  })

  it('"defaultProfile": "" 时 login 写进内置 default，而不是一个名叫空串的档', async () => {
    writeCfg({ defaultProfile: '', profiles: { prod: { store: { batchSize: 250 } } } })
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    expect(await authCommand(['login'])).toBe(0)
    expect(JSON.parse(out).data.profile, '空串当未设置 → 内置 default').toBe('default')
    const written = JSON.parse(readFileSync(cfgPath(), 'utf8'))
    expect(Object.keys(written.profiles).sort(), '不得创建空的档名').toEqual(['default', 'prod'])
    // 别的命令按 default 读得到它 —— 写与读解出同一个档
    expect(written.profiles.default.credentials).toEqual({ appKey: 'k', appSecret: 's' })
    expect(fileCredentialsForTest().profileName).toBe('default')
  })

  it('whoami 的 field_notes.profile 点破「档名不保证存在」与 robots 空数组的第二种成因', async () => {
    // ⚠️ env 给了一个配置文件里没有的名字时：whoami 照样报 configured（env 凭证齐备），
    // 而 store/db/sync/query 对同一个名字以退出码 2 拒绝（它们要读该档的 store 块）。
    // 图例必须点破这条路，否则 Agent 会把 whoami 的 profile 当成「档存在」的证据。
    writeCfg({ profiles: { prod: {} } })
    vi.stubEnv('QIYU_PROFILE', 'typo')
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    expect(await authCommand(['whoami'])).toBe(0)
    const notes = JSON.parse(out).meta.field_notes
    expect(notes.profile, 'profile 必须点明不保证存在').toContain('不保证该档在配置文件里存在')
    expect(notes.profile, 'profile 必须给出完整选择顺序').toContain('QIYU_PROFILE')
    expect(notes.robots, 'robots 必须点出空数组的第二种成因').toContain('根本不存在')
  })

  it('图例里那条「store/db/sync/query 会退出码 2 拒绝」带成立条件（profiles 非空才拒）', async () => {
    // ⚠️ CodeRabbit 2026-10-29：`resolveStoreConfig` 只在 `profiles` **非空**时校验
    // 「点名的档必须存在」（profiles 为空 = 首次运行，按内置默认路径照常工作）。
    // 图例写成无条件的「会以退出码 2 拒绝」就是谎报 —— 这里把条件的两个方向都钉住：
    // 同一份 QIYU_PROFILE=typo，profiles 非空时被拒、为空时不被拒。
    writeCfg({ profiles: { prod: {} } })
    vi.stubEnv('QIYU_PROFILE', 'typo')
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    expect(await authCommand(['whoami'])).toBe(0)
    const notes = JSON.parse(out).meta.field_notes
    expect(notes.profile, '必须写出「已有其它档」这个成立条件').toContain('已有其它档')
    expect(notes.profile, '必须写出 profiles 为空时的相反行为').toContain('profiles 为空')
    // 事实侧：同一档名，profiles 非空 → store 命令拒绝；profiles 为空 → 不拒绝
    const { resolveStoreConfig } = await import('../../src/store/config.js')
    expect(() => resolveStoreConfig({ home, env: { QIYU_PROFILE: 'typo', QIYU_DB_PATH: join(home, 'a.db') } }),
      'profiles 非空时点名的档必须存在').toThrow(/没有 profile/)
    writeCfg({ profiles: {} })
    expect(() => resolveStoreConfig({ home, env: { QIYU_PROFILE: 'typo', QIYU_DB_PATH: join(home, 'a.db') } }),
      'profiles 为空时不校验（首次运行回落）').not.toThrow()
  })
})

describe('auth 已挂载到入口', () => {
  // ⚠️ `await import('../../src/cli.js')` 会拉进整个命令注册表，本机负载高时实测
  // 5008–5015ms（默认 5s 超时）——与 query.test.ts 等文件「负载下放宽」同款处理。
  it('run(["auth", ...]) 会走到 authCommand，而不是报"未知子命令"', { timeout: 30_000 }, async () => {
    // ⚠️ 这条守的是"挂载"本身。光有 authCommand 实现而忘了登记进 COMMANDS 表，
    // 各子命令的单测全绿，而 CLI 会静默返回"未知子命令：auth"。
    //
    // 判别式**不能是退出码**：`authCommand(['未知'])` 和"子命令未登记"都返回 2，
    // 断言 toBe(2) 时删掉登记测试照样绿（实测踩到过）。必须看 stderr 文本 ——
    // 只要没出现"未知子命令：auth"，就证明请求确实进了 authCommand 而不是被入口挡下。
    const { run } = await import('../../src/cli.js')
    expect(await run(['auth', '未知'])).toBe(2)
    expect(err).not.toContain('未知子命令：auth')
  })
})

describe('whoami：配置读取失败必须在成功路径可见（2026-11-02 审查）', () => {
  it('凭证齐全 + 配置文件畸形 → configured 仍 true，但 meta.warnings 点名', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test')
    vi.stubEnv('QIYU_APP_SECRET', 's-test')
    // 未知键 → parseConfig 抛（配置畸形）
    writeCfg({ profiles: { default: { credentials: { appKey: 'fk', appSecret: 'fs' } } }, unknownKey: 1 })
    out = ''
    expect(await authCommand(['whoami'])).toBe(0)
    const j = JSON.parse(out)
    expect(j.data.configured).toBe(true)
    expect(j.data.robots, '读不到配置时 robots 必为空').toEqual([])
    // ⚠️ 旧行为：成功路径完全不提，图例只说「空数组有两种成因」—— Agent 会得出
    // 「该档没配 robots」，而真相是配置根本没读成功（那个档里可能配了 robots）。
    expect(String((j.meta.warnings ?? []).join(' ')), '必须点名配置读取失败')
      .toContain('配置文件读取失败')
  })
})

describe('auth login 写盘失败（A11，2026-11-06 审查）', () => {
  // ⚠️ 收掉目录写位来造 EACCES 只在「非 root 的 POSIX」上成立：root 无视权限位，
  // Windows 上 chmod 对目录基本无效 —— 这两种环境下 login 会成功，用例假失败。
  // 仓库既有约定同款（`tests/commands/config-insecure.test.ts` 的 posixOnly）。
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('hint 不再建议「换路径」——配置路径没有通道，那是做不到的动作', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test')
    vi.stubEnv('QIYU_APP_SECRET', 's-test')
    const dir = join(home, '.config', 'qiyu')
    // 先把目录建出来再收掉写位：login 走到 writeConfigFile 时 EACCES。
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeCfg({ profiles: {} })
    chmodSync(dir, 0o500)
    try {
      expect(await authCommand(['login'])).toBe(1)
      const e = JSON.parse(out).error as Record<string, unknown>
      expect(String(e.hint)).toContain('固定为 ~/.config/qiyu/config.json')
      expect(String(e.hint)).not.toContain('换到')
    } finally {
      chmodSync(dir, 0o700)   // 让 afterEach 的 rmSync 能删干净
    }
  })
})

describe('纯空白凭证（A12，2026-11-06）', () => {
  it('whoami：配置文件里的纯空白凭证 → 1 + auth_missing，点名档名（Codex PR #69）', async () => {
    // 事故形态：只查环境变量时，文件里的 `" "` 被 nonEmptyValue 当成「有」→ configured:true，
    // 而 api/sync 的 resolveCredentials 会拒绝它 —— 「谁都说配好了、只有真调用失败」。
    writeCfg({ profiles: { default: { credentials: { appKey: '   ', appSecret: 'sss' } } } })
    expect(await authCommand(['whoami'])).toBe(1)
    const e = JSON.parse(out).error as Record<string, unknown>
    expect(e.kind).toBe('auth_missing')
    expect(String(e.message)).toContain('appKey')
    expect(String(e.message)).toContain('"default"')
    // hint 不得建议「删掉这个键」：credentials 块要求两个键同时在，只删一个键会让
    // parseConfig 拒绝整份配置（实测：按旧 hint 操作后 whoami 变成「配置文件读取失败」）。
    // 给出的可执行动作是「整个 credentials 块」。
    const hint = String(e.hint)
    expect(hint).toContain('整个 credentials 块')
  })

  it('whoami：按 hint 删整个 credentials 块 + 环境变量 → 能恢复（正向对照）；只删单键 → 反而更糟（旧 hint 的死路）', async () => {
    // 双向钉住 hint 的两个分支：整个块删掉后 env 能接上；只删单键 parseConfig 拒整份文件
    // —— 这正是旧文案（「删掉这个键」）把人引向的死路。
    writeCfg({ profiles: { default: { credentials: { appKey: '   ', appSecret: 'sss' } } } })
    // env 齐备（两个字段都给），文件才是那个被坏掉的 —— 这样坏文件只体现在 warnings 里
    vi.stubEnv('QIYU_APP_KEY', 'envkey')
    vi.stubEnv('QIYU_APP_SECRET', 'envsecret')
    // 只删 appKey 键（照旧 hint 执行）→ 配置文件整体解析失败
    writeCfg('{ "profiles": { "default": { "credentials": { "appSecret": "sss" } } } }')
    expect(await authCommand(['whoami'])).toBe(0)   // env 接住了，但警告必须点名坏文件
    expect((JSON.parse(out).meta.warnings ?? []).join('\n')).toContain('配置文件读取失败')
    // 照新 hint 执行：删掉整个 credentials 块 → 文件恢复可读，env 与文件都不再报错
    writeCfg({ profiles: { default: {} } })
    out = ''   // out 在同一用例内累积，断言第二条输出前必须清空
    const r = await authCommand(['whoami'])
    expect(r).toBe(0)
    expect(JSON.parse(out).meta.warnings ?? [], '整块删掉后不再有读取失败警告').toEqual([])
    expect(JSON.parse(out).data.source).toBe('env')
  })

  it('whoami：env 已有值时文件里的空白不被选中 → 仍报 configured:true（逐字段优先级 env > file）', async () => {
    // 反向对照：不要在没有影响时误报 —— api call 此刻用 env 的值照常成功。
    writeCfg({ profiles: { default: { credentials: { appKey: '   ', appSecret: 'sss' } } } })
    vi.stubEnv('QIYU_APP_KEY', 'envkey-123')
    expect(await authCommand(['whoami'])).toBe(0)
    expect(JSON.parse(out).data.configured).toBe(true)
  })

  it('whoami：env 纯空白 → 1 + auth_missing，点名变量（不再报 configured:true）', async () => {
    // 此前 `' '` 是 truthy → configured:true / source:env，而 api call 拿它去签名。
    vi.stubEnv('QIYU_APP_KEY', '   ')
    vi.stubEnv('QIYU_APP_SECRET', 'sss')
    expect(await authCommand(['whoami'])).toBe(1)
    const e = JSON.parse(out).error as Record<string, unknown>
    expect(e.kind).toBe('auth_missing')
    expect(String(e.message)).toContain('QIYU_APP_KEY')
    expect(String(e.message)).toContain('空白')
    // hint 的清除命令走 unsetHint（唯一实现点）的双方言。本机是 POSIX，win32 分支
    // 常规跑不到 —— 伪造 process.platform 钉住它，防某个出口改回硬编码 `unset`。
    const orig = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      out = ''
      expect(await authCommand(['whoami'])).toBe(1)
      const w = JSON.parse(out).error as Record<string, unknown>
      expect(String(w.hint)).toContain('Remove-Item Env:QIYU_APP_KEY')
      expect(String(w.hint)).toContain('（PowerShell）')
      expect(String(w.hint)).toContain('unset QIYU_APP_KEY') // Git Bash 侧命令也必须真在场
      expect(String(w.hint)).toContain('（Git Bash）')
    } finally {
      Object.defineProperty(process, 'platform', orig)
    }
  })

  it('whoami：变量名带下标的空白 appSecret 也照样点名', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'kkk')
    vi.stubEnv('QIYU_APP_SECRET', '\t')
    expect(await authCommand(['whoami'])).toBe(1)
    expect(String((JSON.parse(out).error as Record<string, unknown>).message)).toContain('QIYU_APP_SECRET')
  })

  it('login：env 纯空白 → 2（用法错误）+ 不写配置文件', async () => {
    vi.stubEnv('QIYU_APP_KEY', ' ')
    vi.stubEnv('QIYU_APP_SECRET', 'sss')
    expect(await authCommand(['login'])).toBe(2)
    expect(err).toContain('QIYU_APP_KEY')
    expect(err).toContain('空白')
    expect(existsSync(cfgPath()), '不得把空白值写进配置文件').toBe(false)
    // hint 不得建议「unset 后直接重跑 login」（Codex PR #69 第七轮）：login 只读环境变量、
    // 不回落配置文件，删掉变量后重跑必然是「缺少 …」退 2。恢复动作只有「设真实值」。
    // ⚠️ hint 只出现在 stdout 的 JSON 里（usageFail 只把 message 写 stderr）。
    const e = JSON.parse(out).error as Record<string, unknown>
    expect(String(e.hint)).toContain('设为真实值')
    expect(String(e.hint)).toContain('只从环境变量读取')
    expect(String(e.hint)).not.toMatch(/unset/)
  })
})

describe('配置读取权限拒绝（Codex 2026-11-10 第四轮 P2）', () => {
  // ⚠️ 收权限位造 EACCES 只在非 root POSIX 上成立（root 无视权限位）——同文件既有约定。
  const posixOnly = process.platform === 'win32' || process.getuid?.() === 0
  it.skipIf(posixOnly)('login：文件不可读 → config_insecure + chmod 600，而不是笼统的 config_invalid', async () => {
    // 事故形态：`loadConfigFile` → `readConfigRaw` 把读失败包成**无 kind** 的普通 Error，
    // 于是 login 里那条「权限拒绝 → config_insecure + chmod」的分支**从来走不到**
    // （死分支），同一状态 whoami/api 报 config_insecure、login 报 config_invalid。
    const p = writeCfg({ profiles: {} }, 0o000)
    vi.stubEnv('QIYU_APP_KEY', 'k'); vi.stubEnv('QIYU_APP_SECRET', 's')
    try {
      expect(await authCommand(['login'])).toBe(1)
      const e = JSON.parse(out).error as Record<string, unknown>
      expect(e.kind).toBe('config_insecure')
      expect(String(e.hint)).toContain(`chmod 600`)
      expect(String(e.hint)).toContain('本次未写入任何内容')
      // 成因必须是**读不出来**，不能套用「权限过宽」的文案（CR/Codex 第六轮）：
      // 夹具文件不含任何凭证、group/other 位也全为零 —— 说成凭证暴露是假归因。
      expect(String(e.message)).not.toContain('过宽')
      expect(String(e.message)).toMatch(/无法读取|读不出来|没有读取权限/)
      // 文件不得被改动（连覆盖都没有）—— 先恢复权限才读得出来，读的是**内容**不是权限
      chmodSync(p, 0o600)
      expect(readFileSync(p, 'utf8'), '不可读的文件也不能被覆盖').toContain('profiles')
    } finally {
      chmodSync(p, 0o600)
    }
  })

  it.skipIf(posixOnly)('whoami：文件不可读 → 同样 config_insecure（与 api/sync 的凭证合流同口径）', async () => {
    const p = writeCfg({ profiles: {} }, 0o000)
    try {
      expect(await authCommand(['whoami'])).toBe(1)
      expect(JSON.parse(out).error.kind).toBe('config_insecure')
    } finally {
      chmodSync(p, 0o600)
    }
  })

  it.skipIf(posixOnly)('whoami：配置**目录**不可进入 → config_insecure + chmod 700，不是 auth_missing（Codex 第十轮 P2）', async () => {
    // 事故形态（实测）：目录 000 时 `existsSync(文件)` 为 false，真配置被当成缺失 ——
    // whoami 报 `auth_missing` + 「appKey 来自（缺失）」，hint 让人 `auth login`，
    // 而 login 同样进不去这个目录。用户会照着一条必然失败的 hint 去做。
    writeCfg({ profiles: { default: { credentials: { appKey: 'k', appSecret: 's' } } } })
    const dir = join(home, '.config', 'qiyu')
    chmodSync(dir, 0o000)
    try {
      expect(await authCommand(['whoami'])).toBe(1)
      const e = JSON.parse(out).error as Record<string, unknown>
      expect(e.kind, '必须是权限问题，不是凭证缺失').toBe('config_insecure')
      expect(String(e.message)).toContain('配置目录')
      expect(String(e.hint)).toMatch(/chmod 700/)
      expect(String(e.message)).not.toContain('过宽')
    } finally {
      chmodSync(dir, 0o700)
    }
  })
})
