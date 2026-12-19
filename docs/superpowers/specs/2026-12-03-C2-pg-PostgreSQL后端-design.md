# C2-pg：PostgreSQL 后端设计

> **状态**：规格草案（v1），待 Codex 对抗评审 → 实施计划 → 实施。
> **范围**：C2 四段中的第三段（C2-pg）。C2-core（SQLite 写后端 + 闸门，0.3.0）与 C2-read
> （SQLite 只读沙箱，0.4.0）已交付；C2-mysql 另立 spec。本段交付后：`--backend postgres`
> 的写路径（`store init/status`、`sync` 全族）与读路径（`query` / `db tables` / `db describe` /
> `stats fields` / `resolve` / ticket 名字解析）完整可用，能力闸门对 postgres 放行。

## 〇、前置与裁决记录

- 2026-12-01 用户撤销「C2 不启动」裁决，按四段推进（见 C2-core spec §〇）。
- 2026-12-02 C2-core、C2-read 先后交付并于 0.3.0 / 0.4.0 发布；C2-pg 为既定第四段（第三段）。
- **红线不变**：开发与测试不向真实七鱼服务发任何请求；凭证不进 stdout（连接串密码连末四位
  也不出现）；仓库（含历史）不含企业专属信息，真实 PG 连接串只放 gitignored `private/` 或环境变量。
- **2026-12-20 修订 D14 的 search_path 裁决**（全项目复评 recheck25 P1 / recheck26 P2）：
  D14 原写「会话 `search_path` 不改（避免破坏用户表名解析）」，实测该口径会让本 CLI 的
  **未限定名**解析范围宽于它自己的对象清单范围 —— PG 按整条 `search_path` 逐个 schema 往后找，
  而本 CLI 的表建在 `current_schema()`：`search_path = "qiyu,public"` 时迁移的
  `DROP TABLE "sync_gaps"` 会打到 public 的同名表（真 PG 实测：用户自己的表被静默删除、
  数据被拷进本 CLI 的表、`init` 仍报 ok）。现在**写连接与只读沙箱连接都把会话 `search_path`
  钉到 `current_schema()`**（唯一实现点 `src/core/pg-session.ts`）：解析范围与目录范围从此
  同一个，D14 的顾虑（破坏用户表名解析）由「**显式 schema 限定**」满足 —— 跨 schema 查询
  照旧可写 `other_schema."表名"`。D14 的 `pg_catalog.` 前缀做法不受影响（它管的是函数解析）。

## 一、目标与非目标

### 1.1 目标

1. **PostgreSQL 写后端可用**：`--backend postgres` / `QIYU_STORE_BACKEND=postgres` / 配置
   `store.backend: "postgres"` 三来源生效；`Store` 契约（init/tables/count/upsert/delete/
   transaction/query/close）语义与 DuckDB/SQLite 一致；跨后端 parity 测试扩到三方。
2. **PostgreSQL 读路径可用**：三层只读沙箱等效实现；生成式 SQL 收敛到方言层；五个读命令与
   ticket 名字解析的输出与 DuckDB 后端逐字段一致（后端专属差异如实记录）。
3. **能力闸门放行 postgres**，对 C2-mysql 继续拒绝。
4. **凭据卫生**：连接串只在输入侧存在；任何输出（正常/错误/图例/启动日志）只回显 host/db，
   密码永不出现——脱敏是唯一实现点。
5. **可验证**：单元测试 + 三方 parity + 真实 PG 16 容器（本机 Docker 与 Linux 真机），
   CI 增加 PG service 跑集成批；无 PG 环境时该批 skip 并如实标注。

### 1.2 非目标

- C2-mysql（另立 spec）。
- 连接池、SSL 证书管理、PG 扩展安装、role/账号创建（CLI 不管理服务端账号）。
- 流式/游标读取（行超限由 LIMIT 包裹截断，见 D12）。
- 支持 PG < 16（见 D3）。
- 任何真实七鱼请求。

## 二、实测事实（2026-12-03，本机 Docker `postgres:16-alpine` 16.16 + `pg@8`）

| # | 事实 | 证据 |
|---|---|---|
| P1 | 驱动默认类型形态：`BIGINT`/`NUMERIC` → 字符串；`int2/int4`/`float4/float8` → number；`boolean` → bool；`json/jsonb` → 对象；`BYTEA` → Buffer；`DATE/TIMESTAMP/TIMESTAMPTZ` → JS `Date`（**毫秒截断**） | probe1 |
| P2 | SQLSTATE：缺表 `42P01`、缺列 `42703`、语法 `42601`、缺函数 `42883`、只读事务写 `25006`、权限不足 `42501`、语句超时 `57014`、密码错误 `28P01`、库不存在 `3D000`；网络层 `ECONNREFUSED`/`ENOTFOUND` | probe1/2 |
| P3 | **无参数**的 `client.query('SELECT 1; SELECT 2')` 走简单协议，两条都执行并返回数组；带非空参数时扩展协议拒绝多语句（`cannot insert multiple commands into a prepared statement`），但 `values: []` 仍走简单协议 | probe1/2 |
| P4 | `SET default_transaction_read_only = on` 下 `INSERT`/`CREATE TEMP TABLE` 均 `25006`；但 `SELECT set_config('default_transaction_read_only','off',false)` 可翻转会话默认值，之后 `CREATE TEMP TABLE` 成功（临时表不需要表授权） | probe2 |
| P5 | **显式只读事务**（`BEGIN READ ONLY`）内：`set_config` 无法翻转当前事务，`INSERT`/`CREATE TEMP` 仍 `25006` | probe2/probe6 |
| P6 | 最小权限角色（仅 CONNECT/USAGE/SELECT）：`pg_read_file` → `42501`、`COPY … TO PROGRAM` → `42501`、写表 → `42501`（read-only 默认值被翻转后）；`lo_create(0)` **成功**（大对象写入不受只读默认值约束，靠显式只读事务挡） | probe2 |
| P7 | `statement_timeout` 服务端生效（`57014`），超时后连接**继续可用**；只读事务内超时后 `ROLLBACK` 正常 | probe1/probe6 |
| P8 | `pg_input_is_valid(x, type)`（PG≥16）是 TRY_CAST 等价：`'2026-02-30'::timestamptz` 输入校验为 **false**、`'T24:00'` 为 **true**（与 DuckDB 同为接受，属既有未覆盖边界）；`'0x10'`/`'1_0'`/`'1e3'` 作 numeric 校验为 true 且值分别 16/10/1000，与 DuckDB `TRY_CAST` 实测同语义 | probe3/4 |
| P9 | numeric→bigint：`round()` 半远离零（1.5→2、2.5→3、-2.5→-3）；`round('9223372036854775807.6')` = 2^63（越界，须先按取整后值判范围）；`-9223372036854775808.4` 取整后恰好为 INT64_MIN | probe4 |
| P10 | `BYTEA`、`BIGINT`、`NUMERIC` 可用 `pg.types.setTypeParser` 改原始文本；`DATE/TIMESTAMP/TIMESTAMPTZ` 原始文本分别为 `2026-10-13`、`2026-10-13 10:00:00.5`、`2026-10-13 02:00:00.123456+00`（会话 UTC），与 DuckDB JSON 形态同为「空格分隔 + 微秒」 | probe6 / duck-json 对照 |
| P11 | `SELECT * FROM (<sql>) AS qiyu_sub LIMIT n` 对 `SELECT`/`WITH`/`VALUES` 均成立；`EXPLAIN` 不能包裹但输出的计划行有限（计划规模） | probe6 |
| P12 | 咨询锁：`pg_try_advisory_lock(k1,k2)` 会话级，第二个会话返回 false，解锁/断连即释放 | probe5 |
| P13 | `information_schema.tables/columns` 在 PG 上给出 `table_type='BASE TABLE'`、`data_type` 小写（`integer`/`text`） | probe5 |
| P14 | `jsonb` 族：`pg_input_is_valid(x,'jsonb')` 可做脏值守卫；`jsonb_each` 保留字符串/数值区分（`"1"` 是 string、`1` 是 number）、`jsonb_typeof` 小写 | probe5 |
| P15 | 会话默认时区为 UTC（容器），仍显式 `SET TIME ZONE 'UTC'` 以消除环境差异 | probe5 |
| P16 | DuckDB 的 JSON 形态：TIMESTAMPTZ `2026-10-13 10:00:00.123456+08`、DATE `2026-10-13`、BLOB 为**原文**（`hi`，有损）、DOUBLE 非有限值为字符串、BIGINT/DECIMAL 为字符串 | duck-json |
| P17 | 显式只读事务内 `lo_create(0)` → `25006`（大对象写也被挡）；**只读角色可在 SELECT 里拿咨询锁**（`pg_try_advisory_lock`）——会话级、命令结束随连接关闭释放，但足以让同库写者的 `store_locked` 出现；`pg_cancel_backend(自己的 pid)` → `57014` 且连接继续可用 | probe7 |

## 三、决策

| # | 决策 | 理由 | 代价 / 边界 |
|---|---|---|---|
| **D1** | **后端名 `postgres`**（`BackendName = 'duckdb' | 'sqlite' | 'postgres'`）。`--backend pg` 不接受（usage 点名合法取值，hint 列 `duckdb/sqlite/postgres`）。MySQL 段预期 `mysql`，本段不预占。 | 与 C2-pg 段名、PG 官方名一致；单一拼写避免双入口。 | 既有测试/文档里「闭集只有 duckdb/sqlite」的断言逐处更新（grep 全载体）。 |
| **D2** | **连接串承载与非文件路径处理**：`store.path`（及 `--db` / `QIYU_DB_PATH`）承载 PostgreSQL URI（`postgres://user:pass@host:port/db?sslmode=…`），由 `pg` 解析；配置文件 `store.path` 同样可用。**`resolveStoreConfig` 不再对非文件后端的 path 做 `expandHome`/`join`/绝对化**（实测会把 URI 拼成 `~/postgres:/…` 的错误文件路径）：backend=postgres 时原样保留，并校验必须以 `postgres://` 或 `postgresql://` 开头，否则 usage 点名合法形态。**两道唯一实现点**：(a) `isFileStorePath(path)`/`isFileBackend(backend)` —— statGuard 的 5 个调用点（store.ts:301、db.ts:207、sync.ts:306/409/580）对非文件后端跳过，不再 stat URI；(b) `redactConnString()` 在 **`storeLocationOf` 内部**统一施放（19 个调用点零改动），并对 `store status`/`store init`/`sync status` 直接输出的 `path` 字段同一函数处理——密码（含 URL 编码形态）永不出现。`options` 不新增消费键。测试连接串只放 gitignored `private/` 或环境变量。 | 与既有 `--db` 心智一致；脱敏放在既有唯一渲染点，避免 19 处各写一遍再次漂移。 | 连接串里的密码会落进配置文件（与 app secret 同级，已有权限检查）；`redactConnString` 需同时处理 `postgres://u:p@h/d` 与 key=value 两种 pg 接受形态（实现时只允许 URI 形态，拒掉 key=value，避免脱敏面扩大）。 |
| **D3** | **驱动 `pg`（node-postgres）放 optionalDependencies，惰性加载**；不引入 Kysely（与 C2-core D1 同裁决——`Store` 是原生 SQL 契约，方言差异用薄实现）。**要求服务端 ≥16**：打开时 `SHOW server_version_num`，<160000 → `store_not_initialized` + hint「升级到 PostgreSQL 16 或更新版本（依赖 pg_input_is_valid）」。 | P8：16 才有 `pg_input_is_valid`，它是读路径安全 cast 的基础；不做两套降级。 | 15 及以下直接拒绝；错误信息点名真实版本号。 |
| **D4** | **写路径连接与排他**：每个 rw `Store` 一个专用 `pg.Client`（串行队列，同 SQLite 的 concurrency 契约）。打开后 `pg_try_advisory_lock(1904251765, hashtext(current_database()))`（`1904251765` = `'qiyu'` 的 ASCII，第一键固定；第二键区分数据库）；拿不到 → `store_locked`（不等锁）；断连/进程死亡自动释放（P12）。并发 rw 由锁禁止，写事务内并发由队列串行化。 | 咨询锁是 PG 原语，语义与 SQLite 锁库 `BEGIN EXCLUSIVE` 对齐：原子获取、死亡自动释放、无陈旧回收。 | 咨询锁是集群级且第二键是 32 位哈希：**哈希碰撞的后果是两个无关 qiyu 库不能同时写**（多等一次 store_locked），不会串库写——如实写进文档，不宣称全局唯一。多用户共用集群时锁不跨库误伤（哈希碰撞除外）。 |
| **D5** | **事务**：`transaction(fn)` → `BEGIN`（默认 READ COMMITTED）/`COMMIT`，异常 `ROLLBACK`；不得嵌套（usage）。迁移各自在独立事务（同 SQLite 的队列规则：不把 init 包进一次外层事务）。 | 与既有 Store 契约一致；PG 默认隔离级别足够（单写者契约下无写偏斜面）。 | 隔离级别不可配（非目标）；长事务占用连接（单写者，无并发消费者）。 |
| **D6** | **占位符翻译唯一实现点**：`?` → `$n` 由 `translatePlaceholders(sql)`（词法感知：跳过单引号字符串、**E-string（`E'…'`，含 `\'` 转义）**、双引号标识符、`--`/`/* */`（可嵌套？PG 不支持嵌套，按平层）注释、`$$…$$`/`$tag$…$tag$` 美元引用）。识别 JSONB 运算符 **`?`、`?|`、`?&`**（`?` 后紧跟 `|`/`&`，或处于「值位置」判定为运算符）不翻译。`Store.query/upsert/delete` 与**沙箱 `run(sql, {params})` 的生成式 SQL** 全部经它（方言层仍写 `?`，PG 实现翻译）。 | pg 只认 `$n`；字符串/注释里的 `?` 不能被替换；jsonb 运算符是真实存在的 `?` 记号。 | 位置参数按出现顺序编号；E-string 与美元引用用**测试矩阵**钉住（含 `E'a\'?b'`、`$$?$$`、`$tag$?$tag$`、`x ? 'k'`、`x ?| array[...]`）。用户 `--sql` 仍按既有规则拒绝占位符（参数个数不匹配），翻译只作用于可信生成 SQL。 |
| **D7** | **schema/迁移/upsert 复用**：`schema.ts` 的列定义与 `upsert.ts` 的行规划不动；PG 方言仅：(a) 类型映射 `VARCHAR→TEXT`、`INTEGER→INTEGER`；(b) `ALTER TABLE … ADD COLUMN IF NOT EXISTS` 原生支持（与 DuckDB 同款）；(c) v10 重建表按 SQLite 的语义原语实现（新建 → 拷贝 → 换名，事务内）。 | 列型只有 VARCHAR/INTEGER（C2-core 已核实），方言面小。 | 类型名在 `information_schema` 显示为 text/integer，目录映射按后端归一。 |
| **D8** | **身份指纹与 init**：`store init` 在**非空** schema（存在非 qiyu 声明的对象，且无 `schema_version` 匹配）→ 他人库拒绝且不写（与 `store/foreign.ts` 五类判据共用文案）；空库/仅 qiyu 表 → 建表/迁移。对象清单限定 `current_schema()`（不用 `public` 硬编码）。 | PG 库通常专用，但「同名他人库」风险与 SQLite/DuckDB 同；指纹逻辑实现点已存在。 | 无法识别「部分 qiyu 表 + 部分他表」的混合库 → 按他人库拒绝（保守）。 |
| **D9** | **读沙箱：进程内 `pg.Client`，不用子进程**。理由：PG 查询可被服务端 `statement_timeout` 取消且连接可继续用（P7）；没有阻塞同步调用，无需 SIGKILL。`SandboxSession` 接口不变（`backend` 字段取 `'postgres'`）。**并发所有权（Codex 评审 M2）**：`run` 由会话内部的 Promise 链**串行化**（前一次 `close`/超时/失败也要释放链）；一次 `run` 的 `BEGIN READ ONLY → 用户语句 → ROLLBACK` 三消息构成一个**不可分割的临界区**，两次并发 `run` 绝不允许交错（实测交错会让第二个 `BEGIN` 落在第一个事务里、`transaction_read_only` 不是预期值）。 | 比 SQLite 少一层进程管理；超时语义更接近 DuckDB 的 interrupt。 | 单会话一个连接，串行队列；不支持并发查询（与现有一致）。 |
| **D10** | **沙箱三层**：①**语句层**：单语句判据（词法级，逐 token 扫到 EOF；分号后仅允许空白/注释）——P3 证明无参数时简单协议会**执行多条语句**，这是本后端独有的逃逸面；语句头白名单 `SELECT/WITH/VALUES/EXPLAIN`；`EXPLAIN` 的参数括号里出现 `ANALYZE` **拒绝**（会执行内层；与 DuckDB 沙箱同口径）。②**事务层**：每次 `run` 在 D9 的临界区内发送三条协议消息 `BEGIN READ ONLY` → 用户语句 → `ROLLBACK`（成功/失败/超时都 ROLLBACK，且在**释放队列前** await 完成）；会话打开时 `SET default_transaction_read_only = on`、`SET TIME ZONE 'UTC'`；当前事务的只读性无法被 `set_config` 翻转（P5），但会话默认值可被翻转（P4），故**不能**只依赖会话默认值。③**权限层（文档契约）**：连接用户应为只读角色（仅 CONNECT/USAGE/SELECT）；P6 证明这是 `pg_read_file`/`COPY TO PROGRAM`/写表的最终边界。CLI 不做 superuser 检测（无法可靠枚举，且库可能合法带函数执行权）；在 `store status`/README「权限建议」段给出最小权限清单，错误 42501 的 hint 指向它。 | 利用 PG 自身能力，三层与 DuckDB/SQLite 沙箱等效（关键字、事务、权限）。 | 每条查询多两次往返；`EXPLAIN`（非 ANALYZE）也包在只读事务里执行。superuser 连接仍能读服务器文件——文档写明「只读命令应使用最小权限角色」，这是部署责任（与 PG 生态一致）。 |
| **D11** | **超时**：每次 `run` 先 `SET LOCAL statement_timeout = <timeoutMs>`（在事务内，事务结束自动恢复；`0` → `SET LOCAL statement_timeout = 0`）；`57014` → `kind: query_timeout`，hint 沿用 `DEFAULT_TIMEOUT_HINT`/withTimeoutHint；连接保持可用（P7）。 | 服务端取消语义干净；无需 SIGKILL。 | 超时后必须 ROLLBACK（事务已 abort）；由 D10 的统一收尾保证。 |
| **D12** | **行截断与结果字节上限**：`SELECT/WITH/VALUES` 包裹 `SELECT * FROM (<sql>) AS qiyu_sub LIMIT <limit+1>`（P11）；`EXPLAIN` 直接执行（计划行规模有限），超限同样截断并 `truncated:true`。**另加字节护栏**（Codex 评审 M3）：单次结果归一化后总 UTF-8 字节超过 `MAX_RESULT_BYTES`（草案 32 MiB）→ `query_error`，文案点名上限与缩窄建议——`LIMIT` 只限行数，单行 `repeat('x', 1e8)` 仍可产生 100 MB。列名取结果 `fields`，重复列名经**同一份** `deduplicateNames` 生成 `x` / `x:1`；`__proto__` 列名 → 同一 internal 错误。 | 不引入 `pg-cursor` 依赖；与另两后端的「读到 limit+1」语义对齐；字节护栏防止单行巨值把 CLI 输出/内存打爆。 | 用户 SQL 结尾的单个 `;` 包裹前剥掉；`EXPLAIN` 大计划行数理论上可超限（截断如实返回）。字节上限目前只加在 PG 沙箱（另两后端为流式读取，未加同款护栏——如实记录为跨后端差异，后续可收敛到共享层）。 |
| **D13** | **值归一**：`BIGINT`/`NUMERIC` → 字符串（驱动默认，P1）；`int2/int4/float4/float8` → number（`NaN/±Infinity` → 字符串，与 SQLite D7/`normalizeValue` 同一实现点）；`boolean` → bool；`BYTEA` → `0x<hex>`（P9 的 type parser 归一，SQLite 同形）；`DATE/TIMESTAMP/TIMESTAMPTZ` → **原始文本字符串**（P10：`2026-10-13`、`2026-10-13 10:00:00.5`、`2026-10-13 02:00:00.123456+00`，与 DuckDB JSON 形态一致）；`NULL` → null；`json/jsonb` 仅出现在 `--sql` 通道（qiyu 声明表列均为 TEXT），按驱动默认对象输出，文档记为后端方言差异。 | JSON 安全（无 BigInt/Date 包装）；与另两端归一规则一致。 | PG 的 BLOB 不是 DuckDB 的原文形态——三者中两票 `0x<hex>`，文档记录。`jsonb` 对象与 DuckDB 的字符串形态不同（仅 `--sql`）。 |
| **D14** | **方言层**（`dialect.ts` 增 postgres 分支，DuckDB/SQLite 分支不动）：
  - 时间形态/比较键：`CASE WHEN pg_input_is_valid(<col>,'timestamptz') THEN <col>::timestamptz END`（严格日历、非法 → NULL；`T24:00` 与 DuckDB 同为接受）。
  - epoch-ms 键：`CASE WHEN pg_input_is_valid(<col>,'numeric') AND round(<col>::numeric) BETWEEN -9223372036854775808 AND 9223372036854775807 THEN round(<col>::numeric)::bigint END`（P9：按取整后值判范围，±边界与 DuckDB TRY_CAST 一致）。
  - 上海日：`to_char(timezone('Asia/Shanghai', <tstz>), 'YYYY-MM-DD')`。
  - 数值：`CASE WHEN pg_input_is_valid(x,'numeric') THEN x::numeric END`（hex/下划线/科学计数与 DuckDB 实测同语义，P8）；非有限 numeric 以 `is finite` 判空后单独处理。
  - 极值：按比较键 `ORDER BY key LIMIT 1`（NULL 由判据键排除），返回原值。
  - JSON：`CASE WHEN pg_input_is_valid(x,'jsonb') THEN x::jsonb END` + `jsonb_each`/`jsonb_typeof`（P14，小写类型名、字符串/数值区分与 DuckDB json 一致）。
  - 目录：`information_schema` 限定 `current_schema()`；`table_type='BASE TABLE'`。
  - **所有内建函数调用一律写 `pg_catalog.` 前缀**（`pg_catalog.pg_input_is_valid`、`pg_catalog.round`、`pg_catalog.timezone`、`pg_catalog.to_char`、`pg_catalog.jsonb_each`…）；会话 `search_path` 不改（避免破坏用户表名解析）—— ⚠️ **2026-12-20 修订**：会话 search_path 改为钉到 `current_schema()`（写连接与只读沙箱同款，见 §〇 修订记录）；本行的顾虑由「显式 schema 限定」满足。 | 每个 SQL 生成点经唯一方言层；三方 parity 钉住。 | 只读角色若在 `public` 建同名函数，无前缀调用可能被解析到用户函数（Codex 评审 m1）；加前缀后与 search_path 无关。 |
| **D15** | **错误翻译**：`classifyPgError` 按 SQLSTATE 锚定：`42P01`/`42703` → usage + 候选名（复用 `suggestNames`）；`42601` → usage/query_error（SQL 语法错误）；`42883` → usage（函数不存在）；`25006`/`42501` → `sandbox_blocked`（42501 的 hint 指向最小权限清单与 `GRANT SELECT`）；`57014` → `query_timeout`；`28P01`/`3D000`/`ECONNREFUSED`/`ENOTFOUND`/超时连接 → 打开类错误（`store_not_initialized` 或网络分类，文案点名 host/db 且**不含密码**）。所有报文过 `sanitizeMessage`。 | 与 SQLite/C2-read D11 同结构；Agent 拿得到候选与可执行修法。 | `retryable` 一律 false（与另两端同口径；D8 的 BUSY 面在 PG 上主要是连接失败，按打开重试预算处理）。 |
| **D16** | **读路径前置检查去文件化**：`statGuard` 只对文件后端生效（duckdb/sqlite）；PG 跳过。`schema_version` 探测与目录查询统一走方言（`current_schema()`）；`storeLocationOf` 对 postgres 经 `redactConnString`；`openGuardedSession` 的返回字段 `dbPath` 更名 `storeLocation`（或保留名、语义改文档），错误文案「库文件」→ 按后端分档（文件/数据库）。 | 现有四个命令文件与 precheck 都假设「路径 = 文件」。 | 文案与断言逐处更新；`db describe`/`stats` 的「未初始化」hint 指向 `store init --backend postgres`。 |
| **D17** | **能力闸门**：`READ_SANDBOX_BACKENDS` 加入 `'postgres'`；`assertReadPathBackend` 对 mysql 继续拒绝，文案「该后端没有只读沙箱实现」。 | 唯一收口点不动。 | 无。 |
| **D18** | **打包与 CI**：`pg` 入 optionalDependencies（惰性加载，缺失 → 与 better-sqlite3 同款「依赖未安装」错误，hint 指向 `npm install pg`）；测试用 `QIYU_TEST_PG_URL` 开关，未设置时 `describe.skipIf` 跳过并注明；CI ubuntu job 增加 `postgres:16` service 与 `QIYU_TEST_PG_URL`；本机与 Linux 真机用 Docker 容器实测。 | 与 sqlite 段的可选依赖模式一致；CI 可跑集成批。 | CI 多一个 service（三 Node 版本共用；连接串只指向 job 内 service，不含真实凭据）。 |
| **D19** | **版本 0.5.0**：CHANGELOG、README、docs（§C2 状态、图例 backend 字段说明）、skill 契约（若 `field_notes.backend` 的取值集合需更新则同步契约版本号）。 | 发版流程同前两段。 | — |

## 四、验收（可执行口径）

1. `store init/status` 与 `sync run/status/verify/install/uninstall/tasks` 在 `--backend postgres`
   上工作；`tests/store/backend-parity.test.ts` 扩为三方（duckdb/sqlite/postgres），upsert 收敛、
   事务原子、迁移、身份指纹判据一致。
2. 读路径五命令 + ticket 名字解析在 postgres 上与 duckdb 逐字段一致
   （`tests/parity/read-path-parity.test.ts` 三方参数化；后端专属图例差异经 `norm()` 归一）。
3. 沙箱拒绝集（每项一个用例）：`INSERT/UPDATE/DELETE/CREATE/DROP/ALTER/SET/BEGIN/COMMIT/COPY`
   语句头拒绝；多语句（含 `SELECT 1; SELECT 2`）拒绝；`EXPLAIN ANALYZE INSERT …` 拒绝；
   `SELECT set_config('default_transaction_read_only','off',false)` 之后同会话再写仍 `25006`；
   `pg_sleep` 超时 → `query_timeout` 且连接可继续用。
4. 凭据卫生：构造带密码的连接串，触发成功/失败/超时/语法错误四类输出，断言 stdout/stderr
   与 JSON 输出不含密码子串（测试用哨兵密码）。
5. 全量分片 `node scripts/test-shards.mjs` 绿；typecheck、build、`skill check`、
   `check-pack` 通过；PG 集成批在本机容器与 Linux 真机（Docker `postgres:16`）各跑一遍。
6. 发布 0.5.0：签名 tag、npm publish、GitHub Release、registry 安装冒烟（含 `store init
   --backend postgres` 对本机容器）。

## 五、未覆盖边界（如实记录）

- **PG < 16 不支持**（打开即拒，点名版本）。
- **superuser/高权限连接**可读服务器文件、执行 `COPY TO PROGRAM`——权限层是部署责任；
  README 给出最小权限清单，错误 hint 指向它。
- `T24:00` 被 PG 与 DuckDB 同样接受（既有未覆盖边界，不因本段改变）。
- `json/jsonb` 列（仅 `--sql` 通道可能出现）以对象形态输出，与 DuckDB 的字符串形态不同。
- 大计划 `EXPLAIN`（非 ANALYZE）理论上可返回超过行限的行数，按截断语义返回。
- 不管理服务端账号、SSL 证书、扩展；连接串里的 `sslmode` 等参数由 `pg` 直通。
- 事务隔离级别固定 READ COMMITTED；不支持嵌套事务（沿用 Store 契约）。
- 咨询锁是集群级 key，多 database 共用同一集群时以 database 名区分；只读会话的用户 SQL 也能
  拿咨询锁（P17），可能在会话存续期让写者得到 `store_locked`——属用户自伤面，不视为沙箱逃逸。
- `pg_cancel_backend(自己的 pid)` 可使当前查询 `57014` 收场（P17），连接仍可继续用；沙箱按
  `query_timeout` 同类错误交回，不特殊处理。

## 六、开放问题（评审时裁定）

1. `store.path` 承载连接串时，`--db` 的值如何区分「文件路径」与「连接串」？草案：按
   `postgres://`/`postgresql://` 前缀判定属于 postgres；`store init --backend postgres --db <uri>`
   必须带 `--backend postgres`（或连接串由配置文件承载），不做自动嗅探——避免把拼错的路径当
   连接串解析。
2. `dbPath` 字段更名是否值得？草案：保留字段名，文档写明「文件后端是路径，postgres 是脱敏后的
   host/db 标签」；只改渲染，不改结构。
3. 读路径对 `EXPLAIN` 的 `ANALYZE` 判据：草案用词法判据（`EXPLAIN` 后括号参数里出现
   `ANALYZE` 关键字即拒绝），与 DuckDB 沙箱的 `EXPLAIN ANALYZE` 拒绝口径一致。

## 七、评审处置（Codex 2026-12-03 spec 对抗评审）

| # | 等级 | 发现 | 处置 |
|---|---|---|---|
| M1 | major | `resolveStoreConfig` 把 postgres URI 拼成文件路径；store/db/sync 多处直接 stat/回显 URI | **确认**：D2 增「非文件后端不做 expandHome/join + URI 前缀校验」，statGuard 5 处按 backend 跳过，`redactConnString` 放进 `storeLocationOf` 与 store/sync 直接输出点。 |
| M2 | major | 三条协议消息无串行所有权，并发 `run` 可交错使事务只读失效 | **确认**：D9 增会话级 Promise 链临界区；D10 要求 ROLLBACK 在释放队列前 await。 |
| M3 | major | `LIMIT` 只限行不限字节，单行 100 MB | **确认**：D12 增 32 MiB 结果字节护栏（`query_error`），并如实记录另两后端未加同款。 |
| M4 | major | 占位符翻译漏 E-string 与 jsonb `?`/`?|`/`?&` | **确认**：D6 增词法形态与运算符豁免，测试矩阵钉住。 |
| M5 | major | `hashtext(database)` 可碰撞 | **确认**：D4 改为双键咨询锁并如实声明碰撞后果（多等锁，不串库）。 |
| m1 | minor | 未固定 search_path / 未限定 pg_catalog，可被 shadow 函数劫持 | **确认**：D14 要求生成式 SQL 的内建函数一律 `pg_catalog.` 前缀；不改会话 search_path。 |
