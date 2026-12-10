// tests/helpers/store-fixtures.ts —— 跨测试文件共用的**真库夹具**（合成数据）。
//
// 为什么单独一个文件：queue 的组名解析与图例守卫都要一份只含 staff_groups 的 DuckDB，
// 各写一遍就会分叉（列名/权限/关闭时机任一漂移，两边的「能跑」结论就不是同一件事）。
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createDuckDbStore } from '../../src/store/duckdb.js'

/**
 * 建一个只含 staff_groups 的 DuckDB 夹具（建完即关：读侧才能拿锁）。
 * `synchronized_at` 是表的必填列（store 层 assertRows 会校验），夹具统一给同一个水位。
 */
export async function seedStaffGroupsDb(
  path: string, rows: Array<{ id: number | string; name: string; synchronized_at?: string }>,
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true })
  const s = await createDuckDbStore(
    { backend: 'duckdb', path, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  try {
    await s.init()
    await s.upsert('staff_groups',
      rows.map(r => ({ ...r, synchronized_at: r.synchronized_at ?? '2026-12-01T00:00:00.000Z' })))
  } finally {
    await s.close()
  }
}
