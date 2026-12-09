// tests/commands/ticket-read.test.ts —— 工单实时读命令族（design 2026-12-09）。
//
// 形态沿 tests/commands/kb.test.ts：隔离 HOME（凭证合流读 ~/.config/qiyu/config.json）+
// fetch 打桩 + spy stdout/stderr。全程不打真实七鱼服务：fetch 被 vi.stubGlobal 替换。
//
// 时间一律冻结（Date.now mock）：默认窗/锚点/边界带全部依赖 now，不冻结的断言会在
// 午夜或跨天时变成 flake。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ticketReadCommand, ticketSearchFieldNotes, ticketGetFieldNotes, ticketLogsFieldNotes } from '../../src/commands/ticket-read.js'
import { __resetBuckets } from '../../src/core/http.js'

const DAY = 86_400_000
/** 冻结时钟：上海 2026-12-10 12:00。 */
const T = Date.UTC(2026, 11, 10, 4, 0, 0)

let home = ''
let out = ''
let err = ''
let clockNow = T

beforeEach(() => {
  out = ''; err = ''
  home = mkdtempSync(join(tmpdir(), 'qiyu-ticket-read-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test')
  vi.stubEnv('QIYU_APP_SECRET', 's-test')
  vi.stubEnv('QIYU_DB_PATH', '')
  clockNow = T
  vi.spyOn(Date, 'now').mockImplementation(() => clockNow)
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
const errorOf = (): Record<string, unknown> => (parsed().error ?? {}) as Record<string, unknown>

/** ISO（带 Z）——时间 flag 的合法输入形态。 */
const iso = (ms: number): string => new Date(ms).toISOString()

/** shape C 信封 fetch 打桩：message 是内层 JSON 原文（可传字符串以构造陷阱）。 */
function stubSearch(inner: { total: number; tickets: unknown[] } | string): ReturnType<typeof vi.fn> {
  const message = typeof inner === 'string' ? inner : JSON.stringify(inner)
  const spy = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code: 200, message }),
    { status: 200, headers: { 'content-type': 'application/json' } })))
  vi.stubGlobal('fetch', spy)
  return spy
}

/** HTTP 状态桩（429 等错误载体）。 */
function stubStatus(status: number): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.resolve(new Response('rate limited', { status })))
  vi.stubGlobal('fetch', spy)
  return spy
}

/** 原始响应体桩（畸形 JSON 修复路径：body 必须是逐字文本，不能先 stringify 成合法 JSON）。 */
function stubRaw(text: string): ReturnType<typeof vi.fn> {
  const spy = vi.fn(() => Promise.resolve(new Response(text,
    { status: 200, headers: { 'content-type': 'application/json' } })))
  vi.stubGlobal('fetch', spy)
  return spy
}

/** 任意顶层 JSON 桩（shape A 响应：`{code, data}` / 错误 `{code, message}`）。 */
function stubJson(raw: unknown): ReturnType<typeof vi.fn> {
  return stubRaw(JSON.stringify(raw))
}

/** 从 fetch 打桩的调用里取出请求体（POST body 是 JSON 字符串）。 */
function bodyOf(spy: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const init = (spy.mock.calls[call] as unknown[])[1] as RequestInit
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

/** 请求 URL（凭证选档断言用：URL 的查询串带 appKey）。 */
function urlOf(spy: ReturnType<typeof vi.fn>, call = 0): string {
  return String((spy.mock.calls[call] as unknown[])[0])
}

/** 请求体 → snake_case 逐键投影（测试侧独立实现，不复用产品代码的 appliedOf）。 */
function snake(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), v]))
}

function writeCfg(obj: unknown): void {
  mkdirSync(join(home, '.config', 'qiyu'), { recursive: true, mode: 0o700 })
  const p = join(home, '.config', 'qiyu', 'config.json')
  writeFileSync(p, JSON.stringify(obj))
  chmodSync(p, 0o600)
}

const EMPTY = { total: 0, tickets: [] as unknown[] }

describe('ticket search：两轴时间合成与请求体', () => {
  it('默认窗 [now−30d, now] 显式发送；limit 默认 100、offset 显式 0', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search'])).toBe(0)
    const body = bodyOf(spy)
    expect(body).toEqual({ start: T - 30 * DAY, end: T, limit: 100, offset: 0 })
    // applied 与请求 body 归一后逐键一致（键名 snake_case）
    expect(meta().applied).toEqual(snake(body))
    // resolved_range 是发出区间的上海 ISO（字面钉住形态）
    expect(meta().resolved_range).toEqual({
      start: '2026-11-10T12:00:00+08:00', end: '2026-12-10T12:00:00+08:00',
    })
    expect(meta().endpoint).toBe('ticket.search')
    // {total:0,tickets:[]} 是合法空页，不置 not_found、不带 warnings
    expect(data()).toEqual({ total: 0, tickets: [] })
    expect(meta().not_found).toBeUndefined()
    expect(meta().warnings).toBeUndefined()
  })

  it('--since 单给 → end=now；--until 单给 → start=until−30d', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--since', iso(T - 5 * DAY)])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ start: T - 5 * DAY, end: T })

    const spy2 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--until', iso(T - 5 * DAY)])).toBe(0)
    expect(bodyOf(spy2)).toMatchObject({ start: T - 35 * DAY, end: T - 5 * DAY })
  })

  it('--since + --until 原样成对发送', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search',
      '--since', iso(T - 7 * DAY), '--until', iso(T - 2 * DAY)])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ start: T - 7 * DAY, end: T - 2 * DAY })
  })

  it('op-only：请求体没有 start/end；applied 与 resolved_range 按轴排他', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--op-since', '1d', '--op-until', '0d'])).toBe(0)
    const body = bodyOf(spy)
    expect(body).toEqual({ opStart: T - DAY, opEnd: T, limit: 100, offset: 0 })
    expect('start' in body).toBe(false)
    expect('end' in body).toBe(false)
    expect(meta().applied).toEqual(snake(body))
    expect(Object.keys(meta().applied as object).sort()).toEqual(['limit', 'offset', 'op_end', 'op_start'])
    const rr = meta().resolved_range as Record<string, string>
    expect(Object.keys(rr).sort()).toEqual(['op_end', 'op_start'])
    expect(rr.op_start).toBe('2026-12-09T12:00:00+08:00')
    expect(rr.op_end).toBe('2026-12-10T12:00:00+08:00')
  })

  it('--status 0 显式发送；省略时不发该键；--template-id 原样透传', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--status', '0', '--template-id', '42'])).toBe(0)
    const body = bodyOf(spy)
    expect(body.status).toBe(0)
    expect(body.templateId).toBe(42)
    expect(meta().applied).toMatchObject({ status: 0, template_id: 42 })

    const spy2 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search'])).toBe(0)
    expect('status' in bodyOf(spy2)).toBe(false)
    expect('templateId' in bodyOf(spy2)).toBe(false)
  })

  it('--limit 500 过；501/0/小数/溢出拒绝且 fetch 零调用', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--limit', '500'])).toBe(0)
    expect(bodyOf(spy).limit).toBe(500)

    for (const bad of ['501', '0', '1.5', '9007199254740993']) {
      const spyBad = stubSearch(EMPTY)
      expect(await ticketReadCommand(['search', '--limit', bad]), bad).toBe(2)
      expect(spyBad, bad).not.toHaveBeenCalled()
    }
  })

  it('--offset 默认 0 显式发送；-1（值位以 - 开头）/小数/溢出拒绝且 fetch 零调用', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--offset', '0'])).toBe(0)
    expect(bodyOf(spy).offset).toBe(0)

    for (const bad of ['-1', '1.5', '9007199254740993']) {
      const spyBad = stubSearch(EMPTY)
      expect(await ticketReadCommand(['search', '--offset', bad]), bad).toBe(2)
      expect(spyBad, bad).not.toHaveBeenCalled()
    }
  })
})

describe('ticket search：两轴拒绝分支（退出码 2、fetch 零调用）', () => {
  const cases: Array<[string, string[]]> = [
    ['op 轴单给 --op-since', ['--op-since', '1d']],
    ['op 轴单给 --op-until', ['--op-until', '0d']],
    ['零宽窗（--op-since 0d --op-until 0d）', ['--op-since', '0d', '--op-until', '0d']],
    ['倒序（--op-since 0d --op-until 1d）', ['--op-since', '0d', '--op-until', '1d']],
    ['--since 0d 单给 → 起点=终点', ['--since', '0d']],
    ['epoch ISO 用于 --since', ['--since', '1970-01-01T00:00:00Z', '--until', '1d']],
    ['epoch ISO 用于 --op-until', ['--op-since', '1d', '--op-until', '1970-01-01T00:00:00Z']],
    ['两轴合用', ['--since', '1d', '--op-since', '1d', '--op-until', '0d']],
    ['时间值无法解析', ['--since', '不是时间']],
    ['非 ISO 形态', ['--since', '2026/12/01']],
    ['--op-since 早于 now−31d', ['--op-since', iso(T - 31 * DAY - 1), '--op-until', '0d']],
    ['create 跨度 90d+1ms', ['--since', iso(T - 90 * DAY - 1), '--until', iso(T)]],
    ['op 跨度 90d+1ms', ['--op-since', iso(T - 31 * DAY), '--op-until', iso(T + 59 * DAY + 1)]],
    ['--template-id 0', ['--template-id', '0']],
  ]
  for (const [name, argv] of cases) {
    it(name, async () => {
      const spy = stubSearch(EMPTY)
      expect(await ticketReadCommand(['search', ...argv]), name).toBe(2)
      expect(spy, name).not.toHaveBeenCalled()
    })
  }

  it('两轴合用的话术指路 get/logs 与 op 轴', async () => {
    stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--since', '1d', '--op-since', '1d', '--op-until', '0d'])).toBe(2)
    expect(err).toContain('ticket get')
  })

  it('op 轴单给的话术点破「静默返回全量」', async () => {
    stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--op-since', '1d'])).toBe(2)
    expect(err).toContain('全量')
  })
})

describe('ticket search：时间边界（冻结时钟）', () => {
  it('create 跨度恰 90d 过', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--since', iso(T - 90 * DAY), '--until', iso(T)])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ start: T - 90 * DAY, end: T })
  })

  it('opStart 恰 now−31d 过（且落在边界带 → 带警告）；早 1ms 拒', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search',
      '--op-since', iso(T - 31 * DAY), '--op-until', '0d'])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ opStart: T - 31 * DAY, opEnd: T })
    const warnings = meta().warnings as string[]
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('31d')
  })

  it('op 跨度恰 90d 过（未来方向 opEnd 不禁止）', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search',
      '--op-since', iso(T - 31 * DAY), '--op-until', iso(T + 59 * DAY)])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ opStart: T - 31 * DAY, opEnd: T + 59 * DAY })
  })

  it('边界带：opStart = now−30.5d → 警告；now−29d → 无 warnings 键', async () => {
    stubSearch(EMPTY)
    expect(await ticketReadCommand(['search',
      '--op-since', iso(T - 30.5 * DAY), '--op-until', '0d'])).toBe(0)
    const warnings = meta().warnings as string[]
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('钳')

    out = ''  // 第二次调用：重置捕获（beforeEach 只在用例之间重置）
    stubSearch(EMPTY)
    expect(await ticketReadCommand(['search',
      '--op-since', iso(T - 29 * DAY), '--op-until', '0d'])).toBe(0)
    expect(meta().warnings).toBeUndefined()
  })

  it('--until 0d 单给合法（start = now−30d）', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--until', '0d'])).toBe(0)
    expect(bodyOf(spy)).toMatchObject({ start: T - 30 * DAY, end: T })
  })

  it('--op-since yesterday 回落到上海昨日 00:00（单点，不是单日窗）', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--op-since', 'yesterday', '--op-until', '0d'])).toBe(0)
    // T = 上海 12-10 12:00 → 上海昨日 00:00 = 12-09 00:00（+08:00）
    expect(bodyOf(spy)).toMatchObject({ opStart: Date.UTC(2026, 11, 8, 16), opEnd: T })
  })
})

describe('ticket search：手动翻页固定窗（resolved_range 回传）', () => {
  it('创建轴：次屏用首屏 resolved_range 作 --since/--until，端点逐毫秒相等（跨时钟推进）', async () => {
    const spy1 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search'])).toBe(0)
    const first = bodyOf(spy1)
    const rr = meta().resolved_range as Record<string, string>

    clockNow = T + 5 * DAY  // 两次调用之间时钟推进
    const spy2 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--since', rr.start!, '--until', rr.end!])).toBe(0)
    const second = bodyOf(spy2)
    expect(second.start).toBe(first.start)
    expect(second.end).toBe(first.end)
  })

  it('op 轴：次屏用首屏 op 端点回传，端点不随当前时钟重算', async () => {
    const spy1 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--op-since', '1d', '--op-until', '0d'])).toBe(0)
    const first = bodyOf(spy1)
    const rr = meta().resolved_range as Record<string, string>

    clockNow = T + 3 * DAY
    const spy2 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--op-since', rr.op_start!, '--op-until', rr.op_end!])).toBe(0)
    const second = bodyOf(spy2)
    expect(second.opStart).toBe(first.opStart)
    expect(second.opEnd).toBe(first.opEnd)
  })

  it('边界：首屏 opStart=now−31d 合法，时钟推进后同值被下界拒绝（预期行为）', async () => {
    const spy1 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search',
      '--op-since', iso(T - 31 * DAY), '--op-until', '0d'])).toBe(0)
    const first = bodyOf(spy1)

    clockNow = T + 1
    const spy2 = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search',
      '--op-since', iso(first.opStart as number), '--op-until', iso(first.opEnd as number)])).toBe(2)
    expect(spy2).not.toHaveBeenCalled()
  })
})

describe('ticket search：容器校验（原始数词与重复键）', () => {
  it('{total:0,tickets:[]} 合法空页：不置 not_found、无警告', async () => {
    stubSearch(EMPTY)
    expect(await ticketReadCommand(['search'])).toBe(0)
    expect(meta().not_found).toBeUndefined()
    expect(meta().warnings).toBeUndefined()
  })

  const traps: Array<[string, string]> = [
    ['小数被 JSON.parse 舍入（9007199254740991.1）', '{"total":9007199254740991.1,"tickets":[]}'],
    ['负指数下溢（-1e-400 舍成 -0）', '{"total":-1e-400,"tickets":[]}'],
    ['指数形态（1e2 舍成 100）', '{"total":1e2,"tickets":[]}'],
    ['超大指数（1e999 → Infinity）', '{"total":1e999,"tickets":[]}'],
    ['负数', '{"total":-5,"tickets":[]}'],
    ['字符串数词', '{"total":"7","tickets":[]}'],
    ['重复 total（转义拼写 to\\u0074al 解码同名）', '{"total":5,"to\\u0074al":7,"tickets":[]}'],
    ['转义拼写单键 + 非法数词', '{"to\\u0074al":1e-400,"tickets":[]}'],
    ['缺 total', '{"tickets":[]}'],
    ['缺 tickets', '{"total":5}'],
    ['载荷不是对象（true）', 'true'],
  ]
  for (const [name, message] of traps) {
    it(`拒绝：${name}`, async () => {
      const spy = stubSearch(message)
      expect(await ticketReadCommand(['search']), name).toBe(1)
      expect(errorOf().kind).toBe('internal')
      expect(errorOf().retryable).toBe(false)
      expect(String(errorOf().message)).toContain('形态漂移')
      expect(spy).toHaveBeenCalledTimes(1)
    })
  }

  it('两组数词都合法的重复键（total=5, to\\u0074al=7, tickets 合法）必须拒（判重守卫本身）', async () => {
    stubSearch('{"total":5,"to\\u0074al":7,"tickets":[]}')
    expect(await ticketReadCommand(['search'])).toBe(1)
    expect(String(errorOf().message)).toContain('重复')
  })
})

describe('ticket search：短读判据（与 searchAllPages 同源语义）', () => {
  it('返回 0 行且 offset < total → warnings 单元素（含 0 行与 offset/total）', async () => {
    stubSearch({ total: 10, tickets: [] })
    expect(await ticketReadCommand(['search', '--offset', '0'])).toBe(0)
    const warnings = meta().warnings as string[]
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('0 行')
    expect(warnings[0]).toContain('offset')
  })

  it('offset = total → 合法空页，无短读说明', async () => {
    stubSearch({ total: 10, tickets: [] })
    expect(await ticketReadCommand(['search', '--offset', '10'])).toBe(0)
    expect(meta().warnings).toBeUndefined()
  })

  it('边界带与短读同次触发 → 两条并存（互不覆盖）', async () => {
    stubSearch({ total: 10, tickets: [] })
    expect(await ticketReadCommand(['search',
      '--op-since', iso(T - 30.5 * DAY), '--op-until', '0d'])).toBe(0)
    const warnings = meta().warnings as string[]
    expect(warnings).toHaveLength(2)
  })
})

describe('ticket search：凭证上下文（--profile 仅凭证选档）', () => {
  it('--profile beta（QIYU_PROFILE=alpha）→ 请求用 beta 档 appKey 且零开库', async () => {
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', ''); vi.stubEnv('QIYU_PROFILE', 'alpha')
    writeCfg({ profiles: {
      alpha: { credentials: { appKey: 'alpha-key', appSecret: 'a-s' } },
      beta: { credentials: { appKey: 'beta-key', appSecret: 'b-s' } },
    } })
    const dbPath = join(home, 'never.duckdb')
    vi.stubEnv('QIYU_DB_PATH', dbPath)
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--profile', 'beta'])).toBe(0)
    expect(urlOf(spy)).toContain('appKey=beta-key')
    expect(existsSync(dbPath), '凭证选档不得打开本地库').toBe(false)
  })

  it('未带 --profile → 凭证按 QIYU_PROFILE 选档（alpha）', async () => {
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', ''); vi.stubEnv('QIYU_PROFILE', 'alpha')
    writeCfg({ profiles: {
      alpha: { credentials: { appKey: 'alpha-key', appSecret: 'a-s' } },
      beta: { credentials: { appKey: 'beta-key', appSecret: 'b-s' } },
    } })
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search'])).toBe(0)
    expect(urlOf(spy)).toContain('appKey=alpha-key')
  })

  it('环境凭证齐备 + --profile → 退出 2、零 fetch（互斥）', async () => {
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--profile', 'beta'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('环境凭证')
    expect(err).toContain('--profile')
  })

  it('环境凭证缺一只 + --profile → 退出 2、零 fetch（互斥）', async () => {
    vi.stubEnv('QIYU_APP_SECRET', '')
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--profile', 'beta'])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('QIYU_APP_KEY')
  })

  it('--profile 空串 → 退出 2、零 fetch（不回落默认档）', async () => {
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    const spy = stubSearch(EMPTY)
    expect(await ticketReadCommand(['search', '--profile', ''])).toBe(2)
    expect(spy).not.toHaveBeenCalled()
    expect(err).toContain('不能为空')
  })

  it('叶级拒绝 --db / --backend（search 不声明存储定位）', async () => {
    for (const argv of [['--db', '/tmp/x'], ['--backend', 'duckdb']]) {
      const spy = stubSearch(EMPTY)
      expect(await ticketReadCommand(['search', ...argv]), String(argv)).toBe(2)
      expect(spy).not.toHaveBeenCalled()
    }
  })
})

describe('ticket search：限流回退整体抑制（设计稿 §4.6）', () => {
  it('429 → 原样 rate_limit、无 switch_to_local/本地表建议、hint 带原因句', async () => {
    // 库文件真实存在（若实现仍消费本地回退，ticket.search 恰是唯一有映射的端点）
    const dbPath = join(home, 'exists.duckdb')
    writeFileSync(dbPath, '')
    vi.stubEnv('QIYU_DB_PATH', dbPath)
    assertSuppressed(await (async () => { const spy = stubStatus(429); const code = await ticketReadCommand(['search']); expect(spy).toHaveBeenCalledTimes(1); return code })())
  })

  it('环境凭证 + 429 → 同样抑制（无库文件）', async () => {
    assertSuppressed(await (async () => { stubStatus(429); return ticketReadCommand(['search']) })())
  })

  function assertSuppressed(code: number): void {
    expect(code).toBe(1)
    const e = errorOf()
    expect(e.kind).toBe('rate_limit')
    expect(e.retry_strategy).toBeUndefined()
    expect(e.fallback).toBeUndefined()
    expect(String(e.hint)).toContain('不提供本地回退')
    for (const word of ['switch_to_local', 'db tables', 'sync status', 'query --table']) {
      expect(String(e.hint), word).not.toContain(word)
    }
  }
})

describe('ticket search：帮助', () => {
  it('leaf --help 退出 0，正文写明 --profile 的凭证作用', async () => {
    expect(await ticketReadCommand(['search', '--help'])).toBe(0)
    expect(out).toContain('--profile')
    expect(out).toContain('仅凭证')
  })

  it('未知子命令 / 无子命令 → 退出 2 并列出可用子命令', async () => {
    expect(await ticketReadCommand([])).toBe(2)
    expect(err).toContain('可用子命令')
    expect(await ticketReadCommand(['nope'])).toBe(2)
    expect(err).toContain('search')
  })
})

// ————————————————————————————————————————————————————————————————
// Task 6：ticket get / ticket logs
// ————————————————————————————————————————————————————————————————

/** get 的成功载荷夹具：含 9 个未文档化键（§5.4）+ 正文里的 `,123:` 陷阱文本。 */
const DETAIL = {
  id: 123, status: 20, content: '示例,123:说明',
  connectionId: 'sess-1', connectionType: 1, foreword: 'f', fromType: 2,
  holderPlatformId: 3, isRichText: true, receiver: 'r', sender: 's',
  lastFinishTime: 1_700_000_000_000,
  follower: { '5000004': 'Zhang San' },
  customField: [{ id: 1, value: 'v' }],
}

/** logs 的成功载荷夹具：覆盖图例锚点字段（时间降序、哨兵、内嵌 JSON、nodeInfoList）。 */
const LOG_ROWS = [{
  id: 1001, time: 1_700_000_100_000, action: '关闭工单', actionType: 25,
  info: [{ title: '', content: '已关闭' }],
  staffId: -1, holderId: -99, connectionId: 'sess-9',
  custom: [{ value: '{"id":1,"name":"选项A"}' }],
  nodeInfoList: [{ name: '自动关闭' }],
}]

describe('ticket get：容器、空形与修复贯通', () => {
  it('{data:{…}} 原样透传（未文档化键不裁剪）；applied 回显 ticket_id', async () => {
    stubJson({ code: 200, data: DETAIL })
    expect(await ticketReadCommand(['get', '--ticket-id', '123'])).toBe(0)
    expect(data()).toEqual({ data: DETAIL })
    expect(meta().applied).toEqual({ ticket_id: 123 })
    expect(meta().endpoint).toBe('ticket.new.detail')
    expect(meta().not_found).toBeUndefined()
    expect(meta().repaired).toBeUndefined()
    expect(meta().warning).toBeUndefined()
    const d = (data() as { data: Record<string, unknown> }).data
    for (const k of ['connectionId', 'connectionType', 'foreword', 'fromType',
      'holderPlatformId', 'isRichText', 'receiver', 'sender', 'lastFinishTime']) {
      expect(k in d, `未文档化键 ${k} 不得被裁剪`).toBe(true)
    }
  })

  it('data:null → not_found + warning', async () => {
    stubJson({ code: 200, data: null })
    expect(await ticketReadCommand(['get', '--ticket-id', '123'])).toBe(0)
    expect(data()).toEqual({ data: null })
    expect(meta().not_found).toBe(true)
    expect(String(meta().warning)).toContain('未实测')
  })

  it('缺 data（{code:200}）→ not_found + warning（data 为 null）', async () => {
    stubJson({ code: 200 })
    expect(await ticketReadCommand(['get', '--ticket-id', '123'])).toBe(0)
    expect(data()).toEqual({ data: null })
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toBeDefined()
  })

  it('data:{} 空对象 → not_found + warning（不把空对象当正常详情）', async () => {
    stubJson({ code: 200, data: {} })
    expect(await ticketReadCommand(['get', '--ticket-id', '123'])).toBe(0)
    expect(data()).toEqual({ data: {} })
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toBeDefined()
  })

  it('容器非对象（data 是数组）→ kind:internal 形态漂移', async () => {
    stubJson({ code: 200, data: [1, 2] })
    expect(await ticketReadCommand(['get', '--ticket-id', '123'])).toBe(1)
    expect(errorOf().kind).toBe('internal')
    expect(String(errorOf().message)).toContain('形态漂移')
  })

  it('14106 → 既有 kind:param（不新增映射）', async () => {
    stubJson({ code: 14106, message: 'Invalid worksheet' })
    expect(await ticketReadCommand(['get', '--ticket-id', '999'])).toBe(1)
    expect(errorOf().kind).toBe('param')
    expect(errorOf().code).toBe('14106')
  })

  it('畸形 follower 定点修复 → repaired:true + warning；正文 content 字节不变', async () => {
    stubRaw('{"code":200,"data":{"content":"示例,123:说明","follower":{5000004:"Zhang San",5000001:"Some Department-Li Si"}}}')
    expect(await ticketReadCommand(['get', '--ticket-id', '123'])).toBe(0)
    expect(meta().repaired).toBe(true)
    expect(String(meta().warning)).toContain('修复')
    expect(meta().not_found).toBeUndefined()
    const d = (data() as { data: Record<string, unknown> }).data
    expect(d.content, '字符串字面量内部一个字节都不许改').toBe('示例,123:说明')
    expect(d.follower).toEqual({ '5000004': 'Zhang San', '5000001': 'Some Department-Li Si' })
  })

  it('--ticket-id 缺失 / 0 / 小数 → 退出 2、零 fetch', async () => {
    for (const argv of [[], ['--ticket-id', '0'], ['--ticket-id', '1.5']]) {
      const spy = stubJson({ code: 200, data: DETAIL })
      expect(await ticketReadCommand(['get', ...argv]), String(argv)).toBe(2)
      expect(spy, String(argv)).not.toHaveBeenCalled()
    }
  })
})

describe('ticket logs：根数组与空形', () => {
  it('根数组原样透传（元素字段不裁剪）；applied 回显 ticket_id', async () => {
    stubJson({ code: 200, data: LOG_ROWS })
    expect(await ticketReadCommand(['logs', '--ticket-id', '123'])).toBe(0)
    expect(data()).toEqual(LOG_ROWS)
    expect(meta().applied).toEqual({ ticket_id: 123 })
    expect(meta().endpoint).toBe('ticket.log')
    expect(meta().not_found).toBeUndefined()
    expect(meta().warning).toBeUndefined()
  })

  it('空数组 → not_found + warning（措辞按 §4.6 限定）', async () => {
    stubJson({ code: 200, data: [] })
    expect(await ticketReadCommand(['logs', '--ticket-id', '123'])).toBe(0)
    expect(data()).toEqual([])
    expect(meta().not_found).toBe(true)
    const w = String(meta().warning)
    expect(w).toContain('未实测')
    expect(w).toContain('get')
  })

  it('data:{} 非数组 → kind:internal（不透传）', async () => {
    stubJson({ code: 200, data: {} })
    expect(await ticketReadCommand(['logs', '--ticket-id', '123'])).toBe(1)
    expect(errorOf().kind).toBe('internal')
    expect(String(errorOf().message)).toContain('形态漂移')
  })

  it('缺 data → kind:internal（容器不是数组）', async () => {
    stubJson({ code: 200 })
    expect(await ticketReadCommand(['logs', '--ticket-id', '123'])).toBe(1)
    expect(errorOf().kind).toBe('internal')
  })

  it('14106 → 既有 kind:param', async () => {
    stubJson({ code: 14106, message: 'Invalid worksheet' })
    expect(await ticketReadCommand(['logs', '--ticket-id', '999'])).toBe(1)
    expect(errorOf().kind).toBe('param')
  })
})

describe('ticket get/logs：凭证选档（--profile 仅凭证、零开库）', () => {
  const twoProfiles = (): void => {
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', ''); vi.stubEnv('QIYU_PROFILE', 'alpha')
    writeCfg({ profiles: {
      alpha: { credentials: { appKey: 'alpha-key', appSecret: 'a-s' } },
      beta: { credentials: { appKey: 'beta-key', appSecret: 'b-s' } },
    } })
  }

  it('get --profile beta（QIYU_PROFILE=alpha）→ 请求用 beta 档且零开库', async () => {
    twoProfiles()
    const dbPath = join(home, 'never.duckdb')
    vi.stubEnv('QIYU_DB_PATH', dbPath)
    const spy = stubJson({ code: 200, data: DETAIL })
    expect(await ticketReadCommand(['get', '--ticket-id', '123', '--profile', 'beta'])).toBe(0)
    expect(urlOf(spy)).toContain('appKey=beta-key')
    expect(existsSync(dbPath), '凭证选档不得打开本地库').toBe(false)
  })

  it('logs --profile beta → 请求用 beta 档且零开库', async () => {
    twoProfiles()
    const dbPath = join(home, 'never.duckdb')
    vi.stubEnv('QIYU_DB_PATH', dbPath)
    const spy = stubJson({ code: 200, data: LOG_ROWS })
    expect(await ticketReadCommand(['logs', '--ticket-id', '123', '--profile', 'beta'])).toBe(0)
    expect(urlOf(spy)).toContain('appKey=beta-key')
    expect(existsSync(dbPath)).toBe(false)
  })

  it('get 未带 --profile → 回落 QIYU_PROFILE 选档（alpha）', async () => {
    twoProfiles()
    const spy = stubJson({ code: 200, data: DETAIL })
    expect(await ticketReadCommand(['get', '--ticket-id', '123'])).toBe(0)
    expect(urlOf(spy)).toContain('appKey=alpha-key')
  })

  it('get/logs：环境凭证任一非空 + --profile → 退出 2、零 fetch、零开库', async () => {
    for (const sub of ['get', 'logs']) {
      const dbPath = join(home, `never-${sub}.duckdb`)
      vi.stubEnv('QIYU_DB_PATH', dbPath)
      const spy = stubJson({ code: 200, data: sub === 'get' ? DETAIL : LOG_ROWS })
      expect(await ticketReadCommand([sub, '--ticket-id', '123', '--profile', 'beta']), sub).toBe(2)
      expect(spy, sub).not.toHaveBeenCalled()
      expect(existsSync(dbPath), sub).toBe(false)
    }
  })

  it('get/logs：--profile 空串 → 退出 2、零 fetch（不回落默认档）', async () => {
    vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
    for (const sub of ['get', 'logs']) {
      const spy = stubJson({ code: 200, data: sub === 'get' ? DETAIL : LOG_ROWS })
      expect(await ticketReadCommand([sub, '--ticket-id', '123', '--profile', '']), sub).toBe(2)
      expect(spy, sub).not.toHaveBeenCalled()
    }
    expect(err).toContain('不能为空')
  })
})

describe('ticket 读族图例：锚点与凭证披露', () => {
  it('logs 图例锚：actionType 开集不可反推 / info.title 可空 / corpName 稀疏 / -1/-99 哨兵 / custom 内嵌 JSON / nodeInfoList / connectionId 来源 / 降序无分页', () => {
    const n = ticketLogsFieldNotes()
    expect(n.actionType).toContain('开集')
    expect(n.actionType).toContain('反推')
    expect(n['info.title']).toContain('空')
    expect(n['info.title']).toContain('content')
    expect(n.corpName).toContain('0/177')
    expect(n.staffId).toContain('-1')
    expect(n.holderId).toContain('-99')
    expect(n['custom[].value']).toContain('JSON')
    expect(n.nodeInfoList).toContain('自动')
    expect(n.connectionId).toContain('sessionId')
    expect(n.time).toContain('降序')
    expect(n.time).toContain('无分页')
  })

  it('get 图例锚：data 不裁剪、lastFinishTime 仅 status=20、follower 对象形态', () => {
    const n = ticketGetFieldNotes()
    expect(n.data).toContain('不裁剪')
    expect(n.data).toContain('lastFinishTime')
    expect(n.data).toContain('status=20')
    expect(n.data).toContain('follower')
    expect(n.not_found).toContain('14106')
    expect(n.warning).toContain('repaired')
  })

  it('search/get/logs 图例均披露 --profile 仅凭证选档、互斥与默认档回落', () => {
    for (const fn of [ticketSearchFieldNotes, ticketGetFieldNotes, ticketLogsFieldNotes]) {
      const text = Object.values(fn()).join('\n')
      expect(text).toContain('--profile')
      expect(text).toContain('仅凭证')
      expect(text).toContain('绝不打开本地库')
      expect(text).toContain('互斥')
      expect(text).toContain('QIYU_PROFILE')
    }
  })
})

describe('ticket get/logs：帮助', () => {
  it('叶级 --help 退出 0，写明 --profile 的凭证作用与 14106 语义', async () => {
    for (const sub of ['get', 'logs']) {
      out = ''
      expect(await ticketReadCommand([sub, '--help']), sub).toBe(0)
      expect(out).toContain('--profile')
      expect(out).toContain('仅凭证')
      expect(out).toContain('14106')
    }
  })
})
