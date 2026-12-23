# 更新日志

本项目的所有重要变更都会记录在此文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增

- **工单实时读命令族**（2026-12-09）：`qiyu ticket search|get|logs|list|filters|count` 六条只读命令。
  双时间轴（创建轴 `--since/--until`、操作轴 `--op-since/--op-until`，跨度 ≤90 天）、
  `resolved_range` 与 `applied` 分离、`--staff` 名字解析（数字 id 零开库；与写族共用
  `resolveRef` 唯一实现点）、`14106` 修复贯通与 `repairUnquotedIntKeys` 交付、六个图例的
  双向守护。Skill 正文契约升到 10。
- **会话实时读命令族**（2026-12-10）：`qiyu session get|messages|live|queue|categories|template|evaluation`
  七条只读命令。默认 PII 脱敏（`--no-mask` 关闭并在信封里声明）；错误文本零回显（参数错误只点名
  flag、上游正文不回显）；`queue` 按组名解析时与凭证同一 `--profile` 档并做归属披露；数字 id
  路径零开库。Skill 正文契约升到 11。⚠️ `session messages` 的 `msg` 消息正文默认**不**脱敏
  （命令的存在意义；`meta.warnings` 恒含正文警告）——它是本族脱敏的明确例外。
- **知识库写命令族与机器人语义读**（2026-12-15/16）：`qiyu kb add|edit|edit-nosim|channel-answer|delete`
  五条写命令（不可逆、`--yes` 门禁，未确认返回退出码 4 + `preview`；`edit`/`edit-nosim` 读-改-写并带
  `changes` 与 `snapshot`；`channel-answer` 只改规则答案；`delete` 带数量门禁 `--confirm-delete`
  与内容指纹 `--confirm-snapshot` 重新确认；有写前读取的四条命令（edit/edit-nosim/channel-answer/delete）
  写前快照落盘失败即拒发；写端点信封未实测、写后须只读复核；档位标签（快照 `profile` 字段与
  删除指纹的绑定）与凭证选档同源（含配置 `defaultProfile`），且标签与凭证**同一次解析**产出 ——
  写前读取期间配置被并发改档时，标签仍绑取凭证时的那一档）
  与 `qiyu kb answer|common|associate|hot` 四条只读语义命令（`answer` 完全匹配答复、`hot` 近 6 天窗口，窗口长度为文档口径）。
  两族复用 `assertNoControlChars`（键+值控制字符扫描，写族零 HTTP 拒发）；成功/错误信封里的 `snapshot`
  经 `sanitizeDeepForOutput` 净化（C1 控制字符显示为 `·`），快照文件保留原值。Skill 正文契约升到 12，
  命令树 48 → 57。

### 修复

- **v10 自恢复的停手分类、占名与他人库修法的按库形态收敛、PG 占名判据补全**
  （2026-12-22 recheck28 替代评审复评 P2×2 + P3×3；该轮另一条 P3 只是测试进程内裸调 CLI 出口
  造成的输出噪音，不改用户可见行为，故不入发布记录）：
  ① `store init` 的 v10 自恢复在停手时此前抛裸 `Error`，落 `thrownToExit` 的 internal 兜底 ——
  与 skill 文档 `errors.md` 承诺的 `store_not_initialized` 成因清单相反；现统一经
  `store/object-kinds.ts` 的 `storeStateStopError` 构造（kind + 退出码 1）。非基表类型的渲染也
  收口到 `nonBaseTypeLabelOf` 一处（此前迁移层写 `p.type ?? '未知'` 是死分支，元数据类型为空串时
  渲染成「（类型 ）」，与命令层的「类型未知」两套写法）。
  ② 面向 Agent 的修法文本此前在四个命令出口各写一份，且一律只对文件后端成立（「先备份旧库文件，
  再把 --db 换成新的数据库文件路径」/「请换 --db **路径**」）—— `--db` 是连接串时既没有文件可
  备份、也没有路径可换。现收敛到 `output.ts` 的 `switchDbRebuildHint` / `rebuildDbHint` 与
  `store/foreign.ts` 的 `notCliCreatedHint`：措辞按库形态分岔（文件后端说新文件路径、服务端说
  新建空库与新连接串、拿不到形态时两种都点名），只有 postgres 提 `search_path` 退路，重建命令一律
  经渲染器带出本次的档名与后端（档名 = 有名字的档，含配置文件 `defaultProfile`；后端只取显式
  来源，口径见 `store/config.ts`。库上下文由 `resolveStoreConfig` 单点写入
  `StoreConfig.profileFlag/backendFlag`，四个后端的迁移层都取得到）。
  ③ PostgreSQL 的占名判据补上 `information_schema.tables` **看不见**的四类关系：序列、索引、
  分区索引、复合类型（PG 16 真机实测：这四类占名时 `CREATE TABLE IF NOT EXISTS` 只发一条
  `NOTICE … already exists, skipping` 就返回成功，声明表一张没建，而 `store init` 报 ok）。
  该清单只喂迁移的占名判据，**不**并进 `tables()` / 他人库指纹 —— 真库里普遍存在别人建的索引与
  序列，并进去会把正常库判成他人库。
  ④ delta 复评补的三处：缺表 / 空库类 hint 里 **`store init` 也带上本次档名**（此前同句只有
  `sync run` 带，照 hint 建出来的是另一档的库）；postgres 的 `search_path` 退路收成一支
  （曾有三份措辞不一的副本，「本 CLI 没有独立的 `--schema` 开关」这条限定只在其中一份里）；
  `sync run` / `sync status` 的 `gaps[].detail` 图例与 README 不再逐字引用「备份旧库 → 换新路径
  store init → sync run」—— 重建命令已按库形态分岔，图例引用其中一种就等于让 Agent 去 detail
  里找一句它永远不会看到的话。
  ⑤ delta2 复评补的四处：SQLite 写路径（`store/sqlite.ts`）与只读沙箱（`query/sandbox-sqlite.ts`）
  的「打不开」hint 同样带上本次档名，且沙箱那条不再自己拼命令（改经 `storeInitCommand`，
  路径按 shell 方言引号化 —— 旧实现用 `JSON.stringify`，POSIX 与 PowerShell 都不是它的引号规则）；
  `sqliteNotInitialized` 的默认 hint 分支没有任何调用点会走到（四个调用点都自带 hint），
  删除它，免得留着第三份硬编码的恢复命令；`write_failed` 图例与 README 引用的短语改为
  `detail` 的真实子串（旧句「库里的同名对象不是基表（view 等）」在 detail 里找不到，Agent 会去
  搜一句不存在的话）。`statGuard` / `storeNotInitializedHint` / `schemaVersionMissing` 的三个
  旗标参数顺序统一为 `(path, profileFlag, backendFlag)`，与 `storeInitCommand` 一致（写反了
  编译器不报错，只会渲染出 `--profile postgres --backend alpha` 这种互换取值）。
  ⑥ delta3 复评补的三处：`storeInitFail` 的旗标参数顺序也改为 `(profileFlag, backendFlag)`
  （全仓最后一对反序旗标）；`session` 的存储错误固定文案里，`qiyu store init` 的散文提及
  补上「同样带本次 --db/档位」限定；`driftFailureFor` 去掉 `loc` 可选参数与裸
  `qiyu store init` 回落（唯一调用点本就恒有定位，`storeLocationOf` 返回类型收窄为恒带 `db`），
  恢复命令一律经 `storeInitCommand`。
  ⑦ 收尾补守卫（无行为变化）：`storeInitCommand` 的十处调用点里有两处此前没有测试钉住 ——
  `driftFailureFor` 的表分支（删掉那里的渲染、或把 `loc.dbArg ?? loc.db` 写坏：含密码的连接串
  会退化成把脱敏串 `postgres://u:***@h/db` 写进命令，照抄必认证失败，测试仍全绿），以及
  `query/sandbox.ts` 打开失败兜底分支（`tests/query/sandbox.test.ts` 只断言 `/store init/`
  子串，整段换成裸字面量也全绿）。新增 `tests/query/drift-failure-hint.test.ts` 用
  2026-12-23 真 DuckDB 探针采到的两条原生报文（`Catalog Error: Table with name …` 与
  `Binder Error: Referenced table "…" not found`）钉住两条恢复命令的完整形态、占位符优先级与
  「只补未执行的迁移」限定，并断言经唯一错误出口后 `<连接串>` 仍带替换契约、出口不回显口令；
  沙箱那条缺库用例改为断言渲染出的完整命令带本次 `--profile`/`--backend`。同一次探针也测明
  漂移分支的可达范围：只删声明表、只删 `schema_version`、两者都删三种状态都先被预检拦下
  （均 exit 1），所以它只是「预检与 binder 结论不一致」时的兜底，端到端造不出稳定用例 ——
  这条口径写进函数注释，免得下一个人再去试建端到端用例。
- **迁移占名的错误分类与两段非基表警告的括注订正**（2026-12-21 recheck27 替代评审 delta 复审 P2/P3）：
  迁移在「声明表名被同名 view 占住」时抛的错误此前没带 `kind`，会落 `thrownToExit` 的 internal 兜底 ——
  报文被包成「存储操作失败（底层：…）」、hint 变成文件型的「备份该文件 + 换 --db 路径」，对
  `postgres://` / `mysql://` 不成立。现在该错误挂 `kind: store_not_initialized`（与「他人库」同档，
  退出码 1），修法文案按后端中立写（文件库换新文件、服务端库换新库或连接串；切换前先备份）。
  未声明非基表那段的括注改为如实说明「这些名字同时列在『库中有而声明无』里，此处补上对象类型」——
  此前写「不参与声明比对」，与同一份 warnings 里的第一段（那正是比对结果）自相矛盾。
- **迁移建表对「同名非基表对象占位」的静默跳过，四后端补齐同一判据；非基表警告拆成两段**（2026-12-21
  recheck27 Claude 替代评审 P3）：PG 的 `migrationExec.ddl` 此前已会挡住「声明表名被 view / 外部表占住 →
  `CREATE TABLE IF NOT EXISTS` 静默跳过」，但同一场景下 MySQL / SQLite / DuckDB 会落到「init 报 ok 但
  声明表缺失」或一条原始「已存在」错误（2026-12-21 四后端实测同款静默跳过）。现在判据与文案收口到
  `store/object-kinds.ts` 的 `nonBaseClaimError`，四个后端的 ddl 共用同一份、含对象名与原样类型。
  `meta.warnings` 的非基表诊断拆成「与声明表同名、但不是基表」（占用声明名，迁移会停手）与「未声明的
  非基表对象」两段 —— 此前统一叫「同名对象」，对未声明的用户 view / 物化视图措辞不实。README 与
  `core/pg-session.ts` 里「内建函数一律带 `pg_catalog.` 前缀」的说法同步订正为「要么显式带前缀、要么
  由 pg_catalog 的隐式查找解析」。
- **MySQL 重名列退路的读取没有上限；MySQL 的缺表对策错给了 search_path**（2026-12-20 recheck27
  CodeRabbit delta 复审）：`SELECT * FROM a JOIN b ON …` 这类重名列查询被派生表包装打成
  `ER_DUP_FIELDNAME` 后会退回不包装执行，此前走 promise 的**整块缓冲** —— 结果集只受 SQL 自身
  LIMIT 约束（这条退路没有包装层的服务端 LIMIT），一条大 JOIN 就能把进程内存打爆。现在改走底层
  连接的对象模式行流，只取 `limit + 1` 行（与包装路径同一上限，`truncated` 判据不变），确认截断
  时直接销毁底层 socket 并关断连接（剩余传输不再挡在本次 ROLLBACK 前面，下一条查询自动重连；
  只发 FIN 的半关闭会留下被背压挂起的 socket，mysql2 3.x 早期版本的流销毁不会 resume 它）。
  ⚠️ 有界性由构造
  保证，回归测试钉住行为契约（列名、截断、截断后会话可继续用）；「去掉提前 break」的变异在输出上
  不可区分（客户端输出本来就按 limit 切片），故不把它计作可变异判据。
  另：`missingTableCauses` 的「换库」对策此前对 postgres / mysql 一起给「或把连接串的 search_path
  指到另一个 schema」——MySQL 没有这层可选范围（库名就是连接串 path），现在只对 PostgreSQL 给
  该替代（`isPostgresUri`）。漂移守卫补上 `catalogObjectNames(session)`（前置探测段里裸 session
  的目录读一律算回归，此前只禁了 `catalogObjectKinds`/`catalogExactNames` 两种形态）。
  MySQL 集成的「`SCHEMA_VERSION` view 并存」用例加 `lower_case_table_names=0` 前置探测（lctn≠0 的
  服务器按不敏感比较判重名，`CREATE VIEW` 会先失败，此时跳过）；`ticket filters`（无 `--staff`）
  与数字 id 的 `list`/`count` 补 `--profile` 回归（这三条路径在**未开库**状态消费 `credOpts`，
  若该分支丢档会静默回落到 `QIYU_PROFILE` 的租户）。postgres 两处新用例的夹具钩子经复核为
  文件级、对被拒的 `s2.init()` 同样生效（`open()` 已登记进 `stores`），无需改动。
- **`LIKE ? ESCAPE '!'` 里的占位符被误判成 JSONB 的 `?` 运算符，PostgreSQL 上的组名叶子匹配整条失败**
  （2026-12-20 recheck27 复评实测）：recheck27 给 `staff_groups` 叶子后缀加 SQL 下推时用了
  `WHERE "name" LIKE ? ESCAPE '!'`。`core/placeholders.ts` 的「中缀操作数之间视为 JSONB 运算符」
  启发式在这里同时看到左邻 `LIKE` 的 E 与右邻 `ESCAPE` 的 E —— 占位符被原样留成字面 `?`，PG 收到
  后报 `type "escape" does not exist`，`resolve --name`（组名分支）与读路径 parity 整组失败。
  中间形态先试过「按 LIKE 上下文判」与「模式位加括号」（各被下一轮复审找出同族边界：限定名、
  行注释、非 ASCII 标识符），**最终形态（第五轮复审收敛）**是删掉该启发式：`?`/`?|`/`?&` 在词法单元外一律按占位符编号
  （生成式 SQL 从不用 JSONB 运算符；用户 `--sql` 带 `?` 在 layer1-③ 就被拒绝，走不到这里），
  叶子查询回到裸 `LIKE ? ESCAPE '!'`，先前的「`LIKE (?)` + 源码漂移守卫」一并撤除
  （裸形态已是合法写法，再禁就成过严判据）。回归：`placeholders.test.ts` 补齐
  `BETWEEN ? AND ?` / `LIMIT ? OFFSET ?` / `ORDER BY ? DESC` / `LIKE ? ESCAPE` 四条编号用例；
  真 PG 上 `resolve --name` 恢复退出 0（`resolve-postgres.test.ts` 与 parity 是该缺陷的
  端到端红例，合并批实测红、修复后全绿）。
- **替代评审（Claude 腿，Codex 被网关 503 阻塞期间）指出的默认值/唯一实现点/文案口径**
  （2026-12-20 recheck27 复审，P0=0 P1=0）：①`undeclaredTables` / `declaredMissingTables` /
  `storeTablesWarnings` / `schemaVersionMissing` / `catalogSchemaVersionColumns` /
  `nonBaseObjectOf` 的 `exact` / `svName` 默认值恰好是 PG 与 MySQL(lctn=0) 的**错误口径**
  （类型系统挡不住下一个漏传的调用点）→ 改为必填（现有调用点已逐个走查，typecheck 0；
  删掉一处实参实测 `TS2554` 变红；复评补出 `store/` 层同形的三个 `svName` 默认值
  ——`svColumnsQueryOf`、`querySchemaVersionColumns`、SQLite 的局部 `schemaVersionColumns`
  —— 一并改必填，`grep "svName = " src/` 归零）。②`@@lower_case_table_names` 的取值校验与错误文案原有三份
  实现 → 收敛到 `store/catalog.ts` 的 `exactFromLowerCaseTableNames` + 共用探测 SQL 常量
  `MYSQL_LOWER_CASE_TABLE_NAMES_SQL`（全仓只剩常量定义与错误提示各一处）。③`resolve` 的
  孤儿成员 warning 在成员列表被截断时只是**下限**、文案却读成全量 → 截断分支改为「已列出的
  N 行里有 M 个…（真实数量 ≥ 该数）」，并补万行夹具回归（去掉该分支实测变红）。④
  `missingTableCauses` 的「换新库」分支补上「新库不会带过去未声明表与回补窗口外的本地历史，
  切换前先备份或保留原库」（与文件型分支同一事实，两条断言钉住）。⑤`member_count` 图例补
  「等号依赖 staff.id 唯一（LEFT JOIN 不放大行数）」；测试头部路径订正；MySQL 集成的 lctn≠0
  跳过改为带成因的 skip note + `return` 兜底（d.ts 的 `skip(note): never` 注明会抛、正常路径
  本来就中断；return 是防御性写法 —— 同一声明还有 `skip(condition, note): void` 重载，
  condition 为 false 时正常返回，将来简化成该形态又删 return 才会漏）。复评另指出守卫自检的「合法样本」还是 2 参旧形态
  （`store-precheck-single-source.test.ts`，字符串常量不影响扫描器但已与现实脱节）→ 改为 5 参。
- **`store status` / `store init` 与 `db tables` 对同一个库给出互相矛盾的答案，四后端对象口径不一致**
  （2026-12-20 全项目复评 recheck27：Codex 独立评审 F1/F2/F3/F6/F7/F8 + Orca P2-2 + 《独立审查#1》P2-3）：
  写路径 `store.tables()`（PG 按 `table_type='BASE TABLE'` 过滤、DuckDB 不过滤）与命令层
  `queryObjectKinds` 是两份清单 —— 一条与声明表同名的 view 会被同时报成「声明有而库中无」+
  「同名对象不是基表」（互相矛盾），未声明的 view 还会被 `store status` 漏报；MySQL / DuckDB
  的对象清单 SQL 各有两份副本（改一处不改另一处）。现在 `store status` / `store init` / `db tables`
  / `sync verify` / `resolve` / `stats` 全部走**同一份** `queryObjectKinds`，`nonBase` 也由同一份行
  派生；PG 的 `store.tables()` 不再按类型过滤；MySQL/DuckDB 的清单 SQL 收敛到 `store/catalog.ts`
  一处（`OBJECT_KINDS_SQL` 常量由各 store 引用）。
  **对象名的同一性口径按后端**（`store/object-kinds.ts` 的 `sameNameUnder`：PG / MySQL
  `lower_case_table_names=0` 精确拼写；DuckDB / SQLite / MySQL `lctn≠0` 只折叠 ASCII 大小写）——
  此前 `foreign.ts` 用无序 + 大小写折叠的 `find` 定位 `schema_version`，库里同时有
  `schema_version`（基表）与 `SCHEMA_VERSION`（view 变体）时结论随创建顺序（PG）或
  `utf8mb3_bin` 排序（MySQL）翻转：合法库可能被拒成「他人库」或 `schema_version` 读成 0。
  现在 `findSchemaVersionKind` 精确拼写优先（`schema.ts` 的 `declaredNameUnder` 同口径归位）；
  `schema_version` 列名查询按**实际对象名**参数化（`svColumnsQueryOf` —— PG/MySQL 的
  `information_schema` 比较是二进制大小写敏感，固定字面量会把变体表的列清单查成空、把成因说成
  「缺 version 列」）。`missingTableCauses` 按后端分流：文件型库保留「先备份库文件再重建」，
  postgres / mysql 的库由服务端持有 → 改为「换一个新的库 / 连接串（或 search_path 指到别的 schema）」。
  回归：真 PG 容器五条（同名 view 与 `db tables` 同结论且不报「库中无」；未声明 view 不再漏报；
  `schema_version`+`SCHEMA_VERSION` 并存时 init/status 都取精确拼写=10；只有大小写变体表 →
  判「不是本 CLI 的库」而非「缺 version 列」；物化视图占位 init 不得静默成功）+ 真 MySQL 一条
  （`SCHEMA_VERSION` view 并存时 status ok=10、init 不被拒）。
- **PG 的同名物化视图对目录层完全不可见，`store init` 报 ok 但声明表永远建不出来**
  （2026-12-20 recheck27 独立评审 F4）：`information_schema.tables` 不含物化视图（relkind `'m'`，
  只在 `pg_matviews`）—— `store init` 的 `CREATE TABLE IF NOT EXISTS` 被 PG 静默跳过（NOTICE），
  `schema_version` 照样推到 10。现在 `PG_OBJECT_KINDS_SQL` 以 `UNION ALL` 并入 `pg_matviews`
  （类型 `MATERIALIZED VIEW`，判据层归 nonBase 并点名）；PG 迁移的 `ddl` 在 `CREATE TABLE
  IF NOT EXISTS` 前先问对象形态（`tablePresenceOf`），同名非基表对象就停手点名（类型 + 动作），
  不静默跳过。回归：真 PG 两条（`store init` 不再 ok；Store 层迁移建表报「迁移无法建表 tickets」、
  `relkind` 仍是 `'m'`、版本停在 5）。故障注入：去掉 ddl 守卫 → Store 那条翻红（实测）。
- **MySQL 读沙箱把用户 SQL 包进派生表，破坏合法的重名列 JOIN**
  （2026-12-20 recheck27 独立评审 F5）：`SELECT * FROM j1 JOIN j2` 在 MySQL 服务端本身合法，
  被 `SELECT * FROM (…) AS qiyu_sub LIMIT n+1` 包装后报 `ER_DUP_FIELDNAME`(1060) 并落
  `internal`。现在包装执行撞 1060 时退回不包装重试；用户自己写的派生表重名列仍归 `usage`
  （不是 `internal`）。回归：真 MySQL 一条（JOIN 返回 `['id','v','id:1','w']`；用户派生表重名列
  → `usage`）。
- **名称解析的组侧叶子匹配是整表扫描，组表超读取上限时连唯一叶子名也被拒，且归因说成「候选太多」**
  （2026-12-20 recheck27 Orca P2-3 + 《独立审查#1》P2-1）：把「以 `'/' + leaf` 结尾」下推进 SQL
  （`LIKE ? ESCAPE '!'`，转义 `!%_`；SQL 侧只是超集预筛，精确判据仍是 JS 的区分大小写
  `endsWith('/' + leaf)`）—— 命中数 = 候选数，截断只在候选真的超过 10000 行时发生，拒绝文案也
  随之成立；`errors.md` 的 `kind: usage` 行登记了这一例外（成因是本地库候选集太大，改法见 hint）。
  回归：DuckDB 夹具（组表 10002 行、同名叶子 2 个 → 如实 ambiguous 且两个候选都在；10001 个同名
  叶子 → 仍拒；写族 `ticket transfer --group` 两条对应）。故障注入：退回全表扫描 → 两条翻红（实测）。
- **组成员列表用 INNER JOIN，孤儿成员行被静默丢掉，0 成员警告还给出错误成因**
  （2026-12-20 recheck27 Orca P2-4）：`staff_group_members` 与 `staff` 是两张独立同步的表，
  staff 任务未同步时成员行在 `staff` 里找不到对应客服 —— INNER JOIN 把成员行丢掉，
  `member_count` 变 0 且警告说「该组当前没有成员记录」。现在改 `LEFT JOIN`（staff 侧字段为 null，
  `target.members[].id` 可空并写明图例），计数另跑 `COUNT(*)`（只数成员表）；有孤儿行时新增警告
  点名「在 staff 表里找不到对应客服记录」并指向 `sync status`。回归：DuckDB 一条。
  故障注入：改回 INNER JOIN → 该条翻红（实测）。
- **同步任务的 `robots` 兜底配置来自另一份配置修订**（2026-12-20 recheck27 Orca P2-2）：
  `robotsFromConfig` 此前不带 `loaded`，`fileProfile` 会再读一次配置文件 —— 两次读之间配置被改档
  会得到「A 的库 + A 的凭证 + B 的 robots」。现在传入与库/凭证同一次读取的 `loadedConfig`。
  回归：`sync-config-single-read` 新增成功路径一条（`sync run` 成功完成时配置 `readFileSync`
  恰好 1 次；故障注入让 robots 侧不共享 → 计数变 2 → 翻红，实测）。
- **PG 的 `search_path` 钉死让当前 schema 之外的扩展函数不可见，报错只说「function does not exist」**
  （2026-12-20 recheck27 Orca P1-1 + P3-5）：PG 用同一条 `search_path` 解析表名与函数名，钉死到
  `current_schema()` 后装在 `public` 的扩展函数（如 pgcrypto `digest`）在未限定调用下不可见。
  现在报文点破真实成因（搜索路径）并给出唯一可用的改法（显式写 schema 名）；已分类分支补算该
  成因（此前那段专门文案只写在未包装分支 → 落地起就是死代码，P3-5）；README 与 `core/pg-session.ts`
  同步写明该作用域同时管到函数与操作符。回归：真 PG 两条（未限定调用 → 报文点破搜索路径并给出
  `public.digest` 改法；显式写 schema 名 → 同一个函数调用成功）。故障注入：去掉已分类分支的补算
  → 第一条翻红（实测）。
- **工单/会话族的库路径与凭证来自两份不同的配置修订**（2026-12-20 recheck27 Orca P3-6）：
  recheck26 的「库侧与凭证侧共用同一次配置读取」只推广到 sync 族，ticket / ticket-read / session
  三族仍各读一次 —— 两次读之间配置被改档会用 A 档的库配 B 档的凭证。现在 `resolveStoreConfig`
  透出实际使用的那份 `loaded`，`openGuardedSession` 透出 `loaded` + `configPath`，
  `nameCtx` 的 `ctx.credOpts()` 复用；纯数字 id 的零开库路径不构成配错对。回归：读次数守卫一条
  （配置 `readFileSync` 恰好 1 次；故障注入让凭证侧不共享 → 计数变 2 → 翻红，实测）。
- **v10 迁移的「或另一个 schema」在 CLI 上没有对应开关**（2026-12-20 recheck27 Orca P3-7）：
  文案改为写明 postgres 可把连接串的 `search_path` 指向另一个 schema、本 CLI 没有独立的
  `--schema` 开关；`catalog.ts` 注释订正 `'LOCAL TEMPORARY'` 在 `pg_temp_N` 里、
  `table_schema = current_schema()` 查不到它（Orca P2-2 实测）。
- **名称解析在候选集被截断时把「前若干行里唯一」当成全库唯一**（2026-12-20 全项目复评
  Codex recheck26 P1）：`resolve --name` 与 `ticket --group` 的名字解析从候选集里判断
  「唯一 / 多个 / 没有」，而候选读取走的是沙箱的**缺省上限 1000 行**，且 `truncated` 标记被
  直接丢弃 —— 候选集不完整时这个判断是**假结论**。**真 PostgreSQL 隔离库实测复现**：
  1001 个组时第 1001 行之后的重名组看不见 → 裸叶子名 `support` 被当成唯一目标
  （命中的是 `A/support`，真正重名的 `B/support` 被吞掉）→ `ticket transfer --group support`
  的 preview 直接指向**错误的组**，加确认参数就会真的把工单派过去。
  修法：候选读取一律**显式放大到上限（10000，`run` 允许的最大值）**并把截断标记带出来
  （唯一实现点 `query/session.ts` 的 `readCandidates`；目录查询的 `CATALOG_ROW_LIMIT`
  改为引用同一个上限）；**候选集不完整时拒绝给出唯一性结论** —— 读族与写族都报
  `kind: usage`（退出码 2）并说清成因与改法（改用完整 `/` 路径或数字 id），
  绝不静默取第一个。组成员列表另有一条同类缺陷：读取的 `truncated` 被丢弃，
  `member_count = members.length` 会**少报** —— 现在 `member_count` 是**准确总数**
  （截断时另跑 `COUNT(*)`），并新增 `target.members_truncated` 明说列表是否残缺。
  回归：真 DuckDB 夹具六条（读族/写族各一条拒绝判定；完整路径仍可解析；
  组数超过缺省上限但未超显式上限时**照常解析**（钉的是「显式放大上限」这半边）；
  成员截断时计数准确且 `members_truncated` 为真；未截断时不得误报截断）。
  故障注入三条各自翻红：忽略截断标记 → 三条红；退回缺省上限 → 两条红；
  `member_count` 改回列表长度 → 一条红。
- **PostgreSQL 读沙箱漏了 schema 固定，正常 SQL 查询会静默读别的 schema 的同名表**
  （2026-12-20 全项目复评 Codex recheck26 P2）：写连接此前把会话 `search_path` 钉到
  `current_schema()`，**只读沙箱的连接没有** —— 同一个库、同一个未限定表名，Store 与
  `query --sql` 会落到**不同的对象**。**真 PG 隔离库实测复现**：`search_path=qiyu_scope,public`、
  删掉 `qiyu_scope.tags` 并在 `public.tags` 放一行合成数据 → 只读 `Store.count('tags')`
  如实报「表不存在」，而 `query --sql 'SELECT id FROM tags'` 却**退出码 0、返回那行合成数据、
  零 warning**（结果被当成功查询交给 Agent）。现在写连接与读沙箱连接共用同一份固定逻辑
  （唯一实现点 `core/pg-session.ts`），未限定名只可能命中本 CLI 自己的 schema；
  跨 schema 查询照旧用**显式 schema 限定**表达。回归：真 PG 一条（`query --sql` 如实报错、
  输出不含别 schema 的数据）；故障注入去掉钉死 → 该条翻红。
- **PostgreSQL 的对象类型清单有两份，命令层继续漏掉外部表（FOREIGN）**
  （2026-12-20 全项目复评 Codex recheck26 P2）：命令目录选择器用的清单仍按
  `table_type IN ('BASE TABLE','VIEW')` 过滤 —— 外部表在清单里**根本不存在**，
  `db tables` 会把它诊断成「声明有而库中无」（其缺表提示还引导重建库），与迁移侧
  已能点名 `FOREIGN` 的行为分裂。现在 PG 的对象清单**只有一份**
  （`store/catalog.ts` 的 `PG_OBJECT_KINDS_SQL`，不再按类型过滤），由同一个判据
  `isBaseTable` 识别基表，外部表进类型诊断而不是消失。**类型诊断还必须点名实际类型**：
  命令层此前只说「view 等」并建议「被同名 view 取代 → 换新路径重建」，对一条外部表
  这是**错误的成因与改法**（迁移侧已能点名 `FOREIGN`）—— 现在「同名对象不是基表」
  的诊断一律带原样类型（`类型 VIEW` / `类型 FOREIGN` / `类型 VIRTUAL`），判据与清单
  都在 `store/object-kinds.ts` 一处（`nonBaseObjects` / `nonBaseObjectOf`）。
  回归：真 PG 一条（`queryObjectKinds` 保留 FOREIGN 行；`db tables` 点名「类型
  FOREIGN」且不报「声明有而库中无」）+ DuckDB 两条（`db tables` / `store init` 的
  warning 点名「类型 VIEW」）。
  故障注入两条各自翻红：清单加回类型过滤 → PG 那条红；类型标签退回「view 等」→
  PG 那条与 DuckDB 两条都红。
- **同步命令的库配置与凭证可能来自两份不同的配置修订**
  （2026-12-20 全项目复评 CodeRabbit recheck26 major）：`sync run` / `sync verify`
  此前分别读配置（一次给库定位、一次给凭证），两次读之间配置被改档就会**用 A 档的库
  配 B 档的凭证**。现在两侧共用**同一次**配置读取的结果（`LoadedConfig` 贯穿
  `resolveStoreConfig` 与 `resolveCredentialsUsingFile`）。回归：读次数守卫一条
  （`vi.mock('node:fs')` 数配置文件的 `readFileSync` 次数，断言恰好 1 次）；
  故障注入让凭证侧不共享 → 计数变 2 → 翻红。
- **缺表恢复提示建议删库**（2026-12-20 全项目复评 Codex recheck26 P3）：v10 的
  「两表都不在」错误此前建议「确认同步数据不要了才可删库重建」—— PG 的一个库里可能还有
  别的 schema 的业务表，照字面删库会越过故障所在的 schema。现在改为保留完整备份 +
  人工恢复旧表，并指向**另一个 `--db` 路径或另一个 schema** 重建，不再建议删原库。
- **PostgreSQL 多 schema 时迁移会打到别的 schema 的同名表**（2026-12-20 全项目复评
  Codex recheck25 P1）：PG 的未限定名按**整条 `search_path`** 解析，而本 CLI 的对象清单只查
  `current_schema()` —— `search_path = "qiyu,public"` 时，v10 重建迁移的
  `DROP TABLE "sync_gaps"` 会命中 public 里的同名表。**真 PG 16 容器实测复现**：本 CLI 自己的
  `sync_gaps` 被手工删过（版本停在 9）后重跑 `store init` → **用户自己的 `public.sync_gaps`
  被静默删除**、它的数据被拷进本 CLI 的 `sync_gaps`（伪装成缺口行）、`init` 仍报 `ok:true`
  （跨 schema 删表 + 静默成功）。三处修：① 打开连接时把会话 `search_path` 钉到
  `current_schema()` —— 未限定名只可能命中本 CLI 自己的对象（目录口径与解析口径从此同一个；
  CLI 的表本来就在这个 schema，未限定 CREATE 也建在这里）；② PG 的对象清单不再按
  `table_type IN ('BASE TABLE','VIEW')` 过滤 —— 外部表（`FOREIGN`）此前探针看不见，迁移会对它
  发 DROP TABLE（PG 报「is not a table」的困惑报错）；③ v10 迁移在「旧表与临时表都不在」时
  停手点名（继续跑会先建出空临时表再撞「表不存在」；MySQL 上 DDL 隐式提交 → 临时表留在库里
  → 下一次 init 把它改名成正式表 = **空表冒充有数据**）。
  回归：真 PG 容器三条（多 schema 场景下不删他库表且 init 如实报错；本 CLI 的表缺失时不得
  静默读另一个 schema 的同名表；同名外部表停手点名类型），schema 单测一条（两张表都不在
  → 零 DDL 停手）。故障注入逐条实测（2026-12-20 复评复核，如实记录哪条会红哪条不会红）：
  去掉 `search_path` 钉死 → **「未限定名不得落到别的 schema」那条翻红**，而**多 schema 迁移
  那条仍绿** —— v10 的「两表皆不在」停手先一步挡住了它（钉死在那条路径上是第二道防线，
  不是唯一一道）；恢复 PG 清单的 `table_type` 过滤 → **同名外部表那条翻红**；
  去掉 v10 停手分支 → **schema 单测翻红**。
- **同步任务层与引擎层的自动重试认执行标记**（2026-12-18 第四轮审计 P1）：`callPaced` 的远程
  限频重放与引擎 `isTransient` 的 `retryable` 判据此前不看 `mayHaveApplied` —— 会话导出
  （`export.session`，sync 域唯一危险端点）的 create 请求被服务端处理后返回限频或 14500 时，
  任务层与引擎层会各自再放一次（一次确认可能变成两次导出任务创建）。现在带
  `mayHaveApplied: true` 的失败在两层都不进自动重试（任务层仍写远程限频的冷却证据，但不等待、
  不重放）；回归测试钉住「只发一次请求且标记保留」（14009 与 14500，任务层、流水线、引擎三层）。
- **同步引擎补齐「一次确认 = 一次副作用」缺口**（2026-12-18 第四轮复评 recheck8 P1×4 + recheck9 + recheck10 + recheck11 × CR 复审）：
  ① 假空重试对「合法的空窗」重跑整段 fetch —— 危险端点任务（`sessions.export` 的 fetch 每次
  发起 `export.session` create）空窗会建出第二个服务端导出任务；判据从注册表 `dangerous` 派生
  （`taskHasDangerousEndpoint`），危险端点任务不做假空重试。② `callPaced` 在带标记的失败上仍
  尽力写冷却行，但 `penalize` 的事务失败（`store_locked`/退役）会顶掉带标记的原始失败并把引擎
  引向整窗重放 —— 改为失败隔离：写不进冷却就丢证据、原样抛出带标记的失败。③ sync gap 消费
  丢执行标记 —— `sync run` 的 `gaps[]` 增加 `may_have_applied: true`（仅 true 时出现；缺席 =
  与执行无关），`detail` 文本同时写入同句提示（`sync_gaps` 无此列，`sync status` 按文本判）。
  ④ 补记缺口时实例退役的包装（`storeGapOrPrimary`）与 `thrownToExit` 都丢掉 `mayHaveApplied`
  —— 包装原样带走标记，`thrownToExit` 透传为信封的 `error.may_have_applied`。
  ⑤ recheck9 P1：主失败带执行标记时，**非退役**的 Store 次生失败仍会顶掉标记 —— 补记缺口的
  事务持续撞锁（`store_locked` 重试耗尽）或在 `finally` 清写者锁时持续撞锁，上抛的是无标记的
  Store 错误，`return` 的 `gaps[].may_have_applied` 或带标记的主失败整个消失，hint 还只剩
  「等锁释放后重试」。现在次生失败照旧上抛（`kind` 与诊断文案不改写），但顶层带走
  `mayHaveApplied`，message 合并主失败/缺口原文与次生失败原文，hint 追加同句恢复提示
  （`markedSecondaryFailure` / `releaseLockPreservingMarker`，windowed/snapshot/rotated
  三处清锁统一走后者）。⑥ 危险端点判据的推导原先按
  `gateEndpoints ?? [endpoint ?? id]` 二选一 —— 任务声明了 `gateEndpoints` 却没把危险端点写进
  去时会整段忽略 `endpoint`；改为取并集（`taskEndpointIds`）。⑦ recheck10 P1/CR major ①：
  rotated 的批次级清锁只查**本 plan** 的 gaps —— A 任务的清锁失败顶掉整批结果时，B 任务
  已记入的标记缺口照样丢；改为按整批取证据（`markedEvidence`）。⑧ recheck10 CR major ②：
  早先窗已记下标记缺口、随后主流程又抛别的无标记错误（后续窗撞锁重试耗尽、gapHint 落库
  失败）而清锁成功时，标记仍会随结果一起消失 —— catch 级 `carryRecordedMark` 把已记录的
  证据并进后来的错误（分类仍是后来的错误）。⑨ recheck10 P1：命令层 `sync run` 在结果已
  产出之后的两处读库失败（后续任务抛错、汇总阶段逐任务读水位）同样会顶掉已完成结果里的
  `gaps[].may_have_applied` —— 经引擎导出的同一实现点 `carryMarkedGapInto` 合入顶层。
  包装只留一份同句提示（缺口 detail 尾部的 `GAP_MAYBE_APPLIED_NOTE` 先剥掉，不叠两套话）。
  ⑩ recheck11 CR major：只取第一条标记缺口、且不带窗口边界 —— 两个窗各自记下一条标记缺口
  时，替换错误只报一条，恢复者不知道该按哪个区间去只读核对；改为聚合**全部**标记缺口，
  每条带 taskId、上海 ISO 区间两端（与 `sync run` 输出 `gaps[].range` 同形）与诊断
  （`markedEvidence` / `evidenceText`）；正文最多列 5 条，超出如实报剩余条数并指回
  同一次库选择的 sync status（`syncStatusCommand`：带本次 `--db`/`--profile`/`--backend`，
  裸命令会去读默认库、查不到这些缺口；含密码连接串按占位符 + 替换契约渲染）的 gaps
  （`sync_gaps` 的 detail 已带同句提示）。⑪ recheck11 CR major：后来的错误**自己已带标记**
  （后一窗的补记缺口失败，正文只描述那一次请求）时原样返回，早先窗已记入的证据整段丢失；
  改为把独立证据并入正文（`mergeRecordedEvidence`，分类/cause 沿用后来的错误）。
  ⑫ recheck11 CR minor：rotated 批次清锁的 `for` 循环遇第一个失败即中止，后面任务的锁
  留在库里（`sync status` 永远显示「有人在写」）；改为逐个尝试、全部 attempt 完再抛第一条。
  ⑬ recheck11 CR minor：hint 在嵌套包装（catch 合入过证据、finally 清锁又失败）时会把同句
  标准提示叠两遍，改为逐段去重只留一份（`markedHint`）。⑭ recheck11 CR minor：`errors.md`
  的 `store_locked` 例外句此前写成「上抛的仍是 `kind: store_locked`」并断言重跑「会把那次
  写请求再发一次」—— 包装的 `kind` 取的是**顶掉它的那个** Store 失败的归类（也可能是
  `internal` 等），重跑也只是**可能**再发；措辞按实况收敛，结构标记同步改锚。
  skill 正文契约 13→14：`errors.md` 的 `store_locked` 行补写该例外（覆盖补记缺口 / 清写者锁 /
  汇总读库三处顶掉路径）、重试总则的标记载体枚举由三者改四者（旧正文把 `store_locked`
  写成无条件「退避后重试」）。
- **`kb delete` 的确认指纹绑定凭证身份**（2026-12-19 全项目复评 Codex recheck14 P1）：
  `snapshot_hash` 的输入原先只有 `robotId`、`profileLabel` 与条目内容 —— 确认（preview）与
  `--yes` 重跑之间换掉环境凭证（`QIYU_APP_KEY`/`QIYU_APP_SECRET`）但档位标签不变时，
  另一租户的同 robotId + 同内容会重算出**同一个 hash**，人工确认过的删除于是发往另一租户。
  此前只靠图例/hint/SKILL 的「不要切换凭证」禁令（v5 的决定），确认机制自身不设防。
  现在 hash 输入追加 `credId = credentialIdentityOf(appKey)`（域分隔 sha256，只进指纹，
  不回显也不落盘 appKey 原文）：**appKey（凭证身份）或档位标签任一变了**就 hash 失配
  → 退出 4 重新确认（零写），失配文案点名「凭证身份」这一成因并提示回到与预览同一套凭证；
  在环境凭证与文件凭证之间切换来源时只有 appKey 或标签因此不同才失配（同一 appKey +
  同一标签 = 同一租户 → 确认继续有效）。只换 appSecret 不换 appKey 仍视为同一应用
  （身份不变，不触发重新确认）。图例、delete hint、
  `kb --help`、README、`SKILL.md` ③、`errors.md` 与 spec §4.6 同步改写；skill 正文契约 14→15
  （旧 CLI 不绑定凭证，新正文承诺「换凭证会被拒」在它身上不成立）。
  复评收口（recheck15：CodeRabbit minor + Codex P2 两路一致）：正文原先把「在环境凭证与文件
  凭证之间切换来源」写成**必然**失配，实际绑定的是 appKey 与档位标签 —— 两边同一 appKey +
  同一标签（同一租户）时旧确认继续有效。文案统一限定为「appKey 或档位标签任一变了才失配」，
  并加同 appKey 的 env↔file 回归用例（旧 hash 仍放行、写请求照常发出）。复评再收口（recheck16 P3）：实现注释与结构标记名称同步限定，不再留「换来源即失配」的旧表述。
- **含密码连接串的占位符替换契约同时覆盖 MySQL**（2026-12-19 第五轮复评 Codex recheck12 P2）：
  `DB_ARG_REPLACE_NOTE` 原文写「真实的 PostgreSQL 连接串」，但 `redactConnString` /
  `storeLocationOf` 对 `mysql://` 同样产出 `<连接串>` 占位符 —— MySQL 用户按契约替换会得到
  跑不通的 URI 形态（`mysql 后端的连接串必须以 mysql:// 开头`）。契约文案改为「真实的数据库
  连接串（`postgres://` 或 `mysql://` 开头）」；`sync run` 缺口截断指路的回归用例同时覆盖
  PostgreSQL 与 MySQL 两种连接串，并钉住旧文案不得复现。
- **README 补齐「写入非 default 档 + 定时同步」的可复制路径**（2026-12-18 第四轮审计 P2）：
  `sync install --profile <档>` 显式固定档位（写进调度命令），并写明环境凭证不写进
  plist/unit、launchd 不继承交互 shell 变量，且环境凭证与 `--profile`/`QIYU_PROFILE` 并用是
  用法错误（退出码 2）—— 固定档位的调度任务只能用配置文件凭证；
  契约 13 的结构标记补上 SKILL.md 知识库写族与工单写族两个载体（此前只锚 errors.md，
  删掉 SKILL.md 的标签纪律仍全绿）。
- **危险接口的执行不确定性标记收口为「危险且可重试」判据**（2026-12-17/18 双路审计）：
  写操作发出的请求失败后是否可能已执行，由机器可读的 `error.may_have_applied: true` 回答
  （协议是二值的：字段缺席 = 与请求执行无关）。覆盖**请求发出后**的可重试失败：网络故障、body 读取
  失败、HTML/Spring 各载体的 5xx（实测子集 500/502/503/504）与限流类（429 可能由网关在转发后合成，
  **不再承诺「一定未执行」**；业务限频码如 14009 经 classify 归 `rate_limit` 的同样带标记）、
  以及 `kind: internal` 的 14500（服务端处理中失败）。不可重试的分类（param/
  auth 等执行前拒绝）不带标记。危险 JSON 限流与业务错误出口的 `message`/`code` 均过凭证
  脱敏（40 位 checksum 签名与非 hex 凭证值此前可从 `code` 字段泄漏）；工单写族的失败信封
  补 `error.endpoint`（与 kb 写族一致，复核指引可按它选只读命令）。skill 正文契约 12→13。
  类型注释与 errors.md/SKILL 的标记范围与此对齐（2026-12-18 第三轮审计 P2：此前只写「四条网络
  出口」/「429」，把业务限频码等 rate_limit 载体说小了）。
- **环境凭证与档位信号并用的组合改判用法错误**（2026-12-17 审计）：`QIYU_APP_KEY`/
  `QIYU_APP_SECRET` 与 `--profile` 或 `QIYU_PROFILE` 同时给出时，两个信号可能指向不同
  租户，命令以退出码 2 拒绝并给出二选一的 hint（此前 `QIYU_PROFILE` 这一载体静默分叉：
  库路径按它、凭证按环境变量）。纯空白的环境变量仍按「点名空白变量」的缺凭证报错归因，
  不误指档位信号。
- **知识库写族快照落盘失败有了专用错误 kind**（2026-12-17）：`snapshot_write_failed`
  并入 `ERROR_KINDS` 闭集（写前快照写不进去即拒发，不再与其它内部错误混类）。
- **README 与各命令 help 的写族上限/空载荷文案对齐**（2026-12-18 复审）：`kb edit-nosim`
  的 20 项答案上限标为「本 CLI 保守上限」（该接口无此项文档限）、`kb channel-answer` 标
  「文档限」；`kb common`/`associate` 的空载荷说明统一为 `data 缺失、null、空对象或空数组`；
  `meta.warnings` 全局说明与查询命令族的「恒含 warnings（可为空数组）」对齐。

- **`session messages` 的 `userId` 与 `get` 同口径**（2026-12-15 全面评审）：号码形态打码、
  非号码原样——同名字段两条命令两种策略会让 `get` 打码的值经 `messages` 原样读回；
  `customFiled` 的行形态漂移（标量/null/数组行）改为进 `mask_warnings`，不再静默透出。
- **`session queue` 的配置层错误与恢复 hint 不再回显取值**（2026-12-15 全面评审）：未知
  profile/后端、空白路径等配置错误按固定文案重渲（`qiyu store status` 自查具体坏键）；
  `resolveRef` 在会话族的 `inputEcho:false` 路径下也不再嵌 `--db`/档名取值。
- **`session queue` 的 `resolved` 图例补归属恒含句**（2026-12-15 全面评审）：两个档可以显式
  配置同一个 `store.path`，触发式披露判不出来——图例恒含「不承诺与本次请求同租户」。
- **会话族恢复 hint 的「沿用本次选择」说法修正**（2026-12-15 复审）：裸 `qiyu sync run` /
  `qiyu sync status` / `qiyu store status` 在新进程里只按自己的 argv 与环境/配置重解析，
  选择来自本次 flag 时照抄会落到默认库；hint 改为如实要求「把本次用到的
  --db/--profile/--backend 一并带上」（仍零取值回显，只点名 flag 名）；配置错误的
  诊断 hint 进一步要求**疑似出错的旗标先修好或去掉**——原样带给 `qiyu store status`
  只会复现同一错误。

- **`session queue` 静默吞掉配置权限告警**（2026-12-11 自查）：失败捕获区在组名解析**成功**时
  仍丢弃区内 stderr 诊断，导致 644 配置的「建议 chmod 600」告警丢失；现在区内缓冲、成功补发，
  失败路径维持静默（避免同一次调用两套说法）。
- **工单写族的 `--profile` 选档与读族对齐**（`933e21f`）：凭证与本地库按同一档解析；
  `--profile` 空档名、以及环境凭证与档名并列时前置拒发（此前写族的凭证按环境/默认档、
  库按 `--profile`，两个来源会指向不同租户）。

- **会话导出的下载与解压加字节上限**（2026-12-19 全项目复评 Codex recheck14 P2）：
  `downloadZip` 原先无条件 `res.arrayBuffer()` 把整包读进内存，`inflateRaw` 把解压结果全部
  累积后再分配一块完整缓冲 —— 签名 URL 指向异常大的对象、或归档是高压缩比（zip 炸弹）时
  进程被 OOM 杀掉，被杀的一刻本轮结果、`may_have_applied` 标记与 gap 全都不会产出，
  写锁只能等进程退出后由 takeover 清掉。现在两处都按字节封顶（下载 256 MiB、
  解压输出 1 GiB；量级依据：实测 1 天窗 `session.txt` 解压后 83.4 MB / 4687 会话，
  窗口上限 6 天）：下载按流式累计计数（`content-length` 只当快速失败，可能缺失或虚报），
  超限即取消连接；解压按块累计，超限即停。两条错误都点名阶段、上限与已收/已解字节，
  并给出「用 `--since`/`--until` 缩小窗口」的可执行动作 —— 同窗重跑只会拿到同样大的包。
  **注**：这是防跑飞的近似护栏，不是容量保证（与查询侧 `MAX_RESULT_BYTES` 同口径）。
  复评收口（recheck15 两路一致）：`content-length` 声明超限的快速失败分支原先只抛错不取消
  body（undici 要求 consume 或 cancel 才能可靠释放连接），现在该分支也取消；回归断言从
  「没开始读 body」改成「底层流的 cancel 回调真的被调用」（旧断言把「不读」当成「已释放」）。
  错误措辞同时改为「本窗**业务数据**未落库（水位不推进，缺口照常记入）」—— 引擎仍会写
  pending/写者锁与 `fetch_failed` gap，不能写成什么都没写。

- **会话导出尾部标记行必须是唯一且最后一个非空行**（2026-12-19 全项目复评 Codex recheck22 P2）：
  `parseJsonl` 此前对每一行都试尾部标记、遇到就覆盖 `fixture` 并继续收行 —— 包里末尾再放一个
  「覆盖请求窗口」的标记，标记之后追加的行就绕过窗口声明核对照常落库。现在看到标记后再出现任何
  非空行（JSON 或第二个标记）立即按形态漂移失败（只报行号与长度，不回显行原文）。
- **stdout 的 C1 控制字符等值转义**（2026-12-19 全项目复评 Codex recheck22 P2）：`JSON.stringify`
  不转义 U+007F–U+009F，`ok()` 又不净化 data —— `resolve` 成功输出把库内字段里的 `\u009b`
  （CSI）/`\u009d`（OSC）等原始字节写进 stdout（同命令歧义错误路径却已净化成 `·`）。现在
  `write()` 唯一 JSON 出口把 C1 转义成 `\uXXXX`：JSON 解析读回同一字符串（**不**改写数据值，
  透传载荷与库内原值仍原样可读），stdout 字节里不再出现原始 C1；覆盖全部命令的成功与错误信封
  （`fail()` 文本字段与 kb 成功 `meta.snapshot` 的 `·` 占位契约不变）。

- **轮转规划期与快照预检期的写者锁不得残留**（2026-12-19 全项目复评 Codex recheck23 P2）：
  ① `runRotated` 的「逐任务规划」循环原先在 `try` 之外，而盖写者锁发生在 `planRotation` 之内
  （`markPending` 与 pending 同一事务）—— A 规划成功并盖锁、B 规划失败时函数直接抛出，
  `finally` 的清章一次都不跑，A 的 `locked_by` 永久留在库里，`sync status` 于是永远显示
  「有人在写」（把水位伪装成正在写）。现在规划循环移进 `try`，清章对象是**拿到计划的任务**
  （规划失败的任务本轮没盖过锁，清它只会写到别人的行上）。② 快照的本地限频预检原先
  「盖章 → 原地清章」：清章事务一旦失败（撞锁耗尽/实例退役），锁同样留在库里 —— 而这一轮
  本来就没有写者动作。现在该路径只写 pending、不盖章，终态与原先逐字相同。
  回归用例在真 DuckDB 库上造出这两种中断态（轮转规划失败、预检后事务失败）并断言
  `sync_state.locked_by` 为空。
- **机器人编号（robotId）越过安全整数边界会被静默改写**（2026-12-19 全项目复评 Codex recheck23 P2）：
  同一个「十进制 id 能否精确表示」的判据此前散在四处各写一份：配置 `profiles.<name>.robots`
  的键只查 `/^\d+$/`（放行 `0` 与 `9007199254740993`）、`store.options.knowledgeRobotIds`
  只查 `Number.isInteger`（`Number.isInteger(9007199254740992)` 为真）、`knowledge_items.robot_id`
  是 VARCHAR 列却直接 `Number(rid)`、`auth whoami` 把配置键再 `Number()` 一次回显 ——
  `Number('9007199254740993')` 舍入成 `9007199254740992`，于是 whoami 给 Agent 的确认值是
  另一个机器人的编号，`getCategoryTree` 的请求也发往了另一个机器人（按 robotId 隔离，
  拿回的是那个机器人的类目树）。现在判据收敛到**唯一实现点** `core/ids.ts` 的 `judgeId`
  （十进制书写 + 可精确表示 + 正数，三种成因分开点名），配置解析 / `knowledgeRobotIds` /
  `knowledge_items.robot_id` / `parsePositiveInt` / `parseNonNegativeInt` 共用；越界的编号一律
  **拒绝并点名成因**（配置键不合法 → 整份配置读取失败并在 `whoami` 的 warnings 里点名；
  注入面不合法 → 退出码 2 的用法错误；库里的 `robot_id` 不合法 → 零请求的 usage 拒绝），
  绝不发送舍入后的目标。README、`src/skill/qiyu/setup.md`、设计稿 §11.3 与 whoami 的
  `field_notes.robots` 同步改写（「未校验有效性」仍指 robotId 是否有效/是否属于本租户）。
  skill 正文契约 15→16（旧 CLI 放行越界编号，新正文承诺「会被拒绝」在它身上不成立）。
- **MySQL 上被中断的 v10 重建迁移现在能非破坏性恢复**（2026-12-19 全项目复评 Codex recheck23 P2）：
  MySQL 的 DDL 是**隐式提交**的，而 `store init` 把每个迁移包在事务里 —— v10 重建 `sync_gaps`
  （建临时表 → 拷数据 → 删旧表 → 改名）被中途杀掉时，前面的 DDL 已经落库、回滚不回来；
  `schema_version` 又是迁移跑完才写，于是下一次 `init` 重放 v10 时只看到残留的
  `sync_gaps_v10`，要么撞「表已存在」失败，要么把数据拷进残留表。README 此前只能写
  「删掉该库重新 `store init`」（丢光同步数据）。现在迁移正文先问「当前处在哪一步」
  （`MigrationExec.tablePresence`，判据见 `store/object-kinds.ts` 的 `tablePresenceOf`）：旧表还在 →
  残留的临时表丢弃重做；旧表已删、**数据只在临时表** → 直接改名收尾（重做会丢数据，拷不出第二份）。
  真 DuckDB 库上的两个中断形态都有回归用例（数据一条不少、无重复行、临时表不残留）；
  MySQL 的同一组形态由 CI 的 `mysql:8.4` 集成用例覆盖（2026-12-19 本机真容器复验通过）。
- **迁移自恢复的存在判据统一到「基表 + ASCII 大小写 + 各后端口径」**（2026-12-19 全项目复评
  Codex recheck24 P2）：v10 重建迁移问「这张表现在在不在」时，四个后端此前各写一份元数据
  查询 —— DuckDB 数 `information_schema.tables` 的行数、PG 按 `table_name = ?` 精确比对、
  MySQL 用 SQL 的 `LOWER(table_name) = LOWER(?)`（那是 Unicode 折叠）、SQLite 只认
  `type = 'table'`：口径各不相同，且**都把同名 view 当成「这张表在」**。迁移随后对 view
  发 DROP/RENAME，只会得到「对象类型不对」的困惑报错（PG 的精确比对还漏掉大小写变体）。
  现在判据收敛到唯一实现点 `store/object-kinds.ts` 的 `tablePresenceOf`：只认基表
  （view/virtual/shadow 一律不算）、名字只折叠 ASCII A–Z，并按各后端的标识符口径区分
  大小写变体 —— DuckDB/SQLite 的带引号标识符大小写不敏感（变体就是同一个对象，按基表
  判定）；PG 与 MySQL（`lower_case_table_names=0`，运行时读该变量）按精确拼写比较，
  变体名既不是迁移要动的对象、也不能报成「不存在」，一律报「大小写冲突」并点名实际拼写。
  检测到同名 view 或大小写冲突时，迁移**在任何 DDL 之前**停手，给出备份/换 `--db` 路径
  的动作，而不是把对象类型错误包装成「自恢复失败」。
  回归用例：真 DuckDB 库上的同名 view（停手点名、旧数据不动、版本不推进）与大小写变体
  残留表（仍按残留丢弃重建，不误报冲突）；PG/MySQL 真容器上的同名 view 与大小写变体。

## [0.7.3] - 2026-12-07

### 修复

- DuckDB 写者撞锁的 hint 改为**直接给出持库进程**（`持库进程：<可执行文件> (PID n)`，
  从锁报文解析，POSIX/Windows 同形；多持有者逐条列出，超长按记录边界截断并标明未显示数量）。
  解析不出（报文带撞锁标记、但无完整持有者记录）时才按平台兜底（POSIX `lsof`、Windows
  资源监视器「关联的句柄」）；Restart Manager 查不到持有者的报文不含撞锁标记，仍按原样
  透出（fail-closed）。此前文案写死 `lsof`，而 0.7.2 起 Windows 撞锁也走这条出口——
  Windows 没有 `lsof`，hint 是死路。
- Windows 上「打开库失败」的权限成因现在能识别：真机实测文件拒读/只读属性/目录拒读
  三变体统一为 `Cannot open file "<路径>": 拒绝访问。`（en-US 为 `Access is denied.`），
  `classifyOpenFailure` 并列锚定这两种语言形态 → 给出权限检查建议；其余语言仍走通用
  兜底（不劣化）。共享冲突（RM 查不到持有者）的短语不同，不会被误归为权限。

### 发布注（0.7.3）

- 提交链：`217c399`（写者撞锁 hint 持库进程解析）→ `09642e3`（Windows 权限成因识别 +
  Windows CI 撞锁覆盖）→ `a8a24eb`（release）；签名 tag `v0.7.3`（ED25519 验签通过，双远端）。
- CI run 47779143172 四 job 全绿（Node 20.12/22/24 + Windows；Windows job 首次在 CI
  上跑撞锁用例）。
- npm latest=0.7.3：shasum `1683b256a15015a78636587420a77282249b0293`，271 文件 819.9 kB（解包 2.6 MB），registry 约
  70s 生效；GitHub Release `v0.7.3` 已发布。
- registry 沙箱冒烟：version 0.7.3 / 契约 9、duckdb init 25 表、schema_version=10、
  空库 query 正常、skill check 0；**已发布包的真实撞锁实检**：另起进程持库后跑
  `store init`，`kind=store_locked` 且 hint 含 `持库进程：<node> (PID n)`。
- 评审：CodeRabbit 两轮（增量 0 findings，全 6 文件）；Codex 两路（hint 修复三轮 +
  增量复审 CLEAN；本版增量 CLEAN，P0–P3 全零）。

## [0.7.2] - 2026-12-07

> 发布注（2026-12-07 实测）：签名 tag `v0.7.2` → `4f6c442`（ED25519 验签通过，
> 双远端）；npm latest=0.7.2（granular token 发布；shasum
> `62ce96ccb5e82a872629094588441dddd456da27`，271 文件，819.9 kB，解包
> 2,596,834 字节；registry 生效约 130s）；GitHub Release `v0.7.2` 已发布；CI
> run 47737547757 四 job 全绿（Node 20.12/22/24 + Windows）；registry 沙箱冒烟：
> `--version`=0.7.2（契约 9）、duckdb + mysql 双后端 init 各 25 表、
> status schema_version=10、空库 query 正常、口令零泄漏、`skill check` 0 违规。
> 本地全量 4 分片 3450 通过；typecheck 0。评审：CodeRabbit 3 轮（末轮 `--fresh`
> 0 条）+ Codex 独立评审（自行复现 GC 链与钉住对照）终审 CLEAN。

### 修复

- Windows 上 DuckDB 撞锁的识别补齐（`isLockError` 增加 Windows 报文形态，2026-12-07
  真机抓取）：Windows 没有 fcntl 记录锁，第二个进程在 `CreateFileW` 即失败，报文体为
  `IO Error: Cannot open file "<路径>": <本地化 strerror>` + DuckDB 追加的固定英文段
  `File is already open in <exe> (PID n)`。此前判据只锚 macOS/Linux 形态，Windows 上
  只读命令撞锁**不会**按 `readOnlyRetryMs` 退避、读写命令也**不**归 `store_locked`。
  现按句首模板 + 英文持有者段识别（不锚本地化 strerror；Restart Manager 查不到持有者
  的形态与权限/路径类失败不可区分，保持不识别）。
- 测试：跨进程锁夹具的 holder 子进程把 DuckDB 实例钉在 `globalThis`（2026-12-06 定位的
  CI flake 根因：ESM 入口模块顶层 `const` 可被全量 GC 回收，napi 终结器关库、文件锁随
  fd 释放——进程活着、锁没了）；新增强制 GC 回归用例覆盖只读/读写两条 holder 脚本。

## [0.7.1] - 2026-12-06

> 发布注（2026-12-06 实测）：签名 tag `v0.7.1` → `d8fcbaa`（ED25519 验签通过，
> 双远端）；npm latest=0.7.1（shasum `df3a47a31f47bca9b0f03f37697fc774a92c3890`，
> 271 文件，解包 2,595,532 字节）；GitHub Release `v0.7.1`；CI（Node 20.12/22/24 +
> Windows，含 mysql:8.4 service）全绿；registry 沙箱冒烟：`--version`=0.7.1（契约 9）、
> duckdb + mysql 双后端 init 各 25 表、status schema_version=10、空库 query 正常、
> 口令零泄漏、`skill check` 0 违规。评审：CodeRabbit 9 轮（末三轮 0 条）+ Codex
> 独立评审 5 轮，终审 P0/P1/P2 清零。

### 修复

- PostgreSQL 店补齐「事务回调里未 `await` 的写操作」守卫（与 MySQL 店同契约）：
  回调返回时仍有在途写 → 拒绝提交并回滚；事务收尾置令牌 `ended`，迟到批次在批间
  检查处被拒，不会越过事务边界以自动提交落库。SQLite 店为同步驱动，天然无此竞态
  （代码注释已说明）。
- 同一守卫覆盖事务回调里的 **Store 公共入口**（`s.upsert` / `s.delete` / `s.query`），
  不再只认 `tx.*` 视图；在途计数按事务令牌分账，跨事务不串账。
- 公共写入口交回可安全丢弃的 Promise：调用方 fire-and-forget 时不会因
  `unhandledRejection` 把进程带走，awaited 调用方仍收到原拒绝；同步参数判据抛错
  统一转为 rejected Promise。
- 事务收尾窗口封口：在途检查通过后、`COMMIT` 发出前即置令牌 `ended`，且公共入口
  在进入事务分支前先查该标记 —— 延迟续体（定时器/微任务）在 `COMMIT` 待定或
  `ROLLBACK` 进行期间发起的语句一律被拒，不会排在收尾语句之后按自动提交单独落库。
- DuckDB 读沙箱把 `threads` 封顶 4（默认值等于机器核数）：12.7 万会话整月
  `query --custom-field` 在 8+ 线程下会撞穿 1GB 内存上限（真数据实测 OOM），封顶后
  同一查询本机 60–80s 跑完且与分周求和逐项一致（127,458 会话/15 类型，0 差异）；
  自检新增 threads ≤ 4 的 fail-closed 校验。

## [0.7.0] - 2026-12-05

> 发布注（2026-12-06 回写，实测值）：签名 tag `v0.7.0` → `8e487ab`（ED25519 验签通过，
> 双远端）；npm latest=0.7.0（shasum `5663d91093e9857859043006529547505acb03cb`，271
> 文件，解包 2,582,742 字节）；GitHub Release `v0.7.0`；CI（Node 20.12/22/24 + Windows，
> 含 mysql:8.4 service）全绿；registry 沙箱冒烟：`--version`=0.7.0（契约 9）、duckdb 与
> mysql 双后端 init 各 25 表、mysql status schema_version=10、空库 query 正常、
> 口令零泄漏、`skill check` 0 违规。评审：CodeRabbit 一轮（13 条）+ Codex 独立评审
> 三轮（5 P1 + 5 P2 → 两条残余 → PG 反向回归），四轮复评最终 CLEAN。

### 新增

- **MySQL 后端**（`--backend mysql` / `QIYU_STORE_BACKEND=mysql` / 配置 `store.backend`）：
  写路径（`store init/status`、`sync` 全族）与读路径（`query` / `db` / `stats` / `resolve`
  与 ticket 名字解析）全命令面。连接串 `mysql://user:pass@host:3306/db`；要求
  **MySQL ≥ 8.0.19**（读路径依赖 `JSON_TABLE` 与 `INSERT … AS new`）。写者排他走连接级
  命名锁 `GET_LOCK('qiyu:<库名>')`（第二个写者立即 `store_locked`，连接断开随服务端释放）；
  读沙箱在 `START TRANSACTION READ ONLY` 内执行、服务端 `MAX_EXECUTION_TIME` 超时后可继续用。
  方言层新增 MySQL 分支：时间键 `CAST(… AS DATETIME(6))` 在会话 UTC 下归一 Z/±偏移、
  epoch-ms 严格正则守卫、日分桶纯算术（`CONVERT_TZ` 对 1970 前值实测不可靠，弃用）；
  custom-field 走 `JSON_TABLE` + DISTINCT 子查询 + `GROUP_CONCAT(DISTINCT JSON_QUOTE(…))`
  （`JSON_ARRAYAGG` 会把 NULL 编进数组——真库整月实测 637KB 全 null；`GROUP_CONCAT` 原生
  跳过 NULL，整月实测 94s）。`stats fields` 的观测/形态 SQL 补 MySQL 支（键名经 `JSON_QUOTE` 拼成员段，
  `a"b`/`x\y` 等特殊键实测可取）。skill 契约 8 → 9。
- CI 增加 `mysql:8.4` service 跑集成批；`QIYU_TEST_MYSQL_URL` 开关，未设置时该批 skip 并注明。

### 修复

- MySQL 后端的评审修正（CodeRabbit 2026-12-05 一轮，逐条实测核实后修复）：
  - 只读沙箱拒绝 MySQL 可执行注释 `/*! … */`：其内容会被服务端按 SQL 执行——此前
    `SELECT … /*! INTO OUTFILE … */` 能躲过 INTO 判据，语句尾部的可执行注释还会被
    重写逻辑剥掉、静默改变语义。
  - 会话建立时剥离 `NO_BACKSLASH_ESCAPES`：该模式开着会让方言正则字面量语义翻转
    （分数秒时间值被静默排除），驱动的值转义也会失真（写者连接一并修正）。
  - 建表钉死 `utf8mb4_0900_bin`：库默认排序规则多为大小写不敏感，`A`/`a` 在唯一键上
    相等会让 `ON DUPLICATE KEY UPDATE` 静默合并两条业务行。
  - 无冒号时区偏移（`+0800`）先归一再 `CAST`（MySQL 对前者直接给 NULL，该形态的行
    此前会被时间过滤静默排除）。
  - `store.query()` 拒绝原始事务控制语句（BEGIN/COMMIT/ROLLBACK/START TRANSACTION，
    含前导注释形态）——托管事务回调里的 `COMMIT` 会把写入提前提交且回滚撤不回。
    PostgreSQL 与 SQLite 店补上同一道闸门（`src/store/tx-control.ts` 唯一实现点；
    better-sqlite3 对 COMMIT 的 `readonly` 实测为 true，原判据挡不住）。
  - 事务回调里未 `await` 的写操作会使提交被拒绝并回滚（迟到批次按令牌拒绝下发，
    不再越过事务边界以自动提交落库）。
  - 连接串显式写了 `?allowPublicKeyRetrieval=…` 时不再被 CLI 的默认值覆盖
    （对象选项优先于 URI 参数，实测确认后按「用户写过以用户为准」处理）。
  - 删除 read-path-parity 里一段从未被引用的模块级 MySQL 辅助函数副本。
- MySQL 后端第二轮评审修正（Codex 2026-12-06 独立报告，逐条实测核实后修复）：
  - `store init` 的文件前置检查此前只按 `isPostgresUri` 跳过——MySQL URI 会进入
    `mkdirSync(dirname(URI))`，在当前工作目录建出名字含**明文密码**的 `mysql:` 目录
    （集成测试实测复现）。判据改为 `isSqlUri`（新增 scheme 只改 db-uri.ts 一处），
    新增「空 cwd 下 init 后目录为空」回归。
  - 只读沙箱拒绝会改写执行预算/会话语义的优化器提示（`SET_VAR(…)`、
    `MAX_EXECUTION_TIME(…)`）：实测 `SET_VAR(max_execution_time=0)` 让 SLEEP 跑满、
    会话超时失效（8.0.19 探针）。`SET_VAR(sql_mode=…)` 还能翻转 ANSI_QUOTES 语义。
  - 查询参数口令脱敏扩到 mysql2 的认证因子键：`password1/2/3`、`passwordSha1`
    （实测 SEKRET 探针确认 password2/password3/passwordSha1 会被驱动读入），
    按「以 password 开头或 sslpassword」默认拒绝。
  - custom-field 聚合：显式 JSON null 的 description 此前经 CAST 变成字符串
    `"null"` 混入 descriptions——现按 `JSON_TYPE='NULL'` 映射回 SQL NULL；
    GROUP_CONCAT 截断恰落在元素边界时此前会静默少元素——现按「JSON 元素数 ==
    DISTINCT 非空描述数」校验，不等则让服务端报无效 JSON（响亮失败）。
  - read-path-parity 的 MySQL 臂拆成独立 describe：不再被 better-sqlite3 的
    Node 22 门槛遮蔽（CI 的 Node 20 job 也真跑），也不受前置臂断言失败短路。
  - 设计稿 D7 的 PK 宽度与实现对齐（VARCHAR(191)，utf8mb4 下标索引前缀限制内）。
- 复评追加修正（Codex 2026-12-06 第二轮 scoped re-review，两条 P1）：
  - 共享事务闸门的块注释改按 **MySQL 非嵌套语义**扫描（第一个 `*/` 结束）：
    `/* a /* b */ COMMIT` 的 COMMIT 会被 MySQL 执行（实测 `SELECT 1 /* outer /*
    inner */ + 41` → 42），旧实现按 PG 嵌套语义跳过、漏判为注释内容——Store 事务里
    执行它会提前提交且回滚撤不回（真实复现）。代价是 PG 上「嵌套注释包住全文」的
    怪写法会被过拒，属安全方向的误杀。
  - custom-field 截断哨兵的 d_count 改用 `COUNT(DISTINCT JSON_QUOTE(t.d))` 与
    GROUP_CONCAT 同一 binary 判据：`COUNT(DISTINCT t.d)` 走连接 ci 排序规则会把
    仅大小写不同的合法 description（x/X）合成一个、被哨兵误报成截断（实测复现）。
- 复评三追加（Codex 2026-12-06 第三轮：同一修复在 PG 侧的反向回归）：
  - 事务闸门的块注释嵌套语义按**方言分开**：MySQL/SQLite 不嵌套（第一个 `*/`
    结束）、PostgreSQL 可嵌套。上一轮统一成非嵌套后，PG 的合法形态
    `/* a /* b */ */ COMMIT` 会留下一段 `*/ COMMIT` 匹配不上、闸门放行
    （真实 PG 容器执行成功，复评实测）——`rawTxControlAtStart` 现要求显式传
    方言，三家店的调用点各自传入；PG 与 MySQL 各有真实回归钉。

- `queryObjectKinds` 在 postgres 后端误用了 DuckDB 的 `table_schema='main'` 目录 SQL
  （C2-mysql 工作期间发现的既有缺陷：PG 上的非基表漂移告警从未触发过）。现按后端选择
  目录 SQL（`current_schema()` / `DATABASE()`）。
- `sync coverage` 的读沙箱预算 30s → 300s：真 MySQL 库（12.7 万会话）整月日分桶实测
  89s（慢盘容器环境），默认 30s 会把合法的大月统计误报为 `query_timeout`。

### 测试

- 新增 `tests/store/mysql-config.test.ts`：URI 判定与双处脱敏、版本下限、DDL 类型映射、
  upsert 两种形态（no-op / `AS new`）、值归一、沙箱词法矩阵（转义/注释/OUTFILE/EXPLAIN
  ANALYZE/多语句）、方言 SQL 形态。
- 新增 `tests/store/mysql-integration.test.ts`（真 MySQL 8.4，`QIYU_TEST_MYSQL_URL`）：
  init/status/db tables、upsert 收敛与事务原子、他人库指纹、沙箱拒绝集与超时后连接可继续、
  空库上的 coverage/query 端到端、custom-field 聚合回归钉（无 description 的会话仍计
  会话数、descriptions 无 NULL、对象形态被挡、DISTINCT 去重）。
- `tests/parity/read-path-parity.test.ts` 扩为四方（duckdb / sqlite / postgres / mysql，
  后两者按环境变量开关）；能力闸门测试改为四后端全放行 + 闭集外拒绝。

## [0.6.0] - 2026-12-04

> 2026-12-04 发布：tag `v0.6.0`（指向 main `c9f806d`，ED25519 签名验证通过，双远端）
> + npm publish（shasum `93c22760d98d9253697a244ac0cb58bdfd1935ba`，latest=0.6.0）
> + GitHub Release；registry 沙箱安装实测：`--version` = 0.6.0（契约 8）、
> `skill check` 退出 0（0 violations）、`store init` 建出 25 张表；新命令冒烟：空库上
> `sync coverage --table sessions --month 2026-10` 退出 0 且 complete=false（days_total=31、
> days_covered=0）、`query --custom-field` 退出 0 且 0 行附可操作 warning。
> 验证：Linux（CI 同平台，独立 postgres:16 容器）PG 集成 5 文件 16 用例全绿 +
> 全量四片 4/4（918 passed，176s）；macOS 四片 4/4；CI（Node 20.12/22/24 + Windows）
> 全绿；typecheck / build / check-pack（267 文件）/ skill check（契约 8）全过；
> CodeRabbit 一轮 + 独立 reviewer 一轮（23 条发现全部核实处置，含两项发布阻断 P1：
> coverage 在 SQLite 上不可用、spec 文档泄漏真实选项值——后者经 filter-branch 重写
> 未推送历史清除）。

### 新增

- **`--month YYYY-MM` 便捷入口**（`sync run` / `sync coverage` / `query --table` /
  `query --custom-field`）：上海自然月，等价于显式两端；与 `--since`/`--until` 及
  `sync run --full` 互斥。query 族的时间谓词是闭区间，右端回退 1ms 到本月最后一刻
  （详见「修复」第二条）。skill 契约版本 7 → 8。
- **`qiyu sync coverage --table <表> (--month | --since+--until)`**：本地覆盖自检
  （只读、零外呼）。期望的上海自然日 vs 表时间列实际覆盖 → `complete` /
  `days_total` / `days_covered` / `missing_dates`；`failed_windows` 是 `sync_gaps`
  与该区间相交的缺口（同区间同原因去重）。覆盖不完整**不改退出码**（按 `complete`
  分支）。只接受同时有 windowed 同步任务与时间列的表；区间必须完整给出。
- **`qiyu query --custom-field <字段名>`**：展开会话 `payload.customFiled` 里
  `name` 精确相等的项，按取值聚合会话数（`COUNT(DISTINCT session_id)`），label 由
  字段自带选项表（`description` 的 `[{"text":"CODE-LABEL"}]`）本地解析，输出
  `code` / `label` / `sessions` 三列，只有字段取值与计数（不含声明 PII 列；字段自身若是自由文本，其取值原样作为 code 输出）。三后端方言 SQL（DuckDB/SQLite
  `json_each`、PG `jsonb_array_elements`）带 JSON 形态守卫：坏 payload 行不炸整条
  查询。与 `--sql` / `--table` 三选一互斥；`--group-by` / `--no-mask` 不适用即 usage。
- README 新增「月报取数」配方（同步 / 覆盖自检 / 问题类型分布三件套与判读要点，
  含工单总量以 ITSM 为唯一口径的边界说明）。

### 修复

- **`query --table --month` 把次月 1 日的行算进本月**（`--month` 引入时自查发现）：
  `--month` 的右端是次月 1 日 0 点（半开），而 query 族的时间谓词是闭区间 `<=`，
  iso-day 列还会把边界取整为该自然日全天——10 月报表会包含 11-01 的日行，或
  `startTime` 恰在 11-01T00:00:00.000 的会话。`resolveMonthFlags` 增加
  `rightEnd: 'open' | 'closed'`：sync 族维持半开，query 族取本月最后一刻；
  `resolved_range` 回显 `…-31T23:59:59.999+08:00`。
- `sync run` 未知 flag 文案的逐字钉子同步纳入 `--month`。

### 测试

- `tests/core/month.test.ts`、`tests/commands/month-flags.test.ts`：解析边界
  （跨年/闰年/非法形态/年份越界/互斥）与命令面接线；新增次月 1 日行不计入本月的
  回归（iso-day 与 epoch-ms 两种时间列）。
- `tests/commands/sync-coverage.test.ts`：日分桶/半开区间/缺口相交与去重的纯函数
  用例 + DuckDB 端到端（缺失日期、complete、watermark 原样透传、参数错误先于 I/O）。
- `tests/query/custom-field.test.ts`：label 前缀解析与合并的纯函数用例 +
  DuckDB/SQLite 端到端（坏 JSON 行、字段名大小写、注入形态、互斥参数）。
- `tests/commands/query-postgres.test.ts`：真 PG 上 `query --custom-field`
  （JSON 守卫）与 `sync coverage`（PG 时间键取数）两个集成用例。
- `tests/command-legends-reverse.test.ts`：coverage / custom-field 两条输出纳入
  反向图例全覆盖守卫。

## [0.5.1] - 2026-12-04

> 2026-12-04 发布：tag `v0.5.1`（指向 main `02fd550`，签名验证通过）+ npm publish
> （shasum `29829a03af92e8cf96d36cee0fa18d58d3e025ec`，latest=0.5.1）+ GitHub Release；
> registry 沙箱安装实测：`--version` = 0.5.1（契约 7）、`skill check` 退出 0（0 violations）、
> `store init --backend postgres` 建出 25 张表、`store status` schema_version=10、`db tables`
> 25 张表，输出中的连接串密码均已脱敏；`store init --db <连接串>`（漏带后端）退出 2、
> 未在任何目录建出目录、输出无口令。验证：Linux（CI 同平台）与 macOS 本机全量四片均
> 4/4、0 FAIL；typecheck / build / check-pack（264 文件）/ skill check 全过；CodeRabbit 与
> 独立 reviewer 多轮复审，最终 P0–P3 无发现。

### 修复

- **URI 漏带 `--backend postgres` 时在解析点拒绝**（独立评审 P1，实测复现）：旧行为把
  `postgres://…` 当相对文件路径拼到 HOME 下（前缀不再是 `postgres://`），随后
  `store init` 建出目录名含明文密码的目录、`path` 与缺库 message 原样回显密码，并在
  duckdb/sqlite 后端上建出一个垃圾库。现在 `resolveStoreConfig`（唯一解析点）直接
  拒绝并点名来源（`--db` / `QIYU_DB_PATH` / 配置文件）与当前后端。
- **`store init --backend postgres` 不再在当前工作目录建目录**（0.5.0 已发布缺陷）：
  postgres 的 `--db` 是连接串而非文件，但文件前置检查未跳过 —— `lstat` 对 URI 报
  ENOENT 被当成「文件不存在」，随后 `mkdirSync(dirname(URI))` 建出
  `postgres:/<user>:<password>@host:port/` 目录，目录名里就是明文密码。现按
  `isPostgresUri` 整体跳过文件前置检查（并抽成具名函数，消除大段不缩进语句）。
- **message / hint 全链路脱敏**：`query --table` 脏值 warning 的恢复 hint、`stats fields`
  与 `resolve` 的缺表 message、`store status` 的 schemaVersion message 此前会把连接串
  原始形态（含密码）拼进 stdout；统一改走 `storeLocationOf` / `displayStorePath`。
- **空库 / 缺库恢复 hint 补回显式 `--backend`**（独立评审 P2）：`db tables` / `query` /
  `stats` / `resolve` 经 `openGuardedSession` 得到的 `store init` 恢复命令曾丢失显式
  后端（schemaVersion 与 statGuard 两条出口），照 hint 执行会落到配置默认后端。
- **`'<连接串>'` 占位符统一附替换契约**（独立评审 P2）：错误 hint 与成功输出的诊断
  文本（`meta.warnings` / `meta.warning` / `meta.mask_warnings`，含 `resolve` 的
  not_found 与 `query` 的脱敏诊断）以及 `sync verify` 的 `drift.detail`，都统一追加
  「整段替换」说明，Agent 不会把占位符当真实参数执行；与 `'<SQL>'` 占位符同一先例，
  单点实现不依赖调用点。判断「URI 但后端不是 postgres」时先 trim，前导空白不再绕过守卫。
- **前置阶段占位符口径对齐**：`storeLocationFromFlags` 只脱敏、不写 `dbArg`，诊断 hint
  会给出带 `***` 假密码的不可执行命令；现与 `storeLocationOf` 同为 `<连接串>` 占位符。
- `db tables` 的库漂移 hint 改用 `dbArg`（潜伏的 `***` 假密码出口，评审 P3）。
- **`sync run` 的 `storeLocation` 只存脱敏形态**（当前只渲染 profile/backend，属纵深防御）。
- `tsconfig.test.json` 排除 setup-warm 测试的一次性探针文件，修并发 `tsc` 的 TS6053 竞态。

### 测试

- 新增真 PG 回归：`store init` 不产生任何文件、`store status` / `db tables` 与缺表
  message 脱敏（`db tables` 同时断言 hint 带 `--backend postgres` 与替换契约）、
  `query --table` 脏值 hint 用占位符且输出不含口令（原文与 percent-encoded 两种形态）。
  口令夹具要求 ≥8 位的独特口令——空口令会让「输出不含口令」断言恒真而静默失效。
- 新增无 PG 依赖的命令级回归 `tests/commands/store-uri-guard.test.ts`：URI 漏带后端
  （`--db` / 显式 sqlite / 环境变量 / 配置文件 / 前导空白五种来源）→ 退出 2、cwd 与
  HOME 不产生任何文件、输出不回显口令；另钉住 sqlite 缺库 hint 的 `--backend` 回显。

## [0.5.0] - 2026-12-04

> 2026-12-04 发布：tag `v0.5.0`（指向 main `15485e1`，签名验证通过）+ npm publish
> （shasum `3e376442d36145158b3ac30e0cd9661a06b02771`，latest=0.5.0）+ GitHub Release；
> registry 沙箱安装实测：`--version` = 0.5.0（契约 7）、`skill check` 退出 0（0 violations）、
> `store init --backend postgres` 建出 25 张表、`store status` schema_version=10、`db tables`
> 25 张表，输出中的连接串密码均已脱敏。C2-pg（PostgreSQL 写后端与只读沙箱）：`--backend postgres` 在写路径（`store init` /
`store status` / `sync` 全族）与读路径（`query` / `db` / `stats` / `resolve` 与 ticket 名字解析）
上工作，读命令输出与 duckdb 后端逐字段一致（三方 parity 钉住）。

### 功能

- **PostgreSQL 写后端（C2-pg）**：`store.path`（及 `--db` / `QIYU_DB_PATH`）承载连接串
  （`postgres://` / `postgresql://`，要求 PostgreSQL ≥ 16）；`store init` / `store status` 与
  `sync` 全族在该后端上工作。写者排他 = 会话级咨询锁（`pg_try_advisory_lock`，键 = 常量 +
  当前库名）：同一数据库的第二个写者**立即** `store_locked`（不排队）；进程退出或被杀时锁随
  连接自动释放，读者不受影响。驱动 `pg` 为 optionalDependency（缺失时给安装指引）；
  密码在全部输出与 hint 中脱敏（`redactConnString` 唯一实现点，含 `?password=` / `?sslpassword=`
  查询参数形态）；含密码连接串的恢复命令用 `'<连接串>'` 占位符（假密码 `***` 会覆盖 PGPASSWORD），
  `sync install` 写出的调度条目一律 `0600`。
- **PostgreSQL 只读沙箱**：三层 —— 词法级单语句判据 + 语句头白名单（`SELECT` / `WITH` /
  `VALUES` / `EXPLAIN`）、每次查询 `BEGIN READ ONLY → 语句 → ROLLBACK` 临界区（`set_config`
  翻转会话默认值也翻不动显式只读事务）、权限层（README「PostgreSQL 权限建议」的最小权限角色）。
  `EXPLAIN ANALYZE` 拒绝；`statement_timeout` 服务端取消（连接继续可用）；结果集 32 MiB
  字节护栏；重复列名去重与行截断语义与前两个后端一致。
- **读路径 postgres 方言分支**（`src/query/dialect.ts` / `src/store/catalog.ts` /
  `src/commands/stats.ts`）：内建函数一律 `pg_catalog.` 前缀（防同名函数遮蔽）；
  `pg_input_is_valid`（PG ≥ 16）对齐 DuckDB `TRY_CAST` 的严格日历与数值语义；
  `regexp_like` 替代集合返回的 `regexp_matches`（后者在 WHERE 里非法）。
- **占位符翻译**（`src/core/placeholders.ts`）：`?` → `$n` 词法感知（单引号 / E-string /
  双引号 / 行注释 / 可嵌套块注释 / 美元引用），jsonb 的 `?` / `?|` / `?&` 运算符豁免；
  只作用于 CLI 生成的 SQL，用户 `--sql` 的口径不变。
- **CI**：test job 增加 `postgres:16-alpine` service；PG 集成批（写路径、沙箱、三方 parity）
  在 `QIYU_TEST_PG_URL` 存在时运行，缺失时整组 skip（测试名标注原因）。

### 已知边界

- 结果集 32 MiB 字节护栏目前只在 postgres 沙箱（duckdb / sqlite 为流式读取，未加同款护栏），
  且在结果缓冲后检查：行数已被 LIMIT 限制，单行极大值仍可能先占内存。
- `json/jsonb` 列（仅 `--sql` 通道）按对象返回；duckdb 为字符串形态。
- `T24:00` 时间写法 PG 与 DuckDB 同样接受（既有未覆盖边界，未纳入 parity 夹具）。
- superuser / 高权限连接可读服务器文件、执行 `COPY TO PROGRAM` —— 只读命令请用最小权限角色，
  这是部署责任（见 README「PostgreSQL 权限建议」）。

## [0.4.0] - 2026-12-02

> 2026-12-02 发布：tag `v0.4.0`（指向 main `dbf2007`，签名验证通过）+ npm publish
> （shasum `3b31e2eb0ffc423099ffcda2cf01f751b01a612f`，latest=0.4.0）+ GitHub Release；
> 沙箱从 registry 安装实测：`--version` = 0.4.0（契约 6）、`skill check` 退出 0（0 violations）、
> `store init --backend sqlite` 建出 25 张表。C2-read（SQLite 只读沙箱与读路径全链路）：
> 读命令在 sqlite 后端上不再被能力闸门拒绝 —— `query` / `db tables` / `db describe` /
> `stats fields` / `resolve` 与 ticket 名字解析都能读 sqlite 库，输出与 duckdb 后端逐字段一致。

### 功能

- **SQLite 只读沙箱（C2-read）**：三层与 DuckDB 等效 —— 只读打开（`readonly + fileMustExist`）、
  `query_only` / `trusted_schema` / `hard_heap_limit` 加固并回读自检、语句头关键字白名单
  （`SELECT` / `WITH` / `VALUES` / `EXPLAIN`）。查询在**独立子进程**里执行，超时由父进程
  `SIGKILL`（better-sqlite3 同步调用无法从进程内打断）；`EXPLAIN [QUERY PLAN] PRAGMA/ATTACH/
  DETACH/VACUUM` 拒绝（实测 `EXPLAIN PRAGMA query_only=OFF` 会真的执行该 PRAGMA）。
- **读路径方言层**（`src/query/dialect.ts`，唯一方言决策点 + `src/store/catalog.ts` 目录选择器）：
  时间形态/比较键/区间极值/覆盖统计按后端生成 SQL；sqlite 上的严格时间键（`qiyu_julianday`，
  与 DuckDB `TIMESTAMPTZ` 同口径拒绝 `2026-02-30` 这类非法日期）与上海日历日、数值解析
  （`qiyu_try_int` / `qiyu_try_double`）按 DuckDB `TRY_CAST` 的实测语义对齐。
- **能力闸门放行 sqlite**（`READ_SANDBOX_BACKENDS = {duckdb, sqlite}`）；闭集之外的后端
  （C2-pg / C2-mysql 未交付）仍 `usage` 拒绝。
- **错误翻译**：SQLite 的 `no such table/column` → 候选名；`near "…"` → SQL 语法错误；
  `database is locked` → `store_locked` 按 `readOnlyRetryMs` 重试。
- **目录查询对坏对象降级**：引用已删底表的 view 等只让该对象的列「未知」并给 warning，
  其余表照常列出；撞锁/超时/子进程崩溃不降级。

### 已知边界

- `--sql` 执行的是**后端方言**的 SQL（`TRY_CAST`/`SUMMARIZE` vs `pragma_table_info`/`json_each`）；
  CLI 自己生成的查询（`--table`、`db tables`、`stats fields`）才保证跨后端等价。
- SQLite 的 BLOB 输出为 `0x<hex>`、安全范围内 INTEGER 为数字（DuckDB 为文本/字符串，见 spec D7）。
- 父进程被 `SIGKILL` 且子进程正卡在长查询时，子进程要等查询返回才退出（POSIX 无父进程
  句柄监视；超时本身会 SIGKILL 子进程）。

## [0.3.0] - 2026-12-02

> 2026-12-02 发布：tag `v0.3.0`（指向 main `b12df6a`，签名验证通过）+
> npm publish（shasum `5c22d36d14c29583e5ccaf1e668eba8c5eb3e728`，latest=0.3.0）+
> GitHub Release；沙箱从 registry 安装实测：`--version` = 0.3.0（契约 6）、`skill check`
> 退出 0，`store init --backend sqlite` 建出 25 张表。读路径仍仅 DuckDB（C2-read 未交付）。

### 功能

- **SQLite 写后端（C2-core）**：`--backend sqlite` / `QIYU_STORE_BACKEND=sqlite` /
  配置文件 `store.backend: "sqlite"` 三来源生效；`store init/status` 与 `sync` 全族
  在该后端上工作，语义与 DuckDB 后端一致（`tests/store/backend-parity.test.ts` 钉住
  upsert 收敛/事务原子/迁移/身份指纹）。
  - 实现 `src/store/sqlite.ts`（`better-sqlite3` 13.2.0，optionalDependency 惰性加载，
    与 DuckDB 同模式）；**不引入 Kysely**（`Store` 契约是原生 SQL，无消费点）。
  - 身份指纹抽成 `src/store/foreign.ts`（两后端共用同一判据与文案）；
    upsert 行规划抽成 `src/store/upsert.ts`；命令层目录查询收敛到 `src/store/catalog.ts`；
    迁移改用语义原语 `MigrationExec.addColumnIfMissing`（SQLite 无 `ADD COLUMN IF NOT EXISTS`）。
  - 锁语义如实记录：SQLite 的阻塞方向与 DuckDB 相反 —— **读者会挡住写者的提交**
    （回滚日志模式），而读者自己不会被写者挡住打开与读取，因此 `readOnlyRetryMs`
    （读者等写者的重试）在该后端没有对应面、不生效；写者等锁由
    `store.options.busyTimeoutMs`（1–600000，默认 5000）约束，超时 → `store_locked`；
    不启用 WAL（伴生文件会破坏单文件路径契约）。
  - 默认路径按后端分叉：`~/.qiyu/sqlite/qiyu.sqlite`；后端不按文件后缀推断。
- **读路径能力闸门**：`src/store/capabilities.ts`（唯一实现点，挂在 `openGuardedSession`
  开头）——`query` / `db tables` / `db describe` / `stats fields` / `resolve` 与 ticket 的
  名字解析在 sqlite 后端上**触库前**拒绝（`kind: usage`，退出码 2，hint 给出
  `--backend duckdb` 或「改用数字 id」）；ticket 纯数字 id 调用不受影响（不查本地库）。
- **文案中性化**：写路径 hint 不再写死「.duckdb 路径」；`store` 图例的 `backend`
  释义改为「duckdb 或 sqlite，读路径仅 duckdb」。

### 文档

- skill 契约版本 4 → 5：`errors.md` 的 `store_locked` 释义补 SQLite 语义
  （阻塞方向与 DuckDB 相反：SQLite 的读者会挡住写者的提交）。
- skill 契约 5 → 6：`protocols.md` 的 `locked: true` 释义按后端分写（duckdb 上是残留章，
  sqlite 上也可能是正在进行的同步——读者不被写者挡住）。

## [0.2.5] - 2026-12-01

> 2026-12-01 发布：tag `v0.2.5`（指向 main `b31d550`，签名验证通过）+
> npm publish（shasum `5f2979c8ec4676b725bed85817348999b1b048e2`，latest=0.2.5）+
> GitHub Release；沙箱从 registry 安装实测：`--version` = 0.2.5、`skill check` 退出 0。
> 本地全量 4/4 分片绿（3170 passed / 5 skipped / 1 todo），CI 四节点（20.12/22/24/windows）全绿。

### 功能

- **工单写命令族 `qiyu ticket`（G2b，10 条子命令）**：create / reply / finish / reopen / transfer /
  apply / modify / reminder / followers / batch-modify，逐一对应 registry 的 10 条 ticket 写端点。
  每条都是一次 HTTP 写调用，固定流程：本地校验（必填、文档长度上限、闭集、二选一）→ 名称解析 →
  `assertConfirmed`（门禁唯一实现点）→ `call()` → 输出。
  - **确认门禁**：未给 `--yes` 时不发请求，返回 `kind: needs_confirmation`（退出码 4）+
    `error.preview`（将要发送的完整请求体）。
  - **名称解析**：`--staff` / `--assignee` / `--group` / `--follower` 接受数字 id 或名字；
    数字直用、不查库；名字走本地库（复用 `resolve` 的判据，抽成唯一实现点
    `commands/name-resolve.ts`），重名返回 `kind: ambiguous` + 候选并**拒绝发送**。
  - **诚实标注**：写端点响应信封从未实测（`envelope:null`），成功 `meta.unverified_endpoint: true`
    且图例点破「HTTP 200 + 纯文本 message 可能被判成功、data 为 null」；厂商载荷包在 `data` 键下
    透传（与 `api call` / `kb detail` 同形）。
  - **重试语义如实**：网络故障对 dangerous 端点不自动重发；14003 时间戳超期仍会重签重发一次
    （服务端执行前拒绝，刻意设计）。
  - 未做（待用户单独授权，见 spec §9）：真实建单 E2E、写路径 GET 路由探针。
- **`parseValueFlags` 支持 `kind: 'repeatable'`**：`--follower` 可重复给、按序收集；
  普通值位重复仍报错（不静默丢值）。

### 文档

- skill 正文契约版本 3 → 4：`SKILL.md` 路由表新增 ticket 写族行与三条纪律（preview 确认、
  只读复核、快照 id 可能过期）；`errors.md` 补 `needs_confirmation` 的 preview 说明。
- 设计稿 §2 交付状态注回写（2026-12-01）：工单族由「未交付」翻转为「已交付」，边界如实写明。
- 独立 spec：`docs/superpowers/specs/2026-12-01-工单写命令族-design.md`（v2，含 Codex 对抗评审
  处置记录）。

- **只读语义层：`kb` 三命令（知识库实时通道）**：`qiyu kb search` / `qiyu kb detail` /
  `qiyu kb categories` 直连 `ai.knowledge.search` / `getDetail` / `getCategoryTree`，输出形状与坑
  按设计稿 §10.5 实测写进图例：search 显式发送 `pageSize`/`curPage` 并在 `meta.applied` 回显
  （响应无 total/isEnd，只能按「返回条数 < page_size」判下一页）；`--page-size` 上限 200（实测
  接受值，文档写 50）；detail 的相似问 id 会**静默空返回** → `not_found` + 点名成因的 warning；
  categories 空树时服务端丢 `data` 键 → `not_found`。厂商载荷包在 `data` 键下原样透传
  （与 `api call` 同形）。全程错误走 `api call` 同一出口（限流 14500/14009 → `kind: rate_limit`）
- **只读语义层：`qiyu resolve --name <名字>`（§9.4 读侧化）**：本地通道零外呼，名字 → id。
  `--by auto|username|realname|nickname`（默认 auto：username 唯一命中即止，否则 realname ∪
  nickname 合并）；组名支持完整路径（`区域/华东/售后`）与裸叶子名（`售后`，跨父节点撞名报歧义）。
  命中**多个**对象时新增错误 `kind: ambiguous` + `candidates`（每个候选都是完整对象，Agent 不得
  自行挑选）；0 命中是成功信封 + `meta.not_found`，不是错误
- **错误体系新增 `kind: ambiguous`**（退出码 1）：错误信封带 `candidates[]`，`fail()` 对候选里
  的字符串逐层净化（与 message/hint 同口径）

### 文档

- skill 正文契约版本 2 → 3：路由表新增知识库实时行与名称解析行（名字 → id 一律走
  `qiyu resolve`；kb 实时口径 vs 本地表口径分开）；`errors.md` 的「歧义信号（尚未启用）」翻转
  为已启用的 `kind: ambiguous` 动作说明（含 `--by username` 消歧；不得写 SQL 取第一条）
- README 命令一览补 kb 三命令与 resolve；设计稿 §2 交付状态回写（工单族仍未交付、group_id
  聚合等仍由 `query` 覆盖）
- README「配置文件权限规则」补 Windows 读面边界：三态判据只证明**读取那一刻**安全描述符的当前状态，
  不排除收紧 ACL 前已持有句柄的历史改写，也不与本地其他写者互斥；多用户共享主机不在保证范围
  （裁决与理由见设计稿 §6.128）。

### 修复

- **Windows 写序：replace 阶段的权限成因不再混进 `replace-failed`**：`MoveFileExW(REPLACE_EXISTING)`
  因目标缺少删除权限失败（Win32 码 5）时产出 `replace-denied`——message 点名「当前用户对目标缺少删除
  权限（需要目标文件的 DELETE，或父目录的『删除子项』）」，hint 给出可执行的修法；其余失败仍是
  `replace-failed`。失败后旧配置逐字保留（真机标准账户端到端：先退出 1 并点名权限，补权限后同一条
  命令退出 0）。此前权限不足会被读成「目标被占用或不是普通文件」，修法也指错方向。

## [0.2.4] - 2026-11-29

> 2026-11-29 发布：tag `v0.2.4`（指向 main `8d6e7f3`，GitHub/GitLab 双远端，签名验证通过）+
> npm publish（shasum `f8e6e7b3668373d5d73a19ea155f59742a2d6fbd`）；沙箱从 registry 安装实测通过
> （`qiyu --version` = 0.2.4、`skill check` 退出 0）。

### 功能

- **0.2.4 Windows 凭据权限：读面三态真探测 + 写序 ⓪–⑥**：`checkPermissions` 在 win32 上不再是空短路——
  枚举文件与父目录的安全描述符，按封闭清单判定并区分「安全 / 不安全 / 判不了」三态（判不了同样拒绝，
  文案与修法不同，不冒认通过）。`auth login` 的写入在 Windows 上由单个 PowerShell 进程完成：
  checkpoint → Node 判定（纯函数，唯一判据实现点）→ GO/STOP → READY 之后 secret 才经 stdin 进入
  子进程 → 受限 SD 原子创建 tmp → 同句柄写入并按**原始字节**读回 → 关闭后按 qiyu 句柄复核 tmp 身份 →
  换名 → 按句柄复核目标身份与 ACL（属主相等 + DACL 文本整段相等，不是子串包含）。
  首次登录没有 `~/.config` 时先判定既有祖先 HOME 再创建，STOP 时不留下任何目录。
  失败按「未写入 / 已写入 / 结果未知」三分支如实报告：换入后复核失败不得说「未写入」，
  载荷发出后中断只能说「结果未知」。
- **Windows CI 作业**：`test-windows` 跑读面/写序单测并**真实执行**一次写序脚本的端到端
  （复用档 → done 且文件属主/受保护/单 ACE 正确；宽松父目录 → probe 阶段 STOP 且不落盘）。
- **`%TEMP%` 前置守卫（读面与写序共用一份实现）**：`Add-Type` 把 C# 编译产物落到
  `Path.GetTempPath()` 再在进程内加载——目录若对不可信主体可写，产物可能在编译与加载之间被
  替换，以当前用户身份执行。读面探测与写序脚本因此在 `Add-Type` **之前**判定临时目录：
  作用于目录自身的 Allow ACE 中，带写类掩码的主体必须只有当前用户、SYSTEM、Administrators
  （OWNER RIGHTS 按属主映射）；判不了同样拒绝。写序报 `temp-insecure` 且不落盘；读面归
  「无法判定」，hint 指向把 `TEMP`/`TMP` 指到私有目录（不是查 NTFS/PowerShell）。
  Windows 真机实测：同一台机器上默认 `%TEMP%` 含第三方写 ACE 被拒，私有 TEMP 下首登/复用/
  读面三档全过。

### 文档

- **设计稿 §9.1 失败样本按真实出口逐字段校准**（2026-11-22）：旧样本写 `retryable: false`（实现恒 `true`，
  `errors.ts` 的裁决注释早就写在源码里）、 `hint` 「该接口每分钟限 1 次」（全 src 无此文案）、
  `retry_after` 缺类型**必填**的 `source`（skill 正文的秒数可信度分流整个建立在它上面）、
  `fallback` 首表与「未登记档」自相矛盾（`order_performance` 的端点已登记 observed/30s）。
  样本是自称的 Agent 契约，错一处就是教 Agent 分支一个不可能出现的形状；`tests/docs.test.ts` 加逐字段双向守卫。
- **§4.1 与 §12 的「原始 TCP 抓包」口径矛盾收口**：§4.1 逐字声称「已抓包逐字节比对」而 §12 挂账「未做」——
  实况是设计期只做过**真实凭证往返**（`code:200`），报文级产物从未留存仓库。§4.1 收窄为如实措辞，
  §12 把挂账升格为**显式非目标**并附判据（校验和与传输层无关、抓 TLS 内层相对本地真 undici 出站无额外
  证明力；`BASE` 硬编码无注入缝，真凭证送 mitm 是泄露面）。
- **§4.3「14003 对 Agent 永不可见」补前提**：实况是「救得回才不可见」——偏差 >5min 或重签仍被拒时
  Agent 看得到 `bad_time`（`errors.ts` 有该出口，`http.test.ts` 有行为用例钉着）。skill 正文早已按实况写，
  这次把设计稿与 `src/core/http.ts` 的注释两条入口对齐；同文件的最终 hint 死提及「HTTP 429/5xx」改为
  插值实际状态码（429 在更早的分支就被截走归 rate_limit，该句只会因 5xx 出现），与 Spring JSON 载体同形。
- **§5.2 `not_found` 的「一律」按实现收窄，并逐轮纠偏到「形状已登记 + 载荷结构性为空 + 按载体分档」**：原文「`code:200` 且无数据字段的
  一律当作 `not_found`」比实现强，收窄过程走了三轮——第一轮（Codex 对裁决文档的 P1-7）去掉「一律」改判结构性为空；第二轮
  （Codex 对 PR #82 的 P2）补上**形状条件**：`envelope` 未登记（`null`）不判，形状 D 的 `{code}` 是纯确认、M 的空 `message`
  与走到 C 却缺 `message` 的是失败响应，均不参与；同为 `{code:200}` 报文的 `robot.transfer.config`（正常空壳）与 `robot.session.msgAssociate`（那是它的
  not-found 路径）只能靠**分别登记 `D` / `D-nf`** 区分；形状 C 判的是 `message` 解析出的载荷；业务性为空
  （`ticket.search` 的 `{total:0,tickets:[]}`）判不出（`responseShape` 已在 schema 透出但判据不消费它）。
  → `not_found:false` 既不保证有数据、也不保证形状已登记。逐格核对 `envelope.ts` 后重写，守卫补形状条件判据。
  另钉一层易误读处：形状 M 的空 `message`、走到形状 C 却缺 `message` 的响应是**失败响应**（`ok:false`，真驱动探针实测），根本不参与 not_found 判定——旧措辞把它们与 D 的「成功但纯确认」并列成「不判」，Agent 会把 `not_found:false` 读成「成功但没查到」。
  第三轮（Codex 对 PR #82 的 round-18 P2）拆掉我自己引入的**新的一刀切**：第二轮的措辞把未登记形状写成「即便载荷空也返回 `notFound:false`」，
  但 `envelope.ts` 的宽松分支对**载荷在 JSON `message` 里**的情况照判空（`normalize({code:200,message:'[]'})` → `notFound:true`，
  `tests/core/envelope.test.ts` 钉住）——`smstask.status` 的 `{code:200,message:"[]"}` 正是「成功但查无此物」；只有 `data`/`result`/无载荷
  才不判（`data` 的语义在读／写接口上相反：`deleteKnowledges` 的空数组是**全部成功**）。同一句里的「`null` 此前观测到的全是写接口」也与源码注释相反——
  `null` 有两类来源：从未实测，以及**实测过但形状不在 A/B/C/D**（`chat.queue.group.query` 的 `staffInfo`、`ipcc.customfield.template.get` 的裸数组）。
- **§3.2 目录树加交付状态注**：`store/sandbox.ts` 实际落在 `src/query/`、`store/kysely.ts` 未交付（C2 挂账）、
  `sync/export.ts` 不是单独文件（实现散在 `src/sync/tasks/pipeline.ts` 与 `sessions.ts`）、`domains/` 整层未建——
  Agent 照树找文件会四处落空。注只纠正「文件在哪」，分层结构结论不变。
- **0.2.4 前置：Windows ACL 机制真机探针（PR #83，设计契约收口，未含实现）**：对 spec §2.4 的候选机制
  在 Windows 10 19045 / PowerShell 5.1 / Node 上做真机探针，给出【已验证】/【推断】/【已证伪】分级，
  并**保留明确未实测项**（`CreateFile + SECURITY_ATTRIBUTES` 的**文件**受限创建等价备选、
  `CreateDirectoryW + SECURITY_ATTRIBUTES`
  受限创建目录（Codex 95 事实性①：创建目录须用 `CreateDirectoryW`，`CreateFileW` 只能打开既有目录）、
  首次登录完整序列与跨账户档（目录句柄的打开与「持有期间挡住祖先改名」已由探针 42/42b/42c
  实测，同账户）、null/空 DACL 的实际
  形态、权限不足时的换名/删除、加 `ChangePermissions` 请求位的七参调用——清单见 spec §2.4 平台假设）。
  （**累计十六轮 / 42 个探针**，逐轮增删——本条最初写作「十一轮 / 29 个探针」，那是历史快照，已不再是最终计数；原始输出存 gitignored 证据）。**结论**：`.NET FileShare.None`
  独占句柄持有期间其**直接父目录**的 `rmdir`/`ren`/重建全部失败（钉住成立；更上层祖先的改名已由
  **探针 42/42b/42c** 补测（同账户）：持 `qiyu` 句柄改自身 `0x20`、改父/祖父 `0x5`（42），第 3、4 级祖先
  `0x5`（42c，同进程），42b 的跨进程档只补了父/祖父两臂——第 3、4 级的跨进程档与跨账户档未测），
  Node 的 fd（libuv 带删除共享）挡不住 `rmdir` 与路径重建（README:119-122；**`fs.renameSync` 未单独实测，按推断记**） → **纯 Node 实现不满足本契约**；secret 交付子进程**只能经 stdin**（argv 会被同机进程
  经 WMI/wmic 读到）；error 87 的真因是把信息类号传错（`FileRenameInfo = 3`），**修正后按句柄换名
  仍闭合不了 ⑥ 残余窗口**（调用成功但目标按路径不可见）；创建/打开失败按异常分档，且**报错必须点名
  真实成因**（`0x80070005` 访问被拒**成因不止一种**——收紧自挡与「路径是目录/别的东西」同码，
  须再读回 DACL 才归因；`0x80070050` 文件已存在 ≠ 有人持有）。
  **写序在第十一轮被推翻并换成合并形态**（CR round 103 major）：共享检查只作用于**数据**访问，
  `WRITE_DAC` 一类**元数据**句柄能与 `FileShare.None` 并存、熬过 ④ 的 `icacls` 重建、再改写 DACL
  把读权限补回来——探针 26 端到端复现「secret 写完、句柄关闭后文件按路径可读、内容逐字等于哨兵」。
  所以「先建空 tmp 再独占打开」作废，改为**一次带受限 SD 的原子创建＋独占持有**
  （`FileStream` 七参重载 + `FileSecurity`，ACE 取 `Read | Write | Delete`——`.NET Framework` 的
  `FileSystemRights` 没有 `ReadWrite` 成员，CR round 106 指出后改正；**最终产物是
  `D:P(A;;0x13019f;;;<自己>)`**，第 110/39 轮起 ACE 含 `DELETE` 供换名用。中间版本曾取 `Read | Write`、
  产物 `0x12019f`，那是历史探针值、**不是现行配方**——照它实现会复现「收紧后换名失败」），
  攻击者拿不到 `WRITE_DAC`，路径从源头消失，①→② 空窗一并消掉；「独占打开=探测既有持有者」随之作废。
  写序现为「⓪**两道检查**：在 ⓪ 所持的 `qiyu` 目录句柄上判 `qiyu` 自身受信，`qiyu` 的**直接父目录**另按「开父句柄 → 从父句柄相对打开 `qiyu` 比对身份 → 在该父句柄上读 SD」**三步绑定**判属主与写面（不得「按路径读 SD + 事后补核」，Codex 95 P2-1），两道都过才继续（① 创建后核验路径 `qiyu` 的身份 == 该句柄身份；
  **已存在目录**拿不到目录句柄即 fail closed——CR 139；**首次登录目录不存在**时先持有第一个已存在
  祖先的句柄、判父目录受信，再按受限 SD 原子逐级创建并取得 `qiyu` 句柄）→ ①受限创建＋独占持有 →（② 即 ① 返回的句柄）→ ③判 DACL+**属主 SID**
  → ④收紧（**0.2.4 起绑 ① 句柄的 DACL 写入口**——`SetSecurityInfo`/`SetAccessControl(FileStream)` 或 no-go 时
  fail closed；`icacls` 仅机制证据/诊断兜底；继承关闭在 ④ 之后读回判，**读回跑全部七条，并额外通过 W1**
  （当前用户对 tmp 的**有效** `DELETE`，按 DACL 顺序求值）——**W1 不满足即在 ⑤ 前 fail closed、不写 secret**；读回**按所判对象分两路取句柄**（第 1–6 条与 `W1` 取 ① 的 tmp 句柄、第 7 条的两个目录取 ⓪ 的目录句柄——文件句柄取不到目录的 SD，CR 178 major）→ ⑤经同一句柄写 secret → ⑥**关 tmp 文件句柄**（⓪ 的目录句柄持有到本步完成）+
  比身份 + 换名 + 复核」，
  并立**统一规则**：失败路径一律不按路径删除/移动任何对象（那一刻无法正名对象归属）。
  如实声明的残余：介入式「换了又换回」的替换检测不到；**跨账户**「受限创建后就打不开」仍是推断
  （本机只有一个可登账户，0.2.4 须用两个真实账户跑**夹具 13(a)**，即受限创建那一支；且以对方令牌
  **不持有 `SeBackup`/`SeRestore`/`SeTakeOwnership`（可启用但未启用也算持有）** 为前提——持有即可
  绕过 DACL 读取或取属主后改 DACL，见 spec §2.4 信任边界段与夹具 9(h)）。
  **实现与夹具留给 0.2.4**。审查期（CR 99–124 / Codex 33–53）曾围绕设计文本建立一套文本守卫，
绝大部分 findings 落在守卫的形态面（换一种写法就漏）；**该阶段关于守卫形态的 findings 未再提出
  新的契约要求**——但同期契约本身仍在修订（CR 103 推翻主写序等，见上方探针条目与 spec §6.27），
  且守卫移除（CR 125 / Codex 54 当时仍审已移除的文本守卫）之后的 CR 126 起又有多轮纯文档的契约修订，见下；
  **用户裁决（2026-11-26）：不对文档写测试**——本 PR 的全部文本守卫已移除，`tests/docs.test.ts`
  回退到 `origin/main`，另删一条因 §2.4 重写而失效的旧断言块（85→84，spec §6.55）。契约的执行性验证留给 0.2.4 用真实文件系统 + 真实子进程断言
  （读面判据、写序 ⓪–⑥、夹具 9(i)–9(k)/13/14（含 13(g)））。守卫移除后另继续了纯文档的事实核对轮次
  （CR 126–179 / Codex 55–96 + 一份过期快照回报，**Codex 92/93/94/95/96 与 CR 177/178/179 的完整回执
  逐条处置见 §6.118/§6.119/§6.120/§6.122/§6.123/§6.124**，CR 177 的换回式三档见 §6.121；
  Codex 97 因本机 provider 余额不足中断、无回执；留痕见 §6.56–§6.124），不再涉及文本守卫。

- **364 天口径冲突如实标注（未裁决）**：§7.3 与 §14 的「`transferHuman` 364 天报 Internal error、上限压 ≤360」
  与 §7.4.1 的 2026-09-30 二分结论（「不存在边界不稳定」）互斥，两边都自称实测而无可复核记录留存——
  两处各加「未裁决、勿作实现依据」标注；裁决留给一次只读真接口复测（需授权，且 sync 侧早已按天切片）。

### 测试

- 锁夹具的「锁晚到」用例修正**测量对象**（CI 上实测真红，`ff498d9`）：原 holder 在 marker **之后**才首次打开
  数据库，而 DuckDB 的首开是**进程级冷启动**（CI 实测 >5s）——5s 观测窗口测到的永远是冷启动、不是锁落盘
  竞态， 18 次校验全 OPENED 后如实红。改成先用 `:memory:` 把冷启动付掉、再打 marker，窗口才只覆盖
  「已热且不持锁 → 持锁」这一段（同因也会打断 READ_WRITE 变体「锁挡住另一进程」的断言：首开落在两条
  校验之间）。机制变异验证：让 holder 永不持锁 → 窗口耗尽后用例照常红（修正没有把真失败也吞掉）。
- 文档校准的守卫全部是**双向自检**形态：从文档按行提取样本、逐字段过判据（不写会漂移的行号锚），
  事故原文喂给同一判据必红、校准后文本必绿。`tests/core/http.test.ts` 新增「非 JSON 的 5xx 与 429」用例，
  钉住 hint 按状态码插值、两种载体同落 rate_limit/network（RED 证据：修改前实测 hint 是「HTTP 429/5xx」死提及）。
- **夹具不再依赖宿主 umask**（2026-11-23，Linux 真机首次全量暴露）：`mkdirSync(dir, { recursive: true })`
  不传 mode 时权限是 `0777 & ~umask` —— umask 0022 的机器上 0755（无 group 写位）、umask 0002 的机器上
  0775（group 有写位），后者会让产品侧 `checkPermissions` 的目录判据 `(dirMode & 0o022) !== 0` **正当**
  告警「配置目录权限过宽」，于是 23 条断言「无警告」的用例假红（5 条 config + 18 条命令层）。
  产品侧一行未改（写目录本就用 `mode: 0o700`，umask 只会去位）；8 个测试文件的夹具显式收紧配置目录权限
  （`mode: 0o700` + `chmodSync` 双保险；systemd user / LaunchAgents / DuckDB 目录不动）。
  验证：macOS umask 0022 与 0002 各 310/310，Linux 真机 umask 0002 310/310 且全量 110 文件 2865 passed。
- 锁夹具的失败诊断输出改为**从 spawn 起累积**（`LockHolder.lockOutput`）：`waitForMarker` 成功即
  `dispose()` 自己的 data 监听，用例事后挂监听拿不到唯一的 `locked` 行，那条「holder 中途死掉 vs
  锁没生效」的归因文案会永远打 `(空)`。先红后绿钉住；`expectClean` 的数据监听零容忍同步改为减去
  标记监听（只减标记，不放宽）。


## [0.2.3] - 2026-11-22

> 2026-11-22 发布：tag `v0.2.3`（指向 main `5756fa8`，GitHub/GitLab 双远端）+ npm publish
> （shasum `a2deaeba9e62db20b2bb626f190eebb13a9b43e7`）；沙箱安装实测通过
> （`qiyu --version` = 0.2.3、`skill check` 退出 0）。
> **本段的逐轮审查明细已折叠（2026-11-27）**：每条只保留一句结论；「N 处契约修正」批保留全部 N 条
> （每条约一行，`tests/docs.test.ts` 钉数词与条目数一致）。完整取证过程在 git 历史。
> 0.2.0 段**不折叠**：其关键短语与命令形态由既有测试钉住（E-T12、批 8），是行为契约的载体。

### 新增

- `api call` 调用未实测信封的接口时，成功与业务错误信封都带 `unverified_endpoint`，标明`not_found` 判定、`data` 解包与错误分类只有文档依据（74 条危险接口中 73 条未观测过响应）。

### 修复

- **存储层事务安全**：归属闸门下沉到唯一的语句派发点（原始 SQL 的解析判据同样先判归属，外部链的解析不再被记到事务所有者的账上）；按令牌统计在途语句与未完成的写操作，阻止提前`COMMIT`；`query` 下发事务控制（**按词法判据**：剥掉字面量与注释、剥掉 `EXPLAIN [ANALYZE] [(…)]` 包装后锚定句首六个关键字 `BEGIN` / `COMMIT` / `ROLLBACK` / `END` / `ABORT` / `START TRANSACTION`；含 `END` / `ABORT` /`START` / 注释前缀 / **`EXPLAIN ANALYZE` 里层**）一律拒收，多语句现在与关键字初筛**无关地**先解析（`A; B` 的第一条会被驱动先执行掉），解析结果在 `close()` 之后才交回时不再在已关闭连接上预编译；`COMMIT` 结果未知时报「可能已落库、不要直接重试」并**当场退役**连接（重新创建后先核对数据再决定是否重放）；`ROLLBACK` 自身有界，收尾超时先 `interrupt()` 再放弃（不中断会让原生线程占住、进程再也退不出）。
- 提交被拒、收尾又退役时，那条拒绝错误也带 `code: store_retired`（编排层按它识别实例不可用）。
- **主失败在任何形态下都不丢**：回调抛出的错误即使被冻结（只读）也能带上「回滚未能确认」与「重建 → 核对 → 再重放」（包一层并保留 `cause`，不再变成赋值失败的 TypeError）；退役后的默认提示也不再声称「未提交的写入不会落库」（该状态的准确含义就是无法确认）。
- 回调拒绝的值**连文本都转不出**（如 `Object.create(null)`，`String()` 自身会抛）时，回滚未确认的补注不再让那个转换动作换掉主失败：原值仍挂在 `cause`，「重建 → 核对 → 再重放」与`store_retired` 状态照常交回。
- `sync run` 不再在**清锁事务**丢失 COMMIT 回执时谎报 `complete`（此前把它当「次生失败」吞掉，而实例已退役、写者锁可能仍留着）：读水位成功说明实例此前可用，此后清锁事务的首次退役属本次运行自己的失败，按「提交结果未知」交回并要求先核对。
- 补记同步缺口的事务自身丢失 COMMIT 回执（首次让实例退役）时，交回的错误同时保留原始窗口失败与「缺口记录可能没落库、后续窗口写不进」，不再无条件用原始失败顶掉这条退役事实。
- 驱动把 `COMMIT` 以**非 Error 值**（如 `null`）拒绝时，仍按「提交结果未知、可能已落库、不要直接重试」交回（此前读 `.kind` 会抛 `TypeError`，把整段恢复指令换掉）。
- `ROLLBACK` 的拒绝值恰好是 `undefined` 时不再被当成「已整体回滚」：收尾状态按显式的拒绝标志判，回滚未确认的事务照常补「事务也许仍然开着、实例已退役」与「先核对再重放」。
- 错误对象的 `message` 是抛异常的访问器时，补话包层仍能构造出来（原对象挂在 `cause`），不再让读取消息的二次异常顶掉主失败。
- 错误对象的 `kind` 若是抛异常的访问器，补话包层仍能构造出来（按「无 kind」补 `internal`、原对象挂在 `cause`）—— 此前第二次读取会把原失败换成 `TypeError`。
- **退役是两层重试判据的最高优先终止条件**：回滚未确认的撞锁失败会保留 `kind: store_locked`并打上 `code: store_retired`；此前 `sync run` 只按 kind 判「撞锁可重试」，会再碰已退役的实例、把主失败换成「Store 已退役」。
- **退役连接上一条语句都不再发出**：事务与自动事务的入口直接拒绝（此前会先发 `BEGIN`，失败路径再把原错误换成「回滚未确认」）；回滚收尾的事务状态探针在退役状态下直接给出保守答案，`COMMIT` 结果未知后的收尾路径也不再在已退役连接上查询 `txid_current()`。
- `sync run` 的取数失败在补记缺口时撞上实例退役，交回的错误保留**原始取数失败**与「先核对再重放」，不再被「缺口记录未落库」的退役文案顶掉（六处补记缺口的调用点统一走主失败优先的合并规则）。
- **事务失效性探针有界**：语句执行期报错后问连接「事务是否已废」（`SELECT 1`）的那次探测直接走原生连接、此前没有超时 —— 原生线程被上一条失败语句占住时，这条拒绝永远交不回调用方，回滚收尾（连同 `ROLLBACK` 自己的有界预算）根本没机会开始，整个事务 API 挂死。
- **无法解析语句数时拒绝派发**：`extractStatements` 失败曾被当成「放行、让驱动给原文」——真驱动探针实测：首次解析异步失败、随后放行时，`CREATE TABLE a; CREATE TABLE b` 两条都被驱动逐条执行。
- **`ROLLBACK` 放弃前补发一次中断**：驱动把 ROLLBACK 拆成准备与执行两段，第一次 `interrupt()`可能落在进入原生执行之前、被随后的准备阶段清掉 —— 只发一次在慢准备下等于没中断，原生线程会把进程占死。
- 错误对象的 `hint` / `kind` 不是字符串（例如 `Symbol`）时按「缺失」处理：「回滚未能确认」的包层不再因为模板拼接 `Symbol` 抛 TypeError 而丢掉主失败与恢复动作。
- **`EXPLAIN` 里的字面量不再误拒 **：`EXPLAIN ANALYZE SELECT 'COMMIT'` 与注释里的关键字不执行，旧判据匹配整条原文、把合法只读诊断报成 usage；现在先剥掉字符串 / 引号标识符 /行注释 / 块注释 / dollar 引用再匹配（事务控制不可能藏在字面量里执行，判据不放宽）。
- **`BEGIN` 在执行前就被拒时不再退役整个实例 **：`beganTx` 在发出 BEGIN 之前登记（兜住「原生已成功、结果交回才拒」），驱动的拒绝若发生在原生执行之前，事务根本没开过 ——现在收尾时问一次连接（两次 `txid_current()` 同值才是有活动事务），确认没开 → 按「无可回滚」交回原错误、实例继续可用；探针失败 / 有事务 → 保守退役（行为不变）。
- 回归钉住：`COMMIT` 在执行前就被拒（事务可能仍开着、实例已退役）时，未提交写入随连接关闭丢弃 —— 重开库核对为零行，与「可能已落库」的措辞不矛盾。
- **「回滚未能确认」的状态不再写进调用方的错误对象 **：回滚状态属于这次事务尝试，不属于那个`Error` —— 同一个 `Error` 被回调跨 Store / 跨事务复用时，A 的 `code: store_retired` 与「本实例已退役」会被 B（回滚已确认、实例仍可用）原样继承。
- 回调抛出的拒绝值是 ** 已撤销的 Proxy** 时（`instanceof` 在它上面会抛 TypeError），「回滚未能确认」的包层仍能构造：原值挂在 `cause`，`store_retired` 与「先核对再重放」照常交回。
- `COMMIT` 的归因不再读拒绝值上的 `kind`（访问器可抛、驱动对象也能伪造同名字段）：本地派发前的关闭守卫用身份集合登记，驱动拒绝一律按「提交结果未知」退役。
- 语句失败后探测到事务已废时，即使驱动的 `message` 是抛异常的访问器，aborted 标记也照常落下—— 回调吞掉失败后不会再出现「COMMIT 报成功、写入被静默丢弃」。
- 驱动错误 ** 连文本都转不出 **（如 `Object.create(null)`）时，事务仍被标记为 aborted：状态标记先于措辞，拼接文案的异常不再让一次已中止的事务被当成成功提交；`sync run` 的取数 / 落库 / gap五处失败说明同样改走安全转换 —— 上游抛出的拒绝值转不出文本时仍照常记 `fetch_failed` gap，不再让 `TypeError` 顶掉整次运行。
- 事务收尾的等待预算改用单调时钟，系统时钟被 NTP 步进时不再把 5 秒预算拉长或缩短。
- `sync run` 补记缺口的事务 ** 首次 ** 退役时，摘要改用那条错误自己的成因（可能是「回滚未能确认」，而不是「COMMIT 已下发」）—— 恢复动作不再指向一次并不存在的提交。
- **「回滚未能确认」不再与「已整体回滚」同形 **：事务回调失败且 `ROLLBACK` 未能确认时，交回的诊断（包层，原错误在 `cause`）在 message / hint 上补「回滚可能没执行、写入状态不可信」与「重建实例 → 核对 → 再决定是否重放」；自动事务与显式事务两条路径一致，提交被拒的那条拒绝错误同样自带该恢复动作。
- 事务回调里 `close()` 之后调用事务对象的方法，报「数据库连接已关闭」（`usage`），与 Store自身方法同一分类（此前报「事务已结束」，两种退出码）。
- ** 事务失效性探针超时后不再与回滚赛跑 **：探针（`SELECT 1`）超时并补发中断后，再有界等它交回；仍未交回时按「连接可能仍被它占用、`ROLLBACK` 无法安全发出」交回「回滚未能确认」并跳过 `ROLLBACK` —— 不再把「回滚根本没轮到」误报成「回滚失败」后错误退役。
- 事务状态探针在 ** 每次 ** 原生 `txid_current()` 派发前复核连接状态：`close()` / 退役落在两次探针之间时，不再向已关闭的连接发探测语句（此前第二次探针的报错会被当成事务状态结论）。
- `sync run` 的失败判据对 ** 任意拒绝值 ** 安全：`code` / `kind` / `hint` / `retryable` 统一经安全读取，`null` 或访问器抛异常的拒绝值不再让判据自己抛 `TypeError`、顶掉原始失败与恢复指令（此前 `releaseLock` 读 `code`、限频分派读 `kind` 都会踩到）。
- `robot.session.chat` 改判 `dangerous: true`（它会自动创建真实会话），`--yes` 门禁生效。
- 与声明表同名的 **view 不再被当作表执行 **：`db tables` / `db describe` / `query --table` /`stats fields` / `sync verify` / `store status` 只认基表；「同名」按 DuckDB 规则大小写不敏感。
- 目录查询显式放大行上限、截断即报错，不再把截断页当完整目录（对象多于 1000 个时曾误报缺表）。
- 限频闸门只预检本次真正调用的端点，空快照不再被记为失败。
- `sync run` 落库目标不是基表时点名成因，并给出「备份 → 换新路径重建 → 重新同步」的恢复动作。
- `--since` 带相对时长时，区间终点不再取决于解析耗时（同一条命令的窗口数不再随机器快慢漂移）。
- `npm ci` 不再打印 `Cannot find module .../dist/postinstall.js` 堆栈；`postinstall` 照常按文件路径执行。
- 历史 PR 审查收口：查询 / 存储 / 元数据、同步与调度、注册表与图例、skill / 凭证 / CLI 输出的数十处契约问题修正（陈旧文案、错误归因、跨命令口径分叉），逐条经复现与回归验证。
- **`EXPLAIN` 里的 `CASE … END` 不再被误当成事务控制**：事务控制的初判先剥掉成对的`CASE…END`（从最内层剥、可嵌套，有界迭代到不动点）再匹配关键字 ——旧判据把 `END` 当`COMMIT` 的同类，`EXPLAIN ANALYZE SELECT CASE WHEN … THEN … END` 这类合法只读诊断被误拒。
- **解析 / 预编译期就废掉的事务，回调吞掉错误后也不得报成功**：DuckDB 在 `prepare` 期做常量折叠与 table-function 参数求值，`range(CAST('x' AS BIGINT))` 的 Conversion Error在**派发之前**就把整条事务标成 aborted；旧实现把这次拒绝当普通失败交回，回调吞掉后`COMMIT` 被驱动静默改成 `ROLLBACK`，写入丢失。
- **事务失效探针「超时那一刻在途」≠「收尾时仍占用连接」**：探针 50ms 超时之后、回调返回之前自己交回的形态，旧判据只看 `stuck` 会为一个已经结束的探针跳过 ROLLBACK 并错误退役。
- **事务控制改回词法判据，分类不再预编译**（Codex第十四轮 P2）：旧实现为取 `statementType`对触发初筛的 SQL调 `prepare(0)`，而 DuckDB在 prepare期就会求值 table function参数 ——真驱动探针实测 `SELECT * FROM range(nextval('s'))`在分类路径上序列前进两格（结果2行、下一次 nextval=3；基线是1行/2），自动提交下还会以内部断言「read-only but has madechanges」失败、把合法查询变成 internal错误。
- **失效探针未交回时拒绝新语句**（Codex第十四轮 P2）：探针超时且中断后仍未交回，连接仍被它占着；回调 catch掉原错误再 `await count()/query()`时，新语句排在后面永不交回，回调与回滚收尾一起挂死。
- **收尾三态的 `none`与 `unconfirmed`不再混说**（Codex第十四轮 P2）：ROLLBACK真的执行、只是回执被拒，活动事务探针确认连接上已无事务时 `closeTx`返回 `none`（实例未退役）；旧拒绝文案把所有非 `confirmed`都写成「该连接已退役」并打 `store_retired`，而同一实例随后还能成功查询。
- **事务失效探针各记各的账**（CR第六十七轮 major）：同一事务里两条在途语句先后失败会各自起一次探针；「已交回」原用一个共享布尔，旧探针交回会把**仍挂住的新探针**记成已结束 →收尾发出ROLLBACK、排在挂住的探针后面超时，把「探针挂住」误报成「回滚未确认」。
- **嵌套块注释按 DuckDB 规则完整剥离**（Codex 第十五轮 P2）：DuckDB 的块注释可以嵌套（真驱动探针 2026-11-21：`/* outer /* inner */ COMMIT */ SELECT 1` 返回 `{v:1}`）；第六十七轮引入的词法判据在「到第一个星号加斜杠为止」的剥离器上会把内层之后的 `COMMIT */ SELECT` 当成代码，把合法查询误拒成 `usage`。

### 文档

- README 可读性重构：当前状态、输出契约、配置凭证分节，事实与承诺不变。
- `2026-10-10-请求构建与body校验` spec 补历史状态注：`--pretty` 与 `auth login` 均已实现。

### 测试

- 并发静态守卫补：循环初始化里的同名绑定同样遮蔽外层 rest 参数（`for (const args of …)`），hook 登记经 `.call` / `.apply` 触发时的 bind 预绑定回调（实参为数组的 apply 形态同样摊平）。
- 并发静态守卫再补：计算键 `['__proto__']` 按**自有数据属性**收进模型（真 runner 探针——vitest 2.1.9，并发峰值——确认 describe / it 三种形态下计算键都不换原型、子用例串行；非计算的 `__proto__:` 才是原型来源，对照 peak 2）；循环赋值目标（`for (setup of …)` 同样算重绑定）；转存进容器的选项（`box.opts = opts` 之后经 `box.opts` 写穿同一对象）。
- 撞锁用例的换轮循环在预算耗尽后显式停下；锁夹具三个入口在预算已过期时**不写脚本、不 spawn**（此前负数预算下照样起子进程、到点才 kill，失败被报成「未就绪」）。
- 锁夹具的 spawn 失败也等有界的 `close`：`error` 事件不等于 stdio 已关（Node 之后仍会发close），未确认时交回「清理未确认」并把原始错误挂在 `cause` 上，不再让调用方提前删目录。
- 新增 `tests/helpers/capture.ts`，按用例隔离 stdout/stderr 捕获，27 个测试文件迁移；并发与 hook 延迟写入两类边界改由 AST 静态守卫关闭。
- 每个 worker 进程只付一次 DuckDB 冷启动（`tests/setup-warm.ts`），预热失败降级、预算可配。
- 跨进程锁夹具收敛为 `tests/helpers/lock-holder.ts`：等待改为贯穿用例的截止时刻，校验只把真正的锁报文判为 `CONFLICT`；高负载下的假失败与超时一并修正。
- 采样器把逐条分发抽成可注入依赖的 `runCases`，「被拒的接口一个请求都不发」改由**真实主循环**验证（校验必须是 `fetch` 之前的步骤）。
- 并发静态守卫补：`switch` 的 `case` / `default` 子句里的同名声明同样遮蔽外层 rest 参数；迭代对象是**名前绑定的数组**（`const list = [opts]; for (const item of list)`）时照常追踪元素别名（初始化器解析加重入守卫，同一名字递归回来时保守放弃、不再栈溢出）。
- 闸门用例的断言失败路径同样收尾：`finally` 里释放全部闸门、收回已启动的操作、关闭 Store后才把断言失败交回 —— 此前挂起的原生语句会把用例拖到超时并污染后续用例。
- `prepare` 失败用例钉住「确实走到类型判定」的前提并断言后续目录查询不被同一注入波及；退役包装经命令出口 `thrownToExit` 渲染出 `retryable: false` + 「核对后再重放」hint 的完整输出（引擎层断言到 Agent 之间的最后一段出口不再无人看守）；重型查询的中断用例先等查询真正进入原生执行再返回（慢机上截止可能早于派发、中断会被驱动初始化清掉）。
- 并发静态守卫补：命名 hook 回调按**登记所在作用域**解析（兄弟套件各声明一次同名 `setup`时不再两份都不扫；同层重复声明按运行时语义取最后一次）；`for (item of [opts])` 这类**既有变量目标**同样带出元素别名，而裸标识符目标只算重新绑定、不算写入（只读循环不再被误判成「值已变」）；测试注册器的**本地别名**（`const check = it`）同样按登记处理；`isMutated` 的结果按 (文件, 名字) 缓存，多个互不相关的循环源不再各自重跑全文件扫描。
- captureSinks 的配置面守卫：仓库配置文件 / package 脚本 / 分片器不得启用`sequence.concurrent`（全局并发下写入无法归属；正则本身带双向自检）。
- 事务里程碑等待（`awaitMilestone`）在事务先失败/结束时立刻交回原始错误（此前裸等就绪信号，回调在里程碑前抛错时只能等 90s 超时）；原生中断用例里事务内 `count` 的结局按调度接受「先跑完 / 被中断 / 事务结束后才交回」三种确定形态；两段闸门用例的失败收尾改为**反复放闸**直到全部操作落定（第二道闸门在第一道释放后才创建，放一遍会漏）；`SELECT 1` 失效探针挂住的用例以「60s 超时」作 RED 证据（修复后毫秒级返回）。
- 并发静态守卫补：`beforeEach.bind(null, setup)()` 的预绑定实参、套件体内声明的命名回调、`{ __proto__: { sequential: true }, ...opts }` 的未知自有键可能覆盖继承声明（不再误判串行）；完整属性链别名（`box.nested.opts`）、已解析命名回调的 hook 身份（被 await 的链不再误报）、`apply`/静态展开的实参还原、原型已确定串行时收口（不再把合法串行套件报成并发）、解构赋值左侧的重绑定目标；经容器属性读出的对象身份（`const box = { opts }; box.opts`）与「登记前被重新赋值的 hook 回调」（无法静态确认时响亮报告，不静默放过）；同文件唯一命名回调下钻。
- 并发静态守卫补：同文件唯一命名回调（`beforeEach(setup)` 下钻 setup 的函数体）、`for...of`字面量元素建立的别名（`for (const item of [opts])`）；条件表达式分支里的别名、数组展开（`[...[opts]]` 容器复制但元素身份不变，`[...opts]` 才是复制）、`Reflect.deleteProperty` 也算写入、catch 的解构绑定同样遮蔽 rest、timer 模块的默认导入；套件同写 `concurrent: false` 与 `sequential: false` 按串行判（不再误报并发）。
- 锁夹具：`close` 的**到达时刻**与 deadline 分开比（截止定时器迟到、close 先交付时，seed 不再把 exit 0 当按时完成、verdict 不报 OPENED 而报 TIMEOUT）；就绪信号必须被观察到在 `deadline` 之内（截止后才出现的 marker 不算）、失败描述统一带子进程 pid、子进程 close 未确认时保留夹具目录；「夹具隔离」回归改为单条自包含用例，故障注入用例的 Store 收尾放进 `try/finally`（断言失败也不泄漏实例）。
- 并发静态守卫补三处看不见的形态：`Object.setPrototypeOf` / `Reflect.setPrototypeOf` 换原型同样是写入（原型链上的 `concurrent` 对套件生效）；被更近局部绑定（块级声明 / 更近同名参数）遮蔽的rest 展开不再当转发边界；套件同写 `concurrent: true` 与 `sequential: true` 时按 Vitest 的解析判串行（此前把合法串行套件判红）。
- 并发静态守卫再补四种看不见的形态：**解构赋值**建立的别名（`[a] = [opts]` 之后写 `a`）、计算键是**逗号表达式**（`[('x', 'concurrent')]` 取最右值）、调度原语经 **timer 模块导入改名**（`import { setTimeout as later } from 'node:timers'`，含命名空间导入与 `.call`）、以及**解构声明**与 rest 参数同名时的遮蔽（`const { args } = …`）。
- 并发静态守卫继续补形态：**解构默认值**里的别名（`const [a = opts] = []`）、同时存在的**多个**timer 命名空间导入、vitest 的**命名空间导入** hook（`import * as vt from 'vitest'; vt.beforeEach(…)`）、更近的**解构参数**遮蔽外层 rest、以及**接入键**的逗号表达式（`it[(0, 'concurrent')](…)`）与声明侧同一条解析；并发豁免只对**测试登记**的 `.concurrent` 生效（换成 `describe.concurrent` 或选项形态顶掉同名用例不再被豁免）。
- 迁移形态判据认**命名空间导入**（`import * as cap from './capture.js'; cap.captureSinks(…)`）；并发豁免同时排除**参数化登记**（`it.concurrent.each(…)`）。
- 并发判据认 vitest 的**命名空间导入登记**（`import * as vt from 'vitest'; vt.it.concurrent(…)` /`vt.describe('x', { concurrent: true }, …)`）。
- 跨进程锁校验只接受**正常退出**的结论：校验器写出 `OPENED` / `CONFLICT` 后因信号（OOM /外部 kill）或非零退出而死时，残留 JSON 不再被采信；「没有结论」优先交回，点名退出状态与stdout/stderr（信号终止与非零退出两形态各有用例；删掉闸门即红）。
- 引擎失败判据的拒绝值形态两路钉住（`null` 与 `kind` 访问器抛异常）：交回值必须是**同一引用**。
- 并发静态守卫补：`sequence.concurrent` 的配置面按**值**判（`--sequence.concurrent=false` 是显式关闭，引号包裹的键名一样启用）；命名 hook 回调的**本地别名**（`const init = setup`）沿不可变初始化器追踪；`for (opts of […])` 改写被登记绑定本身才算写入（按收集前快照判，只读循环的新变量目标不再被误判）；`isMutated` 只缓存最外层求值结果（嵌套求值在别名扩张窗口里的半途结论不落缓存 —— 该深度判据无独立可观测用例，如实按结构性防护记录）。
- 迁移形态判据认**本地别名**（`const install = captureSinks`，含命名空间别名，沿已知初始化器追到不动点）；hook 的**常量元组展开**（`beforeEach(...hooks)`）照常下钻，解析不出的展开（参数 / 非字面量）**响亮报告**而不是当成「没有实参」；hook 回调的别名链**无法静态确认**（重赋值后 / 参数形参 / 非函数初始化）同样报告（Codex 第十三轮 P2）；使用点上**参数绑定遮蔽**同名执行体时按未知选项判（`it('x', body)` 的形参运行时可能是 `{concurrent: true}`）；同一段文本里**每一处** `--sequence.concurrent` 旗标都要看（`=false` 后面再启用不再被第一处遮住）。
- 纯文本扫描器在函数边界只跟随**会被交出的值**（表达式体 / `return` 表达式 / 被 `return`的变量初始化器 / 构造器 `this.x =` 字段）：立即执行的块体箭头里只用于变量声明、且从不返回的 `new Error` 不再被当成可见（判据用原始 `new` 节点，不用正在跨越边界的子节点）。
- 持锁者收尾统一走 `terminateHolder`：监听先挂再 `SIGKILL`，有界等待 `close`（stdio 与库句柄真放开后才交回）；宽限内没有 `close` 或 `kill` 自身抛错都**响亮失败**（后者原错误挂 `cause`），不再把「清理未确认」说成正常收尾。
- 变异记录（每条新增守卫删掉 / 改坏即红）：删本地别名决议 → 别名用例红；不展开常量元组 →元组用例红；不报告无法解析的展开 → 对应用例红；去掉参数遮蔽判据 → 遮蔽用例红；`matchAll`退回单次 `exec` → 多处旗标用例红；别名链 `null` 不报告 → 别名链用例红；删构造器 `this`交出判据 → 匿名类样本红；删 `flowsToReturn` 闸门 → 变量声明丢弃样本红；`terminateHolder`不等 `close` → 宽限用例红（promise resolved）；`stripCaseEnds` 退化为不剥离 → `EXPLAIN`CASE 用例红；预编译期探针不记账 → 提交误报成功；收尾只看 `stuck` → 探针已交回用例红。
- 分类判据回归（Codex第十四轮）：带注释/字符串关键字的 `range(nextval('s'))`只求值一次（基线语义：1行、下次取值2；旧分类路径实测2行/3，自动提交下还会内部断言失败）；`EXPLAIN ANALYZE SELECT 1 AS start`、`(ANALYZE) … AS "transaction"`不再被误拒；`EXPLAIN ANALYZE COMMIT` / `(ANALYZE) ROLLBACK`仍按词法判据拒收（判据自检：真驱动枚举了全部 type=10写法）。
- 锁夹具的「marker 就绪 → 锁对另一进程可见」按 helper 文档的竞态窗口处理（CI Node 22 job 实测两种模式各偶发一次 OPENED；本机含 CPU 压力无法复现、根因未定位）：新增有界等待`conflictWithin`（默认 5s 窗口、200ms 复查），窗口耗尽仍是 OPENED 照常判红；「锁晚到」用例用闸门把拿锁时机变成确定性的（marker 已到、锁未落盘时首查必为 OPENED，开闸后窗口内落到CONFLICT）；机制层用例用可注入读源钉住「窗口内继续等」「耗尽不得改写 OPENED」「TIMEOUT 不重试」。
- 端到端用例标题改用 `%s`（vitest 2.1.9 不替换 `$0`，此前 CI 失败时分不清是 READ_WRITE 还是READ_ONLY）。
- `terminateHolder` 在「kill 接受信号、失败只经原生 `error` 事件到达、随后宽限内 close」时，清理已确认后仍把原始错误交回（此前只检查同步抛出的 kill 错误，会把「信号没送达」吞成成功；Codex 第十五轮 P2）。
- 变异记录（第六十八轮）：去掉嵌套深度 → 嵌套注释用例红；`terminateHolder` 退回只看同步 kill错误 → error→close 用例红；`conflictWithin` 单次化 / 耗尽改写 OPENED / holder 永不拿锁 → 机制与端到端用例各红；全部恢复字节一致。
## [0.2.2] - 2026-11-12

> tag `v0.2.2` 指向 main `2354cdf`（GitHub / GitLab 双远端），已 publish 到 npm；
> 沙箱安装实测：`qiyu --version` = 0.2.2、`skill check` 退出 0。


> **本段的逐轮审查明细已折叠（2026-11-27）**：每条只保留一句结论；「N 处契约修正」批保留全部 N 条
> （每条约一行，`tests/docs.test.ts` 钉数词与条目数一致）。完整取证过程在 git 历史。


### 文档

- **文档一致性回写（PR5）：陈旧声明改实况 + 承诺收窄，四个文档 + 一处 skill 正文，配 13 条双向自检守卫**。（逐条明细见 git 历史）

### 修复

- **真实凭证端到端实测发现的会话导出两处硬故障 + 契约诚实性收敛（2026-11-07/08 多代理审计，每条发现先复现再改）**（逐条明细见 git 历史）
- **skill / 凭证 / CLI 输出的三十八处契约修正（2026-11-06 独立三路审查：skill 域 / auth 与凭证域 / cli 与输出域，24 条发现逐条先复现再改）**：
  · **`skill install` 与 `where` / `check` 对「受管文件集」的口径分叉**：install 把用户额外放进 skill 目录的任意文件也算成「可能被手工修改」并建议 `--force`，而 `--force` 又不管这些文件 —— 提示永远不收敛；`check --compare` 还会无端退 1。
  · **三条检查规则的释义与实现不符**：`table_name` 是「写了就红」（不查表是否存在）、`sql_sequence` 要求 SELECT 与 FROM 同时出现（`DROP TABLE` 不属这条）、`unknown_positional` 按命令 spec 域判定。
  · **`skill where --dir` 时把启动探测的结论套到本命令上**：启动探测不读命令行参数，定位不到实体时说的是「未安装/已过期」，而本命令的实体根本不来自探测。
  · **清单被占用时 `--force` 的效果被写成单一状态**：实测两种状态 —— 正文被手工改过时`--force` 只覆盖正文（status 报 updated），正文与包内一致时连 `--force` 也零写入（status 报 skipped）。
  · **`--profile` 不作用于凭证**：sync run / sync verify 的存储路径、机器人配置读的是`--profile` 档，凭证却只按环境变量 / 默认档取 —— 多档用户会拿 A 档的 key 去开 B 档的库。
  · **`auth login --profile` 写非 default 档后默认档名是否跟着改没说清**：行为（顶层默认档名不变）是刻意的，但文档没写 —— README 与 login 的字段说明补上「之后的命令仍须用`--profile` 或 `QIYU_PROFILE` 指向它」。
  · **顶层 `--help` 漏列 `auth login`**，而测试还用「未实现」把它钉死 —— 帮助清单与`command-tree` 用例同步补齐，测试改为按命令树集合对照。
  · **`auth login` 对已存在的 0755 目录的处理被文档说过头**：实测已有目录原样保留（不改权限，只对**新建**目录设 0700），文档 5 处收窄为「新建的目录 0700」，并新增用例钉住「不改已存在目录」。
  · **配置文件权限判据的文案窄于实现**：实现拒绝任何 group/other 权限位，文案只说「group/other 可写」—— 0644（可读）能通过提示却同样会泄漏 appSecret。
  · **`resolveCredentials` 的 `fromArgs` 形参是死参数**：没有任何调用方传过非空值，「预留的第三来源」只会让人以为凭证可以从命令行给。
  · **README 的脱敏承诺大于实现**：改写为「请求/响应链路」的输出都会脱敏，并明写边界 ——不扫描用户自己敲进 argv 的凭证（`auth login` 拒收 `--app-key` 正是为了这个）。
  · **配置文件权限警告的用例是空转**：原用例把 stderr 攒在内存变量里却断言别的东西，警告删掉也不红。
  · **帮助与 README 的 error kind 清单漏 `sync_not_run`**：三个帮助入口补齐，README 改成「常见值，不是穷举」并指向 `ERROR_KINDS` / skill `errors.md`，新增 `--help` 运行时断言。
  · **`api call` 的「不接受任何参数」与事实相反**：它接受 `--help` / `--pretty`。
  · **`auth login` 写盘失败的 hint 会把人引向不存在的路径**：配置路径由 `HOME` 固定、CLI 没有改路径的参数，旧 hint 却让人「检查路径」。
  · **纯空白凭证被当成有效值**：`' '` 是 truthy，一路穿到签名，服务端回 14001 ——报错点离真正给坏值的地方隔了一层命令。
  · **控制台地址一处写成唯一形态**：两种写法都有（有无 `admin` 段），以后台真实页为准，两处都列出；尝试浏览器核对未登录、无法实证，如实标注为未验证。
  · **`--help` 与合法参数同现被判「未知参数」**（8 个命令族）：`--help` 是帮助请求，追加的已知参数（如 `query --help --sql`）不该报未知。
  · **`--help` / `--version` / `--pretty` 三个伪命令互相不豁免**：`api list --pretty --help`一类组合会被一侧判成未知参数，三处统一按「全局选项任意次序」处理。
  · **退出码 1 但 stdout 仍是 `{ok:true,…}` 的路径没有机器可读标志**：skill check 两条路径（单文件检查与 `--compare`）都补了**真实的** `meta.exit_code` 字段与图例，写明「不要按 `error.kind` 分支、也不要用『有没有 error』判断检查是否通过，先看退出码」。
  · **`output.test.ts` 的 kind 覆盖不全且集合断言自比较恒真**：旧表只钉 9 个 kind、其对照组两边都是本文件常量（除自相矛盾外恒真）。
  · **`query --help` 的额外参数列表是自拼字符串**：空串会渲染成「冒号后空白」，且不点名取值。
  · **「可用：」清单一处列 `--pretty`、两处不列**：三处统一为同一份清单来源。
  · **`check --compare` 只比清单文件集**（Codex）：与 `install` 同款缺陷的第二处 ——包新增文件后，实体与包在旧子集上相等 → CI 的 `--compare` 退 0 漏报「装的是旧包」。
  · **`--profile` 拼错被报成缺凭证**（Codex）：凭证侧先按 flag 选档，拼错的档选不到凭证 → `auth_missing`（退 1），而真相是参数错误（退 2）。
  · **帮助模式的取值规则与正常解析不同源**（Codex 两轮）：`db tables --db --bogus --help`曾打印帮助并静默吞掉 `--bogus`；改成「取值不以 `--` 开头才跳过」后又把`query --sql "-- 注释…"` 的合法 SQL 判成未知 flag、且 `--db --help`（缺值）不报。
  · **EACCES 用例在 root / Windows 上假失败**（CodeRabbit）：收掉目录写位造不出EACCES，改用 `it.skipIf`（仓库既有约定）；
  · **`whoami` 漏了配置文件里的空白凭证**（Codex）：只查环境变量时，文件里的 `" "`被 `nonEmptyValue` 当成「有」→ `configured: true`，而 api/sync 会拒绝它。
  · **`writeWideConfig(mode)` 的 `mode` 没被用上**（CodeRabbit）：0602 / 0601 两条用例实际跑在 0644 上 —— 上面 A5 那条「两条用例钉住判据与措辞」在修复前是**假的**。
  · **文件集比对把「重复条目」当相等**（Codex 第四轮）：清单含重复条目并漏一个文件时长度恰好相等 → `check --compare` 退 0、`install` 的 `--force` 也跳过修复。
  · **`sync tasks --help` 用全族并集校验参数**（Codex 第四轮）：兄弟命令的`--full` / `--db` 被当成合法参数（退 0 打印帮助），而正常解析与 `skill check`都判非法 —— 运行时与契约校验又一次分叉。
  · **umask 077 下的夹具假失败**（Codex 第四轮）：`mkdirSync({ mode: 0o755 })` 会被进程 umask 收紧成 0700，断言 0755 的用例假失败 —— 夹具改为显式 `chmodSync`；
  · **受管条目直接 `readFileSync` 会挂死**（Codex 第五轮）：换成受管集哈希后，清单里一条被 **FIFO** 占住 → `readFileSync` 打开读端等写端 → `install` 与`check --compare` **无限阻塞**（实测去掉筛选后进程跑满 600s、`testTimeout`打不断同步读取）；被换成**指向目录外的符号链接**则读取跟随、可能误判「正文一致」。
  · **README 的 `--profile` 建议对部分命令不可执行**（Codex 第五轮）：`api *` /`auth whoami` / `sync tasks` 都**不接受** `--profile`（逐个实测退 2），原文「在每条命令上写 `--profile staging`」是做不到的动作。
  · **接受清单里错列了 `sync uninstall`**（Codex 第六轮）：它只接受全局 flag 与 `--yes`（实测 `sync uninstall --profile staging` 退 2）—— 照新文档执行必然失败。
  · **清单文件自身是 FIFO 同样挂死**（Codex 第六轮）：上一处只挡住了受管正文，`readManifestSafe` / `readManifestStrict` 仍直接 `readFileSync` 清单 —— 清单路径被FIFO 占住时 `skill install` / `where` / `check --compare` 全部无限阻塞。
  · **`auth login` 的空白变量 hint 建议 `unset` 后重跑**（Codex 第七轮）：login 只从环境变量读、不回落配置文件（实测：`unset` 后重跑必然是「缺少 …」退 2）—— 照 hint 执行解决不了问题。
  · **whoami 的空白配置键 hint 建议「删掉这个键」**（Codex 第七轮）：`credentials`块要求 appKey / appSecret 同时是非空字符串，只删一个键会让 `parseConfig` 拒绝**整份配置**（实测：按旧 hint 操作后 whoami 变成「配置文件读取失败」，api/sync也读不到其它档）。
- **查询 / 存储 / 元数据命令的十五处契约修正（2026-11-05 第二路独立审查，三路探子 + 探针实测 + 十余轮双路收敛）**：
  · **执行期的文件访问与扩展加载被误报成「internal，请报告此问题」**：layer2 拦截（`sniff_csv` 这类在执行期才碰文件的函数）与 `Extension Autoloading Error` 只判在prepare 期，执行期 catch 一律包成 internal —— 用户拿到的是「请报告此问题」，而真相是「沙箱拦截了它，换个写法就能跑」。
  · **写者撞锁把持有者说成「写进程」**：实测 DuckDB 是「写者独占 / 读者共享」，一个READ_ONLY 会话同样挡住写者；旧文案让 Agent 去等一个并不存在的同步任务。
  · **库文件已损坏没有归因**：截断（`Could not read enough bytes from file`）与页校验和（`Corrupt database file: computed checksum` 不同）两类报文此前既不匹配权限、也不匹配「非 DuckDB 文件」，落进各命令的兜底 —— `store status` 说「请用 store status 检查」（拿自己查自己）、`query` 说「跑 store init」（对损坏文件同样打不开）。
  · **`mask_warnings` 图例只讲了一半来源**：该键还装 `GROUP BY` / `DISTINCT` 压平、`query()`/`query_table()`/`COLUMNS()` 嵌套、非敏感列按值形态误改 —— 图例改为按「缺口 / 副作用」两组穷举并声明「包括但不限于」。
  · **`GROUP BY` 别名列漏掉分组失真警告（判据只看分组键）**：`SELECT userPhone AS p … GROUP BY p` 的输出列不叫 `userPhone`，判据只看输出列名 → 只剩「别名缺口」一条，而「3 个号码被压成 1 行」一个字不提。
  · **`db describe` 的 `time_column` 图例路径错位**：枚举翻译挂在 `time_column` 上（实际在 `time_column.kind`），而 `time_column: null`（没有声明时间列）没有释义。
  · **OOM 报文透出沙箱里必然失败的 `SET` 建议**：DuckDB 的「Possible solutions」三条 SET在只读沙箱（`lock_configuration=true`）里全部报 `configuration has been locked`。
  · **时间过滤静默丢掉脏时间值**：`query --table --since/--until` 的 WHERE 里带形态谓词，脏值行不进 `rows`、不进 `data_coverage`，而 `db tables` 对同一张表会报数量 —— 现在`query` 也点名数量并说明它们被排除（没有时间过滤时不报：那时脏值行照常返回）。
  · **元数据命令的超时 hint 建议了它们没有的参数**：`db tables` / `db describe` /`stats fields` 共用 `query` 的「缩小时间范围或加过滤条件」，而它们不接受任何过滤参数。
  · **带正则元字符的别名会让脱敏阶段崩掉**：`SELECT userPhone AS "p(" … GROUP BY "p("`的查询本身已成功，`wordHit` 却把别名直接拼进 `new RegExp`，`\bp(\b` 抛 SyntaxError ——整条命令报 internal、一行数据都拿不回来（`AS "[x"` 同）。
  · **分组判据不认子句的作用域**：`GROUP BY` / `DISTINCT` 的起点取的是**第一个**匹配，而它可能在子查询里 —— `SELECT userPhone … FROM (SELECT any_value(userPhone) …GROUP BY session_type) t GROUP BY userPhone` 只看到内层那次分组，外层真正把手机号压平的那一次反而漏报（Codex 第四轮 P2）。
  · **表达式别名不产生分组警告**：别名解析只认「列名紧跟别名」，`SELECT lower(userPhone)AS p, COUNT(*) … GROUP BY p` 实测按 `lower(userPhone)` 分组、脱敏后两个号码塌成一行，却一条警告都没有（Codex 第四轮 P2）。
  · **`DISTINCT` 判据既不看作用域、也丢了过去重键**（两个方向都错）：`WHERE x IN(SELECT DISTINCT x …)` 里的内层去重被当成外层 `DISTINCT`，拿外层选择列表判完就对外层投影的敏感列谎报分组失真（CodeRabbit 第五轮 minor）；而 `DISTINCT ON (…)` 的去重键是`ON (…)` 里的**列**、不是整张选择列表 —— 收敛作用域时把 `(ON\s*\()` 的捕获组写成非捕获组，于是 `SELECT DISTINCT ON (session_type) userPhone …`（实测按 session_type去重）被误报（Codex 第五轮 P2）。
  · **撞锁提示里残留「写锁」自我否定**：写者撞锁的 hint 前半句写「正持有该数据库**写锁**」，后半句又说持有者可能是只读会话 —— READ_ONLY 持有的是共享锁，前半句把同一个错误归因带了回来（CodeRabbit 第十三轮 minor；测试只锚后半句，所以一直没发现）。
  · **`SELECT DISTINCT(userPhone)` 无空格写法零警告**：两处 `DISTINCT` 正则都要求 `\s+`，而 DuckDB 实测接受无空格写法并去重（3 行 → 2 行）—— 这条查询会一条警告都没有，比改动前的判据（任何 DISTINCT + 命中列名即报）还退步（CodeRabbit 第十四轮 minor）。
- **同步与调度的十处契约修正（2026-11-05 独立审查）**：
  · **launchd 的 Weekday 被整体后移一天**：cron 与 launchd 是**同一套**周几编号（man launchd.plist：「0 and 7 are Sunday」，1 = 周一），旧代码 `v + 1` 让「周一执行」装成周日，**每条按周计划都错一天**；而测试把错误行为钉成了期望值（断言 cron 1 → launchd 2）。
  · **`sessions.export` 的缺 id 行造成整窗回滚**：缺 id 行此前留到 enrich 才丢，而`apiCount` 按**丢弃前**的行数取好 —— written < expected → 整窗 count_mismatch回滚（连正常行一起丢），gap 只说「应写 N 实际 M」不点名成因。
  · **cron 分隔符只接受空格与 Tab**：`trim()` / `split(/\s+/)` 会把 CR/LF/U+00A0/U+2028 当空白放过，而 schedule 原文又原样进 crontab 兜底行与回显 —— 实测`0 0 *\r* *` 解析成合法 5 段、兜底行里是字面 CR（cron 整行失效），`0 0 * * *\n` 把一条计划劈成两行。
  · **linux 卸载把 daemon-reload 跑在删文件之前**：命令层是「跑完 commands 再删文件」，于是 reload 的仍是即将被删的 unit，删完后没人让 systemd 忘掉它（notes 却写着「再删除 unit 文件并 daemon-reload」）。
  · **schtasks 分钟计划的相位漂移**：`/SC MINUTE /MO N` 缺 `/ST` 时起始时刻取「本机当前时刻」，`*/30` 会装成「安装那一刻 + 30 分」的相位（14:07 装 →:07/:37），而 cron 是 :00/:30。
  · **schtasks 每月计划用多日 `/D`**：`/SC MONTHLY /D` 只接受一个日期（文档原文），`0 0 1,15 * *` 此前被 join 成 `/D 1,15`，dry-run 先给出一个装了也会被拒的计划。
  · **systemd `ExecStart=` 孤立一个 `;` 未转义**：裸 `;` 是命令分隔符，会把一条ExecStart 劈成两条命令（systemd.service(5)：「An argument solely consisting of";" must be escaped, i.e. specified as "\;"」）。
  · **快照任务不用 `apiCount`**：windowed 与 `sync verify` 都把它当配对核对基准，快照只用 `kept.length` —— 同一字段三条路径三种读法，上游声明多于解析结果时只有快照静默吞掉。
  · **四处图例口径**：`rows.written` 补「快照的 count_mismatch / write_failed 记 0（偏小而非偏大）」并修正 README「落库行数」的绝对说法；`rows.fetched` 改为「进入引擎的行数」并点明 fetch 侧丢弃行不计入；`range_status.pending` 的「每轮开跑就置 pending」收窄为「有可执行窗口的轮次」；`commands[].command` 点明是 argv空格拼接、不能直接粘进 shell（win32 的 `/TR` 本身就是命令串）。
  · **同一窗的两类缺口互相覆盖**：`sessions.export` 既可能缺行（`row_missing_key`）又可能缺尾部标记行（`export_fixture_unreported`），旧实现让后者「让位」，消费方按`gaps[].reason` 分支时永远漏一类；而 `sync_gaps` 主键 `(dataset, range_start)` 也让两条提示在落库时互相覆盖。
- **注册表与 api 图例的九处契约修正（2026-11-04 独立审查）**：
  · **`export.session` / `export.session.check` 的唯一载荷被丢弃并谎报「无数据」**：设计稿 §7.5 实测两者的成功载荷就是 message 原文（任务 key / 下载链接），同步流水线也按此实现；但注册表把它们登记成形状 A（载荷在 data），而响应里没有data —— `api call` 输出 `"data":null, "not_found":true, "warning":"接口返回成功但无数据"`，Agent 完成导出创建后拿不到 key。
  · **`export.*` 四个文档外接口的 body 参数表是空的**：生成器对它们硬编码`params: []`、`body_kind: 'none'`，而 create/check 的 body 是必需的、流水线就在发。
  · **`icoutcall.history.team` 的路径与 seat 完全相同**：设计稿两处记载 team 是独立路径`/ipcc/history/team`、载荷为对象（55 字段），而注册表沿用了文档页重复项（与 seat同路径、信封 C 数组）—— 按旧登记调用会把 team 的 body 发到 seat 路由、静默拿到坐席数组。
  · **`api list` 的 `verified` 图例把「实测范围」全指给每行 note**：53 条 verified:true里 42 条没有 note，Agent 无从判断。
  · **`path` 图例说 null 路径「仍可能是本方可主动调用的」**：加载器强制`callable:true` 必有 path，该组合不可达。
  · **`body_kind` 图例说非 json「原样透传」**：实现恒 `JSON.stringify` +`application/json`，xml/multipart/text 的原始字节无法表达（`--body '<xml>'` 直接退出码 2）。
  · **`params[].type/required` 的强制范围漏了 body_kind**：`validateBody` 对`bodyKind !== 'json'` 直接早返回，`kefu.add`（xml）传 `{}` 不报缺必填；图例却承诺「缺必填拒绝」。
  · **`warnings` 图例把 `missing_required` 列为告警 kind**：它是硬拒绝（退出码 2、错误信封），永远不进 warnings。
  · **`not_found` 图例漏掉 message 载体与宽松模式**：形状 C 或 envelope 未登记时，message 能解析成 JSON 且解析结果为空同样置位。
- **核心请求/错误/存储写入的九处契约修正（2026-11-04 独立审查）**：
  · **配置文件解析失败会回显文件内容（安全红线）**：`readConfigRaw` 把 V8 的`JSON.parse` 原文拼进错误（实测 `Unexpected token 'X', "FAKESECRET..." is not validJSON`）——配置文件里就有 appSecret，等于把凭据前若干字符写进 stdout。
  · **HTTP 429 被当成「可能已执行」的网络故障**：429 是服务端在执行业务逻辑**之前**拒绝的限流（肯定没执行），却被归 `network` —— 危险接口收到「请求可能已被服务端执行，重发会再执行一次」的反向劝阻，且不带任何等待建议。
  · **限流 hint 把「实测无限频」说成「未登记」**：`limitFor` 把两者压成同一个 null，5 个显式登记为 `null` 的接口（如 `export.session.check`）撞限流时被告知「未登记在本地限频表」——与 `api schema` 的 `rate_limit` 图例（「null = 实测过，确实没有」）直接矛盾。
  · **`14004 appId not bind` 被说成「核对字段名与类型」**：真实成因是账号未绑定公众号，改参数与重试都无效。
  · **`retryAfter.source:'local'` 的注释断言「交付形态不可达」**：`qiyu sync run` 在同进程对同一路径反复 `call()` 时就会撞上本地令牌桶（`pace.ts` 专为它而写），注释会让后续维护者把它当死值。
  · **`--no-validate` 的 usage 只说「关闭 body 校验」**：它实际还关闭别名改写与warnings（spec §九 验收 19 的既定语义）。
  · **未知接口 id 的 hint 指向默认 `api list`**：默认列表只含 136 条可主动调用接口，入站接口与不可调用项要 `--all`。
  · **`integer` 类型校验放行 1.5**：只判 `typeof === 'number'`，小数 id/页码静默通过，而图例承诺「类型不符是软告警」。
  · **同批重复主键的 upsert 结果取决于 batchSize**：DuckDB 多行 `INSERT ... ON CONFLICT`在同一语句内遇到重复键保留**第一条**，逐条写入则后一条获胜。
- **#63 新增图例的自查修正：params 的「通道」谎言、recorded_at 形态说反、rows.written 记法（2026-11-04）**（逐条明细见 git 历史）
- **反向图例覆盖：18 个带图例的命令补齐「输出 ⊆ 图例 ∪ 自明键」，下沉到元素层（HANDOFF #38 挂账，2026-11-04）**。（逐条明细见 git 历史）
- **报表空载荷漂移守卫：`{}` / `[]` 不再被当合法空窗（HANDOFF 报表层 #6，2026-11-04 真实上游采样）**。（逐条明细见 git 历史）
- **sync 行丢弃留痕：缺主键列的行不再静默消失（HANDOFF 报表层 #5，2026-11-03/04）**（逐条明细见 git 历史）
- **skill install/where/check 五处契约不诚实（独立审查 #9–#13，2026-11-03，逐条真实 CLI 复现）**（逐条明细见 git 历史）
- **报表/窗口五处数据完整性缺陷（独立审查 agent「报表与窗口数学」路线，2026-11-03，逐条探针复现）**（逐条明细见 git 历史）
- **七处错误出口 / 限频闸门缺陷（独立审查 agent 第六轮，2026-11-02，逐条真实命令复现后修）**（逐条明细见 git 历史）
- **三处「说的和做的不一致」（独立审查 agent 第四轮，2026-11-02）**（逐条明细见 git 历史）
- **同一族缺陷的另外两个载体 + 一处文案分档（Sourcery 复审与独立 agent 第五轮，2026-11-02）**。（逐条明细见 git 历史）
- **四条错误分类判据（本轮第二批落点）之外，另有五处独立缺陷**（均由独立审查 agent 发现并复现）（逐条明细见 git 历史）
- **同一形态的第三批落点：四条错误分类判据也是裸子串判，能被列值与 SQL 回显仿冒**。（逐条明细见 git 历史）
- **撞锁判据的子串搜索把「路径里含 `Conflicting lock` 的非 DuckDB 文件」判成撞锁**。
- **`db` / `stats` 的「未知参数」把空串渲染成隐形**。`query` / `api` 早走 `describeArgs`（空串渲染成 `''`），`db` / `stats` 共八处仍是裸 `join(' ')` —— `db tables ''` 得到「未知参数：」冒号后一片空白，退出码 2 的全部价值（「改哪里」）丢失。八处统一改走 `describeArgs`。
- **`sync run` 的 `tasks[].gaps` 图例用位置指代「后四个 reason」**。
- **`tests/store-field-notes.test.ts` 的文件头与文件内断言互相矛盾**：头部注释写「`db tables`只列业务表、两边数量不同」，而下方用例 `expect(dbNames).toEqual(storeNames)` 早已证伪（实测两边都含内部表、都是同一组）。
- **DuckDB 报文回声污染：用户数据与用户 SQL 能把错误伪装成「查询超时」或「沙箱拦截」**。（逐条明细见 git 历史）
- **`store status` 遇到库里有未声明的表时整条命令失败（`未知表：stray_table`，退出码 2）**。
- **`TYPE_NAMES[21]` 写成 `INSTALL`，驱动枚举里 21 是 `LOAD`**。
- **skill 正文 `errors.md` 仍教「结束边界不得晚于今天零点」**。
- **只读库前置检查的三份副本收敛到 `src/commands/store-precheck.ts`**。`db` / `sync` / `store` 各自维护一份 `statGuard`（不存在 / 权限 / 非普通文件）与 `schema_version` 缺表探测，`store init` 还把命名管道、设备等特殊文件一律报成「是目录」（`!isFile()` 覆盖四种成因，文案只写了一种）。现在七个读命令对目录 / FIFO / 字符设备 / 父目录 `chmod 000` / 不存在 / 空库 / 他人库给出逐字相同的 hint，特殊文件报「不是普通文件」。
- **三条恒真的漂移守卫**（独立审查发现）：`tests/docs.test.ts` 的「补全承诺限定末残段」反锚用的锚句 `由下轮日对齐` 已不在正文里，循环零次迭代；`tests/commands/command-tree.test.ts`的「first 只许在第一槽位」在真实树上零次迭代（没有命令有两个槽位）；README tables 形态断言的备选正则 `/name.*rows/` 会撞上无关段落，删掉被守卫的原句仍绿。
- **同一起因、两个命令族、两种说法：「打开库文件失败」的解码规则收敛到单一实现点**。
- **`store` 的权限错误归因是死的：真实 EACCES 拿到「数据库执行期错误」的 hint**。
- **撞锁用例的 `catch` 把断言失败说成平台竞态**（`tests/store/duckdb.test.ts` 读/写两条）。
- **只读接口实测收口（20 个）：A6 的 `verified:false` 从「全都未实测」变成「逐个如实登记」**。（逐条明细见 git 历史）
- **只读诊断 hint 不带存储选择：照做会去读默认库，Agent 据此断定「表真的不存在」（#45 边界 ②）**。
- **反向图例覆盖不完整（#38 挂账）：`stats fields` 的 `table`/`sentinel` 与 `query` 的 data 字段无释义，`api schema` 无「输出 ⊆ 图例」方向**。
- **README「尚未实现」清单的测试是假护栏；`auth` 字段可能与「无条件签名」矛盾；README 横幅陈旧**。
- **恢复命令的 hint 不带存储选择：照做会在默认库上建库/同步，原问题原样保留**。
- **`db describe` 缺表时给的成因是错的：`表 X 在库中不存在（未同步或未建库）`——两个成因都到不了这个分支**。
- **`sync run --since ''` / `--until ''` 被静默当成「没给区间」，`--full --since ''`因此绕过互斥守卫跑了一次全量重刷**。
- **空串存储环境变量：`QIYU_DB_PATH=` 让配好的 `store.path` 失效，且报错谎称它也是空的**。
- **空串档名：写凭证的命令与读凭证的命令解出两个不同的 profile**。
- **`sync run` / `sync status` 的 `watermark` / `last_synced_at` 没有释义，而它们是 UTC `Z`形态、与同一行里的 `resolved_range`（`+08:00`）写法不同**。
- **`api schema` 的图例键 `auto` 指向一个不存在的顶层字段（真实字段在 `params[].auto`）**。
- **`sync status` / `sync verify` 的图例键全是裸字段名，按图例路径在输出里什么也找不到**。
- **`store --help` 声称「CLI 不会自动创建配置文件」，而 `auth login` 会创建它**。
- **`skill check` 三种形态都没有图例，`violations[].rule` 是 10 值闭集**。（逐条明细见 git 历史）
- **`api call` 是最后一条没有图例的成功命令；README 还把它当成「只有 `{ok,data}`」的例子**。（逐条明细见 git 历史）
- **`sync install` / `sync uninstall` 的四种输出都没有图例，且 `commands[].ok` 是三值**。（逐条明细见 git 历史）
- **`sync uninstall --yes` 在 Windows 上什么都不做，还报告「未安装」（写图例时发现的真 bug）**。
- **最后三处无图例的输出：`skill where` 的 `cli_contract_version`、`--version`、`auth login`**。（逐条明细见 git 历史）
- **`store init` / `store status` 无图例，且 README 把两者的 `tables` 形状说成同一个**。（逐条明细见 git 历史）
- **`db describe` / `db tables` 把「声明」与「实况」混在同一层输出里，字段名不区分**。（逐条明细见 git 历史）
- **`query` 的 9 个 meta 键全仓无释义，其中三处的字面与事实不符**。`query` 是 skill 协议指定的主查询入口，而它的 `meta` 此前**一条释义都没有**（README 有散文，但 Agent 读的是 stdout）。（逐条明细见 git 历史）
- **`sync status` 的 `range_status` 两个取值字面与事实相反，且四个命令的状态位全仓无释义**。（逐条明细见 git 历史）
- **`stats fields` 是唯一没有 `meta.field_notes` 的读命令，`declared` 的机器值域全仓无释义**。
- **`declared.higher_is_better` 恒为 `null` 却没有任何出处**。
- **「清单缺失/损坏」的 skill 提示只推荐了一条只在半数成因下收敛的动词**。
- **`skill where` / `skill install` 的状态取值全仓无释义**。
- **`gaps[].reason` 与 `drift[].kind` 的取值全仓无图例**。
- **配置键路径在文档与提示里写不全，照做会被 CLI 自己的校验拒绝**。
- README 补上**配置文件的完整结构示例** —— 此前全仓没有一处给出它，这正是上面那类简写能长期存在的土壤。
- **同一个危险状态，两条路径两种行为：含凭证且权限过宽的配置只被其中一条如实报告**。
- `config_insecure` 的 hint 里路径**加 shell 引号**：配置路径来自 `HOME`，而 `HOME`可以含空格（`/Users/John Doe`）。
- README 的权限规则段补上**例外与边界**：不读配置的命令（`--version`、`api list`、`skill where`、`sync tasks`）不受影响；`auth login` 是唯一例外，它把已有文件重写为`0600` 而非拒绝（马上要写入新 secret，拒绝没有意义），写完自检不合格才报。
- README 成功信封段原写「**三个键恒在**」（`ok`/`data`/`meta`），与实现相反：`ok()` 在没有元数据时**故意不输出 `meta`**（`tests/output.test.ts` 把"未提供 meta 时不输出该键"钉成契约）。
- **拼错的 profile 名静默回落到默认库**。
- **2026-11-09/10 三路只读审计：查询/统计 8 条、CLI/凭证 3 条、同步 6 条，逐条复现实测后修正**（逐条明细见 git 历史）
## [0.2.1] - 2026-10-26

### 新增

- `qiyu skill where` 输出补**已安装正文**的版本元数据：`data.entity.installed = {version, skill_contract_version, compatible}` 与`data.cli_contract_version`；不配套时进 `meta.warnings` 并点名两个号。
- `skill_contract_version` 递增到 **2**：`SKILL.md` 新增了「用 `skill where` 判断配套」这一整段协议，且新正文**依赖**上述 `skill where` 新字段 —— 0.2.0 的 CLI 没有这些字段，契约号不动的话新旧组合会被判成「配套」（spec D6：正文结构性改变才递增）。

### 修复

- `qiyu sync --help` 曾把 `**至少成功同步过一次**` 原样打到终端（help 是纯文本，不是渲染后的文档）；`api call` 的 GET 守卫抛错文案同样含 `**`，经 catch 进 stderr。
- 用法错误与抛错文案的「无 Markdown 标记」规则此前只被 api/auth/cli 三个文件的哨兵表覆盖（全仓 `usageFail` 调用点有 117 处），新增全仓静态扫描（`tests/plaintext-channels.test.ts`，覆盖 `usageFail` / `throw new Error` /`process.stderr.write` / `*_USAGE` 的字面量，含跨行 `throw Object.assign(` 形态）。
- 补上 6 个此前**零覆盖**的用法错误分支（`api schema` 四条、`auth login` 的参数分支、`cli --version` 的额外参数守卫），以及注册表 `pageId` 的两条抛错分支（它们原来的断言是子串匹配，加星号照样通过）。
- 不配套警告曾建议 `qiyu skill install` —— 实测跑完是 `skipped` + 零写入，正文与警告都不变（正文一改，实体哈希就与包内不同，不带 `--force` 一律跳过）。
- `skill where` 的 `entity.installed` 键此前在实体不可用（缺失/非目录/检查失败）时整个消失，调用方拿到 `undefined` —— 与 SKILL.md 定义的 `null`（判定不了）是两种不同的沉默。
- 契约号与正文的绑定此前只靠测试从 `SKILL_CONTRACT_VERSION` 推导期望值 —— 改了正文忘了递增契约号，测试照样绿。
## [0.2.0] - 2026-10-25

### 新增

- 契约小件（G1 第一批，2026-10-24）：
  - 限流错误新增 `retry_strategy: "switch_to_local"` 与 `fallback: "qiyu query --table <表>"` ——
    仅 `api call` 撞限流且接口非危险、有同步任务映射、本地库文件存在时出现；多表接口在 `hint`
    点名其余表，并明确「表存在 ≠ 已同步/覆盖窗口」。无映射/探测失败时两个键都不出现，
    原始限流错误原样返回
  - `api schema` 输出 `rate_limit` 三态（缺键 = 未登记 / `null` = 实测无限频 / 对象含 `scope`），
    `RateLimit.scope` 27 行全部 `'endpoint'`（按路径独立，无全局配额实证）
  - `api list` 输出 `category`（Apifox 文档目录；4 个文档外接口无该键），`EndpointSpec.category`
    补类型与加载期校验，`field_notes.category` 说明它不是稳定契约
  - `call()` 的 GET 分支：GET 不带 body 发送（签名 `md5('')`），GET + body 在本地报用法错误
    （不静默丢弃）；`api call` 侧由 `assertGetHasNoBody` 先行拦截
- `--pretty` 已实现（G1 第二批，2026-10-24）：输出缩进 JSON（人类可读）。写在具体子命令之后
  （如 `qiyu api list --pretty`）；用法错误仍是紧凑 JSON。各命令在原「显式拒绝」位置开启开关，
  错误次序逐字保留；`REJECTED_FLAGS` 清空但 rejected 机制与 `skill check` 的 rejected_flag
  规则保留
- `qiyu auth login [--profile <name>]` —— 把**环境变量**里的凭证写入配置文件（G1 第三批）：
  合并保留该 profile 下的 `store`/`robots` 键、原子写（`0700` 目录 + `0600` 临时文件 +
  `rename` 换入）、符号链接拒绝、**绝不回显**凭证。不接受 `--app-key`/`--app-secret`
  （命令行参数会留在 shell 历史与 `ps` 输出里）
- 凭证来源扩为**环境变量 > 配置文件**两个来源，`api call`/`sync run`/`sync verify` 三处
  共用同一份合流逻辑（`credentials-source.ts`）：env 缺哪一项才读文件，超集时不读
- 新增错误 kind：`config_insecure`（配置文件含凭证却权限过宽 —— group/other 可读，或父目录
  可被整体替换 —— 退出码 1，重试无用）。**不含凭证**的文件维持「只在 stderr 警告、不阻断」
- `auth whoami` 输出补 `source`（`env`/`file`/`mixed` 三态）与 `robots`（配置里的
  robotId → 显示名映射，未校验有效性）；后者是 `sync run` 知识库类目任务的**兜底驱动源**
  （`store.options.knowledgeRobotIds` 优先，向后兼容）

- 注册表补全至 154 条接口（150 个文档页 + 4 个文档外接口），并新增每接口的 `params/` 参数表。
- `qiyu api schema <id>` —— 查看接口请求参数表与响应形状
- `api call` 的 body 分级校验
- `store init` / `store status`（`qiyu store init` / `qiyu store status`）—— 初始化本地数据库（DuckDB）与查看各表行数
- `qiyu db` / `qiyu query` / `qiyu stats` —— 本地数据仓库的查询接口（E 子项目）：
  - `db tables`（25 表清单 + 粒度 + 行数 + 数据时间范围 + PII 列）、`db describe <表>`
    （列/类型/可空/敏感标记/观测枚举/时间列/单位）；声明与实况不一致逐条进 `meta.warnings`
  - `query --sql` —— 任意只读 SQL，**三层只读沙箱缺一不可**：语句白名单
    （单条 + `prepare().statementType` ∈ {SELECT, EXPLAIN}；`DESCRIBE`/`SHOW` 实测归入
    这两类的类型值故一并放行）、每实例首次连接
    `SET enable_external_access=false` + `SET lock_configuration=true`（含 `memory_limit` 加固
    与自检）、实例 `access_mode=READ_ONLY`；
    另有行数上限（默认 1000）、`--timeout`（`conn.interrupt`）与按 reader 多读一行的准确截断
    （不做 SQL `LIMIT` 包装——那需要剥尾分号/尾注释，`SELECT 1; -- x` 会炸）
  - `query --table` —— 受约束通道：`--since`/`--until` 按时间列三形态（`iso-day` 向下取整到
    上海自然日 / `iso-instant` 字符串比较 / `epoch-ms` `TRY_CAST`）生成谓词，
    `--group-by` 列闭集校验（敏感列拒绝）、`resolved_range`/`data_coverage` 回显
  - `stats fields <报表>` —— 指标自描述：`declared`（每条带 `source`：设计稿实测 / 命名推断）
    与 `observed`（`rows_present`/`minus_one`/`nulls`/`min`/`max`）分离，`-1` 哨兵明确呈现为
    「无数据」而非负数比率，`unknown_fields` 如实列出判不出单位的字段
- 查询默认脱敏：`query` 两条通道默认按 `TABLES.sensitive` 脱敏（手机号/邮箱/IPv4 按形态打码，
  其余整值 `<已脱敏>`），`--no-mask` 才输出原始值（并追加 PII 风险警告）；`meta.masked_columns`
  只记**实际被改写**的列，`--sql` 通道的别名绕过缺口与 payload 缺口（`payload` 不做列名级，
  姓名/地址等无格式 PII 会原样输出）都进 `meta.mask_warnings`
- 新增错误 kind：`query_timeout`（`--timeout` 触发 `conn.interrupt`，退出码 1）
- 查询无 schema 迁移：`TABLES` 的元数据扩展（`grain`/`timeColumn`/`observed_enum`/`unit`/`note`）
  是纯 TypeScript 侧声明，不进 DDL、不新增迁移条目，旧库无需任何操作即可查询
- `Store` 抽象与 DuckDB 后端、`~/.config/qiyu/config.json` 存储配置支持
- 新增错误 kind：`store_locked` / `store_not_initialized`（退出码 1）
- `qiyu sync` —— 本地数据仓库同步引擎（`sync tasks` / `sync run` / `sync status` / `sync verify` / `sync install` / `sync uninstall`）：
  21 个任务覆盖维度/报表/工单/会话/知识库数据集，增量水位与断点续跑、缺口落 `sync_gaps`、
  `pending/complete` 区分「未同步」与「空数据」、水位与数据落库同事务、
  会话导出 create→poll→download→unzip→parse 流水线、`sync verify` 快照三方一致性核对
- `sync install` / `sync uninstall` —— 跨平台定时调度（macOS launchd / Linux systemd user / Windows schtasks），默认 dry-run，`--yes` 才写入/删除；安装前置要求**至少成功同步过一次**（全败的 run 不算）
- 新增错误 kind：`rate_limit_local`（本地限频冷却，`retry_after` 精确到毫秒且跨进程持久化）
- 同步引擎零常规运行时依赖：会话导出的加密 zip 解压走 Node 内置 `DecompressionStream`；`fflate` 降为开发依赖（仅测试夹具合成 zip 用）——`@duckdb/node-api` 仍为可选依赖
- `sync status` 输出上次成功覆盖区间（`resolved_range`）与逐条历史缺口（`gaps`）；`sync run` 的 `gaps[].range` 统一为 `+08:00` ISO 形态，并在请求区间早于接口可得下界时给出 `notes` 提示
- 新增错误 kind：`sync_not_run`（尚无成功同步的证据，退出码 1）——此前只在运行时以字符串出现、不在 `ErrorKind` 联合里
- `sync tasks` 输出每表的 `sensitive_columns`（PII 列清单）；会话/工单表的 `payload` 列（整行 PII 的完整副本）标注为敏感（含 `ticket_logs.payload` —— `ticket.log` 行携带邮箱清单/处理人与日志正文）
- 会话导出核对尾部标记行（导出自己声明的窗口）：标记窗口不覆盖请求窗口 → 该窗显式失败（水位冻结、不落库）；标记缺失 → 记 gap `export_fixture_unreported`；标记窗口宽于请求 → 记 gap `export_window_mismatch`
- 同步 schema 迁移 v9：`sync_state` 补 `resolved_range_start`/`resolved_range_end` 两列
- `store_not_initialized` 的 hint 统一为 `qiyu store init`（C1 与同步引擎同口径）
- CI（`.github/workflows/ci.yml`）：push/PR 到 `main` 时对 Node 20.12（engines 下限）、22（维护期 LTS）与 24（当前 LTS）跑 `npm ci` → `npm run typecheck` → `npm test`；此前仓库无任何 CI，测试只在本地跑
- CI 增加**发布产物门禁**（`npm run check:pack`，只在 Node 20.12 矩阵项跑）：用
  `npm pack --dry-run --json` 断言 skill 正文逐篇在包内、`dist/postinstall.js` 存在、
  `dist/core/edition.js` 的版本已注入且与 `package.json` 一致 —— 防「构建脚本退化时功能测试
  仍全绿、发布包静默缺文件」（测试直接 import `src/**`，从不触碰构建产物）
- Node 下限由 ≥20.10 修正为 **≥20.12**：会话导出的 zip 解压用 `DecompressionStream('deflate-raw')`，该格式 Node 20.12 起才被接受（20.10/20.11 抛 `format is invalid`，CI 在 20.10 上实测 11 个 pipeline 用例失败后确认）；此前的 `engines` 声明与实现不符
- 同步引擎修复：请求区间**整体**早于接口下界时（如 `--until` 指向 40 天前），此前从哨兵起点 0 按 31 天切片会切出数百窗（702 窗实测），首窗被 op 守卫拒绝、其余各发一次无意义调用（生产上 opStart 被服务端静默钳制）——现收成单窗直送守卫，显式失败一次、gap 可见
- **F 子项目（Skill 化）**：
  - `qiyu skill install` —— 把 skill 正文装到实体目录（默认 `~/.agents/skills/qiyu`）并链接进已存在的 Agent skills 目录（`claude-code` / `codex`）；幂等（正文一致不动正文；清单缺失/损坏时补写清单）、`--force` 才覆盖、`--dry-run` 只输出计划；点名的 agent 目录不存在时**不替用户创建**，只进 `meta.warnings`；实体目录定位为 `--dir` > `QIYU_SKILL_DIR` > `npm_config_qiyu_skill_dir`（postinstall 的安装通道）> 默认位置
  - `qiyu skill check` —— 校验 skill 正文引用的命令、表名、位置参数取值（表名 / 报表表 / 任务 id / 接口 id 四个闭集）与错误 `kind` 是否仍存在于当前 CLI；默认校验包内那份（不依赖本机装没装过），`--installed` / `--compare` 可改基准；有违规时 `ok:true` 但退出码 1（与 `sync verify` 同双轨语义），`--compare` 下两份正文内容不一致同样退 1（CI 可据此发现「装过旧版、包升级改了正文」）
  - `qiyu skill where` —— 只读报告实体路径与各 Agent 链接状态四态（`ok`/`missing`/`dangling`/`foreign`）；无法判定时：实体路径报 `exists: null`，链接报 `state: unknown`（带 `error`），都不是谎报「不存在」；只报告、不修复
  - skill 文档六篇（`SKILL.md` 入口 + `protocols.md` / `metrics.md` / `errors.md` / `forbidden.md` / `setup.md`），构建期由 `scripts/copy-assets.mjs` 拷进 `dist/skill/qiyu/`；正文不硬编码表名/列名/错误码，事实一律运行时自描述，`skill check` 静态校验其引用
  - `qiyu --version` —— 输出 `{version, skill_contract_version}`（遵循既有信封契约，非裸文本；`--version --bod` 退出码 2）；`SKILL_CONTRACT_VERSION` 定义在 `src/core/edition.ts`，包版本由构建期注入（源码保持 `0.0.0-dev` 占位）
  - 首次运行漂移提示：每个命令启动时探测一次安装态，未安装/已过期时往成功输出的 `meta.warnings` 注入一句提示（只提示，绝不改退出码、`data` 或任何文件）；探测失败静默跳过
  - `postinstall` —— `npm i -g` 后尽力而为地装一次 skill：仅在 npm 全局安装且非 npx 时尝试、`force` 恒 false、任何失败都返回 0 不阻断安装。**实际几乎不会触发**（npm 12 / pnpm 12 / bun 默认阻断安装脚本；tarball / `file:` 安装下 `--allow-scripts` 也不生效——离线实测），且首次运行探测认识 postinstall 用的 `npm_config_qiyu_skill_dir`，装到自定义目录后不会误报「未安装」；主路径是显式 `qiyu skill install`
  - `tests/store/layering.test.ts` 补分层红线：`core/` `store/` `query/` `sync/`、`commands/`（`skill.ts` 除外）与 `src/` 根文件（`cli.ts` / `postinstall.ts` 除外）一律不得 import `skill/`；扫描器同时覆盖静态 `from`、动态 `import()` 与裸副作用三种写法，并跳过整行注释（注释里的反例代码不是依赖）

### 修复

- **聚合报表按天切片（窗口 1 天）**：九个报表接口返回窗口聚合值、响应 `date` 只表示
  「本次查询的起点」，多天窗口会把 N 天汇总标成第 1 天且水位每月才推进一次 →
  `overview`/`staff_workload`/`staff_quality`/`staff_satisfaction`/`robot_summary`/
  `transfer_human`/`order_performance`/`staff_salary_detail` 窗口上限改为 1 天；
  考勤保持 31 天（响应逐行带可信小时戳）但 `stat_date` 改由该行时间戳推导。
  窗口数 = 天数：`--full` 对报表任务会切出上万窗，回补历史请用 `--since/--until`
- **断链后 `resolved_range` 不再谎报覆盖**：水位冻结在连续成功末端时，覆盖区间同样
  冻结（此前会回显到失败窗之后的窗口末，`sync status` 输出失真）
- **`deleteRangeInsert` 删除上界越界一天**：天对齐删除上界改为 `dayOf(end − 1ms)`
  （半开窗口的最后一个瞬时）——`--until` 指定日期 / 昨天零点钳制这类「end 恰在日界」
  的窗口此前会多删**下一天**的行，而本轮不重拉
- **知识库快照丢行不再静默**：缺键行被丢弃（快照全删重插下从表里消失）时记 gap
  `knowledge_row_malformed`（detail 含行数）
- **`sync install` 把存储参数写进调度命令**：`--db`/`--profile`/`--backend` 随
  launchd/systemd/crontab/schtasks 条目透传——此前前置探测用指定库、调度任务却跑默认库
- **schtasks 映射修正**：步进要求整除周期（`*/7` 分钟在 cron 每小时重置、schtasks 不
  重置 → 拒绝映射，绝不错位）；`HOURLY` 判据改为「固定分钟 + 小时步进」
  （`0 */2 * * *` 可映射、`* */2 * * *` 显式拒绝而非静默收窄）
- **zip 解压**：条目定位改以中央目录为唯一来源（修复 bit3 数据描述符下第二个条目
  `session.txt` 找不到）；ZipCrypto 校验字节在 bit3 时接受 DOS 修改时间高字节
  （此前恒与 CRC 高字节比较，合法包被判「密码错误」）；解压后用中央目录 CRC 全量校验
- **导出包下载加 120 秒超时**：签名 URL 挂起不再让 `sync run` 永久挂住、写锁不释放
- **`knowledgeRobotIds` 整数组校验**：非法元素（非正整数）退出码 2 并指出非法值，
  不再静默过滤成空数组（注入面静默失效）
- **聚合报表窗口按上海日界对齐**：8 个 `stat_date` 为主键的报表任务（`windowAlign:
  'shanghaiDay'`）的窗口端点对齐上海自然日 0 点，水位续跑起点落到日界（此前
  `watermark+1ms` 的错相位窗只写一行 `stat_date` 却拉到跨两天聚合，删除范围会把
  「明天」日的行删掉而不重写，「每日概览」语义每天漂移）；工单（3 天回看重叠、
  任意起点）与考勤（逐行时间戳）不受影响
- **残段窗跳过（`windows.skipped`）**：日对齐报表任务被显式区间（`--since/--until/--full`）
  钳出的非日界首末段（如 `--since 30d` 的 `[起点11:15, 次日0点)`）装的是半日聚合值，
  写 `stat_date` 日行会覆盖该日的整日聚合 → 引擎跳过不 fetch、不写库、不推水位
  （末残段的整日值可能由其请求区间覆盖该整天的日对齐 run 补全，不保证「下一次 run」
  就补上；首残段不补，要覆盖该日请给更宽的 `--since`）；
  跳过窗计入 `total` 并标 `skipped`、逐窗 stderr
  进度行，绝不静默消失
- **`sync install` 固化 env 派生的存储定位**：存储定位走环境变量（`QIYU_DB_PATH`/
  `QIYU_PROFILE`/`QIYU_STORE_BACKEND`）时，把解析出的绝对路径/名称写进调度命令的
  `--db/--profile/--backend`——launchd/schtasks/cron 不继承 shell 环境，此前探测用
  env 指到的库、调度任务却跑默认库；显式 flag 仍优先，只走配置文件/默认值时不固化。
  输出 notes 写明「调度条目不继承 shell 环境、不写入任何凭证」的部署事实
- **查询层脱敏的两处泄漏（2026-10-20 全维度审查）**：① 重名输出列被驱动去重成 `userPhone:1`
  后从未被遍历——`SELECT userPhone, userPhone FROM sessions` 与自连接 `SELECT * …` 会让
  第二列原始 PII 静默输出（`meta.masked` 仍为 true）；② 错误消息的值回显只挡单引号句式，
  `CAST(… AS DECIMAL)` / `strptime` 的双引号形态与 `Malformed JSON … Input: "<payload>"`
  都会原样带出表内 PII。两处均已收口，并补了「回退即红」的回归用例
- **时间比较一律按时刻、不再按字符串**：iso-day 的无毫秒形态 `…T16:00:00Z` 与 iso-instant 的
  `+08:00` 写法在字典序上与时间序相反，导致 `query --table` 的过滤/排序/缺省下界与
  `db tables`/`db describe` 的 `time_range` 互相矛盾（同一状态两种说法）。现统一
  `TRY_CAST(… AS TIMESTAMPTZ)` 比较与 `arg_min/arg_max` 取极值；epoch-ms 增加数值区间判据
  （`-1` 哨兵、秒级/微秒级误写不再被当成 1970 或万年后的时刻）
- **`query --table` 的时间过滤带上形态谓词**：`'2026-10-15garbage'` 之类的脏值不再出现在
  结果行里，与 `data_coverage` 同口径；自然日缺口按**自然日**去重，且今天有行时不再掩盖
  昨天的真缺口
- **`sync run --help` 不再吞掉额外参数**：`--help --bogus` 此前退出码 0（`--bogus` 被静默
  忽略），`--pretty --help` 与 `--help --pretty` 还会因书写顺序得到 2 / 0 两种结果
- **`sync run` 的存储失败不再一律提示 `store init`**：「路径不是 DuckDB 文件」「他人库」
  「依赖未安装」跑 `store init` 必然再次失败，现保留底层错误的 hint
- **`store_not_initialized` 的提示全线按成因分流**（CodeRabbit 审查）：此前 `sync status`/
  `sync verify`/`sync install` 与 `db tables`/`db describe` 对「有表但无 schema_version」
  的**他人库**也建议「或先运行 store init」——而 store init 遇他人库会再次拒绝，Agent 会
  进 `store init` ↔ 原命令的死循环。现在空库（零表）才指 store init、他人库指换 `--db`
  路径；skill 正文 `errors.md` 相应改为「**按 `hint` 行动**」，不再无条件推荐 store init
- **`query --table` 的空表提示不再被库漂移警告吞掉**：0 行且无时间过滤时，「该表无数据」
  此前要求 `warnings` 为空，于是「库中缺列」警告一出现，空表提示就静默消失——缺列说的是
  schema、空表说的是数据，两件独立事实现在同时报告
- **时间形态 SQL 谓词收敛为唯一实现**（`src/query/time-shape.ts`）：`db tables`/
  `db describe` 的 `time_range` 与 `query --table` 的过滤/覆盖曾各存一份逐字副本，
  只靠注释与字符串相等测试防守（gap 2 的缺陷正来自这两份副本）；现由构造保证同口径
- **skill 源目录解析改为与本模块同层**（CodeRabbit 审查）：仓库 `prepare` 挂在 build 上，
  任何 `npm install` 都会产出 `dist/`——「dist 优先」的旧解析让源码态（vitest/tsx/本地开发）
  读到**上一次构建的旧正文**而不是刚改的 `src/skill/qiyu/*.md`：`skill check` 对旧文本
  报零违规、探测哈希到旧值、`skill install` 装出旧副本。现在源码态取 `src/skill/qiyu`、
  发布态取 `dist/skill/qiyu`（两种形态都在 detect 模块同层），与运行代码永远一致
- `api call` / `api schema` 的用法错误出口补上控制字符净化（此前可向 stderr 注入 ANSI/OSC）
- 脱敏对分析结果的副作用现在会声明：对敏感列 `GROUP BY`/`DISTINCT` 时提示「不同原值会映射成
  同一个脱敏值」；值级兜底命中非敏感列（11 位订单号等）时提示「可能是业务数字被误改」
- `query()`/`query_table()`/`COLUMNS()` 这类在内部再执行 SQL 的构造会声明脱敏缺口
  （此前 `SELECT * FROM query('SELECT userName AS n …')` 完全静默）
- **`skill install` 的三类数据安全问题**：① 并发安装撞 `ENOTEMPTY` 时此前退 1 并把原因
  归成权限问题，现在按实体实际状态收敛（本进程零写入 → `status: skipped` + 如实文案）；
  ② 崩溃残留清理此前会**无差别删除**同前缀暂存目录（把另一个正在进行的安装删掉），
  现在按 mtime 年龄（10 分钟）判活，且只认带独占标记的目录 —— 用户的
  `qiyu.tmp-backup/` 不再被误删；③ 清单 `files` 可被篡改来删用户文件，现在按逐文件
  哈希核对，只删「内容与记录一致」的受管文件（旧清单无哈希则宁留不删）
- **`skill check` 的目录环与分词**：自指符号链接（`loop -> .`）此前会把同一条违规报几十次
  （靠路径长度撞上限才停），现在按递归栈的 realpath 集合挡环；`bool` flag 不再吞掉它后面的
  位置参数、引号内的复合符号不再误判为不可校验
- **`skill where` 无法判定时不再谎报「不存在」**：实体路径报 `exists: null`、链接报
  `state: unknown`（带 `error`）
- 同进程内 `skill install` 之后再跑命令，`meta.warnings` 不再残留「skill 未安装」
  （探测缓存按参数元组命中旧结论，install 成功后现在会失效）
- 超范围时间值（微秒级脏值、`--since 999999999d`）不再让整条命令以 `internal` 崩溃；
  带时刻的 ISO 也会回验日历日（`2026-02-30T00:00:00` 不再静默进位成 3/2）

## [0.1.0] - 2026-10-09

首个版本：认证与通用 API 通道。

### 新增

- `qiyu auth whoami` —— 检查凭证是否已配置
- `qiyu api list [--all]` —— 列出接口（默认只列可主动调用的出站接口）
- `qiyu api call <id> [--body <JSON>] [--yes]` —— 调用接口
- 统一输出契约：成功 `{ok:true,data,meta}`、失败 `{ok:false,error}`，
  退出码 `0/1/2/3/4` 分别表示成功 / 业务错误 / 用法错误 / 网络错误 / 需要 `--yes`
- 按 `message` 文本（而非错误码）的错误分类——覆盖七鱼错误码语义重叠的实测情况
- 危险操作硬门禁：未加 `--yes` 时绝不发出请求
- 凭证与签名的全通道脱敏，以及服务端内部信息（Java 类名、请求 id）过滤
- 响应信封归一化，含畸形 JSON（整数键未加引号）的容错修复
- 逐接口限频表与 `retry_after` 提示

[未发布]: https://github.com/MisonL/qiyu-cli/compare/v0.7.3...HEAD
[0.7.3]: https://github.com/MisonL/qiyu-cli/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/MisonL/qiyu-cli/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/MisonL/qiyu-cli/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/MisonL/qiyu-cli/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/MisonL/qiyu-cli/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/MisonL/qiyu-cli/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/MisonL/qiyu-cli/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/MisonL/qiyu-cli/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/MisonL/qiyu-cli/compare/v0.2.5...v0.3.0
[0.2.5]: https://github.com/MisonL/qiyu-cli/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/MisonL/qiyu-cli/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/MisonL/qiyu-cli/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/MisonL/qiyu-cli/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/MisonL/qiyu-cli/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MisonL/qiyu-cli/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MisonL/qiyu-cli/releases/tag/v0.1.0
