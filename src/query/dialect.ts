// src/query/dialect.ts —— 读路径**生成式 SQL** 的方言层（C2-read D10，唯一决策点）。
//
// `query --table` / `db tables` / `db describe` / `stats fields` 的 SQL 都由可信代码按
// `TABLES` 声明拼出；同一份语义必须在 DuckDB 与 SQLite 上给出同一个结果。两处方言差
// 不能散落到调用点（接第三个后端时必漂移），所以集中在这里：
//
//   · 时间形态谓词（原 `query/time-shape.ts` 的**唯一事实源**，整体迁入）：
//     DuckDB `TRY_CAST`/`regexp_matches`，SQLite `qiyu_try_int`/`julianday`/`regexp_matches`
//     （后三个是读子进程里注册的函数，语义见 sqlite-read-child.mjs）。
//   · 时间比较键：DuckDB TIMESTAMPTZ，SQLite `julianday`（对 `…Z`、`…+08:00`、无毫秒
//     三种写法给出同一时刻；脏值 NULL —— 2026-12-02 实测）。
//   · 区间极值：DuckDB `arg_min/arg_max`（按时刻排序、返回原值）；SQLite 没有该聚合，
//     用**一次** CTE + 标量子查询（参数占位符只出现一次，参数顺序不受影响）。
//   · 自然日：DuckDB `timezone('Asia/Shanghai', key)::DATE`；SQLite `date(x,'+8 hours')`。
//
// 三条实测约束（原 time-shape.ts 的注释，逐条保留）：
//   · epoch-ms 也必须有数值判据（正确性审查 F5）：`TRY_CAST IS NULL` 只挡非数字，
//     `-1`（七鱼「无值」哨兵）、秒级 / 微秒级误写全部「合法」—— 会让 time_range
//     声称数据从 1970 年开始。写路径对秒级时间戳已有同口径丢弃（`reports.ts` 的
//     `n <= 1e11`）。
//   · epoch-ms 上界是 `MAX_SHANGHAI_SAFE_MS` 而不是 `MAX_DATE_MS`（F 维度审查 gap 2）：
//     回显要加上海偏移，差这 8 小时就会在 `shanghaiIso` 里抛 `RangeError` ——
//     「形状合格」必须 ⊆「能回显」。
//   · iso 两形态：用 `regexp_matches`，不要用 `~`（实测 DuckDB 1.5.6-r.1 的 `~`
//     不是正则匹配，会把所有行都滤掉）；秒必须存在；正则之外还要可解析判据
//     （正确性审查 F3：`'2026-10-14T02:00Z'` 过得了宽松正则却 cast 不了）。
import { MAX_SHANGHAI_SAFE_MS } from '../core/time.js'
import type { BackendName } from '../store/types.js'
import type { TimeColumnKind } from '../store/schema.js'

export interface QueryDialect {
  readonly backend: BackendName
  /** 时间比较/排序键（脏值 → NULL）。`col` 是已加双引号的列表达式。 */
  timeKey(col: string, kind: TimeColumnKind): string
  /** 时间谓词右侧的参数表达式（`placeholder` 为 `?`）。epoch-ms 两侧相同。 */
  instantParam(placeholder: string): string
  /** 时间形态谓词（WHERE 片段，调用方用 AND 连接）。 */
  shapePredicates(kind: TimeColumnKind, col: string): string[]
  /** 区间极值（db tables/describe）：`{mn,mx}` 单行；`where` 已含 ` WHERE` 前缀。 */
  rangeSql(table: string, col: string, kind: TimeColumnKind, where: string): string
  /** 覆盖统计（query --table 的 data_coverage）：`{mn,mx,days}` 单行。 */
  coverageSql(table: string, col: string, kind: TimeColumnKind, where: string): string
  /** 下界查询（只给 --until 时解析缺省下界）：`{mn}` 单行。 */
  minSql(table: string, col: string, kind: TimeColumnKind, where: string): string
}

const ISO_SHAPES: Record<'iso-day' | 'iso-instant', string> = {
  'iso-day': '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$',
  'iso-instant': '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$',
}

function duckdbRepr(col: string, kind: TimeColumnKind): string {
  return kind === 'epoch-ms'
    ? `TRY_CAST(${col} AS BIGINT)`
    : `TRY_CAST(${col} AS TIMESTAMPTZ)`
}

const DUCKDB: QueryDialect = {
  backend: 'duckdb',
  timeKey: (col, kind) => duckdbRepr(col, kind),
  instantParam: (p) => `TRY_CAST(${p} AS TIMESTAMPTZ)`,
  shapePredicates(kind, col) {
    if (kind === 'epoch-ms') {
      const n = duckdbRepr(col, kind)
      return [`${n} > 100000000000`, `${n} <= ${MAX_SHANGHAI_SAFE_MS}`]
    }
    // ⚠️ 秒必须存在（`:[0-9]{2}` 不可选）；正则在两种方言上是同一份字符串。
    return [
      `regexp_matches(${col}, '${ISO_SHAPES[kind]}')`,
      `${duckdbRepr(col, kind)} IS NOT NULL`,
    ]
  },
  rangeSql(table, col, kind, where) {
    const agg = kind === 'epoch-ms'
      ? `MIN(${duckdbRepr(col, kind)}) AS mn, MAX(${duckdbRepr(col, kind)}) AS mx`
      : `arg_min(${col}, ${duckdbRepr(col, kind)}) AS mn, arg_max(${col}, ${duckdbRepr(col, kind)}) AS mx`
    return `SELECT ${agg} FROM ${table}${where}`
  },
  coverageSql(table, col, kind, where) {
    const agg = kind === 'epoch-ms'
      ? `MIN(${duckdbRepr(col, kind)}) AS mn, MAX(${duckdbRepr(col, kind)}) AS mx`
      : `arg_min(${col}, ${duckdbRepr(col, kind)}) AS mn, arg_max(${col}, ${duckdbRepr(col, kind)}) AS mx`
    // ⚠️ 自然日必须按**自然日**去重（正确性审查 F6）：同一上海日可能有两种 ISO 写法，
    // 按字符串数会把一天算成两天；非日粒度的时间列输出 NULL。
    const days = kind === 'iso-day'
      ? `, COUNT(DISTINCT timezone('Asia/Shanghai', ${duckdbRepr(col, kind)})::DATE) AS days`
      : ', NULL AS days'
    return `SELECT ${agg}${days} FROM ${table}${where}`
  },
  minSql(table, col, kind, where) {
    const mn = kind === 'epoch-ms'
      ? `MIN(${duckdbRepr(col, kind)})`
      : `arg_min(${col}, ${duckdbRepr(col, kind)})`
    return `SELECT ${mn} AS mn FROM ${table}${where}`
  },
}

const SQLITE: QueryDialect = {
  backend: 'sqlite',
  // 实测：julianday 对三种 ISO 写法给出同一时刻，脏值 NULL；`date(x,'+8 hours')`
  // 给出上海日历日（`…+08:00` 写法也按 UTC 解析后加 8 小时，结果正确）。
  timeKey: (col, kind) => (kind === 'epoch-ms' ? `qiyu_try_int(${col})` : `julianday(${col})`),
  instantParam: (p) => `julianday(${p})`,
  shapePredicates(kind, col) {
    if (kind === 'epoch-ms') {
      const n = `qiyu_try_int(${col})`
      return [`${n} > 100000000000`, `${n} <= ${MAX_SHANGHAI_SAFE_MS}`]
    }
    return [
      `regexp_matches(${col}, '${ISO_SHAPES[kind]}')`,
      `julianday(${col}) IS NOT NULL`,
    ]
  },
  rangeSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(qiyu_try_int(${col})) AS mn, MAX(qiyu_try_int(${col})) AS mx FROM ${table}${where}`
    }
    // 标量子查询按时刻排序、返回原值（arg_min 的等价）；CTE 让 where 的 `?` 只出现一次。
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows ORDER BY julianday(qiyu_col) ASC LIMIT 1) AS mn, '
      + '(SELECT qiyu_col FROM qiyu_rows ORDER BY julianday(qiyu_col) DESC LIMIT 1) AS mx'
  },
  coverageSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(qiyu_try_int(${col})) AS mn, MAX(qiyu_try_int(${col})) AS mx, NULL AS days FROM ${table}${where}`
    }
    const days = kind === 'iso-day'
      ? `, COUNT(DISTINCT date(qiyu_col, '+8 hours')) AS days`
      : ', NULL AS days'
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows ORDER BY julianday(qiyu_col) ASC LIMIT 1) AS mn, '
      + `(SELECT qiyu_col FROM qiyu_rows ORDER BY julianday(qiyu_col) DESC LIMIT 1) AS mx${days} `
      + 'FROM qiyu_rows'
  },
  minSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(qiyu_try_int(${col})) AS mn FROM ${table}${where}`
    }
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows ORDER BY julianday(qiyu_col) ASC LIMIT 1) AS mn'
  },
}

const DIALECTS: Record<'duckdb' | 'sqlite', QueryDialect> = { duckdb: DUCKDB, sqlite: SQLITE }

/** 按后端取方言（唯一入口）。 */
export function dialectFor(backend: BackendName): QueryDialect {
  const d = DIALECTS[backend as 'duckdb' | 'sqlite']
  if (d === undefined) {
    // 闭集之外的后端（C2-pg/mysql 未交付）：读路径能力闸门会先拒绝，走到这里是代码 bug。
    throw new Error(`读路径没有 ${backend} 的 SQL 方言（只有 duckdb / sqlite）`)
  }
  return d
}
