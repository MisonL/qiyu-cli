// src/query/column-names.ts —— 查询结果列名去重的**唯一实现**。
//
// DuckDB 的 `getRowObjectsJson()` 与 SQLite 子进程的行数组都要经过同一条规则，
// 否则同一个 `SELECT 1 AS x, 2 AS x` 会在两个后端上产生不同的输出列名
//（`x` / `x:1` 与 `x` / `x`）—— 而脱敏层、`masked_columns`、`columns` 元数据
// 都按列名工作，分叉即同一命令两种行为。
//
// 规则与 DuckDB 驱动的 `deduplicatedColumnNames()` 对齐：第 N 次出现加 `:N-1`。
// ⚠️ 不能改用普通对象当计数器：名为 `__proto__` 的列会命中原型链而永不加后缀。
// `__proto__` 本身由调用方拒绝（两个后端同一条 internal 错误，见 sandbox.ts）。
//
// ⚠️ **与驱动的刻意差异：输出名保证互不相同**（2026-12-02 实测）。
// 驱动的计数是「按名字各自计数」，所以 `SELECT 1 AS x, 2 AS "x:1", 3 AS x`
// 会产出 `["x","x:1","x:1"]`，行对象里第三列覆盖第二列 —— **一列值静默消失**
// （实测 `getRowObjectsJson()` = `{"x":1,"x:1":3}`）。这里改为「候选名已被占用就
// 继续递增」，于是该形态的列名与驱动行对象的键不再一一对应，调用方的
// `Object.hasOwn` 核对会 fail-closed（internal + 建议起别名）—— 报错好过静默丢列。
// 正常形态（同名重复、无字面撞名）的输出与驱动逐字一致。
export function deduplicateNames(names: readonly string[]): string[] {
  const used = new Set<string>()
  return names.map((name) => {
    let candidate = name
    let n = 0
    while (used.has(candidate)) {
      n += 1
      candidate = `${name}:${n}`
    }
    used.add(candidate)
    return candidate
  })
}
