// tests/commands/name-resolve-truncation.test.ts —— 名称解析的「候选集被截断」回归。
//
// Codex recheck26 P1（真实 PostgreSQL 复现）：`staff_groups` 超过沙箱**缺省**上限
// （1000 行）时，叶子扫描只看得到前 1000 行 → 排在后面的重名组看不见 → 裸叶子名被
// 当成**唯一**目标，`ticket transfer --group` 会把工单派给**错误的组**（加确认参数即可
// 真的发出去）。同一轮还指出：组成员列表的 `truncated` 被直接丢弃，`member_count =
// members.length` 会**少报**。
//
// 本文件的判据（三条，都必须是「拒绝给结论」而不是「猜一个」）：
//   1. 同名叶子候选本身不完整（> 10000 个）→ 读族（`resolve`）与写族（`ticket --group`）
//      都**拒绝判定**，绝不返回那个「前若干行里唯一」的组。
//   2. 组表规模超过读取上限但同名叶子只有 2 个 → 正常给出 ambiguous（Codex recheck27
//      Orca P2-3：叶子匹配已下推进 SQL，不再因**整表**读不完而拒绝对一个 2 候选的判定）。
//   3. 成员列表被截断 → `member_count` 仍是**准确总数**（另跑 COUNT），
//      `members_truncated` 明说列表是残的。
//
// 夹具：真 DuckDB 临时库 + 10002 个组 + 10001 名成员（全部用 `range()` 一次灌进去，
// 走 store 的 raw query 原语 —— `upsert` 要每行给全列集，10001 行太慢）。
// ⚠️ 全程不出网（只读本地库，无外呼）。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCommand } from '../../src/commands/resolve.js'
import { ticketCommand } from '../../src/commands/ticket.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { MAX_ROW_LIMIT } from '../../src/query/session.js'
import { __resetBuckets } from '../../src/core/http.js'

// DuckDB 冷启动 + 万行夹具：给足时限（不放宽到分钟级 —— 挂了要看得见）。
vi.setConfig({ testTimeout: 120_000 })

/** 夹具规模：上限 + 1 行（超出上限才谈得上「被截断」）。 */
const OVER = MAX_ROW_LIMIT + 1

let dir = ''
let out = ''
let err = ''
const dbPath = (): string => join(dir, 'q.db')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-name-trunc-'))
  out = ''; err = ''
  captureSinks((s) => { out += s }, (s) => { err += s })
  vi.stubEnv('HOME', dir)
  vi.stubEnv('USERPROFILE', dir)
  vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test')
  vi.stubEnv('QIYU_APP_SECRET', 's-test')
  __resetBuckets()
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const errorOf = (): Record<string, unknown> => parsed().error as Record<string, unknown>
const data = (): Record<string, unknown> => parsed().data as Record<string, unknown>

/**
 * 灌夹具（一次建库、三次批量 INSERT —— 走 store 的 raw query 原语，不走 upsert）：
 *   · staff_groups：`g00001`..`g10001` 共 10001 个组，名字互异（`组/<序号>`）；
 *     其中 `g00001` 改名 `A/support`、`g10001` 改名 `B/support` —— **两个同名叶子**。
 *     叶子扫描按 `id` 排序（文本序），`g10001` 排在第 10001 位 → **落在上限之外**，
 *     旧实现（缺省上限 1000）根本看不见它 → `support` 被误判为唯一。
 *   · staff：`s00001`..`s10001` 共 10001 名客服（成员表联表要用）。
 *   · staff_group_members：这 10001 名客服全在组 `gM`（名字 `M/big`）里。
 */
async function seed(groupCount = OVER): Promise<void> {
  const s = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  try {
    await s.init()
    await s.query(
      `INSERT INTO staff_groups (id, name, synchronized_at)
       SELECT 'g' || lpad(CAST(i AS VARCHAR), 5, '0'), '组/' || CAST(i AS VARCHAR),
              '2026-12-20T00:00:00.000Z'
       FROM range(1, ${groupCount + 1}) AS t(i)`)
    await s.query(`UPDATE staff_groups SET name = 'A/support' WHERE id = 'g00001'`)
    await s.query(`UPDATE staff_groups SET name = 'B/support' WHERE id = 'g10001'`)
    await s.query(
      `INSERT INTO staff_groups (id, name, synchronized_at)
       VALUES ('gM', 'M/big', '2026-12-20T00:00:00.000Z')`)
    await s.query(
      `INSERT INTO staff (id, synchronized_at)
       SELECT 's' || lpad(CAST(i AS VARCHAR), 5, '0'), '2026-12-20T00:00:00.000Z'
       FROM range(1, ${OVER + 1}) AS t(i)`)
    await s.query(
      `INSERT INTO staff_group_members (group_id, staff_id, synchronized_at)
       SELECT 'gM', 's' || lpad(CAST(i AS VARCHAR), 5, '0'), '2026-12-20T00:00:00.000Z'
       FROM range(1, ${OVER + 1}) AS t(i)`)
  } finally {
    await s.close()
  }
}

/** 同名叶子**候选本身**超过上限的夹具：10001 个组都叫 `P<序号>/support`。 */
async function seedManyLeaf(): Promise<void> {
  const s = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  try {
    await s.init()
    await s.query(
      `INSERT INTO staff_groups (id, name, synchronized_at)
       SELECT 'g' || lpad(CAST(i AS VARCHAR), 5, '0'), 'P' || CAST(i AS VARCHAR) || '/support',
              '2026-12-20T00:00:00.000Z'
       FROM range(1, ${OVER + 1}) AS t(i)`)
  } finally {
    await s.close()
  }
}

const DB = (): string[] => ['--db', dbPath()]

describe('名称解析 —— 叶子匹配下推后：组表规模不再误伤，候选超限仍拒绝（Codex recheck26 P1 + recheck27 P2-3）', () => {
  it('读族：组表超过读取上限但同名叶子只有 2 个 → 正常给出 ambiguous（两个候选都在）', async () => {
    await seed()
    out = ''
    const code = await resolveCommand(['--name', 'support', ...DB()])
    // Codex recheck26 P1 的原始缺陷是「第 1001 行之后的重名组看不见 → 当成唯一目标」。
    // Codex recheck27 Orca P2-3 把「以 / + leaf 结尾」下推进 SQL 后：命中数 = 候选数
    // = 2（g00001 / g10001）→ 如实 ambiguous，不再因为**整表**读不完而拒绝。
    expect(code).toBe(1)
    const e = errorOf()
    expect(e.kind).toBe('ambiguous')
    const cands = e.candidates as Array<Record<string, unknown>>
    expect(cands.map((c) => c.id).sort()).toEqual(['g00001', 'g10001'])
  })

  it('读族：同名叶子候选本身超过读取上限（10001 个）→ 仍然拒绝判定（退出码 2，不猜也不取第一个）', async () => {
    await seedManyLeaf()
    out = ''
    const code = await resolveCommand(['--name', 'support', ...DB()])
    expect(code).toBe(2)
    const e = errorOf()
    expect(e.kind).toBe('usage')
    expect(e.retryable).toBe(false)
    expect(String(e.message)).toContain('超过读取上限')
    expect(String(e.message)).toContain('无法判定是否唯一')
    // 绝不给出「唯一目标」——既不给 data，也不给 candidates。
    expect(parsed()).not.toHaveProperty('data')
    expect(e.candidates).toBeUndefined()
  })

  it('读族：完整路径仍可正常解析（拒绝只针对「判定不了唯一」的那条路）', async () => {
    await seed()
    out = ''
    // 完整路径走的是精确匹配（库里过滤），不依赖叶子扫描 → 上限之外也不影响。
    expect(await resolveCommand(['--name', 'B/support', ...DB()])).toBe(0)
    expect((data().target as Record<string, unknown>).id).toBe('g10001')
  })

  it('写族：ticket transfer --group 撞上被截断的候选集 → 退出码 2、fetch 零调用', async () => {
    await seedManyLeaf()
    const spy = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code: 200, data: { id: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', spy)
    out = ''
    const code = await ticketCommand(['transfer', '--ticket-id', '7', '--staff', '1', '--group', 'support', ...DB()])
    expect(code).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(String(errorOf().message)).toContain('超过读取上限')
  })

  it('写族：2 个同名叶子 → ambiguous（不替人挑）、fetch 零调用', async () => {
    await seed()
    const spy = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code: 200, data: { id: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', spy)
    out = ''
    const code = await ticketCommand(['transfer', '--ticket-id', '7', '--staff', '1', '--group', 'support', ...DB()])
    expect(code).toBe(1)
    expect(spy).not.toHaveBeenCalled()
    expect(errorOf().kind).toBe('ambiguous')
  })

  it('成员列表被截断：member_count 是准确总数，members_truncated 明说列表是残的', async () => {
    await seed()
    out = ''
    expect(await resolveCommand(['--name', 'M/big', ...DB()])).toBe(0)
    const t = data().target as Record<string, unknown>
    // ⚠️ 旧行为：member_count = members.length = 1000（**少报** 9001 人）。
    expect(t.member_count).toBe(OVER)
    expect(t.members_truncated).toBe(true)
    expect((t.members as unknown[]).length).toBe(MAX_ROW_LIMIT)
  })

  it('截断时孤儿数只是下限：warning 必须说「真实数量 ≥ 该数」（Codex recheck27 复审 P2-4）', async () => {
    await seed()
    // 把已列出范围内的一名成员改成对不上 staff 的孤儿（排序按 staff_id，'missing-1' 在最前，
    // 必然落在前 MAX_ROW_LIMIT 行内）。
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    try {
      await s.query(`UPDATE staff_group_members SET staff_id = 'missing-1' WHERE group_id = 'gM' AND staff_id = 's00001'`)
    } finally { await s.close() }
    out = ''
    expect(await resolveCommand(['--name', 'M/big', ...DB()])).toBe(0)
    const w = ((parsed().meta as Record<string, unknown>).warnings as string[]).join('\n')
    // 文案不得读成全量结论：列表被截断时只能数到前 N 行，孤儿数的真值是「≥ 该数」。
    expect(w).toContain(`已列出的 ${MAX_ROW_LIMIT} 行成员里有 1 个`)
    expect(w).toContain('真实数量 ≥ 该数')
  })

  it('成员没被截断时 members_truncated 为 false（不要把「没截断」也报成截断）', async () => {
    await seed()
    out = ''
    // 'A/support' 组没有成员记录 → 0 成员、不是截断。
    expect(await resolveCommand(['--name', 'A/support', ...DB()])).toBe(0)
    const t = data().target as Record<string, unknown>
    expect(t.member_count).toBe(0)
    expect(t.members_truncated).toBe(false)
    expect(t.members).toEqual([])
  })
})

describe('名称解析 —— 显式放大上限（不是退回缺省上限）', () => {
  it('组数超过缺省上限（1000）但没超过显式上限 → 裸叶子名照常解析，不该被当成「读不全」', async () => {
    // 2000 个组：超出缺省上限 1000，但一次能读完 → 必须**照常解析**。
    // ⚠️ 这一条钉的是「显式放大上限」这半边：只把上限调回缺省值的话，
    // 这里会误报成「候选超限」而拒绝（把能判定的库判成判不了）。
    await seed(2000)
    out = ''
    expect(await resolveCommand(['--name', 'support', ...DB()])).toBe(0)
    const t = data().target as Record<string, unknown>
    expect(t.entity).toBe('group')
    expect(t.name).toBe('A/support')
    expect(data().matched_by).toEqual(['name-leaf'])
  })
})
