// tests/commands/kb.test.ts —— 2026-11-30 只读语义层：`kb search|detail|categories`。
//
// 形态沿 tests/commands/api.test.ts：隔离 HOME（凭证合流读 `~/.config/qiyu/config.json`）+
// fetch 打桩 + spy stdout/stderr。全程不打真实七鱼服务：fetch 被 `vi.stubGlobal` 替换。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { kbCommand } from '../../src/commands/kb.js'
import { __resetBuckets } from '../../src/core/http.js'
import { canonicalJson, computeSnapshotHash, credentialIdentityOf, snapshotFileName } from '../../src/commands/kb-snapshot.js'

let home = ''
let out = ''
let err = ''

beforeEach(() => {
  out = ''; err = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-kb-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test')
  vi.stubEnv('QIYU_APP_SECRET', 's-test')
  vi.stubEnv('QIYU_SNAPSHOT_DIR', join(home, 'snapshots'))
  __resetBuckets()
  captureSinks((s) => { out += s }, (s) => { err += s })
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const data = (): unknown => parsed().data
const meta = (): Record<string, unknown> => (parsed().meta ?? {}) as Record<string, unknown>

/** fetch 打桩：返回给定 JSON body（200）。记录收到的请求，供断言 body 内容。 */
function stubFetch(body: unknown): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.resolve(new Response(JSON.stringify(body),
    { status: 200, headers: { 'content-type': 'application/json' } })))
  vi.stubGlobal('fetch', spy)
  return spy
}

/** 从 fetch 打桩的调用里取出请求体（POST body 是 JSON 字符串）。 */
function bodyOf(spy: ReturnType<typeof vi.fn>): Record<string, unknown> {
  expect(spy).toHaveBeenCalledTimes(1)
  const init = (spy.mock.calls[0] as unknown[])[1] as RequestInit
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

/** 按 URL 路径分派的 fetch 桩（写族需要区分 getDetail 读与写端点）。 */
function stubRoutes(handler: (path: string, body: Record<string, unknown>) => unknown): ReturnType<typeof vi.fn> {
  const spy = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    return Promise.resolve(new Response(JSON.stringify(handler(path, body)),
      { status: 200, headers: { 'content-type': 'application/json' } }))
  })
  vi.stubGlobal('fetch', spy)
  return spy
}

/** 每个 fetch 调用的 URL 路径（用于断言读/写调用次数）。 */
function pathsOf(spy: ReturnType<typeof vi.fn>): string[] {
  return spy.mock.calls.map((c) => new URL(String((c as unknown[])[0])).pathname)
}

function bodiesOf(spy: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
  return spy.mock.calls.map((c) => {
    const init = (c as unknown[])[1] as RequestInit
    return JSON.parse(String(init.body)) as Record<string, unknown>
  })
}

const WRITE_PATHS = {
  add: '/openapi/ai/knowledge/addKnowledge',
  edit: '/openapi/ai/knowledge/editKnowledge',
  editNosim: '/openapi/ai/knowledge/editKnowledgeNoSimilars',
  channelAnswer: '/openapi/ai/knowledge/editChannelAnswer',
  delete: '/openapi/ai/knowledge/deleteKnowledges',
  detail: '/openapi/ai/knowledge/getDetail',
} as const

const errorOf = (): Record<string, unknown> => parsed().error as Record<string, unknown>
const payloadOf = (): unknown => (data() as { data: unknown } | null)?.data

describe('kb search', () => {
  it('参数映射：--page-size/--page → pageSize/curPage，关键词/分类按需带上', async () => {
    const spy = stubFetch({ code: 200, data: [{ id: 1, name: 'q', answer: 'a', categoryId: 2, questionStatus: 1, updateTime: 1700000000000 }] })
    expect(await kbCommand(['search', '--robot-id', '1000001', '--keyword', '退款',
      '--category-id', '7', '--page-size', '20', '--page', '3'])).toBe(0)
    expect(bodyOf(spy)).toEqual({
      robotId: 1000001, keyWord: '退款', categoryId: 7, pageSize: 20, curPage: 3,
    })
    expect(data()).toHaveLength(1)
    // 回显「实际发送」的参数（含默认/显式），用来算下一页 —— Agent 契约的一部分。
    expect(meta().applied).toEqual({
      robot_id: 1000001, keyword: '退款', category_id: 7, page_size: 20, page: 3,
    })
    expect(meta().endpoint).toBe('ai.knowledge.search')
  })

  it('省略分页参数 → 默认 page_size=10、page=1 显式发送（不依赖服务端默认值）', async () => {
    const spy = stubFetch({ code: 200, data: [{ id: 1 }] })
    expect(await kbCommand(['search', '--robot-id', '1000001'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1000001, pageSize: 10, curPage: 1 })
    expect(meta().applied).toMatchObject({ keyword: null, category_id: null, page_size: 10, page: 1 })
  })

  it('空数组 → 成功信封 + not_found（0 行是查询结果不是错误）', async () => {
    stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['search', '--robot-id', '1000001'])).toBe(0)
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toContain('本页没有匹配')
  })

  it('缺 --robot-id → 退出码 2 且点名它（不发请求）', async () => {
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['search', '--keyword', 'x'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('--robot-id')
  })

  it('--page-size 超实测上限 200 → 退出码 2（不替用户发出未验证的请求）', async () => {
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['search', '--robot-id', '1', '--page-size', '201'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('200')
  })

  it('非整数 id → 退出码 2（不被 Number() 静默转成别的 id）', async () => {
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['search', '--robot-id', '1000001abc'])).toBe(2)
    expect(await kbCommand(['search', '--robot-id', '1', '--page', '0'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('图例覆盖 data 的每个元素键（图例必须解释真实发出去的字段）', async () => {
    stubFetch({ code: 200, data: [{ id: 1, name: 'q', answer: 'a', categoryId: 2, questionStatus: 1, updateTime: 1700000000000 }] })
    await kbCommand(['search', '--robot-id', '1'])
    const notes = meta().field_notes as Record<string, string>
    for (const k of ['id', 'name', 'answer', 'categoryId', 'questionStatus', 'updateTime', 'applied', 'note']) {
      expect(notes[k], `图例缺 ${k}`).toBeTruthy()
    }
    // 图例键必须对应真实输出：note 曾被写进图例而 meta 里从不发出（Codex 2026-12-01）。
    expect(meta().note, '图例声明了 note 就必须真的发出 meta.note').toBeTruthy()
  })
})

describe('kb detail', () => {
  it('参数映射：robotId + knowledgeId，data 原样透传', async () => {
    const spy = stubFetch({ code: 200, data: { id: 9, name: 'q', answer: 'A', validitySwitch: 1 } })
    expect(await kbCommand(['detail', '--robot-id', '1000001', '--knowledge-id', '9'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1000001, knowledgeId: 9 })
    // 厂商载荷原样放在 data.data 下（外层 data 是本 CLI 信封，内层是接口载荷）。
    expect((data() as { data: unknown }).data).toEqual({ id: 9, name: 'q', answer: 'A', validitySwitch: 1 })
    expect(meta().applied).toEqual({ robot_id: 1000001, knowledge_id: 9 })
  })

  it('相似问 id（服务端静默空返回）→ not_found + 可执行 warning', async () => {
    // 设计稿 §10.5.1 实测：getDetail 收到相似问 id 返回 `{code:200,message:"success"}` 且无 data。
    stubFetch({ code: 200, message: 'success' })
    expect(await kbCommand(['detail', '--robot-id', '1', '--knowledge-id', '42'])).toBe(0)
    expect((data() as { data: unknown }).data).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toContain('相似问')
  })

  it('缺 --knowledge-id → 退出码 2', async () => {
    const spy = stubFetch({})
    expect(await kbCommand(['detail', '--robot-id', '1'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('--knowledge-id')
  })
})

describe('kb categories', () => {
  it('参数映射：只有 robotId；树形 data 原样透传', async () => {
    const spy = stubFetch({ code: 200, data: [{ id: 1, name: '根', children: [{ id: 2, name: '子', children: null }] }] })
    expect(await kbCommand(['categories', '--robot-id', '1000001'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1000001 })
    expect(data()).toEqual([{ id: 1, name: '根', children: [{ id: 2, name: '子', children: null }] }])
  })

  it('空树（服务端丢 data 键）→ not_found + 点名 robotId 写错的常见成因', async () => {
    stubFetch({ code: 200, message: 'success' })
    expect(await kbCommand(['categories', '--robot-id', '1'])).toBe(0)
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toContain('robotId')
  })
})

describe('kb 通用行为', () => {
  it('未知子命令 → 退出码 2，点名并列出可用子命令', async () => {
    expect(await kbCommand(['serch'])).toBe(2)
    expect(err).toContain('serch')
    expect(err).toContain('search')
  })

  it('继承属性名（constructor/toString/__proto__）→ 未知子命令退出码 2，不走对象原型分派', async () => {
    for (const sub of ['constructor', 'toString', '__proto__']) {
      out = ''; err = ''
      expect(await kbCommand([sub]), sub).toBe(2)
      expect(err, sub).toContain('未知子命令')
    }
  })

  it('--help 走 stdout 退出码 0（不是错误）', async () => {
    expect(await kbCommand(['--help'])).toBe(0)
    expect(out).toContain('qiyu kb search')
  })

  it('子命令级 --help 同样给帮助（常规写法不该失败）', async () => {
    expect(await kbCommand(['search', '--help'])).toBe(0)
    expect(out).toContain('--page-size')
  })

  it('未知参数 → 退出码 2 且点名（拼错的 flag 不得被静默吞掉）', async () => {
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['search', '--robot-id', '1', '--keywordx', 'a'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('--keywordx')
  })

  it('重复的值位 flag → 退出码 2（不静默丢掉其中一个取值）', async () => {
    expect(await kbCommand(['search', '--robot-id', '1', '--robot-id', '2'])).toBe(2)
  })

  it('位置参数 → 退出码 2（kb 只接受 flag 形式的参数）', async () => {
    expect(await kbCommand(['search', '--robot-id', '1', 'bare'])).toBe(2)
  })

  it('环境凭证 + QIYU_PROFILE → 退出码 2 零 HTTP（读族此前完全没有这条守卫）', async () => {
    // 2026-12-17 审计 P1：守卫只挡 --profile，`QIYU_PROFILE` 这一载体没人管 ——
    // kb 读族根本不接受 --profile，于是「QIYU_PROFILE=staging + 一套 prod 环境凭证」
    // 会静默按 prod 读、而用户以为在读 staging。判据已收进凭证合流（唯一实现点）。
    vi.stubEnv('QIYU_PROFILE', 'staging')
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['search', '--robot-id', '1000001'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    const e = errorOf()
    expect(e.kind).toBe('usage')
    expect(String(e.message)).toContain('QIYU_PROFILE')
    expect(String(e.hint)).toContain('QIYU_PROFILE')
    // 同一条判据在写族上同样生效（它此前只有 --profile 那一半）
    out = ''; err = ''
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(2)
    expect(String(errorOf().message)).toContain('QIYU_PROFILE')
  })

  it('环境凭证 + QIYU_PROFILE=（空串，即「没填」）→ 照常工作', async () => {
    vi.stubEnv('QIYU_PROFILE', '')
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['search', '--robot-id', '1000001'])).toBe(0)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('限流（14009）→ kind: rate_limit 透传（与 api call 同一错误出口）', async () => {

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 14009, message: '单位时间内请求过于频繁' }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    // search 实测算进本地限流策略；单次调用若被本地令牌桶挡下会得到 local_rate_limit，
    // 两者都是 kind: rate_limit —— 判据只钉 kind，不钉来源。
    const code = await kbCommand(['search', '--robot-id', '1'])
    const e = parsed().error as Record<string, unknown>
    expect(code).toBe(1)
    expect(e.kind).toBe('rate_limit')
    expect(e.retry_after ?? meta().retry_after).toBeDefined()
  })
})

describe('kb add', () => {
  const ADD_OK = { code: 200, data: 88001 }
  const base = ['add', '--robot-id', '1000001', '--question', '怎么退款', '--answer', '<p>请到订单页申请</p>', '--category-id', '7']

  it('body 映射：无 --similar 显式发 similars:[]；validity-switch 默认 1；成对时间转毫秒整数', async () => {
    const spy = stubRoutes(() => ADD_OK)
    expect(await kbCommand([...base, '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.add])
    expect(bodiesOf(spy)[0]).toEqual({
      robotId: 1000001, name: '怎么退款', answer: '<p>请到订单页申请</p>',
      similars: [], validitySwitch: 1, categoryId: 7,
    })
    expect(meta().endpoint).toBe('ai.knowledge.addKnowledge')
    expect(meta().applied).toEqual(bodiesOf(spy)[0])
    expect(meta().unverified_endpoint).toBe(true)
    expect(payloadOf()).toBe(88001)
    // add 没有写前读取，成功输出不得出现 snapshot/snapshot_file
    expect(meta()).not.toHaveProperty('snapshot')
    expect(meta()).not.toHaveProperty('snapshot_file')

    out = ''
    __resetBuckets()
    const spy2 = stubRoutes(() => ADD_OK)
    expect(await kbCommand([...base, '--similar', '退款多久到账', '--similar', '怎么退运费',
      '--validity-switch', '0', '--effective-time', '2026-12-20', '--failure-time', '2026-12-31T23:59:59+08:00', '--yes'])).toBe(0)
    expect(bodiesOf(spy2)[0]).toEqual({
      robotId: 1000001, name: '怎么退款', answer: '<p>请到订单页申请</p>',
      similars: ['退款多久到账', '怎么退运费'], validitySwitch: 0, categoryId: 7,
      effectiveTime: Date.UTC(2026, 11, 19, 16, 0, 0),
      failureTime: Date.UTC(2026, 11, 31, 15, 59, 59),
    })
  })

  it('缺必填 → 2 零 HTTP；数值形态非法 → 2 零 HTTP', async () => {
    const spy = stubRoutes(() => ADD_OK)
    for (const omit of ['--robot-id', '--question', '--answer', '--category-id']) {
      out = ''; err = ''
      const i = base.indexOf(omit)
      expect(await kbCommand([...base.slice(0, i), ...base.slice(i + 2), '--yes']), omit).toBe(2)
    }
    expect(await kbCommand(['add', '--robot-id', 'abc', '--question', 'q', '--answer', 'a', '--category-id', '7', '--yes'])).toBe(2)
    expect(await kbCommand(['add', '--robot-id', '1', '--question', 'q', '--answer', 'a', '--category-id', '0', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--validity-switch', '2', '--yes'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('时间只收绝对形态：1d / yesterday → 2 零 HTTP；不成对 / failure<=effective → 2 零 HTTP', async () => {
    const spy = stubRoutes(() => ADD_OK)
    for (const [eff, fail] of [
      ['1d', '2026-12-31'], ['yesterday', '2026-12-31'],
      ['2026-12-20', 'yesterday'], ['1d', 'yesterday'],
    ]) {
      expect(await kbCommand([...base, '--effective-time', eff, '--failure-time', fail, '--yes']), `${eff}/${fail}`).toBe(2)
    }
    expect(await kbCommand([...base, '--effective-time', '2026-12-20', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--failure-time', '2026-12-20', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--effective-time', '2026-12-31', '--failure-time', '2026-12-20', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--effective-time', '2026-12-20', '--failure-time', '2026-12-20', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--effective-time', '2026-02-30', '--failure-time', '2026-03-01', '--yes'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('长度/条数上限：answer>3500、similar>200 条、similars 条目>50 字符 → 2 零 HTTP', async () => {
    const spy = stubRoutes(() => ADD_OK)
    expect(await kbCommand(['add', '--robot-id', '1', '--question', 'q', '--answer', 'a'.repeat(3501),
      '--category-id', '7', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--similar', 'x'.repeat(51), '--yes'])).toBe(2)
    const many = Array.from({ length: 201 }, (_, i) => ['--similar', `相似${i}`]).flat()
    expect(await kbCommand([...base, ...many, '--yes'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('无 --yes → 退出 4 + 确认字段 + preview（0 HTTP）；preview 与发送体逐键相等', async () => {
    const spy = stubRoutes(() => ADD_OK)
    expect(await kbCommand(base)).toBe(4)
    expect(spy).not.toHaveBeenCalled()
    const e = errorOf()
    expect(e.kind).toBe('needs_confirmation')
    expect(e.confirm_required).toBe(true)
    expect(e.confirm_arg).toBe('--yes')
    expect(e.risk).toBe('irreversible')
    expect(e.target).toBe('ai.knowledge.addKnowledge')
    expect(e.preview).toEqual({
      robotId: 1000001, name: '怎么退款', answer: '<p>请到订单页申请</p>',
      similars: [], validitySwitch: 1, categoryId: 7,
    })
    expect(e).not.toHaveProperty('profile')
    expect(e).not.toHaveProperty('snapshot')
    expect(String(e.hint)).toContain('人类')

    out = ''
    const spy2 = stubRoutes(() => ADD_OK)
    expect(await kbCommand([...base, '--yes'])).toBe(0)
    expect(bodiesOf(spy2)[0]).toEqual(e.preview)
  })

  it('控制字符（含嵌套于对象值时）→ 2 零 HTTP', async () => {
    const spy = stubRoutes(() => ADD_OK)
    expect(await kbCommand(['add', '--robot-id', '1', '--question', '坏\u0007问题',
      '--answer', 'a', '--category-id', '7', '--yes'])).toBe(2)
    expect(err).toContain('控制字符')
    err = ''
    expect(await kbCommand(['add', '--robot-id', '1', '--question', 'q',
      '--answer', '坏\u009b字节', '--category-id', '7', '--yes'])).toBe(2)
    expect(err).toContain('控制字符')
    expect(spy).not.toHaveBeenCalled()
  })

  it('--profile 空 / 与环境凭证冲突 → 2 零 HTTP（profileFlagProblem 唯一实现点）', async () => {
    const spy = stubRoutes(() => ADD_OK)
    expect(await kbCommand([...base, '--profile', '', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--profile', '   ', '--yes'])).toBe(2)
    expect(await kbCommand([...base, '--profile', 'beta', '--yes'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('--profile')
  })
})

const DETAIL = {
  id: 9, name: '旧问题', answer: '旧答案', categoryId: 7, validitySwitch: 1,
  similarityList: [{ id: 11, name: '相似一' }, { id: 12, name: '相似二' }],
  questionStatus: 1, updateTime: 1760000000000, category: [], relatives: [],
}
const EDIT_OK = { code: 200, data: true }
const editBase = ['edit', '--robot-id', '1000001', '--knowledge-id', '9']
const detailOrEdit = (path: string): unknown => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : EDIT_OK)

describe('kb edit', () => {
  it('无改动项 → 2 零 HTTP', async () => {
    const spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase])).toBe(2)
    expect(await kbCommand([...editBase, '--yes'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('至少点名一个')
  })

  it('无 --yes → 恰 1 次 getDetail + 0 写，退出 4，preview/snapshot/changes 完整；不落盘', async () => {
    const spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--question', '新问题'])).toBe(4)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(bodiesOf(spy)[0]).toEqual({ robotId: 1000001, knowledgeId: 9 })
    const e = errorOf()
    expect(e.kind).toBe('needs_confirmation')
    expect(e.confirm_required).toBe(true)
    expect(e.target).toBe('ai.knowledge.editKnowledge')
    expect(e.preview).toEqual({
      id: 9, robotId: 1000001, name: '新问题', answer: '旧答案', validitySwitch: 1, categoryId: 7,
    })
    expect(e.snapshot).toEqual(DETAIL)
    expect(e.changes).toEqual({ name: { from: '旧问题', to: '新问题', changed: true } })
    expect(e).not.toHaveProperty('profile')
    expect(existsSync(join(home, 'snapshots')), '未给 --yes 的确认阶段不落盘').toBe(false)
    expect(String(e.hint)).toContain('未点名')
  })

  it('--yes → detail + edit 各 1 次；body 逐键；meta.snapshot 净化后回显 + snapshot_file 落盘（0600/目录 0700）', async () => {
    const spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--question', '新问题', '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.edit])
    expect(bodiesOf(spy)[1]).toEqual({
      id: 9, robotId: 1000001, name: '新问题', answer: '旧答案', validitySwitch: 1, categoryId: 7,
    })
    expect(meta().endpoint).toBe('ai.knowledge.editKnowledge')
    expect(meta().applied).toEqual(bodiesOf(spy)[1])
    expect(meta().unverified_endpoint).toBe(true)
    expect(meta().snapshot).toEqual(DETAIL)
    const file = String(meta().snapshot_file)
    expect(existsSync(file)).toBe(true)
    const content = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(content.endpoint).toBe('ai.knowledge.editKnowledge')
    expect(content.robot_id).toBe(1_000_001)
    expect(content.profile).toBe('default')
    expect(content.items).toEqual([DETAIL])
    expect(typeof content.captured_at).toBe('string')
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(join(home, 'snapshots')).mode & 0o777).toBe(0o700)
    }
  })

  it('同状态两阶段：preview 与发送体逐键相等', async () => {
    const spy1 = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--question', '新问题'])).toBe(4)
    const preview = errorOf().preview
    expect(pathsOf(spy1)).toEqual([WRITE_PATHS.detail])
    out = ''; __resetBuckets()
    const spy2 = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--question', '新问题', '--yes'])).toBe(0)
    expect(bodiesOf(spy2)[1]).toEqual(preview)
  })

  it('not_found（getDetail 无 data）→ 退出 1，零写', async () => {
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, message: 'success' } : EDIT_OK))
    expect(await kbCommand([...editBase, '--question', 'x', '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(String(errorOf().message)).toContain('相似问')
  })

  it('三态 similars：都不给不发该字段 / --similar 替换 / --clear-similars 清空', async () => {
    let spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--question', '新问题', '--yes'])).toBe(0)
    expect(bodiesOf(spy)[1]).not.toHaveProperty('similars')

    out = ''; __resetBuckets(); spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--similar', '甲', '--similar', '乙', '--yes'])).toBe(0)
    expect(bodiesOf(spy)[1]).toMatchObject({ similars: ['甲', '乙'] })

    out = ''; __resetBuckets(); spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--clear-similars', '--yes'])).toBe(0)
    expect(bodiesOf(spy)[1]).toMatchObject({ similars: [] })
  })

  it('changes 的 similars 映射（similarityList → name[]）与清空', async () => {
    const spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--clear-similars'])).toBe(4)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect((errorOf().changes as Record<string, unknown>).similars).toEqual({
      from: ['相似一', '相似二'], to: [], changed: true,
    })
  })

  it('互斥与纯参数校验：--similar+--clear-similars、控制字符、成对/先后时间 → 2 零 HTTP', async () => {
    const spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--similar', '甲', '--clear-similars'])).toBe(2)
    expect(await kbCommand([...editBase, '--question', '坏\u0007问题', '--yes'])).toBe(2)
    expect(await kbCommand([...editBase, '--answer', '坏\u009b字节', '--yes'])).toBe(2)
    expect(await kbCommand([...editBase, '--similar', 'x'.repeat(51), '--yes'])).toBe(2)
    expect(await kbCommand([...editBase, '--effective-time', '2026-12-20', '--yes'])).toBe(2)
    expect(await kbCommand([...editBase, '--effective-time', '2026-12-31', '--failure-time', '2026-12-20'])).toBe(2)
    expect(await kbCommand([...editBase, '--effective-time', '1d', '--failure-time', '2026-12-31'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('时间字段：成对进入 body；changes 里 from=null/from_unknown/changed=true；点名未变字段 changed:false', async () => {
    const spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--question', '旧问题',
      '--effective-time', '2026-12-20', '--failure-time', '2026-12-31'])).toBe(4)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    const e = errorOf()
    expect(e.preview).toEqual({
      id: 9, robotId: 1000001, name: '旧问题', answer: '旧答案', validitySwitch: 1, categoryId: 7,
      effectiveTime: Date.UTC(2026, 11, 19, 16, 0, 0),
      failureTime: Date.UTC(2026, 11, 30, 16, 0, 0),
    })
    const ch = e.changes as Record<string, Record<string, unknown>>
    expect(ch.name).toEqual({ from: '旧问题', to: '旧问题', changed: false })
    expect(ch.effectiveTime).toEqual({
      from: null, to: Date.UTC(2026, 11, 19, 16, 0, 0), changed: true, from_unknown: true,
    })
    expect(ch.failureTime).toEqual({
      from: null, to: Date.UTC(2026, 11, 30, 16, 0, 0), changed: true, from_unknown: true,
    })
  })

  it('合并后必填校验：当前 categoryId:null 时未给 --category-id → 退出 1 零写；给了 → 放行', async () => {
    const detailNull = { ...DETAIL, categoryId: null }
    const handler = (path: string): unknown => (path === WRITE_PATHS.detail ? { code: 200, data: detailNull } : EDIT_OK)
    let spy = stubRoutes(handler)
    expect(await kbCommand([...editBase, '--question', 'x', '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(String(errorOf().message)).toContain('categoryId')

    out = ''; __resetBuckets(); spy = stubRoutes(handler)
    expect(await kbCommand([...editBase, '--question', 'x', '--category-id', '7'])).toBe(4)
    expect((errorOf().preview as Record<string, unknown>).categoryId).toBe(7)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('当前对象缺 answer 且未点名 → 退出 1 零写（不构造含 null 的写）', async () => {
    const detailNoAnswer = { id: 9, name: '旧问题', validitySwitch: 1, categoryId: 7 }
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: detailNoAnswer } : EDIT_OK))
    expect(await kbCommand([...editBase, '--question', 'x', '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(String(errorOf().message)).toContain('answer')
  })

  it('当前条目 answer 超 3500 且未点名 --answer → 退出 2 零写（合并后长度校验）', async () => {
    const longDetail = { ...DETAIL, answer: 'x'.repeat(3501) }
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: longDetail } : EDIT_OK))
    expect(await kbCommand([...editBase, '--category-id', '7'])).toBe(2)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(err).toContain('超长')
    expect(err).toContain('3500')
  })

  it('已存在快照目录权限过宽（0755）→ 退出 1 零写，不自行 chmod 用户目录', async () => {
    if (process.platform === 'win32') return
    const wideDir = join(home, 'wide-snapshots')
    mkdirSync(wideDir, { recursive: true })
    chmodSync(wideDir, 0o755)
    vi.stubEnv('QIYU_SNAPSHOT_DIR', wideDir)
    const spy = stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--question', '新问题', '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(errorOf().code).toBe('snapshot_write_failed')
    expect(String(errorOf().message)).toContain('权限过宽')
    expect(statSync(wideDir).mode & 0o777).toBe(0o755)
  })

  it('--answer "" 是显式改动项（空串允许）；changed 与 from 比较', async () => {
    stubRoutes(detailOrEdit)
    expect(await kbCommand([...editBase, '--answer', ''])).toBe(4)
    expect((errorOf().preview as Record<string, unknown>).answer).toBe('')
    expect((errorOf().changes as Record<string, Record<string, unknown>>).answer)
      .toEqual({ from: '旧答案', to: '', changed: true })
  })

  it('未点名字段在确认期间被他人修改：发送体取最新读取，changes 只列点名字段', async () => {
    let n = 0
    const spy = stubRoutes((path) => {
      if (path === WRITE_PATHS.detail) {
        n++
        return { code: 200, data: n === 1 ? DETAIL : { ...DETAIL, answer: '他人改的答案' } }
      }
      return EDIT_OK
    })
    expect(await kbCommand([...editBase, '--question', '改过的问题'])).toBe(4)
    expect((errorOf().preview as Record<string, unknown>).answer).toBe('旧答案')
    expect(Object.keys(errorOf().changes as object)).toEqual(['name'])
    out = ''; __resetBuckets()
    expect(await kbCommand([...editBase, '--question', '改过的问题', '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail, WRITE_PATHS.edit])
    const sent = bodiesOf(spy)[2]!
    expect(sent.answer).toBe('他人改的答案')
    expect(sent.name).toBe('改过的问题')
    expect((meta().snapshot as Record<string, unknown>).answer).toBe('他人改的答案')
  })

  it('发送后业务错误 → 错误信封带 snapshot + snapshot_file', async () => {
    const spy = stubRoutes((path) => {
      if (path === WRITE_PATHS.detail) return { code: 200, data: DETAIL }
      return { code: 14004, message: 'Not found param' }
    })
    expect(await kbCommand([...editBase, '--question', 'x', '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.edit])
    const e = errorOf()
    expect(e.kind).toBe('param')
    expect(e.snapshot).toEqual(DETAIL)
    expect(typeof e.snapshot_file).toBe('string')
    expect(existsSync(String(e.snapshot_file))).toBe(true)
  })

  it('发送后网络错误 → 退出 3，错误信封带 snapshot + snapshot_file + may_have_applied', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path === WRITE_PATHS.detail) {
        return Promise.resolve(new Response(JSON.stringify({ code: 200, data: DETAIL }),
          { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      return Promise.reject(new Error('fetch failed'))
    }))
    expect(await kbCommand([...editBase, '--question', 'x', '--yes'])).toBe(3)
    const e = errorOf()
    expect(e.kind).toBe('network')
    expect(e.snapshot).toEqual(DETAIL)
    expect(existsSync(String(e.snapshot_file))).toBe(true)
    // 写请求已发出 → 可能已被服务端执行：机器可读标记必须出现（2026-12-17 审计 P1）。
    // 重试由 Agent 判断，而判断依据不能再只有与 hint 相反的 `retryable: true`。
    expect(e.may_have_applied, '写族网络错误必须标 may_have_applied').toBe(true)
  })

  it('读前 getDetail 阶段的网络错误不带 may_have_applied（写请求还没发出）', async () => {
    // 同一命令，失败发生在写前读取：此时写请求根本没发，重发是安全的 ——
    // 标记若在这里也出现，就把「读失败」误报成「可能已执行」。
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('fetch failed'))))
    expect(await kbCommand([...editBase, '--question', 'x', '--yes'])).toBe(3)
    const e = errorOf()
    expect(e.kind).toBe('network')
    expect(e).not.toHaveProperty('may_have_applied')
  })

  it('写端点返回 14500 internal/retryable：failTagged 透传 may_have_applied 与 endpoint（2026-12-18 审计 P1 命令层）', async () => {
    // 命令层的序列化答案（CodeRabbit 问句）：classify 的 14500 分支产出 kind internal/
    // retryable:true，http.ts 的「危险且可重试」收口带 mayHaveApplied —— failTagged 必须
    // 原样透传到信封（不能因 kind 不是 network/rate_limit 而丢标记或丢 endpoint）。
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path === WRITE_PATHS.detail) {
        return Promise.resolve(new Response(JSON.stringify({ code: 200, data: DETAIL }),
          { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      return Promise.resolve(new Response(JSON.stringify({ code: 14500, message: 'Internal Error, retry later' }),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    }))
    expect(await kbCommand([...editBase, '--question', 'x', '--yes'])).toBe(1)
    const e = errorOf()
    expect(e.kind).toBe('internal')
    expect(e.retryable).toBe(true)
    expect(e.may_have_applied, '危险写族的 internal/retryable 必须带执行标记').toBe(true)
    expect(e.endpoint, '复核指引按 error.endpoint 选只读命令').toBe('ai.knowledge.editKnowledge')
  })
})

const NOSIM_OK = { code: 200, data: true }
const nosimBase = ['edit-nosim', '--robot-id', '1000001', '--knowledge-id', '9']
const detailOrNosim = (path: string): unknown => (
  path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : NOSIM_OK
)

describe('kb edit-nosim', () => {
  it('缺 --answers-json/--clear-answers 二选一 → 2 零 HTTP，提示用 kb edit', async () => {
    const spy = stubRoutes(detailOrNosim)
    expect(await kbCommand([...nosimBase, '--question', 'x'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('kb edit')
  })

  it('两个都给 → 2 零 HTTP；--answers-json 非法 JSON / 非数组 / 21 项 / 键含控制字符 → 2 零 HTTP（先于 getDetail）', async () => {
    const spy = stubRoutes(detailOrNosim)
    expect(await kbCommand([...nosimBase, '--question', 'x', '--answers-json', '[]', '--clear-answers'])).toBe(2)
    expect(await kbCommand([...nosimBase, '--question', 'x', '--answers-json', '{坏'])).toBe(2)
    expect(await kbCommand([...nosimBase, '--question', 'x', '--answers-json', '{"a":1}'])).toBe(2)
    expect(await kbCommand([...nosimBase, '--question', 'x', '--answers-json', JSON.stringify(Array.from({ length: 21 }, () => ({})))]))
      .toBe(2)
    expect(await kbCommand([...nosimBase, '--question', 'x', '--answers-json', JSON.stringify([{ 'a\u0007b': 1 }])])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('除规则答案外没有点名任何字段 → 2 零 HTTP（提示 kb channel-answer）', async () => {
    const spy = stubRoutes(detailOrNosim)
    expect(await kbCommand([...nosimBase, '--clear-answers'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('channel-answer')
  })

  it('当前条目 answer 超 3500 → 退出 2 零写（合并后长度校验）', async () => {
    const longDetail = { ...DETAIL, answer: 'x'.repeat(3501) }
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: longDetail } : NOSIM_OK))
    expect(await kbCommand([...nosimBase, '--clear-answers', '--category-id', '7'])).toBe(2)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(err).toContain('超长')
    expect(err).toContain('3500')
  })

  it('--yes：body 用 question 键（不是 name）；--answers-json 原样透传；ruleType 固定 1；snapshot 落盘', async () => {
    const answers = [{ type: 1, answer: '渠道答案', from: 2, userTagMatchType: 0 }]
    const spy = stubRoutes(detailOrNosim)
    expect(await kbCommand([...nosimBase, '--question', '新问题',
      '--answers-json', JSON.stringify(answers), '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.editNosim])
    const sent = bodiesOf(spy)[1]!
    expect(sent).toEqual({
      id: 9, robotId: 1000001, question: '新问题', answer: '旧答案', validitySwitch: 1, categoryId: 7,
      ruleType: 1, channelAnswers: answers,
    })
    expect(sent).not.toHaveProperty('name')
    expect(meta().endpoint).toBe('ai.knowledge.editKnowledgeNoSimilars')
    expect(meta().snapshot).toEqual(DETAIL)
    expect(typeof meta().snapshot_file).toBe('string')
    expect(existsSync(String(meta().snapshot_file))).toBe(true)
  })

  it('--clear-answers → channelAnswers:[]；changes.channelAnswers（from=getDetail.channelAnswer 或 null，changed:true）', async () => {
    const withChannel = { ...DETAIL, channelAnswer: { type: 1, data: [{ answer: '旧渠道答案', from: 1, userTagMatchType: 0 }] } }
    let spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: withChannel } : NOSIM_OK))
    expect(await kbCommand([...nosimBase, '--question', '新问题', '--clear-answers'])).toBe(4)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    let e = errorOf()
    expect(e.preview).toEqual({
      id: 9, robotId: 1000001, question: '新问题', answer: '旧答案', validitySwitch: 1, categoryId: 7,
      ruleType: 1, channelAnswers: [],
    })
    let ch = e.changes as Record<string, Record<string, unknown>>
    expect(ch.question).toEqual({ from: '旧问题', to: '新问题', changed: true })
    expect(ch.channelAnswers).toEqual({
      from: withChannel.channelAnswer, to: [], changed: true,
    })
    expect(ch).not.toHaveProperty('name')

    // 当前对象没有 channelAnswer 键 → from 为 null
    out = ''; __resetBuckets()
    spy = stubRoutes(detailOrNosim)
    expect(await kbCommand([...nosimBase, '--answer', '新答案', '--clear-answers'])).toBe(4)
    e = errorOf()
    ch = e.changes as Record<string, Record<string, unknown>>
    expect(ch.channelAnswers).toEqual({ from: null, to: [], changed: true })
    expect(ch).not.toHaveProperty('question')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('--yes 下 --clear-answers → 恰一次写且 channelAnswers 为 []', async () => {
    const spy = stubRoutes(detailOrNosim)
    expect(await kbCommand([...nosimBase, '--validity-switch', '0', '--clear-answers', '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.editNosim])
    expect(bodiesOf(spy)[1]).toMatchObject({ validitySwitch: 0, ruleType: 1, channelAnswers: [] })
  })

  it('not_found → 1 零写；无 --yes 确认信封带 snapshot/changes；--yes 落盘快照', async () => {
    let spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, message: 'success' } : NOSIM_OK))
    expect(await kbCommand([...nosimBase, '--question', 'x', '--clear-answers', '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])

    out = ''; __resetBuckets()
    spy = stubRoutes(detailOrNosim)
    expect(await kbCommand([...nosimBase, '--question', 'x', '--clear-answers'])).toBe(4)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    expect(errorOf().snapshot).toEqual(DETAIL)
    expect(errorOf().changes).toBeTruthy()
  })
})

const CH_ANS_OK = { code: 200, data: true }
const chAnsBase = ['channel-answer', '--robot-id', '1000001', '--knowledge-id', '9']
const detailOrChAns = (path: string): unknown => (
  path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : CH_ANS_OK
)

describe('kb channel-answer', () => {
  it('互斥/缺失 → 2 零 HTTP；--answers-json 非法 JSON / 非数组 / 21 项 / 键含控制字符 → 2 零 HTTP（先于 getDetail）', async () => {
    const spy = stubRoutes(detailOrChAns)
    expect(await kbCommand([...chAnsBase])).toBe(2)
    expect(await kbCommand([...chAnsBase, '--answers-json', '[]', '--clear-answers'])).toBe(2)
    expect(await kbCommand([...chAnsBase, '--answers-json', '{坏'])).toBe(2)
    expect(await kbCommand([...chAnsBase, '--answers-json', '{"a":1}'])).toBe(2)
    expect(await kbCommand([...chAnsBase, '--answers-json', JSON.stringify(Array.from({ length: 21 }, () => ({})))]))
      .toBe(2)
    expect(await kbCommand([...chAnsBase, '--answers-json', JSON.stringify([{ 'k\u0007ey': 'v' }])])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('无 --yes → 恰 1 次 getDetail + 0 写，退出 4；preview/snapshot 完整（无 changes 键）', async () => {
    const answers = [{ type: 1, answer: '渠道答案' }]
    const spy = stubRoutes(detailOrChAns)
    expect(await kbCommand([...chAnsBase, '--answers-json', JSON.stringify(answers)])).toBe(4)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    const e = errorOf()
    expect(e.kind).toBe('needs_confirmation')
    expect(e.target).toBe('ai.knowledge.editChannelAnswer')
    expect(e.preview).toEqual({ robotId: 1000001, knowledgeId: 9, ruleType: 1, channelAnswers: answers })
    expect(e.snapshot).toEqual(DETAIL)
    expect(e).not.toHaveProperty('changes')
  })

  it('--yes → detail + editChannelAnswer 各 1 次；body 逐键；--answers-json 原样透传', async () => {
    const answers = [{ type: 1, answer: '渠道答案', from: 2, userTagMatchType: 0 }]
    const spy = stubRoutes(detailOrChAns)
    expect(await kbCommand([...chAnsBase, '--answers-json', JSON.stringify(answers), '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.channelAnswer])
    expect(bodiesOf(spy)[1]).toEqual({
      robotId: 1000001, knowledgeId: 9, ruleType: 1, channelAnswers: answers,
    })
    expect(meta().endpoint).toBe('ai.knowledge.editChannelAnswer')
    expect(meta().applied).toEqual(bodiesOf(spy)[1])
    expect(meta().snapshot).toEqual(DETAIL)
    expect(existsSync(String(meta().snapshot_file))).toBe(true)
  })

  it('--clear-answers → channelAnswers:[]', async () => {
    const spy = stubRoutes(detailOrChAns)
    expect(await kbCommand([...chAnsBase, '--clear-answers', '--yes'])).toBe(0)
    expect(bodiesOf(spy)[1]).toEqual({ robotId: 1000001, knowledgeId: 9, ruleType: 1, channelAnswers: [] })
  })

  it('服务端快照含 C1（U+0085）：成功 meta.snapshot 净化成 ·，快照文件保留原值；预览快照同样净化', async () => {
    const rawDetail = { ...DETAIL, answer: 'x\u0085y', '坏\u0007键': [{ a: '\u009b31m' }] }
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: rawDetail } : CH_ANS_OK))
    expect(await kbCommand([...chAnsBase, '--clear-answers'])).toBe(4)
    expect(errorOf().snapshot).toEqual({ ...DETAIL, answer: 'x·y', '坏·键': [{ a: '·31m' }] })
    out = ''; __resetBuckets()
    expect(await kbCommand([...chAnsBase, '--clear-answers', '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail, WRITE_PATHS.channelAnswer])
    expect(meta().snapshot).toEqual({ ...DETAIL, answer: 'x·y', '坏·键': [{ a: '·31m' }] })
    const file = JSON.parse(readFileSync(String(meta().snapshot_file), 'utf8')) as { items: unknown[] }
    expect(file.items).toEqual([rawDetail])
  })

  it('not_found → 1 零写', async () => {
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, message: 'success' } : CH_ANS_OK))
    expect(await kbCommand([...chAnsBase, '--clear-answers', '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
  })
})

const D12 = { ...DETAIL, id: 12, name: '问题12' }
const HASH_2IDS = '2f34247ce24ceb8e3141c6924f85f55ac51e63115bfb6745aebd511c3f9a8b75'
/** 写凭证配置（0600：含凭证的配置过宽会被 config_insecure 拒绝），供档位标签用例用。 */
function writeCredConfig(obj: unknown): void {
  const dir = join(home, '.config', 'qiyu')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(obj))
  chmodSync(join(dir, 'config.json'), 0o600)
}
const deleteBase = ['delete', '--robot-id', '1000001']
const detailById = (body: Record<string, unknown>): unknown => (
  body.knowledgeId === 12 ? { code: 200, data: D12 } : { code: 200, data: DETAIL }
)
const detailLookup = (path: string, body: Record<string, unknown>): unknown => (
  path === WRITE_PATHS.detail ? detailById(body) : { code: 200, data: [] }
)

describe('kb delete', () => {
  it('纯参数：缺/不匹配 confirm-delete、重复 id、超 10、无 id、--yes 缺 confirm-snapshot、数值非法 → 2 零 HTTP', async () => {
    const spy = stubRoutes(detailLookup)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9'])).toBe(2)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '2'])).toBe(2)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--knowledge-id', '9', '--confirm-delete', '2'])).toBe(2)
    const eleven = Array.from({ length: 11 }, (_, i) => ['--knowledge-id', String(i + 1)]).flat()
    expect(await kbCommand([...deleteBase, ...eleven, '--confirm-delete', '11'])).toBe(2)
    expect(await kbCommand([...deleteBase, '--confirm-delete', '1'])).toBe(2)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1', '--yes'])).toBe(2)
    expect(await kbCommand(['delete', '--robot-id', 'abc', '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(2)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', 'x'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('preview（无 --yes）：N 次 getDetail + 0 写，退出 4；snapshot 数组按请求顺序、snapshot_hash 固定夹具；不需要 confirm-snapshot', async () => {
    const spy = stubRoutes(detailLookup)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9', '--confirm-delete', '2'])).toBe(4)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail])
    const e = errorOf()
    expect(e.kind).toBe('needs_confirmation')
    expect(e.target).toBe('ai.knowledge.deleteKnowledges')
    expect(e.preview).toEqual({ robotId: 1000001, knowledgeIds: [12, 9] })
    expect(e.snapshot).toEqual([D12, DETAIL])
    expect(e.snapshot_hash).toBe(HASH_2IDS)
    expect(e).not.toHaveProperty('profile')
    expect(existsSync(join(home, 'snapshots')), '确认阶段不落盘').toBe(false)
    expect(String(e.hint)).toContain('snapshot_hash')
    expect(String(e.hint)).toContain('并发修改')
    // 指纹绑定凭证身份（Codex recheck14 P1）→ hint 必须写明机制拦截而非仅靠人工纪律
    expect(String(e.hint)).toContain('指纹绑定凭证身份')
    expect(String(e.hint)).toContain('hash 不符 → 退出 4 重新确认')
    expect(String(e.hint)).toContain('只换 QIYU_APP_SECRET 不换 appKey 视为同一应用')
    // 限定：同一 appKey + 同一标签（同一租户）时确认继续有效，不得把合法确认也拒了（CR recheck15 F1）
    expect(String(e.hint)).toContain('同一 appKey + 同一标签 = 同一租户 → 确认继续有效')

    // 无 --yes 时给了 --confirm-snapshot 也不校验（仍按 preview 处理）
    out = ''; __resetBuckets()
    const spy2 = stubRoutes(detailLookup)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9',
      '--confirm-delete', '2', '--confirm-snapshot', 'bogus'])).toBe(4)
    expect(errorOf().snapshot_hash).toBe(HASH_2IDS)
    expect(pathsOf(spy2)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail])
  })

  it('--yes 匹配 hash → N 读 + 1 写；body 逐键；部分失败形状判定；快照落盘；成功 meta 净化', async () => {
    const spy = stubRoutes((path, body) => {
      if (path === WRITE_PATHS.detail) return detailById(body)
      return { code: 200, data: [9] } // 失败列表只有 9 → 12 成功
    })
    expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9',
      '--confirm-delete', '2', '--confirm-snapshot', HASH_2IDS, '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail, WRITE_PATHS.delete])
    expect(bodiesOf(spy)[2]).toEqual({ robotId: 1000001, knowledgeIds: [12, 9] })
    expect(meta().endpoint).toBe('ai.knowledge.deleteKnowledges')
    expect(meta().applied).toEqual({ robotId: 1000001, knowledgeIds: [12, 9] })
    expect(meta().unverified_endpoint).toBe(true)
    expect(meta().snapshot).toEqual([D12, DETAIL])
    expect(meta().result).toEqual({ status: 'ok', requested: 2, deleted: 1, failed: [9] })
    const file = String(meta().snapshot_file)
    expect(existsSync(file)).toBe(true)
    const content = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(content.endpoint).toBe('ai.knowledge.deleteKnowledges')
    expect(content.robot_id).toBe(1_000_001)
    expect(content.profile).toBe('default')
    expect(content.items).toEqual([D12, DETAIL])
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('hash 不匹配（第二次读回内容变化）→ 退出 4 + 新 snapshot_hash + 0 写', async () => {
    const seen = new Map<number, number>()
    const spy = stubRoutes((path, body) => {
      if (path === WRITE_PATHS.detail) {
        const id = Number(body.knowledgeId)
        const n = (seen.get(id) ?? 0) + 1
        seen.set(id, n)
        if (n === 1) return detailById(body)
        return { code: 200, data: id === 12 ? D12 : { ...DETAIL, answer: '被他人改过' } }
      }
      return { code: 200, data: [] }
    })
    // 第一次无 --yes 拿旧 hash
    expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9', '--confirm-delete', '2'])).toBe(4)
    const oldHash = errorOf().snapshot_hash
    expect(oldHash).toBe(HASH_2IDS)
    out = ''; __resetBuckets()
    // 第二次 --yes 用旧 hash，但读回内容变了
    expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9',
      '--confirm-delete', '2', '--confirm-snapshot', HASH_2IDS, '--yes'])).toBe(4)
    expect(pathsOf(spy)).toEqual([
      WRITE_PATHS.detail, WRITE_PATHS.detail,
      WRITE_PATHS.detail, WRITE_PATHS.detail,
    ])
    const e = errorOf()
    expect(e.kind).toBe('needs_confirmation')
    expect(e.target).toBe('ai.knowledge.deleteKnowledges')
    expect(e.snapshot).toEqual([D12, { ...DETAIL, answer: '被他人改过' }])
    expect(typeof e.snapshot_hash).toBe('string')
    expect(e.snapshot_hash).not.toBe(HASH_2IDS)
    expect(String(e.snapshot_hash)).toMatch(/^[0-9a-f]{64}$/)
    expect(String(e.hint)).toContain('重新确认')
  })

  it('内容指纹确定性夹具与绑定：键序无关、绑定 robotId 与 profileLabel、snapshotFileName 格式', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}')
    const entries = [{ id: 12, data: D12 }, { id: 9, data: DETAIL }]
    expect(computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), entries)).toBe(HASH_2IDS)
    // 数组保持原序；input 条目顺序无关（按 id 升序）
    expect(computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [...entries].reverse())).toBe(HASH_2IDS)
    expect(computeSnapshotHash(1000002, 'default', credentialIdentityOf('k-test'), entries)).not.toBe(HASH_2IDS)
    expect(computeSnapshotHash(1000001, 'staging', credentialIdentityOf('k-test'), entries)).not.toBe(HASH_2IDS)
    // 键序不同、语义相同的 data 得到同一 hash；键序必须真的不同（展开同名键不会改顺序）
    const reordered = Object.fromEntries(Object.entries(DETAIL).reverse())
    expect(Object.keys(reordered)).not.toEqual(Object.keys(DETAIL))
    expect(canonicalJson(reordered)).toBe(canonicalJson(DETAIL))
    expect(computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: reordered }]))
      .toBe(computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }]))
    const fixed = Date.UTC(2026, 11, 16, 2, 3, 4, 5)
    expect(snapshotFileName(fixed, 'abcd1234')).toBe('kb-20261216T020304005Z-abcd1234.json')
    expect(snapshotFileName(fixed, 'abcd1234', 2)).toBe('kb-20261216T020304005Z-abcd1234-2.json')
  })

  it('哈希绑定 QIYU_PROFILE 档位标签：profile=staging 的 hash 与 default 不同，落盘 profile 记录 staging', async () => {
    // ⚠️ 环境凭证必须清空：2026-12-17 起「环境凭证 + QIYU_PROFILE」是**用法冲突**
    // （退出码 2，两个载体同一种冲突）—— 那条冲突的用例在 credentials-source.test.ts。
    // 本例要验的是「档位标签按 QIYU_PROFILE 选中的那一档」，故凭证来自该档的文件配置。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    vi.stubEnv('QIYU_PROFILE', 'staging')
    writeCredConfig({
      profiles: {
        staging: { credentials: { appKey: 'sk-staging', appSecret: 'ss-staging' } },
        default: { credentials: { appKey: 'dk-default', appSecret: 'ds-default' } },
      },
    })
    const expected = computeSnapshotHash(1000001, 'staging', credentialIdentityOf('sk-staging'), [{ id: 9, data: DETAIL }])
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(4)
    expect(errorOf().snapshot_hash).toBe(expected)
    expect(String((spy.mock.calls[0] as unknown[])[0])).toContain('appKey=sk-staging')
    out = ''; __resetBuckets()
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', expected, '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail, WRITE_PATHS.delete])
    const content = JSON.parse(readFileSync(String(meta().snapshot_file), 'utf8')) as Record<string, unknown>
    expect(content.profile).toBe('staging')
    // 图例必须披露：凭证身份在 hash 绑定内（Codex recheck14 P1），并写明只换 appSecret 不失配
    const notes = meta().field_notes as Record<string, string>
    expect(String(notes.snapshot_hash)).toContain('凭证身份')
    expect(String(notes.snapshot_hash)).toContain('本次实际发送所用 appKey 的 sha256 摘要')
    expect(String(notes.snapshot_hash)).toContain('不回显也不落盘 appKey 原文')
    expect(String(notes.snapshot_hash)).toContain('只换 QIYU_APP_SECRET 不换 appKey 视为同一应用')
    expect(String(notes.snapshot_hash)).not.toContain('不在绑定内')
    // 标签与实际选档同源（含 defaultProfile）→ 换档的路径也必须点名（2026-12-17 审计）
    expect(String(notes.snapshot_hash)).toContain('--profile > QIYU_PROFILE > 配置 defaultProfile > default，与实际选档同源')
    expect(String(notes.snapshot_hash)).toContain('档位标签（--profile / QIYU_PROFILE / 配置 defaultProfile）')
    expect(String(notes.snapshot_hash)).toContain('在环境凭证与文件凭证之间切换来源')
    // 限定到「appKey 或标签变了才失配」——同一 appKey+同一标签（同租户）确认继续有效（CR recheck15 F1）
    expect(String(notes.snapshot_hash)).toContain('只有 appKey 或标签因此不同才失配（同一 appKey + 同一标签 = 同一租户 → 确认继续有效')
  })

  it('环境凭证 ↔ 文件默认档（同一 appKey、同一标签）→ snapshot_hash 不变、确认继续有效（CR recheck15 F1）', async () => {
    // 文案从「换来源一定失配」限定为「appKey 或标签变了才失配」的可执行答案：
    // 预览用环境凭证 k-test（标签 default），重跑改用文件默认档但 appKey 也是 k-test ——
    // 凭证身份与档位标签都没变（同一租户），旧 --confirm-snapshot 必须继续有效，不得误拒。
    const expected = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }])
    let spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(4)
    expect(errorOf().snapshot_hash).toBe(expected)
    out = ''; __resetBuckets()
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    // 文件档同一 appKey、**不同 appSecret**：身份只取 appKey → hash 不变、旧确认仍有效
    //（变异：把 appSecret 也掺进身份 → 本用例变红）
    writeCredConfig({ profiles: { default: { credentials: { appKey: 'k-test', appSecret: 's-file-other' } } } })
    spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', expected, '--yes'])).toBe(0)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.delete])
  })

  it('同标签下切换环境凭证改变 snapshot_hash（凭证身份在绑定内）→ --yes 用旧 hash 退出 4 零写（Codex recheck14 P1）', async () => {
    // 事故形态：预览在租户 A（环境凭证 k-test，profileLabel=default），确认与 --yes 重跑之间
    // 换成租户 B 的环境凭证（profileLabel 仍是 default）；若指纹不含凭证身份，同 robotId +
    // 同内容会重新算出同一个 hash，删除就落到租户 B。修法：hash 输入含 credentialIdentityOf(appKey)。
    const hashA = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }])
    const hashB = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-other'), [{ id: 9, data: DETAIL }])
    expect(hashB).not.toBe(hashA)
    let spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(4)
    expect(errorOf().snapshot_hash).toBe(hashA)
    out = ''; __resetBuckets()
    vi.stubEnv('QIYU_APP_KEY', 'k-other'); vi.stubEnv('QIYU_APP_SECRET', 's-other')
    spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', hashA, '--yes'])).toBe(4)
    expect(pathsOf(spy), '失配必须零写（只有 detail 重读）').toEqual([WRITE_PATHS.detail])
    const e = errorOf()
    expect(e.snapshot_hash).toBe(hashB)
    expect(String(e.message)).toContain('凭证身份')
    expect(String(e.hint)).toContain('回到与预览同一套凭证')
  })

  it('同一 appKey 只换 appSecret 不改变 snapshot_hash（凭证身份按 appKey 摘要，同一应用）', async () => {
    const expected = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }])
    vi.stubEnv('QIYU_APP_SECRET', 's-rotated')
    stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(4)
    expect(errorOf().snapshot_hash).toBe(expected)
  })

  it('配置 defaultProfile=prod（无 flag/env 档）：标签与凭证选档同源——hash 与落盘 profile 都记 prod', async () => {
    // 此前 profileLabelOf 只按 flag/QIYU_PROFILE 解析 → 标签记 default，凭证却来自 prod 档（错档）。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    writeCredConfig({
      defaultProfile: 'prod',
      profiles: { prod: { credentials: { appKey: 'pk-prod', appSecret: 'ps-prod' } } },
    })
    const expected = computeSnapshotHash(1000001, 'prod', credentialIdentityOf('pk-prod'), [{ id: 9, data: DETAIL }])
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(4)
    expect(errorOf().snapshot_hash).toBe(expected)
    expect(String((spy.mock.calls[0] as unknown[])[0])).toContain('appKey=pk-prod')
    out = ''; __resetBuckets()
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', expected, '--yes'])).toBe(0)
    const content = JSON.parse(readFileSync(String(meta().snapshot_file), 'utf8')) as Record<string, unknown>
    expect(content.profile).toBe('prod')
  })

  it('读期间配置文件被改档：标签仍绑定**取凭证时**的那一档（不二次读配置）', async () => {
    // 事故形态（CodeRabbit 2026-12-17）：先按 prod 取到凭证，再在 getDetail 之后另读一次
    // 配置算标签 —— 这一读撞上并发改写就会给出 beta，于是「prod 的凭证 + beta 的标签」
    // 落进同一个快照与 snapshot_hash，beta 侧的人工确认会匹配上 prod 凭证算出的指纹，
    // 把删除发到另一个租户的同一 robotId。修法：标签与凭证出自同一次解析。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    writeCredConfig({
      defaultProfile: 'prod',
      profiles: {
        prod: { credentials: { appKey: 'pk-prod', appSecret: 'ps-prod' } },
        beta: { credentials: { appKey: 'bk-beta', appSecret: 'bs-beta' } },
      },
    })
    const rewritten = JSON.stringify({
      defaultProfile: 'beta',
      profiles: {
        prod: { credentials: { appKey: 'pk-prod', appSecret: 'ps-prod' } },
        beta: { credentials: { appKey: 'bk-beta', appSecret: 'bs-beta' } },
      },
    })
    const prodCfg = {
      defaultProfile: 'prod',
      profiles: {
        prod: { credentials: { appKey: 'pk-prod', appSecret: 'ps-prod' } },
        beta: { credentials: { appKey: 'bk-beta', appSecret: 'bs-beta' } },
      },
    }
    const spy = stubRoutes((path) => {
      if (path === WRITE_PATHS.detail) {
        // 在写前读取的 await 之内改写配置：二次读配置的实现会因此拿到 beta。
        writeFileSync(join(home, '.config', 'qiyu', 'config.json'), rewritten)
        chmodSync(join(home, '.config', 'qiyu', 'config.json'), 0o600)
        return { code: 200, data: DETAIL }
      }
      return { code: 200, data: [] }
    })
    const prodHash = computeSnapshotHash(1000001, 'prod', credentialIdentityOf('pk-prod'), [{ id: 9, data: DETAIL }])
    writeCredConfig(prodCfg)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1'])).toBe(4)
    expect(String((spy.mock.calls[0] as unknown[])[0])).toContain('appKey=pk-prod')
    expect(errorOf().snapshot_hash).toBe(prodHash)
    expect(errorOf().snapshot_hash, '标签跟着改写后的配置走 = 二次读配置的 TOCTOU 回归')
      .not.toBe(computeSnapshotHash(1000001, 'beta', credentialIdentityOf('bk-beta'), [{ id: 9, data: DETAIL }]))
    out = ''; __resetBuckets()
    // 上一轮读已经把配置改写成 beta：重跑前先复位，让「读期间改档」在每一轮都发生一次。
    writeCredConfig(prodCfg)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', prodHash, '--yes'])).toBe(0)
    const content = JSON.parse(readFileSync(String(meta().snapshot_file), 'utf8')) as Record<string, unknown>
    expect(content.profile).toBe('prod')
    // Codex 2026-12-17 复审指出的缺口：上面只钉了标签与 hash，没钉**发出那一枪用的是谁的凭证**。
    // 若将来把凭证解析也挪到读之后（重新解析成 beta 档），hash 仍是 prod、删除却发往 beta 租户。
    const deleteIdx = pathsOf(spy)
      .map((p, i) => (p === WRITE_PATHS.delete ? i : -1))
      .filter((i) => i >= 0)
    expect(deleteIdx, 'preview 轮不写，只有 --yes 轮发出一次删除').toHaveLength(1)
    expect(String((spy.mock.calls[deleteIdx[0] as number] as unknown[])[0]),
      '写请求的凭证必须是 prod 档（否则指纹与发枪指向两个租户）').toContain('appKey=pk-prod')
  })

  it('读期间具名档 appKey 被改写：指纹与发枪仍用同一次解析的凭证（CodeRabbit recheck18 major）', async () => {
    // CR-A 问：getDetail pending 期间把所选 --profile 档的 appKey 从 A 换成 B，
    // 会不会「A 的 hash + B 的凭证发删」？答案取决于是否全程用同一个 creds 对象。
    // 本用例直接改写该档的 appKey（比只改 defaultProfile 更尖锐：连显式档都换了身份）。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    const writeProfile = (key: string): void => writeCredConfig({
      profiles: { prod: { credentials: { appKey: key, appSecret: 'ps-prod' } } },
    })
    writeProfile('pk-prod')
    const spy = stubRoutes((path) => {
      if (path === WRITE_PATHS.detail) {
        // 在 getDetail 的 await 之内改写凭证档：二次解析凭证的实现会因此拿到 beta。
        writeProfile('bk-beta')
        return { code: 200, data: DETAIL }
      }
      return { code: 200, data: [] }
    })
    const prodHash = computeSnapshotHash(1000001, 'prod', credentialIdentityOf('pk-prod'), [{ id: 9, data: DETAIL }])
    const args = [...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1', '--profile', 'prod']
    expect(await kbCommand(args)).toBe(4)
    expect(errorOf().snapshot_hash).toBe(prodHash)
    expect(errorOf().snapshot_hash, 'hash 不得跟随读期间改写后的 appKey')
      .not.toBe(computeSnapshotHash(1000001, 'prod', credentialIdentityOf('bk-beta'), [{ id: 9, data: DETAIL }]))
    out = ''; __resetBuckets()
    writeProfile('pk-prod')
    expect(await kbCommand([...args, '--confirm-snapshot', prodHash, '--yes'])).toBe(0)
    const deleteIdx = pathsOf(spy).map((p, i) => (p === WRITE_PATHS.delete ? i : -1)).filter((i) => i >= 0)
    expect(deleteIdx, '确认轮只发出一次删除').toHaveLength(1)
    const deleteUrl = String((spy.mock.calls[deleteIdx[0] as number] as unknown[])[0])
    expect(deleteUrl, '删除请求的 appKey 必须是 getDetail 之前选定的那一个').toContain('appKey=pk-prod')
    expect(deleteUrl, '删除请求不得使用读期间改写后的 appKey').not.toContain('appKey=bk-beta')
  })

  it('--profile 具名档成功路径：error.profile 回显、hash 与落盘 profile 绑定具名档、appKey 来自该档', async () => {
    // 环境凭证清空才能用 --profile（并存会被互斥拒绝）；此前所有用例都只走互斥分支，成功路径零覆盖。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    writeCredConfig({
      profiles: {
        beta: { credentials: { appKey: 'bk-beta', appSecret: 'bs-beta' } },
        other: { credentials: { appKey: 'ok-other', appSecret: 'os-other' } },
      },
    })
    const expected = computeSnapshotHash(1000001, 'beta', credentialIdentityOf('bk-beta'), [{ id: 9, data: DETAIL }])
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1', '--profile', 'beta'])).toBe(4)
    expect(errorOf().profile).toBe('beta')
    expect(errorOf().snapshot_hash).toBe(expected)
    expect(String((spy.mock.calls[0] as unknown[])[0])).toContain('appKey=bk-beta')
    out = ''; __resetBuckets()
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', expected, '--yes', '--profile', 'beta'])).toBe(0)
    const content = JSON.parse(readFileSync(String(meta().snapshot_file), 'utf8')) as Record<string, unknown>
    expect(content.profile).toBe('beta')
  })

  it('响应形状矩阵：[] 全成功；false/null/缺 data/字符串数组/请求外 id → unknown + warning，绝不报全部成功', async () => {
    const hash1 = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }])
    const okHandler = (path: string): unknown => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] })
    let spy = stubRoutes(okHandler)
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', hash1, '--yes'])).toBe(0)
    expect(meta().result).toEqual({ status: 'ok', requested: 1, deleted: 1, failed: [] })
    expect(meta()).not.toHaveProperty('warning')

    const unknownResponses: unknown[] = [
      { code: 200, data: false },
      { code: 200, data: null },
      { code: 200, message: 'success' },
      { code: 200, data: ['9'] },
      { code: 200, data: [99] },
    ]
    for (const raw of unknownResponses) {
      out = ''; __resetBuckets()
      spy = stubRoutes((path, body) => (path === WRITE_PATHS.detail ? detailById(body) : raw))
      expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
        '--confirm-snapshot', hash1, '--yes']), JSON.stringify(raw)).toBe(0)
      expect(pathsOf(spy), JSON.stringify(raw)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.delete])
      const r = meta().result as Record<string, unknown>
      expect(r, JSON.stringify(raw)).toEqual({ status: 'unknown' })
      expect(r).not.toHaveProperty('deleted')
      expect(String(meta().warning)).toContain('无法判定')
    }
  })

  it('响应形状：重复失败 id / 失败数超过请求数 → unknown（不输出负数 deleted）', async () => {
    for (const raw of [{ code: 200, data: [9, 9] }, { code: 200, data: [12, 9, 9] }]) {
      out = ''; __resetBuckets()
      const spy = stubRoutes((path, body) => (path === WRITE_PATHS.detail ? detailById(body) : raw))
      expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9',
        '--confirm-delete', '2', '--confirm-snapshot', HASH_2IDS, '--yes']), JSON.stringify(raw)).toBe(0)
      expect(pathsOf(spy), JSON.stringify(raw)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail, WRITE_PATHS.delete])
      const r = meta().result as Record<string, unknown>
      expect(r, JSON.stringify(raw)).toEqual({ status: 'unknown' })
      expect(r).not.toHaveProperty('deleted')
      expect(String(meta().warning)).toContain('无法判定')
    }
  })

  it('快照文件独占创建：同名已存在 → 追加 -2 后缀，绝不覆盖既有恢复记录', async () => {
    const fixed = Date.UTC(2026, 11, 16, 2, 3, 4, 5)
    const hash = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }])
    const dir = join(home, 'snapshots')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700) // 现有目录也必须 0700（产品判据）；夹具不依赖宿主 umask
    const existing = join(dir, snapshotFileName(fixed, hash.slice(0, 8)))
    writeFileSync(existing, 'OLD')
    vi.spyOn(Date, 'now').mockReturnValue(fixed)
    stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', hash, '--yes'])).toBe(0)
    const file = String(meta().snapshot_file)
    expect(file).not.toBe(existing)
    expect(file.endsWith('-2.json')).toBe(true)
    expect(readFileSync(existing, 'utf8')).toBe('OLD')
    const content = JSON.parse(readFileSync(file, 'utf8')) as { items: unknown[] }
    expect(content.items).toEqual([DETAIL])
  })

  it('落盘失败 → 退出 1、零写、错误信封带 snapshot', async () => {
    const blocker = join(home, 'blocker')
    writeFileSync(blocker, 'not a dir')
    vi.stubEnv('QIYU_SNAPSHOT_DIR', join(blocker, 'sub'))
    const hash = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }])
    const spy = stubRoutes((path) => (path === WRITE_PATHS.detail ? { code: 200, data: DETAIL } : { code: 200, data: [] }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', hash, '--yes'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail])
    const e = errorOf()
    expect(e.code).toBe('snapshot_write_failed')
    expect(e.snapshot).toEqual([DETAIL])
    expect(e).not.toHaveProperty('snapshot_file')
    expect(String(e.message)).toContain('落盘失败')
    // hint 不得把失败一律归因成「权限与磁盘空间」—— 成因在 message 里，hint 要按成因给动作
    expect(String(e.hint)).toContain('按 message 点名的成因处理')
    expect(String(e.hint)).toContain('不是普通文件')
  })

  it('发送后网络错误 → 退出 3，错误信封带 snapshot 数组 + snapshot_file', async () => {
    const hash = computeSnapshotHash(1000001, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: DETAIL }])
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path === WRITE_PATHS.detail) {
        return Promise.resolve(new Response(JSON.stringify({ code: 200, data: DETAIL }),
          { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      return Promise.reject(new Error('fetch failed'))
    }))
    expect(await kbCommand([...deleteBase, '--knowledge-id', '9', '--confirm-delete', '1',
      '--confirm-snapshot', hash, '--yes'])).toBe(3)
    const e = errorOf()
    expect(e.kind).toBe('network')
    expect(e.snapshot).toEqual([DETAIL])
    expect(existsSync(String(e.snapshot_file))).toBe(true)
  })

  it('读取失败（第 k 个 not_found / 网络错误）→ 整单拒发并点名失败 id，零写', async () => {
    let spy = stubRoutes((path, body) => {
      if (path !== WRITE_PATHS.detail) return { code: 200, data: [] }
      if (body.knowledgeId === 9) return { code: 200, message: 'success' }
      return { code: 200, data: D12 }
    })
    expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9', '--confirm-delete', '2'])).toBe(1)
    expect(pathsOf(spy)).toEqual([WRITE_PATHS.detail, WRITE_PATHS.detail])
    expect(String(errorOf().message)).toContain('id=9')

    out = ''; __resetBuckets()
    // 12 先读成功；9 的网络失败用自定义 fetch 注入
    const detail9Calls = { n: 0 }
    const trace: Array<{ path: string; kid: unknown }> = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      trace.push({ path, kid: body.knowledgeId })
      if (path === WRITE_PATHS.detail && body.knowledgeId === 12) {
        return Promise.resolve(new Response(JSON.stringify({ code: 200, data: D12 }),
          { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      if (path === WRITE_PATHS.detail && body.knowledgeId === 9) {
        detail9Calls.n++
        return Promise.reject(new Error('fetch failed'))
      }
      return Promise.resolve(new Response(JSON.stringify({ code: 200, data: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    }))
    // 走 --yes + 未变夹具的合法 hash：若读失败后仍发删除请求，下面的 trace 断言会失败
    expect(await kbCommand([...deleteBase, '--knowledge-id', '12', '--knowledge-id', '9',
      '--confirm-delete', '2', '--confirm-snapshot', HASH_2IDS, '--yes'])).toBe(3)
    // 只读调用遇网络错误自动重试 2 次（spec §4.3 计数口径）：1 次逻辑读 = 3 次出站请求
    expect(detail9Calls.n).toBe(3)
    expect(trace).toEqual([
      { path: WRITE_PATHS.detail, kid: 12 },
      { path: WRITE_PATHS.detail, kid: 9 },
      { path: WRITE_PATHS.detail, kid: 9 },
      { path: WRITE_PATHS.detail, kid: 9 },
    ])
    expect(String(errorOf().message)).toContain('id=9')
    expect(errorOf().kind).toBe('network')
  })
})

describe('kb answer', () => {
  it('映射 robotId + questionName；data 透传 {answer}；meta.applied 回显', async () => {
    const spy = stubFetch({ code: 200, data: { answer: '到订单页申请退款' } })
    expect(await kbCommand(['answer', '--robot-id', '1000001', '--question', '怎么退款'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1000001, questionName: '怎么退款' })
    expect(data()).toEqual({ answer: '到订单页申请退款' })
    expect(meta().endpoint).toBe('robot.data.queryStandardByEffectiveQuestion')
    expect(meta().applied).toEqual({ robot_id: 1000001, question: '怎么退款' })
  })

  it('缺必填 → 2 零 HTTP；数值非法 → 2 零 HTTP', async () => {
    const spy = stubFetch({ code: 200, data: {} })
    expect(await kbCommand(['answer', '--robot-id', '1'])).toBe(2)
    expect(await kbCommand(['answer', '--question', 'q'])).toBe(2)
    expect(await kbCommand(['answer', '--robot-id', 'x', '--question', 'q'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('缺 data → not_found + 完全匹配 warning（不误报成功有数据）', async () => {
    stubFetch({ code: 200, message: 'success' })
    expect(await kbCommand(['answer', '--robot-id', '1', '--question', '怎么退款'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(String(meta().warning)).toContain('完全匹配')
  })
})

describe('kb common', () => {
  const COMMON_PAYLOAD = { groupQuestions: [1], questionGuide: [2], questionList: [{ question: 'q' }], robotId: 1000001 }
  it('映射 robotId / fromType（都可省）；data 原载荷透传', async () => {
    let spy = stubFetch({ code: 200, data: COMMON_PAYLOAD })
    expect(await kbCommand(['common', '--robot-id', '1000001', '--from-type', 'web'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1000001, fromType: 'web' })
    expect(data()).toEqual(COMMON_PAYLOAD)
    expect(meta().endpoint).toBe('robot.session.commonQuestions')
    expect(meta().applied).toEqual({ robot_id: 1000001, from_type: 'web' })

    out = ''; __resetBuckets()
    spy = stubFetch({ code: 200, data: COMMON_PAYLOAD })
    expect(await kbCommand(['common'])).toBe(0)
    expect(bodyOf(spy)).toEqual({})
    expect(meta().applied).toEqual({ robot_id: null, from_type: null })
  })

  it('robot-id 非法 → 2 零 HTTP；空数组载荷透传并标 not_found（与 kb 读族同口径）', async () => {
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['common', '--robot-id', 'abc'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    out = ''
    expect(await kbCommand(['common'])).toBe(0)
    expect(data()).toEqual([])
    expect(meta().not_found).toBe(true)
  })
})

describe('kb associate', () => {
  const ASSOC_PAYLOAD = { content: '怎么退款', questionList: [{ id: 1, question: '退款流程', type: 1 }], robotId: 1000001 }
  it('映射 content + robotId；必填缺失/数值非法 → 2 零 HTTP', async () => {
    let spy = stubFetch({ code: 200, data: ASSOC_PAYLOAD })
    expect(await kbCommand(['associate', '--content', '怎么退款', '--robot-id', '1000001'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1000001, content: '怎么退款' })
    expect(data()).toEqual(ASSOC_PAYLOAD)
    expect(meta().endpoint).toBe('robot.session.msgAssociate')
    expect(meta().applied).toEqual({ content: '怎么退款', robot_id: 1000001 })

    const spy2 = stubFetch({ code: 200, data: ASSOC_PAYLOAD })
    expect(await kbCommand(['associate', '--robot-id', '1'])).toBe(2)
    expect(await kbCommand(['associate', '--content', 'x', '--robot-id', 'abc'])).toBe(2)
    expect(spy2).not.toHaveBeenCalled()
  })

  it('无 data 空报文（D-nf）→ not_found + warning（空报文即查无此物，不静默当成功）', async () => {
    stubFetch({ code: 200 })
    expect(await kbCommand(['associate', '--content', '怎么退款'])).toBe(0)
    expect(data()).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(String(meta().warning)).toContain('没有关联到任何问题')
  })
})

describe('kb hot', () => {
  it('映射 robotId + categoryName 数组 + limit（默认 10 显式发送）；data 原载荷', async () => {
    let spy = stubFetch({ code: 200, data: [{ question: '问题一' }] })
    expect(await kbCommand(['hot', '--robot-id', '1000001', '--category-name', '售前', '--category-name', '退款'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1000001, categoryName: ['售前', '退款'], limit: 10 })
    expect(data()).toEqual([{ question: '问题一' }])
    expect(meta().endpoint).toBe('robot.data.getQuestionsByCategoryName')
    expect(meta().applied).toEqual({ robot_id: 1000001, category_names: ['售前', '退款'], limit: 10 })

    out = ''; __resetBuckets()
    spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['hot', '--robot-id', '1', '--category-name', '售前', '--limit', '50'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ robotId: 1, categoryName: ['售前'], limit: 50 })
    expect(meta().applied).toMatchObject({ limit: 50 })
  })

  it('缺必填 / >5 级 / limit 越界 → 2 零 HTTP', async () => {
    const spy = stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['hot', '--category-name', 'a'])).toBe(2)
    expect(await kbCommand(['hot', '--robot-id', '1'])).toBe(2)
    expect(await kbCommand(['hot', '--robot-id', '1', '--category-name', 'a', '--category-name', 'b',
      '--category-name', 'c', '--category-name', 'd', '--category-name', 'e', '--category-name', 'f'])).toBe(2)
    expect(await kbCommand(['hot', '--robot-id', '1', '--category-name', 'a', '--limit', '0'])).toBe(2)
    expect(await kbCommand(['hot', '--robot-id', '1', '--category-name', 'a', '--limit', '1001'])).toBe(2)
    expect(await kbCommand(['hot', '--robot-id', '1', '--category-name', 'a', '--limit', 'abc'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
  })

  it('空数组是成功结果：not_found + 近 6 天窗口 warning（不等于分类无知识）', async () => {
    stubFetch({ code: 200, data: [] })
    expect(await kbCommand(['hot', '--robot-id', '1', '--category-name', '售前'])).toBe(0)
    expect(data()).toEqual([])
    expect(meta().not_found).toBe(true)
    expect(String(meta().warning)).toContain('近 6 天')
    expect(String(meta().warning)).toContain('不等于该分类没有知识')
  })
})
