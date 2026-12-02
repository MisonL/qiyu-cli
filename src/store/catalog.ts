// src/store/catalog.ts —— 目录查询的**方言收敛**（C2-core，D6 同族）。
//
// 命令层（store init/status、sync status/verify）需要「库里的对象与 schema_version 的列」，
// 这在两个后端上是不同的元数据形态：DuckDB 走 `information_schema`，SQLite 走
// `sqlite_master` / `pragma_table_info`。此前这些 SQL 字面量散在命令层 ——
// 接第二个后端时，任何一条漏改都是「一个后端能跑、另一个后端查错表」。
// 本模块是这两类目录查询的**唯一出口**；判据（基表/名字大小写）仍在 `object-kinds.ts`。
//
// ⚠️ 读路径（query/db/stats/resolve）的目录查询走的是**沙箱会话**（`commands/store-precheck.ts`
// 的 `catalogRows`），不是这里 —— 那条路径只服务 DuckDB，SQLite 上由 `store/capabilities.ts`
// 的闸门在触库前拒绝。
import type { BackendName, Store } from './types.js'

/** DuckDB：全库对象（含 view），`table_schema='main'`（别库同名表不算数）。 */
export const DUCKDB_OBJECT_KINDS_SQL =
  "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema='main'"

/** DuckDB：schema_version 的列名（表名匹配交给解析器的大小写不敏感规则）。 */
export const DUCKDB_SV_COLUMNS_SQL =
  "SELECT column_name FROM information_schema.columns WHERE table_schema='main' "
  + "AND lower(table_name)='schema_version'"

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

/** SQLite：schema_version 的列名。表名是信任常量（本 CLI 的声明表）。 */
export const SQLITE_SV_COLUMNS_SQL = "SELECT name AS column_name FROM pragma_table_info('schema_version')"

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

/** 全库对象（`{table_name, table_type}` 行；两个后端同形）。 */
export async function queryObjectKinds(
  store: Store, backend: BackendName,
): Promise<Array<Record<string, unknown>>> {
  if (backend === 'sqlite') {
    return mapSqliteKindRows((await store.query(SQLITE_OBJECT_KINDS_SQL)).rows)
  }
  return (await store.query(DUCKDB_OBJECT_KINDS_SQL)).rows
}

/** schema_version 的列名（原样，大小写交给 `sameObjectName` 比对）。 */
export async function querySchemaVersionColumns(
  store: Store, backend: BackendName,
): Promise<string[]> {
  const sql = backend === 'sqlite' ? SQLITE_SV_COLUMNS_SQL : DUCKDB_SV_COLUMNS_SQL
  return (await store.query(sql)).rows.map((r) => String(r['column_name']))
}
