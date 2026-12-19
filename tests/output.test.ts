import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from './helpers/capture.js'
import { ok, fail, usageFail, failFromTagged, describeArgs, sanitizeControlChars, setSkillWarning, setPretty, captureFailures, sanitizeDeepForOutput } from '../src/output.js'
import { stderrDiagnostic } from '../src/core/stderr-notice.js'
import { ERROR_KINDS } from '../src/core/errors.js'

let out: string
// ⚠️ 用法错误现在**双通道**（stderr 给人、stdout 给 Agent），所以 err 也要捕获。
let err: string
beforeEach(() => {
  out = ''; err = ''
  captureSinks((s) => { out += s }, (s) => { err += s })
})
afterEach(() => vi.restoreAllMocks())

describe('sanitizeControlChars —— 不受信文本不得注入终端控制序列', () => {
  it('替换 C0/C1 控制字符但保留 Tab', () => {
    expect(sanitizeControlChars('a\u001b]0;pwned\u0007\t\nb')).toBe('a·]0;pwned·\t·b')
  })

  it('usageFail 在出口净化 message 与 hint（security S4：不是靠每个调用点自觉）', () => {
    // 实测缺口：`query --table "nosuch\033]0;OWNED\007"` 走了净化、而同一文件的
    // `未知参数：…` / `--help` 多余参数路径没走 —— 逐调用点补会漏。
    out = ''; err = ''
    usageFail('未知参数：--bogus\u001b[2J', '提示：\u001b]0;OWNED\u0007')
    expect(err).not.toContain('\u001b')
    expect(err).toContain('未知参数：--bogus·[2J')
    const parsed = JSON.parse(out)
    expect(parsed.error.message).not.toContain('\u001b')
    expect(parsed.error.hint).not.toContain('\u001b')

    // 多行 message 的换行结构必须保住（净化是逐行做的，不是整串抹掉 \n）
    out = ''; err = ''
    usageFail('第一行\n第二行')
    expect(err).toBe('第一行\n第二行\n')
    expect(JSON.parse(out).error.message).toBe('第一行\n第二行')
  })
})

describe('成功输出', () => {
  it('形态为 {ok:true,data,meta}，且 stdout 是纯 JSON', () => {
    // ⚠️ data 与 meta 用**不同**的夹具（2026-10-07 修）：此前两者都是 `{ rows: 1 }`，
    // 于是把它们写反（`data: meta`）或一个槽位覆盖另一个，本条照样全绿。
    const code = ok({ rows: 1 }, { rows: 2 })
    const parsed = JSON.parse(out)
    expect(parsed.ok).toBe(true)
    expect(parsed.data, 'data 承载第一个实参').toEqual({ rows: 1 })
    expect(parsed.meta, 'meta 承载第二个实参，不能与 data 混').toEqual({ rows: 2 })
    expect(code).toBe(0)  // 字面量，不写 EXIT.OK —— 契约是数字（见 ㉙）
  })

  it('未提供 meta 时不输出该键', () => {
    ok({ a: 1 })
    expect(JSON.parse(out)).not.toHaveProperty('meta')
  })

  it('data 为 undefined 时仍输出 data:null，而不是丢掉整个键', () => {
    // ⚠️ 实测 robot.transfer.config 返回空壳 {code:200}，它的 payload 是 undefined。
    // 若 ok() 直接写 { ok:true, data }，JSON.stringify 会丢掉值为 undefined 的键，
    // 产出 {"ok":true} —— Agent 无法区分"这个接口没有载荷"与"解析出错"。
    // 设计稿 §9.1 的成功形态是 {ok, data, meta}；`data` 恒在，`meta` 是条件键
    // （见上一条「未提供 meta 时不输出该键」）。
    ok(undefined, { endpoint: 'robot.transfer.config' })
    const parsed = JSON.parse(out)
    expect(parsed).toHaveProperty('data')
    expect(parsed.data).toBeNull()
  })

  it('不带 meta 时 data 为 undefined 同样输出 data:null', () => {
    // ⚠️ `ok()` 有两个分支：带 meta 与不带 meta（两个**独立**的对象字面量）。
    // 上一条只覆盖了带 meta 的那支 —— 变异测试确认：把不带 meta 那支改回
    // `{ ok:true, data }`，上一条照样通过。两支必须各钉一条。
    ok(undefined)
    const parsed = JSON.parse(out)
    expect(parsed).toHaveProperty('data')
    expect(parsed.data).toBeNull()
    expect(parsed).not.toHaveProperty('meta')
  })

  it('data 为 0 / false / 空串时保持原值，不被 ?? 吞掉', () => {
    // 反向：`data ?? null` 只应在 null/undefined 上触发。
    // 若误写成 `data || null`，这三个合法的假值会被改成 null。
    for (const v of [0, false, '']) {
      out = ''
      ok(v)
      expect(JSON.parse(out).data, String(v)).toBe(v)
    }
  })

  it('三个诊断载体（warnings / warning / mask_warnings）里的 <连接串> 都附替换契约，且不触碰 data', () => {
    // 2026-12-04 终审 P2：载体有三个键，只处理 warnings 会让 resolve 的 not_found
    // （单数）与 query 的脱敏诊断（mask_warnings）漏掉契约。
    const NOTE = '真实的数据库连接串'
    const cmd = "qiyu db tables --db '<连接串>'"
    ok({ rows: [{ hint: cmd }] }, {
      warnings: [cmd],
      warning: "qiyu sync run --db '<连接串>'",
      mask_warnings: ["qiyu db describe sessions --db '<连接串>'"],
    })
    const parsed = JSON.parse(out)
    expect(parsed.meta.warnings[0]).toContain(NOTE)
    expect(parsed.meta.warning).toContain(NOTE)
    expect(parsed.meta.mask_warnings[0]).toContain(NOTE)
    // data 是库内容：同样的字面量出现在 rows 里也绝不能改写
    expect(parsed.data.rows[0].hint).toBe(cmd)
    // 幂等：再走一遍 fail() 不会双追加
    out = ''
    fail({ code: 'usage', kind: 'usage', retryable: false, message: 'x', hint: cmd })
    const once = (JSON.parse(out) as { error: { hint: string } }).error.hint
    expect(once.split(NOTE).length - 1, '契约说明只出现一次').toBe(1)
  })
})

describe('失败输出', () => {
  it('形态为 {ok:false,error}，退出码按 kind 映射', () => {
    const code = fail({ code: '14009', kind: 'rate_limit', retryable: true, message: '太快' })
    const parsed = JSON.parse(out)
    expect(parsed.ok).toBe(false)
    expect(parsed.error.code).toBe('14009')
    expect(code).toBe(1)
  })

  it('mayHaveApplied 序列化为 error.may_have_applied: true；不给/false 都不出键（CodeRabbit 问句的可执行答案）', () => {
    // fail() 是唯一的错误信封出口：调用方传驼峰 `mayHaveApplied`，出参必须落成下划线
    // `may_have_applied`（output.ts:707）。序列化丢了它，Agent 只剩 retryable:true 可看 ——
    // 正是 2026-12-17 审计里最贵的那条路径（危险写重发 = 二次执行）。
    const code = fail({ code: '14500', kind: 'internal', retryable: true, message: 'x', mayHaveApplied: true })
    const e = JSON.parse(out).error
    expect(e.may_have_applied, 'true 必须落成下划线键').toBe(true)
    expect(code, 'internal 走默认业务退出码').toBe(1)
    // 不给 → 键整个不出现（二值协议：缺席 = 与请求执行无关，不能输出 false 冒充真话）。
    out = ''
    fail({ code: '14009', kind: 'rate_limit', retryable: true, message: 'x' })
    expect(JSON.parse(out).error).not.toHaveProperty('may_have_applied')
    // 只认 true：falsy 值不输出（与 ErrorInput.mayHaveApplied?: true 的类型声明一致）。
    out = ''
    fail({ code: '14500', kind: 'internal', retryable: true, message: 'x', mayHaveApplied: undefined })
    expect(JSON.parse(out).error).not.toHaveProperty('may_have_applied')
  })

  it('危险操作未确认时退出码为 4，并携带确认所需字段', () => {
    // ⚠️ 调用方只给 confirmRequired 一个字段。原先这里传了 confirmArg/risk 并加
    // `as never` 绕过类型检查 —— 那两个键 ErrorInput 根本不认，fail() 也从不读，
    // 传了等于没传，还掩盖了"它们其实是硬编码"这个事实。
    const code = fail({
      code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
      message: '需要确认', confirmRequired: true, target: 'message.send',
    })
    const parsed = JSON.parse(out)
    expect(code).toBe(4)
    expect(parsed.error.confirm_required).toBe(true)
    expect(parsed.error.confirm_arg).toBe('--yes')
    expect(parsed.error.risk).toBe('irreversible')
    expect(parsed.error.target).toBe('message.send')
    // 门禁错误必须是"不可重试" —— 让 Agent 重试一个需要人类确认的操作，
    // 只会让它把同一个错误再撞一遍。
    expect(parsed.error.retryable).toBe(false)
  })

  it('ambiguous 错误透传 candidates（歧义候选是 Agent 契约），并逐层净化字符串', () => {
    // 候选是**库内数据**（人名/组名由外部同步写入）：控制字符可能出现在任意一层
    // （这里是 `groups[].name`）。只净化顶层会留下第二层注入面。
    const code = fail({
      code: 'ambiguous', kind: 'ambiguous', retryable: false, message: '多个候选',
      candidates: [
        { id: '1', realname: '张\u001b[2J三', groups: [{ id: '9', name: '组\u0007A' }] },
        { id: '2', realname: '张三', groups: [] },
      ],
    })
    const parsed = JSON.parse(out)
    expect(code).toBe(1)
    expect(parsed.error.candidates).toHaveLength(2)
    expect(parsed.error.candidates[0].realname).toBe('张·[2J三')
    expect(parsed.error.candidates[0].groups[0].name).toBe('组·A')
    expect(parsed.error.candidates[1]).toEqual({ id: '2', realname: '张三', groups: [] })
    // 没给 candidates 的错误不得凭空多出这个键（否则 Agent 会在非歧义分支读到空数组）
    out = ''
    fail({ code: 'param', kind: 'param', retryable: false, message: 'x' })
    expect(JSON.parse(out).error).not.toHaveProperty('candidates')
  })

  it('preview（写族确认门禁的预发送体）随错误透传并逐层净化，不给定键', async () => {
    // preview 含 comment 原文与附件 JSON —— comment 是用户输入、可能带控制字符，必须净化。
    const code = fail({
      code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
      message: '危险操作需要确认',
      confirmRequired: true, target: 'ticket.reply',
      preview: { ticketId: 42, staffId: 7, comment: '催！\u001b[2J单', attachments: [{ name: 'a\u0007.txt' }] },
    })
    const parsed = JSON.parse(out)
    expect(code).toBe(4)
    expect(parsed.error.preview).toEqual(
      { ticketId: 42, staffId: 7, comment: '催！·[2J单', attachments: [{ name: 'a·.txt' }] })
    // 键也净化：--custom-fields 这类用户 JSON 的对象键可以带控制字符（JSON.parse 不拒绝）。
    out = ''
    fail({
      code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
      message: 'x', confirmRequired: true, target: 't',
      preview: { customFields: [{ '坏\u0007键': 1 }] },
    })
    const kf = (JSON.parse(out).error.preview as { customFields: Array<Record<string, unknown>> })
      .customFields[0]!
    expect(Object.keys(kf)).toEqual(['坏·键'])
    // preview 不能被误发到成功信封：成功路径没有它。
    out = ''
    fail({ code: 'param', kind: 'usage', retryable: false, message: 'x' })
    expect(JSON.parse(out).error).not.toHaveProperty('preview')
  })

  it('写族确认信封：snapshot/changes 逐层净化，snapshot_hash/snapshot_file 透传，普通错误不带这四键', () => {
    // snapshot 是服务端返回的原始载荷（可能带 C1 控制字符——JSON.stringify 默认不转义
    // U+007F–U+009F），changes 的 from/to 是用户输入。两处都必须按 fail() 的净化口径走。
    const code = fail({
      code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
      message: '危险操作需要确认',
      confirmRequired: true, target: 'kb.delete',
      snapshot: { a: 'x\u0085y', '坏\u0007键': [{ b: '\u009b31m' }] },
      changes: { name: { from: '旧\u0007名', to: '新名', changed: true } },
      snapshotHash: 'ab'.repeat(32),
      snapshotFile: '/tmp/kb-1.json',
    })
    expect(code).toBe(4)
    const parsed = JSON.parse(out)
    expect(parsed.error.snapshot).toEqual({ a: 'x·y', '坏·键': [{ b: '·31m' }] })
    expect(parsed.error.changes).toEqual({ name: { from: '旧·名', to: '新名', changed: true } })
    expect(parsed.error.snapshot_hash).toBe('ab'.repeat(32))
    expect(parsed.error.snapshot_file).toBe('/tmp/kb-1.json')

    // 普通错误不得凭空多出这四个键（Agent 会据此等一个不存在的确认/快照）
    out = ''
    fail({ code: 'param', kind: 'usage', retryable: false, message: 'x' })
    const plain = JSON.parse(out).error
    expect(plain).not.toHaveProperty('snapshot')
    expect(plain).not.toHaveProperty('changes')
    expect(plain).not.toHaveProperty('snapshot_hash')
    expect(plain).not.toHaveProperty('snapshot_file')
  })

  it('sanitizeDeepForOutput 键+值递归净化（成功信封 meta.snapshot 与 fail 同口径）', () => {
    const cleaned = sanitizeDeepForOutput({
      a: 'x\u0085y',
      '坏\u0007键': [{ b: '\u009b31m' }],
      n: 3, nul: null, bool: false,
    })
    expect(cleaned).toEqual({ a: 'x·y', '坏·键': [{ b: '·31m' }], n: 3, nul: null, bool: false })
  })

  it('write() 出口把 C1 等值转义成 \\uXXXX：成功信封的外部数据不再带原始 C1 字节（Codex recheck22 P2）', () => {
    // 实测缺陷：ok() 不净化 data；JSON.stringify 不转义 U+007F–U+009F →
    // resolve 成功输出把库里的 u\u009b31m 原样带出（c2 9b 33 31 6d），而同一数据的
    // 歧义错误路径已被 fail() 净化成 ·31m — 同一命令两种行为。
    // 修法不是就地改写 data 的值（那会改写查询结果/透传载荷），而是在唯一 JSON 出口等值转义。
    setSkillWarning(undefined)
    const evil = 'u\u009b31m'
    const nested = { target: { username: evil, realname: '张\u0085三', groups: [{ name: '组\u009dA' }] } }
    ok(nested)
    // 断言**输出字节**里没有原始 C1（只看解析后的对象不够——JSON 里本来就是转义形式）
    expect(out, 'stdout 里出现了原始 C1 控制字节').not.toMatch(/[\u0080-\u009F]/)
    expect(out).toContain('\\u009b31m')
    // 等值编码：解析回同一字符串（不是 · 替换，不改写数据的值）
    expect(JSON.parse(out).data).toEqual(nested)
    // --pretty 同样走 write() 出口（缩进 JSON 里的值也必须是转义形态）
    out = ''
    setPretty(true)
    try { ok(nested) } finally { setPretty(false) }
    expect(out).toMatch(/\n {2}"ok": true/)
    expect(out, 'pretty stdout 里出现了原始 C1 控制字节').not.toMatch(/[\u0080-\u009F]/)
    expect(JSON.parse(out).data).toEqual(nested)
  })

  it('C1 转义不误伤合法内容：字面 \\u009b 文本、引号反斜杠、CJK、代理对原样往返', () => {
    setSkillWarning(undefined)
    const literal = { a: '\\u009b', b: '"\\\n\t', c: '中文·符号', d: '😀👍' }
    ok(literal)
    expect(JSON.parse(out).data).toEqual(literal)
    // 字面量「反斜杠 + u009b」在 JSON 里序列化为 \\u009b，不得被二次转义成别的东西
    expect(out).toContain('\\\\u009b')
    expect(out).not.toMatch(/[\u0080-\u009F]/)
  })

  it('未设 confirmRequired 时，四个确认字段一个都不出现', () => {
    // 反向：普通业务错误里冒出 confirm_required 会让 Agent 去等一个不存在的确认。
    // ⚠️ `target` 也算确认字段 —— 它是"被拦下的接口 id"，只在 needs_confirmation 语义下
    // 有意义。实测确认：把 `e.target = error.target ?? ''` 从 `if (confirmRequired)` 块里
    // **移出**（变成无条件赋值），普通错误会多出一个 `"target": ""`，而此前只断言了
    // 前三个键、**测试照样全绿**。四个键必须一起断言。
    fail({ code: '14009', kind: 'rate_limit', retryable: true, message: '太快' })
    const parsed = JSON.parse(out)
    expect(parsed.error).not.toHaveProperty('confirm_required')
    expect(parsed.error).not.toHaveProperty('confirm_arg')
    expect(parsed.error).not.toHaveProperty('risk')
    expect(parsed.error).not.toHaveProperty('target')
  })

  it('网络错误退出码为 3', () => {
    expect(fail({ code: 'network', kind: 'network', retryable: true, message: '断了' }))
      .toBe(3)
  })

  it('fail() 本体在出口净化 message/hint/target（2026-11-02：此前只有三个上层出口净化）', () => {
    // 实测缺陷：`usageFail` / `failFromTagged` / `emitQueryFailure` 各自净化，
    // 而走 `fail()` 直出的路径（statGuard、storeNotInitializedHint、thrownToExit 多数分支）
    // 把 C1 控制字符原样写进 stdout —— 实测 `store status --db $'/tmp/x\u009b31mBAD.db'`
    // 的 stdout 出现原始字节 `c2 9b 33 31 6d`（CSI 31m，终端可改色/清屏），同一路径在
    // `db describe` 的 hint 里却是 `·31m`。JSON.stringify **不**转义 `\u007F-\u009F`，
    // 所以这层净化是终端注入的唯一防线。
    fail({
      code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: '数据库文件不存在：/tmp/x\u009b31mBAD', hint: '请检查\u009b2J路径',
      confirmRequired: true, target: '/tmp/t\u009b1m',
    })
    // 断言**输出字节**里没有控制序列 —— 只看解析后的对象不够（JSON 里本来就是转义形式）。
    expect(out, 'stdout 里出现了原始 C1 CSI 字节').not.toMatch(/[\u0080-\u009F]/)
    const e = JSON.parse(out).error
    expect(e.message).toContain('·31m')
    expect(e.hint).toContain('·2J')
    expect(e.target).toContain('·1m')
    // 反向：正常多行文案一字不变（净化不得吞换行）
    out = ''
    fail({ code: 'x', kind: 'unknown', retryable: false, message: '第一行\n第二行', hint: 'a\nb' })
    const e2 = JSON.parse(out).error
    expect(e2.message).toBe('第一行\n第二行')
    expect(e2.hint).toBe('a\nb')
  })

  it('fail() 同样净化 code —— 它常是服务端返回的不可信字段（2026-11-07 审查）', () => {
    // 实测缺口：`envelope.ts` 把服务端 code 直接 `String(o.code ?? 'unknown')` 透传，
    // 服务端回 `code:"\u009b31mX"`（CSI）时原始 C1 字节原样进 stdout ——
    // 与上一条修的是同一族（「出口净化一次」），此前只漏了 code 这个字段。
    fail({ code: '\u009b31mX', kind: 'unknown', retryable: false, message: 'm' })
    expect(out, 'stdout 里出现了原始 C1 CSI 字节').not.toMatch(/[\u0080-\u009F]/)
    expect(JSON.parse(out).error.code).toBe('·31mX')
  })

  it('hint / retry_after 等可选字段被原样透出 —— 它们是错误分类的全部产出', () => {
    // ⚠️ `hint` 是**多数**错误分类的产出，但**不是每条分支都有** —— 限流族就没有：
    // `rate()`（任务 3）返回的 `QiyuError` 不带 `hint`，因此真实的 14009 输出里
    // 只有 `code/kind/retryable/message/retry_after`，**没有 hint**。
    // 本用例是**手工传一个 hint 给 fail()**、再断言它透出 —— 它测的是 `fail()` 的
    // 透传能力，**不是**「14009 的真实输出带 hint」（后者其实不带）。
    // 若将来想让限流也带 hint，应在 `call()` 的 `err.kind === 'rate_limit'` 分支补，
    // 而不是在这里改注释或断言。
    // `retry_after` 则是限流的可执行信息。此前这两组字段没有任何测试：
    // 若 `fail()` 漏传 `hint`，**所有**分类的 hint 会静默消失，而现有测试全绿。
    fail({
      code: '14009', kind: 'rate_limit', retryable: true, message: '太快',
      hint: '请退避 30 秒后重试', retryAfter: { seconds: 30, source: 'observed' },
    })
    const e = JSON.parse(out).error
    expect(e.hint).toBe('请退避 30 秒后重试')
    // 入参驼峰 `retryAfter` → 出参下划线 `retry_after`，这是 Agent 契约的一部分。
    // ⚠️ 必须连带断言 `source`（2026-10-05 加）—— 此前 `toEqual({ seconds: 30 })`
    // 只钉住数字，把 `source` 整个删掉测试照样绿，而 Agent 正是靠它分辨
    // "实测冷却" / "文档值" / "本地桶" / "未登记接口的 60 秒兜底"。
    expect(e.retry_after).toEqual({ seconds: 30, source: 'observed' })
    // ⚠️ `retryStrategy` / `fallback` 也必须断言 —— `ErrorInput` 声明了它们、
    // `fail()` 也实现了透传（`if (error.retryStrategy) e.retry_strategy = …`），
    // 但此前**零断言**：删掉那两行透传，`retry_strategy` / `fallback` 就成了
    // 永不出现的契约字段，而全部测试不红。名字里的"等可选字段"必须真的覆盖到它们。
    out = ''
    fail({
      code: '14009', kind: 'rate_limit', retryable: true, message: '太快',
      retryStrategy: 'switch_to_local', fallback: 'qiyu query --table sessions',
    })
    const e3 = JSON.parse(out).error
    expect(e3.retry_strategy).toBe('switch_to_local')
    expect(e3.fallback).toBe('qiyu query --table sessions')
    // 反向：未提供时不该冒出这两个键
    out = ''
    fail({ code: 'x', kind: 'param', retryable: false, message: 'm' })
    const e2 = JSON.parse(out).error
    expect(e2).not.toHaveProperty('hint')
    expect(e2).not.toHaveProperty('retry_after')
    expect(e2).not.toHaveProperty('retry_strategy')
    expect(e2).not.toHaveProperty('fallback')
  })

  it('每个 kind 都映射到正确的退出码 —— 拼错 kind 会静默落到 default', () => {
    // ⚠️ `ErrorInput.kind` 是 `string` 而不是联合类型（刻意的解耦），
    // 所以把 'needs_confirmation' 拼成 'needs_confirm' **不会报编译错**，
    // 只会落到 default → 退出码 1，而 Agent 期待 4。
    // 这条把每个 kind → 退出码的映射逐一钉住。
    //
    // ⚠️ 期望值写**字面量** 3/2/1，不写 `EXIT.NETWORK` 等（2026-10-07 改）——
    // 写常量的话，把 `EXIT.NETWORK` 的值从 3 改成 5，测试与实现同步变，照样绿；
    // 而契约（全局约束那行「`3` 网络错误」）是字面数字，Agent 是按字面解析的。
    //
    // ⚠️ 覆盖**全部 16 个 kind**（旧表只钉了 9 个 —— 漏掉的 7 个只走 default，
    // 等于没测）：`classify` 产出 13 个，另加 `usageFail` 的 `usage`、
    // 确认路径的 `needs_confirmation`、环境检查的 `auth_missing`。
    // ⚠️ **2026-10-08 更正**：`classify` 实际产出 **14** 个 kind（`auth`、
    // `bad_time`、`param`、`rate_limit`、`module_offline`、`window_too_large`、
    // `window_misaligned`、`not_in_queue`、`pending`、`route_not_found`、
    // `internal`、`network`、`unknown`、`auth_missing`），不是 13 —— 漏数的是
    // `auth_missing`（它由 `commands/auth.ts` 与 `commands/api.ts` 直接构造，
    // 不经 `classify`）。14 + `usage` + `needs_confirmation` = 16，
    // **总数对、子分类错**。判据：`grep -oE "kind: '[a-z_]+'" src/core/errors.ts
    // | sort -u` 得 13 个（`auth_missing` 不在 errors.ts 里，在 commands/ 下）。
    // ⚠️ **同日第二次更正（我把自己刚写的更正又写错了）**：`classify` 产出的是
    // **13** 个，不是 14 —— `auth_missing` **不在** `classify` 的产出里，所以它
    // 属于"另加"那一组，不该被算进 14。13 + `usage` + `needs_confirmation`
    // + `auth_missing` = 16。**我犯的是"把刚发现的漏数直接加进被更正的数"** ——
    // 更正本身对（漏的是 `auth_missing`），但加错了位置：它该进"另加"组，
    // 不是把 13 抬成 14。判据不变（errors.ts 内 13 个 kind 字面量），
    // 但**读法**要跟着改：13 是 `classify` 的产出，`auth_missing` 是第 14 个、
    // 由 commands/ 直接构造。
    // `needs_confirmation` **不给** confirmRequired 时必须落 default → 1
    // （退出码 4 只由 confirmRequired 决定，见 `fail()`）——否则能构造出
    // "返回 4 却没告诉 Agent 确认什么"的输出，违反设计稿 §9.1 的「必须」。
    // ⚠️ 2026-11-06 修：此前这张表只有 16 个 kind，断言又拿「表里的键」与「同文件写死的
    // 字面量数组」比 —— 两边都是本文件常量，除自相矛盾外**恒真**。`ERROR_KINDS` 已经
    // 21 个（`store_locked` / `store_not_initialized` / `query_timeout` / `sync_not_run` /
    // `config_insecure` 五个只走 default，等于没测）。现在表键与 `ERROR_KINDS` 对照，
    // 新增 kind 必须同步加进表里（且给出它期望的退出码）。
    const table: Array<[string, number]> = [
      ['network', 3],
      ['usage', 2],
      // 其余一律是业务错误（1）—— 兜住 default 分支这一路
      ['ambiguous', 1],
      ['auth', 1],
      ['auth_missing', 1],
      ['bad_time', 1],
      ['config_insecure', 1],
      ['config_invalid', 1],
      ['internal', 1],
      ['module_offline', 1],
      ['needs_confirmation', 1],
      ['not_in_queue', 1],
      ['param', 1],
      ['pending', 1],
      ['query_timeout', 1],
      ['rate_limit', 1],
      ['route_not_found', 1],
      ['snapshot_write_failed', 1],
      ['store_locked', 1],
      ['store_not_initialized', 1],
      ['sync_not_run', 1],
      ['unknown', 1],
      ['window_misaligned', 1],
      ['window_too_large', 1],
    ]
    expect(table.map(([k]) => k).sort(), 'kind 表必须与 ERROR_KINDS 完全一致（新增 kind 会被这条抓住）')
      .toEqual([...ERROR_KINDS].sort())
    for (const [kind, want] of table) {
      expect(fail({ code: 'x', kind, retryable: false, message: 'm' }), kind).toBe(want)
    }
    // 退出码 4 的唯一入口：kind 随便写，但必须给 confirmRequired
    expect(fail({ code: 'x', kind: 'needs_confirmation', retryable: false,
                  message: 'm', confirmRequired: true })).toBe(4)
  })

  it('退出码 4 ⟺ 四个确认字段齐全 —— 不存在"返回 4 却没说确认什么"', () => {
    // ⚠️ 钉住设计稿 §9.1 的「必须」：退出码 4 必须携带
    // confirm_required/confirm_arg/risk/target 且 retryable:false。
    // 此前退出码（按 kind）与确认字段（按 confirmRequired）是两个独立闸门，
    // 能构造出「返回 4、四个字段一个都没有」。现在两者共用 confirmRequired
    // 这一个判据，下面逐个方向都钉一遍。
    out = ''
    const code = fail({ code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
                        message: 'm', confirmRequired: true, target: 'message.send' })
    const e = JSON.parse(out).error
    expect(code, '给了 confirmRequired 就必须返回 4').toBe(4)
    for (const k of ['confirm_required', 'confirm_arg', 'risk', 'target']) {
      expect(e, `退出码 4 时 ${k} 必须存在`).toHaveProperty(k)
    }
    // 反向：不给 confirmRequired 就绝不返回 4，哪怕 kind 写的就是 needs_confirmation
    out = ''
    const not4 = fail({ code: 'x', kind: 'needs_confirmation', retryable: false, message: 'm' })
    expect(not4, '没给 confirmRequired 就不该是 4').not.toBe(4)
    expect(JSON.parse(out).error, '没给就不该有确认字段').not.toHaveProperty('confirm_required')
    // 就算调用方硬给 retryable:true，也必须被覆写成 false ——
    // 让人工确认一个不可逆操作失败后自动重试，是最坏的结果（重复执行）。
    out = ''
    fail({ code: 'x', kind: 'needs_confirmation', retryable: true, message: 'm',
           confirmRequired: true })
    expect(JSON.parse(out).error.retryable, '确认类错误不允许 retryable:true').toBe(false)
  })
})

describe('usageFail —— 用法错误必须双通道（2026-10-05 修）', () => {
  it('stderr 出人类可读文本，stdout 出合法 JSON，退出码 2', () => {
    // ⚠️ 这条是**契约的核心**：全局约束要求「其余任何情况下 stdout 都必须是合法 JSON」。
    // 此前用法错误只写 stderr、stdout 为空 —— `qiyu api call x --bogus | jq` 拿到空输入。
    // 断言必须**同时**覆盖两个通道：只断言 stderr 会漏掉 stdout 为空的老毛病。
    const code = usageFail('用法：qiyu api call <接口id>')
    expect(code).toBe(2)
    expect(err).toContain('用法：qiyu api call')
    const parsed = JSON.parse(out)          // 解析不过就是契约违例
    expect(parsed.ok).toBe(false)
    expect(parsed.error).toMatchObject({ code: 'usage', kind: 'usage', retryable: false })
    expect(parsed.error.message).toBe('用法：qiyu api call <接口id>')
  })

  it('stdout 的 message 去掉尾部换行，stderr 的文本保留换行', () => {
    // ⚠️ JSON 里不该带控制字符；但 stderr 是终端文本，换行便于阅读。两者刻意不同。
    out = ''; err = ''
    usageFail('未知子命令：foo\n可用子命令：bar\n')
    expect(JSON.parse(out).error.message).toBe('未知子命令：foo\n可用子命令：bar')
    expect(err.endsWith('\n')).toBe(true)
    // 缺换行时 stderr 也要补一个，避免与下一条输出粘在一起
    out = ''; err = ''
    usageFail('没有换行')
    expect(err).toBe('没有换行\n')
  })

  it('hint 可选，给了就原样透出到 stdout；stderr 仍是同一句 message', () => {
    // ⚠️ 断言 stderr（2026-10-08 补）：hint 是**给 Agent 的结构化提示**，
    // stderr 是给人读的通道 —— 后者的契约是"与 stdout 的 message 同一句话"，
    // 不是"把 hint 也抄一份"。若实现把 hint 追加进 stderr，人和 Agent 会读到
    // 两段不一致的说明（与 ㉔ 的"逐字写进 stderr"是同一条纪律）。
    out = ''; err = ''
    usageFail('用法错误', '正确的写法见 --help')
    expect(JSON.parse(out).error.hint).toBe('正确的写法见 --help')
    expect(err, 'hint 不得进 stderr —— stderr 只写 message').toBe('用法错误\n')
  })
})

describe('describeArgs —— 错误消息必须指名它抱怨的那个参数', () => {
  it('空串渲染成 \'\'，而不是渲染成"什么都没有"', () => {
    // ⚠️ 这条守的是「退出码 2 的全部价值就是告诉 Agent 改哪里」。shell 里
    // `qiyu api list "$UNSET"` 展开成空串，此前报出的是
    // `未知参数：。` —— 冒号后面什么都没有，Agent 无从知道该改哪个参数。
    // 不直测它，把 `describeArgs` 换成裸 `join('、')` 全量测试仍全绿。
    expect(describeArgs(['']), '单个空参数要说清"是一个空参数"').toBe("''")
    expect(describeArgs(['--all', '']), '混着正常参数时只替换空串').toBe("--all、''")
  })

  it('纯空白参数同样渲染成可见形式（2026-10-08 补）', () => {
    // ⚠️ 函数头注释从 2026-10-05 起就写着"保证空串**与空白参数**不会被渲染成
    // 什么都没有"，而实现只处理了空串 —— 注释承诺了、实现没做。
    // `qiyu api list " "` 报「未知参数： 。」：参数名不可见，与空串是同一个病。
    // 变异确认：判据退回 `a === ''`，本条立即变红（同族的 api/cli 用例一起红）。
    expect(describeArgs([' ']), '空格参数必须可见').toBe("' '")
    expect(describeArgs(['\t']), 'Tab 同理').toBe("'\t'")
    expect(describeArgs(['--all', ' ']), '混着正常参数时只替换纯空白').toBe("--all、' '")
  })

  it('空数组渲染成空串（没有参数可列就是没有，不该编出参数名）', () => {
    expect(describeArgs([])).toBe('')
  })

  it('普通参数原样拼接，不加引号也不转义 —— 报错要可直接照抄', () => {
    expect(describeArgs(['--al', 'extra'])).toBe('--al、extra')
  })
})

describe('setSkillWarning —— 安装态提示的注入式合并（Task 10）', () => {
  // ⚠️ `pendingSkillWarning` 是模块级状态：每条用例前后都清掉，否则会污染同文件
  // 其余用例（它们不期望 meta 里多出 warnings）。
  beforeEach(() => setSkillWarning(undefined))
  afterEach(() => setSkillWarning(undefined))

  it('设了提示：ok() 把它并入 meta.warnings，data 与退出码不变', () => {
    setSkillWarning('skill 已过期')
    const code = ok({ rows: 1 })
    const parsed = JSON.parse(out)
    expect(code, '退出码必须仍是 0 —— 提示不改退出码').toBe(0)
    expect(parsed.data, 'data 原样 —— 提示不改 data').toEqual({ rows: 1 })
    expect(parsed.meta.warnings).toEqual(['skill 已过期'])
  })

  it('meta 已有 warnings 数组：追加而不是覆盖，其余字段原样保留', () => {
    setSkillWarning('skill 已过期')
    ok({ a: 1 }, { warnings: ['已有警告'], endpoint: 'ticket.search' })
    expect(JSON.parse(out).meta).toEqual({
      warnings: ['已有警告', 'skill 已过期'],
      endpoint: 'ticket.search',
    })
  })

  it('meta 是对象但没有 warnings：新建数组', () => {
    setSkillWarning('skill 已过期')
    ok({ a: 1 }, { rows: 2 })
    expect(JSON.parse(out).meta).toEqual({ rows: 2, warnings: ['skill 已过期'] })
  })

  it('既有 warnings 是结构化对象数组（api call 形态）：按对象形状追加 kind=skill_drift', () => {
    // ⚠️ 审查 I3（控制器裁定）：`api call` 的 meta.warnings 是
    // `{ kind, field?, message }` 对象数组，消费者按 `w.kind` 过滤。往里塞裸字符串
    // 会让 `w.kind` 变成 undefined —— 提示被静默丢弃。元素形状必须跟随既有数组。
    setSkillWarning('skill 已过期')
    ok({ a: 1 }, { warnings: [{ kind: 'body_unknown_field', field: 'foo', message: '未知字段' }] })
    const warnings = JSON.parse(out).meta.warnings
    expect(warnings).toHaveLength(2)
    // 既有元素原样保留
    expect(warnings[0]).toEqual({ kind: 'body_unknown_field', field: 'foo', message: '未知字段' })
    // 新元素是对象，带 kind 与 message
    expect(warnings[1]).toEqual({ kind: 'skill_drift', message: 'skill 已过期' })
    // 整组同质：每个元素都是非 null 对象（没有混入裸字符串）
    expect(warnings.every((w: unknown) => typeof w === 'object' && w !== null)).toBe(true)
  })

  it('既有 warnings 是字符串数组：追加字符串，保持字符串同质', () => {
    setSkillWarning('skill 已过期')
    ok({ a: 1 }, { warnings: ['已有警告'] })
    const warnings = JSON.parse(out).meta.warnings
    expect(warnings).toEqual(['已有警告', 'skill 已过期'])
    expect(warnings.every((w: unknown) => typeof w === 'string')).toBe(true)
  })

  it('既有 warnings 是空数组：按字符串形态追加（无形状可跟随）', () => {
    setSkillWarning('skill 已过期')
    ok({ a: 1 }, { warnings: [] })
    expect(JSON.parse(out).meta.warnings).toEqual(['skill 已过期'])
  })

  it('不修改调用方传入的 meta 对象（合并是复制出来的新对象）', () => {
    const meta: { warnings: string[] } = { warnings: ['已有'] }
    setSkillWarning('提示')
    ok({ a: 1 }, meta)
    expect(meta.warnings).toEqual(['已有'])
  })

  it('未设提示（current / unknown 态）：meta 保持原样，不新建空 meta、不加空 warnings', () => {
    // ⚠️ 这条守的是「不打扰」：大量现有断言是 toEqual({...})，多一个空 meta
    // 或空的 warnings 数组都会让它们全红。
    setSkillWarning(undefined)
    ok({ a: 1 })
    expect(JSON.parse(out)).not.toHaveProperty('meta')
    out = ''
    ok({ a: 1 }, { rows: 2 })
    const parsed = JSON.parse(out)
    expect(parsed.meta).toEqual({ rows: 2 })
    expect(parsed.meta).not.toHaveProperty('warnings')
  })

  it('meta 不是对象（字符串 / 数组 / null）：不改动，也不把提示塞进去', () => {
    setSkillWarning('提示')
    ok({ a: 1 }, 'meta-is-string')
    expect(JSON.parse(out).meta).toBe('meta-is-string')
    out = ''
    ok({ a: 1 }, ['meta-is-array'])
    expect(JSON.parse(out).meta).toEqual(['meta-is-array'])
    out = ''
    ok({ a: 1 }, null)
    expect(JSON.parse(out).meta).toBeNull()
  })

  it('setSkillWarning(undefined) 之后不再出现提示（同一进程内可清除）', () => {
    setSkillWarning('提示')
    ok({ a: 1 })
    expect(JSON.parse(out).meta.warnings).toEqual(['提示'])
    setSkillWarning(undefined)
    out = ''
    ok({ a: 1 })
    expect(JSON.parse(out)).not.toHaveProperty('meta')
  })

  it('只影响 ok()：fail() 的错误信封不带提示（错误形态是另一份契约）', () => {
    setSkillWarning('提示')
    fail({ code: 'x', kind: 'param', retryable: false, message: 'm' })
    const parsed = JSON.parse(out)
    expect(parsed).not.toHaveProperty('meta')
    expect(parsed.error).not.toHaveProperty('warnings')
  })
})

describe('--pretty 的边界：只修饰成功输出，用法错误永远紧凑', () => {
  // ⚠️ 实测来源（CodeRabbit 2026-10-25，PR #12）：多条分支在 `setPretty(true)` **之后**
  // 才报用法错误 —— `api schema --pretty`（缺 id）、`db describe --pretty`（缺表名）、
  // `auth login --pretty`（缺环境变量）等等（两批分支合流后一处不落），
  // 输出的就是**缩进**错误信封，而 README「输出格式」与设计稿 §11.2 逐字写着
  // 「用法错误（退出码 2）仍是紧凑 JSON」。修在唯一的出口（usageFail）而不是逐个
  // 调用点调整次序：次序调整既脆弱，又会随新分支漂移。
  beforeEach(() => setPretty(false))
  afterEach(() => setPretty(false))

  it('开启 --pretty 后 usageFail 仍输出紧凑 JSON', () => {
    setPretty(true)
    usageFail('用法：qiyu api schema <接口id>')
    expect(out, '用法错误被缩进了 —— 与 README/设计稿的承诺不符').not.toContain('\n  ')
    expect(out.startsWith('{"ok":false,"error":')).toBe(true)
    expect(JSON.parse(out).error.kind).toBe('usage')
  })

  it('usageFail 不改动全局开关 —— 之后的成功输出仍然缩进', () => {
    setPretty(true)
    usageFail('用法错误')
    out = ''
    ok({ a: 1 })
    expect(out.startsWith('{\n  "ok": true,')).toBe(true)
  })

  it('对比：成功输出（ok）在 --pretty 下确实缩进 —— 证明上面的紧凑是刻意的', () => {
    setPretty(true)
    ok({ a: 1 })
    expect(out).toContain('\n  ')
  })

  it('`fail()`（业务错误）仍受 --pretty 影响 —— 只收窄用法错误这一类', () => {
    // 契约只承诺"用法错误紧凑"：业务错误（如 auth_missing）是**命令真的跑了**的结果，
    // 与成功输出同属"给人看的格式化输出"。
    setPretty(true)
    fail({ code: 'auth_missing', kind: 'auth_missing', retryable: false, message: 'm' })
    expect(out).toContain('\n  ')
  })
})

describe('failFromTagged —— 带 kind 的错误如实透传，且同样在出口净化', () => {
  // ⚠️ 这条出口是 G1 加的（原设计是各命令 catch 一律 usageFail）。它的两个分支各有一种
  // 退化方式，都必须钉住：
  //   · 带 kind 的错误被包成 usageFail → Agent 照退出码 2 去改参数，而真相只能由人 chmod；
  //   · 无 kind 的错误走 fail()（退出码 1）→ "改参数重来"的信号丢失。
  it('带 kind → 原样透传 kind/code/retryable/hint，退出码按 kind 分派', () => {
    const code = failFromTagged(Object.assign(new Error('配置含凭证但权限过宽'), {
      code: 'config_insecure', kind: 'config_insecure', retryable: false,
      hint: '请执行：chmod 600 /tmp/x',
    }))
    expect(code).toBe(1)
    const e = JSON.parse(out).error
    expect(e).toMatchObject({
      code: 'config_insecure', kind: 'config_insecure', retryable: false,
      message: '配置含凭证但权限过宽', hint: '请执行：chmod 600 /tmp/x',
    })
    // 带 kind 的不是用法错误：stderr 不该有 usageFail 那份副本（它是给人读用法提示的）。
    expect(err).toBe('')
  })

  it('无 kind → 降级成用法错误（双通道、退出码 2）', () => {
    expect(failFromTagged(new Error('未知键：profiles.default.store.foo'))).toBe(2)
    expect(err).toContain('未知键')
    expect(JSON.parse(out).error).toMatchObject({ code: 'usage', kind: 'usage' })
  })

  it('带 kind 的 message/hint 同样在出口净化终端控制字符（与 usageFail 同一约定）', () => {
    // 实测来源：这条分支最初直接透传 message —— 调用方从 usageFail 改成 failFromTagged 后，
    // usageFail 里那层净化就静默消失了（同一个出口两种行为）。
    failFromTagged(Object.assign(new Error('路径 \u001b[31m红色\u001b[0m 不可读'), {
      code: 'config_insecure', kind: 'config_insecure', retryable: false,
      hint: '执行 \u0007chmod',
    }))
    const e = JSON.parse(out).error
    expect(e.message).not.toContain('\u001b')
    expect(e.message).toContain('·')
    expect(e.hint).not.toContain('\u0007')
  })

  it('换行结构保留（多行 hint 的可读性不被净化毁掉）', () => {
    failFromTagged(Object.assign(new Error('第一行\n第二行'), {
      code: 'store_locked', kind: 'store_locked', retryable: true,
    }))
    const e = JSON.parse(out).error
    expect(e.message).toBe('第一行\n第二行')
    expect(e.retryable).toBe(true)
  })
})

// captureFailures 的诊断缓冲去向（2026-12-11 自查）：成功补发、失败/异常丢弃。
// 机制细节（顺序、换行、嵌套）在 tests/core/stderr-notice.test.ts；这里钉 output.ts
// 的接线——flush 只在 fn 正常返回且没有捕获失败时为真。
describe('captureFailures 的诊断缓冲去向', () => {
  it('成功返回：区内缓冲的诊断补发到 stderr', async () => {
    out = ''; err = ''
    const r = await captureFailures(async () => {
      stderrDiagnostic('捕获区内的告警')
      return 42
    })
    expect(r.value).toBe(42)
    expect(r.failure).toBeUndefined()
    expect(err).toBe('捕获区内的告警\n')
  })

  it('fn 抛异常：缓冲的诊断丢弃，异常照常抛出', async () => {
    out = ''; err = ''
    await expect(captureFailures(async () => {
      stderrDiagnostic('不应补发')
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(err).toBe('')
  })
})
