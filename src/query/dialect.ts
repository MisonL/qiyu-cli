// src/query/dialect.ts —— 读路径**生成式 SQL** 的方言层（C2-read D10，唯一决策点）。
//
// `query --table` / `db tables` / `db describe` / `stats fields` 的 SQL 都由可信代码按
// `TABLES` 声明拼出；同一份语义必须在 DuckDB 与 SQLite 上给出同一个结果。两处方言差
// 不能散落到调用点（接第三个后端时必漂移），所以集中在这里：
//
//   · 时间形态谓词（原 `query/time-shape.ts` 的**唯一事实源**，整体迁入）：
//     DuckDB `TRY_CAST`/`regexp_matches`，SQLite `qiyu_try_int`/`qiyu_julianday`/`regexp_matches`
//     （都是读子进程里注册的函数，语义见 sqlite-read-child.mjs）。
//   · 时间比较键：DuckDB TIMESTAMPTZ（严格解析，`2026-02-30` 为 NULL），SQLite 用
//     子进程注册的 `qiyu_julianday`（**严格日历**、返回 epoch 微秒比较键，与 DuckDB 同口径）——
//     原生 `julianday()` 会把 `2026-02-30` 滚成 3 月 2 日（2026-12-02 实测），同一脏值会在
//     两个后端一边算合法、一边算脏值；微秒键是双精度精确量级（2^53 微秒 ≈ 285 年），毫秒/微秒级边界可精确比较。
//   · 区间极值：DuckDB `arg_min/arg_max`（按时刻排序、返回原值）；SQLite 没有该聚合，
//     用**一次** CTE + 标量子查询（参数占位符只出现一次，参数顺序不受影响）。
//     ⚠️ 标量子查询一律 `ORDER BY 比较键`（纪元则 `WHERE 键 IS NOT NULL`），不对原值
//     用 MIN/MAX/ORDER BY：SQLite 按**存储类型**排序（任何数 < 任何文本，文本按字典
//     序），纪元文本与数字混排、ISO 文本按字典序两种形态都会选错（2026-12-02 实测）。
//   · 自然日：DuckDB `timezone('Asia/Shanghai', key)::DATE`；SQLite 子进程注册的
//     `qiyu_shanghai_date`（由严格比较键算上海日历日；原生 `date()` 同样会滚动非法日期，
//     且对 5 位以上小数秒截断）。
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
  /**
   * 上海自然日索引（自 1970-01-01 起的天数，整数）：`sync coverage` 的**唯一**分桶口径。
   * Shanghai 是固定 UTC+8（无夏令时），纯算术与 `shanghaiDayKey`（Intl）逐毫秒一致：
   *   day = FLOOR((epoch_ms(value) + 8h) / 24h)
   * 脏值/形态不合格 → NULL（调用方用 shapePredicates 排除）。返回的整除用 `/ … .0`
   * 强制浮点再 FLOOR —— 三种后端的整数除法语义不同（PG 截断、SQLite 截断、DuckDB 浮点）。
   */
  dayBucketExpr(col: string, kind: TimeColumnKind): string
  /**
   * `query --custom-field` 的聚合 SELECT（唯一实现点，spec D3）：
   *   · 展开 `sessions.payload.customFiled` 数组（仅当它是数组），只保留 `name` 精确
   *     等于参数位的项；
   *   · **按 code 单行聚合**：`sessions` = COUNT(DISTINCT session_id)（同一会话同 code
   *     只计一次），`descriptions` 是该 code 下全部 description 原文的 JSON 数组
   *     （字符串数组；label 由调用方从各份原文解析后取字典序最小的非 null ——
   *     取单份 MIN 会把「最小那份解析不出 label」的 code 误报成 null，
   *     2026-12-04 评审实测）；
   *   · `code`/`descriptions`/`name` 三处都做「元素本身是合法 JSON」守卫 ——
   *     SQLite 实测（3.54.1）：`json_each` 的元素若是 JSON 标量，`value` 列是**裸文本**
   *     （`abc` 不是合法 JSON），对它的 json_extract 会抛 malformed JSON 而不是 NULL
   *     （2026-12-04 探针）；malformed payload 行则会让整条查询失败（DuckDB 同实测）——
   *     一条脏行不该炸掉整月统计。SQLite 另有 `j.type = 'object'` 元素形态守卫
   *     （字符串元素 `"{\"name\":…}"` 在 DuckDB/PG 不命中，SQLite 只靠 json_valid 会命中）。
   *   · `extraClauses` 是时间谓词（来自 `buildTimeFilter`，与 --table 主查询同一份实现），
   *     拼在字段名谓词之后；参数顺序 = [字段名, ...时间参数]。
   * 返回的 SQL 用 `?` 占位（PG 由 translatePlaceholders 转 `$n`）。
   */
  customFieldAggSql(extraClauses: readonly string[]): string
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
  dayBucketExpr(col, kind) {
    const key = duckdbRepr(col, kind)
    const ms = kind === 'epoch-ms' ? key : `epoch_ms(${key})`
    return `CAST(FLOOR(((${ms}) + 28800000) / 86400000.0) AS BIGINT)`
  },
  customFieldAggSql(extra) {
    // 元素守卫三件套 + 展开守卫（见接口注释；2026-12-04 实测/评审定型）。
    // ⚠️ 按 code 单行聚合（GROUP BY 1）：若按 (code, 原文) 分组再在 JS 合并，同一会话里
    // 同 code 出现两条**不同 description 原文**时会被两个分组各计一次，合并后 sessions
    // 变成 2 —— 与「COUNT(DISTINCT session_id) 同会话只计一次」的图例承诺相反
    // （CodeRabbit 2026-12-04 major）。descriptions 用 LIST 聚合（跳过 NULL）：
    // 单取 MIN 原文会把「字典序最小那份解析不出 label」的 code 误报成 null（评审 F17）。
    const itemName = `CASE WHEN json_valid(j.value) THEN json_extract_string(j.value, '$.name') END`
    const code = `CASE WHEN json_valid(j.value) THEN json_extract_string(j.value, '$.value') END`
    const descs = 'TO_JSON(LIST(DISTINCT CASE WHEN json_valid(j.value) '
      + "THEN CAST(json_extract(j.value, '$.description') AS VARCHAR) END))"
    const expand = 'json_each(CASE WHEN json_valid(s."payload") THEN CASE '
      + `WHEN json_type(json_extract(s."payload", '$.customFiled')) = 'ARRAY' `
      + `THEN json_extract(s."payload", '$.customFiled') END END)`
    const where = [itemName + ' = ?', ...extra].join(' AND ')
    return `SELECT ${code} AS code, ${descs} AS descriptions, COUNT(DISTINCT s."session_id") AS sessions `
      + `FROM "sessions" AS s, ${expand} AS j WHERE ${where} `
      + 'GROUP BY 1 ORDER BY code'
  },
}

const SQLITE: QueryDialect = {
  backend: 'sqlite',
  // 时间比较键用子进程注册的 `qiyu_julianday`（严格日历，返回 epoch 微秒比较键），≈ DuckDB 的
  // TIMESTAMPTZ（`2026-02-30` 两边都是 NULL）。原生 julianday 会把非法日期滚动、小数秒
  // 只到毫秒；微秒键双精度可精确表示。
  timeKey: (col, kind) => (kind === 'epoch-ms' ? `qiyu_try_int(${col})` : `qiyu_julianday(${col})`),
  instantParam: (p) => `qiyu_julianday(${p})`,
  shapePredicates(kind, col) {
    if (kind === 'epoch-ms') {
      const n = `qiyu_try_int(${col})`
      return [`${n} > 100000000000`, `${n} <= ${MAX_SHANGHAI_SAFE_MS}`]
    }
    return [
      `regexp_matches(${col}, '${ISO_SHAPES[kind]}')`,
      `qiyu_julianday(${col}) IS NOT NULL`,
    ]
  },
  rangeSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(qiyu_try_int(${col})) AS mn, MAX(qiyu_try_int(${col})) AS mx FROM ${table}${where}`
    }
    // 标量子查询按时刻排序、返回原值（arg_min 的等价）；CTE 让 where 的 `?` 只出现一次。
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows ORDER BY qiyu_julianday(qiyu_col) ASC LIMIT 1) AS mn, '
      + '(SELECT qiyu_col FROM qiyu_rows ORDER BY qiyu_julianday(qiyu_col) DESC LIMIT 1) AS mx'
  },
  coverageSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(qiyu_try_int(${col})) AS mn, MAX(qiyu_try_int(${col})) AS mx, NULL AS days FROM ${table}${where}`
    }
    // 自然日由严格比较键算（原生 date() 会把 `2026-02-30` 滚成 `2026-03-02`）。
    const days = kind === 'iso-day'
      ? `, COUNT(DISTINCT qiyu_shanghai_date(qiyu_col)) AS days`
      : ', NULL AS days'
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows ORDER BY qiyu_julianday(qiyu_col) ASC LIMIT 1) AS mn, '
      + `(SELECT qiyu_col FROM qiyu_rows ORDER BY qiyu_julianday(qiyu_col) DESC LIMIT 1) AS mx${days} `
      + 'FROM qiyu_rows'
  },
  minSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(qiyu_try_int(${col})) AS mn FROM ${table}${where}`
    }
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows ORDER BY qiyu_julianday(qiyu_col) ASC LIMIT 1) AS mn'
  },
  dayBucketExpr(col, kind) {
    const key = kind === 'epoch-ms' ? `qiyu_try_int(${col})` : `qiyu_julianday(${col})`
    return `CAST(FLOOR(((${key}) + 28800000) / 86400000.0) AS INTEGER)`
  },
  customFieldAggSql(extra) {
    // 两参数 json_each(payload, path)（SQLite ≥3.38）：路径在函数内部取，**不要**把
    // json_extract(payload) 作为参数 —— 实测（3.54.1）FROM 子句里的表函数实参不保证
    // CASE 惰性，malformed payload 会直接抛 malformed JSON（2026-12-04 探针）。
    // ⚠️ 数组守卫必须落在 **WHERE**（json_type 两参数形态）：两条参数的 json_each 遇到
    // 对象形态会把 **值** 逐项展开 —— `customFiled:{"entry":{name:…}}` 的子对象会被
    // 当成元素参与匹配（DuckDB/PG 的展开守卫会挡住，SQLite 不挡就三后端不一致；
    // CodeRabbit 2026-12-04 minor，2026-12-04 探针确认）。CASE 在 json_type 实参里
    // 只回传 NULL（malformed 时）而不会触发 json_extract，实测不抛。
    // ⚠️ 元素形态守卫 `j.type = 'object'`（评审 F16）：json_valid 对**字符串元素**
    // （`customFiled:["{\"name\":…}"]`）为真，json_extract 会把它的内容当对象解析 ——
    // DuckDB/PG 的 JSON 函数对字符串中标量值不命中，SQLite 只靠 json_valid 会命中。
    // json_each 的 type 列：对象元素为 'object'，字符串元素为 'text'（3.54.1 实测）。
    // 元素守卫三件套同 DuckDB：JSON 标量元素的 value 是裸文本，json_extract 会抛。
    const guardedPayload = 'CASE WHEN json_valid(s."payload") THEN s."payload" END'
    const itemName = `CASE WHEN json_valid(j.value) THEN json_extract(j.value, '$.name') END`
    const code = `CASE WHEN json_valid(j.value) THEN json_extract(j.value, '$.value') END`
    // json_group_array 把 NULL 也编进数组（JS 侧解析时跳过）；DISTINCT 保证同原文只出现一次。
    const descs = 'json_group_array(DISTINCT CASE WHEN json_valid(j.value) '
      + "THEN json_extract(j.value, '$.description') END)"
    const expand = `json_each(${guardedPayload}, '$.customFiled')`
    const where = [
      `json_type(${guardedPayload}, '$.customFiled') = 'array'`,
      `j.type = 'object'`,
      itemName + ' = ?', ...extra,
    ].join(' AND ')
    return `SELECT ${code} AS code, ${descs} AS descriptions, COUNT(DISTINCT s."session_id") AS sessions `
      + `FROM "sessions" AS s, ${expand} AS j WHERE ${where} `
      + 'GROUP BY 1 ORDER BY code'
  },
}

// —— C2-pg（PostgreSQL 16+）——
// ⚠️ 所有内建函数都写 `pg_catalog.` 前缀（Codex spec 评审 m1）：只读角色若在 public 建了
// 同名函数，无前缀调用会被 search_path 解析到它；加前缀后与会话 search_path 无关。
// `pg_input_is_valid` 等价于 DuckDB 的 TRY_CAST：非法日历日为 false、T24:00 为 true
//（与 DuckDB 同为接受，属既有未覆盖边界）。
// ⚠️ 入参显式 `::text`：pg_input_is_valid 只接受 text（bigint 列直接传会 42883，
// 2026-12-04 实测）。声明表的时间列都是 VARCHAR，`::text` 对它们是恒等变换。
const pgValid = (x: string, ty: string): string => `pg_catalog.pg_input_is_valid(${x}::text, '${ty}')`
/** epoch-ms：按**取整后**的值判 int64 范围（DuckDB TRY_CAST 三段规则的 PG 形态）。 */
const pgBigIntKey = (col: string): string =>
  `(CASE WHEN ${pgValid(col, 'numeric')} `
  + `AND pg_catalog.round(${col}::numeric) BETWEEN -9223372036854775808 AND 9223372036854775807 `
  + `THEN pg_catalog.round(${col}::numeric)::bigint END)`

const POSTGRES: QueryDialect = {
  backend: 'postgres',
  timeKey: (col, kind) => (kind === 'epoch-ms'
    ? pgBigIntKey(col)
    : `(CASE WHEN ${pgValid(col, 'timestamptz')} THEN ${col}::timestamptz END)`),
  instantParam: (p) => `${p}::timestamptz`,
  shapePredicates(kind, col) {
    if (kind === 'epoch-ms') {
      const n = pgBigIntKey(col)
      return [`${n} > 100000000000`, `${n} <= ${MAX_SHANGHAI_SAFE_MS}`]
    }
    return [
      // ⚠️ 不能用 regexp_matches：它是集合返回函数，WHERE 里非法（实测报
      // `set-returning functions are not allowed in WHERE`）；regexp_like 是 PG 15+ 的布尔版。
      `pg_catalog.regexp_like(${col}, '${ISO_SHAPES[kind]}')`,
      `${pgValid(col, 'timestamptz')}`,
    ]
  },
  rangeSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      const k = pgBigIntKey(col)
      return `SELECT MIN(${k}) AS mn, MAX(${k}) AS mx FROM ${table}${where}`
    }
    const k = `(CASE WHEN ${pgValid(col, 'timestamptz')} THEN ${col}::timestamptz END)`
    // 按比较键排序返回原值（与 DuckDB 的 arg_min/arg_max 同义）；`LIMIT 1` 忽略 NULL 之外的行。
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col, ${k} AS qiyu_key FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key ASC LIMIT 1) AS mn, '
      + '(SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key DESC LIMIT 1) AS mx'
  },
  coverageSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      const k = pgBigIntKey(col)
      return `SELECT MIN(${k}) AS mn, MAX(${k}) AS mx, NULL AS days FROM ${table}${where}`
    }
    const k = `(CASE WHEN ${pgValid(col, 'timestamptz')} THEN ${col}::timestamptz END)`
    const days = kind === 'iso-day'
      ? `, COUNT(DISTINCT pg_catalog.to_char(pg_catalog.timezone('Asia/Shanghai', qiyu_key), 'YYYY-MM-DD')) AS days`
      : ', NULL AS days'
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col, ${k} AS qiyu_key FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key ASC LIMIT 1) AS mn, '
      + `(SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key DESC LIMIT 1) AS mx${days} `
      + 'FROM qiyu_rows'
  },
  minSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(${pgBigIntKey(col)}) AS mn FROM ${table}${where}`
    }
    const k = `(CASE WHEN ${pgValid(col, 'timestamptz')} THEN ${col}::timestamptz END)`
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col, ${k} AS qiyu_key FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key ASC LIMIT 1) AS mn'
  },
  dayBucketExpr(col, kind) {
    // iso 形态的 timeKey 是 timestamptz：先用 EXTRACT(EPOCH …) 换成秒再 *1000 到毫秒
    // （EXTRACT 返回 numeric，小数秒无损；`* 1000` 后再走与另两个后端相同的算式）。
    const key = kind === 'epoch-ms'
      ? pgBigIntKey(col)
      : `(EXTRACT(EPOCH FROM (CASE WHEN ${pgValid(col, 'timestamptz')} THEN ${col}::timestamptz END)) * 1000)`
    return `CAST(FLOOR(((${key}) + 28800000) / 86400000.0) AS BIGINT)`
  },
  customFieldAggSql(extra) {
    // PG 没有 TRY_CAST：用 pg_input_is_valid 守 payload 的 jsonb 转换（PG16，与既有
    // 时间谓词同款），jsonb_typeof 守数组形态，jsonb_array_elements 只在两层守卫都
    // 通过时展开（CASE 惰性求值；若某行 payload 非法，未选中的 THEN 分支不求值）。
    // 元素守卫三件套：数组元素本身按定义是合法 JSON，但 `j::text` 再验一次与另两个
    // 后端同构（防元素形态随数据漂移）。
    const valid = `pg_catalog.pg_input_is_valid(j::text, 'jsonb')`
    const itemName = `CASE WHEN ${valid} THEN j->>'name' END`
    const code = `CASE WHEN ${valid} THEN j->>'value' END`
    // 同 DuckDB：按 code 单行聚合；descriptions 用 jsonb_agg（跳过 NULL）
    // 保留全部原文，label 由 JS 侧取「字典序最小的非 null」（评审 F17）。
    const descs = `pg_catalog.jsonb_agg(DISTINCT CASE WHEN ${valid} THEN (j->'description')::text END)`
    const expand = 'pg_catalog.jsonb_array_elements(CASE '
      + `WHEN pg_catalog.pg_input_is_valid(s."payload"::text, 'jsonb') THEN CASE `
      + `WHEN pg_catalog.jsonb_typeof((s."payload"::jsonb)->'customFiled') = 'array' `
      + `THEN (s."payload"::jsonb)->'customFiled' END END)`
    const where = [itemName + ' = ?', ...extra].join(' AND ')
    return `SELECT ${code} AS code, ${descs} AS descriptions, COUNT(DISTINCT s."session_id") AS sessions `
      + `FROM "sessions" AS s, ${expand} AS j WHERE ${where} `
      + 'GROUP BY 1 ORDER BY code'
  },
}

// —— C2-mysql（MySQL 8.0.19+）——
// ⚠️ MySQL 没有 `pg_catalog.` 等价物，内建函数**无法**加 schema 前缀；库里同名存储函数
// 可遮盖内建函数——沙箱语句白名单挡住 CLI 侧创建，权限层是最终边界（spec D10/§五 如实记录）。
// ⚠️ 正则字面量：MySQL 字符串默认把反斜杠当转义符（NO_BACKSLASH_ESCAPES 关闭），
// 共享的 ISO_SHAPES/数值形态要按 SQL 字面量再转义一层（`\.` → 文本 `\\.`），否则
// REGEXP 收到的是去掉转义点的宽松形态。
/** 正则 → MySQL 单引号 SQL 字面量内容（反斜杠翻倍，见上方注释）。 */
const mysqlRegexBody = (re: string): string => re.replace(/\\/g, '\\\\')

/** epoch-ms 比较键：形态正则（严格）+ DECIMAL 取整 + int64 范围（M13 实测）。 */
const mysqlEpochKey = (col: string): string =>
  `(CASE WHEN REGEXP_LIKE(${col}, '${mysqlRegexBody('^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$')}') `
  + `AND ROUND(CAST(${col} AS DECIMAL(38,10))) BETWEEN -9223372036854775808 AND 9223372036854775807 `
  + `THEN ROUND(CAST(${col} AS DECIMAL(38,10))) END)`

/** iso 键：会话 time_zone='+00:00' 下 CAST 把 Z/偏移归一为 UTC 墙钟（M10）。 */
// ⚠️ 无冒号的时区偏移（`+0800`，ISO_SHAPES 接受、DuckDB/PG 都能解析）在 MySQL 的
// CAST 里是 NULL（8.0.19 与 8.4 实测）—— 不归一它，该形态的行会被形态判据**静默排除**。
// 先 REGEXP_REPLACE 把行尾 ±HHMM 补成 ±HH:MM（无匹配原样通过；$1/$2 反引用两版本可用）。
const mysqlIsoKey = (col: string): string =>
  `CAST(REGEXP_REPLACE(${col}, '([+-][0-9]{2})([0-9]{2})$', '$1:$2') AS DATETIME(6))`

/** 上海自然日索引（自比较键）：纯算术，pre-1970 也正确（M11 实测：-1/0/边界逐毫秒对）。 */
const mysqlDayFromIsoKey = (key: string): string =>
  `CAST(FLOOR((TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', ${key}) + 28800000000) / 86400000000.0) AS SIGNED)`
const mysqlDayFromEpochKey = (key: string): string =>
  `CAST(FLOOR((${key} + 28800000) / 86400000.0) AS SIGNED)`

const MYSQL: QueryDialect = {
  backend: 'mysql',
  timeKey: (col, kind) => (kind === 'epoch-ms' ? mysqlEpochKey(col) : mysqlIsoKey(col)),
  // 参数是 `+08:00` 形态 ISO：CAST 归一为 UTC 墙钟，与 timeKey 同域比较（M12；单占位符）。
  instantParam: (p) => `CAST(${p} AS DATETIME(6))`,
  shapePredicates(kind, col) {
    if (kind === 'epoch-ms') {
      const n = mysqlEpochKey(col)
      // ⚠️ 与 PG 的接受集差异（M13）：`0x10`/`1_0`/前导空白在 PG 解析、在 MySQL 判脏值。
      return [
        `REGEXP_LIKE(${col}, '${mysqlRegexBody('^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$')}')`,
        `${n} > 100000000000`, `${n} <= ${MAX_SHANGHAI_SAFE_MS}`,
      ]
    }
    // ⚠️ CAST 对尾部垃圾与小写 t/z 前缀宽容（M10）——正则必须先挡；CAST 再挡非法日历日。
    return [
      `REGEXP_LIKE(${col}, '${mysqlRegexBody(ISO_SHAPES[kind])}')`,
      `${mysqlIsoKey(col)} IS NOT NULL`,
    ]
  },
  rangeSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      const k = mysqlEpochKey(col)
      return `SELECT MIN(${k}) AS mn, MAX(${k}) AS mx FROM ${table}${where}`
    }
    const k = mysqlIsoKey(col)
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col, ${k} AS qiyu_key FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key ASC LIMIT 1) AS mn, '
      + '(SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key DESC LIMIT 1) AS mx'
  },
  coverageSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      const k = mysqlEpochKey(col)
      return `SELECT MIN(${k}) AS mn, MAX(${k}) AS mx, NULL AS days FROM ${table}${where}`
    }
    const k = mysqlIsoKey(col)
    const days = kind === 'iso-day'
      ? `, COUNT(DISTINCT ${mysqlDayFromIsoKey('qiyu_key')}) AS days`
      : ', NULL AS days'
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col, ${k} AS qiyu_key FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key ASC LIMIT 1) AS mn, '
      + `(SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key DESC LIMIT 1) AS mx${days} `
      + 'FROM qiyu_rows'
  },
  minSql(table, col, kind, where) {
    if (kind === 'epoch-ms') {
      return `SELECT MIN(${mysqlEpochKey(col)}) AS mn FROM ${table}${where}`
    }
    const k = mysqlIsoKey(col)
    return `WITH qiyu_rows AS (SELECT ${col} AS qiyu_col, ${k} AS qiyu_key FROM ${table}${where}) `
      + 'SELECT (SELECT qiyu_col FROM qiyu_rows WHERE qiyu_key IS NOT NULL ORDER BY qiyu_key ASC LIMIT 1) AS mn'
  },
  dayBucketExpr(col, kind) {
    return kind === 'epoch-ms'
      ? mysqlDayFromEpochKey(mysqlEpochKey(col))
      : mysqlDayFromIsoKey(mysqlIsoKey(col))
  },
  customFieldAggSql(extra) {
    // 形态（M8/M9/M19 实测）：JSON_TABLE 展开 customFiled 数组（CASE 守卫对坏 payload /
    // 非数组返回 NULL → `JSON_TABLE(NULL, …)` 在 8.0.19 与 8.4 上都实测为**空集不抛**，
    // 所以 WHERE 里不再重复 JSON_VALID/JSON_TYPE 守卫 —— 每行两次完整 JSON 解析纯属
    // 重复劳动，真库（12.7 万会话）单月实测 316s → 158s；元素是 JSON 字符串时
    // JSON_EXTRACT 返回 NULL（与 DuckDB/PG 一致，不需 SQLite 式的 type 守卫）。
    // ⚠️ descriptions 不能再用 JSON_ARRAYAGG：它把 NULL 也编进数组（8.0.19 与 8.4 实测，
    // 与 SQLite json_group_array 同病），真库整月实测产出 637KB 全 null 数组、耗时 316s。
    // 改用 GROUP_CONCAT(DISTINCT JSON_QUOTE(d))（MySQL 的 GROUP_CONCAT 原生跳过 NULL）
    // + CAST AS JSON：同库实测 94s、descriptions 30 字节，且 (code, sessions) 与旧形态
    // 逐项一致。max_len 在沙箱会话建立时抬高（默认 1024 字节会截断）；截断的检测见
    // 下方 d_count 校验 —— 不能依赖「截断会产出非法 JSON」：落在元素边界时它是合法的。
    const guardedItems = 'CASE WHEN JSON_VALID(s."payload") THEN CASE '
      + "WHEN JSON_TYPE(JSON_EXTRACT(s.\"payload\", '$.customFiled')) = 'ARRAY' "
      + "THEN JSON_EXTRACT(s.\"payload\", '$.customFiled') END END"
    const where = [
      "JSON_UNQUOTE(JSON_EXTRACT(jt.v, '$.name')) = ?",
      ...extra,
    ].join(' AND ')
    // ⚠️ 显式 JSON null 的 description 不能走 CAST：`CAST(JSON null AS CHAR)` 得到
    // 4 个字符的 'null' 字符串，会被当成一份真实原文进 descriptions（Codex
    // 2026-12-06 P2 实测）。按 JSON_TYPE='NULL' 映射回 SQL NULL（缺失路径本来就是
    // SQL NULL，JSON_TYPE(NULL)=NULL 不走 THEN 分支，也被 GROUP_CONCAT 跳过）。
    const d = "CASE WHEN JSON_TYPE(JSON_EXTRACT(jt.v, '$.description')) = 'NULL' THEN NULL "
      + "ELSE CAST(JSON_EXTRACT(jt.v, '$.description') AS CHAR) END"
    const descs = "CAST(CONCAT('[', COALESCE(GROUP_CONCAT(DISTINCT JSON_QUOTE(t.d) "
      + "ORDER BY JSON_QUOTE(t.d) SEPARATOR ','), ''), ']') AS JSON)"
    // ⚠️ GROUP_CONCAT 截断可能是**静默**的：max_len 恰落在元素边界时产出的仍是合法
    // JSON、只是少元素（Codex 2026-12-06 P2 实测：max_len=7 时 ['a','b'] 全丢第三项）。
    // 外层按「元素个数 == DISTINCT 非空 d 的个数」校验；不等就 CAST 一段非法 JSON
    // 让服务端报错（响亮失败，不静默少算 label）。
    return 'SELECT x.code AS code, '
      + 'CASE WHEN JSON_LENGTH(x.descriptions) = x.d_count THEN x.descriptions '
      + "ELSE CAST('group_concat truncated' AS JSON) END AS descriptions, "
      + 'x.sessions AS sessions '
      + 'FROM ('
      + `SELECT t.code AS code, ${descs} AS descriptions, `
      // ⚠️ d_count 必须与 GROUP_CONCAT 的 DISTINCT 用**同一判据**（复评 2026-12-06 P1）：
      // `COUNT(DISTINCT t.d)` 走 CAST 结果列的连接排序规则（实测 utf8mb4_unicode_ci），
      // x/X 被合并成一个；而 GROUP_CONCAT 的输入是 JSON_QUOTE(t.d)（实测 utf8mb4_bin），
      // 两项都保留 —— 合法的仅大小写不同的 description 会被哨兵误报成截断。
      + 'COUNT(DISTINCT JSON_QUOTE(t.d)) AS d_count, COUNT(DISTINCT t.sid) AS sessions '
      + 'FROM (SELECT DISTINCT s."session_id" AS sid, '
      + "JSON_UNQUOTE(JSON_EXTRACT(jt.v, '$.value')) AS code, "
      + `${d} AS d `
      + `FROM "sessions" AS s, JSON_TABLE(${guardedItems}, '$[*]' COLUMNS (v JSON PATH '$')) AS jt `
      + `WHERE ${where}) t `
      + 'GROUP BY t.code) x ORDER BY x.code'
  },
}

const DIALECTS: Record<'duckdb' | 'sqlite' | 'postgres' | 'mysql', QueryDialect> = {
  duckdb: DUCKDB, sqlite: SQLITE, postgres: POSTGRES, mysql: MYSQL,
}

/** 按后端取方言（唯一入口）。 */
export function dialectFor(backend: BackendName): QueryDialect {
  const d = DIALECTS[backend]
  if (d === undefined) {
    // 闭集之外的后端（C2-mysql 未交付）：读路径能力闸门会先拒绝，走到这里是代码 bug。
    throw new Error(`读路径没有 ${backend} 的 SQL 方言（只有 duckdb / sqlite / postgres / mysql）`)
  }
  return d
}
