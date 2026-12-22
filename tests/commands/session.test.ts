// tests/commands/session.test.ts —— 会话实时读命令族（design 2026-12-10 v4）。
//
// 形态沿 tests/commands/ticket-read.test.ts：隔离 HOME + fetch 打桩 + 捕获 stdout/stderr。
// 全程不打真实七鱼服务：fetch 被 vi.stubGlobal 替换；凭证只用哨兵值。
// ⚠️ 全部合成数据：夹具值取自通用测试号 138****8000 形态与占位文本，不得出现真实 PII。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionCommand, sessionGetFieldNotes, LIVE_KNOWN, storeChainErrorText } from '../../src/commands/session.js'
import { __resetBuckets } from '../../src/core/http.js'
import { seedStaffGroupsDb } from '../helpers/store-fixtures.js'

// queue 的组名路径要建真库（开库正控），冷启动在重载机器上远超默认 5s；
// 与 ticket-read.test.ts 同一处置（30s 预算，不是放宽判据——2026-12-10 实测
// loadavg 90 时 20s 仍不够：首开 19–21s + 建库/收紧夹具的时间会超）。
vi.setConfig({ testTimeout: 30_000 })

// 零开库的行为主判据（v4 §4.5）：在**实际开库边界**（openSandbox）计数，
// 而不是只数守卫入口（openGuardedSession）——顶层绕过守卫的路径也必须计入。
const openCount = vi.hoisted(() => ({ n: 0 }))
vi.mock('../../src/query/sandbox.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/query/sandbox.js')>()
  return {
    ...mod,
    openSandbox: async (...args: Parameters<typeof mod.openSandbox>) => {
      openCount.n++
      return mod.openSandbox(...args)
    },
  }
})

let home = ''
let out = ''
let err = ''

beforeEach(() => {
  out = ''; err = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-session-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test')
  vi.stubEnv('QIYU_APP_SECRET', 's-test')
  vi.stubEnv('QIYU_DB_PATH', '')
  __resetBuckets()
  openCount.n = 0
  captureSinks((s) => { out += s }, (s) => { err += s })
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const data = (): unknown => parsed().data
const meta = (): Record<string, unknown> => (parsed().meta ?? {}) as Record<string, unknown>
const errorOf = (): Record<string, unknown> => (parsed().error ?? {}) as Record<string, unknown>

/** 任意顶层 JSON 响应桩（envelope 由 http 层按注册表形状归一）。 */
function stubJson(raw: unknown): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.resolve(new Response(JSON.stringify(raw),
    { status: 200, headers: { 'content-type': 'application/json' } })))
  vi.stubGlobal('fetch', spy)
  return spy
}

/** 原始文本响应桩（畸形 JSON / C 形正文）。 */
function stubRaw(text: string): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.resolve(new Response(text,
    { status: 200, headers: { 'content-type': 'application/json' } })))
  vi.stubGlobal('fetch', spy)
  return spy
}

function bodyOf(spy: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const init = (spy.mock.calls[call] as unknown[])[1] as RequestInit
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

/** 合成 get 载荷：键名取自 key-sets.md 的样本键集，值一律合成（非真实 PII）。 */
function getPayload(over: Record<string, unknown> = {}): unknown {
  return {
    code: 200,
    data: {
      id: 13900139000,
      relatedId: 42,
      humanTransferSessionId: -1,
      userId: 987654,
      userPhone: '13800138000',
      userEmail: 'a@x.com',
      fromIp: '10.2.3.4',
      userName: '张三',
      userAddress: '某地址',
      userCrmInfo: '{"vip":1}',
      userIpCity: '某市',
      landPage: 'https://example.test/p?tel=13800138000',
      fromPage: 'https://example.test/landing',
      fromTitle: '欢迎页',
      description: '客户描述文本',
      searchKey: '关键词',
      evaluationRemark: '评价备注',
      transferRemarks: '转接备注',
      foreignId: 'ext-001',
      agentSensitiveWords: ['敏感词一'],
      customerSensitiveWords: ['敏感词二'],
      customFiled: [{ id: 1, name: '字段名', value: '字段值' }],
      createTime: '2026-12-10 11:48:45',
      endTime: 1765345725,
      status: 0,
      ...over,
    },
  }
}

/** 夹具里的所有 PII 哨兵（默认脱敏后这些串不得出现在 stdout）。 */
const PII_SENTINELS = [
  '13800138000', '13900139000', '张三', '某地址', '某市', '客户描述文本',
  '评价备注', '转接备注', '字段值', '敏感词一', '敏感词二', '{"vip":1}', 'ext-001',
  'https://example.test/p?tel=13800138000', 'a@x.com', '10.2.3.4', '关键词', '欢迎页',
]

describe('session get：默认脱敏', () => {
  it('逐键打码断言：专用电话/ID/email/ip/full 与数组项', async () => {
    const spy = stubJson(getPayload())
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ sessionId: '13800138000' })
    expect(meta().endpoint).toBe('export.session.one')
    expect(meta().masked).toBe(true)
    const d = data() as Record<string, unknown>
    expect(d.id).toBe('139****9000')
    expect(d.relatedId).toBe(42)
    expect(d.humanTransferSessionId).toBe(-1)
    expect(d.userId).toBe(987654)
    expect(d.userPhone).toBe('138****8000')
    expect(d.userEmail).toBe('a***@x.com')
    expect(d.fromIp).toBe('10.2.3.*')
    expect(d.userName).toBe('<已脱敏>')
    expect(d.userCrmInfo).toBe('<已脱敏>')
    expect(d.landPage).toBe('<已脱敏>')
    expect(d.transferRemarks).toBe('<已脱敏>')
    expect(d.foreignId).toBe('<已脱敏>')
    expect(d.customFiled).toEqual([{ id: 1, name: '字段名', value: '<已脱敏>' }])
    expect(d.agentSensitiveWords).toEqual(['<已脱敏>'])
    expect(d.createTime).toBe('2026-12-10 11:48:45')
    expect(d.endTime).toBe(1765345725)
    // masked_columns：只计**实际改写**的键（点/[] 形态，首现序）
    expect(meta().masked_columns).toEqual([
      'id', 'userPhone', 'userEmail', 'fromIp', 'userName', 'userAddress',
      'userCrmInfo', 'userIpCity', 'landPage', 'fromPage', 'fromTitle', 'description',
      'searchKey', 'evaluationRemark', 'transferRemarks', 'foreignId',
      'agentSensitiveWords[]', 'customerSensitiveWords[]', 'customFiled[].value',
    ])
    // 原始 PII 哨兵一个都不在 data 载荷（图例会合法点名字段语义，故只扫 data）
    const dataText = JSON.stringify(d)
    for (const s of PII_SENTINELS) expect(dataText.includes(s), `泄漏: ${s}`).toBe(false)
  })

  it('applied.session_id 值级打码（号码形态打码；非号码原样）', async () => {
    const spy = stubJson(getPayload())
    await sessionCommand(['get', '13800138000'])
    expect(meta().applied).toEqual({ session_id: '138****8000' })
    expect(bodyOf(spy)).toEqual({ sessionId: '13800138000' })

    out = ''
    const spy2 = stubJson(getPayload())
    await sessionCommand(['get', 'ocr-2026-12-10-01'])
    expect(meta().applied).toEqual({ session_id: 'ocr-2026-12-10-01' })
    expect(bodyOf(spy2)).toEqual({ sessionId: 'ocr-2026-12-10-01' })
  })

  it('customFiled 行不是对象（标量/数组）→ 形态漂移告警，不静默透出', async () => {
    stubJson(getPayload({ customFiled: ['行形态哨兵', null, ['数组行']] }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    expect(meta().mask_warnings).toEqual([
      '响应出现未登记的 customFiled[] 行形态（未脱敏，可能含 PII）',
    ])
  })

  it('配置层错误（未知 profile）不回显取值；恢复 hint 也不嵌 --db 路径', async () => {
    // 只有不带环境凭证时 --profile 才会进入配置解析（env 在效时 profileFlagProblem 先拒发）。
    vi.stubEnv('QIYU_APP_KEY', '')
    vi.stubEnv('QIYU_APP_SECRET', '')
    const cfgDir = join(home, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    chmodSync(cfgDir, 0o700)
    writeFileSync(join(cfgDir, 'config.json'),
      JSON.stringify({ profiles: { alpha: { store: { path: join(home, 'x.duckdb') } } } }),
      { mode: 0o600 })
    out = ''; err = ''
    expect(await sessionCommand(['queue', '某组', '--profile', '哨兵档名XYZ'])).toBe(2)
    expect(out + err).not.toContain('哨兵档名XYZ')
    expect(String(errorOf().message)).toContain('配置取值不回显')
    // 诊断 hint 只点名 flag 名；疑似出错的旗标不许原样再带（store status 会复现同一
    // usage 错误——tests/commands/store.test.ts「未知 profile 必须拒绝」钉着）
    expect(String(errorOf().message)).toContain('疑似出错的那个先修好或去掉')

    // 组名路径的 no-match hint 同样不嵌 --db 取值；恢复命令是裸命令 + 「带上本次 flag」
    // 的如实指令——不得再宣称「沿用本次选择」（那是错的：裸命令只按新进程的
    // argv/环境/配置重解析，省略 flag 会落到默认库；2026-12-15 Codex 复审）。
    __resetBuckets()
    const db = join(home, 'db 哨兵目录', 'q.duckdb')
    await seedStaffGroupsDb(db, [{ id: 812, name: 'A/一线' }])
    out = ''; err = ''
    expect(await sessionCommand(['queue', '不存在的组哨兵-Q', '--db', db])).toBe(2)
    expect(out + err).not.toContain('不存在的组哨兵-Q')
    expect(out + err).not.toContain('db 哨兵目录')
    expect(err).toContain('不回显输入值')
    // hint 在 stdout 的紧凑 JSON 信封里（stderr 只写 message 一行）——直接断言 hint
    // 字段，不扫 out 全文（别处出现同串会假绿）
    expect(String(errorOf().hint)).toContain('把本次用到的 --db/--profile/--backend 一并带上')
    expect(String(errorOf().hint)).not.toContain('沿用本次')
    expect(out + err).not.toContain('沿用本次')
  })

  it('组名解析的 resolved 图例恒含归属句（共享 store.path 也能读到不承诺同租户）', async () => {
    await seedGroupsDb(defaultStorePath(), [{ id: 813, name: '售后/一线' }])
    stubJson(QUEUE_EMPTY_OK())
    expect(await sessionCommand(['queue', '售后/一线'])).toBe(0)
    const notes = meta().field_notes as Record<string, string>
    expect(String(notes.resolved)).toContain('不承诺与本次请求同租户')
  })

  it('未登记键 → mask_warnings 每条一条（不脱敏但说出来）', async () => {
    stubJson(getPayload({ newVendorPiiField: '未登记' }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    expect(meta().mask_warnings).toEqual([
      '响应出现未登记键 newVendorPiiField（未脱敏，可能含 PII）',
    ])
    expect((data() as Record<string, unknown>).newVendorPiiField).toBe('未登记')
  })
})

describe('session get：--no-mask', () => {
  it('原样输出 + NO_MASK_WARNING + masked:false + masked_columns:[]', async () => {
    stubJson(getPayload())
    expect(await sessionCommand(['get', '13800138000', '--no-mask'])).toBe(0)
    const d = data() as Record<string, unknown>
    expect(d.userPhone).toBe('13800138000')
    expect(d.userName).toBe('张三')
    expect(meta().masked).toBe(false)
    expect(meta().masked_columns).toEqual([])
    expect(meta().mask_warnings).toEqual([])
    expect(meta().warnings).toEqual(['输出包含未脱敏的客户 PII；不要写入日志或对外报表'])
    // --no-mask 语义一致：data 原样，applied 也原样（打码只在默认档生效）。
    expect(meta().applied).toEqual({ session_id: '13800138000' })
  })

  it('notFound + --no-mask：data:null、masked:false 且 NO_MASK_WARNING 不丢', async () => {
    stubJson({ code: 200 })
    expect(await sessionCommand(['get', 'nobody-2', '--no-mask'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(meta().masked).toBe(false)
    expect(meta().warnings).toEqual(['输出包含未脱敏的客户 PII；不要写入日志或对外报表'])
  })
})

describe('session get：空载荷与容器错型', () => {
  it('D-nf 空形（data 缺失）→ data:null + not_found + 通用 warning', async () => {
    stubJson({ code: 200 })
    expect(await sessionCommand(['get', 'nobody-1'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toBe('接口返回成功但无数据')
    expect(meta().masked_columns).toEqual([])
  })

  it('data 是标量 → kind:internal 固定文案（不回显正文）', async () => {
    stubJson({ code: 200, data: 'CONTAINER-MARKER' })
    expect(await sessionCommand(['get', 'x1'])).toBe(1)
    expect(errorOf().kind).toBe('internal')
    expect(errorOf().retryable).toBe(false)
    expect(String(errorOf().message)).toContain('正文')
    expect(String(errorOf().message)).not.toContain('CONTAINER-MARKER')
    expect(out.includes('CONTAINER-MARKER')).toBe(false)
    expect(err.includes('CONTAINER-MARKER')).toBe(false)
  })
})

describe('session get：错误零回显', () => {
  it('畸形响应体 → 固定文案；正文标记不出现在 stdout/stderr', async () => {
    stubRaw('NOT-JSON-MARKER{')
    await sessionCommand(['get', 'x2'])
    // HTTP 层把畸形 200 响应归 internal（400）——本族保留分类与 code，正文固定文案
    expect(errorOf().kind).toBe('internal')
    expect(errorOf().code).toBe('200')
    expect(out.includes('NOT-JSON-MARKER')).toBe(false)
    expect(err.includes('NOT-JSON-MARKER')).toBe(false)
  })

  it('业务错误 14500：kind 固定文案、code 保留、正文标记不回显', async () => {
    stubJson({ code: 14500, message: 'INTERNAL-BOOM-MARKER' })
    await sessionCommand(['get', 'x3'])
    expect(errorOf().code).toBe('14500')
    // core 的 14500 classify 按 message 分派：「Internal Error」→ internal/retryable:false
    expect(errorOf().kind).toBe('internal')
    expect(String(errorOf().message)).not.toContain('INTERNAL-BOOM-MARKER')
    expect(out.includes('INTERNAL-BOOM-MARKER')).toBe(false)
    expect(err.includes('INTERNAL-BOOM-MARKER')).toBe(false)
  })

  it('限频 14009：rate_limit + retry_after{seconds,source} 保留', async () => {
    stubJson({ code: 14009, message: '慢一点' })
    await sessionCommand(['get', 'x4'])
    expect(errorOf().kind).toBe('rate_limit')
    expect(errorOf().code).toBe('14009')
    const ra = errorOf().retry_after as Record<string, unknown>
    expect(typeof ra.seconds).toBe('number')
    expect(['observed', 'doc', 'local', 'header', 'fallback']).toContain(ra.source)
  })

  it('code 非数字（含控制字节与可打印标记）→ 输出 unknown；两流都不回显', async () => {
    stubJson({ code: 'x-CODE-MARKER-' + String.fromCharCode(27) + '[31m', message: 'm' })
    await sessionCommand(['get', 'x5'])
    expect(errorOf().code).toBe('unknown')
    expect(out.includes('CODE-MARKER')).toBe(false)
    expect(err.includes('CODE-MARKER')).toBe(false)
  })
})

describe('session get：参数校验（用法错误零取值回显）', () => {  it('缺位置参数 → 退出 2、零 fetch（--help 先于缺参）', async () => {
    const spy = stubJson(getPayload())
    expect(await sessionCommand(['get'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    out = ''
    expect(await sessionCommand(['get', '--help'])).toBe(0)
    expect(out).toContain('qiyu session get')
  })

  it('多余位置参数点名不回显；空白/控制字符/超长/以 - 开头/空串一律拒发', async () => {
    const spy = stubJson(getPayload())
    expect(await sessionCommand(['get', 'a-ok-1', 'extra-positional'])).toBe(2)
    expect(err.includes('extra-positional')).toBe(false)
    expect(out.includes('extra-positional')).toBe(false)
    for (const bad of ['', '   ', 'a b', 'a\tb', String.fromCharCode(27) + 'a[0m', 'a'.repeat(129), 'a'.repeat(128)]) {
      const code = await sessionCommand(['get', bad])
      if (bad === 'a'.repeat(128)) expect(code).toBe(0) // 边界内合法
      else expect(code).toBe(2)
    }
    expect(await sessionCommand(['get', '-abc'])).toBe(2)
    expect(spy).toHaveBeenCalledTimes(1) // 唯一合法调用是 128 字符那次
  })

  it('--db/--backend 叶级拒绝（预定义参数名可点名）；未知参数不回显', async () => {
    for (const flag of ['--db', '--backend']) {
      expect(await sessionCommand(['get', 'ok-id-1', flag, 'x'])).toBe(2)
      expect(err.includes(flag) || out.includes(flag), flag).toBe(true)
    }
    const spy = stubJson(getPayload())
    expect(await sessionCommand(['get', 'ok-id-2', '--mtyps', '1,2'])).toBe(2)
    expect(err.includes('mtyps')).toBe(false)
    expect(out.includes('mtyps')).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it('--profile 与环境凭证互斥（profileFlagProblem）→ 退出 2、零 fetch', async () => {
    const spy = stubJson(getPayload())
    expect(await sessionCommand(['get', 'ok-id-3', '--profile', 'beta'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('session get：图例', () => {
  it('必备点破在场：customFiled 拼写 / userCrmInfo / createTime 字符串 / endTime 数值', () => {
    const n = sessionGetFieldNotes()
    expect(n.customFiled).toContain('customFiled')
    expect(n.userCrmInfo).toMatch(/JSON/)
    expect(n.createTime).toContain('字符串')
    expect(n.endTime).toContain('数值')
    // 形态约束：禁全角分号、禁 **、禁换行
    for (const [k, v] of Object.entries(n)) {
      expect(v.includes('**'), `${k} 含 **`).toBe(false)
      expect(v.includes('；'), `${k} 含全角分号`).toBe(false)
      expect(v.includes('\n'), `${k} 含换行`).toBe(false)
    }
  })
})

/** messages 行夹具：键名取自 key-sets.md，值合成。 */
const MSG_ROW = {
  autoReply: 0, clickType: '', escrowAccount: '', evaluation: 0, from: 1,
  id: 7201, isRichMedia: 0, mType: 1, matchKnowledgeId: 0, matchType: 0,
  msg: '客户正文哨兵-CUSTOM-MARKER', sessionId: 13900139000, staffId: 6374289,
  staffName: '客服甲', status: 1, time: 1765345725, userId: 987654, userName: '客户乙',
}

describe('session messages：请求体、行级脱敏与正文警告', () => {
  it('默认 mTypes 显式发送；号码形态 sessionId 打码、userName 整值、msg 正文保留', async () => {
    const spy = stubJson({ code: 200, data: [MSG_ROW] })
    expect(await sessionCommand(['messages', '13900139000'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ sessionId: '13900139000', mTypes: '1,2,3,4,5,6,7,8' })
    expect(meta().endpoint).toBe('export.session.one.message')
    expect(meta().applied).toEqual({ session_id: '139****9000', mtypes: '1,2,3,4,5,6,7,8' })
    const rows = data() as Array<Record<string, unknown>>
    expect(rows[0]!.sessionId).toBe('139****9000')
    expect(rows[0]!.userName).toBe('<已脱敏>')
    expect(rows[0]!.msg).toBe('客户正文哨兵-CUSTOM-MARKER')
    expect(rows[0]!.time).toBe(1765345725)
    expect(meta().masked_columns).toContain('[].sessionId')
    expect(meta().masked_columns).toContain('[].userName')
    expect(meta().warnings).toEqual(['响应含会话正文（未脱敏），可能携带客户 PII'])
  })

  it('行内 userId 与 get 同口径：号码形态打码，非号码原样（同名字段不许两种策略）', async () => {
    stubJson({ code: 200, data: [{ ...MSG_ROW, userId: 13800138000 }] })
    expect(await sessionCommand(['messages', '13900139000'])).toBe(0)
    const rows = data() as Array<Record<string, unknown>>
    expect(rows[0]!.userId).toBe('138****8000')
    expect(meta().masked_columns).toContain('[].userId')

    out = ''; __resetBuckets()
    stubJson({ code: 200, data: [{ ...MSG_ROW, userId: 987654 }] })
    await sessionCommand(['messages', '13900139000'])
    expect((data() as Array<Record<string, unknown>>)[0]!.userId).toBe(987654)
  })

  it('--mtypes 自定义值透传；空数组（A 型 notFound）→ data:null', async () => {
    const spy = stubJson({ code: 200, data: [MSG_ROW] })
    await sessionCommand(['messages', 'x1', '--mtypes', '1,2'])
    expect(bodyOf(spy)).toEqual({ sessionId: 'x1', mTypes: '1,2' })

    out = ''
    stubJson({ code: 200, data: [] })
    expect(await sessionCommand(['messages', 'x2'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toBe('接口返回成功但无数据')
  })

  it('--mtypes 校验：全角逗号/尾逗号/四位项/超长/空串 → 退出 2 且错误不回显取值', async () => {
    const spy = stubJson({ code: 200, data: [MSG_ROW] })
    const bads = ['1，2', '1,', '1234', '1,' + '2,'.repeat(64), '', ' 1,2', '1,2 ']
    for (const bad of bads) {
      out = ''; err = ''
      expect(await sessionCommand(['messages', 'x3', '--mtypes', bad])).toBe(2)
      if (bad !== '') { // 空串无法被「包含」判定回显，只验退出码
        expect(out.includes(bad)).toBe(false)
        expect(err.includes(bad)).toBe(false)
      }
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it('--no-mask：正文与 PII 原样 + 恒警告 + NO_MASK_WARNING', async () => {
    stubJson({ code: 200, data: [MSG_ROW] })
    expect(await sessionCommand(['messages', 'x4', '--no-mask'])).toBe(0)
    const rows = data() as Array<Record<string, unknown>>
    expect(rows[0]!.sessionId).toBe(13900139000)
    expect(rows[0]!.userName).toBe('客户乙')
    expect(meta().masked).toBe(false)
    expect(meta().masked_columns).toEqual([])
    expect(meta().warnings).toContain('响应含会话正文（未脱敏），可能携带客户 PII')
    expect(meta().warnings).toContain('输出包含未脱敏的客户 PII；不要写入日志或对外报表')
  })
})
/** template 夹具：键名取自 key-sets.md，值合成；category 为 null 是实测形态。 */
function templatePayload(over: Record<string, unknown> = {}): unknown {
  return {
    code: 200,
    data: {
      templates: [{ id: 11, name: '默认模板', isDefault: 1, assignFields: ['a'] }],
      selectedTemplateId: 11,
      historyFieldValues: [{ fieldId: 7, fieldValue: '历史字段值哨兵', assignType: 1, fieldName: '字段甲' }],
      sessionInfo: { resolvedStatus: 0, category: null, remarks: '备注自由文本哨兵' },
      ...over,
    },
  }
}

describe('session template', () => {
  it('remarks/fieldValue 整值脱敏；category:null 与 templates 列表原样；请求体 {sessionId}', async () => {
    // template 注册表 envelope: C —— 载荷在 message 内 JSON
    const inner = templatePayload() as { data: unknown }
    const spy = stubJson({ code: 200, message: JSON.stringify(inner.data) })
    expect(await sessionCommand(['template', '15500001111'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ sessionId: '15500001111' })
    const d = data() as Record<string, unknown>
    const si = d.sessionInfo as Record<string, unknown>
    expect(si.remarks).toBe('<已脱敏>')
    expect(si.category).toBeNull()
    expect(d.templates).toEqual([{ id: 11, name: '默认模板', isDefault: 1, assignFields: ['a'] }])
    expect((d.historyFieldValues as Array<Record<string, unknown>>)[0]!.fieldValue).toBe('<已脱敏>')
    expect(meta().masked_columns).toEqual(['historyFieldValues[].fieldValue', 'sessionInfo.remarks'])
    expect(meta().applied).toEqual({ session_id: '155****1111' })
    expect(out.includes('历史字段值哨兵')).toBe(false)
    expect(out.includes('备注自由文本哨兵')).toBe(false)
  })

  it('空对象（C 型 notFound）→ data:null。C 型缺 message → 固定文案错误', async () => {
    stubJson({ code: 200, message: '{}' })
    expect(await sessionCommand(['template', 'x1'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)

    out = ''
    stubJson({ code: 200 })
    expect(await sessionCommand(['template', 'x2'])).toBe(1)
    expect(errorOf().kind).toBe('unknown') // C 型缺 message 由信封层归为 unknown（实测）
    // 钉稳定诊断正文，而不是 out.includes('message')——后者连 error.message 的键名都算命中
    expect(String(errorOf().message)).toContain('原始正文不回显')
  })
})

describe('session live', () => {
  it('请求体恒为 toGroup/toStaff/assignStaff=[-1]；-1 哨兵原样透传；28 键全在场零告警', async () => {
    // 全部 28 个已登记键都在场：少任何一个键时「零告警」判据仍成立，
    // 只有全键夹具才能让「已知键集漏登记」的变异变红（2026-12-15 评审）。
    const live = {
      ...Object.fromEntries([...LIVE_KNOWN].map((k, i) => [k, i % 2 === 0 ? -1 : i])),
      sessionCount: 5, queueCount: -1, averageWaitingTime: -1, type: 1,
    }
    const clean = JSON.parse(JSON.stringify(live)) as Record<string, unknown>
    expect(Object.keys(clean)).toHaveLength(LIVE_KNOWN.size)
    const spy = stubJson({ code: 200, message: JSON.stringify(clean) })
    expect(await sessionCommand(['live'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ toGroup: [-1], toStaff: [-1], assignStaff: [-1] })
    const d = data() as Record<string, unknown>
    expect(d.sessionCount).toBe(5)
    expect(d.queueCount).toBe(-1) // 响应侧 -1 = 无数据，原样透传由图例解释
    expect(d.averageWaitingTime).toBe(-1)
    expect(meta().applied).toEqual({ toGroup: [-1], toStaff: [-1], assignStaff: [-1] })
    expect(meta().mask_warnings).toEqual([])
    expect(meta().masked_columns).toEqual([])
    expect(meta().masked).toBe(true) // 开着但本端点无命中
  })

  it('空对象（C 型 notFound）→ data:null', async () => {
    stubJson({ code: 200, message: '{}' })
    expect(await sessionCommand(['live'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)
  })
})

describe('session categories', () => {
  const TREE = [
    { id: 1, name: '根一', children: [
      { id: 2, name: '子一', children: [
        { id: 3, name: '叶一', children: null },
      ] },
    ] },
    { id: 4, name: '根二', children: null },
  ]

  it('请求体 {type:1}；含 children:null 的三层树原样透传（不崩溃、不误告警）', async () => {
    const spy = stubJson({ code: 200, message: JSON.stringify(TREE) })
    expect(await sessionCommand(['categories'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ type: 1 })
    expect(data()).toEqual(TREE)
    expect(meta().applied).toEqual({ type: 1 })
    expect(meta().mask_warnings).toEqual([])
  })

  it('空树 [] → data:null（C 型 notFound）；12001 限频 → retry_after 保留', async () => {
    stubJson({ code: 200, message: '[]' })
    expect(await sessionCommand(['categories'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)

    out = ''
    __resetBuckets() // 清本地限频桶：本用例验的是上游 12001，不是客户端预限流
    stubJson({ code: 12001, message: '查询间隔小于一分钟' })
    await sessionCommand(['categories'])
    expect(errorOf().kind).toBe('rate_limit')
    expect(errorOf().code).toBe('12001')
    const ra = errorOf().retry_after as Record<string, unknown>
    expect(typeof ra.seconds).toBe('number')
  })
})

// 真库夹具与图例守卫共用同一份实现（tests/helpers/store-fixtures.ts）。
const seedGroupsDb = seedStaffGroupsDb

const defaultStorePath = (): string => join(home, '.qiyu', 'duckdb', 'qiyu.duckdb')
const QUEUE_EMPTY_OK = (): unknown => ({ code: 200, staffInfo: [] })

describe('session queue：数字 id 与选档', () => {
  it('数字 id → {groupId} 请求体、零开库、applied/resolved 齐备、无归属披露', async () => {
    const spy = stubJson(QUEUE_EMPTY_OK())
    expect(await sessionCommand(['queue', '483642104'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ groupId: 483642104 })
    expect(openCount.n).toBe(0) // 零开库（mock 在实际开库边界计数）
    expect(meta().applied).toEqual({ group_id: 483642104 })
    expect(meta().resolved).toEqual({
      entity: 'group', input: '483642104', id: '483642104', matched_by: ['id'], source: 'id',
    })
    expect(meta().warning).toBeUndefined() // 数字路径 pathSource 未定义 → 不披露
    expect(data()).toEqual([])
    expect(meta().not_found).toBeUndefined() // 空数组 = 无人在线，正常态
  })

  it('0/负数 → 退出 2、零开库零 fetch；--db/--backend 接受但数字路径无效', async () => {
    const spy = stubJson(QUEUE_EMPTY_OK())
    expect(await sessionCommand(['queue', '0'])).toBe(2)
    expect(await sessionCommand(['queue', '-5'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(openCount.n).toBe(0)
    // --db 被接受（queue 的组名解析要用它），数字路径零开库
    expect(await sessionCommand(['queue', '483642104', '--db', join(home, 'never.duckdb')])).toBe(0)
    expect(openCount.n).toBe(0)
  })

  it('--help 点破数字路径不读库', async () => {
    out = ''
    expect(await sessionCommand(['queue', '--help'])).toBe(0)
    expect(out).toContain('数字')
    expect(out).toContain('不读')
  })
})

describe('session queue：组名解析（开库正控 + 归属披露）', () => {
  it('组名 → 建库→解析→发请求完整正控；开库 ≥1；归属披露在场', async () => {
    await seedGroupsDb(defaultStorePath(), [{ id: 777, name: '售后/一线' }])
    const spy = stubJson(QUEUE_EMPTY_OK())
    expect(await sessionCommand(['queue', '售后/一线'])).toBe(0)
    expect(openCount.n).toBeGreaterThanOrEqual(1)
    expect(bodyOf(spy)).toEqual({ groupId: 777 })
    expect(meta().applied).toEqual({ group_id: 777 })
    const resolved = meta().resolved as Record<string, unknown>
    expect(resolved.id).toBe('777')
    expect(resolved.entity).toBe('group')
    // 环境凭证在效（k-test/s-test）→ 归属不可确认，披露句在场
    expect(String(meta().warning)).toContain('快照归属无法确认')
  })

  it('找不到组 → 退出 2 且不回显输入值；重名 → ambiguous + candidates（库实体可回显）', async () => {
    await seedGroupsDb(defaultStorePath(), [
      { id: 801, name: 'A/一线' },
      { id: 802, name: 'B/一线' },
    ])
    const spy = stubJson(QUEUE_EMPTY_OK())
    out = ''; err = ''
    expect(await sessionCommand(['queue', '不存在的组哨兵-XYZ'])).toBe(2)
    expect(out.includes('不存在的组哨兵-XYZ')).toBe(false)
    expect(err.includes('不存在的组哨兵-XYZ')).toBe(false)
    // stderr 诊断不能因为加了失败捕获就消失（CodeRabbit 二轮 scoped 复评）：
    // usageFail 原本会写 stderr，重放必须一模一样。
    expect(err).toContain('不回显输入值')

    out = ''; err = ''
    __resetBuckets()
    expect(await sessionCommand(['queue', '一线'])).toBe(1)
    expect(errorOf().kind).toBe('ambiguous')
    const cands = errorOf().candidates as Array<Record<string, unknown>>
    expect(cands.length).toBe(2)
    expect(String(errorOf().message)).not.toContain('一线') // 输入不回显；candidates 是库实体
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('session queue：多义空形与容器', () => {
  it('staffInfo:[]（notFound:false）→ data:[] 正常；message 内 []（notFound:true）→ 固定错误', async () => {
    stubJson(QUEUE_EMPTY_OK())
    expect(await sessionCommand(['queue', '483642104'])).toBe(0)
    expect(data()).toEqual([])
    expect(meta().not_found).toBeUndefined()

    out = ''; err = ''
    __resetBuckets()
    stubJson({ code: 200, message: '[]' })
    await sessionCommand(['queue', '483642104'])
    expect(errorOf().kind).toBe('internal')
    expect(out.includes('无人在线')).toBe(false) // 不得误报为无人在线
    expect(String(errorOf().message)).toContain('正文')
  })

  it('staffInfo 非数组 → 固定错误', async () => {
    __resetBuckets()
    stubJson({ code: 200, staffInfo: 'not-an-array' })
    await sessionCommand(['queue', '483642104'])
    expect(errorOf().kind).toBe('internal')
    expect(out.includes('not-an-array')).toBe(false)
  })
})

/** evaluation 合成载荷（键集取自 private 证据 07 的结构，值全部合成）。 */
const EVAL_PAYLOAD = (): unknown => ({
  list: [{ name: '满意', value: 1, commentRequired: 0, tagRequired: 0, tagList: [] }],
  messageInvite: '邀请评价话术占位', note: '评价说明占位', title: '满意度评价', type: 1,
})

describe('session evaluation：--from-type 与 A 型空载荷', () => {
  it('未带 --from-type 仍显式发送 WEB；applied.from_type=WEB；零开库', async () => {
    const spy = stubJson({ code: 200, data: EVAL_PAYLOAD() })
    expect(await sessionCommand(['evaluation'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ fromType: 'WEB' }) // 缺参→14500，故默认值必须显式发
    expect(meta().applied).toEqual({ from_type: 'WEB' })
    expect(openCount.n).toBe(0)
    expect((data() as Record<string, unknown>).list).toBeInstanceOf(Array)
    expect(meta().masked_columns).toEqual([])
    expect(meta().mask_warnings).toEqual([])
  })

  it('--from-type 原样透传：不改写大小写、不裁剪', async () => {
    const spy = stubJson({ code: 200, data: EVAL_PAYLOAD() })
    expect(await sessionCommand(['evaluation', '--from-type', 'mobile'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ fromType: 'mobile' })
    expect(meta().applied).toEqual({ from_type: 'mobile' })
  })

  it('空白/控制字符/空串/超长 → 退出 2、零 fetch、不回显取值', async () => {
    const spy = stubJson({ code: 200, data: EVAL_PAYLOAD() })
    const long = '渠道哨兵'.repeat(9) // 36 字符 > 32
    const bad = [' ', '\tWEB', String.fromCharCode(27) + 'WEB', '', '  ', long]
    for (const v of bad) {
      __resetBuckets()
      out = ''; err = ''
      expect(await sessionCommand(['evaluation', '--from-type', v])).toBe(2)
      // 报错必须点名参数名（不是「未知子命令」那种蒙对）
      expect(out.includes('--from-type') || err.includes('--from-type')).toBe(true)
      expect(out.includes(long) || err.includes(long)).toBe(false)
      expect(out.includes('WEB') || err.includes('WEB')).toBe(false)
    }
    expect(spy).not.toHaveBeenCalled()
    expect(openCount.n).toBe(0)
  })

  it('data:{}（A 型 notFound）→ data:null + not_found + warning', async () => {
    stubJson({ code: 200, data: {} })
    expect(await sessionCommand(['evaluation'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(String(meta().warning)).toContain('无数据')
  })

  it('未登记键 → mask_warnings 恰一条（键名可回显，值不可）', async () => {
    stubJson({ code: 200, data: { ...EVAL_PAYLOAD() as object, newContactField: '13800008000' } })
    expect(await sessionCommand(['evaluation'])).toBe(0)
    const w = meta().mask_warnings as string[]
    expect(w.length).toBe(1)
    expect(String(w[0])).toContain('newContactField')
    expect(String(w[0])).not.toContain('13800008000') // 告警只点名键，不回显值
    expect(JSON.stringify(data()).includes('13800008000')).toBe(true) // 未登记键不脱敏，只告警
  })

  it('14500 → 固定文案、正文标记不出现、kind/code 钉住', async () => {
    stubJson({ code: 14500, message: 'Internal Error, retry later' })
    expect(await sessionCommand(['evaluation'])).toBe(1)
    expect(errorOf().kind).toBe('internal')
    expect(errorOf().code).toBe('14500')
    // §4.2 规则 3：internal 属于不可信分类 → 共用中性句（此前 internal+数字 code 被
    // 误归因为「上游参数/处理失败」，第二轮评审 P2-2）。
    expect(String(errorOf().message)).toContain('原始正文不回显')
    expect(String(errorOf().message)).not.toContain('参数/处理失败')
    expect(out.includes('retry later') || err.includes('retry later')).toBe(false)
  })

  it('多余位置参数 → 退出 2 且不回显取值', async () => {
    const spy = stubJson({ code: 200, data: EVAL_PAYLOAD() })
    out = ''; err = ''
    expect(await sessionCommand(['evaluation', '会话哨兵-XYZ'])).toBe(2)
    expect(out.includes('位置参数') || err.includes('位置参数')).toBe(true)
    expect(out.includes('会话哨兵-XYZ') || err.includes('会话哨兵-XYZ')).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it('图例点破：服务端不做枚举校验、applied.from_type 只表请求值', async () => {
    stubJson({ code: 200, data: EVAL_PAYLOAD() })
    expect(await sessionCommand(['evaluation'])).toBe(0)
    const notes = meta().field_notes as Record<string, string>
    expect(JSON.stringify(notes)).toContain('不做枚举校验')
    expect(JSON.stringify(notes)).toContain('只表请求值')
  })
})

describe('session 各叶级 --help（集成面）', () => {
  it('六条零开库命令的 --help 都点破 --db/--backend 不适用；退出 0 且零 fetch', async () => {
    const spy = stubJson({ code: 200, data: {} })
    for (const cmd of ['get', 'messages', 'template', 'live', 'categories', 'evaluation']) {
      out = ''
      expect(await sessionCommand([cmd, '--help']), cmd).toBe(0)
      expect(out, cmd).toContain('qiyu session')
      expect(out, `${cmd} 的帮助必须点破 --db/--backend 被叶级拒绝`).toContain('--db/--backend 不适用')
    }
    expect(spy).not.toHaveBeenCalled()
    expect(openCount.n).toBe(0)
  })

  it('queue 的 --help 点破组名解析要开库、数字 id 路径零开库', async () => {
    out = ''
    expect(await sessionCommand(['queue', '--help'])).toBe(0)
    expect(out).toContain('组名解析会打开本地库')
    expect(out).toContain('数字 id 不读本地库')
  })
})

// 2026-12-10 评审（CodeRabbit）修复的回归面：每条对应一个能变红的注入点。
describe('评审修复：校验分槽位、非常规载体、组级帮助', () => {
  it('session-id 的 Unicode 空白（NBSP/U+3000/U+2028）一律拒发、零 fetch', async () => {
    const spy = stubJson(getPayload())
    for (const ws of [' ', '　', ' ', ' ', ' ']) {
      expect(await sessionCommand(['get', '13800138000' + ws]), `NBSP=${ws}`).toBe(2)
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it('专用电话/自由文本字段收到数值或对象载体 → 整值遮盖，绝不原样透出', async () => {
    stubJson(getPayload({
      userPhone: 13800138000,
      customFiled: [{ id: 1, name: '字段名', value: 123456 }, { id: 2, name: '对象', value: { a: 1 } }],
    }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    const d = data() as Record<string, unknown>
    expect(d.userPhone).toBe('<已脱敏>')
    const cf = d.customFiled as Array<Record<string, unknown>>
    expect(cf[0]!.value).toBe('<已脱敏>')
    expect(cf[1]!.value).toBe('<已脱敏>')
    const cols = meta().masked_columns as string[]
    expect(cols).toContain('userPhone')
    expect(cols).toContain('customFiled[].value')
    expect(JSON.stringify(d).includes('123456')).toBe(false)
  })

  it('queue 组名允许内部空格；--db 路径允许空格（两条此前都按字符一刀切误拒）', async () => {
    await seedGroupsDb(defaultStorePath(), [{ id: 778, name: '售后 一线' }])
    const spy = stubJson(QUEUE_EMPTY_OK())
    expect(await sessionCommand(['queue', '售后 一线'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ groupId: 778 })

    __resetBuckets()
    const db = join(home, 'team data', 'q.duckdb')
    await seedStaffGroupsDb(db, [{ id: 779, name: '空间组' }])
    const spy2 = stubJson(QUEUE_EMPTY_OK())
    expect(await sessionCommand(['queue', '空间组', '--db', db])).toBe(0)
    expect(bodyOf(spy2)).toEqual({ groupId: 779 })
  })

  it('未知子命令与组级帮助的额外参数：退出 2 且不回显 token', async () => {
    out = ''; err = ''
    expect(await sessionCommand(['customer-13800138000'])).toBe(2)
    expect(out + err).not.toContain('customer-13800138000')
    expect(out + err).toContain('可用子命令')

    out = ''; err = ''
    expect(await sessionCommand(['--help', '--zzz-sentinel'])).toBe(2)
    expect(out + err).not.toContain('zzz-sentinel')
    out = ''
    expect(await sessionCommand(['--help'])).toBe(0) // 裸 --help 仍是帮助
  })
})

// 2026-12-10 第二轮评审（claude 评审员）修复面：存储错误重渲、数值回显、
// 载具对称、customFiled 行键守卫、不可见字符。
describe('评审第二轮：queue 存储错误重渲（§4.2 规则 2 v4）', () => {
  it('库文件不存在 → kind 保留、路径与底层原文不回显（stdout 与 stderr 都扫）', async () => {
    const db = join(home, '不存在的哨兵库.duckdb')
    const spy = stubJson({ code: 200, staffInfo: [] })
    out = ''; err = ''
    expect(await sessionCommand(['queue', '某组', '--db', db])).toBe(1)
    expect(errorOf().kind).toBe('store_not_initialized') // 保留分类
    expect(String(errorOf().message)).toContain('存储后端不可用')
    // scoped 复评 N1：本地 code 保留（此前被上游码白名单降级成 unknown），hint 给可执行出口
    expect(errorOf().code).toBe('store_not_initialized')
    expect(String(errorOf().hint)).toContain('qiyu store status')
    const all = out + err
    expect(all.includes('不存在的哨兵库')).toBe(false) // 路径不回显
    expect(all.includes('数据库文件不存在')).toBe(false) // 底层模板也不直出
    expect(spy).not.toHaveBeenCalled()
  })

  it('queue 数字 id 越界（0/负数）→ 报错不再回显取值', async () => {
    out = ''; err = ''
    expect(await sessionCommand(['queue', '0'])).toBe(2)
    expect(out + err).toContain('必须是正整数')
    expect(out + err).not.toContain('收到 0')
    out = ''; err = ''
    expect(await sessionCommand(['queue', '-5'])).toBe(2)
    expect(out + err).not.toContain('收到 -5')
  })

  it('纯空白组名 → 退出 2、零开库零 fetch', async () => {
    const spy = stubJson({ code: 200, staffInfo: [] })
    out = ''; err = ''
    expect(await sessionCommand(['queue', '   '])).toBe(2)
    expect(out + err).toContain('组名不能为空白')
    expect(openCount.n).toBe(0)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('评审第二轮：脱敏载具对称与守卫补齐', () => {
  it('userPhone 座机形态（非标准号码）→ 整值遮盖（命令级红测，变异回 id 规则必红）', async () => {
    stubJson(getPayload({ userPhone: '010-6800-1188' }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    expect((data() as Record<string, unknown>).userPhone).toBe('<已脱敏>')
  })

  it('customFiled 行内未登记键 → 告警（该分支不经过通用守卫，必须自己说）', async () => {
    stubJson(getPayload({ customFiled: [
      { id: 1, name: '字段名', value: '字段值', newRowPii: '13800008000' },
    ] }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    expect(meta().mask_warnings).toEqual([
      '响应出现未登记键 newRowPii（未脱敏，可能含 PII）',
    ])
    const row = (data() as { customFiled: Array<Record<string, unknown>> }).customFiled[0]!
    expect(row.newRowPii).toBe('13800008000') // 未登记键不脱敏，但说出来
  })

  it('空敏感词数组不算「实际改写」：masked_columns 不计入', async () => {
    stubJson(getPayload({ agentSensitiveWords: [], customerSensitiveWords: [] }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    const cols = meta().masked_columns as string[]
    expect(cols).not.toContain('agentSensitiveWords[]')
    expect(cols).not.toContain('customerSensitiveWords[]')
  })

  it('id 规则收到对象/布尔载体 → 整值遮盖（与 full 系对称，不原样透传）', async () => {
    stubJson(getPayload({ relatedId: { nested: 1 } as unknown as number }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    expect((data() as Record<string, unknown>).relatedId).toBe('<已脱敏>')
  })

  it('零宽字符（U+200B 等 Cf 系）与 NBSP 同族拒发', async () => {
    const spy = stubJson(getPayload())
    for (const bad of ['13800138000​', '13800138000‎', '13800138000﻿']) {
      expect(await sessionCommand(['get', bad])).toBe(2)
    }
    expect(spy).not.toHaveBeenCalled()
  })
})

// scoped 复评（N1/N2/N4/N5）新增回归面。
describe('评审第三轮：本地存储链重渲的完整性与诊断口径', () => {
  it('644 无凭证配置的权限告警在捕获区内静默（否则 stderr 与「路径不回显」互相打脸）', async () => {
    // POSIX 权限位夹具：Windows 上 chmod 不设 owner/group/other，配置权限走 NTFS ACL
    // 三态（core/config.ts 的 win32 分支），这条端到端接线只在 POSIX 成立。
    if (process.platform === 'win32') return
    const cfgDir = join(home, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true })
    const cfgPath = join(cfgDir, 'config.json')
    // 无凭证的 644 配置：走「权限告警」分支（有凭证时是拒绝分支、不触发 onWarn）。
    // 告警经 store/config.ts 的 onWarn 直写 stderr，捕获区内必须静默——否则会出现
    // 「stdout 说路径不回显、stderr 打印绝对配置路径」的同调用两套说法（复评 N2）。
    writeFileSync(cfgPath, JSON.stringify({ profiles: { default: { store: { path: join(home, '缺库', 'x.duckdb') } } } }), { mode: 0o644 })
    chmodSync(cfgPath, 0o644)
    out = ''; err = ''
    expect(await sessionCommand(['queue', '某组'])).toBe(1)
    // 权限告警在解析阶段先发生，随后缺库失败被重渲为存储链固定文案。
    expect(errorOf().kind).toBe('store_not_initialized')
    expect(String(errorOf().message)).toContain('存储后端不可用')
    expect(err.includes('.config/qiyu')).toBe(false)
    expect(err.includes(cfgPath)).toBe(false)
  })

  it('config_insecure（含凭证 644）：归因到权限而非「库里不可用」，hint 给 chmod', async () => {
    // 同上：644 夹具只在 POSIX 成立；Windows 的 icacls 分支由 storeChainErrorText 单测覆盖。
    if (process.platform === 'win32') return
    const cfgDir = join(home, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true })
    const cfgPath = join(cfgDir, 'config.json')
    writeFileSync(cfgPath, JSON.stringify({ profiles: { default: { credentials: { appKey: 'k-file', appSecret: 's-file' } } } }), { mode: 0o644 })
    chmodSync(cfgPath, 0o644)
    out = ''; err = ''
    expect(await sessionCommand(['queue', '某组'])).toBe(1)
    expect(errorOf().kind).toBe('config_insecure')
    expect(String(errorOf().message)).toContain('配置文件权限配置不安全')
    expect(String(errorOf().message)).not.toContain('过宽')
    const hint = String(errorOf().hint)
    expect(hint).toContain('chmod 600')
    expect(hint).toContain('无读取权限') // unreadable 方向相反的情形也要有出路
    expect(err.includes(cfgPath)).toBe(false)
  })

  it('storeChainErrorText 的平台分支：win32 给 icacls、POSIX 给 chmod（非 Windows 也能测到）', () => {
    const win = storeChainErrorText('config_insecure', 'win32')
    expect(String(win.hint)).toContain('icacls')
    expect(String(win.hint)).not.toContain('chmod')
    const posix = storeChainErrorText('config_insecure', 'linux')
    expect(String(posix.hint)).toContain('chmod 600')
    expect(String(posix.hint)).toContain('无读取权限')
  })

  it('storeChainErrorText 的 `qiyu store init` 提及同样带「本次 --db/档位」限定（recheck28 delta3 P3-2）', () => {
    // 路径被脱敏的固定文案里没法渲染真实命令，但必须点明两个命令都带本次的 --db/档位 ——
    // 只给 store status 加限定、store init 裸着，Agent 逐字执行会落到默认库/默认档。
    expect(String(storeChainErrorText('store_not_initialized').hint))
      .toContain('`qiyu store init`（同样带上本次 --db/档位')
    expect(String(storeChainErrorText('other').hint))
      .toContain('`qiyu store init`（同样带本次 --db/档位）')
  })

  it('customFiled[].value 为空数组：嵌套判据同样按值相等，不计入 masked_columns', async () => {
    stubJson(getPayload({ customFiled: [{ id: 1, name: '字段名', value: [] as unknown as string }] }))
    expect(await sessionCommand(['get', '13800138000'])).toBe(0)
    expect(meta().masked_columns).not.toContain('customFiled[].value')
  })

  it('--db 含零宽字符：报错改说「控制或不可见格式字符」（查控制字符查不到）', async () => {
    out = ''; err = ''
    expect(await sessionCommand(['queue', '某组', '--db', '/tmp/x​.duckdb'])).toBe(2)
    expect(out + err).toContain('不可见格式字符')
  })
})

// 自查（2026-12-11）：捕获区的静默承诺只服务于「失败重渲/重放」路径。组名解析**成功**
// 时区内缓冲的权限告警必须补发——否则同一本地状态（644 配置）在 `resolve --name` 下
// 警告、在 `session queue` 下静默丢失，属于「同一契约两条出口」。失败路径仍保持静默
// （上一条 store_not_initialized 用例钉着），两个方向互为对照。
describe('自查第五轮：捕获区成功结束时的诊断补发', () => {
  it('组名解析成功：644 配置的权限告警补发到 stderr（不再静默丢失）', async () => {
    // Windows 上 POSIX 权限位不成立：配置权限走 NTFS ACL 三态（src/core/config.ts 的
    // win32 分支），告警文案是「Windows ACL 不处于受信状态」或干脆不警告——本用例钉的
    // 是 POSIX 权限告警的端到端接线。补发机制本身由 tests/core/stderr-notice.test.ts
    // 跨平台钉住（CodeRabbit 首轮 major）。
    if (process.platform === 'win32') return
    const cfgDir = join(home, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true })
    const cfgPath = join(cfgDir, 'config.json')
    // 无凭证的 644 配置走「权限告警」分支；凭证来自环境变量（beforeEach 的哨兵值）。
    writeFileSync(cfgPath, JSON.stringify({ profiles: {} }), { mode: 0o644 })
    chmodSync(cfgPath, 0o644)
    const dbPath = join(home, 'seeded.duckdb')
    await seedStaffGroupsDb(dbPath, [{ id: 11, name: '某组' }])
    stubJson({ code: 200, data: [] })
    out = ''; err = ''
    expect(await sessionCommand(['queue', '某组', '--db', dbPath])).toBe(0)
    expect(parsed().ok).toBe(true)
    // 成功路径没有「路径不回显」的声明，告警保留原文（含路径）才有可执行性。
    expect(err).toContain('权限过宽')
    expect(err).toContain(cfgPath)
  })
})

describe('评审第四轮：config_insecure 平台化（win32 分支在 POSIX 上伪造验证）', () => {
  it('伪造 win32：hint 给 icacls、不出现 chmod', async () => {
    const orig = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const cfgDir = join(home, '.config', 'qiyu')
      mkdirSync(cfgDir, { recursive: true })
      const cfgPath = join(cfgDir, 'config.json')
      writeFileSync(cfgPath, JSON.stringify({ profiles: { default: { credentials: { appKey: 'k-file', appSecret: 's-file' } } } }), { mode: 0o644 })
      chmodSync(cfgPath, 0o644)
      out = ''; err = ''
      await sessionCommand(['queue', '某组'])
      // win32 上 POSIX 位检查不成立，配置未必判 insecure —— 本用例只钉「若给出
      // config_insecure 重渲，文案必须走 icacls 分支」。判 insecure 与否交给真机 CI。
      if (errorOf().kind === 'config_insecure') {
        expect(String(errorOf().hint)).toContain('icacls')
        expect(String(errorOf().hint)).not.toContain('chmod')
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: orig, configurable: true })
    }
  })
})
