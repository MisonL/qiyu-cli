# C2-mysql：MySQL 后端设计

日期：2026-12-05　状态：approved（延续 C2 四段推进；用户在 2026-12-05 明确「继续推进」）
前置：C2-core（SQLite 写后端，0.3.0）/ C2-read（SQLite 只读沙箱，0.4.0）/ C2-pg
（PostgreSQL 后端，0.5.0）已交付。本段为 C2 第四段。

## 〇、红线（不变）

- 开发与测试不向真实七鱼服务发任何请求；凭证不进 stdout（连接串密码连末四位也不出现）。
- 仓库（含历史）不含企业专属信息；真实 MySQL 连接串只放 gitignored `private/` 或环境变量。
- 沙箱只读三层对 MySQL 必须等效成立（见 D9/D10 的诚实边界）。

## 一、目标与非目标

### 1.1 目标

1. **MySQL 写后端可用**：`--backend mysql` / `QIYU_STORE_BACKEND=mysql` / 配置
   `store.backend: "mysql"` 三来源生效；`Store` 契约（init/tables/count/upsert/delete/
   transaction/query/close）语义与其余三后端一致；跨后端 parity 扩到四方。
2. **MySQL 读路径可用**：三层只读沙箱等效实现；方言 SQL 收敛到 `dialect.ts` 的
   MySQL 分支；读命令输出与 DuckDB 后端逐字段一致（后端专属差异如实记录）。
3. **能力闸门放行 mysql**（此后 READ_SANDBOX_BACKENDS = 四后端全集）。
4. **凭据卫生**：`mysql://` URI 与 PG 同标准——密码只在输入侧，任何输出只回显
   host/db；脱敏仍是唯一实现点（`core/pg-uri.ts` 泛化为 `core/db-uri.ts`）。
5. **可验证**：单元测试 + 四方 parity + 真实 MySQL 8.4 容器（本机 Docker 与 Linux
   真机）；CI 增加 MySQL service 跑集成批；无 MySQL 环境时该批 skip 并注明。

### 1.2 非目标

- MariaDB 兼容（`JSON_TABLE`/`INSERT … AS new` 语义不保证）；连接池；SSL 证书管理；
  服务端账号/授权管理（文档给最小权限清单）；流式游标；MySQL < 8.0.19；任何真实
  七鱼请求。

## 二、实测事实（2026-12-05，本机 Docker `mysql:8.4` 8.4.13 + `mysql2@3.26.1`）

| # | 事实 | 证据 |
|---|---|---|
| M1 | 驱动默认类型：`BIGINT` → **number（>2^53 丢精度！）**、`DECIMAL` → string、`INT`/`DOUBLE` → number、`DATETIME/DATE` → JS `Date`、`JSON` → 对象、`BLOB` → Buffer。连接选项 `supportBigNumbers+bigNumberStrings` 后 BIGINT 全 string 精确；`dateStrings` 后 DATE/DATETIME 原始文本（微秒精度）。 | probe1/2 Q1 |
| M2 | 错误锚点（errno/sqlState）：缺表 1146/42S02、缺列 1054/42S22、语法 1064/42000、缺函数 1305/42000、读写事务写 1792/25006、密码错 1045/28000、库不可达（无权限）1044/42000、无 FILE 权 1227/42000、语句超时 3024/HY000。 | probe1/2 |
| M3 | 多语句（`SELECT 1; SELECT 2`）在 `multipleStatements:false`（默认）下被**服务端**以 1064 拒绝——与 PG 简单协议不同，多语句面天然关闭。 | probe1 P3 |
| M4 | `START TRANSACTION READ ONLY` 内 `INSERT` → 1792；`SELECT` 正常；**`SET SESSION …` 被允许**；**DDL（CREATE TABLE）在只读事务里成功**（DDL 隐式提交，随后在 autocommit 下执行）——只读事务**挡不住 DDL**，沙箱必须靠语句白名单 + 权限层（D9/D10）。 | probe2 Q7/Q8 |
| M5 | `SET SESSION MAX_EXECUTION_TIME=ms` 与语句级 hint `/*+ MAX_EXECUTION_TIME(n) */` 均生效；超时 → 3024，**连接继续可用**；只影响 SELECT。 | probe2 Q2 |
| M6 | `GET_LOCK(name,0)`：同连接重入计数、跨连接互斥（1/0）；`RELEASE_LOCK` 后可得；**连接关闭自动释放**。名称全局（不分库），≤64 字符。 | probe1 P6 / 终探针 |
| M7 | `information_schema`：`TABLE_TYPE` 取值 `BASE TABLE`/`VIEW`；`DATA_TYPE` 小写；`COLUMN_KEY` 给 `PRI`/`UNI`；`TABLE_SCHEMA = DATABASE()` 限定当前库；`lower_case_table_names=0`（Linux 表名大小写敏感）。 | probe2 Q1/Q7、probe3 R6 |
| M8 | JSON：`JSON_TYPE` 返回**大写**（`ARRAY`/`OBJECT`）；`JSON_VALID` 可用；`JSON_EXTRACT(JSON 字符串标量,'$.name')` → NULL（不抛，与 SQLite 不同）；`JSON_UNQUOTE(JSON_EXTRACT(e,'$.value'))` 可用于取值。`JSON_TABLE(expr,'$[*]' COLUMNS(v JSON PATH '$'))` 可展开数组，实参为 NULL（CASE 守卫生成）时不报错、产出空集；坏 payload/非数组容器经 `JSON_VALID`+`JSON_TYPE='ARRAY'` WHERE 守卫后整条查询不炸；JSON 字符串元素（内容像对象）不命中（与 DuckDB/PG 一致）。 | probe1 P8、probe2 Q11 |
| M9 | **`JSON_ARRAYAGG(DISTINCT …)` 不支持（1064）**；改用内层 `SELECT DISTINCT` 子查询 + 外层 `JSON_ARRAYAGG` 等价（probe Q4）。`JSON_ARRAYAGG` 保留 NULL 元素、不保证顺序（label 取 min 在 JS，顺序无关）。 | probe2 Q4、probe3 R5 |
| M10 | `CAST('2026-10-14T02:00:00Z' AS DATETIME(6))` 在会话 `time_zone='+00:00'` 下把 Z/±HH:MM 后缀**按偏移归一为 UTC 墙钟**（`…23:59:59.999+08:00` → `15:59:59.999`）；无分数秒 OK；>6 位小数按微秒**四舍五入**；非法日期（2-30）→ NULL；小写 `t/z` 会被**当作日期截断**（时间部分丢弃）→ 必须靠 `ISO_SHAPES` 正则先挡；CAST 对尾部垃圾**前缀宽容**（`…Zextra` 也解析）→ 同样靠正则挡。 | probe4 S1 |
| M11 | **`CONVERT_TZ('1969-12-31 15:59:59.999','+00:00','+08:00')` 对负 epoch 直接返回原值**（未偏移）——MySQL 8.4 实测异常。设计**完全不用 CONVERT_TZ**：日分桶用纯算术 `FLOOR((TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00', CAST(col AS DATETIME(6))) + 28800000000)/86400000000.0)`，pre-1970 与跨午夜边界实测全对（-1/0/20727/20740/20741）。 | probe4 S2 + 终探针 |
| M12 | `STR_TO_DATE` 的 `%f` 要求分数秒**必须存在**（无分数 → NULL）；两格式 COALESCE 虽可行但会双占位符。结合 M10，参数位统一 `CAST(? AS DATETIME(6))`（`+08:00` 形态参数归一为 UTC 墙钟，单占位符）。 | probe2 Q3、probe4 S3 |
| M13 | `CAST(x AS DECIMAL)` 对垃圾**前缀宽容**：`'1e3'`→1000、`'0x10'`→0、`'1_0'`→1、`' 42'`→42——epoch-ms 守卫必须**先** `REGEXP_LIKE(x,'^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$')` 再 `ROUND(CAST(x AS DECIMAL(38,10))) BETWEEN ±2^63`。最终键：`1e3` 接受（与 PG 同）、`0x10`/`1_0`/前导空白拒绝（PG 接受 0x10/1_0——**如实记录的后端差异**）。分数按 round 半远离零（1.6→2、-1.6→-2，与 PG 同）。 | probe3 R2、probe4 S5/S6 |
| M14 | `ALTER TABLE … ADD COLUMN IF NOT EXISTS` **不支持**（1064）→ 幂等补列须查 `information_schema.columns` 后 `ALTER`（同 SQLite 的 pragma 路线）。`TEXT/BLOB` 不能做主键（1170，需前缀长度）→ **PK 列必须 VARCHAR(n)**；`VARCHAR(255)` 主键与 `MEDIUMTEXT` 前缀唯一索引可用；`INTEGER` 是 `INT` 的合法别名。 | probe3 R1、终探针 |
| M15 | `INSERT … VALUES … AS new ON DUPLICATE KEY UPDATE col = new.col`（8.0.19+）可用，批量多行可；`affectedRows` 对「改值」计 2，**不能用作写入行数**（写回值用规划行数）。 | probe3 R4 |
| M16 | `EXPLAIN ANALYZE SELECT …` **会真实执行** → 沙箱必须拒绝（与 DuckDB 的 EXPLAIN ANALYZE 规则一致）。`EXPLAIN` 不能包 LIMIT 子查询 → 直执行。 | 终探针、probe1 P11 |
| M17 | 默认 `sql_mode` 无 `ANSI_QUOTES`（双引号是字符串）；`SET SESSION sql_mode=CONCAT(@@sql_mode,',ANSI_QUOTES')` 后双引号解析为标识符、反引号恒可用。`SET SESSION TRANSACTION READ ONLY` 对后续事务生效。utf8mb4 / utf8mb4_unicode_ci。 | probe2 Q1/Q10、终探针 |
| M18 | 版本 8.4.13（LTS 线）；`JSON_TABLE` 8.0.4+、`AS new` upsert 8.0.19+ → 服务端下限 **8.0.19**。 | probe2 Q1 |
| M19 | **custom-field 聚合的三个实测事实**（真库 12.7 万会话 + 8.0.19 容器）:① `JSON_ARRAYAGG` 把 NULL 编进数组（8.0.19 与 8.4 同），整月产出 637KB 全 null 的 descriptions、单条 SQL 316s；② `GROUP_CONCAT(DISTINCT JSON_QUOTE(d) ORDER BY …)` 原生**跳过 NULL**（两版本同），+ `CAST(CONCAT('[' , …, ']') AS JSON)` 得同形 JSON 列（驱动同样解析为数组），同库实测 **94s、30 字节**，且 (code, sessions) 与原形态逐项一致；`group_concat_max_len` 默认 1024 字节、须在会话建立时抬高（截断多落 JSON 串中段 → CAST AS JSON 报错，响亮失败）；③ `JSON_TABLE(NULL, '$[*]' …)` 在 8.0.19 与 8.4 上都实测为**空集不抛** → 外层 WHERE 重复 `JSON_VALID`/`JSON_TYPE` 守卫纯属每行两次多余的全量 JSON 解析（整月实测 316s→158s），守卫只需在 CASE 实参里保留一份。 | probe7、probe-8019 |
| M20 | **评审修正轮（CodeRabbit 2026-12-05，逐条实测核实）**：① `/*! … */` 是**可执行**注释（`SELECT 1 /*! + 41 */` → 42）——扫描器必须拒绝而非跳过，否则可藏 `INTO OUTFILE`、尾部形态会被 strip 逻辑剥掉改变语义；② `NO_BACKSLASH_ESCAPES` 下 `'…\\.'` 字面量语义翻转（正则实测不命中分数秒 ISO 值）——会话建立时 `REPLACE(@@sql_mode,'NO_BACKSLASH_ESCAPES','')` 剥离（两版本接受）；③ `CAST('…+0800' AS DATETIME(6))` → **NULL**（两版本）——`REGEXP_REPLACE` 补冒号后 CAST 正确；④ 表默认继承库排序规则（实测库为 `utf8mb4_0900_ai_ci`）——显式 `COLLATE=utf8mb4_0900_bin` 后 `A`/`a`/`A ` 三键互不冲突（两版本可用）；⑤ mysql2 `ConnectionConfig` 合并时**对象选项优先于 URI**（实测 `{uri:?allowPublicKeyRetrieval=false, allowPublicKeyRetrieval:true}` → true）——需要「用户写过以用户为准」的选项先查 URI；⑥ `SELECT SLEEP(2)` 在 `MAX_EXECUTION_TIME` 下两版本均报 3024（不返回 1），集成用例的断言成立；⑦ mysql2 客户端格式化**不替换**字符串字面量内的 `?`（正则量词安全，实测 + 真库跑通为证）。 | review-probe、probe-compat |
| M21 | **第二轮评审（Codex 2026-12-06）实测事实**：① `store init` 对 MySQL URI 曾按文件路径 mkdir（cwd 下建出含明文口令的 `mysql:` 目录，集成实测复现）——判据收敛到 `isSqlUri`；② `/*+ SET_VAR(max_execution_time=0) */` 能关闭会话超时（8.0.19 探针 SLEEP 跑满）——扫描器拒绝 SET_VAR 与 MAX_EXECUTION_TIME 提示；③ mysql2 `parseUrl` 读入 `password2`/`password3`/`passwordSha1` 为口令（SEKRET 探针）——脱敏按口令键前缀默认拒绝；④ 显式 `description: null` 经 `CAST(JSON null AS CHAR)` 得字符串 `'null'`——`JSON_TYPE='NULL'` 映射回 SQL NULL；⑤ GROUP_CONCAT 在 max_len=7 时产出**合法但少元素**的 JSON（静默截断）——外层按「JSON_LENGTH == COUNT(DISTINCT 非空 d)」校验，不等则 CAST 非法 JSON 报错。 | codex-review、probe-cf-fix |
| M22 | **复评轮两条 P1 实测事实**：① MySQL 块注释**不嵌套**——`/* a /* b */ COMMIT` 的 COMMIT 会被执行（`SELECT 1 /* outer /* inner */ + 41` → 42），共享事务闸门必须按非嵌套语义扫描；② `COUNT(DISTINCT CAST(x AS CHAR))` 走连接排序规则（实测 utf8mb4_unicode_ci，x/X 合一），`JSON_QUOTE` 结果实测 utf8mb4_bin——截断哨兵的计数必须与 GROUP_CONCAT 的输入用同一判据（JSON_QUOTE），否则仅大小写不同的合法 description 被误报截断。 | rereview-probe |
| M23 | **复评三（PG 反向回归）实测事实**：PostgreSQL 块注释**可嵌套**——真实 PG 容器执行 `SELECT 1 /* outer /* inner */ */ + 41` → 42、`/* outer /* inner */ */ COMMIT` → COMMIT 成功；而 MySQL/SQLite 非嵌套。同一个注释扫描器无法同时服务两种语义（统一成任一侧都有一侧漏判），事务闸门必须按方言参数化（`rawTxControlAtStart(sql, dialect)`）。 | rereview3-probe |

## 三、决策

| # | 决策 | 理由 | 代价 / 边界 |
|---|---|---|---|
| **D1** | 后端名 `mysql`；`BackendName = 'duckdb' | 'sqlite' | 'postgres' | 'mysql'`；`--backend` 闭集与 hint 文案、README/skill/图例的 backend 取值逐处 grep 更新（M7 之外的所有「三后端」措辞）。 | 与官方名一致；C2 段收口。 | 既有断言/文案的「三个后端」处逐一更新，防漂移。 |
| **D2** | **URI 承载与脱敏泛化**：`mysql://user:pass@host:3306/db` 与 PG 同构。`core/pg-uri.ts` 泛化为 `core/db-uri.ts`：`isSqlUri()` 识别 `postgres(ql)?://` 与 `mysql://`；`redactConnString()` 对两种 scheme 同规则脱敏（userinfo 密码 + query 密码键）；config 解析：backend=mysql 时 path 必须是 `mysql://` 前缀（否则 usage 点名合法形态），**逆守卫**扩展为「任何 SQL URI 出现在非对应后端 → 拒绝」。`storeLocationOf` 内部施放不变（19 调用点零改动）。 | 与 PG D2 同一模型，避免两套 URI 判定漂移。 | 文件保持不变（`pg-uri.ts` → `db-uri.ts` 改名 + 重新导出一次，调用点 import 更新）。 |
| **D3** | **驱动 `mysql2`** 入 optionalDependencies、惰性加载；服务端 ≥ **8.0.19**（M18），打开时 `SELECT VERSION()` 解析，低版本 `store_not_initialized` + 升级 hint；缺失依赖 → 与 better-sqlite3/pg 同款「依赖未安装」hint。连接选项固定：`supportBigNumbers:true, bigNumberStrings:true, dateStrings:true, multipleStatements:false, timezone:'Z'`（M1/M3）。 | M1 的 BIGINT 丢精度默认值不可接受；dateStrings 让 DATE/DATETIME 原始文本与 PG 一致。 | `mysql2` 无 install script；CI 与容器实测。 |
| **D4** | **写路径排他与连接**：单连接串行队列（同 SQLite/PG 契约）；打开后 `SELECT GET_LOCK(CONCAT('qiyu:', DATABASE()), 0)`（M6），拿不到 → `store_locked`（不等）；`close()` 先 `RELEASE_LOCK` 再断连；进程死亡自动释放。锁名**全局**（不分库）→ 名字带 `DATABASE()`，但同名库（不同实例）互不影响（锁是实例级）。 | 与既有 `store_locked` 语义对齐；M6 证明原子获取与自动释放。 | 锁是服务器实例级：**不同库名不会互撞**；同名库在任何客户端都必然撞（单写者模型的意图）。 |
| **D5** | **事务**：`START TRANSACTION`（默认 REPEATABLE READ）/`COMMIT`/异常 `ROLLBACK`；不得嵌套（usage）。写事务内 DDL 隐式提交（M4 同源）→ 迁移每版本独立执行、不包外层事务（与其余后端同规则）。 | Store 契约一致；单写者下无隔离面。 | 隔离级别不可配。 |
| **D6** | **占位符**：mysql2 原生 `?`——**无翻译层**（对比 PG D6 的 `$n` 翻译）。生成式 SQL 的 `?` 直接绑定；用户 `--sql` 的占位符规则与既有保持一致（参数个数不匹配仍拒绝）。 | 驱动原生支持，少一层词法翻译面。 | 与 PG 的行为差要在文档记录（同一 SQL 字符串在 MySQL 上能跑的 `?` 语义不同——`--sql` 通道本就禁止外部参数）。 |
| **D7** | **DDL 与迁移**：`MigrationExec` 增加 `ddl(t)` 方法（迁移正文 `exec(ddlFor(t))` 改 `exec.ddl(t)`，约 10 处，schema.ts 内收口）；MySQL 类型映射：**PK 成员 VARCHAR→VARCHAR(191)、其余 VARCHAR→MEDIUMTEXT、INTEGER→INT**（M14；MEDIUMTEXT 承载大 payload。191 而非 255：utf8mb4 下 191×4=764 字节，落在 InnoDB 767 字节索引前缀上限内，8.0.19 也可用；Codex 2026-12-06 P2 复核时本行与实现不一致，以实现为准收敛）；幂等补列走 `information_schema.columns` 查询 + `ALTER`（M14）；所有 qiyu 连接会话置 `ANSI_QUOTES`（M17），使共享 SQL 的双引号标识符语义不变。v10 重建迁移按 SQLite 语义原语（新建→拷贝→换名）在事务内实现。 | 共享 `ddlFor` 用双引号标识符 + 裸 VARCHAR；MySQL 只需类型映射与 ANSI_QUOTES 即可复用，不重写十处迁移正文。 | MEDIUMTEXT 无索引——只有 PK 需要索引，已满足；`payload` 大小上限 16MB/行，超限如实报错。 |
| **D8** | **身份指纹与 init**：`information_schema.tables/columns` 限 `TABLE_SCHEMA = DATABASE()`；`store/foreign.ts` 五类判据复用；非空他库拒绝且不写；空库/仅 qiyu 表建表/迁移。 | 与另三后端同口径。 | 混合库按他库拒绝（保守）。 |
| **D9** | **读沙箱：进程内 `mysql2` 连接，不用子进程**：连接可被服务端 `MAX_EXECUTION_TIME` 取消且保持可用（M5），无阻塞同步调用。`SandboxSession` 接口不变（backend='mysql'）。`run` 由内部 Promise 链串行化；每次 run 的 `SET SESSION MAX_EXECUTION_TIME` → `START TRANSACTION READ ONLY` → 语句 → `ROLLBACK` 构成不可分割临界区（DB 层单连接天然串行）。会话初始化：`SET time_zone='+00:00'`（M10 的 CAST 语义前提）、`sql_mode += ANSI_QUOTES`（M17）、`SET SESSION TRANSACTION READ ONLY`（默认只读兜底）。**诚实边界**：只读事务**挡不住 DDL**（M4）——沙箱的第一道防线是 D10 语句白名单，最终边界是只读账号授权（权限层，同 PG D10 ③）。 | 与 PG D9 同构；少一层进程管理。 | 单连接串行，不支持并发（与现有一致）；DDL 防护依赖白名单+权限（文档写明）。 |
| **D10** | **沙箱语句层**：① 词法单语句判据——MySQL 方言扫描器：`'…'`（`\\` 转义 + `''` 双写）/`"…"`（ANSI_QUOTES 下标识符，`""` 双写；扫描器两种都按可跳过处理）/反引号（`` ` `` 双写）/`#`、`-- `（后随空白）、`/* */`（**不嵌套**）；分号后仅空白/注释。多语句服务端也会拒（M3），本层只为干净报错。② 语句头白名单 `SELECT/WITH/VALUES/EXPLAIN`；`EXPLAIN ANALYZE` **拒绝**（M16：会真执行）；语句内出现独立词序列 `INTO OUTFILE`/`INTO DUMPFILE` **拒绝**（SELECT 尾部文件写）。③ 事务层与超时见 D9/D11。④ 权限层（文档契约）：只读账号仅 SELECT（推荐 `GRANT SELECT`），错误 1227/1142 的 hint 指向 README 最小权限清单。 | MySQL 无 schema 限定内建函数（无 `pg_catalog.` 等价物）——**库里同名存储函数可遮盖内建函数**，此为如实记录的未覆盖边界（statement 白名单挡住 CLI 侧创建；对「读另一份被投毒的库」场景，权限层仍是最终边界）。 | 词法扫描器新增 MySQL 转义与注释规则；测试矩阵钉住 `'a\\'?b'`、`` `a``?` ``、`#?`、`-- ?`、`/*?*/` 与 OUTFILE 变体。 |
| **D11** | **超时**：每次 run 前 `SET SESSION MAX_EXECUTION_TIME = <ms>`（0 → 0 = 不限）；3024 → `kind: query_timeout`（hint 沿用既有 withTimeoutHint）；连接保持可用（M5）。 | 服务端取消语义干净。 | 只对 SELECT 生效——白名单保证只跑 SELECT 类。 |
| **D12** | **行截断与字节护栏**：`SELECT/WITH/VALUES` 包裹 `SELECT * FROM (<sql>) AS qiyu_sub LIMIT <limit+1>`；`EXPLAIN` 直执行；结果归一化后总 UTF-8 字节 > `MAX_RESULT_BYTES`（32 MiB，与 PG 同）→ `query_error`。列名重复经同一 `deduplicateNames`。 | 与 PG D12 同语义。 | 同 PG 的记录：字节护栏只在沙箱层。 |
| **D13** | **值归一**：BIGINT/DECIMAL → string（D3 选项）；INT/DOUBLE → number（非有限值 → 字符串，同一 `normalizeValue` 实现点）；DATE/DATETIME(6) → 原始文本（`2026-10-13`、`2026-10-13 10:00:00.123456`，与 PG 原始文本同构）；BLOB → `0x<hex>`；JSON → 驱动默认对象（`--sql` 通道，与 PG jsonb 同为对象——比 DuckDB 的字符串形态更接近 PG）。 | JSON 安全、与 PG 归一规则几乎逐条对齐。 | TINYINT(1) 是 number 不是 bool（qiyu 声明表无该型）。DATETIME 文本形态与 PG 的 `2026-10-13 10:00:00.5` 微秒截断规则一致。 |
| **D14** | **方言层**（`dialect.ts` 增 MYSQL 分支；其余分支不动）：
  - 时间键（iso）：`CAST(<col> AS DATETIME(6))`（M10：会话 `time_zone='+00:00'` 下 Z/偏移归一为 UTC 墙钟；形态谓词先以 `REGEXP_LIKE` + `CAST(…) IS NOT NULL` 双守卫）。
  - epoch-ms 键：M13 的 REGEXP + `ROUND(CAST(… AS DECIMAL(38,10)))` 范围守卫。
  - 参数位：`CAST(? AS DATETIME(6))`（M12，单占位符）。
  - 日分桶：iso → M11 的微秒算术；epoch-ms → `CAST(FLOOR((key + 28800000) / 86400000.0) AS SIGNED)`。
  - 极值：`MIN/MAX(key)`；返回原值用「按 key 排序 LIMIT 1」子查询（对齐另两端）。
  - JSON：M8 的 `JSON_TABLE` 形态；custom-field 聚合用 M9 的 DISTINCT 子查询 + descriptions 走 M19 的 `GROUP_CONCAT(DISTINCT JSON_QUOTE(…))`（`JSON_ARRAYAGG` 含 NULL，弃用）。
  - 目录：M7 的 `information_schema`（`DATABASE()` 限定）。
  - **内建函数无法加 schema 前缀**（MySQL 无 `pg_catalog.` 对等物）——遮盖风险记入 D10 边界。 | 每个 SQL 生成点经唯一方言层；四方 parity 钉住。 | `0x10`/`1_0` 数值形态与 PG 的接受集不同（M13，如实记录）；`CONVERT_TZ` 弃用（M11）。 |
| **D15** | **错误翻译**：按 errno/sqlState 锚定：1146/1054 → usage + 候选名；1064 → usage/query_error；1305 → usage；1792/1227/1142 → `sandbox_blocked`（hint 指向最小权限清单）；3024 → `query_timeout`；1045/1044/ECONNREFUSED/ENOTFOUND/连接超时 → 打开类错误（文案点名 host/db、不含密码）。报文过 `sanitizeMessage`。 | 与 PG D15 同结构。 | `retryable` 一律 false。 |
| **D16** | **读路径前置检查去文件化**：`statGuard` 只对文件后端（duckdb/sqlite）生效，mysql 跳过；`schema_version` 探测与目录查询走 M7 方言；`storeLocationOf` 经 `redactConnString`（D2 泛化后覆盖 mysql）；错误文案「库文件」按后端分档。 | 同 PG D16。 | 文案与断言逐处更新。 |
| **D17** | **能力闸门**：`READ_SANDBOX_BACKENDS` 加入 `'mysql'`（四后端全集）；「C2-mysql 未交付」的拒绝分支与相关文案**删除**（此后闭集即全集）。 | 唯一收口点不动。 | 相关测试断言改为「四后端均放行」。 |
| **D18** | **打包与 CI**：`mysql2` 入 optionalDependencies；测试开关 `QIYU_TEST_MYSQL_URL`（未设 → describe.skipIf 跳过并注明）；CI ubuntu job 增加 `mysql:8.4` service（`MYSQL_DATABASE/USER/PASSWORD` 走 job 内合成值）与 `QIYU_TEST_MYSQL_URL`；本机与 Linux 真机 Docker（`mysql:8.4`，随机口令 0600 env-file，跑完销毁）实测。 | 与 pg 段同模式。 | CI 多一个 service。 |
| **D19** | **版本 0.7.0**：CHANGELOG、README（后端清单/最小权限段/图例 backend 取值）、skill 契约（`field_notes.backend` 的取值集合与契约版本号同步）。 | 发版流程同前三段。 | — |

## 四、验收（可执行口径）

1. `store init/status` 与 `sync run/status/verify/install/uninstall/tasks` 在
   `--backend mysql` 上工作（真容器）；`tests/store/backend-parity.test.ts` 扩为四方
   （duckdb/sqlite/postgres/mysql），upsert 收敛、事务原子、迁移、身份指纹判据一致。
2. 读路径五命令 + ticket 名字解析在 mysql 上与 duckdb 逐字段一致
   （`tests/parity/read-path-parity.test.ts` 四方参数化；后端专属图例差异经 `norm()` 归一）。
3. 沙箱拒绝集（每项一个用例）：`INSERT/UPDATE/DELETE/CREATE/DROP/ALTER/SET/BEGIN/COMMIT/COPY`
   语句头拒绝；多语句拒绝（干净 usage，非 1064 裸错）；`EXPLAIN ANALYZE` 拒绝；
   `SELECT … INTO OUTFILE` 拒绝；`SET autocommit=1` 类语句头拒绝；语句头 `SELECT` 但
   尾部夹 `; INSERT …` 拒绝；超时 → `query_timeout` 且连接可继续用。
4. 方言等价：epoch/iso 两种时间列的 `query --table --month`、`sync coverage`、
   `query --custom-field` 在 mysql 与 duckdb 上结果逐字段一致（含边界：次月 1 日行不计入、
   iso-day 16:00Z 形态、-0 前 pre-1970 行、坏 JSON/字符串元素）；
   M13 的数值形态差异有专门用例标注为**后端差异**（0x10/1_0 在 mysql 为脏值）。
5. 凭据卫生：构造带密码的 `mysql://` 连接串，触发成功/失败/超时/语法错误四类输出，
   断言 stdout/stderr 与 JSON 输出不含密码子串（哨兵密码）。
6. 全量分片绿；typecheck、build、`skill check`、`check-pack` 通过；MySQL 集成批在
   本机容器与 Linux 真机各跑一遍。
7. 发布 0.7.0：签名 tag、npm publish、GitHub Release、registry 安装冒烟（含
   `store init --backend mysql` 对本机容器）。

## 五、未覆盖边界（如实记录）

- **内建函数遮盖**：MySQL 无法给内建函数加 schema 前缀；库内同名存储函数可遮盖
  （D10）。CLI 侧无法禁止「别人建」——权限层是最终边界；文档写明。
- **只读事务不挡 DDL**（M4）：防护靠白名单 + 授权，文档写明。
- 数值形态接受集：`0x10`/`1_0`/前导空白在 MySQL 判脏值，PG 接受（M13）。
- `CAST` 对 >6 位小数的四舍五入（M10）与 DuckDB/PG 的微秒语义建议实测后记录。
- `CONVERT_TZ` 的 pre-1970 异常（M11）不修不复用；日分桶走纯算术。
- MariaDB 未验证（非目标）。

## 六、探针代码位置

本轮探针脚本为本机一次性文件（`/tmp/probe-mysql*.mjs`），关键结论已全部固化在
§二/§三；实现阶段的等价断言落进 `tests/`（四方 parity 与沙箱拒绝集）。
