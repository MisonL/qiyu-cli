// tests/commands/sync.test.ts —— D-T12：sync tasks 子命令形态（骨架沿 store.ts）。
// D-T13 追加：sync run 子命令 —— 区间参数/输出契约/进度/退出码/store 未初始化。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { syncCommand } from '../../src/commands/sync.js'
import { orderTasks, storeInitFail } from '../../src/commands/sync-run.js'
import { taskById, SYNC_TASKS } from '../../src/sync/registry.js'
import { __setPlatform, __setRun, __resetScheduleDeps } from '../../src/schedule/install.js'
import { advanceWatermark, markPending, recordGap, readWatermark } from '../../src/sync/state.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { __resetBuckets } from '../../src/core/http.js'
import { __resetPermissionWarnings } from '../../src/core/config.js'
import { __setSleep as setReportSleep } from '../../src/sync/tasks/reports.js'
import { __setSleep as setKnowledgeSleep } from '../../src/sync/tasks/knowledge.js'
import type { Store } from '../../src/store/types.js'

// L1 对冲：真库冷启动偶发 >5s（同 tests/store/duckdb.test.ts / tasks-dim.test.ts）。
// ⚠️ 30s：本文件含多条真实网络桩 + 真库的端到端用例，机器有并发负载时 15s 仍会假失败
//（2026-10-20 实测：单独跑 67/67 绿，全量并发时两条 15s 超时）。
vi.setConfig({ testTimeout: 30_000 })

let out = ''
let err = ''
let dir = ''
beforeEach(() => {
  out = ''; err = ''
  dir = mkdtempSync(join(tmpdir(), 'qiyu-syncrun-'))
  captureSinks((s) => { out += s }, (s) => { err += s })
  vi.stubEnv('HOME', dir)   // 隔离真实 ~（store 配置与默认库路径都走 HOME）
  vi.stubEnv('USERPROFILE', dir)
  vi.stubEnv('QIYU_APP_KEY', 'test-key')
  vi.stubEnv('QIYU_APP_SECRET', 'test-secret')
  __resetPermissionWarnings()   // 模块级警告去重表：用例之间必须互不污染
  // 注入的 sleep 代表「等满了 retryAfter」——令牌桶按真实时钟计窗，
  // 测试用清桶模拟时间推进（与真实等待后放行等价，T7/T11 夹具同款）
  __resetBuckets()
  setReportSleep(async () => { __resetBuckets() })
  setKnowledgeSleep(async () => { __resetBuckets() })
  // T14：调度命令的平台与外部命令注入——默认 darwin + 不触真系统的假 runner
  __setPlatform(() => 'darwin')
  __setRun(runMock)
  runMock.mockClear()
})
afterEach(() => { __resetScheduleDeps(); vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })
const data = (): Record<string, unknown> => JSON.parse(out).data
const dbPath = (): string => join(dir, 'q.db')

async function fresh(): Promise<Store> {
  const s = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  await s.init()
  return s
}

describe('sync tasks', () => {
  it('输出 21 个任务与 2 个 unsupported 条目', async () => {
    expect(await syncCommand(['tasks'])).toBe(0)
    const d = data()
    const tasks = d.tasks as Array<Record<string, unknown>>
    const unsupported = d.unsupported as Array<Record<string, unknown>>
    expect(tasks.length).toBe(21)
    expect(unsupported).toEqual([
      { id: 'realtime.session', unsupported: 'realtime' },
      { id: 'realtime.ipcc', unsupported: 'realtime' },
    ])
    // 任务条目带 id 与 table（Agent 可直接对回表名）
    const overview = tasks.find((t) => t.id === 'reports.overview')
    expect(overview).toBeDefined()
    expect(overview!.table).toBe('daily_overview')
  })

  it('任务条目不泄漏函数字段（fetch/write/enrich 不进 JSON）', async () => {
    expect(await syncCommand(['tasks'])).toBe(0)
    const tasks = data().tasks as Array<Record<string, unknown>>
    for (const t of tasks) {
      expect(t.fetch).toBeUndefined()
      expect(t.write).toBeUndefined()
      expect(t.enrich).toBeUndefined()
    }
  })
})

describe('sync 用法', () => {
  it('--help 输出用法、退出码 0', async () => {
    expect(await syncCommand(['--help'])).toBe(0)
    expect(out).toMatch(/用法：qiyu sync/)
    expect(out).toMatch(/sync tasks/)
  })

  it('未知子命令 usageFail、退出码 2', async () => {
    expect(await syncCommand(['nope'])).toBe(2)
    expect(JSON.parse(out).error.kind).toBe('usage')
    expect(JSON.parse(out).error.message).toMatch(/未知子命令/)
  })

  it('sync run 的 --help 不吞额外参数，且与 --pretty 的书写顺序无关（架构审查 F2）', async () => {
    // 全仓不变量：--help 永远成功、但不得把写错的参数静默吃掉。
    // 早先这一分支写在解析循环里：`--help --bogus` 退出码 0（--bogus 被吞）、
    // `--pretty --help` 却退出码 2 —— 同一组 token 因顺序得到两种结果。
    out = ''; err = ''
    expect(await syncCommand(['run', '--help', '--bogus'])).toBe(2)
    expect(err).toContain('--bogus')
    expect(err).toContain('--help 不接受额外参数')
    // ⚠️ 不得把已知 flag 说成「未知」（CodeRabbit 复审）：`--since` 是合法参数，
    // 只是不能与 --help 同用。
    out = ''; err = ''
    expect(await syncCommand(['run', '--help', '--since', '7d'])).toBe(2)
    expect(err).toContain('--help 不接受额外参数')
    expect(err).not.toContain('未知参数')
    expect(err).not.toContain('可用：--full')

    out = ''; err = ''
    expect(await syncCommand(['run', '--pretty', '--help'])).toBe(0)
    expect(out).toMatch(/用法：qiyu sync run/)

    out = ''; err = ''
    expect(await syncCommand(['run', '--help', '--pretty'])).toBe(0)
    expect(out).toMatch(/用法：qiyu sync run/)

    // 纯 help 仍然成功
    out = ''; err = ''
    expect(await syncCommand(['run', '--help'])).toBe(0)
  })

  it('无子命令 → 用法错误退 2 + stdout JSON（与顶层/api/auth/query/skill 同答）', async () => {
    // ⚠️ 2026-11-07 审查：此前本族（以及 store/db/stats）把 USAGE 写进 stdout、退 0，
    // 与顶层 `run()` 和 api/auth/query/skill 相反；`cli.ts` 的 USAGE 还明写
    // 「--help 是唯一以裸文本输出的情形」。原始裁决见计划 2026-09-30：「无参数是
    // 用法错误，不是『用户请求帮助』」。裸文本让 `qiyu sync | jq` 直接 parse error。
    out = ''; err = ''
    expect(await syncCommand([])).toBe(2)
    expect(JSON.parse(out).error).toMatchObject({ code: 'usage', kind: 'usage' })
    expect(err).toMatch(/用法：qiyu sync/)
    // --help 仍是裸文本帮助（唯一例外）
    out = ''; err = ''
    expect(await syncCommand(['--help'])).toBe(0)
    expect(out).toMatch(/用法：qiyu sync/)
  })
})

// 复审 I-3：`sync run` 的「可用：…」整句此前**没有任何运行时断言** —— 有人调换
// `RUN_FLAGS` 的顺序（历史文案逐字变了）或改分隔符，全量仍绿。这里把整句逐字钉住：
// 顺序（`--full --since --until --quiet` 交错，不是「先布尔后值位」）与分隔符（空格，
// 不是「、」）都是 Agent 实际读到的内容，不是实现细节。
describe('sync run —— 未知 flag 的「可用：」文案（逐字）', () => {
  it('未知 flag 报出的整句与历史文案逐字一致（顺序 + 空格分隔）', async () => {
    out = ''; err = ''
    expect(await syncCommand(['run', '--bogus'])).toBe(2)
    expect(err).toContain(
      '未知参数：--bogus。可用：--full --since --until --month --quiet --db --profile --backend')
    // stderr 与 stdout JSON 的 message 是同一句（usageFail 双通道）——
    // 顺带证明这条断言抓到的是**运行时**输出，不是源码文本。
    expect(JSON.parse(out).error.message).toContain(
      '未知参数：--bogus。可用：--full --since --until --month --quiet --db --profile --backend')
  })
})

// —— D-T13：sync run ——（mock 网络层 fetch，真库落库；契约沿 spec §七）

/** 形状 A 成功信封（dim/reports 族实测形态）。 */
function okA(data_: unknown) {
  return Promise.resolve(new Response(JSON.stringify({ code: 200, message: 'OK', data: data_ }),
    { status: 200, headers: { 'content-type': 'application/json' } }))
}
/** 形状 C 成功信封（知识库族实测形态：message 是 JSON 字符串）。 */
function okC(payload: unknown) {
  return Promise.resolve(new Response(JSON.stringify({
    code: 200, message: JSON.stringify(payload),
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
}

describe('sync run —— 单任务输出契约（spec §七）', () => {
  it('mock 维表任务：逐字段断言输出形态 {tasks:[{task,status,windows,rows,resolved_range,watermark,gaps}], truncated:false}', async () => {
    // staff.list.new 返回 2 行（fetchAll 直接吃 data 数组）
    // D 低-1：role 按实测统一为整型（staff.list 实测 role 是 0/1/-2 的 int，不是 'admin'/'staff'）
    const fetchMock = vi.fn().mockImplementation(() => okA([
      { id: 1000001, realname: '测试甲', nickname: '甲', username: 'test-a', role: 1,
        roleId: 1, status: 1, createtime: 1690000000000, updateTime: 1690000000000,
        email: null, phone: null, workNumber: 'W001', maxServiceCount: 6,
        skillScoreChat: 0, skillScoreIpcc: 0, groupInfo: [{ groupId: 1, groupName: 'G' }] },
      { id: 1000002, realname: '测试乙', nickname: '乙', username: 'test-b', role: 0,
        roleId: 2, status: 1, createtime: 1690000000000, updateTime: 1690000000000,
        email: null, phone: null, workNumber: 'W002', maxServiceCount: 6,
        skillScoreChat: 0, skillScoreIpcc: 0, groupInfo: [] },
    ]))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())   // 先初始化库
      const code = await syncCommand(['run', 'dim.staff', '--db', dbPath(),
        '--full', '--quiet'])
      expect(code).toBe(0)
      const d = data()
      expect(d.truncated).toBe(false)
      const tasks = d.tasks as Array<Record<string, unknown>>
      expect(tasks.length).toBe(1)
      const t = tasks[0]!
      expect(t.task).toBe('dim.staff')
      expect(t.status).toBe('complete')
      expect(t.windows).toEqual({ total: 1, succeeded: 1, failed: 0, skipped: 0 })
      expect(t.rows).toEqual({ fetched: 2, written: 2 })
      expect(t.gaps).toEqual([])
      // resolved_range 是 ISO 数组（快照任务 full 跑 = [epoch? --full 起点, now]）
      const rr = t.resolved_range as [string, string]
      expect(rr[0]).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      expect(rr[1]).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      // watermark 回显（快照任务推进到 end）
      expect(t.watermark).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      // --quiet：进度不写 stderr
      expect(err).not.toMatch(/dim\.staff/)
      // 真实落库
      const s = await fresh()
      expect(await s.count('staff')).toBe(2)
      await s.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('进度走 stderr（无 --quiet）、任务名与行数可见', async () => {
    const fetchMock = vi.fn().mockImplementation(() => okA([{ id: 1000001, name: '组A' }]))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'dim.staff_groups', '--db', dbPath(),
        '--full'])
      expect(code).toBe(0)
      expect(err).toMatch(/dim\.staff_groups/)
      expect(err.length).toBeGreaterThan(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('部分成功 → 退出码 0（partial 是成功完成的 run；gap 带范围与 reason）', async () => {
    // tickets.search（windowed、非轮转）：31 天上限 × 2 窗；第 1 窗 fetch 抛错（网络）
    // → 该窗 gap；第 2 窗正常返回空页。⚠️ http.call 对 fetch 抛错退避重试 2 次
    //（3 次尝试），故前 3 次 mock 调用都要抛才能让第 1 窗真正失败。
    let call = 0
    const fetchMock = vi.fn().mockImplementation(() => {
      call++
      if (call <= 3) throw new Error('fetch failed')
      return okC({ total: 0, tickets: [] })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      // 两窗范围：--since 40d（op 窗 ≤31 天上限 → 2 窗）
      const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(),
        '--since', '40d'])
      expect(code).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.status).toBe('partial')
      // 40 天 + 3 天回看：切出 3 个区间，末窗完全落在回看重叠区 → contained: 1
      // （2026-11-09 起单独披露，不计入 total）
      expect(t.windows).toEqual({ total: 2, succeeded: 1, failed: 1, skipped: 0, contained: 1 })
      const gaps = t.gaps as Array<Record<string, unknown>>
      expect(gaps.length).toBe(1)
      expect(gaps[0]!.reason).toBe('fetch_failed')
      expect(gaps[0]!.range).toBeDefined()
      expect(gaps[0]!.detail).toBeDefined()
      // gap 同时落 sync_gaps（状态可见性）
      const s = await fresh()
      expect(await s.count('sync_gaps')).toBe(1)
      await s.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('windowed 任务全窗失败 → 退出码 1（partial 不掩盖全失败，T13 fix 中-1）', async () => {
    // tickets.search 1 窗（--since 1d）全窗失败：引擎权威产出 partial（windows
    // succeeded=0/failed=1），但「全部任务都没有任何成功窗口」必须退 1。
    const fetchMock = vi.fn().mockImplementation(() => { throw new Error('fetch failed') })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(),
        '--since', '1d', '--quiet'])
      expect(code).toBe(1)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.status).toBe('partial')     // 引擎层语义不变
      expect(t.windows).toEqual({ total: 1, succeeded: 0, failed: 1, skipped: 0 })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('全失败 → 退出码 1（snapshot 快照任务 fetch 抛错）', async () => {
    const fetchMock = vi.fn().mockImplementation(() => { throw new Error('fetch failed') })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--full'])
      expect(code).toBe(1)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.status).toBe('failed')
      expect((t.gaps as unknown[]).length).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('多任务缺省 = 全部 21 任务照跑；某任务失败不影响其余（故障隔离、退出码 0）', { timeout: 300000 }, async () => {
    // dim 族 2 个形状 A 快照接口正常返回；statistic.overview 的接口全抛错；知识库正常返回。
    // ⚠️ 报表任务自修复批 4 #1 起**按天切片**（窗口 1 天）：--since 40d = 40 窗/任务，
    // 每窗 1 次调用 + 假空重试 → 调用量与耗时随窗数线性增长，故窗口收窄到 2d
    //（2 窗/任务）；窗数语义由 tests/sync/tasks-reports.test.ts 专测，本用例只验
    // 「21 任务全跑、故障隔离」。
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url)
      if (u.includes('/openapi/statistic/')) throw new Error('fetch failed')
      if (u.includes('robot/data/knowledge')) {
        return okC({ total: 0, data: [], isEnd: 1 })
      }
      if (u.includes('robot/data/kpoint')) {
        return okC({ total: 0, data: [], isEnd: 1 })
      }
      if (u.includes('getCategoryTree')) return okA([])   // 空树
      return okA([{ id: 1000001, name: '测试' }])          // 维表/组（形状 A）
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', '--db', dbPath(), '--since', '2d', '--quiet'])
      expect(code).toBe(0)   // 有任务成功 → 部分成功也是 0
      const tasks = data().tasks as Array<Record<string, unknown>>
      expect(tasks.length).toBe(21)
      const failed = tasks.filter((t) => t.status !== 'complete')
      // partial 也是「非 complete」的合法形态（windowed 任务部分窗成功）
      for (const t of failed) expect(['failed', 'partial']).toContain(t.status)
      const okTasks = tasks.filter((t) => t.status === 'complete')
      expect(okTasks.length).toBeGreaterThan(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('sync run —— 区间参数（--full/--since/--until）', () => {
  it('--since 30d 相对时间按 Asia/Shanghai 解析并回显 resolved_range（固定时钟）', async () => {
    // 固定时钟：2026-10-15T02:00:00+08:00 = 2026-10-14T18:00:00Z
    // ⚠️ 用 tickets.search（工单域无限频）：报表的假空重试会撞 30s 本地桶把窗口
    // 打成失败（中-1 后退 1）——区间解析语义与任务无关。
    const CLOCK = Date.UTC(2026, 9, 14, 18, 0, 0)
    vi.useFakeTimers({ now: CLOCK })
    try {
      const fetchMock = vi.fn().mockImplementation(() => okC({ total: 0, tickets: [] }))
      vi.stubGlobal('fetch', fetchMock)
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(),
        '--since', '30d', '--quiet'])
      expect(code).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const rr = t.resolved_range as [string, string]
      // 30d 从固定时钟回退 30 天：end=2026-10-15T02:00+08:00、start=2026-09-15T02:00+08:00
      expect(rr[1]).toBe('2026-10-15T02:00:00+08:00')
      expect(rr[0]).toBe('2026-09-15T02:00:00+08:00')
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('--until 可单独使用（分段回补）；--since ISO 日期按上海 00:00 解析', async () => {
    const CLOCK = Date.UTC(2026, 9, 14, 18, 0, 0)
    vi.useFakeTimers({ now: CLOCK })
    try {
      const fetchMock = vi.fn().mockImplementation(() => okC({ total: 0, tickets: [] }))
      vi.stubGlobal('fetch', fetchMock)
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(),
        '--since', '2026-09-01', '--until', '2026-09-20', '--quiet'])
      expect(code).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const rr = t.resolved_range as [string, string]
      expect(rr[0]).toBe('2026-09-01T00:00:00+08:00')
      expect(rr[1]).toBe('2026-09-20T00:00:00+08:00')
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('--full 全区间重刷（C 中-2：哨兵起点 0 抬到接口下界 now−31 天；窗口数按 31 天上限切分）', { timeout: 120000 }, async () => {
    // 下界抬升后的窗口数 = 31 天/31 天上限 = 1~2 窗；mock 全空 → 假空重试后 complete。
    // ⚠️ 用 tickets.search（工单域实测无限频）：报表接口有 30s 本地令牌桶，会被限频打断。
    // ⚠️ 修复批 1（C 中-2）的最小跨所有权改动：--full 的 start=0 是哨兵（1970 无数据，
    // opStart 还会被服务端静默钳到 now−31d），tickets.search 声明 windowStartFloorDays=31
    // 后起点抬到 now−31d，抬升如实回显在 resolved_range —— 断言从「1970 起点 + 200+ 窗」
    // 改为「下界起点 + ≤2 窗」。src/commands/ 本身零改动（抬升发生在引擎层，任务声明式）。
    const fetchMock = vi.fn().mockImplementation(() => okC({ total: 0, tickets: [] }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const before = Date.now()
      const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(),
        '--full', '--quiet'])
      expect(code).toBe(0)
      const after = Date.now()
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const rr = t.resolved_range as [string, string]
      // 起点 = now − 31 天（± 运行时刻的秒级偏移），绝不是 1970
      const startMs = Date.parse(rr[0])
      expect(startMs).toBeGreaterThan(before - 31 * 86_400_000 - 5000)
      expect(startMs).toBeLessThan(after - 31 * 86_400_000 + 5000)
      expect(t.status).toBe('complete')
      expect((t.windows as { total: number }).total).toBeLessThanOrEqual(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('--since 缺值 → usageFail 退出码 2', async () => {
    expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--since'])).toBe(2)
    expect(JSON.parse(out).error.kind).toBe('usage')
    expect(JSON.parse(out).error.message).toMatch(/--since/)
  })

  it('--since 与 --full 同传 → usage（互斥）', async () => {
    expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(),
      '--full', '--since', '30d'])).toBe(2)
    expect(JSON.parse(out).error.kind).toBe('usage')
  })

  it('空/空白 --since / --until 是用法错误，不是「没给」（2026-10-29 实测缺陷）', async () => {
    // ⚠️ 真库实测：此前判据是**真值**（`flags['--since'] || flags['--until']`），而 `''`
    // 是假值 —— `sync run --full --since ''` 直接**绕过互斥守卫**、拿到一次全量重刷
    // 且退出码 0；单独 `--since ''` 则静默落进水位续跑，与不带这个 flag 逐字相同。
    // 同一个输入 `query --table X --since ''` 是 usage（`--since 无法解析：''`）——
    // 两个命令对同一份参数给出相反结论。README 的空串口径管的是 **env**（未设置）；
    // **显式** flag 的空白取值是用法错误。
    // 用未知任务当探针：空值判据在任务校验之前，零网络零库。
    for (const f of ['--since', '--until']) {
      for (const v of ['', '   ']) {
        out = ''; err = ''
        expect(await syncCommand(['run', 'nope', '--db', dbPath(), f, v]),
          `${f} ${JSON.stringify(v)} 必须是用法错误`).toBe(2)
        const e = JSON.parse(out).error
        expect(e.kind, `${f} ${JSON.stringify(v)}`).toBe('usage')
        expect(e.message, '必须点名叫哪个 flag').toContain(f)
        expect(e.message, '必须把空白取值渲染成可见形式').toContain(`'${v}'`)
      }
    }
    // 互斥守卫同样按存在性判：`--full --since ''` 现在命中空值错误（先于互斥检查），
    // 而 `--full --since 30d` 命中互斥 —— 两条都是用法错误，都不再跑全量。
    out = ''
    expect(await syncCommand(['run', 'nope', '--db', dbPath(), '--full', '--since', ''])).toBe(2)
    expect(JSON.parse(out).error.message).toContain('--since')
    expect(JSON.parse(out).error.message).not.toMatch(/互斥/)
  })

  it('非空但是合法取值的 --since/--until 行为不变（回归护栏）', async () => {
    // 空值判据只拦「空白」，不误伤正常取值：非法格式仍走进「无法解析」分支。
    out = ''
    expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--since', 'abc'])).toBe(2)
    expect(JSON.parse(out).error.message).toMatch(/--since 无法解析：abc/)
  })

  it('未知任务 id → usage、可用任务名在消息里', async () => {
    expect(await syncCommand(['run', 'nope.nope', '--db', dbPath()])).toBe(2)
    expect(JSON.parse(out).error.message).toMatch(/nope\.nope/)
    expect(JSON.parse(out).error.message).toMatch(/dim\.staff/)
  })

  it('空白任务名渲染成可见形式 `\'\'`（此前冒号后空白，Agent 读不出传了什么）', async () => {
    for (const v of ['', '   ']) {
      for (const sub of ['run', 'status']) {
        out = ''
        expect(await syncCommand([sub, v, '--db', dbPath()]), `${sub} ${JSON.stringify(v)}`).toBe(2)
        expect(JSON.parse(out).error.message, `${sub} ${JSON.stringify(v)}`).toContain(`未知任务：'${v}'`)
      }
    }
  })
})

describe('sync run —— store 与凭证前置检查', () => {
  it('store 不可用（路径是普通文件）→ 1 + store_not_initialized，hint 保留底层成因（架构审查 F1）', async () => {
    // DuckDB 对不存在的路径会直接建库（init 幂等），sync run 不会报「未初始化」；
    // 「无法打开」的真实形态是路径存在但不是 DuckDB 文件（store.test.ts 同款注入）。
    const p = join(dir, 'notdb.bin')
    writeFileSync(p, 'THIS IS NOT A DUCKDB FILE'.repeat(100))
    const code = await syncCommand(['run', 'dim.staff', '--db', p])
    expect(code).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    // ⚠️ 不得把 hint 一律改成「请先运行 store init」（架构审查 F1）：这条路对
    // 「路径不是 DuckDB 文件」必然再次失败，Agent 会进 store init → sync run 死循环。
    // 底层 hint（换 --db 路径）必须原样保留。
    expect(e.hint).toMatch(/换 --db 路径|不是 DuckDB/)
    expect(e.hint).not.toMatch(/请先运行/)
  })

  it('store 已损坏（截断）→ 1 + store_not_initialized，hint 保留「已损坏 / 先备份再重建」（不得退回「请先运行 store init」）', { timeout: 180_000 }, async () => {
    // ⚠️ 预算 180s（原 60s）与 store/query 同因：`makeCorruptDb` 要在新 node 进程里建真库
    // （本进程建库会命中实例缓存、损坏不可见），新进程不吃 setup-warm 的预热，要付一次
    // 原生绑定冷启动（高负载实测 10–34s）。60s 会把「机器忙」报成「成因归错了」。
    // 2026-11-05：损坏是第三种打开失败成因，sync-run 的出口必须与 store/query 同一份
    // 文案 —— 否则同一个损坏文件在三个命令上给三种说法，且「跑 store init」对它无效。
    const { makeCorruptDb } = await import('../fixtures/corrupt-db.js')
    const p = await makeCorruptDb(dir, 'truncated')
    const code = await syncCommand(['run', 'dim.staff', '--db', p])
    expect(code).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint).toMatch(/已损坏/)
    expect(e.hint).toMatch(/备份/)
    expect(e.hint).not.toMatch(/请先运行/)
  })

  it('缺凭证 → 1 + auth_missing（环境问题不是用法错误，api.ts 同族）', async () => {
    vi.stubEnv('QIYU_APP_KEY', '')
    vi.stubEnv('QIYU_APP_SECRET', '')
    await fresh().then((s) => s.close())
    const code = await syncCommand(['run', 'dim.staff', '--db', dbPath()])
    expect(code).toBe(1)
    expect(JSON.parse(out).error.kind).toBe('auth_missing')
  })

  it('sync run 侧同样保留「迁移已停手」的 kind 与 hint（recheck28 delta P3-5）', async () => {
    // `errors.md` 承诺「`store init` 与 `sync run` 两侧、普通建表与 v10 自恢复的停手都是这个
    // kind 与同一套 hint」——此前只测了 `store init` 侧：把 `storeInitFail` 换成恒用通用
    // 「请先运行 store init」文案，所有既有用例照样绿（等价变异）。这条端到端用例补上另一侧：
    // 迁移停在占名 → 信封必须是 store_not_initialized，hint 必须原样带着按库形态渲染的重建命令。
    const s = await fresh()
    await s.query('DELETE FROM "schema_version" WHERE "version" > 5')
    await s.query('DROP TABLE "tickets"')
    await s.query('CREATE VIEW "tickets" AS SELECT CAST(1 AS VARCHAR) AS id WHERE 1 = 0')
    await s.close()
    out = ''
    const code = await syncCommand(['run', 'tickets.search', '--db', dbPath()])
    expect(code, `迁移停手必须退 1；输出：${out.slice(0, 300)}`).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(String(e.hint), 'sync run 侧的 hint 退回通用「请先运行 store init」= 丢掉按库形态的重建命令')
      .toContain('这属于库状态问题，迁移已停手')
    expect(String(e.hint)).toContain("store init --db '<新路径>'")
    expect(String(e.hint)).toContain('把 <新路径> 整段替换成新的 --db 取值')
    // 不得引导 Agent 原地重跑同一条 store init 之外的死路（占名时原地 init 必然再失败）
    expect(String(e.hint)).toContain('请先人工处理该对象（改名或删除）')
  })

  it('storeInitFail 无底层 hint 的兜底带本次 --profile 与显式 --backend（recheck28 delta2 P3-2）', () => {
    // 兜底在真实命令路径上几乎不可达（所有生产者都自带 hint）—— 直接驱它一次，
    // 把 (profileFlag, backendFlag) 的传参顺序与「不漏档名」钉住。
    out = ''
    const e = Object.assign(new Error('打不开'), { kind: 'store_not_initialized' })
    expect(storeInitFail(e, '/tmp/q.db', 'alpha', 'postgres')).toBe(1)
    expect(JSON.parse(out).error.hint).toBe(
      '数据库尚未初始化。请先运行：qiyu store init --db /tmp/q.db --profile alpha --backend postgres')
  })

  it('--pretty 已实现（G1）：tasks --pretty 成功且缩进；裸 --pretty 指引正确写法', async () => {
    // ⚠️ G1 前是「显式拒绝」；现在它是真实的输出开关。
    expect(await syncCommand(['tasks', '--pretty'])).toBe(0)
    expect(out.startsWith('{\n  "ok": true,'), 'tasks --pretty 必须缩进').toBe(true)
    out = ''; err = ''
    expect(await syncCommand(['--pretty'])).toBe(2)
    expect(JSON.parse(out).error.message).toMatch(/--pretty 是输出格式开关/)
  })
})

describe('sync run —— 生产接线（fetchZip / 任务排序 / robotId 注入）', () => {
  it('orderTasks 分层 rank：dim(0) < 报表/工单/会话(1) < knowledge.items/points(2) < categories(3)', () => {
    // 直接单测（final 审查高-1：此前 orderTasks 无直接测试）。
    // 故意乱序传入，断言输出严格按 rank 分层、同层内保持输入相对次序（稳定排序）。
    const t = (id: string) => taskById(id)!
    const ordered = orderTasks([
      t('knowledge.categories'), t('reports.overview'), t('knowledge.items'),
      t('tickets.search'), t('dim.staff'), t('sessions.export'),
      t('knowledge.points'), t('dim.ticket_templates'),
    ])
    expect(ordered.map((x) => x.id)).toEqual([
      'dim.staff', 'dim.ticket_templates',          // rank 0（输入序保持）
      'reports.overview', 'tickets.search', 'sessions.export',   // rank 1
      'knowledge.items', 'knowledge.points',        // rank 2
      'knowledge.categories',                       // rank 3
    ])
  })

  it('缺省全量：执行序 dim 在报表之前（staff_salary_detail 按 staff 表驱动，分层交错修复高-1）', { timeout: 120000 }, async () => {
    // 用 stderr 进度行捕获真实执行序：runSyncRun 的 onProgress 写 stderr（beforeEach
    // 已 mock 进 err），逐行抽 "[taskId] " 得到任务首次执行的顺序。--since 1d 控制窗数。
    // stat 域全抛错让报表任务失败（不影响排序断言），其余任务 mock 正常。
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url)
      if (u.includes('/openapi/statistic/')) throw new Error('fetch failed')   // 报表 9 任务
      if (u.includes('robot/data/knowledge')) return okC({ total: 0, data: [], isEnd: 1 })
      if (u.includes('robot/data/kpoint')) return okC({ total: 0, data: [], isEnd: 1 })
      if (u.includes('getCategoryTree')) return okA([])   // 空树
      return okA([{ id: 1000001, name: '测试' }])          // 维表/组（形状 A）
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', '--db', dbPath(), '--since', '1d'])
      expect(code).toBe(0)   // dim/knowledge 成功 → 部分成功退 0
      const seen: string[] = []
      for (const m of err.matchAll(/\[([a-z_.]+)\] /g)) {
        const id = m[1]!
        if (!seen.includes(id)) seen.push(id)
      }
      // 分层交错铁律（高-1）：全部 dim 先于任何报表；knowledge.items 先于 categories。
      const dimIdx = seen.findIndex((x) => x.startsWith('dim.'))
      const reportIdx = seen.findIndex((x) => x.startsWith('reports.'))
      expect(dimIdx).toBeGreaterThanOrEqual(0)
      expect(reportIdx).toBeGreaterThan(dimIdx)
      // 钉死用例锚点：staff_salary_detail（staff 表驱动的报表）在 dim.staff 之后执行
      expect(seen.indexOf('reports.staff_salary_detail'))
        .toBeGreaterThan(seen.indexOf('dim.staff'))
      expect(seen.indexOf('knowledge.items'))
        .toBeLessThan(seen.indexOf('knowledge.categories'))
      // 修复前形态（rotated 全批先跑）会让 dim 排在 reports 之后——用相对序反向断言：
      expect(seen.indexOf('reports.overview')).toBeGreaterThan(dimIdx)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('sessions.export 端到端：fetchZip 生产接线生效（mock create/check/zip 下载三段）', { timeout: 120000 }, async () => {
    // 下载 URL mock：fetchZip 用全局 fetch 拉 zip —— 返回一个未加密、未压缩容量的假 zip 不可行，
    // 生产 fetchZip 只负责下载字节；解压密码错误在 unzip 阶段显式失败 —— 这里断言
    // 「fetchZip 请求真的发出」（T10 的显式失败 hint 不再出现，接线已生效）。
    const fetchMock = vi.fn()
      // create
      .mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: 'task-key-1' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
      // check → 下载链接
      .mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: 'https://qiyukf.com/export/x.zip' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
      // zip 下载（生产接线：普通 GET；返回非法 zip → unzip 显式失败 → 任务 failed，
      // 但 fetchZip 已被真实调用 —— 接线断言的落点）
      .mockImplementationOnce(() => Promise.resolve(new Response('NOT-A-ZIP',
        { status: 200 })))
      // 假空重试：第一窗失败后引擎重跑同一窗（本用例只关心失败路径的调用形态）
      .mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: 'https://qiyukf.com/export/x.zip' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      // --since 1d → 1 窗（sessions maxWindowDays=6、overlap 1：1 天 span 不产生补窗）：
      // create + check + zip 三次调用
      const code = await syncCommand(['run', 'sessions.export', '--db', dbPath(),
        '--since', '1d', '--quiet'])
      // 单任务全窗失败（partial + succeeded=0）→ 退 1（T13 fix 中-1 的补判口径）
      expect(code).toBe(1)
      // create + check + zip 下载（首窗失败即停；调用数只受本任务形态驱动）
      expect(fetchMock.mock.calls.length).toBe(3)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.status).toBe('partial')
      expect(t.windows).toEqual({ total: 1, succeeded: 0, failed: 1, skipped: 0 })
      expect((t.gaps as Array<{ detail: string }>)[0]!.detail).toMatch(/zip/i)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('汇总阶段读水位失败 → 已完成结果里的执行标记必须升到信封顶层（Codex recheck10 P1）',
    { timeout: 120000 }, async () => {
      // 复现：sessions.export 的 create 被业务限频 14009 挡下（危险接口、请求已发出 →
      // 引擎记一条带 may_have_applied 的缺口，落库与清锁都成功），任务结果已经产出；
      // 随后 `sync run` 为渲染 taskOut 逐任务读水位时撞锁。旧实现整批结果被这条无标记的
      // store_locked 顶掉，thrownToExit 只看顶层 → 信封没有 may_have_applied，Agent 按
      // 「等锁释放后重试」重跑，会把那次 create 再发一次。
      const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ code: 14009, message: 'server said no' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
      vi.stubGlobal('fetch', fetchMock)
      const stateMod = await import('../../src/sync/state.js')
      const realRead = stateMod.readWatermark
      let reads = 0
      const spy = vi.spyOn(stateMod, 'readWatermark').mockImplementation(async (s, id) => {
        reads++
        // 前两次放行：① 引擎开窗读水位 ② finally 清锁读水位；第三次是汇总阶段的渲染读。
        if (reads >= 3) {
          throw Object.assign(new Error('数据库被其他进程占用：撞锁注入'), {
            kind: 'store_locked', retryable: true, hint: '请等它退出后重试',
          })
        }
        return realRead(s, id)
      })
      try {
        await fresh().then((s) => s.close())
        const code = await syncCommand(['run', 'sessions.export', '--db', dbPath(),
          '--since', '1d', '--quiet'])
        expect(code).toBe(1)
        const e = JSON.parse(out).error
        expect(e.kind, '分类仍是后来的存储错误').toBe('store_locked')
        expect(e.may_have_applied, '已完成结果里的执行标记必须升到信封').toBe(true)
        expect(e.message, '主文本点名带标记的那个任务与原始失败').toMatch(/sessions\.export/)
        expect(e.message).toMatch(/server said no/)
        expect(e.message).toMatch(/汇总阶段读水位/)
        expect(e.hint).toMatch(/may_have_applied/)
        expect(reads).toBe(3)
        expect(fetchMock.mock.calls.length, '带标记的 create 失败只发一次请求').toBe(1)
      } finally {
        spy.mockRestore()
        vi.unstubAllGlobals()
      }
    })

  it('后续任务抛出无标记错误 → 已完成任务结果里的标记必须升到信封顶层（recheck10 P1 同款判据）',
    { timeout: 120000 }, async () => {
      // sessions.export（rank 1）记下带标记的缺口并正常返回；随后的 knowledge.items（rank 2）
      // 在进入引擎后抛一个无标记的 store_locked（模拟 markPending 撞锁重试耗尽）。
      // 旧实现：整批 results 被这条错误顶掉，thrownToExit 只看顶层 → 信封无 may_have_applied。
      const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ code: 14009, message: 'server said no' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
      vi.stubGlobal('fetch', fetchMock)
      const engineMod = await import('../../src/sync/engine.js')
      const realRunTask = engineMod.runTask
      const spy = vi.spyOn(engineMod, 'runTask').mockImplementation(async (t, c) => {
        if (t.id === 'knowledge.items') {
          throw Object.assign(new Error('数据库被其他进程占用：撞锁注入'), {
            kind: 'store_locked', retryable: true, hint: '请等它退出后重试',
          })
        }
        return realRunTask(t, c)
      })
      try {
        await fresh().then((s) => s.close())
        const code = await syncCommand(['run', 'sessions.export', 'knowledge.items',
          '--db', dbPath(), '--since', '1d', '--quiet'])
        expect(code).toBe(1)
        const e = JSON.parse(out).error
        expect(e.kind, '分类仍是后来的存储错误').toBe('store_locked')
        expect(e.may_have_applied, '已完成任务结果里的执行标记必须升到信封').toBe(true)
        expect(e.message, '主文本点名已完成任务里的标记缺口').toMatch(/sessions\.export/)
        expect(e.message).toMatch(/server said no/)
        expect(e.message).toMatch(/后续任务/)
        expect(e.hint).toMatch(/may_have_applied/)
      } finally {
        spy.mockRestore()
        vi.unstubAllGlobals()
      }
    })

  it('截断指路命令复现本次 --db：命令层必须把 storeLocation 传进 carryMarkedGapInto（CR recheck12 minor）',
    { timeout: 120000 }, async () => {
      // 任务结果带 7 条标记缺口（>5 → 正文截断并给指路），汇总阶段读水位撞锁 →
      // 上抛错误的指路命令必须是本次 --db 的 `qiyu sync status --db <path>`；裸命令在
      // 新进程里会按默认库解析，Agent 照做后查不到这些缺口。
      const engineMod = await import('../../src/sync/engine.js')
      const markedGaps = Array.from({ length: 7 }, (_, i) => ({
        rangeStart: String(i * 86_400_000), rangeEnd: String((i + 1) * 86_400_000),
        reason: 'fetch_failed',
        detail: `取数失败（底层：接口 export.session 触发限流（14009）窗口${i + 1}）`,
        mayHaveApplied: true as const,
      }))
      const spyRun = vi.spyOn(engineMod, 'runTask').mockImplementation(async (t) => ({
        taskId: t.id,
        windows: { total: 7, succeeded: 0, failed: 7, skipped: 0 },
        rows: { fetched: 0, written: 0 },
        resolvedRange: { start: 0, end: 7 * 86_400_000 },
        gaps: markedGaps,
        status: 'partial' as const,
      }))
      const stateMod = await import('../../src/sync/state.js')
      const spyRead = vi.spyOn(stateMod, 'readWatermark').mockImplementation(async () => {
        throw Object.assign(new Error('数据库被其他进程占用：撞锁注入'), {
          kind: 'store_locked', retryable: true, hint: '请等它退出后重试',
        })
      })
      try {
        await fresh().then((s) => s.close())
        const code = await syncCommand(['run', 'sessions.export', '--db', dbPath(),
          '--since', '1d', '--quiet'])
        expect(code).toBe(1)
        const e = JSON.parse(out).error
        expect(e.may_have_applied, '已完成结果里的执行标记必须升到信封').toBe(true)
        expect(e.message, '指路命令必须复现本次 --db').toContain(`qiyu sync status --db ${dbPath()}`)
        expect(e.message, '截断的剩余条数如实报出').toMatch(/另有 2 条带执行标记的缺口/)
        expect(e.message, '不得给裸 sync status').not.toMatch(/见 qiyu sync status 的 gaps/)
      } finally {
        spyRun.mockRestore()
        spyRead.mockRestore()
      }
    })

  it('修复批 4 #9：下载超时（AbortError）→ 显式失败、写锁释放（不永久挂住）', { timeout: 120000 }, async () => {
    // 签名 URL 挂起：生产 fetchZip 带 AbortSignal.timeout(120s)；这里 mock 直接抛
    // TimeoutError 等价模拟（真实等待 120 秒不可测）——断言中文可读消息 + 锁释放。
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: 'task-key-1' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
      .mockImplementationOnce(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: 'https://qiyukf.com/export/slow.zip' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
      })
      .mockImplementation(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: 'https://qiyukf.com/export/slow.zip' }),
        { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'sessions.export', '--db', dbPath(),
        '--since', '1d', '--quiet'])
      expect(code).toBe(1)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.status).toBe('partial')
      // `--since 1d` → 恰好 1 天 → 1 窗（sessions maxWindowDays=6、overlap 1：1 天 span
      // 不产生补窗）。⚠️ 这里能钉死数字，前提是区间端点取自**同一次**时钟读取 ——
      // 2026-11-11 CI 曾在此拿到 `total: 2`，根因见下方「时钟每读一次前进 1ms」用例。
      expect(t.windows).toEqual({ total: 1, succeeded: 0, failed: 1, skipped: 0 })
      // 中文可读消息（超时不再是一个裸英文 AbortError）
      expect((t.gaps as Array<{ detail: string }>)[0]!.detail).toMatch(/下载超时/)
      // 生产接线真的带上了超时 signal（mock 忽略它，但参数必须存在 —— 否则
      // 挂起的请求会永久卡住 sync run）
      const zipCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('slow.zip'))!
      expect((zipCall[1] as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal)
      // 写锁已释放（不永久挂住）：sync_state.locked_by / locked_at 均清空
      const s = await fresh()
      const st = await readWatermark(s, 'sessions.export')
      expect(st.watermark).toBeNull()   // 失败窗不推水位
      const rows = await s.query('SELECT locked_by, locked_at FROM sync_state WHERE dataset = ?',
        ['sessions.export'])
      expect(rows.rows[0]!.locked_by).toBeNull()
      expect(rows.rows[0]!.locked_at).toBeNull()
      await s.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('`--since 1d` 的区间端点取自同一次时钟读取（时钟每读一次前进 1ms 时仍只切 1 窗）',
    { timeout: 120000 }, async () => {
      // 事故：2026-11-11T13:13Z CI 的 Node 24 job 在「修复批 4 #9」拿到
      // `windows.total: 2`（另两个 job 与本机通过）。根因是区间终点读了**两次**
      // 时钟：`parseTimeArg('1d')` 内部 clock() 算出的 end 被丢掉，随后 `--until` 缺省
      // 又调了一次 clock()。两次 Date.now() 之间只要过去 ≥1ms，区间就从「1 天」变成
      // 「1 天 + ε」，`sliceByMaxWindow(…, 6, 1)` 于是切出第二窗（起点 = end−1d，与首窗
      // 几乎重合），它被 contained 合并；覆盖窗失败时按 skipped 结算 → total 从 1 变 2。
      // 这里让时钟**每次读取都前进 1ms**，把这个竞态变成确定性复现。
      let tick = Date.UTC(2026, 10, 11, 13, 13, 0)
      vi.spyOn(Date, 'now').mockImplementation(() => (tick += 1))
      const fetchMock = vi.fn()
        .mockImplementation(() => Promise.resolve(new Response('NOT-A-ZIP', { status: 200 })))
      vi.stubGlobal('fetch', fetchMock)
      try {
        await fresh().then((s) => s.close())
        await syncCommand(['run', 'sessions.export', '--db', dbPath(), '--since', '1d', '--quiet'])
        const t = (data().tasks as Array<Record<string, unknown>>)[0]!
        // 观察面只用 windows：resolved_range 在「唯一窗失败」时刻意收口成 [start, start]
        //（引擎的 resolvedEndOut 为 null —— 不谎报已覆盖），两端相等是设计不是漂移。
        expect(t.windows).toEqual({ total: 1, succeeded: 0, failed: 1, skipped: 0 })
      } finally {
        vi.unstubAllGlobals()
      }
    })

  it('上一条用例的 ticking 时钟不得泄漏（本文件 afterEach 的 restoreAllMocks 负责恢复 spy）',
    () => {
      // CodeRabbit 2026-11-12（第三轮 major）质疑：`vi.unstubAllGlobals()` 不恢复 spy，
      // 若没有别处恢复，上一条的 `Date.now` 会停在 2026-11-11 并每次 +1ms —— 后续用例
      // 得到的是假时钟，失败会变成顺序相关。本文件 `afterEach` 里确有
      // `vi.restoreAllMocks()`，本条把这个**清理契约**钉住：删掉那句，本条必红。
      // 判据取「明显远离上一条用例的 tick 原点」：真实时间距今以天计，差值远大于 1 小时。
      const tickOrigin = Date.UTC(2026, 10, 11, 13, 13, 0)
      expect(Math.abs(Date.now() - tickOrigin),
        'Date.now 仍停在上一条用例的假时钟上 —— afterEach 的 restoreAllMocks 没了？').toBeGreaterThan(3_600_000)
    })

  it('知识库任务排序：items 先于 categories（items 为空时 categories 不会先跑报任务序错误）', async () => {
    const order: string[] = []
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url)
      if (u.includes('robot/data/knowledge')) {
        order.push('items')
        return okC({ total: 1, data: [
          { id: 1, robotId: 1000001, robotName: 'A', type: 1, groupId: 'g1',
            refId: 11, pointId: null },
        ], isEnd: 1 })
      }
      if (u.includes('robot/data/kpoint')) {
        order.push('points')
        return okC({ total: 1, data: [{ id: 7 }], isEnd: 1 })
      }
      if (u.includes('getCategoryTree')) {
        order.push(`cats:${JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as { body: string }).body)).robotId}`)
        return okA([{ id: 500001, name: '根', children: null }])
      }
      throw new Error('unexpected ' + u)
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'knowledge.items', 'knowledge.points',
        'knowledge.categories', '--db', dbPath(), '--quiet'])
      expect(code).toBe(0)
      // 显式排序：items/points 在 categories 之前（categories 驱动序来自 items 落库）
      expect(order.indexOf('items')).toBeLessThan(order.findIndex((x) => x.startsWith('cats:')))
      // categories 的 robotId 来自 items 落库的 DISTINCT robot_id
      expect(order.some((x) => x === 'cats:1000001')).toBe(true)
      const s = await fresh()
      expect(await s.count('knowledge_categories')).toBe(1)
      await s.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('knowledge.categories 单独跑（items 为空）→ 失败但信息透出（显式失败非静默空跑）', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'knowledge.categories', '--db', dbPath(),
        '--quiet'])
      expect(code).toBe(1)
      expect(fetchMock.mock.calls.length).toBe(0)   // 零请求：任务序错误在 fetch 层拦下
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.status).toBe('failed')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('配置面 robotId 注入：options.knowledgeRobotIds 透传给 categories（发现盲区兜底）', async () => {
    // 注入 robotId 后 categories 不再依赖 items 的 DISTINCT —— 配置文件给 1000009
    //（不在 items 落库集内），断言 getCategoryTree 收到注入的 robotId。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      profiles: { default: { store: {
        path: dbPath(),
        options: { knowledgeRobotIds: [1000009] },
      } } },
    }))
    const bodies: unknown[] = []
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url)
      if (u.includes('getCategoryTree')) {
        bodies.push(JSON.parse((fetchMock.mock.calls.at(-1)?.[1] as { body: string }).body))
        return okA([{ id: 500009, name: '注入树', children: null }])
      }
      throw new Error('unexpected ' + u)
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'knowledge.categories', '--db', dbPath(),
        '--quiet'])
      expect(code).toBe(0)
      expect(bodies[0]).toMatchObject({ robotId: 1000009 })
      const s = await fresh()
      expect(await s.count('knowledge_categories')).toBe(1)
      await s.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('修复批 4 #10：knowledgeRobotIds 非法元素 → 退出码 2（整数组校验，不静默过滤）', async () => {
    // 任一元素不是正整数即 usageFail —— 此前 map(Number).filter 会把 ["abc", -1]
    // 静默丢成空数组（用户 typo 了 robotId 却毫无反馈）。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    const writeCfg = (ids: unknown): void => {
      writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
        profiles: { default: { store: { path: dbPath(), options: { knowledgeRobotIds: ids } } } },
      }))
    }
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      for (const ids of [['abc'], [-1], [1.5], [0], ['1000009']]) {
        writeCfg(ids)
        out = ''
        expect(await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet']),
          `knowledgeRobotIds=${JSON.stringify(ids)}`).toBe(2)
        expect(JSON.parse(out).error.kind).toBe('usage')
        expect(JSON.parse(out).error.message).toMatch(/knowledgeRobotIds/)
      }
      // 合法正整数 → 正常执行（零请求：categories 的 items 驱动序在 fetch 前就失败）
      writeCfg([1000009])
      out = ''
      expect(await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])).toBe(1)
      expect(JSON.parse(out).ok).toBe(true)
      // 非数组 → 既有错误分支保留
      writeCfg('1000009')
      out = ''
      expect(await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])).toBe(2)
      expect(JSON.parse(out).error.message).toMatch(/数字数组/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('knowledgeRobotIds 越界 → 退出码 2、零请求（Codex recheck23 P2-2）', async () => {
    // 配置文件里写的是 9007199254740993 —— JSON.parse 之后它已经是 9007199254740992
    // （超出 2^53−1）。旧判据只查 `Number.isInteger`，放行它 → getCategoryTree 的请求
    // 就发到了**另一个**机器人（拿到空树或错树，还当成成功）。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'),
      `{"profiles":{"default":{"store":{"path":${JSON.stringify(dbPath())},`
      + `"options":{"knowledgeRobotIds":[9007199254740993]}}}}}`)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])).toBe(2)
      const e = JSON.parse(out).error
      expect(e.kind).toBe('usage')
      expect(e.message, '要点名配置文件里的那一项').toMatch(/knowledgeRobotIds/)
      expect(e.message, '要点名越界成因（不能只说「非法元素」）').toMatch(/超出可精确表示/)
      expect(fetchMock, '一个请求都不能发出去').not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('robots 键越界 → 配置解析层拒绝、退出码 2、零请求（Codex recheck23 P2-2）', async () => {
    // 同一判据的另一条注入面：profiles.<name>.robots 的**键**。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'),
      `{"profiles":{"default":{"store":{"path":${JSON.stringify(dbPath())}},`
      + `"robots":{"9007199254740993":"机器人A"}}}}`)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])).toBe(2)
      const e = JSON.parse(out).error
      expect(e.kind).toBe('usage')
      expect(e.message, '要点名是哪个键出的问题').toMatch(/robots/)
      expect(e.message, '要点名越界成因').toMatch(/超出可精确表示/)
      expect(fetchMock, '一个请求都不能发出去').not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('不注入且 items 有数据 → categories 按 DISTINCT robot_id 驱动（默认路径不回归）', async () => {
    const bodies: unknown[] = []
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url)
      if (u.includes('getCategoryTree')) {
        bodies.push(JSON.parse((fetchMock.mock.calls.at(-1)?.[1] as { body: string }).body))
        return okA([])   // 空树：0 行合法
      }
      throw new Error('unexpected ' + u)
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const s = await fresh()
      // 预置 items 落库行（categories 的驱动序来源）
      await s.upsert('knowledge_items', [{ id: '1', robot_id: '1000001', robot_name: null,
        type: 1, group_id: 'g1', ref_id: '1', point_id: null, payload: null,
        synchronized_at: '2026-10-15T00:00:00.000Z' }])
      await s.close()
      const code = await syncCommand(['run', 'knowledge.categories', '--db', dbPath(),
        '--quiet'])
      expect(code).toBe(0)
      expect(bodies[0]).toMatchObject({ robotId: 1000001 })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('robots 键兜底：options.knowledgeRobotIds 缺席时用 profiles.<p>.robots 的键（G1）', async () => {
    // ⚠️ 这条守的是「robots 不是死字段」。G1 起 `auth whoami` 会输出配置里的
    // `profiles.<name>.robots` 映射，若不接一个真实消费方，它就是个声明了却没人读的
    // 字段 —— 而那正是「契约诚实性」要消灭的形态（配置里写了 robotId，同步却当没看见）。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      profiles: { default: {
        store: { path: dbPath() },     // 不含 options.knowledgeRobotIds
        robots: { '1000009': '甲', '1000010': '乙' },
      } },
    }))
    const bodies: unknown[] = []
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url)
      if (u.includes('getCategoryTree')) {
        bodies.push(JSON.parse((fetchMock.mock.calls.at(-1)?.[1] as { body: string }).body))
        return okA([])
      }
      throw new Error('unexpected ' + u)
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])
      expect(code).toBe(0)
      // 逐个 id 的出现次数不重要（空树会触发「假空重试」，同一 id 可能请求两遍）；
      // 要钉的是**两个 id 都被驱动到**，且没有多余的 id。
      const ids = (bodies as Array<{ robotId: number }>).map((b) => b.robotId)
      expect(new Set(ids)).toEqual(new Set([1000009, 1000010]))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('配置不含凭证但权限过宽 → 只警告一次（sync run 会读两遍配置）', async () => {
    // ⚠️ 实测来源：`sync run` 依次读两遍配置 —— 凭证合流（credentials-source）与
    // resolveStoreConfig 各查一次权限。修之前 stderr 出现**两遍**同一条
    // 「权限过宽（建议 chmod 600）」，用户会以为有两个不同的问题。
    // ⚠️ 含凭证时是**拒绝**（不是警告），所以这条必须用不含凭证的配置 ——
    // 那正是"警告不阻断"这半边口径唯一还能观察到的地方。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      profiles: { default: { store: { path: dbPath() } } },
    }))
    chmodSync(join(cfgDir, 'config.json'), 0o644)
    vi.stubGlobal('fetch', vi.fn(() => okA([])))
    try {
      await fresh().then((s) => s.close())
      err = ''
      await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])
      const warnLines = err.split('\n').filter((l) => l.includes('权限过宽'))
      expect(warnLines.length, `同一条警告出现了 ${warnLines.length} 次`).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('knowledgeRobotIds 优先于 robots 键（显式配置不被兜底覆盖）', async () => {
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      profiles: { default: {
        store: { path: dbPath(), options: { knowledgeRobotIds: [1000009] } },
        robots: { '1000010': '乙' },
      } },
    }))
    const bodies: unknown[] = []
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const u = String(url)
      if (u.includes('getCategoryTree')) {
        bodies.push(JSON.parse((fetchMock.mock.calls.at(-1)?.[1] as { body: string }).body))
        // ⚠️ 必须返回**非空树**：空结果会触发引擎的「假空重试」（spec §5.2，
        // `fetchWithFakeEmptyRetry` 对 0 行再拉一次），于是每个 id 会请求两遍 ——
        // 那是既有语义、不是本用例要测的东西，返回非空才数得清"几个 id"。
        return okA([{ id: 500001, name: '根', children: null }])
      }
      throw new Error('unexpected ' + u)
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])).toBe(0)
      expect((bodies[0] as { robotId: number }).robotId).toBe(1000009)
      expect(bodies.length, '只应请求显式配置的那一个 id').toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('robots 兜底读取撞上 config_insecure（TOCTOU：裁决后文件被放宽）→ 退出 1 拒绝注入，不静默空集', async () => {
    // ⚠️ 故障注入点：`robotsFromConfig` 是**第二次**读配置（第一次是 resolveStoreConfig
    // 的裁决，已在文件 0600 下放行）。把 `fileProfile` 的返回值注入成 fatal —— 等价于
    // 「裁决之后文件被 chmod 放宽、loadConfigChecked 抛出 config_insecure」。旧实现
    // `catch { return [] }` 会把 fatal 折成空 robot 集合（注入面静默失效、退出 0）；
    // 修复后必须抛出、由 thrownToExit 按 config_insecure 出 1（与首次裁决同一口径）。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    const cfgPath = join(cfgDir, 'config.json')
    writeFileSync(cfgPath, JSON.stringify({
      profiles: { default: {
        credentials: { appKey: 'k-test', appSecret: 's-test' },
        store: { path: dbPath() },
        robots: { '1000009': '甲' },
      } },
    }))
    chmodSync(cfgPath, 0o600)
    const configModule = await import('../../src/core/config.js')
    const fatal = Object.assign(new Error('配置文件 ... 含凭证但权限过宽，已拒绝读取'), {
      code: 'config_insecure', kind: 'config_insecure', retryable: false,
      hint: '这是配置文件的权限问题，重试无用 —— 请执行：chmod 600 ...',
    })
    vi.spyOn(configModule, 'fileProfile').mockImplementation(() => ({
      profileName: 'default', fatal,
    }))
    vi.stubGlobal('fetch', vi.fn(() => okA([])))
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'knowledge.categories', '--db', dbPath(), '--quiet'])
      expect(code).toBe(1)
      const e = JSON.parse(out).error
      expect(e.kind).toBe('config_insecure')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// —— D-T14：sync status / verify / install / uninstall ——

/** install/uninstall 测试共用的注入 runner 句柄（beforeEach 里 __setRun 装入的就是它）。 */
const runMock = vi.fn()

describe('sync status', () => {
  it('输出每任务 {task,watermark,range_status,last_synced_at,gaps_count,locked}（真库预置 sync_state/gaps）', async () => {
    const s = await fresh()
    await s.transaction(async (tx) => {
      await advanceWatermark(tx, 'dim.staff', '2026-10-14T00:00:00.000Z', { start: 0, end: 1 }, '2026-10-14T10:00:00.000Z')
      await markPending(tx, 'reports.overview')
      await recordGap(tx, 'reports.overview', '100', '200', 'fetch_failed', '网络抖动', { now: () => 0 })
    })
    await s.close()
    expect(await syncCommand(['status', '--db', dbPath()])).toBe(0)
    const tasks = data().tasks as Array<Record<string, unknown>>
    expect(tasks.length).toBe(21)   // 缺省全部任务
    const staff = tasks.find((t) => t.task === 'dim.staff')!
    expect(staff.watermark).toBe('2026-10-14T00:00:00.000Z')
    expect(staff.range_status).toBe('complete')
    expect(staff.last_synced_at).toBe('2026-10-14T10:00:00.000Z')
    expect(staff.gaps_count).toBe(0)
    expect(staff.locked).toBe(false)
    const overview = tasks.find((t) => t.task === 'reports.overview')!
    expect(overview.range_status).toBe('pending')
    expect(overview.gaps_count).toBe(1)
    expect(overview.watermark).toBeNull()
    // 限频冷却行（__ratelimit__: 前缀）不是任务，不出现
    expect(tasks.some((t) => String(t.task).startsWith('__ratelimit__'))).toBe(false)
  })

  it('指定任务子集只列该任务；未知任务 → 2', async () => {
    const s = await fresh()
    await s.transaction(async (tx) => {
      await advanceWatermark(tx, 'dim.staff', 'w1', { start: 0, end: 1 }, 't1')
    })
    await s.close()
    expect(await syncCommand(['status', 'dim.staff', '--db', dbPath()])).toBe(0)
    const tasks = data().tasks as Array<Record<string, unknown>>
    expect(tasks.length).toBe(1)
    expect(tasks[0]!.task).toBe('dim.staff')

    out = ''
    expect(await syncCommand(['status', 'nope.nope', '--db', dbPath()])).toBe(2)
    expect(JSON.parse(out).error.kind).toBe('usage')
    expect(JSON.parse(out).error.message).toMatch(/nope\.nope/)
  })

  it('locked 来自 sync_state.locked_by（引擎盖章为真）', async () => {
    const s = await fresh()
    await s.upsert('sync_state', [{ dataset: 'dim.staff', watermark: 'w', range_status: 'complete',
      last_error: null, locked_by: 'pid 42', locked_at: '2026-10-15T00:00:00.000Z',
      last_synced_at: 't', next_allowed_at: null, last_rate_limited_at: null,
      resolved_range_start: null, resolved_range_end: null }])
    await s.close()
    expect(await syncCommand(['status', 'dim.staff', '--db', dbPath()])).toBe(0)
    const t = (data().tasks as Array<Record<string, unknown>>)[0]!
    expect(t.locked).toBe(true)
  })

  it('库文件不存在 → 1 + store_not_initialized + hint 指 store init（C-12：与 spec §九 同口径）', async () => {
    expect(await syncCommand(['status', '--db', join(dir, 'missing.db')])).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint).toMatch(/store init/)
  })
})

describe('sync verify', () => {
  // D 低-1：role 按实测统一为整型（staff.list 实测 role 是 0/1/-2 的 int）
  const staffRows = () => [
    { id: 1000001, realname: '甲', nickname: '甲', username: 'a', role: 1, roleId: 1,
      status: 1, createtime: 1690000000000, updateTime: 1690000000000, email: null, phone: null,
      workNumber: 'W1', maxServiceCount: 6, skillScoreChat: 0, skillScoreIpcc: 0, groupInfo: [] },
    { id: 1000002, realname: '乙', nickname: '乙', username: 'b', role: 0, roleId: 2,
      status: 1, createtime: 1690000000000, updateTime: 1690000000000, email: null, phone: null,
      workNumber: 'W2', maxServiceCount: 6, skillScoreChat: 0, skillScoreIpcc: 0, groupInfo: [] },
  ]

  it('快照任务三方一致 → drift=[] 退出码 0，local_rows=expected_from_api、state 一致', async () => {
    const fetchMock = vi.fn().mockImplementation(() => okA(staffRows()))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--full', '--quiet'])).toBe(0)
      out = ''
      const code = await syncCommand(['verify', 'dim.staff', '--db', dbPath()])
      expect(code).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.task).toBe('dim.staff')
      expect(t.local_rows).toBe(2)
      expect(t.expected_from_api).toBe(2)
      expect(t.state_windows_consistent).toBe(true)
      expect(t.drift).toEqual([])
      // 快照核对的取数就是任务 fetch（同端点，无其他请求）
      expect(fetchMock.mock.calls.every((c) => String(c[0]).includes('staff/list/new'))).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('快照任务本地与上游不符 → drift 非空（count_mismatch）退出码 1', async () => {
    const staff3 = { id: 1000003, realname: '丙', nickname: '丙', username: 'c', role: 0, roleId: 2,
      status: 1, createtime: 1690000000000, updateTime: 1690000000000, email: null, phone: null,
      workNumber: 'W3', maxServiceCount: 6, skillScoreChat: 0, skillScoreIpcc: 0, groupInfo: [] }
    // 先 2 行（run 落库本地 2 行），之后 3 行（verify 上游变 3 → count_mismatch）
    const fetchMock = vi.fn().mockImplementationOnce(() => okA(staffRows()))
      .mockImplementation(() => okA([...staffRows(), staff3]))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      // 本地 2 行
      expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--full', '--quiet'])).toBe(0)
      // 上游变 3 行 → count_mismatch
      out = ''
      const code = await syncCommand(['verify', 'dim.staff', '--db', dbPath()])
      expect(code).toBe(1)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.local_rows).toBe(2)
      expect(t.expected_from_api).toBe(3)
      expect(t.state_windows_consistent).toBe(true)
      const drift = t.drift as Array<Record<string, unknown>>
      expect(drift.length).toBe(1)
      expect(drift[0]!.kind).toBe('count_mismatch')
      expect(String(drift[0]!.detail)).toMatch(/2/)
      expect(String(drift[0]!.detail)).toMatch(/3/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('上游请求失败 → drift fetch_failed 退出码 1（无法核对 ≠ 一致）', async () => {
    // 先正常 2 行（run 落库），之后 verify 上游抛错
    const fetchMock = vi.fn().mockImplementationOnce(() => okA(staffRows()))
      .mockImplementation(() => { throw new Error('fetch failed') })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--full', '--quiet'])).toBe(0)
      out = ''
      expect(await syncCommand(['verify', 'dim.staff', '--db', dbPath()])).toBe(1)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.expected_from_api).toBeNull()
      const drift = t.drift as Array<Record<string, unknown>>
      expect(drift.map((d) => d.kind)).toContain('fetch_failed')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('windowed：complete → expected_from_api=null + drift=[]；pending → drift 非空且 detail 说明核对方式', async () => {
    const s = await fresh()
    await s.transaction(async (tx) => {
      await advanceWatermark(tx, 'tickets.search', '2026-10-14T00:00:00.000Z', { start: 0, end: 1 }, '2026-10-14T10:00:00.000Z')
    })
    await s.close()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      // windowed 不做上游重拉：零网络
      const code = await syncCommand(['verify', 'tickets.search', '--db', dbPath()])
      expect(code).toBe(0)
      expect(fetchMock.mock.calls.length).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.expected_from_api).toBeNull()
      expect(t.state_windows_consistent).toBe(true)
      expect(t.drift).toEqual([])

      // pending（最后一次运行中断）→ drift 非空，detail 说明 windowed 的核对方式
      const s2 = await fresh()
      await s2.transaction(async (tx) => { await markPending(tx, 'tickets.search') })
      await s2.close()
      out = ''
      expect(await syncCommand(['verify', 'tickets.search', '--db', dbPath()])).toBe(1)
      const t2 = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t2.state_windows_consistent).toBe(false)
      const drift = t2.drift as Array<Record<string, unknown>>
      expect(drift.length).toBeGreaterThan(0)
      expect(JSON.stringify(drift)).toMatch(/sync run/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('声明表被换成同名 view → drift=not_base_table，不求值 view、不归因成存储损坏（windowed）', async () => {
    // 2026-11-14（PR #75 合并后自查）：`store.count()` 对同名 view 执行 `COUNT(*)`，view 本体
    // 因此被当查询跑一遍 —— 底表被删的 view 会让 verify 整条落 internal（实测报文还把 view 定义
    // 里的底表名 `aux` 说成存储损坏，并给出「备份重建」建议）。`store status` / `db tables` /
    // `store init` 已是「只认基表、非基表进 warnings」，verify 必须同口径：无法核对 ≠ 一致。
    const s = await fresh()
    await s.query('CREATE TABLE "aux_tbl" (id VARCHAR)')
    await s.query('DROP TABLE "tickets"')
    await s.query('CREATE VIEW "tickets" AS SELECT * FROM "aux_tbl"')
    await s.query('DROP TABLE "aux_tbl"')
    await s.close()
    out = ''
    const code = await syncCommand(['verify', 'tickets.search', '--db', dbPath()])
    expect(code, `drift 非空必须退 1；输出：${out.slice(0, 300)}`).toBe(1)
    expect(JSON.parse(out).ok, '不得落 internal 错误信封').toBe(true)
    const t = (data().tasks as Array<Record<string, unknown>>)[0]!
    expect(t.local_rows, 'view 没被计数，就不能报一个行数').toBeNull()
    const drift = t.drift as Array<Record<string, unknown>>
    expect(drift.map((d) => d.kind)).toContain('not_base_table')
    // Claude recheck28 P2-2：这条 detail 的修法必须与迁移层同源（此前自己写了一份
    // 「先备份旧库文件…新的数据库文件路径」，对 postgres / mysql 不成立）
    const nb = drift.find((d) => d.kind === 'not_base_table')!
    expect(String(nb.detail)).toContain('请先人工处理该对象（改名或删除）')
    expect(String(nb.detail)).toContain("qiyu store init --db '<新路径>'")
    expect(String(nb.detail)).toContain('把 <新路径> 整段替换成新的 --db 取值')
    // 报文本体不得回显 view 定义里的底层对象名（那是外部字节，不是本命令的成因）
    expect(out).not.toMatch(/aux_tbl/)
  })

  it('快照任务的同名 view：不发上游请求，expected_from_api=null + drift=not_base_table', async () => {
    const s = await fresh()
    await s.query('CREATE TABLE "aux_tbl" (id VARCHAR)')
    await s.query('DROP TABLE "staff"')
    await s.query('CREATE VIEW "staff" AS SELECT * FROM "aux_tbl"')
    await s.query('DROP TABLE "aux_tbl"')
    await s.close()
    const fetchMock = vi.fn(() => okA(staffRows()))
    vi.stubGlobal('fetch', fetchMock)
    try {
      out = ''
      expect(await syncCommand(['verify', 'dim.staff', '--db', dbPath()])).toBe(1)
      expect(fetchMock.mock.calls.length, '本地数不出来就无从核对，不得为此花一次上游请求').toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.local_rows).toBeNull()
      expect(t.expected_from_api).toBeNull()
      expect((t.drift as Array<Record<string, unknown>>).map((d) => d.kind)).toContain('not_base_table')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('同名 view 只差大小写（"TICKETS"）同样报 not_base_table（Codex PR#76）', async () => {
    // DuckDB 标识符大小写不敏感：`"TICKETS"` view 会被 `"tickets"` 解析到并执行，
    // 集合精确比对会漏掉它 → verify 又落 internal。
    const s = await fresh()
    await s.query('CREATE TABLE "aux_tbl" (id VARCHAR)')
    await s.query('DROP TABLE "tickets"')
    await s.query('CREATE VIEW "TICKETS" AS SELECT * FROM "aux_tbl"')
    await s.query('DROP TABLE "aux_tbl"')
    await s.close()
    out = ''
    expect(await syncCommand(['verify', 'tickets.search', '--db', dbPath()])).toBe(1)
    expect(JSON.parse(out).ok, `不得落 internal 错误信封；输出：${out.slice(0, 300)}`).toBe(true)
    const t = (data().tasks as Array<Record<string, unknown>>)[0]!
    expect(t.local_rows).toBeNull()
    expect((t.drift as Array<Record<string, unknown>>).map((d) => d.kind)).toContain('not_base_table')
  })

  it('快照任务本地不是基表 + 缺凭证 → 报 not_base_table 而不是 auth_missing（Codex PR#76 第三轮）', async () => {
    // 本命令用不上凭证（不取上游），「缺凭证」不应盖住本地可诊断的 drift。
    vi.stubEnv('QIYU_APP_KEY', '')
    vi.stubEnv('QIYU_APP_SECRET', '')
    const s = await fresh()
    await s.query('CREATE TABLE "aux_tbl" (id VARCHAR)')
    await s.query('DROP TABLE "staff"')
    await s.query('CREATE VIEW "staff" AS SELECT * FROM "aux_tbl"')
    await s.query('DROP TABLE "aux_tbl"')
    await s.close()
    out = ''
    expect(await syncCommand(['verify', 'dim.staff', '--db', dbPath()])).toBe(1)
    expect(JSON.parse(out).ok, `不得是 auth_missing 错误信封；输出：${out.slice(0, 300)}`).toBe(true)
    const t = (data().tasks as Array<Record<string, unknown>>)[0]!
    expect((t.drift as Array<Record<string, unknown>>).map((d) => d.kind)).toContain('not_base_table')
  })

  it('快照任务选中但缺凭证 → 1 + auth_missing；纯 windowed 不需要凭证', async () => {
    vi.stubEnv('QIYU_APP_KEY', '')
    vi.stubEnv('QIYU_APP_SECRET', '')
    await fresh().then((s) => s.close())
    expect(await syncCommand(['verify', 'dim.staff', '--db', dbPath()])).toBe(1)
    expect(JSON.parse(out).error.kind).toBe('auth_missing')
    // windowed-only：零网络也不碰凭证（sync_state 空 → drift 退 1，但不是 auth_missing）
    out = ''
    expect(await syncCommand(['verify', 'tickets.search', '--db', dbPath()])).toBe(1)
    expect(JSON.parse(out).ok).toBe(true)
  })

  it('未知任务 → 2', async () => {
    expect(await syncCommand(['verify', 'nope.nope', '--db', dbPath()])).toBe(2)
    expect(JSON.parse(out).error.kind).toBe('usage')
  })
})

// —— A1（2026-11-06 审查）：`--profile` 必须同时选中凭证与库 ——
//
// 事故形态：`QIYU_PROFILE=staging` / `defaultProfile=staging`，命令行 `--profile prod`。
// 存储按 flag 选 prod，凭证却按 env 选 staging → staging 的租户凭证把数据写进 prod 的库，
// 而输出里没有任何字段能看出这件事。
// ⚠️ 断言必须看**网络请求里的 appKey**（凭证真的被用上了），不能只看 store 路径 ——
// 只看路径的话，「凭证根本没被检查」也能绿。
describe('sync run/verify —— --profile 同时选中凭证与库（A1）', () => {
  /** 写一份两份凭证的配置，并清掉环境变量凭证（env 齐备时根本不读文件）。 */
  function fileCredentialsOnly(): void {
    mkdirSync(join(dir, '.config', 'qiyu'), { recursive: true, mode: 0o700 })
    const p = join(dir, '.config', 'qiyu', 'config.json')
    writeFileSync(p, JSON.stringify({ defaultProfile: 'prod', profiles: {
      prod: { credentials: { appKey: 'prod-key', appSecret: 'prod-secret' } },
      staging: { credentials: { appKey: 'staging-key', appSecret: 'staging-secret' } },
    } }))
    chmodSync(p, 0o600)
    vi.stubEnv('QIYU_APP_KEY', '')
    vi.stubEnv('QIYU_APP_SECRET', '')
    vi.stubEnv('QIYU_PROFILE', '')
  }
  const staffRows = () => [{ id: 1000001, realname: '甲', nickname: '甲', username: 'a', role: 1,
    roleId: 1, status: 1, createtime: 1690000000000, updateTime: 1690000000000, email: null,
    phone: null, workNumber: 'W1', maxServiceCount: 6, skillScoreChat: 0, skillScoreIpcc: 0,
    groupInfo: [] }]

  it('sync run --profile staging 用 staging 的凭证（不是 defaultProfile 的）', async () => {
    fileCredentialsOnly()
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: unknown) => {
      seen.push(String(url)); return okA(staffRows())
    }))
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--full', '--quiet',
        '--profile', 'staging'])).toBe(0)
      expect(seen.length).toBeGreaterThan(0)
      expect(seen.every((u) => u.includes('appKey=staging-key'))).toBe(true)
      expect(seen.join('\n')).not.toContain('prod-key')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('sync verify --profile staging 用 staging 的凭证（快照核对的上游请求同档）', async () => {
    fileCredentialsOnly()
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: unknown) => {
      seen.push(String(url)); return okA(staffRows())
    }))
    try {
      await fresh().then((s) => s.close())
      // 本地无 sync_state → drift not_synced 退 1；凭证选择仍必须发生在上游请求里
      expect(await syncCommand(['verify', 'dim.staff', '--db', dbPath(),
        '--profile', 'staging'])).toBe(1)
      expect(seen.length).toBeGreaterThan(0)
      expect(seen.every((u) => u.includes('appKey=staging-key'))).toBe(true)
      expect(seen.join('\n')).not.toContain('prod-key')
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('`--profile` 拼错 → 参数错误退 2 并点名现有档，不得报成 auth_missing（Codex PR #69）', async () => {
    // 事故形态：凭证侧先按 `--profile` 选档 → 选不到凭证 → 报 auth_missing（退 1）
    // 「缺少 appKey」，而真相是档名拼错（参数错误，退 2）。参数错误必须排在环境错误之前 ——
    // 修法是先解析 store 配置（它已有「点名的档必须存在」守卫）。
    fileCredentialsOnly()
    expect(await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--full', '--quiet',
      '--profile', 'prodd'])).toBe(2)
    expect(err).toContain('prodd')
    expect(err, '不得把拼错的档报成缺凭证').not.toContain('缺少 appKey')
    out = ''; err = ''
    expect(await syncCommand(['verify', 'dim.staff', '--db', dbPath(), '--profile', 'prodd'])).toBe(2)
    expect(err).toContain('prodd')
  })
})

describe('sync tasks —— --help 的参数作用域（Codex PR #69 第四轮）', () => {
  it('兄弟命令的 flag 在 `sync tasks --help` 下同样非法（运行时与 spec 同答）', async () => {
    // `sync tasks` 只接受全局 flag；并集会放过 run 的 --full / --db，
    // 而正常解析与 `skill check` 都判非法。
    expect(await syncCommand(['tasks', '--full', '--help'])).toBe(2)
    expect(err).toContain('--full')
    out = ''; err = ''
    expect(await syncCommand(['tasks', '--db', '/tmp/x', '--help'])).toBe(2)
    expect(err).toContain('--db')
    // 反向：合法调用照样给帮助
    out = ''; err = ''
    expect(await syncCommand(['tasks', '--help'])).toBe(0)
    expect(out).toContain('用法：')
    // `--pretty` 是全局 flag，帮助模式下仍合法
    out = ''; err = ''
    expect(await syncCommand(['tasks', '--pretty', '--help'])).toBe(0)
  })
})

describe('sync install', () => {
  /** 预置「已同步过」的库：sync_state 有真实数据集行（install 的前置探测）。 */
  async function seedSynced(): Promise<void> {
    const s = await fresh()
    await s.transaction(async (tx) => {
      await advanceWatermark(tx, 'dim.staff', '2026-10-14T00:00:00.000Z', { start: 0, end: 1 }, '2026-10-14T10:00:00.000Z')
    })
    await s.close()
  }

  it('dry-run：stdout JSON 内含 plist 文本、零文件写入、退出码 0', async () => {
    await seedSynced()
    const code = await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])
    expect(code).toBe(0)
    const d = data()
    expect(d.platform).toBe('darwin')
    expect(d.schedule).toBe('*/30 * * * *')
    expect(d.dry_run).toBe(true)
    const entries = d.entries as Array<{ path: string; content: string }>
    expect(entries[0]!.path).toBe(join(dir, 'Library', 'LaunchAgents', 'com.qiyu-cli.sync.plist'))
    expect(entries[0]!.content).toMatch(/<key>Label<\/key><string>com\.qiyu-cli\.sync<\/string>/)
    expect(entries[0]!.content).toMatch(/<key>Minute<\/key><array><integer>0<\/integer><integer>30<\/integer><\/array>/)
    expect(entries[0]!.content).toMatch(/<string>sync<\/string><string>run<\/string>/)
    // 零文件写入
    expect(existsSync(entries[0]!.path)).toBe(false)
    // 未执行外部命令
    expect(runMock).not.toHaveBeenCalled()
  })

  it('--yes：写 plist 到 HOME、执行 launchctl load（注入 runner），写入内容与 dry-run 一致', async () => {
    await seedSynced()
    expect(await syncCommand(['install', '--schedule', '0 2 * * *', '--db', dbPath()])).toBe(0)
    const dryContent = (data().entries as Array<{ content: string }>)[0]!.content
    out = ''
    const code = await syncCommand(['install', '--schedule', '0 2 * * *', '--db', dbPath(), '--yes'])
    expect(code).toBe(0)
    const d = data()
    expect(d.dry_run).toBe(false)
    const installed = d.installed as string[]
    expect(installed).toEqual([join(dir, 'Library', 'LaunchAgents', 'com.qiyu-cli.sync.plist')])
    expect(readFileSync(installed[0]!, 'utf8')).toBe(dryContent)
    expect(runMock).toHaveBeenCalledWith(['launchctl', 'load', installed[0]!])
  })

  it('缺 --schedule → 2；非法 cron → 2', async () => {
    await seedSynced()
    expect(await syncCommand(['install', '--db', dbPath()])).toBe(2)
    expect(JSON.parse(out).error.message).toMatch(/--schedule/)
    out = ''
    expect(await syncCommand(['install', '--schedule', '不是 cron', '--db', dbPath()])).toBe(2)
    expect(JSON.parse(out).error.kind).toBe('usage')
  })

  it('非法 cron 先于存储前置探测报出（2026-10-29 实测缺陷：未同步的库上曾报 sync_not_run）', async () => {
    // ⚠️ 真库实测：cron 解析此前排在 probeSynced **之后** —— 未同步过的库上
    // `sync install --schedule '不是 cron'` 报 `sync_not_run`（退出码 1，「先去跑一次
    // 同步」）。Agent 会照 hint 跑一轮全量同步，回来才看到真正的参数错误：
    // 第一次的报错指向了错误的动作。query 的 `--table` 早已是「闭集校验先于一切 I/O」。
    await fresh().then((s) => s.close())   // 已建库、零同步记录（probeSynced 必拒）
    for (const [v, why] of [['不是 cron', '2 段'], ['', "实际 1 段：''"]] as const) {
      out = ''; err = ''
      expect(await syncCommand(['install', '--schedule', v, '--db', dbPath()]),
        JSON.stringify(v)).toBe(2)
      const e = JSON.parse(out).error
      expect(e.kind, JSON.stringify(v)).toBe('usage')
      expect(e.message, JSON.stringify(v)).toContain(why)
      expect(e.message, '不得是 sync_not_run 的「先去跑同步」').not.toMatch(/尚未成功同步过/)
    }
    // 合法 cron 仍然走到前置探测（不被新守卫误伤）
    out = ''
    expect(await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])).toBe(1)
    expect(JSON.parse(out).error.kind).toBe('sync_not_run')
  })

  it('库未初始化 → 1 + store_not_initialized + hint 指 store init；有库但无成功证据 → 1 + sync_not_run + hint', async () => {
    expect(await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', join(dir, 'none.db')])).toBe(1)
    let e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint).toMatch(/store init/)

    await fresh().then((s) => s.close())   // 已建库、零同步记录
    out = ''
    expect(await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])).toBe(1)
    e = JSON.parse(out).error
    expect(e.kind).toBe('sync_not_run')
    expect(e.hint).toMatch(/sync run/)
  })

  it('平台注入 linux → 写 service+timer 两个文件', async () => {
    __setPlatform(() => 'linux')
    await seedSynced()
    const code = await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath(), '--yes'])
    expect(code).toBe(0)
    const installed = data().installed as string[]
    expect([...installed].sort()).toEqual([
      join(dir, '.config', 'systemd', 'user', 'qiyu-sync.service'),
      join(dir, '.config', 'systemd', 'user', 'qiyu-sync.timer'),
    ])
    expect(readFileSync(installed[0]!, 'utf8')).toMatch(/\[Unit\]/)
    expect(runMock).toHaveBeenCalledWith(['systemctl', '--user', 'daemon-reload'])
  })

  it('外部命令失败 → 退出码 1 且命令结果如实透出', async () => {
    await seedSynced()
    __setRun(vi.fn(() => { throw new Error('launchctl: load failed') }))
    const code = await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath(), '--yes'])
    expect(code).toBe(1)
    const cmds = data().commands as Array<{ ok: boolean; error: string }>
    expect(cmds[0]!.ok).toBe(false)
    expect(cmds[0]!.error).toMatch(/launchctl/)
    // 文件已写入（写入与加载是两步，加载失败不回滚文件）
    expect(existsSync(join(dir, 'Library', 'LaunchAgents', 'com.qiyu-cli.sync.plist'))).toBe(true)
  })

  it('修复批 4 #4：--db 透传进调度命令（探测目标与调度执行同一库）', async () => {
    await seedSynced()
    const code = await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])
    expect(code).toBe(0)
    const content = (data().entries as Array<{ content: string }>)[0]!.content
    // ProgramArguments 里 sync run 之后跟着用户给的 --db <同一个路径>
    expect(content).toMatch(new RegExp(`<string>--db</string><string>${dbPath().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`))
    // 未给存储参数时不追加（另一条路径：--db 必须给，因为默认路径在 HOME 下 —— 这里
    // 用 --profile 断言「只透传显式给出者」）
    out = ''
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      profiles: { default: { store: { path: dbPath() } } },
    }))
    expect(await syncCommand(['install', '--schedule', '*/30 * * * *'])).toBe(0)
    const bare = (data().entries as Array<{ content: string }>)[0]!.content
    expect(bare).not.toMatch(/<string>--db<\/string>/)
    expect(bare).toMatch(/<string>sync<\/string><string>run<\/string><\/array>/)
  })

  it('修复批 6 #1：存储定位走 env（QIYU_DB_PATH）→ 解析出的绝对路径固化为调度命令的 --db', async () => {
    // 用户不传 --db、shell 里有 QIYU_DB_PATH：前置探测用 env 指到的库，launchd/schtasks
    // 不继承 shell 环境变量 —— 调度命令必须把解析结果固化成 --db，否则调度任务跑默认库。
    await seedSynced()
    vi.stubEnv('QIYU_DB_PATH', dbPath())
    try {
      const code = await syncCommand(['install', '--schedule', '*/30 * * * *'])
      expect(code).toBe(0)
      const content = (data().entries as Array<{ content: string }>)[0]!.content
      expect(content).toMatch(new RegExp(`<string>--db</string><string>${dbPath().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`))
      // notes 有「不继承 shell 环境」的部署事实说明（凭证不写入条目）
      const notes = (data().notes as string[]).join('\n')
      expect(notes).toMatch(/不继承/)
      expect(notes).toMatch(/不写入任何凭证/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('修复批 6 #1：显式 --db 优先于 env（不重复、不冲突）；两者都没给时不追加（批 4 既定）', async () => {
    await seedSynced()
    vi.stubEnv('QIYU_DB_PATH', '/should-not-appear.db')
    try {
      // 显式 flag 与 env 并存：flag 赢（resolveStoreConfig 的 flags > env），env 值不出现
      const code = await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])
      expect(code).toBe(0)
      const content = (data().entries as Array<{ content: string }>)[0]!.content
      expect(content).toMatch(new RegExp(`<string>--db</string><string>${dbPath().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`))
      expect(content).not.toMatch(/should-not-appear/)
      // --db 只出现一次
      expect(content.match(/<string>--db<\/string>/g)?.length).toBe(1)
    } finally {
      vi.unstubAllEnvs()
    }
    out = ''
    // 两者都没给：不追加（默认值固化会引入漂移 —— 批 4 的既定裁定，env 缺席时不改）
    vi.stubEnv('HOME', dir)   // unstubAllEnvs 会清掉 HOME，重装
    vi.stubEnv('USERPROFILE', dir)
    await fresh().then((s) => s.close())
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      profiles: { default: { store: { path: dbPath() } } },
    }))
    const code2 = await syncCommand(['install', '--schedule', '*/30 * * * *'])
    expect(code2).toBe(0)
    const bare = (data().entries as Array<{ content: string }>)[0]!.content
    expect(bare).not.toMatch(/<string>--db<\/string>/)
  })

  it('修复批 6 #1：QIYU_PROFILE / QIYU_STORE_BACKEND 派生 → 固化 --profile/--backend（flag 未给时）', async () => {
    await seedSynced()
    vi.stubEnv('QIYU_DB_PATH', dbPath())
    vi.stubEnv('QIYU_PROFILE', 'work')
    vi.stubEnv('QIYU_STORE_BACKEND', 'duckdb')
    try {
      const code = await syncCommand(['install', '--schedule', '*/30 * * * *'])
      expect(code).toBe(0)
      const content = (data().entries as Array<{ content: string }>)[0]!.content
      expect(content).toMatch(/<string>--db<\/string>/)
      expect(content).toMatch(/<string>--profile<\/string><string>work<\/string>/)
      expect(content).toMatch(/<string>--backend<\/string><string>duckdb<\/string>/)
      // 显式 flag 同名时固化不发生（flag 原样透传，env 值不叠加）
      out = ''
      const code2 = await syncCommand(['install', '--schedule', '*/30 * * * *', '--profile', 'explicit-p'])
      expect(code2).toBe(0)
      const c2 = (data().entries as Array<{ content: string }>)[0]!.content
      expect(c2).toMatch(/<string>--profile<\/string><string>explicit-p<\/string>/)
      expect(c2).not.toMatch(/<string>work<\/string>/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('空串 env 不得烘进调度命令：QIYU_PROFILE= → 不加 --profile（否则每次调度都报「--profile 不能为空」）', async () => {
    // ⚠️ 2026-10-29 实测缺陷：`storeArgsFor` 只判 `!== undefined`，于是
    // `export QIYU_PROFILE=`（"变量没填"的典型形态）被固化成 `sync run --profile <空>`
    // 写进 plist/unit —— 安装期（dry-run 与 --yes）一律成功，装完之后每次调度执行
    // 都因「--profile 不能为空」退出码 2 永久失败，且只在调度日志里可见。
    await seedSynced()
    vi.stubEnv('QIYU_DB_PATH', dbPath())
    vi.stubEnv('QIYU_PROFILE', '')
    try {
      const code = await syncCommand(['install', '--schedule', '*/30 * * * *'])
      expect(code).toBe(0)
      const content = (data().entries as Array<{ content: string }>)[0]!.content
      expect(content, '空串 QIYU_PROFILE 不得变成 --profile 的取值').not.toMatch(/<string>--profile<\/string>/)
      // --db 照常固化（空串判据只针对 profile，不误伤同一条路径上的其它 env）
      expect(content).toMatch(new RegExp(`<string>--db</string><string>${dbPath().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`))
      // 烘进去的 argv 真的能跑：把条目里的 sync run 参数原样喂回 CLI，不得报用法错误
      expect(content).toMatch(/<string>sync<\/string><string>run<\/string>/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('空串 env 不得烘进调度命令：QIYU_DB_PATH= / QIYU_STORE_BACKEND= → 不加对应 flag', async () => {
    // ⚠️ 2026-10-29 实测缺陷（与上一条同一条口径）：`export QIYU_DB_PATH=` 时
    // resolveStoreConfig 会正确回落到配置文件里的 store.path，但 storeArgsFor 只判
    // `!== undefined`，于是把**回落后**的路径当成「用户用 env 指定的库」固化进调度命令。
    // 后果不是立刻报错，而是静默钉死：之后改配置文件的 store.path 对已装的调度任务
    // 永远不生效，且用户从未设过的变量变成了一个显式 flag。
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      profiles: { default: { store: { path: dbPath() } } },
    }))
    await seedSynced()
    vi.stubEnv('QIYU_DB_PATH', '')
    vi.stubEnv('QIYU_STORE_BACKEND', '')
    try {
      const code = await syncCommand(['install', '--schedule', '*/30 * * * *'])
      expect(code).toBe(0)
      const content = (data().entries as Array<{ content: string }>)[0]!.content
      expect(content, '空串 QIYU_DB_PATH 不得固化成 --db').not.toMatch(/<string>--db<\/string>/)
      expect(content, '空串 QIYU_STORE_BACKEND 不得固化成 --backend').not.toMatch(/<string>--backend<\/string>/)
      // 非空 env 仍照常固化（判据只多一个空串条件，没误伤这条路径）
      out = ''
      vi.stubEnv('QIYU_DB_PATH', dbPath())
      expect(await syncCommand(['install', '--schedule', '*/30 * * * *'])).toBe(0)
      expect((data().entries as Array<{ content: string }>)[0]!.content).toMatch(/<string>--db<\/string>/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  /** 在任意路径建库并留下成功证据（前置探测要求「库已初始化 + 跑通过」）。 */
  async function seedAt(path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true })
    const s = await createDuckDbStore(
      { backend: 'duckdb', path, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.init()
    await s.transaction(async (tx) => {
      await advanceWatermark(tx, 'dim.staff', '2026-10-14T00:00:00.000Z', { start: 0, end: 1 }, '2026-10-14T10:00:00.000Z')
    })
    await s.close()
  }

  it('修复批 7 N-5：QIYU_DB_PATH 的 ~ 前缀 → 固化为展开后的绝对路径（不含 ~ 原文）', async () => {
    // HOME 已 stub 到 tmp（beforeEach）；~ 由 resolveStoreConfig 的 expandHome 展开。
    // 库实际建在展开后的路径上，前置探测与固化值必须是同一个库。
    const target = join(dir, 'x', 'y.duckdb')
    await seedAt(target)
    vi.stubEnv('QIYU_DB_PATH', '~/x/y.duckdb')
    try {
      const code = await syncCommand(['install', '--schedule', '*/30 * * * *'])
      expect(code).toBe(0)
      const content = (data().entries as Array<{ content: string }>)[0]!.content
      expect(content).toMatch(new RegExp(`<string>--db</string><string>${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`))
      // 未展开的原文不得进调度命令
      expect(content).not.toContain('~/x/y.duckdb')
      expect(content).not.toMatch(/<string>--db<\/string><string>~/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('修复批 7 N-5：--yes 路径的 notes 同样含部署事实（不继承 shell 环境 / 不写入任何凭证）', async () => {
    await seedSynced()
    vi.stubEnv('QIYU_DB_PATH', dbPath())
    try {
      const code = await syncCommand(['install', '--schedule', '*/30 * * * *', '--yes'])
      expect(code).toBe(0)
      expect(data().dry_run).toBe(false)
      const notes = (data().notes as string[]).join('\n')
      expect(notes).toMatch(/不继承/)
      expect(notes).toMatch(/不写入任何凭证/)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('sync uninstall', () => {
  const plistPath = (): string => join(dir, 'Library', 'LaunchAgents', 'com.qiyu-cli.sync.plist')

  it('dry-run：列出将删除路径与存在性、文件仍在、零执行', async () => {
    mkdirSync(dirname(plistPath()), { recursive: true })
    writeFileSync(plistPath(), '<plist/>')
    const code = await syncCommand(['uninstall'])
    expect(code).toBe(0)
    const d = data()
    expect(d.dry_run).toBe(true)
    const remove = d.remove as Array<{ path: string; exists: boolean }>
    expect(remove[0]!.path).toBe(plistPath())
    expect(remove[0]!.exists).toBe(true)
    expect(existsSync(plistPath())).toBe(true)
    expect(runMock).not.toHaveBeenCalled()
  })

  it('--yes：先执行 launchctl unload、删除文件', async () => {
    mkdirSync(dirname(plistPath()), { recursive: true })
    writeFileSync(plistPath(), '<plist/>')
    const code = await syncCommand(['uninstall', '--yes'])
    expect(code).toBe(0)
    const removed = data().removed as string[]
    expect(removed).toEqual([plistPath()])
    expect(existsSync(plistPath())).toBe(false)
    expect(runMock).toHaveBeenCalledWith(['launchctl', 'unload', plistPath()])
  })

  it('未安装 → removed 空、退出码 0、不执行外部命令', async () => {
    expect(await syncCommand(['uninstall', '--yes'])).toBe(0)
    expect((data().removed as string[])).toEqual([])
    expect(runMock).not.toHaveBeenCalled()
  })

  it('linux：先 disable --now 停定时器，再删两个 unit 文件，最后 daemon-reload', async () => {
    __setPlatform(() => 'linux')
    const svc = join(dir, '.config', 'systemd', 'user', 'qiyu-sync.service')
    const tmr = join(dir, '.config', 'systemd', 'user', 'qiyu-sync.timer')
    mkdirSync(dirname(svc), { recursive: true })
    writeFileSync(svc, '[Unit]')
    writeFileSync(tmr, '[Timer]')
    // 记录每条外部命令执行时「unit 文件是否还在」：disable 时必须在（要停的是它），
    // daemon-reload 时必须在删完之后（否则 reload 的仍是即将消失的 unit，等于白跑）。
    const seen: Array<{ cmd: string[]; svcExists: boolean }> = []
    const run = vi.fn((argv: string[]) => { seen.push({ cmd: argv, svcExists: existsSync(svc) }) })
    __setRun(run)
    const code = await syncCommand(['uninstall', '--yes'])
    expect(code).toBe(0)
    expect(seen.map((s) => s.cmd)).toEqual([
      ['systemctl', '--user', 'disable', '--now', 'qiyu-sync.timer'],
      ['systemctl', '--user', 'daemon-reload'],
    ])
    expect(seen[0]!.svcExists, 'disable 执行时 unit 文件必须还在').toBe(true)
    expect(seen[1]!.svcExists, 'daemon-reload 必须在删除之后（此时文件应已不存在）').toBe(false)
    expect(existsSync(svc)).toBe(false)
    expect(existsSync(tmr)).toBe(false)
    expect((data().removed as string[]).sort()).toEqual([svc, tmr].sort())
  })

  it('linux dry-run：post_remove_commands 出现在计划里（否则 Agent 无从知道 reload 在删之后）', async () => {
    __setPlatform(() => 'linux')
    mkdirSync(join(dir, '.config', 'systemd', 'user'), { recursive: true })
    expect(await syncCommand(['uninstall'])).toBe(0)
    const d = data()
    expect(d.post_remove_commands).toEqual([
      { command: 'systemctl --user daemon-reload', executed: false, ok: null, error: null },
    ])
    // 条件键：darwin 没有这一档
    __setPlatform(() => 'darwin')
    out = ''   // 同一用例内第二次调用前清空 stdout（多次 run 会追加）
    expect(await syncCommand(['uninstall'])).toBe(0)
    expect('post_remove_commands' in data()).toBe(false)
  })
})

// ————————————————————————————————————————————————————————————————
// 修复批 2 —— 命令层 / 契约诚实性 / 安全出口（逐条钉死用例）
// ————————————————————————————————————————————————————————————————

describe('修复批 2 · E 高-1：install 前置探测要真实成功证据', () => {
  it('只有 pending 行（引擎在窗口执行前落行）→ 拒绝安装（sync_not_run）', async () => {
    // 全败的 run 同样留下 pending 行 —— 「有行」不等于「跑通过」。
    const s = await fresh()
    await s.transaction(async (tx) => { await markPending(tx, 'dim.staff') })
    await s.close()
    const code = await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])
    expect(code).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('sync_not_run')
    expect(e.message).toMatch(/尚未成功同步/)
    expect(e.hint).toMatch(/sync run/)
  })

  it('冷却行（__ratelimit__:）不算成功证据 → 仍拒绝', async () => {
    const s = await fresh()
    await s.upsert('sync_state', [{ dataset: '__ratelimit__:statistic.overview',
      watermark: '2026-10-14T00:00:00.000Z', range_status: 'complete', last_error: null,
      locked_by: null, locked_at: null, last_synced_at: '2026-10-14T00:00:00.000Z',
      next_allowed_at: '2026-10-14T00:00:00.000Z', last_rate_limited_at: '2026-10-14T00:00:00.000Z',
      resolved_range_start: null, resolved_range_end: null }])
    await s.close()
    expect(await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])).toBe(1)
    expect(JSON.parse(out).error.kind).toBe('sync_not_run')
  })

  it('有 complete 行 → 放行（dry-run 正常产出计划）', async () => {
    const s = await fresh()
    await s.transaction(async (tx) => {
      await advanceWatermark(tx, 'dim.staff', '2026-10-14T00:00:00.000Z', { start: 0, end: 1 }, '2026-10-14T10:00:00.000Z')
    })
    await s.close()
    expect(await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])).toBe(0)
    expect(data().dry_run).toBe(true)
  })

  it('有 last_synced_at 非空的行（range_status 已翻 pending）→ 同样放行', async () => {
    // 中断/失败重跑会把 range_status 打回 pending，但 last_synced_at 仍是「成功过」的证据。
    const s = await fresh()
    await s.transaction(async (tx) => {
      await advanceWatermark(tx, 'dim.staff', '2026-10-14T00:00:00.000Z', { start: 0, end: 1 }, '2026-10-14T10:00:00.000Z')
    })
    const st = await readWatermark(s, 'dim.staff')
    await s.transaction(async (tx) => { await markPending(tx, 'dim.staff', st) })
    await s.close()
    expect(await syncCommand(['install', '--schedule', '*/30 * * * *', '--db', dbPath()])).toBe(0)
  })
})

describe('修复批 2 · C-12/E 中-4：hint 口径统一 + status 的 resolved_range / gaps', () => {
  it('store_not_initialized 的 hint 三处同口径（status/verify/install 均指 qiyu store init）', async () => {
    const missing = join(dir, 'missing.db')
    for (const argv of [['status', '--db', missing], ['verify', 'dim.staff', '--db', missing],
      ['install', '--schedule', '*/30 * * * *', '--db', missing]]) {
      out = ''
      expect(await syncCommand(argv)).toBe(1)
      const e = JSON.parse(out).error
      expect(e.kind, argv.join(' ')).toBe('store_not_initialized')
      expect(e.hint, argv.join(' ')).toMatch(/qiyu store init/)
      expect(e.hint, argv.join(' ')).not.toMatch(/sync run/)
    }
  })

  it('run 后 status 能看到上次覆盖区间（resolved_range）+ 逐条缺口（gaps）', async () => {
    const fetchMock = vi.fn().mockImplementation(() => okC({ total: 0, tickets: [] }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      const before = Date.now()
      expect(await syncCommand(['run', 'tickets.search', '--db', dbPath(), '--since', '1d', '--quiet'])).toBe(0)
      out = ''
      expect(await syncCommand(['status', 'tickets.search', '--db', dbPath()])).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      // resolved_range 形态与 run 的 resolved_range 一致（+08:00 ISO 二元组）
      const rr = t.resolved_range as [string, string]
      expect(rr[0]).toMatch(/\+08:00$/)
      expect(rr[1]).toMatch(/\+08:00$/)
      expect(Date.parse(rr[0])).toBeGreaterThan(before - 86_400_000 - 5000)
      expect(Date.parse(rr[1])).toBeGreaterThanOrEqual(Date.parse(rr[0]))
      expect(t.gaps).toEqual([])
      expect(t.gaps_count).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('status 的 gaps 逐条输出 {range,reason,detail,recorded_at}，gaps_count 保留', async () => {
    const s = await fresh()
    await s.transaction(async (tx) => {
      await recordGap(tx, 'reports.overview', '100', '200', 'fetch_failed', '网络抖动', { now: () => 0 })
    })
    await s.close()
    expect(await syncCommand(['status', 'reports.overview', '--db', dbPath()])).toBe(0)
    const t = (data().tasks as Array<Record<string, unknown>>)[0]!
    const gaps = t.gaps as Array<Record<string, unknown>>
    expect(gaps.length).toBe(1)
    expect(gaps[0]!.range).toEqual(['100', '200'])
    expect(gaps[0]!.reason).toBe('fetch_failed')
    expect(gaps[0]!.detail).toBe('网络抖动')
    expect(gaps[0]!.recorded_at).toBe(new Date(0).toISOString())
    expect(t.gaps_count).toBe(1)
  })

  it('sync status 逐条输出全部缺口（无上限、无过滤）—— 截断指路的去处成立（CR recheck12 major 问句）',
    async () => {
      // 截断提示把被省略的标记缺口指到 `sync status` 的 gaps：必须确认那里一条不少、
      // detail 原样带 may_have_applied 文本（listGaps 的 SELECT 无 LIMIT，状态输出逐条
      // 进 tasks[].gaps）。7 条正是「超过 EVIDENCE_MAX=5」的形态。
      const s = await fresh()
      const note = '；本轮有请求已发出、可能已被服务端执行（may_have_applied）：重跑前先只读确认'
      await s.transaction(async (tx) => {
        for (let i = 0; i < 7; i++) {
          await recordGap(tx, 'sessions.export', String(i * 86_400_000), String((i + 1) * 86_400_000),
            'fetch_failed', `取数失败（窗口${i + 1}）${note}`, { now: () => i })
        }
      })
      await s.close()
      expect(await syncCommand(['status', 'sessions.export', '--db', dbPath()])).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const gaps = t.gaps as Array<Record<string, unknown>>
      expect(gaps.length, '无上限、无过滤：7 条全在').toBe(7)
      expect(t.gaps_count).toBe(7)
      expect(gaps.every((g) => String(g.detail).includes('may_have_applied')),
        'detail 原样透出，标记文本仍在').toBe(true)
    })

  it('失败重跑（markPending）不清掉上次覆盖区间（G2 保形回写）', async () => {
    const okFetch = vi.fn().mockImplementation(() => okC({ total: 0, tickets: [] }))
    vi.stubGlobal('fetch', okFetch)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'tickets.search', '--db', dbPath(), '--since', '1d', '--quiet'])).toBe(0)
      // 第二轮全败：markPending 翻 pending、releaseLock 清章 —— 区间必须原样保留
      vi.stubGlobal('fetch', vi.fn().mockImplementation(() => { throw new Error('fetch failed') }))
      out = ''
      expect(await syncCommand(['run', 'tickets.search', '--db', dbPath(), '--since', '1d', '--quiet'])).toBe(1)
      out = ''
      expect(await syncCommand(['status', 'tickets.search', '--db', dbPath()])).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.resolved_range).not.toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('修复批 2 · E 中-2/C-11：gap 区间与 resolved_range 同走上海 ISO', () => {
  it('sync run 的 gaps[].range 是 +08:00 ISO（不再是 epoch 毫秒字符串）', async () => {
    // ⚠️ 不用假时钟：http 层的退避重试是真实 setTimeout，冻结时钟下会挂住
    //（既有「全窗失败」用例同样走真实时钟）。
    const fetchMock = vi.fn().mockImplementation(() => { throw new Error('fetch failed') })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'tickets.search', '--db', dbPath(), '--since', '1d', '--quiet'])).toBe(1)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const gaps = t.gaps as Array<{ range: [string, string] }>
      expect(gaps.length).toBe(1)
      // 与 resolved_range 同形态（上海 +08:00 ISO）：同一字段族的两种值不再各写一套解析
      expect(gaps[0]!.range[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?\+08:00$/)
      expect(gaps[0]!.range[1]).toMatch(/\+08:00$/)
      const rr = t.resolved_range as [string, string]
      expect(rr[0]).toMatch(/\+08:00$/)
      expect(Date.parse(gaps[0]!.range[0])).toBeGreaterThan(Date.now() - 86_400_000 - 5000)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('区间语义与 notes（2026-11-10 审计）', () => {
  it('sync run 的 --db 重复出现 → 用法错误（Codex 2026-11-10 P2：本命令自解析 flag，不走 parseStoreFlags）', async () => {
    const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(), '--db', join(dir, 'b.db')])
    expect(code).toBe(2)
    expect(String(JSON.parse(out).error.message)).toMatch(/--db 重复出现/)
  })
  // 2026-11-14（历史审查 PR#4 / PR#71 复核）：`store` / `query` / `sync run` 三处都拒绝
  // 重复的取值参数，**而彼时** `sync status` 等走 `parseSubFlags` 的子命令静默覆盖前一个值 ——
  // 同一个输入在不同子命令上两种行为（Agent 会以为后给的那个生效）。
  // ✅ 该行为已修：`parseSubFlags` 现在对重复的取值参数抛错（`src/commands/sync.ts`），
  // 本用例钉住修后的行为（CodeRabbit 第八轮把这段历史描述误读成「现状」，故标注时态）。
  it('sync status 的 --db 重复出现 → 用法错误（与 store/query/run 同一判据）', async () => {
    const code = await syncCommand(['status', '--db', dbPath(), '--db', join(dir, 'b.db')])
    expect(code).toBe(2)
    expect(String(JSON.parse(out).error.message)).toMatch(/--db 重复出现/)
  })
  it('--since 与 --until 同一天（都解析到 0 点）→ usage，hint 说明半开区间与日期语义', { timeout: 120_000 }, async () => {
    await fresh().then((s) => s.close())
    const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(),
      '--since', '2026-09-01', '--until', '2026-09-01'])
    expect(code).toBe(2)
    const e = JSON.parse(out).error as Record<string, unknown>
    expect(e.kind).toBe('usage')
    expect(String(e.message)).toMatch(/不早于终点/)
    expect(String(e.hint)).toMatch(/半开区间/)
    expect(String(e.hint)).toMatch(/不包含当天/)
  })

  it('日对齐任务 + 非日界 --until → notes 明说末残段跳过、该日不会同步（不得只留 complete）', async () => {
    // 2026-11-09 审计：`--until 2026-10-15T12:30+08:00` 在报表任务上是 complete、gaps 为空，
    // 而 10/15 整天一行都没有 —— 必须用 notes 说清并给出真能用的写法。
    const CLOCK = Date.UTC(2026, 9, 20, 4, 0, 0)   // 上海 10/20 12:00
    vi.useFakeTimers({ now: CLOCK })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => okA([])))
    try {
      await fresh().then((s) => s.close())
      // 只拉一天：起点 10/15 0 点、终点 10/15 12:30 —— 末窗是半个自然日（首窗同理也是残段）
      const code = await syncCommand(['run', 'reports.overview', '--db', dbPath(),
        '--since', '2026-10-15', '--until', '2026-10-15T12:30:00+08:00'])
      expect([0, 1]).toContain(code)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const notes = t.notes as string[]
      expect(notes.some((n) => /不是上海日界/.test(n))).toBe(true)
      expect(notes.some((n) => /把 --until 写到次日/.test(n))).toBe(true)
      expect(err).toMatch(/不是上海日界/)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('声明末端上限的任务 + 目标日晚于上限 → 提示「等上限前移」，不得劝改 --until（Codex 2026-11-10）', async () => {
    // 上海 2026-10-20 12:00；order_performance 声明 windowEndClamp=shanghaiYesterday
    //（endTime 不能晚于 10/19 0:00）。要 10/19 这一天：它 ≥ 上限，改 --until 也拉不到。
    const CLOCK = Date.UTC(2026, 9, 20, 4, 0, 0)
    vi.useFakeTimers({ now: CLOCK })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => okC({
      orders: [], sum: { sellMoney: 0 }, total: 0,
    })))
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'reports.order_performance', '--db', dbPath(),
        '--since', '2026-10-17', '--until', '2026-10-19T12:30:00+08:00', '--quiet'])
      expect([0, 1]).toContain(code)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const notes = t.notes as string[]
      expect(notes.some((n) => /末端上限/.test(n))).toBe(true)
      expect(notes.some((n) => /等上限自然前移|上限自然前移/.test(n))).toBe(true)
      // 不得再给出「把 --until 写到次日 0 点」这种照做也无效的建议
      expect(notes.some((n) => /请把 --until 写到次日 0 点/.test(n))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('日对齐任务 + 日界 --until → 不产生该 note（反证：判据不是「给了 --until 就报」）', async () => {
    const CLOCK = Date.UTC(2026, 9, 20, 4, 0, 0)
    vi.useFakeTimers({ now: CLOCK })
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => okA([])))
    try {
      await fresh().then((s) => s.close())
      const code = await syncCommand(['run', 'reports.overview', '--db', dbPath(),
        '--since', '2026-10-15', '--until', '2026-10-16', '--quiet'])
      expect([0, 1]).toContain(code)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect((t.notes as string[]).some((n) => /不是上海日界/.test(n))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

describe('修复批 2 · B 中-5 命令层补口：请求区间早于接口下界 → 显式提示', () => {
  it('--until 早于接口可得下界 → tasks[].notes 与 stderr 都明说「区间不可得」', async () => {
    const CLOCK = Date.UTC(2026, 9, 14, 18, 0, 0)   // 2026-10-15T02:00+08:00
    vi.useFakeTimers({ now: CLOCK })
    const fetchMock = vi.fn().mockImplementation(() => okC({ total: 0, tickets: [] }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      // 40 天前的日期早于 tickets.search 的 31 天下界（windowStartFloorDays=31）
      const code = await syncCommand(['run', 'tickets.search', '--db', dbPath(),
        '--until', '2026-09-05'])
      expect([0, 1]).toContain(code)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      const notes = t.notes as string[]
      expect(notes.length).toBe(1)
      expect(notes[0]).toMatch(/早于该接口可得数据的最早边界/)
      expect(notes[0]).toMatch(/上游物理上给不出数据/)
      expect(err).toMatch(/提示：/)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('区间落在下界之内（--since 1d）→ notes 为空数组（不误报）', async () => {
    const fetchMock = vi.fn().mockImplementation(() => okC({ total: 0, tickets: [] }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await fresh().then((s) => s.close())
      expect(await syncCommand(['run', 'tickets.search', '--db', dbPath(), '--since', '1d', '--quiet'])).toBe(0)
      const t = (data().tasks as Array<Record<string, unknown>>)[0]!
      expect(t.notes).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('修复批 2 · D 高-1/F 中-2：sensitive 标注的运行时出口', () => {
  it('sync tasks 输出每任务的 sensitive_columns（payload 在列内、非敏感列不误入）', async () => {
    expect(await syncCommand(['tasks'])).toBe(0)
    const tasks = data().tasks as Array<Record<string, unknown>>
    const sessions = tasks.find((t) => t.id === 'sessions.export')!
    const cols = sessions.sensitive_columns as string[]
    // payload 是 PII 的完整副本 —— 必须与七个单列一起被标出（否则 E 按列脱敏整列绕过）
    expect(cols).toContain('payload')
    for (const name of ['userPhone', 'userName', 'userEmail', 'userAddress', 'fromIp',
      'userIpCity', 'userCrmInfo']) {
      expect(cols, name).toContain(name)
    }
    // 非敏感列不误入（不按名称模式泛化）
    expect(cols).not.toContain('staffId')
    expect(cols).not.toContain('session_id')

    const tickets = tasks.find((t) => t.id === 'tickets.search')!
    expect(tickets.sensitive_columns).toContain('payload')
    expect(tickets.sensitive_columns).toContain('crmUserPhone')
    expect(tickets.sensitive_columns).not.toContain('ticket_id')

    // 修复批 3：ticket.logs 的 payload 也是 PII 完整副本（ccList/toMailList/operatorId/正文）
    // —— 该任务的敏感列出口恰好是 ['payload']（键列不误入）
    const logs = tasks.find((t) => t.id === 'ticket.logs')!
    expect(logs.sensitive_columns).toEqual(['payload'])

    // 无 PII 的表 → 空数组（键恒在，形态稳定）
    const dim = tasks.find((t) => t.id === 'dim.staff')!
    expect(dim.sensitive_columns).toEqual([])
  })
})

describe('修复批 2 · B 低-1：init 失败也要 close store', () => {
  it('迁移失败 → 退出码 1 且 store 已关闭（连接与 instance 不泄漏）', async () => {
    const storeMod = await import('../../src/store/index.js')
    const schemaMod = await import('../../src/store/schema.js')
    const realOpen = storeMod.openStore
    const closeSpies: Array<ReturnType<typeof vi.fn>> = []
    const openSpy = vi.spyOn(storeMod, 'openStore').mockImplementation(async (cfg, mode) => {
      const s = await realOpen(cfg, mode)
      const orig = s.close.bind(s)          // 先抓原方法：直接包 s.close 会自递归
      const closeSpy = vi.fn(() => orig())
      ;(s as { close: () => Promise<void> }).close = closeSpy as unknown as () => Promise<void>
      closeSpies.push(closeSpy)
      return s
    })
    // 注入一个必失败的迁移版本（99，不与真实清单撞号）——openStore 成功、init 抛错。
    const realMigrations = schemaMod.MIGRATIONS
    const migSpy = vi.spyOn(schemaMod, 'MIGRATIONS', 'get').mockReturnValue(
      [...realMigrations, { version: 99, up: async () => { throw new Error('注入的迁移失败') } }] as never)
    try {
      const code = await syncCommand(['run', 'dim.staff', '--db', dbPath(), '--quiet'])
      expect(code).toBe(1)
      expect(closeSpies.length).toBe(1)
      expect(closeSpies[0]).toHaveBeenCalledTimes(1)
    } finally {
      migSpy.mockRestore()
      openSpy.mockRestore()
    }
  })
})
