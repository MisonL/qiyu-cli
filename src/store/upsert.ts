// src/store/upsert.ts —— upsert 的**行规划与 SQL 生成**，DuckDB / SQLite 两后端共用。
//
// ⚠️ 为什么抽出来（C2-core D6 的同族理由）：同批重复主键收敛、键按存储类型归一化、
// 「仅主键列 → DO NOTHING」这些是**语义**而不是方言；两条实现各写一份，迟早漂移出
// 「同一批数据在两个后端写入结果不同」。方言的差异（参数硬顶、驱动 API）留在各自实现。
import type { TableDef } from './schema.js'

/** usage 错误（退出码 2）：与各 store 实现的本地 usage() 同形（kind 供 thrownToExit 归 usageFail）。 */
export function usageError(msg: string): Error {
  const e = new Error(msg)
  ;(e as { kind?: string }).kind = 'usage'
  return e
}

/** 每行必须提供该表完整列集（不多不少），非空列不得 null。 */
export function assertUpsertRows(t: TableDef, rows: Record<string, unknown>[]): void {
  if (rows.length === 0) return
  const cols = t.columns.map((x) => x.name)
  for (let i = 0; i < rows.length; i++) {
    const keys = Object.keys(rows[i])
    for (const k of keys) if (!cols.includes(k)) throw usageError(`未知列：${k}（表 ${t.name}）`)
    for (const cd of t.columns) {
      if (!(cd.name in rows[i])) throw usageError(`表 ${t.name} 缺少列：${cd.name}`)
      // ⚠️ `undefined` 不是值（Codex 2026-12-01 评审 major）：SQLite 的 INTEGER PRIMARY KEY
      // 会把绑进来的 NULL 当成「未提供」并自动分配行号，静默写出一条错误版本行；
      // DuckDB 则是 NOT NULL 报错。统一按「缺列」在触库前拒绝，两后端同口径。
      if (rows[i][cd.name] === undefined) throw usageError(`表 ${t.name} 的列 ${cd.name} 不能为 undefined（缺值请显式给 null，或确认该列是否必填）`)
      if (rows[i][cd.name] === null && !cd.nullable) throw usageError(`列 ${cd.name} 不允许 null（表 ${t.name}）`)
    }
  }
}

export interface UpsertPlan {
  cols: string[]
  /** 非主键列（`DO UPDATE SET` 的目标）；为空 → `DO NOTHING`。 */
  nonKey: string[]
  conflictAction: string
  /** 引号化后的主键列表（`ON CONFLICT (…)` 的内容）。 */
  quotedPk: string
  /** 同批收敛后的行：**后出现的主键获胜**（与逐条写入的直觉一致，与 batchSize 无关）。 */
  uniq: Record<string, unknown>[]
}

/**
 * 规划一次 upsert：列集校验 → 同批重复主键收敛 → 生成冲突动作。
 *
 * ⚠️ 键必须按**列的存储类型**归一化，不能按 JS 的 typeof：VARCHAR 主键列里
 * number 1 与 string '1' 存进去是同一个值；数值列（今天只有 schema_version.version
 * 是 INTEGER）用 BigInt 归一化整数串，既不把 '01' 与 1 分成两键，也不因 Number
 * 丢精度把两个不同的大整数误合成一个。非整数形态（病态输入）退回 Number。
 * 这段判据早先在 `duckdb.ts` 的 `doUpsert` 里，C2-core 原样迁出，两后端共用。
 */
export function planUpsert(t: TableDef, rows: Record<string, unknown>[]): UpsertPlan {
  assertUpsertRows(t, rows)
  const cols = t.columns.map((x) => x.name)
  const nonKey = cols.filter((x) => !t.primaryKey.includes(x))
  // 只有主键列的表（schema_version）写 `DO NOTHING`：`DO UPDATE SET ` 空集是语法错误，
  // 且「只有主键」的行没有可更新的列，冲突即已存在。
  const conflictAction = nonKey.length > 0
    ? `DO UPDATE SET ${nonKey.map((x) => `"${x}" = excluded."${x}"`).join(', ')}`
    : 'DO NOTHING'
  const quotedPk = t.primaryKey.map((x) => `"${x}"`).join(', ')

  const pkTypes = t.primaryKey.map((c) => t.columns.find((x) => x.name === c)!.type)
  const isNumeric = (ty: string) => /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|FLOAT|REAL|DOUBLE|DECIMAL)/i.test(ty)
  const normKey = (v: unknown, ty: string): string => {
    const raw = typeof v === 'bigint' ? v.toString() : String(v)
    if (!isNumeric(ty)) return raw
    const s = raw.trim()
    if (/^[+-]?\d+$/.test(s)) {
      try { return BigInt(s).toString() } catch { /* 超出 BigInt 范围，退回 Number */ }
    }
    return String(Number(s))
  }
  const seen = new Map<string, number>()
  const uniq: Record<string, unknown>[] = []
  for (const r of rows) {
    // 用 JSON.stringify 序列化元组，不用分隔符 join：多列 VARCHAR 主键时 delimiter
    // 区分不了复合列自身的值（如 `a,b:c` 与 `a:b,c` 撞 key）。
    const k = JSON.stringify(t.primaryKey.map((c, idx) => normKey(r[c], pkTypes[idx]!)))
    const at = seen.get(k)
    if (at === undefined) { seen.set(k, uniq.length); uniq.push(r) } else uniq[at] = r
  }
  return { cols, nonKey, conflictAction, quotedPk, uniq }
}

/** 生成一条多值 INSERT；`rowCount` 行为本语句写入的行数。 */
export function upsertSql(t: TableDef, plan: UpsertPlan, rowCount: number): string {
  const quoted = plan.cols.map((x) => `"${x}"`).join(', ')
  const placeholders = Array.from({ length: rowCount }, () => `(${plan.cols.map(() => '?').join(', ')})`).join(', ')
  return `INSERT INTO "${t.name}" (${quoted}) VALUES ${placeholders} ON CONFLICT (${plan.quotedPk}) ${plan.conflictAction}`
}

/** 批量参数展开（行序 × 列序），先转 null。 */
export function upsertParams(plan: UpsertPlan, batch: Record<string, unknown>[]): unknown[] {
  return batch.flatMap((r) => plan.cols.map((k) => r[k] ?? null))
}
