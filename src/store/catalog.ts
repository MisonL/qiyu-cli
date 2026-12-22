// src/store/catalog.ts —— 目录查询的**方言收敛**（C2-core，D6 同族）。
//
// 命令层（store init/status、sync status/verify）需要「库里的对象与 schema_version 的列」，
// 这在两个后端上是不同的元数据形态：DuckDB 走 `information_schema`，SQLite 走
// `sqlite_master` / `pragma_table_info`。此前这些 SQL 字面量散在命令层 ——
// 接第二个后端时，任何一条漏改都是「一个后端能跑、另一个后端查错表」。
// 本模块是这两类目录查询的**唯一出口**；判据（基表/名字大小写）仍在 `object-kinds.ts`。
//
// ⚠️ 读路径（query/db/stats/resolve）的目录查询走的是**沙箱会话**（`commands/store-precheck.ts`
// 的 `catalogRows`），执行器不同、SQL 仍是这里的两份常量（C2-read 起由 `read*Sql()` 选择器
// 唯一出口）；`store/precheck` 与命令层不得再内联 `information_schema` 字面量。
import type { BackendName, Store } from './types.js'

/** DuckDB：全库对象（含 view），`table_schema='main'`（别库同名表不算数）。 */
export const DUCKDB_OBJECT_KINDS_SQL =
  "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema='main'"

/** MySQL：当前库的表清单（`DATABASE()` 跟随连接选中的库）。 */
export const MYSQL_OBJECT_KINDS_SQL =
  'SELECT TABLE_NAME AS table_name, TABLE_TYPE AS table_type FROM information_schema.tables '
  + "WHERE table_schema = DATABASE() AND table_type IN ('BASE TABLE', 'VIEW')"

/** MySQL：schema_version 的列名（当前库；表名按**实际对象名**精确匹配 ——
 *  information_schema 的 TABLE_NAME 比较是二进制大小写敏感（utf8mb3_bin，实测））。 */
export const MYSQL_SV_COLUMNS_SQL =
  'SELECT COLUMN_NAME AS column_name FROM information_schema.columns '
  + 'WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position'

/** MySQL：服务端表名大小写口径（三条执行器共用这一份探测 SQL；取值判据见
 *  `exactFromLowerCaseTableNames`）。 */
export const MYSQL_LOWER_CASE_TABLE_NAMES_SQL = 'SELECT @@lower_case_table_names AS v'

/**
 * PostgreSQL：当前 schema 的对象清单（`current_schema()` 跟随连接的 search_path）。
 *
 * ⚠️ **不按 `table_type` 过滤**（Codex recheck26 P2）：PG 的 `information_schema.tables`
 * 里除 'BASE TABLE'/'VIEW' 还有 'FOREIGN'（外部表）；`LOCAL TEMPORARY` 住在 `pg_temp_N`
 * 里，`table_schema = current_schema()` 过滤后看不到它（Orca recheck27 P2-2 实测订正）。
 * 按类型过滤会把外部表**整个丢掉** —— 判据层（`object-kinds.ts` 的 `isBaseTable`）再也看不到它，
 * 于是「同名对象是外部表」被报成「声明有而库中无」，提示还引导重建库（漏掉真正可诊断的
 * 对象类型）。保留原始类型、由判据分层：只有 'BASE TABLE' 算基表，其余（view / 外部表 /
 * 物化视图）一律进 `nonBaseObjects` 的非基表诊断（渲染时分「占用声明名」与「未声明」两段）。
 */
export const PG_OBJECT_KINDS_SQL =
  "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = current_schema() "
  // ⚠️ 物化视图不在 information_schema.tables 里（relkind='m'，只在 pg_matviews）——
  // 不 UNION 进对象清单的话，一条同名物化视图对命令层**完全不可见**：`store init`
  // 会静默成功（CREATE TABLE IF NOT EXISTS 被 PG 跳过），而声明表永远建不出来
  // （Codex recheck27 独立评审 F4，PG 16 实测）。类型取 'MATERIALIZED VIEW'（非 BASE TABLE
  // → 判据层归 nonBase，诊断里会点名）。
  + 'UNION ALL '
  + "SELECT matviewname AS table_name, 'MATERIALIZED VIEW' AS table_type "
  + 'FROM pg_matviews WHERE schemaname = current_schema()'

/**
 * PostgreSQL：`information_schema.tables` **看不见、但会占住表名**的关系（Claude recheck28 P3-3）。
 *
 * PG 的 `CREATE TABLE IF NOT EXISTS` 按**关系命名空间**判存在，而序列、索引、复合类型都住在
 * 同一命名空间里 —— 真机实测（PG 16 容器，2026-12-22）：名字被这四类占住时
 * `CREATE TABLE IF NOT EXISTS tickets` 只发一条 `NOTICE: relation "tickets" already exists,
 * skipping` 就返回成功，声明表一张没建（与上面物化视图那条同一形态）。而
 * `information_schema.tables` 只含 relkind r/p/v/f（实测 `p` 分区表报成 BASE TABLE）、
 * `pg_matviews` 只含 m —— 这四类对
 * `nonBaseClaimError` / `tablePresenceOf` **完全不可见**，`store init` 报 ok、后续 upsert
 * 才炸「表不存在」。
 *
 * ⚠️ **封闭集合，只列实测会占名的四类**（不是「relkind 不在 r/p/v/f/m」的余集）：
 *   · `t`（TOAST）在 real PG 16 容器里只出现在 `pg_toast` 命名空间、`p`（分区表）已在
 *     information_schema 里报成 BASE TABLE、`v`/`m`/`f` 由 `PG_OBJECT_KINDS_SQL` 覆盖；
 *     大对象**根本没有 pg_class 行**（实测 `lo_create(0)` 之后 `relkind='b'` 仍零行），
 *     所以名字撞不上，不必列；
 *   · 判据要随版本核对时改这里，别在调用点补第二条查询（唯一实现点）。
 *   · 已知未覆盖的一条如实记着：名字被**分区表**（`p`）占住时清单报它是 BASE TABLE，判据
 *     放行、建表仍会被跳过 —— 但后续写入会撞「列不匹配 / 无分区可用」这类**响亮**错误，
 *     不是本条要堵的静默形态；要堵它得先测清各 PG 版本的报错口径。
 *
 * ⚠️ **只喂迁移层的占名判据**（`postgres.ts` 的 `readMigrationKinds`），**不进**
 * `doTables()` / 他人库指纹 / `db tables` 的对象清单：索引与序列在任何库里都普遍存在
 * （外来的 `tickets_pkey` 之类），把它们算成「库中已有表」会把本该正常的空库判成他人库、
 * 把合法写法判红（过严判据）—— 而占名判据问的是另一个问题：这个名字能不能建出表。
 */
export const PG_RELATION_CLAIMS_SQL =
  'SELECT c.relname AS table_name, CASE c.relkind '
  + "WHEN 'S' THEN 'SEQUENCE' WHEN 'i' THEN 'INDEX' "
  + "WHEN 'I' THEN 'PARTITIONED INDEX' WHEN 'c' THEN 'COMPOSITE TYPE' END AS table_type "
  + 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
  + "WHERE n.nspname = current_schema() AND c.relkind IN ('S', 'i', 'I', 'c')"

/** PostgreSQL：schema_version 的列名（当前 schema；表名按**实际对象名**精确匹配 ——
 *  PG 的 information_schema 比较大小写敏感：`table_name = 'schema_version'` 命不中 `SCHEMA_VERSION`，
 *  旧常量还可能给出「缺少 version 列，实际列：（空）」这条**成因错误**的诊断，Codex recheck27 F3）。 */
export const PG_SV_COLUMNS_SQL =
  'SELECT column_name FROM information_schema.columns '
  + 'WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position'

/** DuckDB：schema_version 的列名（表名匹配交给解析器的大小写不敏感规则）。 */
export const DUCKDB_SV_COLUMNS_SQL =
  'SELECT column_name FROM information_schema.columns WHERE table_schema=\'main\' '
  + 'AND lower(table_name)=lower(?)'

/**
 * SQLite：全库对象（`sqlite_*` 内建表在调用方过滤）。
 * ⚠️ 用 `pragma_table_list` 而不是 `sqlite_master`：后者把 **virtual table**（如 FTS5）
 * 也报成 type='table'，会被误判成基表 —— 一个以虚拟表冒充 `schema_version` 的外来库
 * 就能骗过「不是基表」指纹并让 init 往里跑迁移（Codex 2026-12-01 评审 major）。
 * 这里的 type 取值：table / view / virtual / shadow。
 */
export const SQLITE_OBJECT_KINDS_SQL =
  "SELECT name AS table_name, type AS table_type FROM pragma_table_list "
  + "WHERE schema = 'main' AND type IN ('table', 'view', 'virtual', 'shadow') "
  + "AND name NOT LIKE 'sqlite_%'"

/** SQLite：schema_version 的列名（表名走参数绑定；SQLite 标识符大小写不敏感）。 */
export const SQLITE_SV_COLUMNS_SQL = 'SELECT name AS column_name FROM pragma_table_info(?)'

/**
 * SQLite 的对象行 → `information_schema` 词汇（`BASE TABLE` / `VIEW`），
 * 让 `objectKinds()` / `isBaseTable()` 的判据对两个后端一致。
 */
export function mapSqliteKindRows(
  rows: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return rows.map((r) => {
    const t = String(r['table_type']).toLowerCase()
    return {
      table_name: r['table_name'],
      // 只有普通表是基表；view / virtual / shadow 一律不是（`isBaseTable` 只认 BASE TABLE）。
      table_type: t === 'table' ? 'BASE TABLE' : t.toUpperCase(),
    }
  })
}

// —— 读路径（沙箱会话）的 SQL 选择器（C2-read D9，唯一出口）——
// 与 store 路径共享同一批 SQLite 常量与 `mapSqliteKindRows`；执行器不同（会话 vs Store）。

/** 全库对象（`{table_name, table_type}` 行；SQLite 原样 type，调用方过 `mapSqliteKindRows`）。 */
export function readObjectsSql(backend: BackendName): string {
  if (backend === 'postgres') return PG_OBJECT_KINDS_SQL
  if (backend === 'mysql') return MYSQL_OBJECT_KINDS_SQL
  return backend === 'sqlite' ? SQLITE_OBJECT_KINDS_SQL : DUCKDB_OBJECT_KINDS_SQL
}

/** 全库表名（`{table_name}` 行；包含 view —— 与 `information_schema.tables` 同口径）。 */
export function readTableNamesSql(backend: BackendName): string {
  if (backend === 'postgres') return PG_OBJECT_KINDS_SQL
  if (backend === 'mysql') {
    return 'SELECT TABLE_NAME AS table_name FROM information_schema.tables WHERE table_schema = DATABASE()'
  }
  return backend === 'sqlite'
    // 复用对象清单（含 view/virtual/shadow），列名与 DuckDB 侧一致。
    ? SQLITE_OBJECT_KINDS_SQL
    : "SELECT table_name FROM information_schema.tables WHERE table_schema='main'"
}

/**
 * 全库（或单表）的 `{table_name, column_name}` 行。
 * `table` 为 `undefined` 时返回所有基表/view 的列；SQLite 用 `pragma_table_info` 的
 * 表值函数（参数绑定表名，不拼字符串）。
 */
export type ColumnsSql =
  | { sql: string; params: unknown[]; objectsSql?: undefined }
  | { objectsSql: string; perObjectSql: string; sql?: undefined; params?: undefined }

export function readColumnsSql(
  backend: BackendName, table?: string,
): ColumnsSql {
  if (backend === 'sqlite') {
    if (table === undefined) {
      // ⚠️ 返回值形状（CodeRabbit 2026-12-02）：全库列清单在 SQLite 上**不能**用
      // `FROM pragma_table_info(m.name)` 隐式联表 —— 一条引用已删底表的 view 会让整个
      // 查询报 `no such table: main.<底表>`（实测），`db tables`/`store status` 整条失败。
      // 也不能在 UDF 里查 pragma（同一连接「busy executing a query」，实测）。
      // 所以按对象逐个绑定查询：`objectsSql` 取对象名，`perObjectSql` 查单个对象的列，
      // 单个对象失败只降级成 `{ table_name, error }` 行（调用方据此警告）。
      return {
        objectsSql: 'SELECT name AS table_name FROM pragma_table_list '
          + "WHERE schema = 'main' AND type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
        perObjectSql: 'SELECT name AS column_name FROM pragma_table_info(?)',
      }
    }
    return { sql: 'SELECT name AS column_name FROM pragma_table_info(?)', params: [table] }
  }
  if (backend === 'postgres') {
    const scope = 'table_schema = current_schema()'
    return table === undefined
      ? { sql: `SELECT table_name, column_name FROM information_schema.columns WHERE ${scope}`, params: [] }
      : { sql: `SELECT column_name FROM information_schema.columns WHERE ${scope} AND table_name=?`, params: [table] }
  }
  if (backend === 'mysql') {
    const scope = 'table_schema = DATABASE()'
    return table === undefined
      ? { sql: `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name FROM information_schema.columns WHERE ${scope}`, params: [] }
      : { sql: `SELECT COLUMN_NAME AS column_name FROM information_schema.columns WHERE ${scope} AND table_name=?`, params: [table] }
  }
  if (table === undefined) {
    return {
      sql: "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='main'",
      params: [],
    }
  }
  return {
    sql: "SELECT column_name FROM information_schema.columns WHERE table_schema='main' AND table_name=?",
    params: [table],
  }
}

/** `schema_version` 的列名查询（`{column_name}` 行，参数绑定实际对象名）。
 *  ⚠️ 表名按**实际对象名**匹配（Codex recheck27 F3）：PG/MySQL 的 information_schema 比较是
 *  二进制大小写敏感 —— 固定字面量 `'schema_version'` 在表名是大小写变体（`SCHEMA_VERSION`）时
 *  命中 0 行，诊断会报「schema_version 表缺少 version 列，实际列：（空）」—— 成因是错的。
 *  调用方先用 `findSchemaVersionKind` 解析出实际对象名再传给这里。 */
export function svColumnsQueryOf(
  backend: BackendName, svName: string,
): { sql: string; params: unknown[] } {
  const sql = backend === 'postgres' ? PG_SV_COLUMNS_SQL
    : backend === 'mysql' ? MYSQL_SV_COLUMNS_SQL
      : backend === 'sqlite' ? SQLITE_SV_COLUMNS_SQL : DUCKDB_SV_COLUMNS_SQL
  return { sql, params: [svName] }
}

/** 全库对象（`{table_name, table_type}` 行；两个后端同形）。 */
export async function queryObjectKinds(
  store: Store, backend: BackendName,
): Promise<Array<Record<string, unknown>>> {
  if (backend === 'sqlite') {
    return mapSqliteKindRows((await store.query(SQLITE_OBJECT_KINDS_SQL)).rows)
  }
  if (backend === 'postgres') return (await store.query(PG_OBJECT_KINDS_SQL)).rows
  if (backend === 'mysql') return (await store.query(MYSQL_OBJECT_KINDS_SQL)).rows
  return (await store.query(DUCKDB_OBJECT_KINDS_SQL)).rows
}

/** schema_version 的列名（原样，大小写交给 `sameNameUnder` 比对）。 */
export async function querySchemaVersionColumns(
  store: Store, backend: BackendName, svName: string,
): Promise<string[]> {
  const q = svColumnsQueryOf(backend, svName)
  return (await store.query(q.sql, q.params)).rows.map((r) => String(r['column_name']))
}

/**
 * `@@lower_case_table_names` 的取值 → 「声明名 ↔ 元数据对象名」是否按**精确拼写**比较。
 *
 * **唯一实现点**（Codex recheck27 复审 P2-2）：三处曾经各写一份取值校验与错误文案 ——
 * 命令层会话（`store-precheck.ts` 的 `catalogExactNames`）、命令层 store
 * （本文件的 `exactNamesOfStore`）、迁移层（`store/mysql.ts` 的 `quotedExactTableNames`）。
 * 同一成因两种说法是本仓库反复修的缺陷，取值白名单（0/1/2）与文案只留这里一份。
 */
export function exactFromLowerCaseTableNames(raw: unknown): boolean {
  const n = Number(raw)
  if (n !== 0 && n !== 1 && n !== 2) {
    throw new Error(`无法读取 MySQL 的 lower_case_table_names（得到 ${String(raw)}）—— 无法判定表名大小写口径；`
      + '请在 MySQL 上确认 SELECT @@lower_case_table_names 的取值')
  }
  return n === 0
}

/**
 * 本后端「声明名 ↔ 元数据对象名」是否按**精确拼写**比较（口径见 `object-kinds.ts` 的
 * `sameNameUnder`）：postgres 恒 true；duckdb / sqlite 恒 false；mysql 读
 * `@@lower_case_table_names`（0 精确；1/2 不敏感 —— 与 `store/mysql.ts` 的迁移口径同源）。
 */
export async function exactNamesOfStore(store: Store, backend: BackendName): Promise<boolean> {
  if (backend === 'postgres') return true
  if (backend !== 'mysql') return false
  const raw = (await store.query(MYSQL_LOWER_CASE_TABLE_NAMES_SQL)).rows[0]?.['v']
  return exactFromLowerCaseTableNames(raw)
}
