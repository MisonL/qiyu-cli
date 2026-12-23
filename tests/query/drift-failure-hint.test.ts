// tests/query/drift-failure-hint.test.ts —— `driftFailureFor` 表分支的恢复命令（recheck28 收尾 K1）。
//
// 此前 `storeInitCommand` 在这里的渲染没有测试钉住：删掉这里的渲染、或把
// `loc.dbArg ?? loc.db` 写坏（含密码的连接串会退化成回显 `***@` 的死命令），测试全绿。
// 同类缺口另一处（只读沙箱打开失败的兜底）在 `tests/query/sandbox.test.ts` 的缺库用例补钉。
//
// 为什么只有直接调用、没有端到端用例（2026-12-23 真 DuckDB 探针实测）：
//   · 只删声明表（schema_version 在）→ 被 `tableUsableProblem` 的「数据库中缺表」拦下（exit 1）；
//   · 只删 schema_version（表都在）→ 被「数据库结构不完整（缺表）」拦下（exit 1）；
//   · 两者都删 → 同上（exit 1）。
//   三种常见缺表状态都到不了本分支，所以端到端拿不到它。它是**预检与 binder 结论不一致**时的
//   兜底（如预检之后、prepare 之前表被外部进程删除），一旦命中仍必须给出可执行且指向本次库的命令。
//   同函数的列分支是活的：`tests/commands/query.test.ts`「库漂移（声明列被删）」端到端覆盖。
//
// 两条原生报文逐字取自该次探针（真 DuckDB，`DROP TABLE "staff_quality"` 之后）：
//   · Catalog：`SELECT staff_quality.category FROM sessions JOIN staff_quality ON 1=1`
//   · Binder ：`SELECT staff_quality.category FROM sessions`
import { describe, beforeEach, afterEach, expect, vi } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { driftFailureFor, emitQueryFailure } from '../../src/query/errors.js'
import { tableByName } from '../../src/store/schema.js'
import { DB_ARG_PLACEHOLDER, storeLocationOf, type StoreLocation } from '../../src/output.js'

const PATH = '/tmp/qiyu-drift-k1.d.db'
const TABLE = 'staff_quality'
const declared = tableByName(TABLE)
if (declared === undefined) throw new Error(`TABLES 里没有 ${TABLE} —— 本用例的前提不成立`)

const CATALOG_MSG = 'Catalog Error: Table with name staff_quality does not exist!\n'
  + 'Did you mean "staff"?\n\nLINE 1: SELECT staff_quality.category FROM sessions JOIN staff_quality ON 1=1\n'
  + '                                                         ^'
const REFERENCED_MSG = 'Binder Error: Referenced table "staff_quality" not found!\n'
  + 'Candidate tables: "sessions"\n\nLINE 1: SELECT staff_quality.category FROM sessions\n'
  + '               ^'
// 同一库（全声明表）里删另一张声明表采到的真报文：候选表是 `knowledge_points` ——
// 名字有意不是 `staff_quality`，不该被本表的漂移判定劫持。
const OTHER_MSG = 'Catalog Error: Table with name knowledge_items does not exist!\n'
  + 'Did you mean "knowledge_points"?\n\nLINE 1: SELECT * FROM knowledge_items\n'
  + '                      ^'

/** 沙箱的实际包装形态（`sandbox.ts` 的 `mapPrepareError` 与执行期出口）：中文消息 + 原生挂在 cause。 */
const asSandboxError = (native: string): Error => {
  const e = new Error(`SQL 无法执行：${native}`)
  ;(e as { cause?: Error }).cause = new Error(native)
  return e
}
const loc = (over: Partial<StoreLocation> = {}): StoreLocation & { db: string } =>
  ({ db: PATH, dbArg: PATH, profile: 'alpha', backend: 'duckdb', ...over })

let out = ''
let err = ''
beforeEach(() => { out = ''; err = ''; captureSinks((s) => { out += s }, (s) => { err += s }) })
afterEach(() => { vi.restoreAllMocks() })

describe('driftFailureFor 表分支：恢复命令走唯一渲染器（K1）', () => {
  for (const [label, native] of [['Catalog Error', CATALOG_MSG], ['Binder Referenced table', REFERENCED_MSG]] as const) {
    it(`${label} 形态 → 两条命令都带本次 --profile 与 --backend`, () => {
      const r = driftFailureFor(declared, asSandboxError(native), loc())
      expect(r, '该形态必须命中表分支').not.toBeNull()
      expect(r?.kind).toBe('usage')
      expect(r?.retryable, '库漂移不是重试能解决的').toBe(false)
      expect(r?.message).toBe(`表 ${TABLE} 在库中不存在——与 TABLES 声明漂移（表被删或建库不完整）`)
      expect(r?.hint).toContain(`qiyu db describe ${TABLE} --db ${PATH} --profile alpha --backend duckdb`)
      expect(r?.hint).toContain(`qiyu store init --db ${PATH} --profile alpha --backend duckdb`)
      // c320280 的诚实限定：此前暗示「store init 能修」，实测迁移已跑完时它不会重建已删的表。
      expect(r?.hint).toContain('只补未执行的迁移，不重建已删的表')
    })
  }

  it('无旗标档位（内置 default + 配置派生后端）→ 命令只带 --db，不凭空造旗标', () => {
    const r = driftFailureFor(declared, asSandboxError(CATALOG_MSG), { db: PATH })
    expect(r?.hint).toContain(`qiyu store init --db ${PATH}`)
    expect(r?.hint).not.toContain('--profile')
    expect(r?.hint).not.toContain('--backend')
  })

  it('含密码的连接串取 dbArg 占位符：命令里不得出现脱敏串', () => {
    // `storeLocationOf` 的口径：`db` 是展示用的脱敏串，`dbArg` 才是命令该写的占位符。
    // 写成 `storeInitCommand(loc.db, ...)` 会渲染出 `postgres://u:***@h/qiyu` —— 逐字执行必认证失败。
    const r = driftFailureFor(declared, asSandboxError(CATALOG_MSG), loc({
      db: 'postgres://u:***@h/qiyu', dbArg: DB_ARG_PLACEHOLDER, backend: 'postgres',
    }))
    expect(r?.hint).toContain(
      `qiyu store init --db '${DB_ARG_PLACEHOLDER}' --profile alpha --backend postgres`)
    expect(r?.hint, '脱敏串不能进命令').not.toContain('***@')
  })

  it('占位符经唯一错误出口后仍带替换契约（hint 是给 Agent 逐字执行的）', () => {
    // 定位由 `storeLocationOf` 真实产出（口令只在假连接串里，与 `tests/store/pg-config.test.ts`
    // 同一约定）：`db` 得脱敏串、`dbArg` 得占位符。原先写死的假 `db` 里没有口令，
    // 「不得漏出口令」那条断言恒真（recheck28 K1 复评 P3-2）。
    const located = storeLocationOf('postgres://u:secret@h/qiyu', 'alpha', 'postgres')
    const r = driftFailureFor(declared, asSandboxError(CATALOG_MSG), located)
    expect(emitQueryFailure(r!)).toBe(2)
    const hint = String((JSON.parse(out) as { error: { hint?: string } }).error.hint)
    // 契约串由 `fail()` 的 `withDbArgContract` 补（`output.ts` 唯一实现点）。
    expect(hint).toContain('真实的数据库连接串')
    expect(hint).toContain(`qiyu store init --db '${DB_ARG_PLACEHOLDER}'`)
    expect(out, '出口不得漏出口令').not.toContain('secret')
    expect(out, '脱敏串不得替代占位符进命令').not.toContain('***@')
  })

  it('缺失名属于别的声明表 → 不判成本表漂移（交回原生分派）', () => {
    expect(driftFailureFor(declared, asSandboxError(OTHER_MSG), loc())).toBeNull()
  })

  it('判据只吃 cause 上的原生原文：包装文案里嵌一句就命中 → 必须是 null（防伪锚点）', () => {
    // 表名/列名是外部输入，`duckDbSaysMissingName` 把特征句锚在报文开头正是为此（2026-11-01）。
    // 若哪天改成整条子串搜，包装文案里引用过的字样会自己造出一条「漂移」结论。
    expect(driftFailureFor(declared, new Error(`表不存在提示：${CATALOG_MSG}`), loc())).toBeNull()
  })
})
