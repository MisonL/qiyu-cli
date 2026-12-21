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
 *
 * ⚠️ **作用域同时管到函数与操作符**（2026-12-20 全项目复评 recheck27 P1-1 实测）：
 * PG 用**同一条** `search_path` 解析表名、函数名与操作符名，没有分开的开关。因此钉死之后，
 * 当前 schema 之外的扩展函数（如装在 `public` 的 pgcrypto `digest`）在**未限定调用**下
 * 不可见 —— PG 报 `function digest(...) does not exist`，而真实成因是「不在搜索路径里」。
 * 跨 schema 调用必须**显式写 schema 名**（`public.digest(...)`）。
 *
 * ⚠️ 为什么仍然要钉（作用域收窄是有代价的，代价已知且有界）：
 * ① 本 CLI 的对象清单只查 `current_schema()`（`store/catalog.ts`）—— 不钉的话，未限定名
 *    可能解析到别的 schema 的同名表，而清单里没有它（recheck25 P1 实测：迁移的
 *    `DROP TABLE "sync_gaps"` 静默删掉了用户 `public` 里的同名表）；
 * ② 目录口径与解析口径必须**同一个** —— 否则 `store status` 说「表不存在」而
 *    `query --sql` 读得出数据，两条路径对同一个库给出不同答案（recheck26 P2）。
 * 本 CLI 自己生成的 SQL 不受收窄影响（内建函数要么显式带 `pg_catalog.` 前缀，要么靠
 * `pg_catalog` 的**隐式搜索**——它始终先于 `search_path` 解析），
 * 受影响的只有用户自己写的 `query --sql`（Codex recheck27 复审 P3-1：原句「一律带前缀」
 * 与实现不符，全仓只有 stats/dialect 两处带前缀）。
 */
export async function pinPostgresSearchPath(query: PgQuery): Promise<void> {
  const res = await query('SELECT current_schema()')
  const name = res.rows[0]?.[0]
  if (typeof name !== 'string' || name.length === 0) return
  // 标识符引号转义：schema 名来自服务端，仍按最小权限自己转义一次（双引号加倍）。
  await query(`SET search_path TO "${name.replace(/"/g, '""')}"`)
}
