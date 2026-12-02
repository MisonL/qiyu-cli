# 2026-12-01 C2-core：SQLite 写后端与全仓诚实性闸门 —— 设计

> **状态**：规格草案（v1），待 Codex 对抗评审 → 实施计划 → 实施。
> **范围**：C2 四段中的第一段（C2-core）。后三段 C2-read（读路径沙箱等效）、C2-pg、C2-mysql 另立 spec。

## 〇、前置与裁决记录

- 2026-11-22 调研裁决（`2026-11-22-剩余功能域对接封装-design.md` §C2，R1）：「C2 外部后端维持**不启动**；要启动需用户撤销裁决 + 四段独立 spec」。
- **2026-12-01**：用户指令「继续推进」，叠加此前的站立授权「后续均无需我的授权，你直接执行即可」。在路线图其余项已全部交付（PR #86 / #87、0.2.5 发布）的语境下，视为**撤销「不启动」裁决**，按既定切分启动 C2-core 的 spec 阶段。本文件是该裁决的落点；四段各自独立评审、独立实施，本段不改动后三段的承诺。
- **红线不变**：开发与测试不向真实七鱼服务发任何请求；凭证不进 stdout；仓库（含历史）不含企业专属信息；真实租户 E2E 与写路径 GET 探针仍需用户单独授权。

## 一、目标与非目标

### 1.1 目标

1. **SQLite 写后端可用**：`--backend sqlite` / `QIYU_STORE_BACKEND=sqlite` / 配置文件 `store.backend: "sqlite"` 三种来源都生效；`store init` / `store status` / `sync run` / `sync status` / `sync verify` / `sync install` / `sync uninstall` / `sync tasks` 在 SQLite 后端上工作，语义与 DuckDB 后端的验收判据一致（C1 §十 的 52 条中与本段相关者，见 §八）。
2. **全仓诚实性闸门**：任何在 SQLite 后端上**没有能力**的路径（读路径沙箱族：`query` / `db tables` / `db describe` / `stats fields` / `resolve`，以及 `ticket` 族的名称解析）必须在**触库之前**以明确错误拒绝——点名命令、后端与出路，绝不落到「按 DuckDB 打开一个 SQLite 文件」的假能力或含糊的底层报错。
3. **面向 Agent 的文案不再撒谎**：所有「恒为 duckdb」「仅支持 duckdb」「.duckdb 路径」类文案与图例（`meta.field_notes`）按本段交付后的真实能力改写；同一句话只有一个渲染点。
4. **跨引擎一致性验收**：C1 验收第 4 条（DuckDB 与 SQLite 的 upsert/查询结果一致）落地为参数化测试套件；两引擎的**刻意差异**（锁行为、部分类型编码）逐一记录在图例与 spec 里，不假装一致。

### 1.2 非目标（本段明确不做）

- **读路径的 SQLite 实现**（三层只读沙箱、脱敏词法、错误翻译、元数据探测）——C2-read 段。本段只做「明确拒绝」。
- **PG / MySQL** 及最小权限角色、连接串凭据形态——C2-pg / C2-mysql 段。
- 引入 Kysely（见 D1 的裁决与理由）。
- WAL 模式与伴生文件语义（见 D4）。
- 外部后端上的 `db tables` / `query --sql` 等只读命令的一等能力（C2-read）。
- 任何真实七鱼请求。

### 1.3 事实基线（本 spec 依赖的已验证事实）

| 事实 | 出处 |
|---|---|
| `Store` 抽象与方法是后端无关的；C1 明确「C2 只新增实现文件与 `BackendName` 成员」 | `src/store/types.ts:1-3`、C1 spec §四 |
| 后端工厂是唯一打开入口，惰性映射 | `src/store/index.ts` `BACKENDS` / `openStore` |
| 目前 `resolveStoreConfig` 把 `backend !== 'duckdb'` 一律拒绝并点名来源层 | `src/store/config.ts:194-196` |
| 读路径（query/db/stats/resolve/ticket 名称解析）全部经**唯一收口** `openGuardedSession` 打开 DuckDB 沙箱 | `src/commands/db.ts:207` 及各调用方（query.ts:901、stats.ts:307、resolve.ts:113、ticket.ts:587） |
| **写路径**的命令层仍直接执行 DuckDB 的 `information_schema` 目录查询（`OBJECT_KINDS_SQL` / `SCHEMA_VERSION_COLUMNS_SQL`），`store init` 的身份探测同样 | `src/commands/store.ts:236-240,270-308`、`src/commands/sync.ts:248-252,420`、`src/store/duckdb.ts:1435-1531`（`information_schema`）、`src/commands/store-precheck.ts:205,294` |
| `meta.field_notes.backend` 当前写着「恒为 duckdb —— 只有这一个取值，不要据此分支」 | `src/commands/store-notes.ts:23` |
| `ERROR_KINDS` 是封闭集，已含 `store_locked` / `store_not_initialized` | `src/core/errors.ts:17-66` |
| 迁移里用了 `ALTER TABLE … ADD COLUMN IF NOT EXISTS`（v2/v4/v9）与重建表（v10） | `src/store/schema.ts:472-491` |
| CI：ubuntu 三 Node 版本跑全量；Windows 只跑 win-acl 三文件 | `.github/workflows/ci.yml` |
| npm 上 `better-sqlite3@13.2.0`、`kysely@0.29.9` 存在；`dependencies` 为空、DuckDB 在 `optionalDependencies` | `npm view`（2026-12-01 实测）；`package.json` |
| Node 基线 `>=20.12`，`node:sqlite`（≥22.5 实验性）不可用 | `package.json` engines；`npm view` |

## 二、决策（本段需要裁定的开放问题）

> C1 §十二.1 把三个开放问题留给 C2：连接串配置形态、凭据是否复用 profiles、跨引擎一致性验收细则。SQLite 无凭据，第一个被本段 D2 裁定，第三个被 D9/§八 落地；跨引擎细则中 PG/MySQL 专属部分仍留后段。

| # | 决策 | 理由 | 代价 / 若裁错的代价 |
|---|---|---|---|
| **D1** | **不引入 Kysely**。SQLite 后端直接用 `better-sqlite3`（`optionalDependencies`，惰性加载，与 `@duckdb/node-api` 同模式）。设计稿 §6.1「外部：Kysely + driver」是**方向性描述**，不是裁决；`Store` 契约本来就是原生 SQL 串 + 位置参数（`types.ts` 的 `query` / `upsert` 均为 SQL 级），Kysely 在本接口下**没有消费点**（查询构造器造出来的 SQL 没有出口）。C2-pg / C2-mysql 段在方言差异真实出现时**重新评估**是否引入 Kysely 或薄方言层。 | 少一个依赖与一层抽象；方言差异（占位符 `?` vs `$1`、标识符引号、`ON CONFLICT` 写法）在 C2-pg/mysql 段如实暴露并裁定。 | 若后段证明需要 Kysely，`store/sqlite.ts` 不受影响（Store 接口不变），只是 PG/MySQL 实现形态改变——代价是 C2-pg 段的一次重评估，不是返工。 |
| **D2** | **连接配置形态**：SQLite 用现有 `store.path` / `--db` 承载文件路径；`StoreConfig.options` 只定义**一个** SQLite 消费键 `busyTimeoutMs`（默认 5000，允许 1–600000）。`options` 的其余键**维持 D-T13 透传不校验**（`knowledgeRobotIds` 等共享键就在其中，收紧会破坏既有契约）；消费点自校验形态，非数字/超限 → usage 点名键。PG/MySQL 的连接参数形态仍留 C2-pg（**不预占**）。 | 不与 D-T13 冲突；SQLite 无凭据，不引入新的凭据载体。 | `options` 里 `busyTimeoutMs` 拼错不会报错（透传不校验的既有代价，全仓同款）。 |
| **D3** | **默认路径按后端分叉**：三层都没给 path 时，`duckdb` → `~/.qiyu/duckdb/qiyu.duckdb`（现状不变），`sqlite` → `~/.qiyu/sqlite/qiyu.sqlite`。`DEFAULTS.relPath` 改为按后端取值的唯一渲染点；所有渲染默认路径的 hint 同源。**后端不按文件后缀推断**——`--db x.sqlite` 在 `backend=duckdb` 下仍按 DuckDB 打开并如实报「不是 DuckDB 数据库文件」。 | 后缀猜测 = 静默换后端，违反「显式配置」原则。 | 用户给 `--db foo.sqlite` 但忘了 `--backend sqlite` 会收到「不是 DuckDB 文件」错误与 hint——hint 必须点名「若该文件是 SQLite 库，请加 --backend sqlite」。 |
| **D4** | **并发与锁**：① 同实例操作串行（C1 契约不变）。② rw 打开时 `PRAGMA busy_timeout=<busyTimeoutMs>`，撞锁耗尽 → `kind: store_locked`（退出码 1），文案点名 SQLite busy 与「持有者可能是另一个同步/写入进程」。③ **写者撞锁不重试**（C1 契约）；SQLite 的阻塞方向与 DuckDB 相反——**读者会挡住写者的提交**（回滚日志模式下写者提交需要短暂独占），而读者自己不会被写者挡住打开与读取，因此 `readOnlyRetryMs`（读者等写者的重试）在 SQLite 后端**没有对应面、不生效**——图例必须说清这一差异，不能假装与 DuckDB 一致（2026-12-02 CodeRabbit 实测追问后修正；初稿误写成「读者不阻塞写者」）。④ **默认回滚日志模式，不启用 WAL**：WAL 产生 `-wal`/`-shm` 伴生文件，会破坏「单文件路径」契约（备份、搬运、`statGuard` 只认主文件、用户心智）。性能不足时在 C2-read 段重新评估。⑤ 事务用 `BEGIN IMMEDIATE`：写事务一开始就取 RESERVED 锁，避免 deferred 下「先读后写」升级锁时的难解释失败。 | 与 C1 已实测的锁语义对齐；WAL 的收益（读并发）在单写者模型下有限，而文件集变化面大。 | 长事务持锁期间其他写者会等满 busy_timeout 才失败；回滚日志下大事务会让读者短暂等待（SQLite 语义，图例说明即可）。 |
| **D5** | **类型与序列化**：`VARCHAR/INTEGER` → `TEXT/INTEGER`；查询结果一律 JSON 安全——`INTEGER` 在 `Number.MAX_SAFE_INTEGER` 内返回 number，超出返回**十进制字符串**（不丢精度、无 BigInt 泄漏，与 DuckDB 侧「BIGINT 经 JSON 层收敛」同一条契约）；`BLOB` 返回 `0x<hex>` 字符串（TABLES 无 BLOB 列，属边界记录）；`query()` 只接受**只读语句**（better-sqlite3 `stmt.readonly` 判据——`stmt.reader` 只表示「有结果列」，`INSERT … RETURNING` 同样有结果列但会写；2026-12-02 CodeRabbit），写语句 → usage（DuckDB 侧 `query()` 同样只被可信代码以 SELECT 使用；差异记录在注释）。 | JSON 安全是 `QueryResult` 的既有契约（`types.ts`）；`VARCHAR` ID 红线不变。 | 超 2^53 的 INTEGER 在 SQLite 上是字符串、在 DuckDB 上 morph 成什么形态**未实测**（DuckDB 侧无此类数据，C1 规则是「实现必须收敛」）——C2-read 段补跨引擎实测。 |
| **D6** | **迁移方言原语**：`Migration.up` 的入参从裸 `exec(sql)` 升级为语义原语对象 `MigrationExec { sql(text); addColumnIfMissing(table, column, type) }`；DuckDB 实现 `ALTER TABLE … ADD COLUMN IF NOT EXISTS`，SQLite 实现「`pragma_table_info` 查列 → 无则 `ALTER TABLE … ADD COLUMN`」。v2/v4/v9 三处迁移改用语义原语；v10 的 `CREATE → INSERT → DROP → RENAME` 双引擎兼容（实施前以真驱动探针复核）。`MIGRATIONS` 保持单一列表，不按引擎分叉。 | 迁移是唯一必须处理方言差的库存代码；把方言差收敛到一个原语，而不是在迁移函数里写 if。 | 改动 `schema.ts` 的既有导出签名（`Migration`/`ddlFor` 的消费方只有 `duckdb.ts` 与测试）；测试需同批更新。 |
| **D7** | **他人库防线（SQLite init）**：与 DuckDB 五类指纹一一对应——① 无表 → 正常建；② 有表但无 `schema_version` → 拒绝；③ `schema_version` 不是基表或缺 `version` 列 → 拒绝；④ `schema_version` 无记录（空表）→ 拒绝；⑤ 版本号高于 `LATEST_VERSION` → 拒绝。对象类型查询用 `sqlite_master`（`type IN ('table','view')`），列名用 `pragma_table_info('schema_version')`；名字比对复用 `sameObjectName`（ASCII 折叠）。 | 与 DuckDB 侧同一条身份判据，避免「同一个坏库两个后端两种结论」。 | SQLite 的 `sqlite_master` 没有 `information_schema` 的完整度（无外部表概念）——本 CLI 不造外部表，边界记录。 |
| **D8** | **诚实性闸门的形状**：新增**唯一实现点** `src/store/capabilities.ts`：`READ_SANDBOX_BACKENDS = {'duckdb'}` 与 `assertReadPathBackend(cfg, purpose)`；在 `openGuardedSession` 的**最开头**（resolveStoreConfig 之后、`statGuard` 之前）调用——读路径的唯一收口点因此只有一个闸门。错误 **kind 复用 `usage`（退出码 2）**，不新增 `ERROR_KINDS`（改参数即可规避 → 语义正确；新增 kind 会扩散到 skill 契约与 123 组形态）。文案点名：命令族、后端、原因（C2-read 未交付）、两条出路（`--backend duckdb`；`ticket` 族附「名字参数可改用数字 id，数字 id 不查本地库」）。 | 单收口 = 不可能有命令漏网；README/skill 的 kind 表不变。 | 若将来判定「后端能力」应有独立 kind，需要一次契约面迁移——代价是文案与 skill 同步，无行为风险。 |
| **D9** | **文案中性化与唯一渲染点**：写路径 hint 里写死的「.duckdb 路径」（`store.ts:93`、`sync-run.ts:226`、`sync.ts:441`、`sync/engine.ts:187-189`、`store-precheck.ts` 的两条 non-regular hint）统一改为**中性**「数据库文件路径」——不按后端渲染具体后缀（同一句话两种后缀 = 下一个漂移种子）。`store-notes.ts` 的 `backend` 释义改为「duckdb 或 sqlite；读路径命令目前仅支持 duckdb」。读路径命令内的同类文案（`stats.ts:330`、`name-resolve.ts:88`、`query.ts:937`）在闸门之后不可达，但**一并中性化**以免未来 C2-read 落地后遗留（守卫扫描全仓，不按「可达性」豁免）。 | 守卫形态：静态扫描「`.duckdb` 字样出现在非 DuckDB 专属错误/注释中」→ 判红。 | 中性文案对 DuckDB 用户少了具体信息（「新的数据库文件路径」而非「新的 .duckdb」）——接受，路径本身就是用户给的。 |
| **D10** | **`options.busyTimeoutMs` 与 readOnlyRetryMs 的关系**：SQLite 的读者侧没有「等写者释放」的打开阻塞面（阻塞方向相反），`readOnlyRetryMs` 不生效（D4③）；`busyTimeoutMs` 只约束**写者**等待。两者都进 `store status` 的 `meta`（新增 `busy_timeout_ms` 键，仅 sqlite 后端出现？）——**裁定：不进 meta**，只在图例 `field_notes.backend` 对应句与 `store status` 配置回显中说明，避免为单一后端新增输出键（输出形状跨后端一致）。 | 输出契约跨后端一致，Agent 不需要按后端分支。 | 用户想确认 busy_timeout 取值需看配置文件或 `--help`。 |

## 三、配置体系增量（逐层）

1. **取值闭集**：`backend ∈ {duckdb, sqlite}`。未知值错误沿用现有形态（点名来源层与合法取值），文案从「目前仅支持 duckdb」改为「合法取值：duckdb、sqlite」。
2. **来源优先级不变**：`--backend` > `QIYU_STORE_BACKEND`（空串视为未设，`nonEmptyValue` 既有唯一实现）> `配置文件 profiles.<name>.store.backend` > 内置默认 `duckdb`。
3. **默认路径按后端分叉**（D3）：新增 `defaultRelPath(backend)` 唯一渲染点；`DEFAULTS.relPath` 保留为 duckdb 值（兼容测试），但所有**渲染**默认路径的地方必须经 `defaultRelPath(config.backend)`。
4. **`--db` 与后端正交**：`--db` 只给路径；后端只来自三层配置（D3）。`store.path` 为空串/空白的三层指控文案（`config.ts` 既有守卫）不变。
5. **`options.busyTimeoutMs`**：消费点在 SQLite 打开处；非数字/非整数/越界（<1 或 >600000）→ usage 点名 `profiles.<p>.store.options.busyTimeoutMs` 与来源。缺省 5000。
6. **SQLite 使用 `--profile` 时**：路径/后端照常按 profile 解析；不存在 profile 的拒绝逻辑不变。

## 四、SQLite 实现（`src/store/sqlite.ts`，新文件）

> C1 预留的文件名是 `kysely.ts`（`types.ts:3`、`index.ts:7` 的注释）。D1 不引入 Kysely，文件命名为 `sqlite.ts`；`types.ts` / `index.ts` 的注释同批改写，**不改接口签名**。

### 4.1 依赖与惰性加载

- `better-sqlite3` 进 `optionalDependencies`（与 `@duckdb/node-api` 同位置、同模式：`openStore`/`BACKENDS` 惰性 `import`）。
- 依赖缺失或平台无预编译包 → `kind: store_not_initialized`，hint 点名安装命令（`npm install better-sqlite3@<版本>`；消息文案与 DuckDB 的 `depError` 同结构、不同包名——**唯一渲染点**：两个后端各自拼自己的包名，不许复制整句）。
- 版本：实施时取发布 ≥2 周的最新 13.x 并锁精确版本（与 DuckDB 锁 `1.5.6-r.1` 同惯例）。

### 4.2 打开语义

- `ro`：`readonly: true, fileMustExist: true`；文件不存在 → `store_not_initialized`（`statGuard` 先行，双保险）。
- `rw`：允许创建文件（与 DuckDB `create` 一致）；`store init` 负责建表。
- **非 SQLite 文件**：better-sqlite3 打开任意文件不报错，首次查询才报 `file is not a database`。implements 必须在**打开时**主动探测（`PRAGMA schema_version` 或 `SELECT count(*) FROM sqlite_master`），失败翻译成 `store_not_initialized`，消息点名「不是 SQLite 数据库文件」与路径（文案与 DuckDB 的 `not_duckdb` 同族、不复制）。
- **扩展名不参与判据**（D3）。

### 4.3 并发、事务、锁（D4 落地）

- 实例级串行：实现内所有操作经同一条串行队列（与 `duckdb.ts` 相同的「同一实例操作串行 await」契约）。
- `transaction(fn)`：`BEGIN IMMEDIATE` → 回调（`WriteTx` 视图）→ `COMMIT`；异常 `ROLLBACK` 后原样抛出；嵌套 → usage。
- `SQLITE_BUSY` / `SQLITE_LOCKED` → `store_locked`（文案点名 SQLite 与可能性：另一个同步/写入进程正持有写锁；提示稍后重试）。
- 跨进程 `rw` 排他：`<db>.lock` 是一个**只承担锁的 SQLite 数据库**（真实路径派生，符号链接别名共用一把锁）。rw 打开时在其中持有 `BEGIN EXCLUSIVE` 事务直到 close：获取/释放由系统文件锁原语保证原子，进程死亡立即释放，不需要 pid 判定、陈旧回收或时间启发。第二个 rw 进程在 BEGIN 处得到 `SQLITE_BUSY` → `store_locked`（不等锁）。不可识别（非 SQLite 数据库）的锁文件**不删除**，拒绝并给人工出路；锁数据库在释放后保留（0 字节合法空库）。边界：NFS 等网络文件系统上 SQLite 锁可靠性有限（与 SQLite 官方声明一致）。（2026-12-02：CodeRabbit 指出「读 token → unlink」「rename 复核 → 重建」两段 TOCTOU 后，由 pid 文件改为 SQLite 锁库。）
- `ROLLBACK` 失败且驱动仍报告 `inTransaction` → 连接不可复用：关闭连接、锁死本实例并交回 internal（未提交行不可被后续读者看见）；该分支无故障注入入口，未实测。
- 读者不重试、写者不重试（C1）。

### 4.4 upsert / delete / query / count / tables

- `upsert`：同批同表同键集校验、同批重复主键**后出现获胜**（先收敛再写入）、`INSERT … ON CONFLICT (pk) DO UPDATE SET` 显式列全非键列、仅主键列时 `DO NOTHING`、按 `batchSize` 切批并对绑定参数上限二次切批（SQLite 默认可变参数上限远大于 DuckDB，实施时以真驱动探针记录精确值，不照抄）。
- `delete(table, where, params)`：与 DuckDB 同一红线（where 只接受可信代码常量），返回 `changes`。
- `query(sql, params)`：只读语句（D5）；`columns` 来自语句元数据，无列名语句（PRAGMA 等）→ `columns: []`；`rows` 按 D5 收敛。
- `count(table)`：`SELECT COUNT(*)` 后转 number（INTEGER 聚合）。
- `tables()`：**全库**清单（含非 CLI 声明的表），按名称排序——与 DuckDB 实现同契约；来源 `sqlite_master` 的 `type='table'`（不含 view）。

### 4.5 init 与迁移（D6/D7 落地）

- `init()`：幂等——身份探测（D7 五类指纹）→ 应用 `MIGRATIONS`（`version > 当前`）→ 每步插 `schema_version`。
- 迁移执行器提供 `sql()` 与 `addColumnIfMissing()`；v10 重建表语句双引擎兼容（实施前真驱动探针复核：`DROP`/`RENAME` 在 SQLite 上的行为、无外键约束、`COALESCE` 相同）。
- 迁移在单事务内（与 DuckDB 侧行为对齐；实施时复核 SQLite 上 DDL 在事务内可回滚——SQLite DDL 是事务性的，DuckDB 侧行为照 C1 实测）。

### 4.6 写路径命令层的方言收敛

- 命令层直接执行的 `information_schema` 查询（`store.ts`、`sync.ts`）改为经**一个** `store/catalog.ts` 的语义函数（`objectKinds(store, backend)` / `schemaVersionColumns(store, backend)`），按后端选择 SQL：
  - duckdb：现有 `information_schema.tables/columns WHERE table_schema='main'`；
  - sqlite：`SELECT name, type FROM sqlite_master WHERE type IN ('table','view')` + `pragma_table_info('schema_version')`。
  - 返回形态保持 `ObjectKind[]` / `string[]`，调用方文案与判据不变。
- `duckdb.ts` 的 init 身份探测改为调用同一个 `sqlite`/`duckdb` 各自的目录函数（或各自的实现内部复用，但**判据与文案**不得复制两份）。

## 五、诚实性闸门（D8 落地）

1. **唯一实现点**：`src/store/capabilities.ts`
   ```ts
   export type ReadPathPurpose = 'query' | 'db' | 'stats' | 'resolve' | 'ticket-name-resolution'
   export const READ_SANDBOX_BACKENDS: ReadonlySet<BackendName> = new Set(['duckdb'])
   export function assertReadPathBackend(cfg: StoreConfig, purpose: ReadPathPurpose): void
   ```
   `assertReadPathBackend` 在 `openGuardedSession` 开头调用；`openGuardedSession` 增加必填参数 `purpose`，五个调用方各自传入（`db.ts` 内部两个命令传 `'db'`；`query`/`stats`/`resolve`/`ticket` 各传各的）。**必填**而非默认值：新增读路径时编译器逼你选择口径。
2. **拒绝形态**：`usage`（退出码 2）；错误信封 `message` 点名命令族与后端；`hint` 给两条出路；`ticket` 口径的 hint 追加「名字参数可改用数字 id」。**不发生**：无 `statGuard` 文件检查、无 DuckDB 惰性加载、无任何库操作（测试以副作用断言：`--db` 指向不存在路径也得到同一拒绝）。
3. **必须被闸门覆盖的入口**（矩阵测试逐一钉住）：
   | 入口 | purpose | 拒绝发生在 |
   |---|---|---|
   | `qiyu db tables` / `qiyu db describe` | `db` | `openGuardedSession` 开头 |
   | `qiyu query --sql` / `--table` | `query` | 同上 |
   | `qiyu stats fields` | `stats` | 同上 |
   | `qiyu resolve --name` | `resolve` | 同上 |
   | `qiyu ticket <sub>` 仅当参数含**名字**（非纯数字 id） | `ticket-name-resolution` | 名称解析前（惰性开库处） |
   - ticket 族的纯数字 id 调用**零 DuckDB**（既有惰性开库契约，`Ctx.ensureOpened`），因此不受闸门影响——测试钉住「数字 id 在 sqlite 后端照常构造 preview/发送」。
4. **docstring 与图例**：`store status` 的 `field_notes.backend` 明确「读路径命令目前仅支持 duckdb」；`--backend` 的帮助文案（各命令 USAGE 中的一行）同句出现。

## 六、错误契约

- **不新增 `ERROR_KINDS`**（D8）。SQLite 引入的错误全部映射到既有 kind：
  | 成因 | kind | 退出码 |
  |---|---|---|
  | 后端能力缺口（读路径） | `usage` | 2 |
  | 写者撞锁超时（SQLITE_BUSY/LOCKED） | `store_locked` | 1 |
  | 依赖缺失 / 非 SQLite 文件 / 他人库 / 空库 | `store_not_initialized` | 1 |
  | `busyTimeoutMs` 非法 | `usage` | 2 |
  | 事务内再次 `transaction` | `usage` | 2 |
- 文案要求：每条错误点名**真正给坏值的来源**（flag / 环境变量 / 配置键），与全仓既有约定一致。

## 七、测试策略

### 7.1 单测（全部在 `npm test` 内，隔离 HOME 与临时目录）

1. **SQLite Store 单测**（`tests/store/sqlite.test.ts`）：init 幂等、五类身份指纹、迁移到 LATEST、upsert（批次收敛/后出现获胜/仅键列 DO NOTHING/切批）、transaction 回滚与嵌套拒绝、query 只读判据与类型收敛（number/string 边界用 `2^53` 值实测）、count/tables、busy → `store_locked`（用第二个连接真实持锁）、非 SQLite 文件翻译。
2. **跨引擎一致性**（`tests/store/backend-parity.test.ts`，参数化 duckdb/sqlite）：C1 验收第 4 条——同一组操作两引擎输出一致；**差异清单**（readOnlyRetryMs 不生效、busy_timeout 专属）单独断言为「记录在案的差异」，不许静默跳过。
3. **配置解析**（`tests/store/config.test.ts` 增量）：三来源 × 两后端矩阵；未知后端点名来源层；`--backend sqlite` 默认路径分叉；`--db x.sqlite` + duckdb 后端不被后缀改写；`busyTimeoutMs` 非法点名键。
4. **闸门矩阵**（`tests/commands/read-path-gate.test.ts`）：§五.3 的入口 × `backend=sqlite` 全部拒绝、fetch/文件零副作用、退出码 2、文案点名命令与出路；ticket 数字 id 不受影响。
5. **文案守卫**：
   - 静态扫描：非 DuckDB 专属错误的用户可见文案不得含 `.duckdb` 字样（D9）——带**最小反例**自检（构造一行反例必须判红）；
   - `store-notes.ts` 的 `backend` 释义含 `sqlite` 与「读路径仅 duckdb」；
   - hint 复现本次 `--db/--profile/--backend` 的既有 `store-hint-selection` 守卫对 sqlite 路径同样绿。
6. **产物与 skill**：`store`/`sync` 的 USAGE 更新；`skill check` 无 `kind` 违规；若 `errors.md` 的 `store_locked` 释义补充 SQLite 句，`SKILL_CONTRACT_VERSION` +1 并加结构 marker（交付时评估）。
7. **全量**：`node scripts/test-shards.mjs` 4/4 绿（`--maxWorkers=1`）。

### 7.2 真机

- **Linux**（受控测试机，地址见 gitignored `private/`）：`npm ci` 装 better-sqlite3、SQLite Store 单测与 parity 套件在该机跑绿——原生模块在 Linux 上的安装面必须实测（本机 macOS 覆盖不到）。
- **Windows**（受控测试机，地址见 gitignored `private/`；Git Bash）：同两项 + `store init/status` + `sync run`（fetch 桩）在 Windows 上的 SQLite 写路径。CI 的 `test-windows` job 增加 SQLite Store 测试文件（与 win-acl 并列），作为长期回归。
- 真机结论只写入 gitignored `HANDOFF.md`/`private/`（主机名/IP 不进仓库）。

### 7.3 硬红线

- 不向真实七鱼发请求；凭证只用哨兵值；测试 SQLite 库一律临时目录、测完删除；不读写用户真实 `~/.qiyu`。

## 八、验收判据（供实施计划展开为测试）

1. `--backend sqlite` 在 `store init/status`、`sync run/status/verify/install/uninstall/tasks` 上工作；同一份配置在 duckdb 上行为不变。
2. 未知后端值（`postgres`）被拒绝且文案列出合法取值与来源层——**不**静默回落到 duckdb。
3. `--backend sqlite` 下，§五.3 每个读路径入口在**触库前**拒绝：退出码 2、`kind: usage`、文案点名命令与后端、hint 含出路；`--db` 指向不存在路径时同样得到该拒绝（证明未触库）。
4. ticket 族纯数字 id 在 sqlite 后端照常工作（preview/发送不受闸门影响）。
5. `store init` 在 SQLite 上幂等（重跑退出 0、迁移不重放）；五类他人库指纹全部拒绝且文案与 DuckDB 同族。
6. 在 SQLite 上 `sync run`（fetch 桩）完成一次全链路：建库 → 迁移 → upsert → 水位/缺口 → `sync status` 可见；数据与 DuckDB 侧同一夹具逐列一致。
7. upsert 契约：同批重复主键后出现获胜、仅键列表 `DO NOTHING`、返回值按收敛后行数。
8. transaction 原子性：回调抛错 → 零写入；嵌套 → usage。
9. 锁：第二连接持写锁时，busy_timeout 耗尽 → `store_locked`（退出码 1），**不**无限阻塞。
10. 类型：`2^53` 边界值经 `query()` 往返不丢精度（超界为字符串）。
11. `query()` 收到写语句 → usage。
12. 依赖缺失（模拟 import 失败）→ `store_not_initialized` + 安装 hint。
13. 非 SQLite 文件（如文本文件）在 `store status` 上 → `store_not_initialized`，文案点名「不是 SQLite 数据库文件」，**不**出现底层 `file is not a database` 原文。
14. 配置：`options.busyTimeoutMs` 非数字/越界 → usage 点名配置键；合法值生效（第二连接撞锁的等待时长可观测）。
15. 默认路径：未给 path 时 sqlite → `~/.qiyu/sqlite/qiyu.sqlite`；某命令 hint 渲染的默认路径与 store status 的 path 一致。
16. `--db foo.sqlite` + 默认 duckdb 后端 → 报「不是 DuckDB 数据库文件」并 hint 提示 `--backend sqlite`；**不**按后缀切换。
17. 文案守卫：用户可见文案无死的 `.duckdb`；`field_notes.backend` 说清两值能力差。
18. 全量 4 片绿；`npm run typecheck` 0；`skill check` 退出 0；`check-pack.mjs` 通过。
19. Linux 与 Windows 真机：better-sqlite3 安装 + 单测/parity + 最小写路径（§7.2）如实记录。
20. 仓库与 git 历史无企业专属信息；`private/` 不入库。

## 九、实施边界与流程

- 本 spec 定稿后：Codex 对抗评审（只读，逐条推翻）→ 修订 → 实施计划（`docs/superpowers/plans/2026-12-01-C2-core.md`）→ 实施 → CodeRabbit + Codex 两路审查 → 全量 → PR → 合并（站立授权）→ 0.3.0 发版（minor：新增后端能力）→ HANDOFF 回写。
- **`sync install` 的调度条目**：必须复现本次 `--backend` 选择（既有 `store-hint-selection` / 调度复现契约），spec 不加新承诺，实施时按既有守卫核对。
- 本段**不**改动 `tests/command-tree.test.ts` 的叶命令清单（无新命令）；`--backend` 的取值说明属 USAGE 文案。

## 十、开放问题（留给后三段）

1. **C2-read**：SQLite 上的三层只读沙箱等效形态（危险函数集、ATTACH/PRAGMA 拦截、超时中断）、脱敏词法跨后端等价、错误翻译表；`readOnlyRetryMs` 语义是否需要按后端重命名/图例化。
2. **C2-pg / C2-mysql**：连接参数与凭据载体（`options` vs 独立块）、最小权限角色、占位符/标识符/`ON CONFLICT` 方言差、Kysely 是否重新引入、`information_schema` 差异（PG 的 `table_schema='public'`）。
3. **跨引擎 BIGINT 语义**：DuckDB 侧 `getRowObjectsJson` 对超 2^53 的实际形态（C1 未实测数据），与 SQLite 的字符串规则是否需要统一成「一律字符串」。
4. **`options` 已知键收紧**：长期看按后端声明已知键集是否可行（与 D-T13 的透传裁决冲突面）。

## 修订记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1 | 2026-12-01 | 初版：D1–D10 决策、五类身份指纹、诚实闸门矩阵、20 条验收判据；待 Codex 评审 |
