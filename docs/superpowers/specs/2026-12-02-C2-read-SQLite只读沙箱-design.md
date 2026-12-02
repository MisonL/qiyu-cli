# C2-read：SQLite 只读沙箱等效设计

> **范围**：C2 四段的第二段（C2-read）。第一段 C2-core（SQLite 写后端 + 读路径诚实性闸门）已随 0.3.0 交付；C2-pg / C2-mysql 另立 spec。
> 本段交付后：读路径命令（`query` / `db tables` / `db describe` / `stats fields` / `resolve` / `ticket` 名字解析）在 `--backend sqlite` 上**完整可用**，能力闸门对 sqlite 放行、对未来后端继续拒绝。

## 一、目标与非目标

**目标**

1. SQLite 上实现与 `query/sandbox.ts` 语义等效的三层只读沙箱（`SandboxSession` 接口不变）。
2. 读路径的**生成式 SQL**（时间过滤、区间聚合、脏值统计、目录查询、stats 观测）收敛到方言层，两个后端产出同一份语义结果。
3. 解除 `READ_SANDBOX_BACKENDS` 对 sqlite 的拦截；README / 设计稿 / 图例里「读路径仅 DuckDB」的说法逐处翻转。
4. 错误翻译、脱敏、超时、行截断、连接失效处理在两个后端上行为一致（差异如实记录并进文档）。

**非目标**

- 不改写路径（`store/sqlite.ts`）与同步引擎；`<db>.lock` 协议不动。
- 不启用 WAL（C2-core D4 的边文件顾虑不变）。
- 不承诺两个后端接受同一条 `--sql` 文本：`query --sql` 原生执行后端方言（DuckDB SQL ≠ SQLite SQL），文档写清；CLI **生成**的 SQL 才保证跨后端等价。
- PG / MySQL；`readOnlyRetryMs` 改名（语义本段转为「生效」，不改名）。

## 二、实测事实（2026-12-02，本机 Node 24 / better-sqlite3 13.2.0 / SQLite 3.54.1）

| # | 事实 | 证据 |
|---|---|---|
| P1 | `worker.terminate()` **不能**打断阻塞在同步原生调用里的线程：5M 行递归 CTE 约 7s，请求终止后仍等到查询跑完才退出（12.5M 行场景 terminate 解析于请求后 **20.2s**） | `/tmp/qiyu-c2read-probe3d.mjs` |
| P2 | 子进程 + `SIGKILL` 是有界手段：fork→ready **372ms**，IPC 往返 3 次共 **9ms**，长查询中 SIGKILL 后 **35ms** 退出，数据文件随后可正常 rw 打开 | `/tmp/qiyu-c2read-probe4.mjs` |
| P3 | `stmt.readonly` 对 `ATTACH` / `DETACH` / `PRAGMA writable_schema=ON` / `SELECT load_extension(...)` 均为 `true` —— **不可作安全判据** | probe1 |
| P4 | 只读连接（`readonly:true, fileMustExist:true`）上：`ATTACH` 不存在的文件 → `SQLITE_CANTOPEN`；`SELECT load_extension(...)` → `not authorized`；`EXPLAIN` 只返回字节码不执行；`INSERT`/`WITH…INSERT` → `attempt to write a readonly database` | probe2 / probe5 |
| P5 | 只读连接上 `CREATE TEMP TABLE` **成功**、`VACUUM INTO '<新路径>'` **成功并创建文件** —— 只读打开本身挡不住文件写入 | probe5 A4/A5 |
| P6 | 加 `PRAGMA query_only=ON` 后：`CREATE TEMP`、`VACUUM INTO`、`INSERT` 全部 `SQLITE_READONLY`；`ATTACH ':memory:'` 本身**成功**（2026-12-02 复查，query_only 只拦主库写），挂上的临时库可读；但 `VACUUM INTO` 失败前**已创建空文件**（先 open 后检查）——关键字闸门仍必须拦；`ATTACH` 能读任意 sqlite 文件，同样靠闸门拦 | probe5 B / 2026-12-02 复查 |
| P7 | 多语句在 `prepare` 期即被拒（`The supplied SQL string contains more than one statement`）；空串/纯注释 → `contains no statements`；`(SELECT 1)` 是语法错 | probe2 / probe7 |
| P8 | `date(iso, '+8 hours')` 对 `…Z`、`…+08:00`、`…T02:00Z` 三种形态给出正确的上海日期（**但不校验日历**：`2026-02-30` 滚成 3 月 2 日、`T24:00` 当次日，2026-12-02 复查）；`julianday(iso)` 对三种形态给出同一时刻的数值、非法日期/时刻**不**报 NULL（同上滚动）；`date(julianday(x),'+8 hours')`、`date(strftime('%s',x),'unixepoch','+8 hours')` 与前者一致 | probe6 / probe7 |
| P9 | `CAST('abc' AS REAL)` = 0（不报错）、`CAST('' AS REAL)` = 0 —— 数值解析必须自带判据/UDF | probe6 |
| P10 | `json_each` 可用：`type ∈ integer/real/text/null/true/false/array/object`，`text` 值原样（`"-1"` 是 text）；`json_type('garbage')` **抛错**（需 `CASE WHEN json_valid(x) THEN …`）；`COUNT(*) FILTER (WHERE …)` 可用；`->>` 可用 | probe6 |
| P11 | 只读连接上用户函数注册可用（`db.function('regexp_matches', …)`）；`PRAGMA query_only / trusted_schema / hard_heap_limit` 可写可回读（回读值 1 / 0 / 1073741824） | probe6 / probe11 |
| P12 | 参数个数不匹配在 `prepare().all()` 时报 `Too few/Too many parameter values were provided`；`iterate().raw(true)` 提前 `break` 后语句可复用 | probe10 |
| P13 | BLOB 读出为 `Buffer`；`safeIntegers` 下 INTEGER 为 BigInt | probe11 / probe7 |
| P14 | DuckDB `getRowObjectsJson` 的 JSON 形态：`INTEGER`→number、`BIGINT`→**字符串**、`DOUBLE/REAL`→number、`DECIMAL`→字符串、`DATE/TIMESTAMP`→字符串、`BLOB`→文本、`BOOLEAN`→bool | probe8 / probe9 |
| P15 | SQLite 原生错误文案：`no such table: X`、`no such column: X`、`near "…": syntax error`、`no such function: X`、`database is locked`、`attempt to write a readonly database`、`not authorized`、`malformed JSON` | 各 probe |

## 三、决策

| # | 决策 | 理由 | 代价 / 边界 |
|---|---|---|---|
| **D1** | **执行形态：fork 子进程**。`SandboxSession` 由一个 dedicated 子进程执行所有查询（`fork(entry, { stdio:['ignore','ignore','ignore','ipc'], execArgv: [] })`，IPC 走 JSON 序列化）。父进程一次 `--sql`/元数据命令只 spawn 一次；超时或子进程崩溃后**按需重启**。 | better-sqlite3 是同步 API，进程内没有任何手段打断长查询（P1；`OMIT_PROGRESS_CALLBACK` 无 progress handler；无 `sqlite3_interrupt` 暴露）。子进程 SIGKILL 是唯一有界手段（P2）。 | 每会话 ~0.4s 启动成本（DuckDB 冷启动 19–21s，量级可接受）；会话不并发安全 → 父进程内**串行队列**（与 DuckDB 会话实际使用方式一致）。 |
| **D2** | **layer3 只读打开**：`new Database(path, { readonly: true, fileMustExist: true })`；文件不存在/非 SQLite → `store_not_initialized`（复用 `storeInitCommand` hint 与 `classifyOpenFailure` 口径）。 | 与 DuckDB READ_ONLY 打开同层。 | — |
| **D3** | **layer2 连接加固 + 自检**：`query_only=ON`、`trusted_schema=OFF`、`hard_heap_limit=1073741824`（1 GiB，对齐 DuckDB `memory_limit`）、`busy_timeout=0`（锁冲突立即交回父进程重试，不在子进程里盲等）。加固后**回读自检**（query_only=1、trusted_schema=0、hard_heap_limit=1073741824），任一不符 → internal「只读沙箱自检失败」，不降级放行。 | P6 证明 query_only 是挡临时表/VACUUM 的第二道；P11 证明可回读。busy_timeout=0 让重试预算统一由父进程的 `readOnlyRetryMs` 控制。 | SQLite 内部排序溢出会写自己的临时文件（SQLite 内部行为，不属用户可控路径）；如实记录。 |
| **D4** | **layer1 语句关键字白名单**：剥掉前导空白与注释后取第一个关键字，只放行 `SELECT` / `WITH` / `VALUES` / `EXPLAIN`；其余（`ATTACH`/`DETACH`/`PRAGMA`/`VACUUM`/`INSERT`/`UPDATE`/`DELETE`/`CREATE`/`DROP`/`ALTER`/`REPLACE`/`ANALYZE`/`REINDEX`/`BEGIN`/`COMMIT`/`SAVEPOINT`/`LOAD`…）→ `sandbox_blocked`，hint 列出放行集合并点名 `PRAGMA` 的替代写法（`SELECT * FROM pragma_table_info('t')`）。**不依赖 `stmt.readonly`**（P3）。多语句由 prepare 拒（P7），文案与 DuckDB 同口径（「一次只接受一条语句」）。 | P5/P6 证明关键字闸门是唯一能拦住「第一次运行就产生文件副作用」的层（VACUUM INTO 先建空文件）；ATTACH 还能读任意 sqlite 文件（机密性）。`WITH … INSERT` 过得了关键字闸门，由 query_only/readonly 在库层拒绝并映射为 `sandbox_blocked`（纵深）。 | `PRAGMA` 整体拒绝是有意的收缩：表值函数形式覆盖只读需求；文档写明。 |
| **D5** | **超时**：父进程给每次 `run` 设 timer（`timeoutMs`，0=不限）；超时 → `child.kill('SIGKILL')` → 该请求以 `kind: query_timeout`（code `query_timeout`）失败，提示语沿用 `DEFAULT_TIMEOUT_HINT` / `withTimeoutHint` 注入；会话标记为「子进程已死」，下一次 `run` 惰性重启。排队中的请求各自计时从**发送时**开始。 | P1/P2：这是唯一能真正中断同步查询的手段；SIGKILL 后文件锁由内核释放，重启无残留（P2 实测可立即重开）。 | 超时的查询会被硬杀，未交付任何部分结果（与 DuckDB interrupt 同为失败语义）。 |
| **D6** | **行数截断与列名**：子进程用 `stmt.raw(true).iterate()` 读到 `limit+1` 行为止（P12 证明早停可用），`truncated = 读到 limit+1 行`；列名取 `stmt.columns()`（保留重复），父进程用**同一份** `deduplicateNames`（从 `sandbox.ts` 抽出共享模块）生成 `x` / `x:1`。列名为 `__proto__` → 与 DuckDB 路径同一条 internal「无法安全表示的列名」错误（不让后端差异变成两种行为）。 | 与 DuckDB 路径的 `runAndReadUntil(limit+1)` 语义逐字对齐。 | — |
| **D7** | **值归一化（JSON 安全）**：子进程发送前归一：`INTEGER` → 安全范围内 number、超出转十进制字符串（C2-core D5 同一条规则）；`REAL` → number，非有限值 → 字符串 `'Infinity'` / `'-Infinity'` / `'NaN'`（JSON 无法表示这些数，DuckDB 的 JSON 输出同样是这三种字符串，后端间对齐）；`TEXT` → string；`BLOB` → `0x<hex>`（C2-core D5 同一条规则）；`NULL` → null。 | stdout 唯一序列化点是 `JSON.stringify`（`output.ts`），BigInt 会直接抛（probe7 实测）；D5 规则已在 C2-core 落地，读路径沿用同一条，避免「同一后端两种整数形态」。 | 与 DuckDB 的 JSON 形态有已知差异：DuckDB 的 `BIGINT`/`DECIMAL` 是字符串、`BLOB` 是文本；SQLite 的 BLOB 是 `0x<hex>`、安全范围内 INTEGER 是 number。`--sql` 原生通道按后端方言输出，文档写明；CLI 生成的查询只取 COUNT/极值等，内部均 `Number()` 收敛，不受影响。 |
| **D8** | **锁与重试**：`SQLITE_BUSY` / `SQLITE_LOCKED` → 父进程按 `retryWithBackoff`（`readOnlyRetryMs` 预算，默认 30s）重发同一请求；耗尽 → `kind: store_locked`，文案点名「持有者可能是另一个同步/写入进程」。打开阶段撞锁（writer 持 EXCLUSIVE）同样按该预算重试。 | C2-core D4 曾判定「SQLite 上没有读者等写者的面」；实测回滚日志模式下写者 COMMIT 需要 EXCLUSIVE，读者仍可能撞 BUSY（P15），`readOnlyRetryMs` 在 SQLite 上**现在有对应面**。README/图例必须同步改口。 | 重试期间父进程按退避等待；`--timeout` 是**单次执行**上限，重试预算与之独立（与 DuckDB 相同）。 |
| **D9** | **目录查询方言（唯一出口）**：在 `store/catalog.ts` 增加读路径 SQL 常量与选择函数（`readObjectsSql(backend)`、`readTableNamesSql(backend)`、`readColumnsSql(backend, table?)`、`readSvColumnsSql(backend)`）；SQLite 用 `pragma_table_list` / `pragma_table_info`（与 store 路径同一套词汇；`mapSqliteKindRows` 复用）。`SandboxSession` 增加 `readonly backend: BackendName`；`withTimeoutHint` 保留该字段。`openGuardedSession`、`db.ts`、`stats.ts`、`query.ts`、`name-resolve.ts`、`store-precheck.ts` 全部改用。 | 现状 4 个命令文件各自内联 `information_schema` 字面量并 import `store-precheck.ts` 的 DuckDB 常量——接第二个后端时漏改任何一处就是「一个后端查错表」。 | 读路径目录 SQL 与 store 路径目录 SQL 有重叠但入口不同（会话 vs Store），共享**字符串**与映射函数，不共享执行器。 |
| **D10** | **生成式 SQL 方言**：新增 `src/query/dialect.ts` 作为读路径 SQL 的**唯一方言决策点**，接口覆盖：`tryNumber` / `tryBigInt` / `parseableInstant` / `instantKey` / `instantParam` / `shanghaiDate` / `rangeAgg`（区间极值）/ `shapePredicate`（时间形态）。DuckDB 实现输出现状 SQL（`TRY_CAST`、`arg_min/arg_max`、`timezone('Asia/Shanghai',…)::DATE`、`regexp_matches`）；SQLite 实现：`qiyu_try_double(x)` / `qiyu_try_int(x)` / `qiyu_julianday(x)` / `qiyu_shanghai_date(x)` / 标量子查询按比较键取极值、`regexp_matches(x,pat)`。子进程注册五个标量函数（`regexp_matches`、`qiyu_try_int`、`qiyu_try_double`、`qiyu_julianday`、`qiyu_shanghai_date`）。⚠️ 时间比较键不能用原生 `julianday()`（2026-12-02 实测：`2026-02-30` 被滚成 3 月 2 日、`T24:00` 当次日、小数秒按毫秒截断），与 DuckDB TIMESTAMPTZ 的严格解析分叉 —— 改为纯 JS 严格解析（返回 epoch 微秒比较键，毫秒/微秒级边界精确；非法日期/时刻 NULL）。⚠️ 时间极值不能用 `MIN/MAX/ORDER BY` 原值（SQLite 按存储类型排序：任何数 < 任何文本、文本按字典序），用按比较键排序的标量子查询。`query/table-query.ts`、`query/time-shape.ts`、`commands/db.ts` 的区间/脏值 SQL、`commands/stats.ts` 的观测/形态 SQL 全部改为经方言构建（DuckDB 分支输出与现状**逐字相同**，由快照测试钉住）。 | `TRY_CAST`→`CAST` 的静默 0（P9）、`arg_min` 不存在、`timezone()` 不存在、`json_type` 大小写与异常形态（P10）——没有方言层就只能每个调用点分支，必漂移。 | `stats` 的数值解析用 `qiyu_try_double` 对齐 DuckDB `TRY_CAST(text AS DOUBLE)` 的语义（空串/非数字 → NULL；JSON `true/false` 不算数值）；边界（科学计数法、前导空白）由测试钉住。⚠️ SQLite 把 UDF 返回的 JS `NaN` 绑定成 SQL NULL（与 DuckDB 的 DOUBLE NaN 不同），所以 `qiyu_try_double('NaN')` 返回**字符串 `'NaN'`**：它在 `MIN/MAX` 里按「文本排序高于一切数字」参与，恰好与 DuckDB 的 NaN 全序（NaN > 所有数字）和 JSON 形态一致；数值算术（`= NaN` 比较）仍无对应语义，属已知边界。`db.ts` 现有 `timeRangeOf`/`dirtyTimeValues` 与 `table-query.ts` 的重复实现合并到同一构造点。 |
| **D11** | **错误翻译**：`query/errors.ts` 增加 SQLite 分支（`classifySqliteError`），仍由 `emitQueryFailure` 单一出口渲染。判据锚报文开头（`no such table:` / `no such column:` / `near "…": syntax error` / `no such function:` / `attempt to write a readonly database` / `not authorized` / `database is locked`）；表/列候选复用 `suggestNames` 与同一 hint。SQLite 的 `near "…"` 回显片段是用户自己写的 SQL，保留但过 `sanitizeMessage`；不做 DuckDB 的「值回显」脱敏（SQLite 无该通道，实测报文不含行值）。`retryable` 一律 false（与 DuckDB 同口径）。 | 现有翻译表按 DuckDB 报文形态编写；直接复用会把 SQLite 错误落到「查询执行失败」兜底，Agent 拿不到候选与可执行修法。 | `driftFailureFor`（`--table` 漂移识别）同样需要 SQLite 形态；判据与 DuckDB 分支共用「缺失名属于该表声明」的语义。 |
| **D12** | **脱敏等价**：`query/mask.ts` 不按后端分支（纯函数 + 列名/值形态判据），补 SQLite 端到端用例：`--table` 通道 PII 列整列脱敏、`--sql` 通道 `SELECT userPhone FROM sessions` 列名级命中、`SELECT userPhone AS p FROM sessions` 值级兜底命中、`--no-mask` 警告。`SUMMARIZE` 判据在 SQLite 上不适用（SQLite 无该语法），不新增分支。 | spec §7.2 的两条通道与后端无关；缺的只是证据。 | — |
| **D13** | **能力闸门解除**：`READ_SANDBOX_BACKENDS` 加入 `'sqlite'`；`assertReadPathBackend` 保留原样（对 C2-pg/mysql 继续拒绝），错误文案里的「C2-read 未交付」改为「该后端没有只读沙箱实现」，两条出路按后端展示。`--backend` 的恢复命令回显（C2-core 已做）不变。 | 唯一收口点不动；未来后端自动被挡。 | 文案改动涉及测试断言，逐处更新。 |
| **D14** | **打包与依赖**：子进程入口是**纯 JS 文件** `src/query/sqlite-read-child.mjs`，由 `scripts/copy-assets.mjs` 复制到 `dist/query/`（与 skill 正文同款），`check-pack` 纳入清单；父进程用 `import.meta.url` 相对定位（vitest 与 dist 两态都成立）。Node < 22 与 `better-sqlite3` 缺失的判定**复用写路径的预检**（抽到共享模块，唯一实现），错误 kind/文案与写路径一致。 | 测试直接 fork 源码旁的 `.mjs`，不需要先 build；发布包靠 copy-assets 带上。 | 新增一个构建资源，`check-pack` 与 CI 需覆盖。 |
| **D16** | **`EXPLAIN` 的 SQLite 形态**：目标语句是 `PRAGMA` / `ATTACH` / `DETACH` / `VACUUM` 时闸门直接拒绝（`sandbox_blocked`）—— 实测 `EXPLAIN PRAGMA query_only=OFF` 返回 `reader=true` 的满行结果，并且**真的执行**了 PRAGMA（会话 query_only 变 0）；`EXPLAIN QUERY PLAN VACUUM INTO …` 不执行。子进程在执行后复核 `query_only=1`，被改掉即以 `SELF_CHECK_FAILED` 交回（纵深）。`EXPLAIN ANALYZE` 是语法错（SQLite 无此形式，**不存在** DuckDB 的「ANALYZE 会执行内层」穿透面），交 prepare 报语法错。 | 只读 + query_only 挡写，但挡不住「在同一个只读连接上关掉 query_only」，DuckDB 侧设计稿的「纯 EXPLAIN 不执行内层」对 SQLite 的 PRAGMA 不成立。 | 合法的 `EXPLAIN SELECT …` / `EXPLAIN QUERY PLAN SELECT …` 照常放行。 |
| **D15** | **子进程生命周期**：父进程 `close()` → `SIGKILL` + `await exit`（含「就绪时刻与 close 并发」——就绪后先查 `closed`，已关就杀掉替代子进程并拒查询；启动中的子进程一并记账，`close()` 逐个杀）；子进程以独立进程组启动（POSIX `detached`）——父进程被 Ctrl-C（SIGINT 发往前台进程组）时不被连坐，由父进程 `close()` 统一收尾；父进程 `exit` 钩子兜底杀子（正常/异常/信号退出）；子进程监听 `disconnect`（父进程死亡）自行退出。 | P2 实测 SIGKILL 及时；孤儿进程会继续持有文件句柄与内存。 | ⚠️ **已知边界**（CodeRabbit 2026-12-02 实测）：子进程正卡在同步原生调用（长查询）期间**收不到** `disconnect`，会等查询跑完才退出 —— 父进程被 SIGKILL 时存在残留窗口。彻底修复需要 C 侧父进程句柄监视（POSIX 无内建；起独立看门狗进程又需要保活手段）；超时本身会 SIGKILL 子进程，残留只在「父进程被杀且子进程正在长查询」时出现。`SIGINT` 路径由进程组 + 父进程 `close()` 覆盖。 |

## 四、SandboxSession 接口变化

```ts
export interface SandboxSession {
  readonly backend: BackendName          // 新增：方言选择依据（D9）
  run(sql: string, opts?: SandboxRunOptions): Promise<SandboxResult>
  close(): Promise<void>
}
```

- `openSandbox(cfg)` 改为按 `cfg.backend` 分派：`duckdb` → 现有实现；`sqlite` → `openSqliteSandbox(cfg)`。
- `withTimeoutHint` 原样转发 `backend`。
- 现有测试里的伪会话对象需补 `backend`（构造点少，逐个补）。

## 五、验收判据

1. **闸门放行**：`--backend sqlite` 上 `query --sql` / `query --table` / `db tables` / `db describe` / `stats fields` / `resolve` / `ticket --staff <名字>` 全部能跑（真实建一个含声明表的 sqlite 库，写入夹具行）。
2. **跨后端 parity**：同一份逻辑数据分别建 duckdb 与 sqlite 库，下列输出在归一化后端专属提示后**逐字段相等**：`db tables`（rows / time_range / pii_columns / warnings 除外的一致性键）、`db describe <每张声明表>`、`query --table --since/--until`（rows 顺序与值）、`query --table --group-by`、`stats fields`（fields 的 min/max/minus_one/nulls/rows_present）、`resolve` 正反例。脏时间值（`not-a-date` / 非数字 epoch）在两端都进 dirty 计数且不进 time_range。
3. **沙箱拦截**：`ATTACH`、`DETACH`、`PRAGMA journal_mode=WAL`、`PRAGMA table_info(t)`、`VACUUM`、`VACUUM INTO`、`CREATE TEMP TABLE`、`INSERT`、`UPDATE`、`DELETE`、`CREATE TABLE`、`DROP TABLE`、`ALTER TABLE`、`REPLACE`、`BEGIN`、多条语句、`WITH … INSERT`、`SELECT load_extension(...)` → 全部失败，`kind: usage`、`code: sandbox_blocked`（`WITH … INSERT` 与 `load_extension` 经库层拒绝后映射到同一 code），且**目标文件未被创建/修改**（VACUUM INTO 的路径在测试后不存在）。
4. **超时**：`query --sql '<递归 CTE 长查询>' --timeout 1` 在约 1s + 终止延迟（实测 ≤2s）内以 `query_timeout` 失败；之后同一进程内的下一会话正常（子进程已重启）；`--timeout 0` 不设 timer（用短查询验证不误杀）。
5. **截断与列名**：`--limit N` 的 `truncated` 语义与 DuckDB 一致；`SELECT 1 AS x, 2 AS x` → 列 `x`/`x:1`；`SELECT 1 AS "__proto__"` → internal（与 DuckDB 同一句）。
6. **错误翻译**：未知表 → `表 X 不存在` + 候选；未知列 → 候选；`SELEC 1` → `SQL 语法错误`；`SELECT * FROM sessions` 删表后 → 缺表成因 + `missingTableCauses`；非 SQLite 文件 → `store_not_initialized`（不裸透 `file is not a database`）；锁冲突耗尽 → `store_locked`（文案点名 sqlite 写者）。
7. **脱敏**：判据 2 的 `--table` / `--sql` 通道 PII 列脱敏、别名值级兜底、`mask_warnings`、`--no-mask` 警告与 DuckDB 行为一致。
8. **依赖/运行时**：`better-sqlite3` 缺失（注入 importer 或临时重命名 node_modules 场景）→ `store_not_initialized` + 安装 hint；Node < 22 预检与写路径同一句（不实际降级 Node，用判定函数单测）。
9. **打包**：`npm run build` 后 `dist/query/sqlite-read-child.mjs` 在场；`check-pack` 通过；`npm pack` 安装到临时目录后 `--backend sqlite` 的读命令可跑（沙箱内实测）。
10. **子进程治理**：命令结束/超时/异常/SIGINT/SIGTERM 后无残留子进程（测试断言 child 已退出；信号路径 2026-12-02 实测）；父进程被 **SIGKILL** 时，子进程空闲（事件循环可跑）在 disconnect 后立即退出；子进程**正卡在同步查询**时要等查询跑完（POSIX 无父进程句柄监视，见 D15 已知边界）——不作为硬验收，记为运行边界。
11. **文档与文案**：README 的「sqlite 只覆盖写路径」段、`docs/qiyu-cli-design.md` §545 附近的说明、`store-notes.ts` 的 backend 释义、`capabilities.ts` 文案全部翻转；全仓 grep 不再出现「读路径仅 DuckDB / C2-read 未交付」；命令输出里的 hint 仍指向真实可执行的命令。
12. **回归**：全量 `node scripts/test-shards.mjs` 4 片绿；`typecheck` 0；`skill check` 退出 0（契约版本是否 +1 按 D13 的最终文案决定）；`check-pack` 通过；Linux / Windows 真机跑 sqlite 读路径批（含判据 3 的拦截集合与判据 4 的超时）。
13. **不做网络请求**：全部测试桩/本地库；真实七鱼 API 零请求。
14. **安全**：子进程只读打开 + query_only 自检失败即拒绝；IPC 只接受本进程写入；STRICT：子进程 stdout 不写任何内容（stdout 只归父进程的 JSON 信封）。

## 六、边界与如实记录

- **`--sql` 是后端方言**：同一条 SQL 不保证跨后端可移植（`TRY_CAST`、`arg_min`、`SUMMARIZE`、`DESCRIBE` 等是 DuckDB 方言；`pragma_table_info`、`json_each` 是 SQLite 方言）。文档与 hint 按后端说明。
- **值形态差异**（D7）：DuckDB 的 BIGINT/DECIMAL/BLOB JSON 形态与 SQLite 不同；CLI 生成的查询不受影响，`--sql` 通道按后端输出。
- **锁语义**：回滚日志模式下读者可被写者的 COMMIT 短暂挡住（D8），重试预算 `readOnlyRetryMs` 现在对 sqlite 生效。
- **超时的粒度**：超时杀的是整个子进程（该会话内所有在途/排队请求一起失败），不是单条语句的中断；单命令通常一次只有一个在途查询。
- **子进程启动成本**：每命令 ~0.4s（本机实测）；不追求常驻。
- **`stmt.readonly` 不作判据**（P3）；关键字白名单是陈述级防线，库层 readonly/query_only 是兜底。
- **Windows**：`child.kill('SIGKILL')` 走 TerminateProcess，真机验证判据 4/10；`--timeout` 的毫秒级上界在 Windows 上按实测记录。
- **SUMMARIZE/`LOAD`/扩展**：SQLite 无对应面；`load_extension` 默认关闭（P4），无需额外代码。
- **未覆盖**：PG/MySQL（C2-pg/mysql）；WAL；SQLite 内部临时文件落盘（SQLite 自身行为）。

## 七、实施流程

spec 定稿 → 实施计划 `docs/superpowers/plans/2026-12-02-C2-read.md` → TDD 实施 → 全量四片 + typecheck + build/skill check/check-pack → CodeRabbit + Codex 两路审查 → 修订 → Linux/Windows 真机 → PR → 合并（站立授权）→ 0.4.0 发版（minor：新增后端读能力）→ HANDOFF/记忆回写。

## 八、开放问题（本段内定稿，不留给后段）

1. ~~`qiyu_try_double` 的精确语义~~ **已定稿（2026-12-02，与 DuckDB 对拍）**：空串/非数字 → NULL；十进制与科学计数法接受；数字分组下划线（`1_0`→10）接受、位置非法的下划线 NULL；`inf`/`nan`（任意大小写、带符号）接受，输出经值归一变字符串；`0x10`/`0b10` 是 **NULL**（`Number()` 会给 16/2，不收紧就会把非数值字段统计成数字）。`qiyu_try_int` 同样对齐 `TRY_CAST(text AS BIGINT)`：按**远离零**取整、十进制用 BigInt 精确解析（`9007199254740993.0` 不丢精度）。**未覆盖边界**：JSON 文本里的尾逗号等 DuckDB 宽 JSON 写法（`json_valid` 两后端不同）；`T24:00` 与历史 `Asia/Shanghai` 夏令时（DuckDB 接受/偏移不同，SQLite 严格键判 NULL 或固定 +8）。
2. `db.ts` 的区间/脏值实现与 `table-query.ts` 合并后，`db tables` 的 SQL 形态变化是否影响现有快照测试——以「DuckDB 分支输出逐字不变」为硬约束。
3. 契约版本：若 skill 正文无变化则保持 6；若 backend 释义/错误示例需要改 skill 文档，则 6→7 并按 `documents.test.ts` 的结构标记规则补一条。
