// src/store/tx-control.ts —— `Store.query()` 入口的「原始事务控制」词法判据（唯一实现点）。
//
// 背景（CodeRabbit 2026-12-05 major；duckdb.ts 的 TX_CONTROL_AT_START 是同一判据的
// 内联原型）：托管事务回调里 `store.query('COMMIT')` 会把回调中的写入**提前提交** ——
// 随后回调抛错、事务收尾再发 ROLLBACK 也无法撤销已提交的数据（「报失败、数据却落库」）。
// 事务控制只能由 Store 自己经 `transaction()` 发出。sqlite 店在语句层有 readonly 判据、
// duckdb 店有内联词法判据；本模块给 postgres / mysql 两店的 `query()` 补上同一道闸门。
//
// 判据按**语句骨架**：跳过前导空白与注释后，第一个词是否事务控制关键字。跳过注释是因为
// `-- x\nCOMMIT` / `/* x */ COMMIT` 在引擎看来就是 COMMIT。
// ⚠️ 块注释的嵌套语义**按方言分开**（复评 2026-12-06 两轮 P1）：
//   · MySQL / SQLite：不嵌套，第一个 `*/` 结束 —— `/* a /* b */ COMMIT` 的 COMMIT 会被
//     **执行**（MySQL 实测 `SELECT 1 /* outer /* inner */ + 41` → 42）。按嵌套语义跳过
//     会把它当注释内容漏判，Store 事务里执行即提前提交。
//   · PostgreSQL：**可嵌套** —— `/* a /* b */ */ COMMIT` 是「嵌套注释 + COMMIT」，
//     真实 PG 15 容器执行成功。按非嵌套跳过会留下 `*/ COMMIT` 匹配不上、闸门放行。
// 两者方向相反，同一个扫描器同时服务两种语义必有一侧漏判，因此由调用方显式传方言。

/** 支持的事务闸门方言：决定块注释是否可嵌套。 */
export type TxControlDialect = 'postgres' | 'mysql' | 'sqlite'

/** 前导注释/空白之后的第一个词是否原始事务控制（BEGIN/COMMIT/ROLLBACK/END/ABORT/
 *  START TRANSACTION）。`END` 在 MySQL 里等价 COMMIT，`ABORT` 等价 ROLLBACK。 */
export function rawTxControlAtStart(sql: string, dialect: TxControlDialect): boolean {
  let i = 0
  const len = sql.length
  const skipLine = (from: number): number => {
    while (from < len && sql[from] !== '\n' && sql[from] !== '\r') from++
    return from
  }
  for (;;) {
    while (i < len && /\s/.test(sql[i]!)) i++
    if (sql[i] === '-' && sql[i + 1] === '-') { i = skipLine(i); continue }
    if (sql[i] === '#') { i = skipLine(i); continue }
    if (sql[i] === '/' && sql[i + 1] === '*') {
      if (dialect === 'postgres') {
        // 可嵌套：深度归零才结束（见文件头）。
        let depth = 1
        i += 2
        while (i < len && depth > 0) {
          if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue }
          if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; continue }
          i++
        }
        continue
      }
      // MySQL / SQLite：非嵌套，第一个 `*/` 即注释结束。
      const close = sql.indexOf('*/', i + 2)
      i = close === -1 ? len : close + 2
      continue
    }
    break
  }
  return /^(?:(?:BEGIN|COMMIT|ROLLBACK|END|ABORT)\b|START\s+TRANSACTION\b)/i.test(sql.slice(i))
}
