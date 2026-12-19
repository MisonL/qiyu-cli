// tests/command-legends-reverse.test.ts —— 「输出里的每个字段都必须有释义」的**反向**兜底，
// 覆盖**每条有图例的命令**，并下沉到**元素层**（2026-11-04，#38 挂账的收口）。
//
// 为什么单独一个文件而不是并入某个命令自己的图例测试：本项目的图例测试大多是**单向**的
// ——「图例里的键必须真实存在」（防止解释一个读不到的字段）。反方向「输出里有这个字段、
// 图例却没解释它」只在少数命令自己的文件里零散查过，且**多数只查顶层键**：
//   · `skill where` 的 `cli_contract_version` 曾裸奔（2026-10-28）；
//   · `db describe.columns[]` 的元素键删掉释义时，只查顶层键的版本全绿（2026-10-28 实测）；
//   · `sync status` 的 `tasks[].gaps[].detail` / `recorded_at`、`sync run` 的
//     `tasks[].windows.total/succeeded/failed`、`tasks[].rows.fetched/written`、
//     `tasks[].notes`、`api schema` 的 `params[]` 元素键、`api list` 的 4 个 meta 键
//     —— 此前**没有任何**反向守卫（2026-11-04 全仓 sweep 实测）。
//
// 本文件对**每条有 `meta.field_notes` 的命令**跑真实输出（需要库的用真 DuckDB 预置），
// 递归断言：data 与 meta 的**每个叶子字段**要么被图例覆盖（`k` / `k.` / `k[]` 三种前缀，
// 支持 `<字段>` 通配段），要么在该命令的**自明清单**里。
//
// ⚠️ 自明清单是**契约**不是垃圾桶：每加一个词就少一分把关（同 skill-field-notes 的注释）。
// 清单只放「字段名即含义、且值不是需要分支的机器枚举」的键。放进去之前问：Agent 会不会
// 误读它？会 → 补释义，别进清单。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from './helpers/capture.js'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run, versionFieldNotes } from '../src/cli.js'
import { skillCommand, whereFieldNotes, installFieldNotes, checkFieldNotes } from '../src/commands/skill.js'
import { authCommand } from '../src/commands/auth.js'
import { apiCommand } from '../src/commands/api.js'
import { dbCommand } from '../src/commands/db.js'
import { queryCommand } from '../src/commands/query.js'
import { statsCommand } from '../src/commands/stats.js'
import { syncCommand } from '../src/commands/sync.js'
import { taskOut } from '../src/commands/sync-run.js'
import { runFieldNotes, statusFieldNotes, verifyFieldNotes, tasksFieldNotes, syncInstallFieldNotes } from '../src/commands/sync-notes.js'
import { createDuckDbStore } from '../src/store/duckdb.js'
import { resolveCommand } from '../src/commands/resolve.js'
import {
  kbCommand, kbAnswerFieldNotes, kbCommonFieldNotes, kbAssociateFieldNotes, kbHotFieldNotes,
} from '../src/commands/kb.js'
import {
  kbAddFieldNotes, kbEditFieldNotes, kbEditNosimFieldNotes, kbChannelAnswerFieldNotes, kbDeleteFieldNotes,
} from '../src/commands/kb-write.js'
import { computeSnapshotHash, credentialIdentityOf } from '../src/commands/kb-snapshot.js'
import { ticketCommand } from '../src/commands/ticket.js'
import { assertLeavesCovered, covered, leaves } from './helpers/legend-guard.js'
import {
  ticketReadCommand, ticketSearchFieldNotes, ticketGetFieldNotes, ticketLogsFieldNotes,
  ticketListFieldNotes, ticketFiltersFieldNotes, ticketCountFieldNotes,
} from '../src/commands/ticket-read.js'

vi.setConfig({ testTimeout: 40_000 })

let dir = ''
let out = ''
const dbPath = (): string => join(dir, 'q.db')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-revlegend-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', dir) // 隔离真实 ~
  vi.stubEnv('USERPROFILE', dir)
  // sync verify / sync run 的入口要求凭证存在（不看有效性）。存根值只为通过前置检查。
  vi.stubEnv('QIYU_APP_KEY', 'k-test')
  vi.stubEnv('QIYU_APP_SECRET', 's-test')
  vi.stubEnv('QIYU_PROFILE', '')
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const data = (): unknown => parsed().data
const meta = (): Record<string, unknown> => (parsed().meta ?? {}) as Record<string, unknown>
const notes = (): Record<string, string> => (meta().field_notes ?? {}) as Record<string, string>

// 判据（叶子路径 / 覆盖 / 承载）在 tests/helpers/legend-guard.ts —— 与 complete、
// shape 两向共用同一实现点，不在这里各写一份。
function assertAllCovered(where: string, selfEvident: string[] = [], opaque: string[] = []): void {
  assertLeavesCovered(where, Object.keys(notes()), leaves(data(), '', opaque),
    Object.keys(meta()), selfEvident, opaque)
}

/** 跑一条命令并断言返回码，便于在用例里连锁 & 保持 out 干净。 */
async function ok(fn: () => Promise<number>, opts: { code?: number } = {}): Promise<void> {
  out = ''
  const code = await fn()
  expect(code, `命令退出码（输出：${out.slice(0, 300)}）`).toBe(opts.code ?? 0)
}

async function fresh(): Promise<void> {
  const s = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  await s.init(); await s.close()
}

/** 往 daily_overview 塞一行带 payload 的数据（让 query 的 rows / stats 的 observed 非空）。 */
async function seedDailyOverview(): Promise<void> {
  const s = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  await s.upsert('daily_overview', [{
    stat_date: '2026-10-01T00:00:00.000Z',
    payload: JSON.stringify({ sessions: 3, assignedRatio: 0.9 }),
    synchronized_at: '2026-10-02T00:00:00.000Z',
  }])
  await s.close()
}

/** 自明键的**总清单**（跨命令）—— 列出它们本身也是契约：多一个就少一分把关。 */
const SELF_EVIDENT: Record<string, string[]> = {
  // 行字段名即含义：id/title/method 是接口的身份三件套，note 是该行的自由说明文本。
  'api list': ['id', 'title', 'method', 'note'],
  // params[] 元素键的「名字即含义」部分（in/type/required/example 有机器取值，另列释义）。
  'api schema': ['id', 'title', 'method', 'params[].name', 'params[].description', 'params[].example'],
  'db describe': ['table', 'columns[].name'],
  'db tables': ['tables[].name'],
  'store status': ['tables[].name'],
  // 实体/链接的路径与 Agent 名即含义。
  'skill where': ['entity.path', 'links[].path', 'links[].agent'],
  // 路径、版本号、两个布尔「本次是否带了这个 flag」—— 名字即含义。
  'skill install': ['entity_dir', 'source_dir', 'version', 'force', 'no_link', 'links[].agent', 'links[].path'],
  'query': ['columns'],
  'sync tasks': ['tasks[].id', 'tasks[].table', 'tasks[].primaryKey'],
  // `observed[]` 的元素键是契约（固定六个）；`field` 就是这个对象自己的键名，无需释义。
  'stats fields': ['declared.<字段>', 'observed[].field'],
  // 候选/成员的「名字即含义」部分：id/username 是要拿去用的身份键，groups[].id 同。
  'resolve': ['query.name', 'target.id', 'target.groups[].id', 'target.members[].id'],
}

/**
 * 「里面的键是数据不是契约」的容器 —— 停在那里记一个叶子，不往下拆。
 *
 * `query --table` 的 `rows` 是查询结果行：列名随被查的表而变（同一个 `rows` 下的键
 * 可以是 `stat_date` 也可以是 `staff_id`），**不可能**给每个写一条图例。它的形状由
 * `data.columns` 描述、列语义由 `db describe` 给 —— 所以它属「数据」不属「输出契约」。
 */
const OPAQUE: Record<string, string[]> = {
  'query': ['rows'],
  // `kb detail` 的厂商载荷：字段集合随接口文档变化（本 CLI 不裁剪），图例以 `data` 为锚
  // 解释整块对象，不逐字段承诺 —— 与 `api call` 的 `data` 同形。
  'kb detail': ['data'],
  // ticket get 的详情对象：厂商载荷原样透传（含 9 个未文档化键，见设计稿 §5.4），
  // 图例以 `data` 为锚整块解释，不逐字段承诺。
  'ticket get': ['data'],
  // ticket 写端点的响应载荷从未实测（envelope:null）：data 是 normalize 解包后的厂商载荷，
  // 形状未知 —— 图例以 `data` 为锚整块解释并点破宽松信封误判成功，不逐字段承诺。
  'ticket apply': ['data'],
  'ticket transfer': ['data'],
  'ticket reopen': ['data'],
  'ticket followers': ['data'],
}

describe.each([
  ['--version', async (): Promise<void> => { await ok(() => run(['--version'])) }],
  ['skill where', async (): Promise<void> => {
    // 先真安装一次，让 `entity.installed` 是被填满的对象（否则它是 null，其元素键
    // `version` / `skill_contract_version` / `compatible` 永远不会被本守卫检查到）。
    // ⚠️ 还要建一个 agent skills 目录：否则 `links` 是空数组，`links[].agent` /
    // `links[].path` / `links[].state` 也永远不被检查（空数组不产生元素叶子）。
    mkdirSync(join(dir, '.claude', 'skills'), { recursive: true })
    await ok(() => skillCommand(['install', '--dir', join(dir, 'sk')]))
    await ok(() => skillCommand(['where', '--dir', join(dir, 'sk')]))
    expect(Object.keys(notes()).sort(), '发出图例须与 whereFieldNotes() 一致')
      .toEqual(Object.keys(whereFieldNotes()).sort())
    expect((data() as { links: unknown[] }).links.length, 'fixture 必须真的产生一条链接，否则 links[] 子键不被检查')
      .toBeGreaterThan(0)
  }],
  ['skill install', async (): Promise<void> => {
    // 同上：dry-run 的 `links[]` 元素键也要有真实元素可查。
    mkdirSync(join(dir, '.claude', 'skills'), { recursive: true })
    await ok(() => skillCommand(['install', '--dir', join(dir, 'sk'), '--dry-run']))
    expect(Object.keys(notes()).sort(), '发出图例须与 installFieldNotes(dry-run) 一致')
      .toEqual(Object.keys(installFieldNotes('dry-run')).sort())
    expect((data() as { links: unknown[] }).links.length, 'fixture 必须真的产生一条链接')
      .toBeGreaterThan(0)
  }],
  ['skill check', async (): Promise<void> => {
    await ok(() => skillCommand(['check']))
    expect(notes()['violations[].rule'], '规则释义必须挂在 violations[].rule 上').toBeTruthy()
  }],
  ['auth whoami', async (): Promise<void> => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test'); vi.stubEnv('QIYU_APP_SECRET', 's-test')
    await ok(() => authCommand(['whoami']))
  }],
  ['auth login', async (): Promise<void> => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test'); vi.stubEnv('QIYU_APP_SECRET', 's-test')
    await ok(() => authCommand(['login']))
  }],
  ['api list', async (): Promise<void> => { await ok(() => apiCommand(['list', '--all'])) }],
  ['api schema', async (): Promise<void> => { await ok(() => apiCommand(['schema', 'ticket.search'])) }],
  ['db tables', async (): Promise<void> => { await fresh(); await ok(() => dbCommand(['tables', '--db', dbPath()])) }],
  ['db describe', async (): Promise<void> => { await fresh(); await ok(() => dbCommand(['describe', 'tickets', '--db', dbPath()])) }],
  ['query', async (): Promise<void> => { await fresh(); await seedDailyOverview(); await ok(() => queryCommand(['--table', 'daily_overview', '--db', dbPath()])) }],
  ['stats fields', async (): Promise<void> => { await fresh(); await seedDailyOverview(); await ok(() => statsCommand(['fields', 'daily_overview', '--db', dbPath()])) }],
  ['store init', async (): Promise<void> => { await ok(() => run(['store', 'init', '--db', dbPath()])) }],
  ['store status', async (): Promise<void> => { await fresh(); await ok(() => run(['store', 'status', '--db', dbPath()])) }],
  ['sync tasks', async (): Promise<void> => { await ok(() => syncCommand(['tasks'])) }],
  ['sync status', async (): Promise<void> => { await fresh(); await ok(() => syncCommand(['status', '--db', dbPath()])) }],
  // coverage 的 failed_windows[] 需要一条真实缺口元素才被反向检查（元素键 start/end/reason）。
  // ⚠️ 缺口的区间必须在被统计的月份**之内**（2026-12-04 评审 F21）：区间外的缺口会被
  // failedWindowsInRange 排除，failed_windows 恒为 []，元素键根本不会出现 ——
  // 那时删掉 coverageFieldNotes 的 failed_windows 释义守卫仍然全绿。
  ['sync coverage', async (): Promise<void> => {
    await fresh()
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.transaction(async (tx) => {
      const st = await import('../src/sync/state.js')
      await st.recordGap(tx, 'sessions.export',
        String(Date.parse('2026-10-05T00:00:00+08:00')), String(Date.parse('2026-10-06T00:00:00+08:00')),
        'fetch_failed', '网络抖动', { now: () => 0 })
    })
    await s.close()
    await ok(() => syncCommand(['coverage', '--table', 'sessions', '--month', '2026-10', '--db', dbPath()]))
    const d = JSON.parse(out).data as Record<string, unknown>
    expect((d['failed_windows'] as unknown[]).length, '夹具必须产出非空 failed_windows，否则元素键守卫落空').toBeGreaterThan(0)
  }],
  // custom-field 的 rows[] 需要一条真有 customFiled 的会话（元素键才被检查）。
  ['query --custom-field', async (): Promise<void> => {
    await fresh()
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.upsert('sessions', [{
      session_id: 's1',
      payload: JSON.stringify({ customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }] }] }),
      staffId: null, startTime: '1791907200000', endTime: null, session_type: null, categoryDetail: null,
      userPhone: null, userName: null, userEmail: null, userAddress: null, fromIp: null,
      userIpCity: null, userCrmInfo: null, synchronized_at: null,
    }])
    await s.close()
    await ok(() => queryCommand(['--custom-field', 'category', '--db', dbPath()]))
  }],
  // verify 在「有漂移」时**正确**退出 1（未同步任务不是通过）—— 本用例只查图例覆盖面。
  // ⚠️ 必须打桩 fetch（2026-11-14，CI test (22) 连续两次红）：本文件的 `beforeEach` 把凭证
  // 存根成 `k-test`/`s-test`，`sync verify` 选中**全部**任务时 `needsUpstream` 为真
  // （`src/commands/sync.ts` 的 snapshot 分支），于是**真的**向 `qiyukf.com` 发起请求核对行数。
  // CI 上这个文件的耗时实测漂到 20.6s（main，绿）/ 40s+（本分支，40s 超时）—— 同一份断言的
  // 耗时取决于跑 CI 那一刻的外网状况，这是单元测试不该有的依赖。打桩只替换「上游返回什么」，
  // 命令本体（含 `fetch_failed` 分支的形状）照常走。
  ['sync verify', async (): Promise<void> => {
    await fresh()
    const realFetch = globalThis.fetch
    const fetchMock = vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 0, message: '', data: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await ok(() => syncCommand(['verify', '--db', dbPath()]), { code: 1 })
    } finally {
      vi.stubGlobal('fetch', realFetch)
    }
    // 断言「上游核对这条路真的走了」：否则桩是死的，图例里 `expected_from_api` 的覆盖
    // 也就退化成窗口任务的 null，谁都发现不了换成别的命令后不再核对。
    expect(fetchMock.mock.calls.length, 'snapshot 任务必须真的请求上游（本用例靠打桩固定结果）')
      .toBeGreaterThan(0)
  }],
  ['sync uninstall', async (): Promise<void> => { await ok(() => syncCommand(['uninstall'])) }],
  // kb 三命令都走实时通道：fetch 打桩固定载荷，命令本体（含图例）照常走。
  ['kb search', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: [{ id: 1, name: 'q', answer: 'a', categoryId: 2, questionStatus: 1, updateTime: 1 }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['search', '--robot-id', '1']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb detail', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: { id: 9, name: 'q', answer: 'A', validitySwitch: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['detail', '--robot-id', '1', '--knowledge-id', '9']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb categories', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: [{ id: 1, name: '根', children: [{ id: 2, name: '子', children: null }] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['categories', '--robot-id', '1']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  // ticket 写族：10 条子命令共用同一 ticketFieldNotes() 与同一输出形状
  // （data=payload / endpoint / applied / resolved / unverified_endpoint），
  // 差异只在 applied 的键集（它是容器粗说明，不逐键枚举）与 resolved 的子树。
  // 这里覆盖三种 resolved 形态：①最小 body（apply，staff）；②目标二选一（transfer，
  // assignee+group）；③数组（followers，多员工解析）。其余七条形状同源不逐条列。
  ['ticket apply', async (): Promise<void> => {
    // staff 用**名字**解析（数字 id 不解析、不开库，resolved.staff 就不会出现，
    // 该子树的图例也就永远不被检查）。
    await fresh()
    const st = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await st.upsert('staff', [{
      id: '1001', username: 'u001', realname: null, nickname: null, role: '0', roleId: null,
      status: '1', createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
      maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
      synchronized_at: '2026-12-01T00:00:00.000Z',
    }])
    await st.close()
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: { id: 9 } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketCommand(['apply', '--ticket-id', '5', '--staff', 'u001', '--db', dbPath(), '--yes']))
      expect((meta().resolved as Record<string, unknown>).staff, 'fixture 必须真的产生 staff 解析')
        .toBeTruthy()
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket transfer', async (): Promise<void> => {
    await fresh()
    const st = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await st.upsert('staff', [{
      id: '1001', username: 'u001', realname: null, nickname: null, role: '0', roleId: null,
      status: '1', createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
      maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
      synchronized_at: '2026-12-01T00:00:00.000Z',
    }])
    await st.upsert('staff_groups', [{ id: '4001', name: '客服中心/售后', synchronized_at: '2026-12-01T00:00:00.000Z' }])
    await st.close()
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: { ok: true } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketCommand(['transfer', '--ticket-id', '5', '--staff', 'u001',
        '--assignee', '1001', '--db', dbPath(), '--yes']))
      expect((meta().resolved as Record<string, unknown>).assignee, 'fixture 必须真的产生 assignee 解析')
        .toBeTruthy()
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket reopen', async (): Promise<void> => {
    await fresh()
    const st = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await st.upsert('staff', [{
      id: '1001', username: 'u001', realname: null, nickname: null, role: '0', roleId: null,
      status: '1', createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
      maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
      synchronized_at: '2026-12-01T00:00:00.000Z',
    }])
    await st.upsert('staff_groups', [{ id: '4001', name: '客服中心/售后', synchronized_at: '2026-12-01T00:00:00.000Z' }])
    await st.close()
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: { ok: true } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketCommand(['reopen', '--ticket-id', '5', '--staff', '1001', '--comment', 'c',
        '--group', '客服中心/售后', '--db', dbPath(), '--yes']))
      expect((meta().resolved as Record<string, unknown>).group, 'fixture 必须真的产生 group 解析')
        .toBeTruthy()
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket followers', async (): Promise<void> => {
    await fresh()
    const st = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await st.upsert('staff', [
      { id: '1001', username: 'u001', realname: null, nickname: null, role: '0', roleId: null,
        status: '1', createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
        maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
        synchronized_at: '2026-12-01T00:00:00.000Z' },
      { id: '3002', username: 'u002', realname: null, nickname: null, role: '0', roleId: null,
        status: '1', createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
        maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
        synchronized_at: '2026-12-01T00:00:00.000Z' },
    ])
    await st.close()
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: { ok: true } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketCommand(['followers', '--ticket-id', '5', '--staff', '1001', '--follow',
        '--follower', 'u001', '--follower', 'u002', '--db', dbPath(), '--yes']))
      const r = (meta().resolved as Record<string, unknown>).followers as unknown[]
      expect(r?.length, 'fixture 必须真的产生 followers 解析数组').toBe(2)
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  // ticket 读族六命令：全部实时通道，fetch 打桩固定载荷（与 kb 同款），命令本体
  // （含图例与容器校验）照常走。list/filters/count 的 `--staff` 一律用**数字 id**
  // —— 零开库（本文件不预置 staff 表，名字解析会先撞缺表错误）。
  // ⚠️ fixtures 必须**非空**：空数组不产生元素叶子，图例删了元素键守卫也不会红。
  ['ticket search', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, message: JSON.stringify({ total: 1, tickets: [{ id: 9, status: '待处理' }] }) }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketReadCommand(['search', '--since', '1d', '--until', '0d']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket get', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: { id: 9, status: 20 } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketReadCommand(['get', '--ticket-id', '9']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket logs', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: [{
        // 对齐真凭证抓取（03-logs.json）的 12 个真实顶层键 + 图例已解释的历史键；
        // 元素层（info[].titleLang 等）也按真实形态被反向检查（2026-12-10 复评 P2-1）。
        id: 1, time: 1791907200000, action: '创建', actionLang: '创建', actionType: 1,
        customerSee: false, isEditor: 0, operator: '张三', operatorCorpId: 5411798,
        worksheetMailBoo: false,
        info: [{ title: '标题', titleLang: '标题', content: '正文' }], corpName: null, staffId: 1001,
        holderId: -99, connectionId: 's1', custom: [{ value: '"x"' }],
        nodeInfoList: [{ name: 'TRIGGER_TASK' }],
      }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketReadCommand(['logs', '--ticket-id', '9']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket list', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, message: JSON.stringify({ total: 1, tickets: [{ id: 9, follower: '[]' }] }) }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketReadCommand(['list', '--staff', '1001', '--filter-id', '9']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket filters', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, message: JSON.stringify([
        { id: 123, name: '售后待处理', status: 1, crossType: 0 },
      ]) }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketReadCommand(['filters']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['ticket count', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    // shape C 的 message 是裸十进制（'7'）：图例的 `count` 锚在命令层包出的 {count} 上。
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, message: '7' }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => ticketReadCommand(['count', '--staff', '1001', '--filter-id', '9']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  // resolve 的两种形态（客服 / 组）字段集不同 —— 一次运行无法覆盖两者，所以 body 里
  // **连跑两次**并把两棵 data 树都交给断言？不行：`assertAllCovered` 只读当前 out。
  // 这里跑**组**形态（含 members[] 元素键——客服形态的 target.groups[] 由下面的专项用例覆盖）。
  ['resolve', async (): Promise<void> => {
    await fresh()
    const st = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await st.upsert('staff', [{
      id: '1001', username: 'u001', realname: null, nickname: null, role: '0', roleId: null,
      status: '1', createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
      maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null, groupInfo: null,
      synchronized_at: '2026-11-30T00:00:00.000Z',
    }])
    await st.upsert('staff_groups', [{ id: '4001', name: '客服组/售后', synchronized_at: '2026-11-30T00:00:00.000Z' }])
    await st.upsert('staff_group_members', [{ group_id: '4001', staff_id: '1001', synchronized_at: '2026-11-30T00:00:00.000Z' }])
    await st.close()
    await ok(() => resolveCommand(['--name', '客服组/售后', '--db', dbPath()]))
    expect((data() as { target: { members: unknown[] } }).target.members.length, 'fixture 必须真的产生成员，否则 members[] 子键不被检查')
      .toBeGreaterThan(0)
  }],
  // kb 写族五条（2026-12-15）：成功输出走 --yes + fetch 打桩（写端点宽松信封）；getDetail 读与
  // 写端点按 URL 路径分派。走成功输出才会检查 meta 的 snapshot/snapshot_file/result 等叶子。
  ['kb add', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: 88001 }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['add', '--robot-id', '1', '--question', 'q', '--answer', 'a', '--category-id', '7', '--yes']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb edit', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    const detail = { id: 9, name: '旧问题', answer: '旧答案', categoryId: 7, validitySwitch: 1, similarityList: [] }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      const payload = path.endsWith('/getDetail') ? { code: 200, data: detail } : { code: 200, data: true }
      return Promise.resolve(new Response(JSON.stringify(payload),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    }))
    try {
      await ok(() => kbCommand(['edit', '--robot-id', '1', '--knowledge-id', '9', '--question', '新问题', '--yes']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb edit-nosim', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    const detail = { id: 9, name: '旧问题', answer: '旧答案', categoryId: 7, validitySwitch: 1, similarityList: [] }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      const payload = path.endsWith('/getDetail') ? { code: 200, data: detail } : { code: 200, data: true }
      return Promise.resolve(new Response(JSON.stringify(payload),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    }))
    try {
      await ok(() => kbCommand(['edit-nosim', '--robot-id', '1', '--knowledge-id', '9',
        '--question', '新问题', '--clear-answers', '--yes']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb channel-answer', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    const detail = { id: 9, name: '旧问题', answer: '旧答案', categoryId: 7, validitySwitch: 1, similarityList: [] }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      const payload = path.endsWith('/getDetail') ? { code: 200, data: detail } : { code: 200, data: true }
      return Promise.resolve(new Response(JSON.stringify(payload),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    }))
    try {
      await ok(() => kbCommand(['channel-answer', '--robot-id', '1', '--knowledge-id', '9', '--clear-answers', '--yes']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb delete', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    const detail = { id: 9, name: '旧问题', answer: '旧答案', categoryId: 7, validitySwitch: 1, similarityList: [] }
    const hash = computeSnapshotHash(1, 'default', credentialIdentityOf('k-test'), [{ id: 9, data: detail }])
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      // 写响应给未知形状：同时让 meta.result(unknown) 与 meta.warning 被反向检查
      const payload = path.endsWith('/getDetail') ? { code: 200, data: detail } : { code: 200, data: false }
      return Promise.resolve(new Response(JSON.stringify(payload),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    }))
    try {
      await ok(() => kbCommand(['delete', '--robot-id', '1', '--knowledge-id', '9', '--confirm-delete', '1',
        '--confirm-snapshot', hash, '--yes']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  // kb 语义读四命令（2026-12-15）：data 透传原载荷，元素/字段必须被图例覆盖。
  ['kb answer', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: { answer: '答复文本' } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['answer', '--robot-id', '1', '--question', '怎么退款']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb common', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: {
        groupQuestions: [1], questionGuide: [2], questionList: [{ question: 'q' }], robotId: 1,
      } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['common', '--robot-id', '1', '--from-type', 'web']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb associate', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: {
        content: '怎么退款', questionList: [{ id: 1, question: '退款流程', type: 1 }], robotId: 1,
      } }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['associate', '--content', '怎么退款', '--robot-id', '1']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
  ['kb hot', async (): Promise<void> => {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, data: [{ question: '问题一' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      await ok(() => kbCommand(['hot', '--robot-id', '1', '--category-name', '售前']))
    } finally { vi.stubGlobal('fetch', realFetch) }
  }],
])('%s：data 与 meta 的每个叶子字段都必须被图例覆盖（反向，含元素层）', (label, body) => {
  it('全覆盖', async () => {
    await body()
    assertAllCovered(label as string, SELF_EVIDENT[label as string] ?? [], OPAQUE[label as string] ?? [])
  })
})

describe('resolve：客服形态的 target 子树（组形态已由上面的 describe.each 覆盖）', () => {
  it('staff 命中时 target 的每个叶子（含 groups[] 元素键）都有释义', async () => {
    await fresh()
    const st = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await st.upsert('staff', [{
      id: '1001', username: 'u001', realname: '张三', nickname: '小三', role: '0', roleId: null,
      status: '1', createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
      maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null,
      groupInfo: JSON.stringify([{ groupId: 4001, groupName: '客服组/售后' }]),
      synchronized_at: '2026-11-30T00:00:00.000Z',
    }])
    await st.close()
    await ok(() => resolveCommand(['--name', 'u001', '--db', dbPath()]))
    const t = data() as { target: { groups: unknown[] } }
    expect(t.target.groups.length, 'fixture 必须产生 groups[] 元素，否则子键不被检查').toBeGreaterThan(0)
    assertAllCovered('resolve', SELF_EVIDENT['resolve'] ?? [], [])
  })
})

describe('两个 data 形状特殊、需生产构造函数或预置数据才有元素键的命令', () => {
  it('sync run：任务条目含 windows/rows/notes 元素键（此前全部裸奔）', () => {
    // ⚠️ `sync run` 要真跑网络，本用例用它的**生产构造函数** `taskOut()` 造出真实形态
    // （与 sync-state-legends.test.ts 同款），再把图例键逐个下沉核对。
    const row = taskOut(
      { taskId: 't', status: 'complete', windows: { total: 1, succeeded: 1, failed: 0, skipped: 0 },
        rows: { fetched: 1, written: 1 }, resolvedRange: { start: 0, end: 86_400_000 },
        gaps: [{ rangeStart: '0', rangeEnd: '86400000', reason: 'fetch_failed', detail: 'x' }] },
      null, null, ['区间早于接口下界'])
    const keys = Object.keys(runFieldNotes())
    const check = (v: unknown, prefix: string): void => {
      if (Array.isArray(v)) { if (v[0] !== undefined) check(v[0], `${prefix}[]`); return }
      if (v !== null && typeof v === 'object') {
        for (const [k, sub] of Object.entries(v as Record<string, unknown>)) {
          check(sub, prefix === '' ? k : `${prefix}.${k}`)
        }
        return
      }
      // 图例键带 `tasks[].` 前缀（data 是 {tasks:[...]}）—— 逐字段核对要在该前缀下比。
      expect(covered(`tasks[].${prefix}`, keys),
        `sync run 的字段 tasks[].${prefix} 没有释义（图例键：${keys.join('、')}）`).toBe(true)
    }
    for (const [k, v] of Object.entries(row)) check(v, k)
  })

  it('sync status：缺口元素含 detail / recorded_at（此前 detail / recorded_at 裸奔）', async () => {
    await fresh()
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.transaction(async (tx) => {
      const st = await import('../src/sync/state.js')
      await st.markPending(tx, 'reports.overview')
      await st.recordGap(tx, 'reports.overview', '100', '200', 'fetch_failed', '网络抖动', { now: () => 0 })
    })
    await s.close()
    await ok(() => syncCommand(['status', '--db', dbPath()]))
    const notes2 = notes()
    const g = (data() as { tasks: Array<{ gaps: Array<Record<string, unknown>> }> }).tasks
      .find((t) => t.gaps.length > 0)!.gaps[0]!
    // 缺口元素上真实存在的每个键都要有释义
    for (const k of Object.keys(g)) {
      expect(Object.keys(notes2).some((n) => n === `tasks[].gaps[].${k}`),
        `sync status 缺口元素键 gaps[].${k} 没有释义`).toBe(true)
    }
    // ⚠️ recorded_at 的**真实形态**是 `new Date(...).toISOString()`（sync/state.ts 的
    // recordGap）—— ISO 8601 UTC `Z` 字符串，不是 epoch 毫秒数（2026-11-04 自查：
    // 初版图例与这里的断言都把形态说反了，测试只查「含毫秒」等于钉住了错误说法）。
    // 两个方向都钉：数据是 ISO 形态 + 图例这么写、且旧的错误说法不得复活。
    expect(g.recorded_at, 'recorded_at 是落库时刻的 ISO 字符串')
      .toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(notes2['tasks[].gaps[].recorded_at'], '图例必须点明 ISO 8601 UTC 形态').toContain('ISO 8601')
    expect(notes2['tasks[].gaps[].recorded_at'], '旧错误说法（epoch 毫秒数）不得复活')
      .not.toContain('epoch 毫秒数')
  })

  it('sync install：四个形态各自只解释该形态真实存在的键（含 commands 元素）', async () => {
    // sync install 需要「至少成功同步过一次」的前置；这里直接核对图例与**元素契约**，
    // 用真实安装输出（uninstall 不需要前置）覆盖 uninstall-dry/real 两形态。
    // ⚠️ `sync uninstall` **没有** `--dry-run` flag（UNINSTALL_FLAGS 只有 `--yes`）：
    // 不带 `--yes` 走的就是 dry-run 输出（sync.ts 的 `if (!yes)` 分支，
    // field_notes=uninstall-dry）；`--yes` 才是真实卸载。所以这里不带参数即 dry-run 形态。
    // 真实卸载会执行 launchctl/schtasks 与删文件，不在用例里跑。
    for (const mode of ['uninstall-dry'] as const) {
      await ok(() => syncCommand(['uninstall']))
      const keys = Object.keys(notes())
      expect(keys.sort(), `${mode} 发出的图例须与 syncInstallFieldNotes('${mode}') 一致`)
        .toEqual(Object.keys(syncInstallFieldNotes(mode)).sort())
      for (const leaf of leaves(data())) {
        expect(covered(leaf, keys), `sync uninstall 的字段 ${leaf} 没有释义`).toBe(true)
      }
    }
  })
})

describe('covered() 判据自身的自检（最小反例，防判据空转/过松）', () => {
  // ⚠️ 每条断言都带一个**只有它能拦住的**反例（memory: 下限断言被别处满足 →
  // 判据必须自带最小反例）。删掉实现里的任一条规则，这里必红。
  it('数组按**全部元素**取叶子：第二行独有的键必须进判据（此前只取首元素 = 假绿）', () => {
    // 反例即本判据要拦的形态：首行齐、第二行多一个键，只看首元素时它整段逃过检查。
    expect(leaves([{ a: 1 }, { a: 2, operatorId: 3 }])).toEqual(['a', 'operatorId'])
    expect(covered('operatorId', ['a'])).toBe(false)
    // 嵌套数组同样逐元素并集（rows[].detail 只在第二行出现时也要进判据）。
    expect(leaves({ rows: [{ id: 1 }, { id: 2, detail: 'x' }] }))
      .toEqual(['rows[].id', 'rows[].detail'])
    // 全标量元素数组仍按该键本身记一个叶子；空数组不贡献叶子。
    expect(leaves({ columns: ['a', 'b'] })).toEqual(['columns'])
    expect(leaves({ rows: [] })).toEqual([])
  })

  it('段前缀覆盖：容器粗说明覆盖子树（未开始枚举时）', () => {
    expect(covered('tables[].rows', ['tables'])).toBe(true)
    expect(covered('entity.installed', ['entity.source', 'entity.installed'])).toBe(true)
  })

  it('开始枚举后容器粗说明**不再**兜底（这条拦住「元素键删了一个还有别的顶着」）', () => {
    // 反例：容器下有 reason/range 两条子释义，detail 却没有 —— 必须判未覆盖。
    expect(covered('tasks[].gaps[].detail',
      ['tasks[].gaps', 'tasks[].gaps[].reason', 'tasks[].gaps[].range'])).toBe(false)
    // 正例：detail 自己也有释义 → 覆盖。
    expect(covered('tasks[].gaps[].detail',
      ['tasks[].gaps', 'tasks[].gaps[].reason', 'tasks[].gaps[].detail'])).toBe(true)
    // 反例：只改了名字（键还在、但对不上叶子）也必须判未覆盖 —— 源码里常见的手误形态。
    expect(covered('tasks[].gaps[].detail',
      ['tasks[].gaps', 'tasks[].gaps[].reason', '_y'])).toBe(false)
  })

  it('祖先已开始枚举、子容器整段没释义 → 红；子容器自己有粗释义 → 绿', () => {
    // 新判据拦的形态（2026-12-10 评审）：gaps 已逐项解释 reason，新出现的 context
    // 子树整段没提 —— 不能让 gaps 的粗说明兜底。
    const enumerated = ['tasks[].gaps', 'tasks[].gaps[].reason']
    expect(covered('tasks[].gaps[].context.secret', enumerated)).toBe(false)
    // 补一条 context 自己的粗释义即合法（显式边界）。
    expect(covered('tasks[].gaps[].context.secret',
      [...enumerated, 'tasks[].gaps[].context'])).toBe(true)
    // 反方向：父容器**自己**有释义时，兄弟键的枚举不连坐（skill where 的 entity.installed）。
    expect(covered('entity.installed.version', ['entity.source', 'entity.installed'])).toBe(true)
  })

  it('顶层叶子没有容器可兜底：必须有它自己的释义', () => {
    expect(covered('truncated', ['truncated'])).toBe(true)
    expect(covered('truncated', ['tasks[].truncated'])).toBe(false)
  })

  it('通配段恰好匹配一段（stats 的 declared.<字段>.unit）', () => {
    expect(covered('declared.assignedRatio.unit', ['declared.<字段>.unit'])).toBe(true)
    // 反例：通配只吃一段，多一层就不该命中。
    expect(covered('declared.a.b.unit', ['declared.<字段>.unit'])).toBe(false)
  })

  it('`[]` 不改变段：数组元素与普通子字段同一套判据', () => {
    expect(covered('links[].agent', ['links[].agent'])).toBe(true)
    expect(covered('links[].agent', ['links[].state'])).toBe(false)
  })
})

describe('图例自身的形态约束（跨全部命令）', () => {
  it('所有图例键与释义都不含那两组会破坏渲染/解析的字符', () => {
    const all = [
      versionFieldNotes(), whereFieldNotes(), installFieldNotes('dry-run'), installFieldNotes('real'),
      checkFieldNotes('package'), checkFieldNotes('compare'), runFieldNotes(), statusFieldNotes(),
      verifyFieldNotes(), tasksFieldNotes(), syncInstallFieldNotes('install-dry'),
      syncInstallFieldNotes('install-real'), syncInstallFieldNotes('uninstall-dry'),
      syncInstallFieldNotes('uninstall-real'),
      // ticket 读族六函数：新族从第一天就进形态约束清单（kb 老图例的加粗属历史宽限）。
      ticketSearchFieldNotes(), ticketGetFieldNotes(), ticketLogsFieldNotes(),
      ticketListFieldNotes(), ticketFiltersFieldNotes(), ticketCountFieldNotes(),
      // kb 写族五函数 + 语义读四函数（2026-12-15）：新族从严，与 kb 老图例分开。
      kbAddFieldNotes(), kbEditFieldNotes(), kbEditNosimFieldNotes(),
      kbChannelAnswerFieldNotes(), kbDeleteFieldNotes(),
      kbAnswerFieldNotes(), kbCommonFieldNotes(), kbAssociateFieldNotes(), kbHotFieldNotes(),
    ]
    for (const notes of all) {
      for (const [k, v] of Object.entries(notes)) {
        expect(v, `${k} 含 Markdown 加粗（stdout JSON 给 Agent）`).not.toContain('**')
        // ⚠️ 释义是 `meta.field_notes` 的**字符串值**：内部换行会让 Agent/工具在定义
        // 中途断行，读起来像两条不同的说明（CodeRabbit 2026-11-11；实测 `windows.total`
        // 的释义里带过一个源码换行残留）。要断句就写成一句话，别用 `\n` 排版。
        expect(v, `${k} 的释义里含换行符`).not.toMatch(/[\r\n]/)
        // `；` 是 renderNotes 的拼接符；正文里再出现会让反向解析多出幽灵取值。
        // 枚举单元格本身就是 `a = 释义；b = 释义`，豁免（其取值里不得有 `；` 由各自
        // 的枚举测试钉住：sync-state-legends / skill-field-notes / stats / db）。
      }
    }
  })

  it('ticket 读族六图例：释义不得含全角分号（多因 warning 的拼接符）', () => {
    // 新族从严：图例里出现 `；` 会与 meta.warning 多因拼接的判据撞车（§6 固定顺序
    // 全角分号连接），任何一条释义都不许含它 —— 与旧图例的历史宽限分开钉。
    const newFamily = [
      ticketSearchFieldNotes(), ticketGetFieldNotes(), ticketLogsFieldNotes(),
      ticketListFieldNotes(), ticketFiltersFieldNotes(), ticketCountFieldNotes(),
      kbAddFieldNotes(), kbEditFieldNotes(), kbEditNosimFieldNotes(),
      kbChannelAnswerFieldNotes(), kbDeleteFieldNotes(),
      kbAnswerFieldNotes(), kbCommonFieldNotes(), kbAssociateFieldNotes(), kbHotFieldNotes(),
    ]
    for (const notes of newFamily) {
      for (const [k, v] of Object.entries(notes)) {
        expect(v, `${k} 的释义里含全角分号`).not.toContain('；')
      }
    }
  })
})
