// src/store/tx-control.ts —— `Store.query()` 入口的「原始事务控制」词法判据（唯一实现点）。
//
// 背景（CodeRabbit 2026-12-05 major；duckdb.ts 的 TX_CONTROL_AT_START 是同一判据的
// 内联原型）：托管事务回调里 `store.query('COMMIT')` 会把回调中的写入**提前提交** ——
// 随后回调抛错、事务收尾再发 ROLLBACK 也无法撤销已提交的数据（「报失败、数据却落库」）。
// 事务控制只能由 Store 自己经 `transaction()` 发出。sqlite 店在语句层有 readonly 判据、
// duckdb 店有内联词法判据；本模块给 postgres / mysql 两店的 `query()` 补上同一道闸门。
//
// 判据按**语句骨架**：跳过前导空白与注释后，第一个词是否事务控制关键字。跳过注释是因为
// `-- x\nCOMMIT` / `/* x */ COMMIT` 在引擎看来就是 COMMIT。PG 的块注释可嵌套、MySQL
// 不可——这里按嵌套跳过对两边都安全（只会多跳过、不会漏跳过注释）。

/** 前导注释/空白之后的第一个词是否原始事务控制（BEGIN/COMMIT/ROLLBACK/END/ABORT/
 *  START TRANSACTION）。`END` 在 MySQL 里等价 COMMIT，`ABORT` 等价 ROLLBACK。 */
export function rawTxControlAtStart(sql: string): boolean {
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
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue }
        if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; continue }
        i++
      }
      continue
    }
    break
  }
  return /^(?:(?:BEGIN|COMMIT|ROLLBACK|END|ABORT)\b|START\s+TRANSACTION\b)/i.test(sql.slice(i))
}
