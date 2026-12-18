// tests/commands/ticket.test.ts —— 2026-12-01 工单写命令族：`qiyu ticket <sub>`。
//
// 形态沿 tests/commands/kb.test.ts：隔离 HOME + fetch 打桩 + spy stdout/stderr；
// 名称解析用临时 DuckDB 夹具。**全程不打真实七鱼服务**（fetch 被 vi.stubGlobal 替换）。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ticketCommand } from '../../src/commands/ticket.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { __resetBuckets } from '../../src/core/http.js'

vi.setConfig({ testTimeout: 20_000 })

// 开库计数的实际边界（openSandbox）：用于钉「某些错误必须发生在开库之前」的顺序承诺。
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
const dbPath = (): string => join(home, 'q.db')

beforeEach(() => {
  out = ''; err = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-ticket-'))
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test'); vi.stubEnv('QIYU_APP_SECRET', 's-test')
  __resetBuckets()
  openCount.n = 0
  captureSinks((s) => { out += s }, (s) => { err += s })
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const errorOf = (): Record<string, unknown> => parsed().error as Record<string, unknown>
const meta = (): Record<string, unknown> => (parsed().meta ?? {}) as Record<string, unknown>

/** fetch 打桩：返回给定 JSON body（200），记录调用。 */
function stubFetch(body: unknown = { code: 200, data: { id: 1 } }): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.resolve(new Response(JSON.stringify(body),
    { status: 200, headers: { 'content-type': 'application/json' } })))
  vi.stubGlobal('fetch', spy)
  return spy
}
function bodyOf(spy: ReturnType<typeof vi.fn>, n = 1): Record<string, unknown> {
  expect(spy).toHaveBeenCalledTimes(n)
  const init = (spy.mock.calls[n - 1] as unknown[])[1] as RequestInit
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

async function seed(): Promise<void> {
  const s = await createDuckDbStore({ backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  await s.init()
  const staffRow = (id: string, username: string, realname: string | null, nickname: string | null) => ({
    id, username, realname, nickname, role: '0', roleId: null, status: '1',
    createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
    maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
    synchronized_at: '2026-12-01T00:00:00.000Z',
  })
  await s.upsert('staff', [
    staffRow('1001', 'u001', '张三', '小三'),
    staffRow('3002', 'u002', '张三', '阿二'), // realname 与 1001 撞名
  ])
  await s.upsert('staff_groups', [
    { id: '4001', name: '客服中心/售后', synchronized_at: '2026-12-01T00:00:00.000Z' },
    { id: '4002', name: '区域/华东/售后', synchronized_at: '2026-12-01T00:00:00.000Z' },
  ])
  await s.close()
}
const DB = (): string[] => ['--db', dbPath()]

describe('ticket —— 门禁与 preview', () => {
  it('无 --yes → 退出码 4、带 preview、确认字段齐全、fetch 零调用', async () => {
    const spy = stubFetch()
    expect(await ticketCommand(['reply', '--ticket-id', '42', '--staff', '1001', '--comment', '已处理'])).toBe(4)
    expect(spy).not.toHaveBeenCalled()
    const e = errorOf()
    expect(e.kind).toBe('needs_confirmation')
    expect(e.confirm_required).toBe(true)
    expect(e.confirm_arg).toBe('--yes')
    expect(e.risk).toBe('irreversible')
    expect(e.target).toBe('ticket.reply')
    expect(e.preview).toMatchObject({ ticketId: 42, staffId: 1001, comment: '已处理', attachments: [] })
    expect(String(e.hint)).toContain('人类')
    // 名字解析的完整结果随 preview 一起给（2026-12-17 审计 P2）：裸数字看不出「是谁、数据多旧」。
    // 纯数字 id 走零开库快路径 —— id 是用户自己给的，没有快照来源，披露句不得谎称。
    expect((e.resolved as Record<string, Record<string, unknown>>).staff).toMatchObject({
      input: '1001', id: '1001', matched_by: ['id'],
    })
    expect(String(e.hint)).not.toContain('本地同步快照')
  })

  it('名字参数经快照解析 → confirm 信封带归属披露（读族同款披露句，不复制第二份）', async () => {
    await seed()
    const spy = stubFetch()
    // 张三 与 3002 撞名会走歧义报错（另一条用例），这里用唯一昵称走正常解析。
    expect(await ticketCommand(['reply', '--ticket-id', '42', '--staff', '小三', '--comment', 'c', ...DB()])).toBe(4)
    expect(spy).not.toHaveBeenCalled()
    const e = errorOf()
    expect((e.resolved as Record<string, Record<string, unknown>>).staff).toMatchObject({
      input: '小三', matched_by: expect.arrayContaining(['nickname']),
    })
    expect(String(e.hint)).toContain('本地同步快照')
    expect(String(e.hint)).toContain('不承诺与本次请求同租户')
  })

  it('preview 与真实发送体逐键相等（不同阶段跑同一参数）', async () => {
    await ticketCommand(['apply', '--ticket-id', '7', '--staff', '1001'])
    const preview = errorOf().preview as Record<string, unknown>
    out = ''
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '7', '--staff', '1001', '--yes'])).toBe(0)
    expect(bodyOf(spy)).toEqual(preview)
  })

  it('有 --yes → 恰一次 POST，body 逐键断言，meta 带 unverified_endpoint 与 applied', async () => {
    const spy = stubFetch({ code: 200, data: { ok: true } })
    expect(await ticketCommand(['reply', '--ticket-id', '42', '--staff', '1001', '--comment', '已处理', '--yes'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ ticketId: 42, staffId: 1001, comment: '已处理', attachments: [] })
    expect(meta().unverified_endpoint).toBe(true)
    expect(meta().endpoint).toBe('ticket.reply')
    expect(meta().applied).toEqual({ ticketId: 42, staffId: 1001, comment: '已处理', attachments: [] })
  })

  it('发送后网络错误 → 退出 3，错误信封带 may_have_applied 与 endpoint（2026-12-18 审计 P2）', async () => {
    // 事故形态：工单写族外层 catch 调 mapThrownToExit(e) 没传 spec —— 信封缺
    // error.endpoint，而 SKILL ⑤/errors.md 的复核第一步是「按 error.endpoint 选只读
    // 命令」。kb 写族（failTagged）有该字段，同一协议两族两种信封。
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('fetch failed', { cause: new Error('read ECONNRESET') }))))
    expect(await ticketCommand(['reply', '--ticket-id', '42', '--staff', '1001', '--comment', 'x', '--yes'])).toBe(3)
    const e = errorOf()
    expect(e.kind).toBe('network')
    expect(e.may_have_applied, '危险写族网络错误必须标 may_have_applied').toBe(true)
    expect(e.endpoint, '复核指引按 error.endpoint 选命令，写族必须给').toBe('ticket.reply')
    expect(e.unverified_endpoint).toBe(true)
  })

  it('发送后 14500 internal/retryable：mapThrownToExit 透传 may_have_applied 与 endpoint（CodeRabbit 问句的可执行答案）', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 14500, message: 'Internal Error, retry later' }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    expect(await ticketCommand(['reply', '--ticket-id', '42', '--staff', '1001', '--comment', 'x', '--yes'])).toBe(1)
    const e = errorOf()
    expect(e.kind).toBe('internal')
    expect(e.retryable).toBe(true)
    expect(e.may_have_applied).toBe(true)
    expect(e.endpoint).toBe('ticket.reply')
  })

  it('ticket finish 发送后响应失败（网络类）同样带 may_have_applied 与 endpoint（CodeRabbit 点名的 finish 路径）', async () => {
    // 第二轮复评点名的路径：批准的 finish 响应失败后 http.ts 的 fetch 抛错出口带执行
    // 标记；runTicket 外层 catch 的 sendSpec 必须把 ticket.finish 的 spec 传下去。
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('fetch failed', { cause: new Error('read ECONNRESET') }))))
    expect(await ticketCommand(['finish', '--ticket-id', '42', '--staff', '1001', '--yes'])).toBe(3)
    const e = errorOf()
    expect(e.kind).toBe('network')
    expect(e.may_have_applied).toBe(true)
    expect(e.endpoint).toBe('ticket.finish')
  })
})

describe('ticket —— 本地校验（触网前）', () => {
  it('控制字符（除换行/制表符）→ 退出码 2：保证 preview 与真实发送体逐字节一致', async () => {
    const spy = stubFetch()
    expect(await ticketCommand(['reply', '--ticket-id', '1', '--staff', '1',
      '--comment', '坏\u0007字节'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('控制字符')
    // 换行是合法的（多行回复很常见）。
    expect(await ticketCommand(['reply', '--ticket-id', '1', '--staff', '1',
      '--comment', '第一行\n第二行', '--yes'])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ comment: '第一行\n第二行' })
  })

  it('控制字符在对象键里同样被拒（键+值递归扫描，preview 键不会与发送体不一致）', async () => {
    // JSON 字面量里的 \u0007 解析进键名——只扫值的话 preview 键被净化为 ·、实际发送为原字节。
    const spy = stubFetch()
    expect(await ticketCommand(['batch-modify', '--ticket-id', '1', '--staff', '1',
      '--custom-fields', '[{"a\\u0007b":"v"}]', '--yes'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('对象键含控制字符')
  })

  it('properties 按字符串发送（文档 ≤1024 字符）；非法 JSON / 超长 → 退出码 2', async () => {
    const spy = stubFetch()
    await ticketCommand(['create', '--title', 't', '--content', 'c', '--unique-id', 'u', '--staff', '1',
      '--uid', 'x', '--properties', '[{"k":"v"}]', '--yes'])
    // 原样字符串（不是解析后的数组）：服务端按「json格式字符串」接收。
    expect(bodyOf(spy)).toMatchObject({ properties: '[{"k":"v"}]' })
    expect(await ticketCommand(['create', '--title', 't', '--content', 'c', '--unique-id', 'u',
      '--staff', '1', '--uid', 'x', '--properties', '{坏'])).toBe(2)
    expect(await ticketCommand(['create', '--title', 't', '--content', 'c', '--unique-id', 'u',
      '--staff', '1', '--uid', 'x', '--properties', JSON.stringify({ k: 'v'.repeat(1024) })])).toBe(2)
  })

  it('create 的 typeId=0 合法（文档：0 表示未分类）', async () => {
    const spy = stubFetch()
    await ticketCommand(['create', '--title', 't', '--content', 'c', '--unique-id', 'u', '--staff', '1',
      '--uid', 'x', '--type-id', '0', '--yes'])
    expect(bodyOf(spy)).toMatchObject({ typeId: 0 })
  })

  it('create 缺 title → 退出码 2 且 fetch 零调用', async () => {
    const spy = stubFetch()
    expect(await ticketCommand(['create', '--content', 'c', '--unique-id', 'u', '--staff', '1', '--uid', 'x'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('--title')
  })

  it('create 的 title 超 30 字符 → 退出码 2（文档上限）', async () => {
    const spy = stubFetch()
    expect(await ticketCommand(['create', '--title', 'x'.repeat(31), '--content', 'c', '--unique-id', 'u',
      '--staff', '1', '--uid', 'x'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('30')
  })

  it('create 的 uid/userMobile 都没有 → 退出码 2', async () => {
    expect(await ticketCommand(['create', '--title', 't', '--content', 'c', '--unique-id', 'u', '--staff', '1'])).toBe(2)
  })

  it('create 的 priority 不在 5/8/10 → 退出码 2', async () => {
    expect(await ticketCommand(['create', '--title', 't', '--content', 'c', '--unique-id', 'u', '--staff', '1',
      '--uid', 'x', '--priority', '7'])).toBe(2)
  })

  it('reopen 目标两个都给 / 都不给 → 退出码 2', async () => {
    expect(await ticketCommand(['reopen', '--ticket-id', '1', '--staff', '1', '--comment', 'c'])).toBe(2)
    expect(await ticketCommand(['reopen', '--ticket-id', '1', '--staff', '1', '--comment', 'c',
      '--assignee', '1', '--group', '2'])).toBe(2)
  })

  it('modify 非 custom 却给 --custom-id → 退出码 2', async () => {
    expect(await ticketCommand(['modify', '--ticket-id', '1', '--staff', '1', '--type', 'title',
      '--value', 'x', '--custom-id', '3'])).toBe(2)
  })

  it('followers 的 --follow/--unfollow 同给 → 退出码 2', async () => {
    expect(await ticketCommand(['followers', '--ticket-id', '1', '--staff', '1', '--follow', '--unfollow',
      '--follower', '2'])).toBe(2)
  })
})

describe('ticket —— body 映射', () => {
  it('modify title → type=1、customId/fieldId=0', async () => {
    const spy = stubFetch()
    expect(await ticketCommand(['modify', '--ticket-id', '5', '--staff', '1001', '--type', 'title',
      '--value', '新标题', '--yes'])).toBe(0)
    expect(bodyOf(spy)).toEqual({ ticketId: 5, staffId: 1001, type: 1, customId: 0, fieldId: 0, value: '新标题' })
  })

  it('modify custom → type=0、customId/fieldId 来自参数', async () => {
    const spy = stubFetch()
    await ticketCommand(['modify', '--ticket-id', '5', '--staff', '1001', '--type', 'custom',
      '--custom-id', '30', '--field-id', '40', '--value', 'v', '--yes'])
    expect(bodyOf(spy)).toMatchObject({ type: 0, customId: 30, fieldId: 40 })
  })

  it('transfer → targetStaffId；reopen → targetStaff（字段名按 params 表原样）', async () => {
    let spy = stubFetch()
    await ticketCommand(['transfer', '--ticket-id', '5', '--staff', '1001', '--assignee', '3002', '--yes'])
    expect(bodyOf(spy)).toMatchObject({ targetStaffId: 3002 })
    out = ''
    spy = stubFetch()
    await ticketCommand(['reopen', '--ticket-id', '5', '--staff', '1001', '--comment', 'c', '--group', '4001', '--yes'])
    expect(bodyOf(spy)).toMatchObject({ targetGroup: 4001 })
  })

  it('finish 未给 comment/attachments → body 不含这两个键（不补空数组）', async () => {
    const spy = stubFetch()
    await ticketCommand(['finish', '--ticket-id', '5', '--staff', '1001', '--yes'])
    expect(bodyOf(spy)).toEqual({ ticketId: 5, staffId: 1001 })
  })

  it('batch-modify 超 20 项 → 退出码 2', async () => {
    const fields = JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ fieldId: i })))
    expect(await ticketCommand(['batch-modify', '--ticket-id', '1', '--staff', '1',
      '--custom-fields', fields, '--yes'])).toBe(2)
  })
})

describe('ticket —— 名称解析（本地库）', () => {
  it('数字 id 不读库（库不存在也能构造 preview）', async () => {
    stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '999', '--db', join(home, 'nope.db')])).toBe(4)
    expect(errorOf().preview).toMatchObject({ staffId: 999 })
  })

  it('username 唯一命中 → body.staffId 为解析 id、meta.resolved 带 matched_by', async () => {
    await seed()
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', 'u001', ...DB(), '--yes'])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ staffId: 1001 })
    expect(meta().resolved).toMatchObject({ staff: { input: 'u001', id: '1001',
      matched_by: ['username'], synchronized_at: '2026-12-01T00:00:00.000Z' } })
  })

  it('展示名重名 → kind: ambiguous，拒发（fetch 零调用）', async () => {
    await seed()
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '张三', ...DB(), '--yes'])).toBe(1)
    expect(spy).not.toHaveBeenCalled()
    const e = errorOf()
    expect(e.kind).toBe('ambiguous')
    expect((e.candidates as unknown[])).toHaveLength(2)
  })

  it('名字 0 命中 → 退出码 2 且 hint 点名同步诊断（含本次库路径）', async () => {
    await seed()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '不存在', ...DB()])).toBe(2)
    expect(err).toContain('不存在')
    const hint = String(errorOf().hint)
    expect(hint).toContain('sync run')
    expect(hint).toContain(dbPath()) // 复现本次 --db 选择
  })

  it('组名完整路径 → targetGroupId；裸叶子跨父撞名 → ambiguous', async () => {
    await seed()
    let spy = stubFetch()
    await ticketCommand(['transfer', '--ticket-id', '1', '--staff', '1001', '--group', '客服中心/售后', ...DB(), '--yes'])
    expect(bodyOf(spy)).toMatchObject({ targetGroupId: 4001 })
    out = ''
    spy = stubFetch()
    expect(await ticketCommand(['transfer', '--ticket-id', '1', '--staff', '1001', '--group', '售后', ...DB(), '--yes'])).toBe(1)
    expect(errorOf().kind).toBe('ambiguous')
    expect(spy).not.toHaveBeenCalled()
  })

  it('followers 的 --follower 可重复并逐个解析', async () => {
    await seed()
    const spy = stubFetch()
    await ticketCommand(['followers', '--ticket-id', '1', '--staff', '1001', '--follow',
      '--follower', 'u001', '--follower', '3002', ...DB(), '--yes'])
    expect(bodyOf(spy)).toMatchObject({ optype: 0, followers: [1001, 3002] })
  })
})

describe('ticket —— 通用行为', () => {
  it('凭证缺失 → 错误信封与 api call 同口径带 unverified_endpoint', async () => {
    vi.stubEnv('QIYU_APP_KEY', '')
    vi.stubEnv('QIYU_APP_SECRET', '')
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '1', '--yes'])).toBe(1)
    expect(errorOf().kind).toBe('auth_missing')
    expect(errorOf().unverified_endpoint).toBe(true)
  })

  it('未知子命令 → 退出码 2 并列出可用子命令', async () => {
    expect(await ticketCommand(['serch'])).toBe(2)
    expect(err).toContain('serch')
    expect(err).toContain('create')
  })

  it('--help 走 stdout 退出码 0（纯文本，不含 Markdown 加粗）', async () => {
    expect(await ticketCommand(['--help'])).toBe(0)
    expect(out).toContain('qiyu ticket')
    expect(out).not.toContain('**')
  })

  it('图例覆盖 data/meta 关键键', async () => {
    stubFetch()
    await ticketCommand(['apply', '--ticket-id', '1', '--staff', '1', '--yes'])
    const notes = meta().field_notes as Record<string, string>
    for (const k of ['data', 'endpoint', 'applied', 'unverified_endpoint', 'preview']) {
      expect(notes[k], `图例缺 ${k}`).toBeTruthy()
    }
  })
})

// ————————————————————————————————————————————————————————————————
// Task 9：组级集成 —— 读写两族共用 `ticket` 组入口（单一分派点）
// ————————————————————————————————————————————————————————————————
//
// 背景：读族六条（search/get/logs/list/filters/count）的实现在 `ticket-read.ts`，
// 但真实 CLI 只有 `ticket: ticketCommand` 一个入口（cli.ts）。组级帮助、未知子命令
// 清单、`--pretty` 前缀诊断必须合并两族声明 —— 否则 `qiyu ticket search` 在真实
// CLI 里是「未知子命令」，读族等于没接线。
describe('ticket 组级：读写两族合并声明', () => {
  const READ_SUBS = ['search', 'get', 'logs', 'list', 'filters', 'count']

  it('组 --help 接受读族 flag（--op-since），未知 flag 仍退出 2', async () => {
    // 合并前：`ticket --help --op-since 1d` 因 --op-since 不在写族声明里退出 2。
    out = ''; err = ''
    expect(await ticketCommand(['--help', '--op-since', '1d'])).toBe(0)
    expect(out).toContain('--op-since')
    // 合并后未知 flag 仍必须被拦（合并不能变成「什么都认」）。
    out = ''; err = ''
    expect(await ticketCommand(['--help', '--zzz-nope'])).toBe(2)
    expect(err).toContain('--zzz-nope')
  })

  it('组 --help 正文含两族 usage（写族 create + 读族六条同在）', async () => {
    out = ''; err = ''
    expect(await ticketCommand(['--help'])).toBe(0)
    expect(out).toContain('create')
    // 六条逐个查：只查 3 条时「logs 从组帮助里掉了」不会红（2026-12-10 双路评审）。
    for (const sub of READ_SUBS) expect(out, `组帮助缺 ${sub}`).toContain(sub)
    expect(out).toContain('--ticket-id')
  })

  it('读族六个叶子都经 ticketCommand 分派：叶级 --help 写明 --profile 的凭证作用', async () => {
    // 六条全跑：只查 search/get/logs 时，分派器丢掉 count 也能全绿（组帮助里它仍在）。
    for (const sub of READ_SUBS) {
      out = ''; err = ''
      expect(await ticketCommand([sub, '--help']), sub).toBe(0)
      expect(out, sub).toContain('--profile')
      expect(out, sub).toContain('仅凭证')
    }
  })

  it('search/get/logs 叶级拒绝 --db/--backend（全 id、不打开业务库，不留死参数）', async () => {
    for (const sub of ['search', 'get', 'logs']) {
      for (const flag of ['--db', '--backend']) {
        out = ''; err = ''
        expect(await ticketCommand([sub, flag, 'x', '--zzz-nope']), `${sub} ${flag}`).toBe(2)
        expect(err, `${sub} ${flag}`).toContain('未知参数')
        expect(err, `${sub} ${flag}`).toContain(flag)
      }
    }
  })

  it('无子命令与未知子命令的可用列表都含读族六条', async () => {
    out = ''; err = ''
    expect(await ticketCommand([])).toBe(2)
    for (const sub of READ_SUBS) expect(err, `无子命令缺 ${sub}`).toContain(sub)
    expect(err).toContain('create')

    out = ''; err = ''
    expect(await ticketCommand(['serch'])).toBe(2)
    for (const sub of READ_SUBS) expect(err, `未知子命令缺 ${sub}`).toContain(sub)
    expect(err).toContain('create')
  })

  it('--pretty 前缀诊断读合并声明：读族子命令合法（打印帮助），未知子命令仍 2', async () => {
    // 合并前：`ticket --pretty search --help` 因 search 不在写族子命令集合里，
    // 被 prettyPositionalProblem 判「未知参数：'search'」退出 2。
    out = ''; err = ''
    expect(await ticketCommand(['--pretty', 'search', '--help'])).toBe(0)
    expect(out).toContain('仅凭证') // 合并帮助里读族 usage 在场
    out = ''; err = ''
    expect(await ticketCommand(['--pretty', 'bogus'])).toBe(2)
    expect(err).toContain('bogus')
  })
})

// ————————————————————————————————————————————————————————————————
// Task 10：写族凭证选档缺口 —— `--profile` 必须同时决定凭证与本地库
// ————————————————————————————————————————————————————————————————
//
// 缺口形态：写族的 `nameCtx` 已经按 `--profile` 选本地库，但凭证解析没带 profile
// （`resolveCredentialsUsingFile(currentCredentialEnv())`）—— `--profile beta` 时
// 凭证按 QIYU_PROFILE/默认档取，库按 beta 选，**两个来源指向不同租户**。
// 读族（search/get/logs）的 `--profile` 是「仅凭证选档」；写族是「凭证 + 库同档」。
describe('ticket 写族：--profile 选档（凭证与本地库同档）', () => {
  /** 写凭证配置文件（权限 0600：含凭证的配置过宽会被 config_insecure 拒绝）。 */
  function writeCredConfig(obj: unknown): void {
    const dir = join(home, '.config', 'qiyu')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'config.json'), JSON.stringify(obj))
    chmodSync(join(dir, 'config.json'), 0o600)
  }

  /** 在指定路径建库并写入一条客服（名字解析的夹具）。 */
  async function seedStaffAt(path: string, realname: string): Promise<void> {
    const s = await createDuckDbStore(
      { backend: 'duckdb', path, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    // try/finally：init/upsert 失败时也要关库，否则临时目录带着打开的 DuckDB 被删。
    try {
      await s.init()
      await s.upsert('staff', [{
        id: '1001', username: 'u001', realname, nickname: null, role: '0', roleId: null, status: '1',
        createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
        maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
        synchronized_at: '2026-12-10T00:00:00.000Z',
      }])
    } finally {
      await s.close()
    }
  }

  it('QIYU_PROFILE=alpha + --profile beta：凭证取 beta，名字解析也读 beta 的库', async () => {
    // 环境凭证必须清空：本用例的档位来自配置文件（环境凭证 + --profile 会被互斥拒绝）。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    const betaDb = join(home, 'beta.db')
    // 两档的库不同：beta 档的库里有「贝塔客服」，alpha 档没配 store（回落内置默认路径，
    // 那里没有这个库/这张表）。名字解析成功 = 本地库确实按 --profile 选了 beta。
    await seedStaffAt(betaDb, '贝塔客服')
    writeCredConfig({ profiles: {
      alpha: { credentials: { appKey: 'ak-alpha', appSecret: 'as-alpha' } },
      beta: { credentials: { appKey: 'bk-beta', appSecret: 'bs-beta' }, store: { path: betaDb } },
    } })
    vi.stubEnv('QIYU_PROFILE', 'alpha')
    const spy = stubFetch()
    out = ''; err = ''
    expect(await ticketCommand([
      'apply', '--ticket-id', '42', '--staff', '贝塔客服', '--yes', '--profile', 'beta',
    ])).toBe(0)
    // 凭证取 beta：签名 URL 里的 appKey 是 beta 档的（此前这里会是 ak-alpha）。
    const url = String((spy.mock.calls[0] as unknown[])[0])
    expect(url).toContain('appKey=bk-beta')
    expect(url).not.toContain('ak-alpha')
    // 本地库也取 beta：名字解析命中 beta 库里的 1001（走默认档会先失败在开库）。
    expect(bodyOf(spy).staffId).toBe(1001)
  })

  it('--profile 空串 → 退出 2、不发请求（不静默回落 QIYU_PROFILE/默认档）', async () => {
    // 此前纯 id 路径（零开库）不校验 profile 取值：空串被当「未设置」，悄悄用默认档。
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '1', '--yes', '--profile', ''])).toBe(2)
    expect(err).toContain('--profile 不能为空')
    expect(spy).not.toHaveBeenCalled()
  })

  it('环境凭证任一非空 + --profile → 退出 2、不发请求（与读族同一条互斥）', async () => {
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '1', '--yes', '--profile', 'beta'])).toBe(2)
    expect(err).toContain('环境凭证')
    expect(spy).not.toHaveBeenCalled()
    // 判据是「任一非空」不是「齐备」：只设一个也是环境凭证上下文。
    vi.stubEnv('QIYU_APP_SECRET', '')
    out = ''; err = ''
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '1', '--yes', '--profile', 'beta'])).toBe(2)
    expect(err).toContain('QIYU_APP_KEY')
    expect(spy).not.toHaveBeenCalled()
  })

  it('--profile 纯空白 → 退出 2、报「不能为空」（与 store 侧 trim 判据同口径）', async () => {
    // 清环境凭证：本用例测空白档名本身（否则先撞互斥）。此前凭证侧只拒空串，
    // '   ' 会被当成档名去查——纯 id 路径最终报「缺凭证」，归因不到真正的成因。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', '1', '--yes', '--profile', '   '])).toBe(2)
    expect(err).toContain('--profile 不能为空')
    expect(spy).not.toHaveBeenCalled()
  })

  it('preview 带 profile：确认流程能复述租户档位', async () => {
    // 同一数字 id 的写命令在 beta/prod 两档下 preview 与 endpoint 完全相同，
    // 只有凭证不同——不披露档位时，人类确认的是一个「看不出租户」的操作。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    writeCredConfig({ profiles: { beta: { credentials: { appKey: 'bk-beta', appSecret: 'bs-beta' } } } })
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '42', '--staff', '1', '--profile', 'beta'])).toBe(4)
    expect(errorOf().profile).toBe('beta')
    expect(errorOf().preview).toBeDefined()
    expect(spy).not.toHaveBeenCalled()
    // 未给 --profile 时不出现该字段（租户由 QIYU_PROFILE/默认档/环境凭证决定）。
    out = ''; err = ''
    expect(await ticketCommand(['apply', '--ticket-id', '42', '--staff', '1'])).toBe(4)
    expect('profile' in errorOf()).toBe(false)
  })

  it('纯参数错误先于 profile 冲突（与读族同一顺序）', async () => {
    // 环境凭证（beforeEach 已设）+ --profile：若 profile 校验先跑会报「环境凭证」，
    // 而真正该先修的是 --ticket-id。读族的顺序是「纯参数 → profile → 名字解析」。
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '0', '--staff', '1', '--yes', '--profile', 'beta'])).toBe(2)
    expect(err).toContain('--ticket-id')
    expect(err).not.toContain('环境凭证')
    expect(spy).not.toHaveBeenCalled()
  })

  it('attachments/目标二选一 的纯参数错误也先于 profile 冲突（P3-1：前移到名字解析之前）', async () => {
    // 这两条纯参数校验原先排在 staffOf（→ resolveRef → profile 校验）之后，
    // 与环境凭证互斥同给时会被 profile 抢先，Agent 要两轮才能修完（2026-12-10 复评）。
    const spy = stubFetch()
    expect(await ticketCommand(['finish', '--ticket-id', '1', '--staff', '1',
      '--attachments', '{bad', '--profile', 'beta'])).toBe(2)
    expect(err).toContain('--attachments')
    expect(err).not.toContain('环境凭证')
    out = ''; err = ''
    expect(await ticketCommand(['reopen', '--ticket-id', '1', '--staff', '1', '--comment', 'c',
      '--profile', 'beta'])).toBe(2)
    expect(err).toContain('目标必须恰好给一个')
    expect(err).not.toContain('环境凭证')
    expect(spy).not.toHaveBeenCalled()
  })

  it('error.profile 出口净化：C1 控制字符被抹成占位（终端注入面）', async () => {
    // preview/candidates 都有逐层净化的钉住用例，profile 也必须钉：\u009b 是 CSI，
    // trim() 不剥它（不是空白），能通过 --profile 判据进入确认信封。
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '42', '--staff', '1',
      '--profile', '\u009b31m'])).toBe(4)
    expect(errorOf().profile).not.toContain('\u009b')
    expect(errorOf().profile).toContain('·31m')
    expect(spy).not.toHaveBeenCalled()
  })

  it('名字分支：profile 校验先于开库（冲突报错不被 store 的档位解析抢先）', async () => {
    // resolveRef 把 profile 校验放在 ensureOpened 之前是本轮修复的核心承诺。
    // 数字 ref 路径测不出顺序（校验在 parsePositiveInt 之前，挪到开库后也只有一个分支）；
    // 名字 ref + 不存在的档位 beta：若校验在开库之后，会先撞 store 的「档位不存在」，
    // 而正确的第一错误是环境凭证互斥（beforeEach 已设环境凭证）。
    // ⚠️ 空白档名形态没有区分力：store 侧守卫（resolveStoreConfig）报同一句
    // 「--profile 不能为空」，凭证侧挪到开库后该形态照样绿 —— 所以用互斥形态钉顺序。
    const spy = stubFetch()
    expect(await ticketCommand(['apply', '--ticket-id', '1', '--staff', 'some-name',
      '--db', dbPath(), '--profile', 'beta'])).toBe(2)
    expect(err).toContain('环境凭证')
    expect(spy).not.toHaveBeenCalled()
    // 顺序承诺的行为判据：profile 冲突时**一次开库都不许发生**（只看错误文案的话，
    // 「先开库、吞掉 store 失败、再报冲突」的实现同样绿——2026-12-15 评审）。
    expect(openCount.n).toBe(0)
  })
})
