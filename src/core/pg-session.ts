// src/core/pg-session.ts —— PostgreSQL 会话的 **schema 作用域钉死**（唯一实现点）。
//
// 为什么需要（Codex recheck26 P2）：PG 的未限定名按**整条 `search_path`** 解析（逐个 schema
// 往后找），而本 CLI 的对象清单只查 `current_schema()`。两者不一致时：
//   · 写路径：迁移的 `DROP TABLE "sync_gaps"` 会命中**别的 schema** 的同名表
//     （真 PG 16 实测：用户自己的 public.sync_gaps 被静默删除，init 仍报 ok:true）；
//   · 读路径：`query --sql 'SELECT … FROM tags'` 会读到**别的 schema** 的同名表，
//     而同一个库的 Store 侧报「表不存在」—— 同一张表名在两条通道得到两个答案。
// 把会话的 `search_path` 钉到 `current_schema()`，两侧的解析范围与目录范围从此同一个：
// 未限定名只可能命中本 CLI 自己的对象。
//
// ⚠️ 钉的是**会话**级（`SET search_path`，不是 `SET LOCAL`）：读沙箱的每次查询都在
// `BEGIN READ ONLY` 事务里，`SET LOCAL` 只在事务内有效 → 事务外的解析范围又变回原样。
//
// ⚠️ `pg_catalog` 与 `pg_temp` 是 PG 的**隐式**搜索项，不受本设置影响（临时表仍可能遮蔽
// 同名基表）—— 那是会话边界，本 CLI 的正常调用链不建临时表。
//
// ⚠️ 显式 schema 限定的 SQL（`other_schema.foo`）不受影响：跨 schema 查询仍然表达得出来。

/** 一次查询的执行器（`pg` 客户端的最小形状；两条通道都满足）。 */
export type PgQuery = (sql: string) => Promise<{ rows: unknown[][] }>

/**
 * 把会话的 `search_path` 钉到 `current_schema()`。
 *
 * ⚠️ `current_schema()` 为 NULL（search_path 里的 schema 都不存在）时**不改**设置 ——
 * 那种状态下建表会以「no schema has been selected to create in」失败，由调用方如实报出，
 * 不在这里猜一个 schema。
 */
export async function pinPostgresSearchPath(query: PgQuery): Promise<void> {
  const res = await query('SELECT current_schema()')
  const name = res.rows[0]?.[0]
  if (typeof name !== 'string' || name.length === 0) return
  // 标识符引号转义：schema 名来自服务端，仍按最小权限自己转义一次（双引号加倍）。
  await query(`SET search_path TO "${name.replace(/"/g, '""')}"`)
}
