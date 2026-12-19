// tests/store/migration-resume.test.ts —— 重建型迁移的**自恢复**（Codex recheck23 P2-3）。
//
// 背景：MySQL 的 DDL 是**隐式提交**的 —— 「建临时表 → 拷数据 → 删旧表 → 改名」这类迁移
// 被中途杀掉时，前面的 DDL 已经落库，事务回滚不回来。下一次 `store init` 重放同一条迁移时，
// 库里只多了一个 `sync_gaps_v10`：它可能是残留副本（旧表还在、数据完好），也可能是**唯一
// 一份数据**（旧表已删、只剩改名没做）。旧实现两种都当「正常重建」跑 → 直接失败，
// README 只能写「删掉整库重建」（丢光同步数据）。
//
// 本文件在**真 DuckDB 库**上把两种中断态造出来，再跑一次 init 验证非破坏性恢复。
// ⚠️ DuckDB 自身的 DDL 是事务性的（不会自己留下半截状态），这里的价值在于验证**判据与
// 恢复路径**（迁移正文里的分支），而不是复现 MySQL 的隐式提交 —— MySQL 侧由
// `tests/store/mysql-integration.test.ts` 在 CI 的 mysql:8.4 容器里覆盖同样的两个形态。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import type { Store, StoreConfig } from '../../src/store/types.js'

// L1 对冲：真库冷启动偶发 >5s。
vi.setConfig({ testTimeout: 20_000 })

let dir = ''
let cfg: StoreConfig
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-migresume-'))
  cfg = { backend: 'duckdb', path: join(dir, 'q.db'), readOnlyRetryMs: 30000, batchSize: 1000 }
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** 建库并跑满迁移（schema_version=10）。 */
async function fresh(): Promise<Store> {
  const s = await createDuckDbStore(cfg, 'rw')
  await s.init()
  return s
}

/** 一条缺口行（sync_gaps 的 v10 列集：主键含 reason）。 */
const GAP_ROW = {
  dataset: 'reports.overview', range_start: '0', range_end: '1',
  reason: 'fetch_failed', recorded_at: '2026-01-01T00:00:00.000Z', detail: '注入的缺口',
}

/** 把库改造成「v10 迁移被中断」的形态，并把 schema_version 退回 9（强制重放）。 */
async function interruptV10(s: Store, mode: 'only_temp' | 'stale_temp'): Promise<void> {
  await s.upsert('sync_gaps', [GAP_ROW])
  if (mode === 'only_temp') {
    // 中断点在「删旧表」之后、「改名」之前：数据只在临时表里。
    await s.query('ALTER TABLE "sync_gaps" RENAME TO "sync_gaps_v10"')
  } else {
    // 中断点在「拷数据」之后、「删旧表」之前：旧表完好，临时表是残留副本。
    await s.query('CREATE TABLE "sync_gaps_v10" AS SELECT * FROM "sync_gaps"')
  }
  await s.query('DELETE FROM "schema_version" WHERE "version" = 10')
}

describe('v10 重建迁移的自恢复（Codex recheck23 P2-3）', () => {
  it('只剩临时表（旧表已删）→ init 改名收尾，数据一条不少', async () => {
    const s = await fresh()
    await interruptV10(s, 'only_temp')
    await s.close()

    // 重开并 init：v10 重放，必须认出「数据只在临时表里」→ 改名收尾（不是重建：重建拷不出数据）。
    const s2 = await createDuckDbStore(cfg, 'rw')
    await s2.init()
    const rows = await s2.query('SELECT dataset, reason, detail FROM "sync_gaps"')
    expect(rows.rows.length, '缺口行必须一条不少地活下来').toBe(1)
    expect(rows.rows[0]!.reason).toBe('fetch_failed')
    expect(rows.rows[0]!.detail).toBe('注入的缺口')
    const tmp = await s2.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_name = 'sync_gaps_v10'")
    expect(tmp.rows.length, '临时表必须已经改名收尾（不得残留）').toBe(0)
    const sv = await s2.query('SELECT MAX(version) AS v FROM "schema_version"')
    expect(Number(sv.rows[0]!.v), '版本必须推进到 10').toBe(10)
    await s2.close()
  })

  it('旧表完好 + 残留临时表 → init 丢弃残留重建，缺口不丢不重', async () => {
    const s = await fresh()
    await interruptV10(s, 'stale_temp')
    await s.close()

    const s2 = await createDuckDbStore(cfg, 'rw')
    await s2.init()
    const rows = await s2.query('SELECT dataset, reason FROM "sync_gaps"')
    expect(rows.rows.length, '重建后不得出现重复行').toBe(1)
    expect(rows.rows[0]!.reason).toBe('fetch_failed')
    const tmp = await s2.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_name = 'sync_gaps_v10'")
    expect(tmp.rows.length, '残留临时表必须被清掉').toBe(0)
    const sv = await s2.query('SELECT MAX(version) AS v FROM "schema_version"')
    expect(Number(sv.rows[0]!.v)).toBe(10)
    await s2.close()
  })

  it('正常路径不受影响：init 之后 sync_gaps 在、临时表不在', async () => {
    const s = await fresh()
    const rows = await s.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_name IN ('sync_gaps', 'sync_gaps_v10')")
    const names = rows.rows.map((r) => String(r.table_name)).sort()
    expect(names).toEqual(['sync_gaps'])
    await s.close()
  })
})

describe('v10 自恢复的形态判据（Codex recheck24 P2）', () => {
  it('同名 view 占住 sync_gaps_v10 → init 停手点名，一条 DDL 都没发，数据不动、版本不推进', async () => {
    const s = await fresh()
    await s.upsert('sync_gaps', [GAP_ROW])
    await s.query('CREATE VIEW "sync_gaps_v10" AS SELECT * FROM "sync_gaps"')
    await s.query('DELETE FROM "schema_version" WHERE "version" = 10')
    await s.close()

    const s2 = await createDuckDbStore(cfg, 'rw')
    await expect(s2.init()).rejects.toThrow(/同名但不是基表的对象 sync_gaps_v10（实际是 sync_gaps_v10，类型 VIEW）/)
    // 旧表与数据完好；view 原样还在（没有对它发 DROP/RENAME —— 旧实现正是在这里撞「对象类型不对」）
    const rows = await s2.query('SELECT dataset, reason FROM "sync_gaps"')
    expect(rows.rows.length).toBe(1)
    const v = await s2.query(
      "SELECT table_type FROM information_schema.tables WHERE table_schema = 'main' AND table_name = 'sync_gaps_v10'")
    expect(v.rows[0]?.table_type).toBe('VIEW')
    const sv = await s2.query('SELECT MAX(version) AS v FROM "schema_version"')
    expect(Number(sv.rows[0]!.v), '失败不推进版本 → 下次 init 仍会重放').toBe(9)
    await s2.close()
  })

  it('大小写变体名的残留临时表（DuckDB 里就是同一个对象）→ 仍按残留丢弃重建，不误报冲突', async () => {
    const s = await fresh()
    await s.upsert('sync_gaps', [GAP_ROW])
    await s.query('CREATE TABLE "SYNC_GAPS_V10" AS SELECT * FROM "sync_gaps"')
    await s.query('DELETE FROM "schema_version" WHERE "version" = 10')
    await s.close()

    const s2 = await createDuckDbStore(cfg, 'rw')
    await s2.init()
    const rows = await s2.query('SELECT dataset, reason FROM "sync_gaps"')
    expect(rows.rows.length, '重建后不丢不重').toBe(1)
    expect(rows.rows[0]!.reason).toBe('fetch_failed')
    const tmp = await s2.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_name = 'sync_gaps_v10'")
    expect(tmp.rows.length, '变体名残留表必须被清掉').toBe(0)
    await s2.close()
  })
})
