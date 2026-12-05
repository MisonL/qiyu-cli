// tests/query/dialect.test.ts —— 方言层的 DuckDB 输出快照（原 time-shape.test.ts 的断言迁入）。
//
// DuckDB 分支必须与改造前**逐字相同**：这些字符串是 `db tables`/`query --table` 在
// DuckDB 上运行的 SQL，改动会改变既有库上的行为。SQLite 分支的语义等价由
// dialect-sqlite.test.ts 在真实 sqlite 库上执行验证。
import { describe, it, expect } from 'vitest'
import { dialectFor } from '../../src/query/dialect.js'
import { MAX_SHANGHAI_SAFE_MS } from '../../src/core/time.js'

const duck = dialectFor('duckdb')
const sqlite = dialectFor('sqlite')

describe('dialectFor · DuckDB 输出与改造前逐字一致', () => {
  it('iso-day 形态判据：正则（秒必须存在）+ TRY_CAST 可解析', () => {
    expect(duck.shapePredicates('iso-day', '"stat_date"')).toEqual([
      `regexp_matches("stat_date", '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$')`,
      'TRY_CAST("stat_date" AS TIMESTAMPTZ) IS NOT NULL',
    ])
  })

  it('iso-instant：容忍时区偏移写法；`~` 运算符不得出现（实测不是正则匹配）', () => {
    const clauses = duck.shapePredicates('iso-instant', '"startTime"')
    expect(clauses[0]).toMatch(/Z\|\[\+-\]/)
    expect(clauses.join(' ')).not.toContain('~')
  })

  it('epoch-ms：数值区间，上界 = MAX_SHANGHAI_SAFE_MS', () => {
    expect(duck.shapePredicates('epoch-ms', '"startTime"')).toEqual([
      'TRY_CAST("startTime" AS BIGINT) > 100000000000',
      `TRY_CAST("startTime" AS BIGINT) <= ${MAX_SHANGHAI_SAFE_MS}`,
    ])
  })

  it('区间/覆盖/下界 SQL 逐字快照', () => {
    expect(duck.rangeSql('"t"', '"c"', 'iso-day', ' WHERE X')).toBe(
      'SELECT arg_min("c", TRY_CAST("c" AS TIMESTAMPTZ)) AS mn, arg_max("c", TRY_CAST("c" AS TIMESTAMPTZ)) AS mx FROM "t" WHERE X')
    expect(duck.coverageSql('"t"', '"c"', 'iso-day', ' WHERE X')).toBe(
      'SELECT arg_min("c", TRY_CAST("c" AS TIMESTAMPTZ)) AS mn, arg_max("c", TRY_CAST("c" AS TIMESTAMPTZ)) AS mx, '
      + 'COUNT(DISTINCT timezone(\'Asia/Shanghai\', TRY_CAST("c" AS TIMESTAMPTZ))::DATE) AS days FROM "t" WHERE X')
    expect(duck.coverageSql('"t"', '"c"', 'epoch-ms', '')).toBe(
      'SELECT MIN(TRY_CAST("c" AS BIGINT)) AS mn, MAX(TRY_CAST("c" AS BIGINT)) AS mx, NULL AS days FROM "t"')
    expect(duck.minSql('"t"', '"c"', 'epoch-ms', ' WHERE X')).toBe(
      'SELECT MIN(TRY_CAST("c" AS BIGINT)) AS mn FROM "t" WHERE X')
    expect(duck.instantParam('?')).toBe('TRY_CAST(? AS TIMESTAMPTZ)')
  })
})

describe('dialectFor · SQLite 输出形态', () => {
  it('时间键与形态判据使用子进程注册的函数', () => {
    expect(sqlite.timeKey('"c"', 'epoch-ms')).toBe('qiyu_try_int("c")')
    expect(sqlite.timeKey('"c"', 'iso-day')).toBe('qiyu_julianday("c")')
    expect(sqlite.instantParam('?')).toBe('qiyu_julianday(?)')
    expect(sqlite.shapePredicates('epoch-ms', '"c"')).toEqual([
      'qiyu_try_int("c") > 100000000000',
      `qiyu_try_int("c") <= ${MAX_SHANGHAI_SAFE_MS}`,
    ])
    expect(sqlite.shapePredicates('iso-day', '"c"')[1]).toBe('qiyu_julianday("c") IS NOT NULL')
  })

  it('区间极值用一次 CTE + 标量子查询（参数只出现一次）', () => {
    const sql = sqlite.coverageSql('"t"', '"c"', 'iso-day', ' WHERE q')
    expect(sql).toContain('WITH qiyu_rows AS (SELECT "c" AS qiyu_col FROM "t" WHERE q)')
    expect(sql).toContain('COUNT(DISTINCT qiyu_shanghai_date(qiyu_col)) AS days')
    expect(sql.match(/ WHERE q/g)).toHaveLength(1)
  })

  it('闭集外的后端直接报错（读路径闸门之外的代码 bug）', () => {
    expect(() => dialectFor('oracle' as never)).toThrow(/没有 oracle 的 SQL 方言/)
  })
})

describe('dialectFor · PostgreSQL 输出形态', () => {
  const pg = dialectFor('postgres')

  it('时间键与比较参数：pg_input_is_valid 守卫 + 取整后查 int64（PG≥16）', () => {
    const key = pg.timeKey('"c"', 'epoch-ms')
    expect(key).toContain(`pg_catalog.pg_input_is_valid("c"::text, 'numeric')`)
    expect(key).toContain('pg_catalog.round("c"::numeric)::bigint')
    expect(pg.timeKey('"c"', 'iso-day')).toBe(
      `(CASE WHEN pg_catalog.pg_input_is_valid("c"::text, 'timestamptz') THEN "c"::timestamptz END)`)
    expect(pg.instantParam('?')).toBe('?::timestamptz')
  })

  it('形态判据用 regexp_like（regexp_matches 是集合返回函数，WHERE 里非法）', () => {
    const preds = pg.shapePredicates('iso-day', '"c"')
    expect(preds[0]).toContain('pg_catalog.regexp_like("c", ')
    expect(preds[0]).not.toContain('regexp_matches')
    expect(preds[1]).toBe(`pg_catalog.pg_input_is_valid("c"::text, 'timestamptz')`)
  })

  it('区间极值：CTE 里按比较键排序取原值，参数只出现一次', () => {
    const sql = pg.rangeSql('"t"', '"c"', 'iso-day', ' WHERE q')
    expect(sql).toContain('WITH qiyu_rows AS (SELECT "c" AS qiyu_col')
    expect(sql).toContain('ORDER BY qiyu_key ASC LIMIT 1')
    expect(sql.match(/ WHERE q\b/g)).toHaveLength(1)
  })
})
