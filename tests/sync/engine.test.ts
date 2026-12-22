// tests/sync/engine.test.ts
// D-T5：引擎核心 —— 窗口循环/配对核对/同事务落库（三条红线钉死）。
// fetch/write 全 mock（write 走真库 upsert/delete），不碰网络。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { runTask } from '../../src/sync/engine.js'
import { listGaps, listWatermarks, readWatermark } from '../../src/sync/state.js'
import { RateGate } from '../../src/sync/rate-gate.js'
import { shanghaiDayStart, shanghaiDayIso } from '../../src/sync/day.js'
import type { SyncTask, RunCtx } from '../../src/sync/types.js'
import type { Store, StoreConfig } from '../../src/store/types.js'

// L1 对冲：真库冷启动偶发慢（同 tests/store/duckdb.test.ts）。
vi.setConfig({ testTimeout: 15_000 })

const DAY = 86_400_000

let dir = ''
let cfg: StoreConfig
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-engine-'))
  cfg = { backend: 'duckdb', path: join(dir, 'q.db'), readOnlyRetryMs: 30000, batchSize: 1000 }
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** 真库夹具：rw 模式打开并 init（迁移跑满）。 */
async function fresh(): Promise<Store> {
  const s = await createDuckDbStore(cfg, 'rw')
  await s.init()
  return s
}

/** 造 store 后的运行上下文（gate 假时钟恒 0；默认小范围避免全历史 600+ 窗）。 */
function ctx(store: Store, over: Partial<RunCtx> = {}): RunCtx {
  return {
    store,
    credentials: { appKey: 'test-key', appSecret: 'test-secret' },
    gate: new RateGate(store, () => 0),
    clock: () => 1_700_000_000_000,
    rangeOverride: over.rangeOverride ?? { start: 0, end: DAY },
    ...over,
  }
}

/** 窗口型假任务：fetch 默认返回预置 rows。 */
function fakeTask(over: Partial<SyncTask> = {}): SyncTask {
  const rows: Record<string, unknown>[] = []
  return {
    id: 'reports.overview', table: 'tags', kind: 'windowed',
    maxWindowDays: 31, overlapDays: 0, primaryKey: ['id'],
    watermark: { field: 'stat_date', initial: null },
    fetch: async () => ({ rows, apiCount: rows.length }),
    write: { kind: 'upsertRows' },
    ...over,
  }
}

/**
 * 事务级故障注入：只在 [failFrom, failFrom+span) 号事务上抛 store_locked
 * （带 store 层同款文案与 hint）。用于把「写完之后清锁/补记」这一步打断，
 * 逼出「半写状态」的真实后果。
 */
function lockSpan(store: Store, failFrom: number, span = Number.POSITIVE_INFINITY): () => void {
  const realTx = store.transaction.bind(store)
  let calls = 0
  const patched = store as unknown as { transaction: unknown }
  patched.transaction = (fn: Parameters<typeof store.transaction>[0]): Promise<unknown> => {
    calls++
    if (calls >= failFrom && calls < failFrom + span) {
      throw Object.assign(new Error('数据库被其他进程占用：撞锁注入'), {
        kind: 'store_locked', retryable: true, hint: '请等它退出后重试',
      })
    }
    return realTx(fn)
  }
  return () => { patched.transaction = realTx }
}

/** 前 pass 次放行、之后一直撞锁。 */
const lockAfter = (store: Store, pass: number): (() => void) => lockSpan(store, pass + 1)

describe('红线 3：水位与数据同事务', () => {
  it('落库失败 → gap 记录、水位不推进（同事务回滚钉死）', async () => {
    const store = await fresh()
    // tags 表主键 id、列集 id/name/color：行缺列 → upsert 抛 usage → 事务回滚。
    const bad = fakeTask({ table: 'tags', fetch: async () => ({ rows: [{ id: 'x' }], apiCount: 1 }) })
    const r = await runTask(bad, ctx(store))
    expect(r.status).toBe('partial')
    expect((await listGaps(store, bad.id)).length).toBe(1)
    expect((await readWatermark(store, bad.id)).watermark).toBeNull()
    await store.close()
  })

  it('窗口成功 → 水位推进到窗口终点、gap 清除、行落库', async () => {
    const store = await fresh()
    const t = fakeTask({
      fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
    })
    const r = await runTask(t, ctx(store))
    expect(r.status).toBe('complete')
    expect(await store.count('tags')).toBe(1)
    expect((await readWatermark(store, t.id)).watermark).not.toBeNull()
    await store.close()
  })
})

describe('落库时同名对象不是基表（view 等）', () => {
  // 2026-11-15（PR #78 收尾自查）：`sync run` 写同名 view 时，DuckDB 的原文只有
  // `Catalog Error: tags is not an table`，gap detail 曾只包成「落库失败（底层：…）」——
  // 不点名「不是基表」，也没有与 `sync verify` 的 `not_base_table` / `query --table` /
  // `stats fields` 同款的恢复动作。Agent 据此只会反复重跑 sync run。
  it('write_failed 的 detail 点名「不是基表」并给出重建恢复动作', async () => {
    const store = await fresh()
    // 把声明表 tags 换成同名的空 view（底表已删，view 本体仍可被解析）
    // —— upsert 走到 `INSERT INTO tags` 时 DuckDB 报 `is not an table`。
    await store.query('DROP TABLE "tags"')
    await store.query('CREATE VIEW "tags" AS SELECT CAST(1 AS VARCHAR) AS id, CAST(2 AS VARCHAR) AS name, CAST(3 AS VARCHAR) AS color WHERE 1 = 0')
    const task = fakeTask({
      table: 'tags',
      fetch: async () => ({ rows: [{ id: 'x', name: 'n', color: 'c' }], apiCount: 1 }),
    })
    const r = await runTask(task, ctx(store))
    expect(r.status).toBe('partial')
    const gaps = await listGaps(store, task.id)
    expect(gaps.length).toBe(1)
    expect(gaps[0].reason).toBe('write_failed')
    const detail = String(gaps[0].detail)
    expect(detail, '要点名「不是基表」而不是只透 DuckDB 原文').toMatch(/不是基表/)
    expect(detail, '不得把 view 定义里的对象名当成故障点').not.toMatch(/is not an table/)
    expect(detail, '恢复动作：备份 + 新路径 store init + sync run').toMatch(/store init/)
    expect(detail).toMatch(/sync run/)
    expect(detail).toMatch(/备份/)
    // Claude recheck28 P2-2：本用例没给 storeLocation（拿不到库形态）→ 措辞必须是
    // 「两种都点名」的中立形态，不能写死「先备份旧库文件」（对连接串不成立），
    // 且必须先给人工处理该对象这条首选（与迁移层同一族）。
    expect(detail).toContain('请先人工处理该对象（改名或删除）')
    expect(detail).toContain('（文件后端换新文件、服务端库换新库或连接串；切换前先备份原库）')
    expect(detail).not.toContain('先备份旧库文件')
    await store.close()
  })

  it('storeLocation 是连接串时，恢复动作说「在服务端新建一个空库」而不是备份文件（Claude recheck28 P2-2）', async () => {
    const store = await fresh()
    await store.query('DROP TABLE "tags"')
    await store.query('CREATE VIEW "tags" AS SELECT CAST(1 AS VARCHAR) AS id, CAST(2 AS VARCHAR) AS name, CAST(3 AS VARCHAR) AS color WHERE 1 = 0')
    const task = fakeTask({
      table: 'tags',
      fetch: async () => ({ rows: [{ id: 'x', name: 'n', color: 'c' }], apiCount: 1 }),
    })
    await runTask(task, ctx(store, {
      storeLocation: { db: 'mysql://qiyu-fake@127.0.0.1:1/db', profileFlag: 'alpha', backendFlag: 'mysql' },
    }))
    const detail = String((await listGaps(store, task.id))[0].detail)
    expect(detail).toContain('在服务端新建一个空库，再把 --db 换成新库的连接串跑')
    expect(detail).toContain("store init --db '<新连接串>' --profile alpha --backend mysql")
    expect(detail).toContain('把 <新连接串> 整段替换成新连接串')
    expect(detail, '连接串库不得拿到文件型措辞').not.toContain('库文件')
    expect(detail, 'MySQL 没有 search_path 这层可选范围').not.toContain('search_path')
    await store.close()
  })

  it('带 storeLocation 时恢复动作复现本次 --db（裸命令会去操作默认库）', async () => {
    const store = await fresh()
    await store.query('DROP TABLE "tags"')
    await store.query('CREATE VIEW "tags" AS SELECT CAST(1 AS VARCHAR) AS id, CAST(2 AS VARCHAR) AS name, CAST(3 AS VARCHAR) AS color WHERE 1 = 0')
    const task = fakeTask({
      table: 'tags',
      fetch: async () => ({ rows: [{ id: 'x', name: 'n', color: 'c' }], apiCount: 1 }),
    })
    await runTask(task, ctx(store, { storeLocation: { db: cfg.path, profileFlag: 'alpha' } }))
    const detail = String((await listGaps(store, task.id))[0].detail)
    // --db 按契约是 `<新路径>` 占位符（旧库要留着备份，不能指回它）；本次的档名必须复现
    //（同一份 config 下不同档的 options/robots 不同，裸 sync run 会拉错数据集）
    expect(detail, 'store init 必须带本次的档名').toContain("store init --db '<新路径>' --profile alpha")
    expect(detail, 'sync run 必须带本次的档名').toContain("sync run --db '<新路径>' --profile alpha")
    expect(detail, '不得指回出问题的库').not.toContain(`--db ${cfg.path}`)
    expect(detail, '占位符必须附带替换契约').toContain('<新路径>')
    await store.close()
  })
})

describe('快照型任务的 write_failed 同口径', () => {
  it('快照写同名 view → detail 同样点名「不是基表」并给出重建动作（第二处出口）', async () => {
    const store = await fresh()
    await store.query('DROP TABLE "tags"')
    await store.query('CREATE VIEW "tags" AS SELECT CAST(1 AS VARCHAR) AS id, CAST(2 AS VARCHAR) AS name, CAST(3 AS VARCHAR) AS color WHERE 1 = 0')
    const task = fakeTask({
      kind: 'snapshot',
      fetch: async () => ({ rows: [{ id: 'x', name: 'n', color: 'c' }], apiCount: 1 }),
    })
    const r = await runTask(task, ctx(store, { storeLocation: { db: cfg.path } }))
    expect(r.status).toBe('failed')
    const detail = String((await listGaps(store, task.id))[0].detail)
    expect(detail, '快照路径丢了成因点名').toMatch(/不是基表/)
    expect(detail).not.toMatch(/is not an table/)
    expect(detail).toMatch(/store init/)
    await store.close()
  })
})

describe('红线 2：配对核对', () => {
  it('fetched ≠ written（enrich 淘汰行）→ count_mismatch gap + partial', async () => {
    const store = await fresh()
    const t = fakeTask({
      enrich: (row) => (row.id === 'skip' ? null : row),
      fetch: async () => ({
        rows: [{ id: 'a', name: 'A', color: '#111111' }, { id: 'skip', name: 'S', color: '#222222' }],
        apiCount: 2,
      }),
    })
    const r = await runTask(t, ctx(store))
    expect(r.rows).toEqual({ fetched: 2, written: 1 })
    expect(r.gaps.some((g) => g.reason === 'count_mismatch')).toBe(true)
    expect(r.status).toBe('partial')
    // gap 落库（sync_gaps 可查）
    expect((await listGaps(store, t.id)).some((g) => g.reason === 'count_mismatch')).toBe(true)
    await store.close()
  })

  it('fetched == written → 无 count_mismatch、complete', async () => {
    const store = await fresh()
    const t = fakeTask({
      fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
    })
    const r = await runTask(t, ctx(store))
    expect(r.status).toBe('complete')
    expect(r.gaps).toEqual([])
    await store.close()
  })

  // 自查（2026-11-04）：`sync tasks` 的 maxWindowDays 图例一度写成「撞上游 14501 时
  // 也按它判断是不是切宽了」—— 引擎里没有这段逻辑，14501 走的是与普通取数失败同一条
  // `fetch_failed` gap 路径（`withRetries` 后仍抛 → catch → failed++）。图例已改为
  // 如实描述；本用例钉住这个行为，图例将来若再声称「自动重切」就会与它矛盾。
  it('上游 14501（窗口过宽）不会自动重切：记 fetch_failed gap、该窗失败，其余窗照跑', async () => {
    const store = await fresh()
    let calls = 0
    const err = Object.assign(new Error('14501 endTime is invalid'), {
      code: 'window_too_large', kind: 'window_too_large', retryable: false,
    })
    const t = fakeTask({
      maxWindowDays: 1, // 2 天区间 → 2 个 1 天窗
      fetch: async () => {
        calls++
        if (calls === 1) throw err
        return { rows: [{ id: 'ok', name: 'O', color: '#444444' }], apiCount: 1 }
      },
    })
    // 两个窗：首窗 14501、次窗成功。
    const r = await runTask(t, ctx(store, { rangeOverride: { start: 0, end: 2 * DAY } }))
    expect(r.windows.total).toBe(2)
    expect(r.windows.failed).toBe(1)
    expect(r.windows.succeeded).toBe(1)
    expect(r.gaps.filter((g) => g.reason === 'fetch_failed').length).toBe(1)
    // fetch_failed 窗没有「应写行数」→ 不计入 written（图例里这句话的出处）。
    expect(r.rows, 'fetch_failed 失败窗不得把行计入 written').toEqual({ fetched: 1, written: 1 })
    // 关键是这一条：没有任何「重切/降宽」的行为痕迹——fetch 恰好多调一次而已。
    expect(r.status).toBe('partial')
    await store.close()
  })
})

describe('假空重试（spec 5.2）', () => {
  it('首次空、重试出全量 → 数据落库、fetch 调用 2 次', async () => {
    const store = await fresh()
    let calls = 0
    const t = fakeTask({
      fetch: async () => {
        calls++
        return calls === 1
          ? { rows: [], apiCount: 0 }
          : { rows: [{ id: 'd1', name: 'D', color: '#333333' }], apiCount: 1 }
      },
    })
    const r = await runTask(t, ctx(store))
    expect(calls).toBe(2)
    expect(r.rows.written).toBe(1)
    expect(r.status).toBe('complete')
    await store.close()
  })

  it('两次都空 → 判空推进（空数据 ≠ 未同步），仅 2 次调用', async () => {
    const store = await fresh()
    let calls = 0
    const t = fakeTask({ fetch: async () => { calls++; return { rows: [], apiCount: 0 } } })
    const r = await runTask(t, ctx(store))
    expect(calls).toBe(2)
    expect(r.status).toBe('complete')
    expect((await readWatermark(store, t.id)).rangeStatus).toBe('complete')
    await store.close()
  })
})

describe('断点续跑（水位语义）', () => {
  /** 无 rangeOverride 的 ctx（水位续跑路径；B 中-5 后显式区间不再被水位抬升）。 */
  // clock 收窄到 14d：缺省路径的 end = clock 当前 —— 用真实纪元会切出 2800+ 窗。
  function ctxNoOverride(store: Store, over: Partial<RunCtx> = {}): RunCtx {
    const c = ctx(store, { clock: () => 14 * DAY, ...over })
    delete c.rangeOverride
    return c
  }

  it('已 complete 的任务重跑：从水位续跑，已覆盖窗口不重拉', async () => {
    const store = await fresh()
    const fetched: number[] = []
    const t = fakeTask({
      maxWindowDays: 7,
      fetch: async (w) => {
        fetched.push(w.start)
        return { rows: [{ id: `w${w.start}`, name: 'A', color: '#444444' }], apiCount: 1 }
      },
    })
    // 第一次：缺省路径（水位为空 → 从 0 起到 clock 当前）→ 2 窗全拉
    const r1 = await runTask(t, ctxNoOverride(store))
    expect(r1.windows.total).toBe(2)
    expect(fetched.length).toBe(2)
    // 第二次：水位已到 clock 当前（窗 2 末）→ 空跑 complete，未新增 fetch
    const r2 = await runTask(t, ctxNoOverride(store))
    expect(fetched.length).toBe(2) // 未新增 fetch
    expect(r2.windows.total).toBe(0)
    expect(r2.status).toBe('complete')
    await store.close()
  })

  it('续跑范围从水位起（watermark+1 → range.start）', async () => {
    const store = await fresh()
    // 预置水位在 5d（前一轮推进过）；clock 冻结在 14d → 续跑区间 [5d+1, 14d]
    await store.transaction(async (tx) => {
      const { advanceWatermark } = await import('../../src/sync/state.js')
      await advanceWatermark(tx, 'reports.overview', new Date(5 * DAY).toISOString(),
        { start: 0, end: 5 * DAY }, new Date().toISOString())
    })
    const fetched: number[] = []
    const t = fakeTask({
      maxWindowDays: 7,
      fetch: async (w) => {
        fetched.push(w.start)
        return { rows: [{ id: `w${w.start}`, name: 'A', color: '#555555' }], apiCount: 1 }
      },
    })
    const r = await runTask(t, ctxNoOverride(store))
    // 窗口从水位 +1ms 起（watermark+1 续跑语义），不重拉 [0,5d]
    expect(fetched[0]).toBe(5 * DAY + 1)
    expect(r.resolvedRange.start).toBe(5 * DAY + 1)
    await store.close()
  })

  it('B 中-5：显式 rangeOverride 优先于水位 —— --since 的回补区间不被水位抬升缩成一窗', async () => {
    const store = await fresh()
    await store.transaction(async (tx) => {
      const { advanceWatermark } = await import('../../src/sync/state.js')
      await advanceWatermark(tx, 'reports.overview', new Date(5 * DAY).toISOString(),
        { start: 0, end: 5 * DAY }, new Date().toISOString())
    })
    const fetchedStarts: number[] = []
    const t = fakeTask({
      maxWindowDays: 7,
      fetch: async (w) => {
        if (!fetchedStarts.includes(w.start)) fetchedStarts.push(w.start)
        return { rows: [{ id: `w${w.start}`, name: 'A', color: '#555555' }], apiCount: 1 }
      },
    })
    // --since 语义：把 [0, 14d) 回补一遍 —— 即使水位已到 5d 也从 0 重拉（回补不被静默缩窄）
    const r = await runTask(t, { ...ctx(store), rangeOverride: { start: 0, end: 14 * DAY } })
    expect(r.windows.total).toBe(2)
    expect(fetchedStarts).toEqual([0, 7 * DAY])
    await store.close()
  })
})

describe('窗口切分与包含窗跳过', () => {
  it('63 天/31 天窗/1 天重叠 → 引擎跳过被前一窗完全覆盖的补窗（[62,63]⊂[60,63]）', async () => {
    const store = await fresh()
    const fetched: { start: number; end: number }[] = []
    const t = fakeTask({
      maxWindowDays: 31, overlapDays: 1,
      fetch: async (w) => {
        // 只在每窗首次调用时记录（假空重试会二次调用同一窗）
        if (!fetched.some((x) => x.start === w.start)) fetched.push({ start: w.start, end: w.end })
        return { rows: [], apiCount: 0 }
      },
    })
    const r = await runTask(t, { ...ctx(store), rangeOverride: { start: 0, end: 63 * DAY } })
    // sliceByMaxWindow 产出 4 窗（[0,31],[30,61],[60,63],[62,63]）；引擎合并第 4 窗
    expect(fetched).toEqual([
      { start: 0, end: 31 * DAY },
      { start: 30 * DAY, end: 61 * DAY },
      { start: 60 * DAY, end: 63 * DAY },
    ])
    // 2026-11-09 审计：被重叠区合并的窗此前从所有计数里消失（total=3 看起来就是切出的
    // 全部 4 窗里的 3 —— 少的那一个无从得知）。现在单独披露为 contained（不计入 total）；
    // 且只有**覆盖窗成功**才算 contained（Codex 2026-11-10 第三轮 P2）——这里三窗全成功。
    expect(r.windows.total).toBe(3)
    expect(r.windows.contained).toBe(1)
    expect(r.windows.skipped).toBe(0)   // 合并不是跳过：数据已被前一窗覆盖
    await store.close()
  })

  it('windowMs <= 0（maxWindowDays 非法）→ throw（T2 低-1 防御接线）', async () => {
    const store = await fresh()
    const t = fakeTask({ maxWindowDays: 0 })
    await expect(runTask(t, { ...ctx(store), rangeOverride: { start: 0, end: DAY } }))
      .rejects.toThrow()
    await store.close()
  })
})

describe('单窗失败隔离', () => {
  it('某窗 fetch 抛错 → 该窗记 gap、其余窗口继续（partial）', async () => {
    const store = await fresh()
    const t = fakeTask({
      maxWindowDays: 7,
      fetch: async (w) => {
        if (w.start === 0) throw new Error('上游 500')
        return { rows: [{ id: `w${w.start}`, name: 'A', color: '#666666' }], apiCount: 1 }
      },
    })
    const r = await runTask(t, { ...ctx(store), rangeOverride: { start: 0, end: 14 * DAY } })
    expect(r.windows).toEqual({ total: 2, succeeded: 1, failed: 1, skipped: 0 })
    expect(r.status).toBe('partial')
    expect(r.gaps.length).toBe(1)
    expect((await listGaps(store, t.id)).length).toBe(1)
    await store.close()
  })
})

describe('deleteRangeInsert 写策略', () => {
  it('按范围删旧插新：同范围旧行被清除（陈旧行不残留）', async () => {
    const store = await fresh()
    // tags 表无范围语义，deleteRangeInsert 的测试用 id 作范围列：预置同范围旧行
    const t = fakeTask({
      write: { kind: 'deleteRangeInsert', rangeColumns: ['id'] },
      fetch: async () => ({ rows: [{ id: '9', name: '新', color: '#777777' }], apiCount: 1 }),
    })
    // 预置旧行（同范围键 9 与将被保留的 8）
    await store.upsert('tags', [
      { id: '9', name: '旧', color: '#888888' },
      { id: '8', name: '旁', color: '#999999' },
    ])
    const r = await runTask(t, ctx(store))
    expect(r.rows.written).toBe(1)
    const rows = await store.query('SELECT id, name FROM tags ORDER BY id')
    expect(rows.rows).toEqual([
      { id: '8', name: '旁' },
      { id: '9', name: '新' },
    ])
    await store.close()
  })

  it('修复批 4 #11：天对齐删除上界 = dayOf(end−1ms)（半开窗口不多删下一天）', async () => {
    const store = await fresh()
    // 窗口 [D, D+DAY) 恰在日界上（--until 指定日期 / windowEndClamp 都会产生）。
    // 删除上界若取 dayOf(end) = D+1 → 会把 D+1 日的行一起删掉（而本窗不重拉 D+1）。
    const d0 = shanghaiDayStart(1_700_000_000_000)
    // 用真实报表表（daily_overview 有 stat_date 列），形态与报表任务一致
    const t = fakeTask({
      table: 'daily_overview',
      primaryKey: ['stat_date'],
      write: { kind: 'deleteRangeInsert', rangeColumns: ['stat_date'], rangeAlign: 'shanghaiDay' },
      fetch: async () => ({
        rows: [{ stat_date: shanghaiDayIso(d0), payload: '{"v":1}', synchronized_at: null }],
        apiCount: 1,
      }),
    })
    // 预置：本日（D，应被删后重写）、次日（D+1，本窗范围外，必须保留）
    await store.upsert('daily_overview', [
      { stat_date: shanghaiDayIso(d0), payload: '{"v":0}', synchronized_at: null },
      { stat_date: shanghaiDayIso(d0 + DAY), payload: '{"next":1}', synchronized_at: null },
    ])
    const r = await runTask(t, { ...ctx(store), rangeOverride: { start: d0, end: d0 + DAY } })
    expect(r.rows.written).toBe(1)
    const rows = await store.query('SELECT stat_date, payload FROM daily_overview ORDER BY stat_date')
    // D 日旧行被删（重写为新行）、D+1 日行仍在 —— 半开窗口 [D, D+1) 的删除边界
    expect(rows.rows).toEqual([
      { stat_date: shanghaiDayIso(d0), payload: '{"v":1}' },
      { stat_date: shanghaiDayIso(d0 + DAY), payload: '{"next":1}' },
    ])
    await store.close()
  })

  it('修复批 4 #11：resolved_range 末端 = 水位（不是删除上界；两者刻意不同）', async () => {
    const store = await fresh()
    const d0 = shanghaiDayStart(1_700_000_000_000)
    const t = fakeTask({
      table: 'daily_overview',
      primaryKey: ['stat_date'],
      write: { kind: 'deleteRangeInsert', rangeColumns: ['stat_date'], rangeAlign: 'shanghaiDay' },
      fetch: async () => ({
        rows: [{ stat_date: shanghaiDayIso(d0), payload: '{"v":1}', synchronized_at: null }],
        apiCount: 1,
      }),
    })
    const r = await runTask(t, { ...ctx(store), rangeOverride: { start: d0, end: d0 + DAY } })
    // 末端是「上次成功推进到的时刻」= 本窗 end（水位），而不是删除边界 dayOf(end−1)
    expect(r.resolvedRange.end).toBe(d0 + DAY)
    const st = await readWatermark(store, t.id)
    expect(st.watermark).toBe(new Date(d0 + DAY).toISOString())
    expect(st.resolvedRangeEnd).toBe(String(d0 + DAY))
    await store.close()
  })
})

describe('限频闸门接线（中-2：慢不是错 + 失败窗不越过水位）', () => {
  it('①gate 冷却 → 按 retryAfter 等待后重试本窗：无 gap、窗口 complete（慢不是错）', async () => {
    const store = await fresh()
    let now = 0
    const gate = new RateGate(store, () => now)
    await gate.penalize('reports.overview', 60)   // 冷却至 now + 60s
    let fetched = 0
    const waits: number[] = []
    const t = fakeTask({ fetch: async () => {
      fetched++
      return { rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }
    } })
    const r = await runTask(t, ctx(store, {
      gate, clock: () => now,
      // 注入 sleep = 推进注入时钟（gate 读同一时钟）：等待一次后冷却到期 → 重试成功
      sleep: async (ms) => { waits.push(ms); now += ms },
    }))
    expect(waits).toEqual([60_000])     // 精确等待 retryAfter 一次
    expect(fetched).toBe(1)             // 等待后真的拉取了
    expect(r.status).toBe('complete')
    expect(r.gaps).toEqual([])
    expect(r.windows).toEqual({ total: 1, succeeded: 1, failed: 0, skipped: 0 })
    await store.close()
  })

  it('冷却持续未到点（等待不推进时钟）→ 有界 3 次等待重试后记 gap、不 fetch', async () => {
    const store = await fresh()
    const gate = new RateGate(store, () => 0)   // 时钟冻结 → 冷却永不到期
    await gate.penalize('reports.overview', 60)
    let fetched = 0
    const waits: number[] = []
    const t = fakeTask({ fetch: async () => { fetched++; return { rows: [], apiCount: 0 } } })
    const r = await runTask(t, ctx(store, {
      gate, sleep: async (ms) => { waits.push(ms) },
    }))
    expect(waits).toEqual([60_000, 60_000, 60_000])   // 有界：恰好 3 次等待重试
    expect(fetched).toBe(0)                           // 不碰网络
    expect(r.status).toBe('partial')
    expect(r.gaps.map((g) => g.reason)).toEqual(['rate_limit_local'])
    await store.close()
  })

  it('②窗 2 失败 → 水位停在窗 1 末（不是窗 3 末）；后续成功窗不越过失败窗，续跑回补', async () => {
    const store = await fresh()
    const fetchedStarts: number[] = []
    const t = fakeTask({
      maxWindowDays: 7,
      fetch: async (w) => {
        if (!fetchedStarts.includes(w.start)) fetchedStarts.push(w.start)
        if (w.start === 7 * DAY) throw new Error('窗 2 上游 500')
        return { rows: [{ id: `w${w.start}`, name: 'A', color: '#666666' }], apiCount: 1 }
      },
    })
    const r = await runTask(t, { ...ctx(store), rangeOverride: { start: 0, end: 21 * DAY } })
    expect(r.windows).toEqual({ total: 3, succeeded: 2, failed: 1, skipped: 0 })
    expect(r.status).toBe('partial')
    // 水位 = 最后一个连续成功窗的 end（窗 1），窗 3 成功也不越过失败窗推到窗 3 末
    expect((await readWatermark(store, t.id)).watermark)
      .toBe(new Date(7 * DAY).toISOString())
    // 窗 3 的数据仍然落库（失败窗隔离不丢后续窗数据）
    expect(await store.count('tags')).toBe(2)
    // 增量续跑从水位 +1 起 → 失败窗（[7d,14d]）被回补，gap 不再被永久越过
    const c2 = ctx(store, { rangeOverride: { start: 0, end: 21 * DAY }, clock: () => 21 * DAY })
    delete c2.rangeOverride
    const r2 = await runTask(t, c2)
    expect(fetchedStarts).toContain(7 * DAY + 1)
    expect(r2.status).toBe('complete')
    await store.close()
  })

  it('修复批 4 #2：断链后 resolved_range 末端 == 水位（不越过失败窗）', async () => {
    const store = await fresh()
    const t = fakeTask({
      maxWindowDays: 7,
      fetch: async (w) => {
        if (w.start === 7 * DAY) throw new Error('窗 2 上游 500')
        return { rows: [{ id: `w${w.start}`, name: 'A', color: '#666666' }], apiCount: 1 }
      },
    })
    const r = await runTask(t, { ...ctx(store), rangeOverride: { start: 0, end: 21 * DAY } })
    expect(r.status).toBe('partial')
    expect(r.windows).toEqual({ total: 3, succeeded: 2, failed: 1, skipped: 0 })
    // resolved_range 末端 = 连续成功末端（窗 1 末），与水位一致 —— 不谎报覆盖到本窗末
    expect(r.resolvedRange.end).toBe(7 * DAY)
    expect((await readWatermark(store, t.id)).watermark).toBe(new Date(r.resolvedRange.end).toISOString())
    // 未断链路径（全窗成功）→ 末端 = 请求末（不回归）
    const ok = fakeTask({
      maxWindowDays: 7,
      fetch: async (w) => ({ rows: [{ id: `w${w.start}`, name: 'A', color: '#666666' }], apiCount: 1 }),
    })
    const r2 = await runTask(ok, { ...ctx(store), rangeOverride: { start: 0, end: 21 * DAY } })
    expect(r2.status).toBe('complete')
    expect(r2.resolvedRange.end).toBe(21 * DAY)
    await store.close()
  })
})

describe('失败窗有界重试（B 中-3）', () => {
  it('fetch 失败 → 固定间隔重试 2 次后成功：无 gap、窗口 complete', async () => {
    const store = await fresh()
    const waits: number[] = []
    let calls = 0
    const t = fakeTask({
      fetch: async () => {
        calls++
        // retryable=true 是「值得重试的瞬时失败」的显式标记（isTransient 判据）；
        // 无标记的普通错误（参数/形态漂移）不重试 —— 见下一用例。
        if (calls <= 2) throw Object.assign(new Error('上游抖动'), { retryable: true })
        return { rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }
      },
    })
    const r = await runTask(t, ctx(store, { sleep: async (ms) => { waits.push(ms) } }))
    expect(r.status).toBe('complete')
    expect(r.gaps).toEqual([])
    expect(calls).toBe(3)               // 初次 + 2 次重试
    expect(waits).toEqual([500, 500])   // 固定间隔（注入 clock 冻结也不死循环）
    await store.close()
  })

  it('重试预算耗尽 → 记 gap（fetch_failed）、partial；kind=network 不重复烧预算（core 已自带重试）', async () => {
    const store = await fresh()
    const waits: number[] = []
    let calls = 0
    const t = fakeTask({
      fetch: async () => {
        calls++
        throw Object.assign(new Error('fetch failed'), { kind: 'network' })
      },
    })
    const r = await runTask(t, ctx(store, { sleep: async (ms) => { waits.push(ms) } }))
    expect(r.status).toBe('partial')
    expect(r.gaps.map((g) => g.reason)).toEqual(['fetch_failed'])
    expect(calls).toBe(1)     // 网络类不进引擎重试预算（http.call 已退避重试 2 次）
    expect(waits).toEqual([])
    await store.close()
  })

  it('fetch 抛出的拒绝值连文本都转不出 → 仍按 fetch_failed 记 gap，转换异常不得顶掉本次运行', async () => {
    // 同类缺陷的引擎侧（CR 第五十四轮 store 修的同一个形态）：`e instanceof Error ? e.message
    // : String(e)` 在 `Object.create(null)` 上会抛 TypeError —— 错误路径的转换自己成了新的
    // 主失败，本次运行连 partial 都报不出来。引擎的五处转文本必须与 store 同口径。
    const store = await fresh()
    try {
      const t = fakeTask({ fetch: async () => { throw Object.create(null) } })
      const r = await runTask(t, ctx(store, { sleep: async () => {} }))
      expect(r.status).toBe('partial')
      expect(r.gaps.map((g) => g.reason)).toEqual(['fetch_failed'])
      expect(r.gaps[0]!.detail, '失败说明要有占位文本，而不是抛出去').toMatch(/无法转成文本/)
    } finally {
      await store.close()
    }
  })

  it('限频（kind=rate_limit）也不进引擎重试预算（callPaced 自己的等待预算管冷却）', async () => {
    const store = await fresh()
    let calls = 0
    const t = fakeTask({
      fetch: async () => {
        calls++
        throw Object.assign(new Error('限流'), { kind: 'rate_limit', code: '14009' })
      },
    })
    const r = await runTask(t, ctx(store, { sleep: async () => {} }))
    expect(r.status).toBe('partial')
    expect(calls).toBe(1)
    expect(r.gaps.map((g) => g.reason)).toEqual(['fetch_failed'])
    await store.close()
  })

  // audit4 P1（引擎侧）：`isTransient` 对 `retryable:true` 的 internal（14500）原本直接
  // 放行，引擎包裹的整窗重放（fetchWithFakeEmptyRetry）会把包含 export.session create
  // 的流水线整段再跑一遍。带 `mayHaveApplied: true` 的失败必须一次都不重试；标记也不能
  // 停在引擎内部 —— 单窗失败**不上抛**（runTask 记 gap 后继续），运行层唯一的通道是 gap，
  // 所以结构化位（GapInfo.mayHaveApplied）与 detail 文本都要带上它。
  it('执行标记（mayHaveApplied）终止引擎重试：internal/14500 只发一次（audit4 P1）', async () => {
    const store = await fresh()
    let calls = 0
    const t = fakeTask({
      fetch: async () => {
        calls++
        throw Object.assign(new Error('系统繁忙'), {
          code: '14500', kind: 'internal', retryable: true, mayHaveApplied: true,
        })
      },
    })
    const r = await runTask(t, ctx(store, { sleep: async () => {} }))
    expect(r.status).toBe('partial')
    expect(calls, '标记优先于 retryable 判据：绝不第二次执行（可能建出第二个导出任务）').toBe(1)
    expect(r.gaps.map((g) => g.reason)).toEqual(['fetch_failed'])
    // 运行层通道：结构化位 + detail 文本（sync_gaps 无此列，跨命令只剩文本）
    expect(r.gaps[0]).toMatchObject({ mayHaveApplied: true })
    expect(r.gaps[0]!.detail, 'gap 正文必须把「可能已执行」写在明处').toContain('may_have_applied')
    expect(r.gaps[0]!.detail).toContain('可能已被服务端执行')
    // 落库的 detail 与内存 gap 同文（sync status 读的是这一份）
    const stored = await store.query('SELECT detail FROM sync_gaps')
    expect(String(stored.rows[0]!.detail)).toContain('may_have_applied')
    await store.close()
  })

  it('不带执行标记的取数失败：gap 既无结构化位也不加提示句（判据是标记，不是「凡是失败」）', async () => {
    const store = await fresh()
    const t = fakeTask({
      fetch: async () => {
        throw Object.assign(new Error('系统繁忙'), { code: '14500', kind: 'internal', retryable: true })
      },
    })
    const r = await runTask(t, ctx(store, { sleep: async () => {} }))
    expect(r.gaps[0]).not.toHaveProperty('mayHaveApplied')
    expect(r.gaps[0]!.detail, '未标记 = 与请求执行无关，不得谎报「可能已执行」').not.toContain('may_have_applied')
    await store.close()
  })

  it('执行标记终止引擎重试：同样标记在假空重试的判空路径也不翻倍（fetchWithFakeEmptyRetry 不再二次 fetch）', async () => {
    const store = await fresh()
    let calls = 0
    const t = fakeTask({
      fetch: async () => {
        calls++
        if (calls === 1) return { rows: [], apiCount: 1 }   // 触发假空重试的第二次 fetch
        throw Object.assign(new Error('系统繁忙'), {
          code: '14500', kind: 'internal', retryable: true, mayHaveApplied: true,
        })
      },
    })
    const r = await runTask(t, ctx(store, { sleep: async () => {} }))
    expect(r.status).toBe('partial')
    expect(calls).toBe(2)   // 假空重试一次 + 标记失败后不再进 withRetries 预算
    expect(r.gaps.map((g) => g.reason)).toEqual(['fetch_failed'])
    await store.close()
  })

  // audit4 复评 P1：假空重试是「空结果再取一次」的整段 fetch 重放 —— 对读端点只是多一次
  // 请求，对危险端点（sessions.export 的 fetch 每次都发起 export.session create）则是
  // 建出第二个服务端导出任务。判据从注册表的 dangerous 事实派生（taskHasDangerousEndpoint），
  // 危险端点任务空窗只取一次；空窗真伪由导出流的尾标记 fixture 核对承担。
  it('危险端点任务不做假空重试：空窗只取一次（不二次触发 export.session create）；读端点照旧', async () => {
    const store = await fresh()
    let calls = 0
    const dangerous = fakeTask({
      endpoint: 'export.session',   // sessions.export 声明的端点（registry dangerous=true）
      fetch: async () => { calls++; return { rows: [], apiCount: 0 } },
    })
    const r = await runTask(dangerous, ctx(store, { sleep: async () => {} }))
    expect(r.status).toBe('complete')
    expect(calls, '危险端点：空结果不二次 fetch（第二次 create 会再建一个导出任务）').toBe(1)
    calls = 0
    const readTask = fakeTask({
      fetch: async () => { calls++; return { rows: [], apiCount: 0 } },
    })
    await runTask(readTask, ctx(store, { sleep: async () => {} }))
    expect(calls, '读端点空窗照旧二次 fetch（spec §5.2 假空重试）').toBe(2)
    await store.close()
  })

  it('危险端点只写在 endpoint、gateEndpoints 未包含它 → 仍判危险（并集，CR recheck9 第一条）', async () => {
    // 旧推导 `task.gateEndpoints ?? [task.endpoint ?? task.id]` 在任务声明了 gateEndpoints
    // 却没把危险端点写进去时，会整段忽略 endpoint —— 合法空窗被二次 fetch，再建一个导出任务。
    const store = await fresh()
    let calls = 0
    const t = fakeTask({
      endpoint: 'export.session',              // 危险（registry dangerous=true）
      gateEndpoints: ['export.session.check'], // 次要端点，非危险
      fetch: async () => { calls++; return { rows: [], apiCount: 0 } },
    })
    const r = await runTask(t, ctx(store, { sleep: async () => {} }))
    expect(r.status).toBe('complete')
    expect(calls, 'endpoint 与 gateEndpoints 取并集 → 危险端点照样命中，空窗只取一次').toBe(1)
    await store.close()
  })
})

describe('store_locked 撞锁重试（B 中-4，spec §6.3）', () => {
  it('markPending 撞锁 → 有界重试后成功：本轮照常完成', async () => {
    const store = await fresh()
    const waits: number[] = []
    let txCalls = 0
    const realTx = store.transaction.bind(store) as unknown as
      (fn: (tx: Parameters<typeof store.transaction>[0]) => Promise<unknown>) => Promise<unknown>
    // 前 2 次 BEGIN 即抛 store_locked（另一写者持锁），第 3 次放行
    const patched = store as unknown as { transaction: unknown }
    patched.transaction = (fn: (tx: Parameters<typeof store.transaction>[0]) => Promise<unknown>): Promise<unknown> => {
      txCalls++
      if (txCalls <= 2) {
        throw Object.assign(new Error('database is locked'), { kind: 'store_locked' })
      }
      return realTx(fn)
    }
    try {
      const t = fakeTask({ fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }) })
      const r = await runTask(t, ctx(store, { sleep: async (ms) => { waits.push(ms) } }))
      expect(r.status).toBe('complete')
      expect(waits.length).toBe(2)   // 两次撞锁各等 500ms 后重试
      await store.close()
    } finally {
      patched.transaction = realTx
    }
  })

  it('预算耗尽仍撞锁 → 上抛（调用方按异常处理，绝不静默丢任务）', async () => {
    const store = await fresh()
    const realTx = store.transaction.bind(store)
    const patched = store as unknown as { transaction: unknown }
    patched.transaction = async () => {
      throw Object.assign(new Error('database is locked'), { kind: 'store_locked' })
    }
    try {
      const t = fakeTask({ fetch: async () => ({ rows: [], apiCount: 0 }) })
      await expect(runTask(t, ctx(store, { sleep: async () => {} }))).rejects.toMatchObject({ kind: 'store_locked' })
      await store.close()
    } finally {
      patched.transaction = realTx
    }
  })
})

describe('snapshot 任务', () => {
  it('快照型：全删重插在一个事务内，重跑幂等', async () => {
    const store = await fresh()
    await store.upsert('tags', [
      { id: '1', name: '旧1', color: '#AAAAAA' },
      { id: '2', name: '旧2', color: '#BBBBBB' },
    ])
    const t = fakeTask({
      kind: 'snapshot',
      fetch: async () => ({ rows: [{ id: '1', name: '新1', color: '#CCCCCC' }], apiCount: 1 }),
    })
    const r1 = await runTask(t, ctx(store))
    expect(r1.status).toBe('complete')
    expect(await store.count('tags')).toBe(1) // 旧行全删、新行插入
    const r2 = await runTask(t, ctx(store))
    expect(await store.count('tags')).toBe(1) // 重跑幂等
    expect(r2.rows).toEqual({ fetched: 1, written: 1 })
    await store.close()
  })

  it('apiCount 是配对核对基准（与 windowed / verify 同一口径）：声明多于实际 → count_mismatch', async () => {
    // ⚠️ 此前快照只用 kept.length，apiCount 被静默忽略 —— 三条路径对同一字段三种读法，
    // 上游声明 5 行而解析出 2 行时，只有快照不会报不符（其余两条都会）。
    const store = await fresh()
    const t = fakeTask({
      kind: 'snapshot',
      fetch: async () => ({
        rows: [{ id: '1', name: 'A', color: '#111111' }, { id: '2', name: 'B', color: '#222222' }],
        apiCount: 5,
      }),
    })
    const r = await runTask(t, ctx(store))
    expect(r.status).toBe('failed')
    expect(r.rows).toEqual({ fetched: 2, written: 0 })
    const gaps = await listGaps(store, t.id)
    expect(gaps.map((g) => g.reason)).toEqual(['count_mismatch'])
    // 失败窗整体回滚：表里不留任何行
    expect(await store.count('tags')).toBe(0)
    await store.close()
  })
})

describe('快照 gap 清除与计数（C 高-1 / E 高-2）', () => {
  it('C 高-1：快照失败记 gap（rangeStart=0）→ 下一轮成功 → gap 被清除', async () => {
    const store = await fresh()
    let calls = 0
    const t = fakeTask({
      kind: 'snapshot',
      fetch: async () => {
        calls++
        if (calls === 1) throw new Error('第一次全量失败')
        return { rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }
      },
    })
    const r1 = await runTask(t, ctx(store))
    expect(r1.status).toBe('failed')
    expect(r1.windows).toEqual({ total: 1, succeeded: 0, failed: 1, skipped: 0 })   // E 高-2：与 status 一致
    expect((await listGaps(store, t.id)).length).toBe(1)
    // 下一轮成功：快照 gap（键 '0'）在同一事务里被清掉
    const r2 = await runTask(t, ctx(store))
    expect(r2.status).toBe('complete')
    expect(await listGaps(store, t.id)).toEqual([])
    await store.close()
  })

  it('E 中-1：任务运行期 sync_state 盖 locked_by/locked_at，结束（含异常）清空', async () => {
    const store = await fresh()
    const locksMidRun: Array<Record<string, unknown> | undefined> = []
    const t = fakeTask({
      fetch: async () => {
        // fetch 执行中：pending 行已写、写者锁已盖
        const r = await store.query('SELECT locked_by, locked_at FROM sync_state WHERE dataset = ?', ['reports.overview'])
        locksMidRun.push(r.rows[0])
        return { rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }
      },
    })
    await runTask(t, ctx(store))
    expect(locksMidRun[0]).toBeDefined()
    expect(String(locksMidRun[0]!.locked_by)).toMatch(/^pid \d+$/)
    expect(locksMidRun[0]!.locked_at).toBeTruthy()
    // 运行结束：锁列清空、水位保留
    const after = await store.query('SELECT locked_by, locked_at, watermark, range_status FROM sync_state WHERE dataset = ?', ['reports.overview'])
    expect(after.rows[0].locked_by).toBeNull()
    expect(after.rows[0].locked_at).toBeNull()
    expect(after.rows[0].watermark).not.toBeNull()
    await store.close()
  })

  it('E 中-1：fetch 抛异常路径同样清锁（finally）', async () => {
    const store = await fresh()
    const t = fakeTask({ fetch: async () => { throw Object.assign(new Error('x'), { retryable: true }) } })
    await runTask(t, ctx(store))
    const after = await store.query('SELECT locked_by, locked_at FROM sync_state WHERE dataset = ?', ['reports.overview'])
    expect(after.rows[0].locked_by).toBeNull()
    expect(after.rows[0].locked_at).toBeNull()
    await store.close()
  })

  it('C 低-2：fetch 失败的 gap detail 是中文包装（底层原文保留）', async () => {
    const store = await fresh()
    const t = fakeTask({ fetch: async () => { throw new Error('upstream boom') } })
    const r = await runTask(t, ctx(store))
    expect(r.gaps[0].detail).toBe('取数失败（底层：upstream boom）')
    const stored = await listGaps(store, t.id)
    expect(stored[0].detail).toBe('取数失败（底层：upstream boom）')
    await store.close()
  })
})

describe('进度回调', () => {
  it('onProgress 收到窗口进度行（含任务 id 与窗口序号）', async () => {
    const store = await fresh()
    const lines: string[] = []
    const t = fakeTask({
      fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#DDDDDD' }], apiCount: 1 }),
    })
    await runTask(t, ctx(store, { onProgress: (line) => lines.push(line) }))
    expect(lines.some((l) => l.includes('reports.overview'))).toBe(true)
    await store.close()
  })
})

describe('整体早于接口下界的区间（CI 实测修正）', () => {
  it('rangeEnd ≤ floor → 单窗直送守卫：不从 1970 切出数百窗', async () => {
    const store = await fresh()
    const now = 1_700_000_000_000
    const calls: number[] = []
    const t = fakeTask({
      // 模拟 tickets.search 的声明面（windowStartFloorDays=31）与 op 守卫
      //（assertOpWindow：start ≤ 0 抛 usage —— 单窗直送守卫时正是它显式失败）
      windowStartFloorDays: 31,
      fetch: async (w) => {
        calls.push(w.start)
        if (w.start <= 0) {
          throw Object.assign(new Error('工单 op 窗口无效'), { kind: 'usage' })
        }
        return { rows: [], apiCount: 0 }
      },
    })
    // end 落在下界（now − 31 天）之前 40 天 → 整段不可得
    const r = await runTask(t, ctx(store, {
      rangeOverride: { start: 0, end: now - 40 * DAY },
      clock: () => now,
    }))
    // 单窗：不是 702 窗（1970 → end 按 31 天切片的旧行为）
    expect(r.windows.total).toBe(1)
    expect(r.windows.failed).toBe(1)
    expect(calls.length).toBe(1)
    await store.close()
  })

  it('rangeEnd > floor（部分可得）→ 仍按切片执行（不误收成单窗）', async () => {
    const store = await fresh()
    const now = 1_700_000_000_000
    const t = fakeTask({
      windowStartFloorDays: 31,
      fetch: async () => ({ rows: [], apiCount: 0 }),
    })
    const r = await runTask(t, ctx(store, {
      rangeOverride: { start: 0, end: now - 10 * DAY },
      clock: () => now,
    }))
    // 起点抬到下界（now−31d），窗口数 = ceil(21 天 / 31 天) = 1
    expect(r.windows.total).toBe(1)
    expect(r.status).toBe('complete')
    await store.close()
  })
})

/**
 * COMMIT 结果未知（CR 第四十一轮 major 的追问）：落库事务的提交结果无法确认时，Store 会
 * **当场退役**；随后的 gap 落库与清锁都会撞上退役。若让这些次生失败照常上抛，用户看到的
 * 是「Store 已退役：…请关闭该实例并重新创建」—— 把主失败里的恢复指令（写入可能已落库、
 * 不要按失败直接重试、核对后再决定是否重放）整段换掉，恰好诱导重复写。
 *
 * ⚠️ 用**真驱动**注入（不是手写假 store）：退役是 `duckdb.ts` 的行为，只有真 Store 才会
 * 在 COMMIT 交回被拒时打上 `store_retired`；手写假 store 会把这道判据测成永远不触发。
 */
describe('COMMIT 结果未知 → 引擎交回主失败（不换成退役文案）', () => {
  /** 关掉第 N 次 COMMIT 的结果交回（提交在驱动里已执行；N 从 init 之后的第一次提交数起）。 */
  async function storeWithCommitFailureAt(n: number,
    failWrite?: (sql: string) => boolean): Promise<{ store: Store; commits: () => number; commitLog: Array<{ lastMutating: string }> }> {
    const real = await import('@duckdb/node-api')
    let seen = 0
    // ⚠️ init 的迁移自己就会提交很多次（每个迁移一个事务）—— 计数必须在 init **之后**开，
    // 否则注入打中的是迁移的 COMMIT，Store 在 init 里就退役了。
    let injectAt = 0
 // ⚠️记录每次注入 COMMIT之前最后一条写语句（CR第六十七轮 major：只按序号断言时，
 //数据窗的提交结果未知会满足同一组断言 ——必须能证明第3次提交来自清锁事务）。
 let lastMutating = ''
 const commitLog: Array<{ lastMutating: string }> = []
 // ⚠️写失败注入在 init之后才武装：迁移里也可能出现写语句，武装过早会在建库阶段就炸。
 let armed = false
    const importer = async (): Promise<unknown> => ({
      ...real,
      DuckDBInstance: {
        create: async (...a: unknown[]) => {
          const inst = await (real.DuckDBInstance.create as (...x: unknown[]) => Promise<unknown>)(...a)
          const ii = inst as { connect: () => Promise<unknown>; closeSync?: () => void }
          return {
            ...(inst as object),
            closeSync: () => ii.closeSync?.(),
            connect: async () => {
              const c = await ii.connect()
              const cc = c as {
                runAndReadAll: (s: string, p?: unknown[]) => Promise<unknown>
                extractStatements: (x: string) => unknown
                closeSync?: () => void
              }
              return {
                ...(c as object),
                closeSync: () => cc.closeSync?.(),
                // 原型方法不在自有属性里，Store 的事务控制判据要用它 —— 显式转发。
                extractStatements: (sql: string) => cc.extractStatements(sql),
                runAndReadAll: async (sql: string, params?: unknown[]) => {
                  // 普通写入失败注入（与 COMMIT 回执注入可叠加：#2 的「窗口写失败 + 缺口提交未知」）
                  if (armed && failWrite !== undefined && sql !== 'COMMIT' && failWrite(sql)) {
                    throw new Error('注入：窗口写入失败')
                  }
                  //记录本次提交之前的最后一条写语句（INSERT/UPDATE/DELETE），用于证明注入打中的是哪个事务。
                  if (sql !== 'COMMIT' && /^(INSERT|UPDATE|DELETE)/i.test(sql.trim())) lastMutating = sql
                  const out = await cc.runAndReadAll(sql, params)
                  if (sql === 'COMMIT' && injectAt !== 0 && seen + 1 === injectAt) commitLog.push({ lastMutating })
                  if (sql === 'COMMIT' && injectAt !== 0 && ++seen === injectAt) {
                    throw new Error('注入：COMMIT 已执行、结果交回失败')
                  }
                  return out
                },
              }
            },
          }
        },
      },
    })
    const store = await createDuckDbStore(cfg, 'rw', { importer })
    await store.init()
 armed = true
    seen = 0
    injectAt = n
    return { store, commits: () => seen, commitLog }
  }

  it('windowed：交回原始失败（带「核对后再重放」），不是退役文案', async () => {
    // kind 断言见用例中部：命令出口靠它透传 hint
    // markPending 的提交是第 1 次；数据窗的提交是第 2 次。
    const { store } = await storeWithCommitFailureAt(2)
    try {
      const t = fakeTask({
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store)).then(() => null,
        (x: unknown) => x as Error & { hint?: string; kind?: string })
      expect(e, '提交结果未知必须上抛（不能当成 partial 成功）').not.toBeNull()
      expect(e!.message, '必须是主失败，不是退役文案').toMatch(/提交结果未知/)
      expect(e!.message).not.toMatch(/Store 已退役/)
      expect(e!.hint, '恢复动作：核对后再决定是否重放').toMatch(/核对/)
      expect(e!.hint).toMatch(/重放/)
      // ⚠️ **kind 必须在场**（CR 第五十轮 major #3 的收口）：命令出口 `thrownToExit` 只在
      // `err.kind` 存在时透传 `err.hint`，否则换成通用「执行期错误」文案 —— hint 在 engine 层
      // 保住了、到了命令边界照样可能被换掉。命令出口是同一个函数（`sync-run.ts` 与 `store.ts`
      // 共用 `thrownToExit`），这里钉住进入出口的形状，两个命令族同时被守住。
      expect(e!.kind, '无 kind 的错误在命令出口会被换成通用 hint —— 必须带 kind 出门').toBe('internal')
      // ⚠️ 回滚收尾的补注**不得**嫁接到这条诊断上（CR 第四十二轮 major 的追问，真驱动探针
      // 2026-11-20 实测过嫁接形态）：COMMIT 已下发、写入可能已落库，此时再说「回滚可能根本没
      // 执行、写入结果不可信」只是把恢复动作稀释成两套互相打架的指令。核对→再决定重放才是
      // 这条成因的指引，且它必须原样到达 Agent。
      expect(e!.message, '不得追加通用回滚补注').not.toMatch(/回滚未能确认/)
      expect(e!.hint, '不得追加通用回滚补注').not.toMatch(/写入结果不可信/)
      // ⚠️ **注入的确实是「数据窗」那次提交**（CR 第四十六轮 major 的追问）：重开库核对 ——
      // 若第 2 次 COMMIT 其实是 markPending 那次，数据行不会在库里，这条用例就在拿错误的
      // 提交位置冒充事故形态。
    } finally {
      await store.close()
    }
    const reopened = await createDuckDbStore(cfg, 'rw')
    expect(await reopened.count('tags'), '数据窗的提交在驱动里已执行 → 行应已落库').toBe(1)
    await reopened.close()
  })

  it.each([
    { label: 'null', make: (): unknown => null },
    {
      label: 'kind 访问器抛异常的对象',
      make: (): unknown => Object.defineProperty({}, 'kind', {
        get() { throw new Error('注入：拒绝值的 kind 访问器') },
      }),
    },
  ])('拒绝值是 $label 时退役/限频判据不得抛 TypeError 顶掉原失败（Codex 第十二轮 P2）', { timeout: 90_000 }, async ({ make }) => {
    // 事故形态：`Store.query` 以 `null` 拒绝时，`acquireGated` / `runSnapshot` 的限频判据
    // `(e as { kind }).kind` 直接 TypeError（实测 `Cannot read properties of null (reading 'kind')`）
    // —— 错误路径上的判据成了新的主失败，原始拒绝值与恢复指令一起丢光。判据必须安全读取：
    // null / 非对象 / 访问器抛异常 → 一律「不匹配」，拒绝值原样交回。
    // ⚠️ 只需 Store 边界桩：这条路径上被真实执行的判据是 `withStoreRetries` → `acquireGated`
    // → `runSnapshot` 的限频分派（`acquire` 读到拒绝就到此为止）；真库只会把冷启动负载
    // 噪声（实测 90 s 超时）带进来，判据并没有被多覆盖一行。
    const thrown = make()
    const fake = { query: async () => { throw thrown } } as unknown as Store
    const out = await runTask(fakeTask({ kind: 'snapshot' }), ctx(fake))
      .then(() => ({ resolved: true as const }), (x: unknown) => ({ rejected: true as const, value: x }))
    expect(out, '必须交回拒绝结果').toHaveProperty('rejected')
    expect((out as { value: unknown }).value, '原拒绝值必须原样交回（同一引用），不得换成 TypeError').toBe(thrown)
  })

  it('退役/提交未知对两层重试判据都是终态：窗口事务只尝试一次（不重试、不被 store_retired 顶替）（CR 第四十二轮 major）', async () => {
    // CR 的追问：`commitWindow` 走 `withStoreRetries`，rotated 路径又在外面套 `isTransient` ——
    // 任一判据若把「退役」当可重试，第二次尝试会立刻撞上 `store_retired`，主失败里的恢复
    // 指令被换成退役文案，诱导重复写。判据：真实退役错误对两层都是终态 ⇒ 事务只尝试一次。
    // 计数用**真 store 的委托包装**（不是手写假 store）：退役行为仍由 duckdb.ts 产出。
    const { store } = await storeWithCommitFailureAt(2)
    try {
      // ⚠️ 判据取 `ctx.sleep`：`withRetries` 的**每次重试**都先等 `RETRY_DELAY_MS` 再跑第二次，
      // 而退役之后的「gap 落库」事务是在 BEGIN 处被拒的收尾动作（不经过重试等待）。
      // 数 transaction 调用会把它算进来，数回调执行次数又会在「第二次被 BEGIN 拒掉」时漏判。
      let retryWaits = 0
      const t = fakeTask({
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store, {
        sleep: async () => { retryWaits++ },
      })).then(() => null, (x: unknown) => x as Error)
      expect(e, '必须上抛').not.toBeNull()
      expect(e!.message, '主失败必须保留，不得被第二次尝试换掉').toMatch(/提交结果未知/)
      expect(retryWaits, '退役错误对两层重试判据都必须是终态 —— 一次重试等待都不许有').toBe(0)
    } finally {
      await store.close()
    }
  })

  it('退役后写者锁不挡下一次 run：重新打开同一库、同一任务照常跑完并清锁（CR 第四十三轮 major 的追问）', async () => {
    // CR 的追问：数据 COMMIT 成功但结果丢失时，`markPending` 盖下的写者锁留在库里；
    // 操作员照 hint 重建实例、核对数据之后，这把锁会不会挡住下一次 run？
    // 判据（真库实测）：锁只是 `sync_state` 上的两列，**没有任何读取点会据此拒绝** ——
    // 新实例上的 run 照常进行并在结束时清章。若哪天加了「锁在就不跑」，这里会红。
    const { store } = await storeWithCommitFailureAt(2)
    try {
      const t = fakeTask({
        id: 'lock.probe', table: 'tags',
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const first = await runTask(t, ctx(store)).then(() => null, (x: unknown) => x as Error)
      expect(first, '前提：第一次 run 因提交结果未知而失败').not.toBeNull()
      expect(first!.message).toMatch(/提交结果未知/)
      // 新实例（模拟操作员的恢复动作）。退役实例拒绝一切语句，必须先关掉再开。
      await store.close()
      const s2 = await createDuckDbStore(cfg, 'rw')
      try {
        await s2.init()
        // readWatermark 只投影水位列 —— 锁列要走 listWatermarks（status/verify 的同款视图）。
        const before = (await listWatermarks(s2)).get('lock.probe')
        // ⚠️ **先断言记录在场**（Codex 第七轮 P2）：`before.get(…)?.lockedBy` 在记录缺失时是
        // undefined，而 `not.toBeNull()` 对 undefined 照样通过 —— 前提句会退化成永远成立的空话。
        expect(before, '前提：水位记录必须存在（否则「锁留在库里」无从谈起）').toBeDefined()
        expect(typeof before!.lockedBy, '前提：退役时锁确实留在库里').toBe('string')
        const second = await runTask(t, ctx(s2))
        expect(second.status, '锁不得挡住下一次 run').toBe('complete')
        expect((await listWatermarks(s2)).get('lock.probe')?.lockedBy, '成功收尾必须清锁').toBeNull()
      } finally {
        await s2.close()
      }
    } finally {
      await store.close()
    }
  })

  it('rotated：同样交回主失败（第三入口，与 put 同一条 storeGapOrPrimary 路径）', async () => {
    const { runRotated } = await import('../../src/sync/engine.js')
    const { store } = await storeWithCommitFailureAt(2)
    try {
      const t = fakeTask({
        reportDayRotation: true, maxWindowDays: 1,
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runRotated([t], ctx(store)).then(() => null, (x: unknown) => x as Error & { hint?: string })
      expect(e, '轮转路径的提交结果未知同样上抛').not.toBeNull()
      expect(e!.message, '必须是主失败，不是退役文案').toMatch(/提交结果未知/)
      expect(e!.message).not.toMatch(/Store 已退役/)
      expect(e!.hint).toMatch(/核对/)
    } finally {
      await store.close()
    }
  })

  it('windowed：数据窗已提交、清锁事务丢掉 COMMIT 回执 → 不得报 complete（CR 第五十一轮 major #5）', async () => {
    // 成功路径的提交次数：#1 markPending、#2 数据窗、#3 清锁（releaseLock 的 clearLock 事务）。
    // 清锁事务丢掉回执 = 它自己的 COMMIT 结果未知、当场退役 —— 这不是任何主失败的次生结果，
    // 旧实现按「次生」吞掉并返回 complete：实例已退役、写者锁可能没清，却被报成全部成功。
    const { store, commitLog } = await storeWithCommitFailureAt(3)
    try {
      const t = fakeTask({
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store)).then(() => null, (x: unknown) => x as Error & { hint?: string })
      expect(e, '清锁事务的提交结果未知必须上抛，不能当 complete').not.toBeNull()
      expect(e!.message).toMatch(/提交结果未知/)
      expect(e!.hint, '恢复动作：先核对再决定是否重放').toMatch(/核对/)
    expect(commitLog[0], '注入必须打中第3次提交（清锁事务）').toBeDefined()
    expect(commitLog[0]!.lastMutating, '清锁事务最后写的是 sync_state ——不是数据窗的 tags')
     .toMatch(/sync_state/)
    expect(commitLog[0]!.lastMutating, '排除把数据窗提交误当成清锁提交').not.toMatch(/tags/)
    } finally {
      await store.close()
    }
  })

  it('gap 事务在 INSERT 阶段失败且 ROLLBACK 未确认 → 摘要不得说「COMMIT 已下发」（Codex 第五轮 P1）', async () => {
    // 隔离探针：SQL 序列只有 BEGIN → INSERT sync_gaps → ROLLBACK，根本没有 COMMIT；若摘要仍写
    // 「COMMIT 已下发」就会把恢复动作指到不存在的提交上。摘要必须用 gap 错误自己的成因。
    const real = await import('@duckdb/node-api')
    // ⚠️ 窗口事务的回滚必须**成功**（否则 primary 自己就带退役标记、走不到 gap 分支）：
    // 只有第二次 ROLLBACK（补记缺口那次）被拒。
    let rollbacks = 0
    // 注入只在本用例的 runTask 阶段生效：init 的迁移里也有 `INSERT INTO "sync_gaps_v10"`
    let armed = false
    const importer = async (): Promise<unknown> => ({
      ...real,
      DuckDBInstance: {
        create: async (...a: unknown[]) => {
          const inst = await (real.DuckDBInstance.create as (...x: unknown[]) => Promise<unknown>)(...a)
          const ii = inst as { connect: () => Promise<unknown>; closeSync?: () => void }
          return {
            ...(inst as object),
            closeSync: () => ii.closeSync?.(),
            connect: async () => {
              const c = await ii.connect()
              const cc = c as { runAndReadAll: (s: string, p?: unknown[]) => Promise<unknown>; extractStatements: (x: string) => unknown; closeSync?: () => void }
              return {
                ...(c as object),
                closeSync: () => cc.closeSync?.(),
                extractStatements: (sql: string) => cc.extractStatements(sql),
                runAndReadAll: async (sql: string, params?: unknown[]) => {
                  if (!armed) return cc.runAndReadAll(sql, params)
                  if (sql === 'ROLLBACK' && ++rollbacks >= 2) throw new Error('注入：ROLLBACK 被拒')
                  if (/INSERT INTO\s+"?(tags|sync_gaps)"?\s*\(/.test(sql)) throw new Error('注入：写入失败')
                  return cc.runAndReadAll(sql, params)
                },
              }
            },
          }
        },
      },
    })
    const store = await createDuckDbStore(cfg, 'rw', { importer })
    await store.init()
    armed = true
    try {
      const t = fakeTask({
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store)).then(() => null,
        (x: unknown) => x as Error & { hint?: string })
      expect(e, '必须以错误收尾').not.toBeNull()
      expect(e!.message, '真实成因是回滚未确认').toMatch(/回滚未能确认/)
      expect(e!.message, '不得声称 COMMIT 已下发').not.toMatch(/COMMIT 已下发/)
      expect(e!.hint).toMatch(/核对/)
    } finally {
      await store.close()
    }
  })

  it('撞锁失败 + 回滚未确认 → 两层重试都不得再碰已退役的实例（Codex 第七轮 P2）', async () => {
    // 事故形态（Codex 真驱动注入实测）：事务里抛 `kind:'store_locked'`、ROLLBACK 又未确认 ——
    // 补注保留原 kind 并打上 `code=store_retired`。两层重试只按 kind 判「撞锁可重试」，
    // 于是又对**已退役的同一实例**发起第二次尝试：主失败被「Store 已退役」换掉，恢复指令丢失。
    const real = await import('@duckdb/node-api')
    let armed = false
    let insertCalls = 0
    let rollbackCalls = 0
    const importer = async (): Promise<unknown> => ({
      ...real,
      DuckDBInstance: {
        create: async (...a: unknown[]) => {
          const inst = await (real.DuckDBInstance.create as (...x: unknown[]) => Promise<unknown>)(...a)
          const ii = inst as { connect: () => Promise<unknown>; closeSync?: () => void }
          return {
            ...(inst as object),
            closeSync: () => ii.closeSync?.(),
            connect: async () => {
              const c = await ii.connect()
              const cc = c as { runAndReadAll: (s: string, p?: unknown[]) => Promise<unknown>; extractStatements: (x: string) => unknown; closeSync?: () => void }
              return {
                ...(c as object),
                closeSync: () => cc.closeSync?.(),
                extractStatements: (sql: string) => cc.extractStatements(sql),
                runAndReadAll: async (sql: string, params?: unknown[]) => {
                  if (!armed) return cc.runAndReadAll(sql, params)
                  if (/^INSERT INTO\s+"?tags"?/.test(sql)) {
                    insertCalls++
                    throw Object.assign(new Error('注入：写入撞锁'), { kind: 'store_locked', retryable: true })
                  }
                  if (sql === 'ROLLBACK') {
                    rollbackCalls++
                    throw new Error('注入：ROLLBACK 被拒')
                  }
                  return cc.runAndReadAll(sql, params)
                },
              }
            },
          }
        },
      },
    })
    const store = await createDuckDbStore(cfg, 'rw', { importer })
    await store.init()
    armed = true
    try {
      let retryWaits = 0
      const t = fakeTask({
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store, { sleep: async () => { retryWaits++ } }))
        .then(() => null, (x: unknown) => x as Error & { kind?: string; code?: string; hint?: string; retryable?: boolean })
      expect(e, '必须以错误收尾').not.toBeNull()
      expect(e!.message, '原始撞锁失败必须保留（不得被退役文案换掉）').toMatch(/注入：写入撞锁/)
      expect(e!.message, '回滚未确认的事实也要在').toMatch(/回滚未能确认/)
      expect(e!.code, '实例已退役').toBe('store_retired')
      // ⚠️ 原错误带 `retryable:true`（撞锁可重试）；实例已退役后**必须改判为 false**（CR 第六十一轮
      // 追问）：命令出口按 kind 分流时，可重试标记还在就是「把已退役的实例当普通撞锁」再试一次。
      expect(e!.retryable, '退役后不得再说可重试').toBe(false)
      expect(retryWaits, '退役错误对两层重试都是终态 —— 一次重试等待都不许有').toBe(0)
      expect(insertCalls, '退役后不得再次碰同一实例').toBe(1)
      expect(rollbackCalls).toBeGreaterThanOrEqual(1)
    } finally {
      await store.close()
    }
  })

  it('rotated：撞锁失败 + 回滚未确认 → 外层 isTransient 不得重试已退役的实例（CR 第六十轮 major）', async () => {
    // 判据同 runTask 那条，但入口是 `runRotated`：它的 `commitWindow` 外面套的是**外层**
    // `withRetries(…, isTransient)`。若 `isTransient` 只看 kind=store_locked，会再对已退役的
    // 同一实例发起第二次尝试，主失败被「Store 已退役」换掉。两个入口各有一条回归，判据改名
    // 或只改一处时两边都能红。
    const real = await import('@duckdb/node-api')
    let armed = false
    let insertCalls = 0
    const importer = async (): Promise<unknown> => ({
      ...real,
      DuckDBInstance: {
        create: async (...a: unknown[]) => {
          const inst = await (real.DuckDBInstance.create as (...x: unknown[]) => Promise<unknown>)(...a)
          const ii = inst as { connect: () => Promise<unknown>; closeSync?: () => void }
          return {
            ...(inst as object),
            closeSync: () => ii.closeSync?.(),
            connect: async () => {
              const c = await ii.connect()
              const cc = c as { runAndReadAll: (s: string, p?: unknown[]) => Promise<unknown>; extractStatements: (x: string) => unknown; closeSync?: () => void }
              return {
                ...(c as object),
                closeSync: () => cc.closeSync?.(),
                extractStatements: (sql: string) => cc.extractStatements(sql),
                runAndReadAll: async (sql: string, params?: unknown[]) => {
                  if (!armed) return cc.runAndReadAll(sql, params)
                  if (/^INSERT INTO\s+"?tags"?/.test(sql)) {
                    insertCalls++
                    throw Object.assign(new Error('注入：写入撞锁'), { kind: 'store_locked', retryable: true })
                  }
                  if (sql === 'ROLLBACK') throw new Error('注入：ROLLBACK 被拒')
                  return cc.runAndReadAll(sql, params)
                },
              }
            },
          }
        },
      },
    })
    const store = await createDuckDbStore(cfg, 'rw', { importer })
    await store.init()
    armed = true
    try {
      const { runRotated } = await import('../../src/sync/engine.js')
      let retryWaits = 0
      const t = fakeTask({
        reportDayRotation: true, maxWindowDays: 1,
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runRotated([t], ctx(store, { sleep: async () => { retryWaits++ } }))
        .then(() => null, (x: unknown) => x as Error & { code?: string; retryable?: boolean })
      expect(e, '必须以错误收尾').not.toBeNull()
      expect(e!.message, '原始撞锁失败必须保留（不得被退役文案换掉）').toMatch(/注入：写入撞锁/)
      expect(e!.message, '回滚未确认的事实也要在').toMatch(/回滚未能确认/)
      expect(e!.code, '实例已退役').toBe('store_retired')
      expect(e!.retryable, '退役后不得再说可重试').toBe(false)
      expect(retryWaits, '旋转入口的退役错误同样是终态 —— 一次重试等待都不许有').toBe(0)
      expect(insertCalls, '退役后不得再次碰同一实例').toBe(1)
    } finally {
      await store.close()
    }
  })

  it('取数失败 + 补记缺口的提交结果丢失 → 取数原始失败不得被退役文案顶掉（CR 第六十三轮 major）', async () => {
    // 事故：fetch 失败 → `storeGap` 补记缺口；缺口事务的 COMMIT 结果丢失让实例**首次**退役。
    // 旧实现状态的处理只覆盖「落库/清锁」两条路径，三条 fetch 处理器的 storeGap 是裸调用 ——
    // 次生的退役错误把「取数失败」连同它的恢复指令换掉。
    // 提交次数：markPending #1；缺口事务的 COMMIT 是 #2。
    const { store } = await storeWithCommitFailureAt(2)
    try {
      const t = fakeTask({ fetch: async () => { throw new Error('注入：取数失败') } })
      const e = await runTask(t, ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { code?: string })
      expect(e, '必须以错误收尾').not.toBeNull()
      expect(e!.message, '取数原始失败必须保留').toMatch(/注入：取数失败/)
      expect(e!.message, '缺口事务退役的事实也要在').toMatch(/补记缺口时实例退役|退役/)
      expect(e!.code, '编排层要能识别退役').toBe('store_retired')
    } finally {
      await store.close()
    }
  })

  it('主失败带执行标记 + 补记缺口时实例退役 → 退役包装必须原样带走 mayHaveApplied（audit4 复评 P1）', async () => {
    // 复现路径（recheck8 P1）：带标记的危险失败 → gap 事务首次让 Store 退役 →
    // `storeGapOrPrimary` 造 wrapped（code=store_retired）。包装若只拼 message/hint、
    // 不复制 mayHaveApplied，`thrownToExit` 只读顶层字段 → 信封没有 may_have_applied，
    // 恢复者会以为「重建后重跑是安全的」。标记必须像 hint 一样被包装带走。
    const { store } = await storeWithCommitFailureAt(2)
    try {
      const marked = Object.assign(new Error('接口 export.session 触发限流（14009）'), {
        code: '14009', kind: 'rate_limit', retryable: true, mayHaveApplied: true as const,
        hint: '先只读确认',
      })
      const t = fakeTask({ fetch: async () => { throw marked } })
      const e = await runTask(t, ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { code?: string; mayHaveApplied?: boolean })
      expect(e, '必须以错误收尾').not.toBeNull()
      expect(e!.code, '编排层要能识别退役').toBe('store_retired')
      expect(e!.message, '主失败原文保留').toMatch(/export\.session/)
      expect(e!.mayHaveApplied, '执行标记必须随包装到顶层（thrownToExit 只看顶层）').toBe(true)
    } finally {
      await store.close()
    }
  })

  it('配对核对不符 + 回滚未确认 → 主失败原文保留在包层、恢复动作不被命令出口换掉（CR 第六十一轮追问）', async () => {
    // `commitWindow` 的 count_mismatch 是**无 kind** 的普通 Error。回滚未确认时补注会包一层；
    // 若包层漏了 `kind`，命令出口 `thrownToExit` 会走「无 kind」分支、把 hint 换成通用
    // 「执行期错误」文案 —— 「先核对再重放」整段丢失。判据：交回错误同时保留 mismatch 原文、
    // 回滚未确认事实、kind=internal 与核对 hint，且窗口放弃（不重试）。
    const real = await import('@duckdb/node-api')
    let armed = false
    let insertCalls = 0
    const importer = async (): Promise<unknown> => ({
      ...real,
      DuckDBInstance: {
        create: async (...a: unknown[]) => {
          const inst = await (real.DuckDBInstance.create as (...x: unknown[]) => Promise<unknown>)(...a)
          const ii = inst as { connect: () => Promise<unknown>; closeSync?: () => void }
          return {
            ...(inst as object),
            closeSync: () => ii.closeSync?.(),
            connect: async () => {
              const c = await ii.connect()
              const cc = c as { runAndReadAll: (s: string, p?: unknown[]) => Promise<unknown>; extractStatements: (x: string) => unknown; closeSync?: () => void }
              return {
                ...(c as object),
                closeSync: () => cc.closeSync?.(),
                extractStatements: (sql: string) => cc.extractStatements(sql),
                runAndReadAll: async (sql: string, params?: unknown[]) => {
                  if (!armed) return cc.runAndReadAll(sql, params)
                  if (sql === 'ROLLBACK') throw new Error('注入：ROLLBACK 被拒')
                  if (/^INSERT INTO\s+"?tags"?/.test(sql)) { insertCalls++; return cc.runAndReadAll(sql, params) }
                  return cc.runAndReadAll(sql, params)
                },
              }
            },
          }
        },
      },
    })
    const store = await createDuckDbStore(cfg, 'rw', { importer })
    await store.init()
    armed = true
    try {
      // apiCount=2、实际 1 行 → 写入数 1 ≠ 预期 2 → 事务里抛 count_mismatch。
      const t = fakeTask({
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 2 }),
      })
      const e = await runTask(t, ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; hint?: string; code?: string })
      expect(e, '必须以错误收尾').not.toBeNull()
      expect(e!.message, '配对核对原文必须保留').toMatch(/配对核对不符/)
      expect(e!.message, '回滚未确认的事实也要在').toMatch(/回滚未能确认/)
      expect(e!.kind, '无 kind 的主失败必须由包层补 internal（否则 hint 被命令出口换掉）').toBe('internal')
      expect(e!.code, '实例已退役').toBe('store_retired')
      expect(e!.hint, '恢复动作必须含核对').toMatch(/核对/)
      expect(e!.hint, '恢复动作必须含重放').toMatch(/重放/)
      expect(insertCalls, '退役后不得再碰同一实例').toBe(1)
    } finally {
      await store.close()
    }
  })

  it('windowed：窗口写普通失败 + 补记缺口的事务丢掉 COMMIT 回执 → 退役事实不得被吞（CR 第五十一轮 major #2）', async () => {
    // 场景：窗口写入抛普通错误（回滚已确认、实例还活着），随后补记缺口的事务丢了 COMMIT 回执
    //（**首次**让实例退役）。旧实现 `storeGapOrPrimary` 见 store_retired 就无条件交回 primary，
    // 把「缺口记录可能没落库、实例已退役、后续窗口写不进」整段丢掉。
    // 提交次数：markPending #1；窗口事务在 INSERT 处抛错、回滚不发 COMMIT；缺口事务的 COMMIT 是 #2。
    const { store } = await storeWithCommitFailureAt(2,
      (sql) => /INSERT INTO\s+"?tags"?/.test(sql))
    try {
      const t = fakeTask({
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store)).then(() => null,
        (x: unknown) => x as Error & { hint?: string; kind?: string; code?: string })
      expect(e, '必须以错误收尾').not.toBeNull()
      expect(e!.message, '原始窗口失败必须保留').toMatch(/注入：窗口写入失败/)
      expect(e!.message, '补记缺口的提交未知 / 退役事实不得被吞').toMatch(/缺口|退役/)
      expect(e!.code, '实例已退役：编排层据此识别').toBe('store_retired')
      // kind 也必须在场：命令出口 `thrownToExit` 只在 `err.kind` 存在时透传 hint（CR 第五十二轮 #15）
      expect(e!.kind, '命令出口靠 kind 透传 hint').toBe('internal')
      expect(e!.hint, '恢复动作仍要给出').toMatch(/核对/)
    } finally {
      await store.close()
    }
  })

  it('snapshot：同样交回主失败（gap / 清锁撞退役不得把它换掉）', async () => {
    const { store } = await storeWithCommitFailureAt(2)
    try {
      const t = fakeTask({
        kind: 'snapshot', table: 'tags',
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store)).then(() => null, (x: unknown) => x as Error & { hint?: string })
      expect(e, '快照写库的提交结果未知同样上抛').not.toBeNull()
      expect(e!.message).toMatch(/提交结果未知/)
      expect(e!.message).not.toMatch(/Store 已退役/)
      expect(e!.hint).toMatch(/核对/)
    } finally {
      await store.close()
    }
  })
})

describe('执行标记不得被次生 Store 失败顶掉（Codex recheck9 P1 / CR recheck9 第二条）', () => {
  /** label 用于区分同一任务里的不同窗口（多条标记证据必须各自可辨）。 */
  const markedFailure = (label = ''): Error => Object.assign(
    new Error(`接口 export.session 触发限流（14009）${label}`),
    {
      code: '14009', kind: 'rate_limit', retryable: true, mayHaveApplied: true as const,
      hint: '先按 error.endpoint 只读确认',
    },
  )

  it('gap 事务持续撞锁（非退役）→ 上抛的 store_locked 必须带走主失败的 mayHaveApplied', async () => {
    // 事务序：#1 markPending 放行；#2 起 gap 落库持续 store_locked（withStoreRetries 耗尽）。
    // 旧实现非 store_retired 分支直接 `throw e` → 顶层无标记 → thrownToExit 只看到
    // store_locked（hint 还是「等它退出后重试」）→ 恢复者重跑会再发一次危险写请求。
    const store = await fresh()
    const restore = lockAfter(store, 1)
    try {
      let calls = 0
      const t = fakeTask({
        endpoint: 'export.session',
        fetch: async () => { calls++; throw markedFailure() },
      })
      const e = await runTask(t, ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; hint?: string; mayHaveApplied?: boolean })
      expect(e, 'gap 写不进去必须以错误收尾').not.toBeNull()
      expect(e!.kind, '次生失败仍是 store_locked（分类不改写）').toBe('store_locked')
      expect(e!.mayHaveApplied, '主失败带执行标记 → 次生 Store 失败必须带走它').toBe(true)
      expect(e!.message, '主失败原文保留（否则不知道哪一次写要核对）').toMatch(/export\.session/)
      expect(e!.message, '次生失败原文也要在（存储侧怎么坏的）').toMatch(/撞锁注入/)
      expect(e!.hint, '主失败的恢复指令不得被换掉').toMatch(/error\.endpoint/)
      expect(e!.hint, '恢复指令不得只剩「等锁后重试」，要点名 may_have_applied').toMatch(/may_have_applied/)
      expect(calls, '带标记的失败只发一次请求').toBe(1)
    } finally {
      restore()
      await store.close()
    }
  })

  it('gap 已落库、清锁持续撞锁（非退役）→ finally 上抛的 store_locked 必须带走 gaps 里的标记', async () => {
    // 事务序：#1 markPending、#2 gap 放行；#3 起清锁事务持续 store_locked。
    // 旧实现 return 的 TaskRunResult 被 finally 的清锁错误整个顶掉 → 输出里没有 gaps。
    const store = await fresh()
    const restore = lockAfter(store, 2)
    try {
      const t = fakeTask({
        endpoint: 'export.session',
        fetch: async () => { throw markedFailure() },
      })
      const e = await runTask(t, ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; hint?: string; mayHaveApplied?: boolean })
      expect(e, '清锁失败必须以错误收尾（结果被顶掉）').not.toBeNull()
      expect(e!.kind).toBe('store_locked')
      expect(e!.mayHaveApplied, '已记入的标记缺口被清锁失败顶掉 → 顶层必须仍是 true').toBe(true)
      expect(e!.message, '主文本必须是缺口 detail（含原始失败原文），不是凭空造的说明').toMatch(/14009/)
      expect(e!.message, '次生失败原文也要在').toMatch(/撞锁注入/)
      expect((e!.message.match(/may_have_applied/g) ?? []).length,
        '同一句提示只出现一次：缺口原文里的提示要剥掉，不叠两套话').toBe(1)
      expect(e!.hint).toMatch(/may_have_applied/)
    } finally {
      restore()
      await store.close()
    }
  })

  it('rotated：清锁持续撞锁 → 同样带走 plan.gaps 的执行标记', async () => {
    const { runRotated } = await import('../../src/sync/engine.js')
    const store = await fresh()
    const restore = lockAfter(store, 2)
    try {
      const t = fakeTask({
        reportDayRotation: true, maxWindowDays: 1, endpoint: 'export.session',
        fetch: async () => { throw markedFailure() },
      })
      const e = await runRotated([t], ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean })
      expect(e, 'rotated 清锁失败必须以错误收尾').not.toBeNull()
      expect(e!.kind).toBe('store_locked')
      expect(e!.mayHaveApplied, 'rotated 的清锁失败同样不得丢标记').toBe(true)
    } finally {
      restore()
      await store.close()
    }
  })

  it('snapshot：清锁持续撞锁 → 同样带走 gaps 的执行标记', async () => {
    const store = await fresh()
    const restore = lockAfter(store, 2)
    try {
      const t = fakeTask({
        kind: 'snapshot', table: 'tags', endpoint: 'export.session',
        fetch: async () => { throw markedFailure() },
      })
      const e = await runTask(t, ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean })
      expect(e, 'snapshot 清锁失败必须以错误收尾').not.toBeNull()
      expect(e!.kind).toBe('store_locked')
      expect(e!.mayHaveApplied, 'snapshot 的清锁失败同样不得丢标记').toBe(true)
    } finally {
      restore()
      await store.close()
    }
  })

  it('rotated 两任务：A 的清锁失败必须带走 B 已记入的标记缺口（CR recheck10 major ①）', async () => {
    const { runRotated } = await import('../../src/sync/engine.js')
    const store = await fresh()
    // 事务序：#1 A markPending、#2 B markPending、#3 A 数据窗、#4 B 缺口；#5 起 A 的清锁撞锁。
    // 旧实现按 plan 取证据：A 自己的 gaps 无标记、propagating 为空 → 上抛无标记 store_locked，
    // 整批结果（含 B 的 gaps[].may_have_applied）被顶掉。
    const restore = lockSpan(store, 5)
    try {
      const a = fakeTask({
        id: 'reports.a', reportDayRotation: true, maxWindowDays: 1,
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const b = fakeTask({
        id: 'reports.b', reportDayRotation: true, maxWindowDays: 1, endpoint: 'export.session',
        fetch: async () => { throw markedFailure() },
      })
      const e = await runRotated([a, b], ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean })
      expect(e, '清锁失败必须以错误收尾').not.toBeNull()
      expect(e!.kind).toBe('store_locked')
      expect(e!.mayHaveApplied, 'A 的清锁失败顶掉整批结果 → B 的标记必须升到顶层').toBe(true)
      expect(e!.message, '主文本要指到带标记的那个任务').toMatch(/reports\.b/)
      expect(e!.message).toMatch(/14009/)
    } finally {
      restore()
      await store.close()
    }
  })

  it('rotated：早先任务记下标记缺口、后续任务撞锁耗尽（清锁成功）→ 标记并进后来的错误（CR recheck10 major ②）', async () => {
    const { runRotated } = await import('../../src/sync/engine.js')
    const store = await fresh()
    // 事务序：#1 A markPending、#2 B markPending、#3 A 缺口；
    // #4..#12 B 数据窗（外层 withRetries(isTransient) × commitWindow 内层 withStoreRetries，
    // 3×3 次）、#13..#15 B 的补记缺口（withStoreRetries 耗尽，随后无标记上抛）、
    // #16/#17 两把清锁放行 —— 清锁成功时 finally 包装不触发，只有 catch 级合入能让信封
    // 带上 A 的标记。
    const restore = lockSpan(store, 4, 12)
    try {
      const a = fakeTask({
        id: 'reports.a', reportDayRotation: true, maxWindowDays: 1, endpoint: 'export.session',
        fetch: async () => { throw markedFailure() },
      })
      const b = fakeTask({
        id: 'reports.b', reportDayRotation: true, maxWindowDays: 1,
        fetch: async () => ({ rows: [{ id: '1', name: 'B', color: '#222222' }], apiCount: 1 }),
      })
      const e = await runRotated([a, b], ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean })
      expect(e, '后续任务失败必须以错误收尾').not.toBeNull()
      expect(e!.kind, '分类仍是后来的 store_locked').toBe('store_locked')
      expect(e!.mayHaveApplied, '早先任务记下的标记不得被后来的错误顶掉').toBe(true)
      expect(e!.message, '主文本指向带标记的那个任务').toMatch(/reports\.a/)
      // CR recheck11 minor：证明错误来自 catch 级合入（后续步骤）而不是 finally 的清锁包装，
      // 并且两把写者锁真的都清掉了（清锁成功不是碰巧被锁失败掩盖的）。
      expect(e!.message, 'stage 必须是后续步骤').toMatch(/后续步骤/)
      expect(e!.message, '不得是清锁失败的包装').not.toMatch(/清写者锁/)
      const locks = await listWatermarks(store)
      expect(locks.get('reports.a')?.lockedBy ?? null, 'A 的写者锁必须已清空').toBeNull()
      expect(locks.get('reports.b')?.lockedBy ?? null, 'B 的写者锁必须已清空').toBeNull()
    } finally {
      restore()
      await store.close()
    }
  })

  it('后续步骤持续撞锁而清锁成功 → 早先已记入的标记缺口必须并进后来的错误（CR recheck10 major ②）', async () => {
    // 事务序：#1 markPending、#2 首窗缺口、#3 次窗数据窗、#4..#6 次窗 gapHint 落库（重试耗尽）、
    // #7 清锁放行。清锁成功 → finally 的包装不会触发，上抛的只有主流程这个后来的错误；
    // 不做 catch 级合入的话信封没有 may_have_applied（水位冻结在首窗，重跑会再发一次写）。
    const store = await fresh()
    const restore = lockSpan(store, 4, 3)
    try {
      let n = 0
      const t = fakeTask({
        maxWindowDays: 1, // 2 天区间 → 2 个 1 天窗
        fetch: async () => {
          n++
          if (n === 1) throw markedFailure()
          return {
            rows: [{ id: '2', name: 'B', color: '#222222' }], apiCount: 1,
            gapHint: { reason: 'filter_matched_no_staff' as const, detail: '筛选未命中任何客服' },
          }
        },
      })
      const e = await runTask(t, ctx(store, {
        rangeOverride: { start: 0, end: 2 * DAY }, sleep: async () => {},
      })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; hint?: string; mayHaveApplied?: boolean })
      expect(e, 'gapHint 写不进去必须以错误收尾').not.toBeNull()
      expect(e!.kind, '分类仍是后来的 store_locked').toBe('store_locked')
      expect(e!.mayHaveApplied, '已记入的标记不得被后来的错误顶掉').toBe(true)
      expect(e!.message, '主文本带早先的标记缺口原文').toMatch(/14009/)
      expect(e!.message).toMatch(/撞锁注入/)
      expect(e!.hint).toMatch(/may_have_applied/)
    } finally {
      restore()
      await store.close()
    }
  })

  it('后一窗自己带标记的错误顶上来时，早先窗已记入的标记缺口不得丢（CR recheck11 major）', async () => {
    // 事务序：#1 markPending、#2 首窗缺口落库（带标记）；次窗 fetch 同样带标记失败，
    // #3..#5 它的补记缺口撞锁耗尽 → storeGapOrPrimary 抛出**已带标记**的错误，正文只描述
    // 次窗那一次请求。旧实现 carryRecordedMark 见 e 已带标记便原样 return，首窗（已落在
    // sync_gaps、水位冻结在它身上）的证据从错误里消失，恢复者只核对次窗的写请求。
    // 清锁 #6 放行（失败来自 catch，不是 finally）。
    const store = await fresh()
    const restore = lockSpan(store, 3, 3)
    try {
      let n = 0
      const t = fakeTask({
        endpoint: 'export.session', maxWindowDays: 1,
        fetch: async () => { n++; throw markedFailure(`窗口${n}`) },
      })
      const e = await runTask(t, ctx(store, {
        rangeOverride: { start: 0, end: 2 * DAY }, sleep: async () => {},
      })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; hint?: string; mayHaveApplied?: boolean })
      expect(e, '补记缺口持续失败必须以错误收尾').not.toBeNull()
      expect(e!.kind, '分类仍是后来那个 Store 失败').toBe('store_locked')
      expect(e!.mayHaveApplied).toBe(true)
      expect(e!.message, '后来那次（次窗）的诊断要在').toMatch(/窗口2/)
      expect(e!.message, '早先窗已记入的标记缺口不得因 e 已带标记而被丢掉').toMatch(/窗口1/)
      expect(e!.message, '两段事实要点名各自来源，别看起来像同一次失败').toMatch(/本轮已记入的标记缺口/)
      expect((e!.message.match(/may_have_applied/g) ?? []).length, '标准提示在正文只出现一份').toBe(1)
      expect((e!.hint ?? '').match(/may_have_applied/g)?.length ?? 0, '标准提示在 hint 只出现一份').toBe(1)
      expect(e!.hint, '原始请求的恢复指令要留住').toMatch(/error\.endpoint/)
      expect(n, '带标记的失败每窗只发一次请求').toBe(2)
    } finally {
      restore()
      await store.close()
    }
  })

  it('多条标记缺口时每条都要进替换错误，并带上各自的窗口区间（CR recheck11 major）', async () => {
    // 事务序：#1 markPending、#2 首窗缺口、#3 次窗缺口（两者都带标记）、#4 第三窗数据窗、
    // #5..#7 第三窗 gapHint 落库耗尽 → 上抛；#8 清锁放行。
    // 旧实现 firstMarkedEvidence 只取第一条、且不带窗口边界：第三窗那次请求的证据整段
    // 消失，恢复者也不知道该按哪个区间去只读核对。
    const store = await fresh()
    const restore = lockSpan(store, 5, 3)
    try {
      let n = 0
      const t = fakeTask({
        endpoint: 'export.session', maxWindowDays: 1,
        fetch: async () => {
          n++
          if (n <= 2) throw markedFailure(`窗口${n}`)
          return {
            rows: [{ id: '3', name: 'C', color: '#333333' }], apiCount: 1,
            gapHint: { reason: 'filter_matched_no_staff' as const, detail: '筛选未命中任何客服' },
          }
        },
      })
      const e = await runTask(t, ctx(store, {
        rangeOverride: { start: 0, end: 3 * DAY }, sleep: async () => {},
      })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean })
      expect(e, 'gapHint 写不进去必须以错误收尾').not.toBeNull()
      expect(e!.kind).toBe('store_locked')
      expect(e!.mayHaveApplied, '标记必须升到顶层').toBe(true)
      expect(e!.message, '第一条标记缺口的诊断要在').toMatch(/窗口1/)
      expect(e!.message, '第二条标记缺口不得被「只取第一条」丢掉').toMatch(/窗口2/)
      expect(e!.message, '每条证据带自己的窗口边界（上海 ISO 两端，与 sync run 的 gaps[].range 同形）')
        .toMatch(/1970-01-01T08:00:00\+08:00 ~ 1970-01-02T08:00:00\+08:00/)
      expect(e!.message, '第二条的区间同样要点名').toMatch(/1970-01-02T08:00:00\+08:00 ~ 1970-01-03T08:00:00\+08:00/)
      expect((e!.message.match(/may_have_applied/g) ?? []).length, '标准提示仍只一份').toBe(1)
      expect(n, '三窗各发一次').toBe(3)
    } finally {
      restore()
      await store.close()
    }
  })

  it('rotated 清锁：第一个任务清锁失败后，其余任务的锁仍要逐个尝试清（CR recheck11 minor）', async () => {
    const { runRotated } = await import('../../src/sync/engine.js')
    const store = await fresh()
    // 事务序：#1 A markPending、#2 B markPending、#3 A 数据窗、#4 B 数据窗、
    // #5..#7 A 的清锁（withStoreRetries 耗尽）、#8 B 的清锁放行。
    // 旧实现 for 循环里 `await` 直接上抛 → B 的锁留在库里，status 永远显示「有人在写」。
    const restore = lockSpan(store, 5, 3)
    try {
      const a = fakeTask({
        id: 'reports.a', reportDayRotation: true, maxWindowDays: 1,
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const b = fakeTask({
        id: 'reports.b', reportDayRotation: true, maxWindowDays: 1,
        fetch: async () => ({ rows: [{ id: '2', name: 'B', color: '#222222' }], apiCount: 1 }),
      })
      const e = await runRotated([a, b], ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean })
      expect(e, '清锁失败仍要以错误收尾').not.toBeNull()
      expect(e!.kind, '上抛的是 A 的清锁失败').toBe('store_locked')
      const locks = await listWatermarks(store)
      expect(locks.get('reports.b')?.lockedBy ?? null, 'A 的清锁失败不得跳过 B 的清锁').toBeNull()
      expect(locks.get('reports.a')?.lockedBy, 'A 的锁确实没清成（错误与实况一致）').not.toBeNull()
      expect(e!.mayHaveApplied, '本轮没有任何标记，不得凭空带标记').not.toBe(true)
    } finally {
      restore()
      await store.close()
    }
  })

  it('catch 合入 + finally 清锁失败（嵌套包装）→ 标准提示在 hint 与 message 都只一份（CR recheck11 minor）', async () => {
    // 事务序：#1 markPending、#2 首窗缺口、#3 次窗数据窗、#4 起一直撞锁（次窗 gapHint 落库
    // 耗尽 + 清锁耗尽）→ 同一条标记提示先被 catch 加一次、再被 finally 的包装加一次。
    const store = await fresh()
    const restore = lockSpan(store, 4)
    try {
      let n = 0
      const t = fakeTask({
        maxWindowDays: 1, endpoint: 'export.session',
        fetch: async () => {
          n++
          if (n === 1) throw markedFailure()
          return {
            rows: [{ id: '2', name: 'B', color: '#222222' }], apiCount: 1,
            gapHint: { reason: 'filter_matched_no_staff' as const, detail: '筛选未命中任何客服' },
          }
        },
      })
      const e = await runTask(t, ctx(store, {
        rangeOverride: { start: 0, end: 2 * DAY }, sleep: async () => {},
      })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; hint?: string; mayHaveApplied?: boolean })
      expect(e, '清锁同样失败时必须以错误收尾').not.toBeNull()
      expect(e!.kind).toBe('store_locked')
      expect(e!.mayHaveApplied).toBe(true)
      expect(e!.message, '两层事实都在（catch 合入过、finally 又失败）')
        .toMatch(/后续步骤/)
      expect(e!.message).toMatch(/清写者锁/)
      expect((e!.message.match(/may_have_applied/g) ?? []).length,
        '嵌套包装后正文不得叠两套话').toBe(1)
      expect((e!.hint ?? '').match(/may_have_applied/g)?.length ?? 0,
        'hint 同样只留一份标准提示，其余诊断提示照旧').toBe(1)
      expect(e!.hint, 'Store 侧的提示不能被去重去掉').toMatch(/等它退出后重试/)
      expect((e!.hint ?? '').match(/等它退出后重试/g)?.length ?? 0,
        '两侧相同的诊断片段合一次，不叠两遍').toBe(1)
    } finally {
      restore()
      await store.close()
    }
  })

  it('标记缺口多于上限时：正文列前 5 条 + 如实报剩余条数并指回 sync status', async () => {
    // 事务序：#1 markPending、#2..#8 七个窗各记一条标记缺口、#9 第八窗数据窗、
    // #10..#12 第八窗 gapHint 落库耗尽 → 上抛、#13 清锁放行。
    // 不设上限会让一条错误带上整段回补的每条缺口（几十条 × 每条约 150 字），读不动。
    const store = await fresh()
    const restore = lockSpan(store, 10, 3)
    try {
      let n = 0
      const t = fakeTask({
        endpoint: 'export.session', maxWindowDays: 1,
        fetch: async () => {
          n++
          if (n <= 7) throw markedFailure(`窗口${n}`)
          return {
            rows: [{ id: '8', name: 'H', color: '#888888' }], apiCount: 1,
            gapHint: { reason: 'filter_matched_no_staff' as const, detail: '筛选未命中任何客服' },
          }
        },
      })
      const e = await runTask(t, ctx(store, {
        rangeOverride: { start: 0, end: 8 * DAY }, sleep: async () => {},
      })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean })
      expect(e, 'gapHint 写不进去必须以错误收尾').not.toBeNull()
      expect(e!.mayHaveApplied, '顶层标记不受截断影响').toBe(true)
      expect((e!.message.match(/窗口\d/g) ?? []).length, '正文最多列 5 条证据').toBe(5)
      expect(e!.message, '剩余条数必须如实报出，不能静默丢').toMatch(/另有 2 条带执行标记的缺口/)
      expect(e!.message, '并指到完整清单的去处').toMatch(/qiyu sync status/)
    } finally {
      restore()
      await store.close()
    }
  })

  it('截断的指路命令复现本次库选择，脱敏连接串走占位符 + 替换契约（CR recheck12 minor）', async () => {
    // 三个形态：普通文件库——定位三件套原样进命令；含密码连接串（PostgreSQL / MySQL）——
    // --db 用占位符（`***` 假密码跑不通）并随文附上替换契约（output.ts 的
    // withDbArgContract）。契约文案不得只写 PostgreSQL（Codex recheck12 P2）：
    // mysql:// 同样走 redactConnString/dbArg，MySQL 截断路径的 note 必须点得到 MySQL。
    const { DB_ARG_REPLACE_NOTE } = await import('../../src/output.js')
    const cases: Array<{
      loc: NonNullable<RunCtx['storeLocation']>; want: string; extra?: string; note?: RegExp
    }> = [
      {
        loc: { db: '/tmp/qiyu-ev/q.duckdb', profileFlag: 'work', backendFlag: 'duckdb' },
        want: 'qiyu sync status --db /tmp/qiyu-ev/q.duckdb --profile work --backend duckdb 的 gaps',
      },
      {
        loc: { db: 'postgres://u:***@h/db', dbArg: '<连接串>', backendFlag: 'postgres' },
        want: "qiyu sync status --db '<连接串>' --backend postgres 的 gaps",
        extra: DB_ARG_REPLACE_NOTE,
        note: /真实的数据库连接串（`postgres:\/\/` 或 `mysql:\/\/` 开头/,
      },
      {
        loc: { db: 'mysql://u:***@h/db', dbArg: '<连接串>', backendFlag: 'mysql' },
        want: "qiyu sync status --db '<连接串>' --backend mysql 的 gaps",
        extra: DB_ARG_REPLACE_NOTE,
        note: /真实的数据库连接串（`postgres:\/\/` 或 `mysql:\/\/` 开头/,
      },
    ]
    for (const { loc, want, extra, note } of cases) {
      const store = await fresh()
      const restore = lockSpan(store, 10, 3)
      try {
        let n = 0
        const t = fakeTask({
          endpoint: 'export.session', maxWindowDays: 1,
          fetch: async () => {
            n++
            if (n <= 7) throw markedFailure(`窗口${n}`)
            return {
              rows: [{ id: '8', name: 'H', color: '#888888' }], apiCount: 1,
              gapHint: { reason: 'filter_matched_no_staff' as const, detail: '筛选未命中任何客服' },
            }
          },
        })
        const e = await runTask(t, ctx(store, {
          rangeOverride: { start: 0, end: 8 * DAY }, sleep: async () => {}, storeLocation: loc,
        })).then(() => null,
          (x: unknown) => x as Error & { mayHaveApplied?: boolean })
        expect(e, 'gapHint 写不进去必须以错误收尾').not.toBeNull()
        expect(e!.message, '指路命令必须复现本次库选择（裸 sync status 会读默认库）').toContain(want)
        expect(e!.message, '不得给裸命令').not.toMatch(/见 qiyu sync status 的 gaps/)
        if (extra !== undefined) {
          expect(e!.message, '占位符必须带替换契约').toContain(extra)
          expect(e!.message, '契约文案要点名数据库类型（不得只写 PostgreSQL）').toMatch(note!)
          expect(e!.message, '旧文案（只写 PostgreSQL 连接串）不得再出现')
            .not.toMatch(/真实的 PostgreSQL 连接串/)
        } else {
          expect(e!.message, '普通路径不带占位符契约').not.toContain(DB_ARG_REPLACE_NOTE)
        }
      } finally {
        restore()
        await store.close()
      }
    }
  })

  it('对照：主失败无执行标记 → 次生失败照旧上抛，不凭空带 mayHaveApplied', async () => {
    const store = await fresh()
    const restore = lockAfter(store, 2)
    try {
      const t = fakeTask({ fetch: async () => { throw new Error('注入：普通取数失败') } })
      const e = await runTask(t, ctx(store, { sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string; mayHaveApplied?: boolean; hint?: string })
      expect(e).not.toBeNull()
      expect(e!.kind).toBe('store_locked')
      expect(e!.mayHaveApplied, '无标记主失败不得凭空带标记').not.toBe(true)
      expect(e!.hint ?? '', 'hint 不得凭空出现 may_have_applied 提示').not.toMatch(/may_have_applied/)
    } finally {
      restore()
      await store.close()
    }
  })
})

describe('规划期 / 预检期的写者锁不得残留（Codex recheck23 P2-1）', () => {
  it('轮转规划到一半失败：已盖锁的任务必须清章，不能把锁留在库里冒充「有人在写」', async () => {
    const { runRotated } = await import('../../src/sync/engine.js')
    const store = await fresh()
    try {
      // A 先规划成功（planRotation 的最后一步 markPending 带上了写者锁）。
      const a = fakeTask({
        id: 'reports.a', reportDayRotation: true, maxWindowDays: 1,
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      // B 在盖锁**之前**就失败（maxWindowDays 非法）→ B 本轮没盖过锁，不得替它清锁建行。
      const b = fakeTask({ id: 'reports.b', reportDayRotation: true, maxWindowDays: 0 })
      const e = await runRotated([a, b], ctx(store)).then(() => null, (x: unknown) => x as Error)
      expect(e, '规划失败必须上抛（不得吞掉）').not.toBeNull()
      expect(e!.message).toMatch(/maxWindowDays 非法/)
      const locks = await listWatermarks(store)
      expect(locks.get('reports.a'), 'A 的规划已完成并盖过锁 → 必须留下状态行').toBeDefined()
      expect(locks.get('reports.a')?.lockedBy ?? null, 'A 的写者锁必须清空').toBeNull()
      expect(locks.get('reports.a')?.lockedAt ?? null, '锁时间同样清空').toBeNull()
      expect(locks.get('reports.a')?.rangeStatus, '清章只清锁列，pending 保持').toBe('pending')
      expect(locks.get('reports.b'), 'B 本轮没盖过锁 → 不得凭空为它建行').toBeUndefined()
    } finally {
      await store.close()
    }
  })

  it('快照预检被本地冷却拦下：写者锁从未盖上（清章侧事务失败也不会有锁残留）', async () => {
    const store = await fresh()
    const gate = new RateGate(store, () => 0)   // 时钟冻结 → 冷却永不到期
    await gate.penalize('reports.overview', 60)
    // 事务序（修复后）：#1 pending 行（不带锁）、#2 起是补记缺口的事务 → 注入撞锁。
    // 修复前：#1 pending 行**带锁**、#2 是 clearLock —— 同一次注入下锁没清成、永久残留。
    const restore = lockSpan(store, 2)
    try {
      const t = fakeTask({
        kind: 'snapshot', table: 'tags',
        fetch: async () => ({ rows: [{ id: '1', name: 'A', color: '#111111' }], apiCount: 1 }),
      })
      const e = await runTask(t, ctx(store, { gate, sleep: async () => {} })).then(() => null,
        (x: unknown) => x as Error & { kind?: string })
      expect(e, '后续事务撞锁耗尽必须上抛').not.toBeNull()
      expect(e!.kind, '上抛的是注入的 store_locked').toBe('store_locked')
      const after = await store.query(
        'SELECT locked_by, locked_at, range_status FROM sync_state WHERE dataset = ?', ['reports.overview'])
      expect(after.rows[0]?.range_status, '被本地冷却拦下也要留下可查的状态行').toBe('pending')
      expect(after.rows[0]?.locked_by, '本轮没有写者动作 → 写者锁不得盖上').toBeNull()
      expect(after.rows[0]?.locked_at, '锁时间同样不得写上').toBeNull()
    } finally {
      restore()
      await store.close()
    }
  })
})
