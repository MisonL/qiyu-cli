# qiyu-cli

网易七鱼（Qiyu）开放 API 的命令行封装，**主要用户是 AI Agent，人类是次要用户**。

它把七鱼官方 API 的一堆"对 Agent 不友好"之处抹平成一套可预测的契约：默认输出机器可读的
JSON、用退出码表达该做什么、错误按语义分类、危险操作有硬门禁。有了它，Agent 不必先学会
七鱼 API 的 26 种响应信封、3 种分页和一堆静默失败，就能正确调用。

> **状态**：设计稿中的**前六个子项目已交付**——认证与通用 API 通道、API 参数校验、存储层、同步引擎、查询接口与只读沙箱、Skill 化（见[当前状态](#当前状态)）。

## 为什么需要它

七鱼官方 API 对自动化调用者有几个系统性的坑，而且大多是**静默**的——不报错，只是答案错了：

| 问题 | 具体表现（均来自只读实测） |
|---|---|
| 响应信封不统一 | `message` 字段的类型横跨 string / object / integer / boolean / array；同一段文本既可能是错误信息，也可能是要二次解析的 JSON 载荷 |
| 分页三套并存 | 游标（`mid`+`isEnd`）、页码（`curPage`/`page`/`offset`）、以及完全不分页；大多数接口不返回 `total` |
| 错误码语义重叠 | 同一错误码（如 `14500`）承载多种含义，靠码分派必然出错；必须按 `message` 精确文本分派 |
| 静默失败 | 时间参数传错单位 → `code:200` 但字段全是 `-1`；`opEnd` 缺省 → 静默返回全量；`robotId` 被静默忽略 |
| 危险操作无区分 | 写接口与读接口在文档里长得一样，误调用不可逆 |

`qiyu-cli` 把这些差异收敛到一个稳定的 CLI 契约里，并让每一次失败都能被 Agent 程序化地处理。

## 安装

需要 Node.js ≥ 20.12（会话导出的 zip 解压依赖 `DecompressionStream('deflate-raw')`，
该格式 Node 20.12 起才被接受；CI 在 20.10 上实测失败后把下限钉在这里）。

```bash
# 作为一次性命令运行（推荐）
npx qiyu-cli --help

# 或全局安装
npm install -g qiyu-cli

# 或从源码构建
git clone https://github.com/MisonL/qiyu-cli.git
cd qiyu-cli && npm install && npm run build
```

> 核心命令（`auth`、`api`）零运行时依赖。`store` / `db` / `query` / `stats` 命令需要
> `@duckdb/node-api`（可选依赖，缺失时会给出安装指引）——`npm install` 会默认安装它。
> 该包含平台原生二进制，实测安装体积约 130 MB。
> `sync` 命令**零常规运行时依赖**：会话导出的加密 zip 解压走 Node 内置 `DecompressionStream`
> （zip 容器解析与 ZipCrypto 解密是本仓库内的实现）；`fflate` 只在测试里用来合成加密 zip
> 夹具，见 `devDependencies`。

### 装完之后：安装 skill（推荐）

`qiyu` 附带一份 Agent 操作协议（skill），装到 `~/.agents/skills/qiyu` 并链接进各 Agent 的
skills 目录（当前支持 Claude Code 的 `~/.claude/skills` 与 Codex 的 `~/.codex/skills`）。

**当前版本，自动安装基本不会发生**，请直接跑一次：

```bash
qiyu skill install        # 安装 / 更新 skill 正文并建链接
```

原因如实说：`package.json` 里虽有 `postinstall`，但它**只在 npm 全局安装、且不是 npx 调用时**
才尝试安装（判据是 `npm_config_global === 'true'` 且 `npm_command !== 'exec'`）。而
**npm 12 / pnpm 12 / bun 默认阻断安装脚本**；更麻烦的是，以 tarball / `file:` 方式安装时
npm 无法确认可信版本、也就无法 pin 版本，`--allow-scripts` 同样不生效——脚本**根本没跑**
（npm 仍退 0，只有一行 warn，极易被当成成功）。npx 场景下它还会主动跳过（不往你的 home 写东西）。
所以**不要指望 postinstall：直接运行 `qiyu skill install`**。

安装是幂等的：正文一致时不动正文（清单缺失或损坏时会补写 `.qiyu-skill.json`）；要覆盖
你改过的正文得加 `--force`。⚠️ 清单路径若被非普通文件（符号链接/目录）占用，清单本身写不
进去：裸 install 与 `--force` 都不改它；正文被改过时 `--force` 仍会覆盖正文（状态 `updated`）
但提示不会消失——先清理该占用再跑。其他子命令：
`qiyu skill where` 报告实体目录与各 Agent 的链接状态（只读，不修复），并给出**已安装那份
正文**的契约号与兼容判定（`data.entity.installed.compatible`，与 `data.cli_contract_version`
比较；判定不了时为 `null`，不是 `false`——实体不可用、清单缺失/损坏，以及正文被手工改过
（与清单记录的 `content_hash` 不一致）都属于判定不了）；`qiyu skill check` 校验 skill 正文引用的命令、flag、位置参数取值与错误 `kind` 是否合 CLI 契约，
并把正文里**出现表名/完整 SQL 序列**判为违规（表名是「写了就红」，不是「校验它是否还存在」；
有违规退出码 1，CI 可跑；`--compare` 模式下
两份正文内容不一致、或已安装那份不可用，同样退 1）。

> 兜底提示：若 skill 未安装、版本不一致或正文漂移，`qiyu` 每次成功输出都会在
> `meta.warnings` 里提醒（四种开场：`skill 未安装` / `无法确认已安装 skill 的版本` /
> `已安装的 skill 内容与包内当前版本不一致` / `已安装的 skill 与当前 CLI 版本不一致`）——
> 提示只写进 JSON，不改退出码。提示里给的是**能收敛的动词**：
> 清单缺失/损坏时同时给出 `qiyu skill install`（正文一致时收敛）与 `--force`
> （正文被手工改过时收敛），因为清单没了就判不出正文是否漂移。

## 配置凭证

凭证通过环境变量读取：

```bash
export QIYU_APP_KEY=你的AppKey
export QIYU_APP_SECRET=你的AppSecret
```

在七鱼管理后台里能查看/生成 `appKey` 与 `appSecret` 的那一页可以找到这一对密钥
（不同版本后台的入口位置不同，仓库里记录过两种写法：`设置 → 开放平台` 与
`系统 → 扩展与集成 → 开发者 ID`；`appSecret` 首次需要点「重置」才显示——以你后台里
真实出现的那一页为准）。检查是否已配置：

```bash
qiyu auth whoami
# {"ok":true,"data":{"configured":true,"source":"env","profile":"default","robots":[]}}
```

### 把凭证写进配置文件

也可以把凭证**写进配置文件**；之后除非用 `--profile` 指定了非 default 档，否则不必每次 export：

```bash
export QIYU_APP_KEY=... QIYU_APP_SECRET=...
qiyu auth login                      # 写入 default profile
qiyu auth login --profile staging    # 写入指定 profile
```

⚠️ `--profile staging` **只写该档，不改顶层的 `defaultProfile`**：写完之后不带 `--profile`
的命令仍然按原顺序选档（`QIYU_PROFILE` > `defaultProfile` > 内置 `default`）。想固定用这一档，
按命令能力二选一：
- **接受 `--profile` 的命令**（`store *`、`db *`、`query`、`stats fields`、`sync run|status|verify|install`）
  —— 在每条命令上写 `--profile staging`（`sync uninstall` 不接受它，见下一条）；
- **不接受 `--profile` 的命令**（`api *`、`auth whoami`、`sync tasks`、`skill *`）—— 只能用
  `export QIYU_PROFILE=staging`，或把配置顶层的 `defaultProfile` 改成 `staging`。

**写入非 default 档 + 要装定时同步**：这两条要一起写，因为调度条目既不会「继承刚才写入的
那一档」，也不会继承你交互 shell 的环境变量。最短可复制路径是在 **install 上就固定档位**，
凭证**写进该档的配置文件**（环境凭证与 `--profile` 同时出现是用法错误，退出码 2 —— 见下）：

```bash
qiyu auth login --profile staging                      # 先把凭证写进该档（只从环境变量读）
qiyu sync install --profile staging --schedule "*/30 * * * *"
```

`--profile` 会原样进入调度命令（launchd/cron/schtasks 每次都带它），调度任务按该档的
配置文件凭证执行（读得到 HOME 下的 config.json）。安装时不给它、也没在安装环境里设
`QIYU_PROFILE=staging`（设了则被固化进调度命令），已装任务就按原顺序选档
（`QIYU_PROFILE` > `defaultProfile` > 内置 `default`）—— 在调度上下文里通常落到内置
`default`，而 `default` 档没写凭证时任务以 `auth_missing` 失败（任务装得上、每次跑都报错）。
⚠️ 环境凭证（`QIYU_APP_KEY`/`QIYU_APP_SECRET`）**不会**被写进 plist/unit/cron 条目（秘密
进调度定义是安全红线），launchd 也不继承交互 shell 的变量；而且**环境凭证与 `--profile`
不能并用**（退出码 2）—— 固定了档位的调度任务只能用配置文件凭证；想让调度器注入环境凭证，
调度命令就不能带 `--profile`（也不设 `QIYU_PROFILE`），见下方「`sync install` 与调度环境」。

`auth login` 只从**环境变量**读凭证——不接受 `--app-key`/`--app-secret`（命令行参数会留在
shell 历史与 `ps` 输出里）。它把配置写到 `~/.config/qiyu/config.json`（**新建**的目录 `0700`、文件 `0600`；
已存在的目录不会被改动——`0755` 是常规 umask 产物，含凭证时的门禁是「文件 `0600` + 目录不可 group/other 写」，见下方「权限规则」），
合并保留该 profile 下已有的 `store`/`robots` 键，且**绝不回显**凭证（连末四位都不）。
配置文件是符号链接时拒绝写入（防止穿透到任意路径）。

凭证的两个来源都支持，优先级是**环境变量 > 配置文件**。两边各给一个也是合法的，
此时 `auth whoami` 的 `source` 报 `mixed`。

存储配置仍是**手工编辑** `~/.config/qiyu/config.json`；也可用 `--db`/`QIYU_DB_PATH` 直接指定库路径。
⚠️ 空串口径与 profile 一致：`QIYU_DB_PATH=` / `QIYU_STORE_BACKEND=`（`export X=`，即"变量没填"）
视为**未设置**，照常回落到配置文件里的 `profiles.<name>.store.path` / `profiles.<name>.store.backend`；
而**显式** `--db ''` / `--backend ''` 是用法错误——把明确给出的空值悄悄换成另一份资源不是回落，是静默改道。
空白串（`--db '   '`）不是空串，两者都拒绝，且报错点名**真正给了空白值的那一层**
（旧文案把三个来源一起指控为「均为空」，明明配了值的 `profiles.<name>.store.path` 也在其列）。

### 配置文件结构

配置文件的完整结构（**顶层 / profile / store 三层的键名写错会被拒绝，退出码 2**）：

```json
{
  "defaultProfile": "default",
  "profiles": {
    "default": {
      "store": {
        "path": "~/.qiyu/duckdb/qiyu.duckdb",
        "backend": "duckdb",
        "readOnlyRetryMs": 30000,
        "batchSize": 1000,
        "options": { "knowledgeRobotIds": [1000001] }
      },
      "credentials": { "appKey": "…", "appSecret": "…" },
      "robots": { "1000001": "机器人A" }
    }
  }
}
```

- 顶层只认 `defaultProfile` 与 `profiles`；profile 内只认 `store`/`credentials`/`robots`；
  `store` 内只认上面那五个键。**没有 `store` 这一层之外的简写** —— 例如
  `knowledgeRobotIds` 必须在 `profiles.<name>.store.options` 里，放到 `profiles.<name>` 下会被拒绝。
- **机器人编号必须是正的、可精确表示的整数**（≤ 2^53−1）：`knowledgeRobotIds` 的元素与
  `robots` 的键都要满足。越界的编号会被舍入成**另一个**机器人的编号（请求发过去拿回的是
  那个机器人的数据），所以 CLI 直接拒绝并点名非法元素 / 非法键，不做舍入。
- **存储后端**：`profiles.<name>.store.backend`（或 `--backend` / `QIYU_STORE_BACKEND`）取
  `duckdb`（默认）、`sqlite`、`postgres` 或 `mysql`。sqlite 后端把同一个 `Store` 契约落到一个 SQLite 文件上（默认
  `~/.qiyu/sqlite/qiyu.sqlite`，`--db` / `profiles.<name>.store.path` 照常可覆盖；后端
  **不按文件后缀推断**，只认这三层配置）。
  ⚠️ `sqlite` 后端要求 **Node ≥ 22**（驱动 `better-sqlite3` 13.x 的 engines 下限；它在
  Node 20 上不会被 npm 安装，CLI 会在导入前以 `store_not_initialized` 拒绝并提示升级或用
  duckdb）。`sqlite` 覆盖**两条路径**：写路径（`store init` / `store status` / `sync` 全族）
  与读路径（`query` / `db tables` / `db describe` / `stats fields` / `resolve`，以及
  `qiyu ticket` 的名字参数）。读路径在三种后端上都经三层只读沙箱：sqlite 的查询在独立
  子进程里执行（超时会 `SIGKILL` 该子进程，父进程随后按需重启），语句白名单是
  `SELECT` / `WITH` / `VALUES` / `EXPLAIN`（`ATTACH`、`PRAGMA`、`VACUUM`、写语句与多语句
  一律拒绝；看表结构用 `SELECT * FROM pragma_table_info('表名')`）。`profiles.<name>.store.options`
  里的内层键 `busyTimeoutMs`（1–600000，默认 5000）只约束 sqlite 写者等锁上限；
  `readOnlyRetryMs`（读者等写者的重试）在 sqlite 上同样生效——回滚日志模式下写者的
  提交会短暂挡住读者，读者在该预算内重试，耗尽报 `store_locked`。
- **PostgreSQL 后端**：`profiles.<name>.store.path`（及 `--db` / `QIYU_DB_PATH`）直接写连接串
  （`postgres://user:pass@host:5432/db`，`postgresql://` 同义），不是文件路径；要求
  **PostgreSQL ≥ 16**（读路径依赖 `pg_input_is_valid`）。写路径靠**会话级咨询锁**保证同一
  数据库同时只有一个写者——第二个 `store init` / `sync` 立即报 `store_locked`（不排队等待），
  进程退出或被杀时锁随连接释放；读者不受写者影响。读路径同样经三层只读沙箱：每次查询在
  `BEGIN READ ONLY` 事务里执行、语句白名单与另两个后端相同、超时由服务端 `statement_timeout`
  取消（连接随后仍可用）。只读命令建议使用**只有 SELECT 权限的角色**，清单见下方
  「PostgreSQL 权限建议」。已知边界：结果集 32 MiB 字节上限（另两个后端为流式读取，未加同款
  护栏；本护栏在结果缓冲后检查，行数已被 LIMIT 限制，单行极大值仍可能先占内存）；
  `json/jsonb` 列（仅 `--sql` 通道）按对象返回（DuckDB 为字符串形态）。
  ⚠️ **schema 作用域**：PG 的未限定名按整条 `search_path` 解析，而本 CLI 的表建在
  `current_schema()`（`search_path` 里第一个存在的 schema）。CLI 打开连接时会把会话
  `search_path` 钉到 `current_schema()` —— **写连接与只读沙箱连接都钉**：本 CLI 的表读写、
  迁移的 DROP/RENAME、`query --sql` 的未限定名都只可能命中自己 schema 里的对象，不会顺着
  `search_path` 摸到别的 schema 的同名表（PG 的未限定名会逐个 schema 往后找）。
  要在别的 schema 里建库，把那个 schema 放到 `search_path` 最前面；要跨 schema 查别的
  schema 的表，在 SQL 里**显式写 schema 名**（`other_schema."表名"`）。
  ⚠️ **这条作用域同时管到函数与操作符**（PG 用同一条 `search_path` 解析两者，没有分开的
  开关）：装在别的 schema 里的扩展函数（如 `public` 里的 pgcrypto `digest`）在未限定调用
  下**不可见**，PG 会报 `function digest(...) does not exist` —— 那是**搜索路径问题，不是
  函数不存在**。要调用它请显式写 schema 名（`public.digest(...)`）；本 CLI 自己生成的 SQL
  不受影响（内建函数要么显式带 `pg_catalog.` 前缀，要么靠 `pg_catalog` 的隐式搜索 ——
  它始终先于 `search_path` 解析）。

- **MySQL 后端**：`--db` / `profiles.<name>.store.path` 直接写连接串
  （`mysql://user:pass@host:3306/db`），不是文件路径；要求 **MySQL ≥ 8.0.19**（读路径依赖
  `JSON_TABLE` 与 `INSERT … AS new`）。写路径靠连接级命名锁 `GET_LOCK('qiyu:<库名>')`——同一
  数据库的第二个写者立即报 `store_locked`（不排队），进程退出/被杀时锁随连接释放；读者不受
  写者影响。读路径经三层只读沙箱：每次查询在 `START TRANSACTION READ ONLY` 事务里执行、
  语句白名单与其余后端相同（另含 `INTO OUTFILE`/`INTO DUMPFILE` 拒绝）、超时由服务端
  `MAX_EXECUTION_TIME` 取消（连接随后仍可用）。⚠️ **诚实边界**：MySQL 的只读事务挡不住 DDL
  （DDL 隐式提交）——第一道防线是语句白名单，最终边界是只读账号授权（见下方
  「MySQL 权限建议」）；MySQL 无法给内建函数加 schema 前缀，库内同名存储函数可遮盖
  （权限层兜底）。数值形态差异：`0x10`/`1_0`/前导空白在 MySQL 判脏值（PostgreSQL 接受）；
  日分桶走纯算术（`CONVERT_TZ` 对 1970 前值实测不可靠，弃用）。无冒号时区偏移
  （`+0800`）先经 `REGEXP_REPLACE` 归一为 `+08:00` 再 `CAST`（MySQL 对前者直接给 NULL，
  不归一该形态的行会被静默排除）。sessions/表一律以 `utf8mb4_0900_bin` 建表——键比较
  大小写敏感、NO PAD，与 PostgreSQL/DuckDB 语义一致（库默认排序规则多为大小写不敏感，
  `A`/`a` 会在唯一键上相撞、把两条业务行静默合并）。会话建立时剥掉
  `NO_BACKSLASH_ESCAPES`（该模式会翻转方言正则的字面量语义）。结果集同样有 32 MiB
  字节上限——但检查发生在**驱动收完整个结果之后**：单条返回数百 MiB 的查询可能在检查
  前就耗尽进程内存（pg 通道同款边界，后续以流式读取改进）。
- ⚠️ `profiles.<name>.store.options` 的内层键**不做未知键校验**（内容由消费方解释）：在它里面把
  `knowledgeRobotIds` 拼成 `knowledgeRobotId` 不会被拒绝，只会静默不生效。改这一块时请对照
  上面的示例逐字核对。
- `credentials` 由 `qiyu auth login` 写入（也可手写）；**`store` 与 `robots` 只能手写** ——
  `auth login` 会保留已有的 `robots` 映射，但不会创建或更新它。
- **profile 的选择顺序**：`--profile` > `QIYU_PROFILE` > 顶层 `defaultProfile` > 内置 `default`。
  点名的 profile **必须存在于 `profiles` 里**：`--profile prodd`（拼错）或 `defaultProfile`
  指向不存在的名字会被拒绝（退出码 2，错误里列出已有的 profile），**不会静默回落到默认库**。
  刻意保留的回落只有四种：配置文件不存在（首次运行）、`profiles` 为空、profile 存在但没写
  `store` 块（用内置默认路径）、未点名任何 profile 时直接用内置 `default`（它不在
  `profiles` 里也不报错）。空串口径：`--profile ''` 是 usage 错误；`QIYU_PROFILE=` 与
  `"defaultProfile": ""` 视为未设置。

### 配置文件权限规则

判据只有一条：配置文件**含凭证**且 group/other 有**任何**权限位（如 `0644` 可读、`0622` 只写、
`0601` 仅 other 可执行）即拒绝读取（判据 `mode & 0o077 !== 0`）。可读时落盘的 appSecret 对同机
其他用户可读，其余组合也不该放宽。父目录 group/other **可写**（文件可被整体替换）时同样拒绝。

**任何读取配置的命令**都会拒绝：`kind: config_insecure`、退出码 1，hint 点名要执行的 `chmod`。三档成因与修法：

| 成因 | hint |
|---|---|
| 文件权限过宽 | `chmod 600 <文件>` |
| 文件**读不出来**（`EACCES` / `EPERM`）—— 是权限问题，不是配置内容问题 | `chmod 600 <文件>` |
| 配置**目录**不可搜索（进不去、连文件都 stat 不到） | `chmod 700 <目录>` |

目录挡路时**不能**建议对文件 chmod —— 那个状态下这条命令本身就执行不了，也不会把
「目录挡路」说成「凭证缺失」。

**Windows（NTFS ACL）**：POSIX 权限位判据不适用，改用**三态读面判据**——枚举安全描述符，
按「受保护 DACL、属主受信、没有授给名单外主体的允许 ACE、按 ACE 顺序确实可读、父目录不可被
名单外主体替换」逐条判：安全 → 通过；不安全 → `config_insecure`；**判不了**（PowerShell 不可用、
非 NTFS、受限令牌、条件 ACE）→ 同样 `config_insecure`，但文案说「无法判定」，**不冒认通过**。
修法 hint 按成因给出可执行的 PowerShell（按 SID 重建 DACL），只有「判不了」不给重建命令
（那要修的是判定能力）；`chmod` 不存在于 Windows。

`auth login` 在 Windows 走**单进程写序**：先判首个既有祖先再动文件系统 → 受限 SD 建 tmp →
同句柄写入并按字节读回 → 关闭后换入 → 换入后按句柄复核身份与 ACL。secret 只在 Node 判定通过后
经 stdin 进入子进程；脚本经 gzip 压缩进 `-Command`（子进程内自解压执行），不落临时文件。

读面探测与写序脚本在 `Add-Type` 之前都会先判定**系统临时目录**：`Add-Type` 的 C# 编译产物落在
`%TEMP%`，目录若对不可信主体可写，产物可能在编译与加载之间被替换（以当前用户身份执行）。
判据是「作用于目录自身的 Allow ACE 里，带写类掩码的主体只有当前用户、SYSTEM、Administrators
（OWNER RIGHTS 按属主映射）」，判不了同样拒绝。此时写序报 `temp-insecure` 且不落盘，读面归
「无法判定」；修法是把 `TEMP`/`TMP` 指到一个仅这些主体可写的目录。

**读面的边界（Windows）**：三态判据证明的是**读取那一刻**安全描述符的当前状态，不证明历史——
若另一个本地主体在你收紧 ACL **之前**已持有该文件的写句柄或改 ACL 句柄，它可以在判定之后继续改写；
读取本身也不与本地其他写者互斥（Node 的读打开在 Windows 上默认带读写删共享）。所以
`ok:true` 不等于「内容一定没被他人改过」。威胁模型是本机单用户 / Agent 专用账户；
**多用户共享主机不在保证范围内**（需要更强的读面形态，见设计稿 §2.4c 与 §6.128）。

两个例外与边界：

- 不含凭证的文件**不阻断**，只在 stderr 警告。
- `auth login` 是**唯一的例外**：它不拒绝，而是把已有文件重写为 `0600`（马上要写入新的 secret，
  拒绝没有意义），写完自检不合格才报 `config_insecure`。
- 不读配置的命令（`--version`、`api list`、`skill where`、`sync tasks` 等）一律不受影响。

数据库正常关闭后 `.wal` 临时文件会自动消失，请勿手工删除。

### PostgreSQL 权限建议

只读命令（`query` / `db` / `stats` / `resolve` 与 ticket 名字解析）应使用**只有 SELECT 权限的角色**：
语句白名单与只读事务是第一、二道防线，权限是最终边界（高权限连接仍可读服务器文件、执行
`COPY … TO PROGRAM`——那是部署责任，CLI 不做 superuser 检测）。写路径（`store init` / `sync`）
用单独角色，授予目标 schema 的建表与读写权限。最小只读角色示例（库名、schema 按实际替换）：

```sql
CREATE ROLE qiyu_ro LOGIN PASSWORD '<密码>';
GRANT CONNECT ON DATABASE <库名> TO qiyu_ro;
GRANT USAGE ON SCHEMA public TO qiyu_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO qiyu_ro;
-- 之后新建的表：ALTER DEFAULT PRIVILEGES ... 或重新 GRANT
```

连接串里的密码与 `app secret` 同级敏感；`store status` / `store init` / `sync status` 输出的
`path` 与错误 hint 一律脱敏（密码显示为 `***`），配置文件权限规则同上。

错误 hint 里的恢复命令对**含密码的连接串**使用 `'<连接串>'` 占位符：`***` 形式的假密码会覆盖
`PGPASSWORD` 且认证必失败，所以命令不逐字回显 —— 复制执行前把 `'<连接串>'` **整段**替换为本次
使用的完整连接串。无密码的连接串（密码走 `PGPASSWORD` / `.pgpass`）原样回显，可直接执行。
`sync install` 写出的调度条目一律 `0600`（条目里可能嵌入连接串密码）。

### MySQL 权限建议

只读命令应使用**只有 SELECT 权限的账号**：语句白名单与只读事务是第一、二道防线，权限是最终
边界（MySQL 的只读事务**挡不住 DDL**，见上方后端说明；高权限账号仍可读服务器文件）。
写路径（`store init` / `sync`）用单独账号，授予目标库的建表与读写权限。最小只读账号示例
（库名按实际替换）：

```sql
CREATE USER 'qiyu_ro'@'%' IDENTIFIED BY '<密码>';
GRANT SELECT ON <库名>.* TO 'qiyu_ro'@'%';
-- 之后新建的表：重新 GRANT 或按库级授权（上面即库级）
```

非 TLS 连接下 `caching_sha2_password`（8.0 默认插件）需要公钥交换，CLI 默认开启
`allowPublicKeyRetrieval`（信任服务器公钥）；连接串里显式写 `?allowPublicKeyRetrieval=false`
会以你的设置为准（驱动合并时对象选项优先于 URI，CLI 已按 URI 是否显式指定决定是否注入）。
生产建议走 TLS（连接串 `?ssl=…` 透传给驱动）。

`store init` 建库时的 DDL 在 MySQL 上是**隐式提交**的：init 进程若被中途杀死，前面的 DDL 可能
已经落库。v10 重建 `sync_gaps` 的迁移会在启动时检查中断落点并自行恢复——旧表还在、临时表
`sync_gaps_v10` 只是残留副本时丢弃残留重做；旧表已删、数据只在临时表时改名收尾（绝不重做，
重做会丢数据）。两种形态都直接重跑 `store init` 即可，不需要删库。其它迁移（纯建表/补列）本身
是幂等的；若库里存在同名但**不是基表**的对象（view 等）或大小写拼写不同的同名对象，`init` 会在
动任何表之前停手并点名该对象，按提示先备份再处理。遇到自恢复覆盖不到的半建状态，先备份该库
再排查，不要直接删库。

### `auth whoami` 能看到什么

> ⚠️ `whoami` **只检查凭证是否存在**，不校验它是否有效——一个拼错的 AppKey 同样返回
> `configured: true`。第一次真实调用才是唯一的验证。
>
> `whoami` 输出的 `profile` 是**本次解析出的档名**（顺序同上：`QIYU_PROFILE` > `defaultProfile` >
> 内置 `default`，空串一律视为未设置）。⚠️ 它**不保证该档在配置文件里存在**：环境变量给了一个
> 配置文件里没有的名字（拼错）时，`whoami` 照样按 env 凭证报 `configured: true`；而只要配置文件里
> **已有其它档**，`store` / `db` / `sync` / `query` 对同一个名字会以退出码 2 拒绝（它们要读该档的
> `store` 块）—— 这几条命令才是「档名拼错」的权威判据（配置文件 `profiles` 为空时它们按内置
> 默认路径照常工作，不报错）。
>
> `whoami` 输出的 `robots` 来自配置里的 `profiles.<name>.robots`（`{"1000001":"机器人A"}` 形态），
> 同样**未校验有效性**。它是 `sync run` 的兜底来源：`profiles.<name>.store.options.knowledgeRobotIds`
> 缺席时，知识库类目同步会用这些 id 驱动（`knowledgeRobotIds` 优先）。空数组有**三种**成因：
> 该档没配 robots、该档根本不存在，或**配置文件读取失败**（畸形 JSON / 未知键）——
> 第三种会在 `meta.warnings` 里点名，先读 `warnings` 再判断，别把读不到配置当成「该档没配」。
> （含凭证且权限过宽、或文件因权限**不可读**，都不是「读取失败」：那两种情况 `whoami`
> 直接以 `config_insecure` 报错，不进 warnings。）

## 使用

```bash
# 列出可主动调用的接口
qiyu api list

# 连同不可主动调用的接口（入站推送等）一起列出
qiyu api list --all

# 实时检索工单（双时间轴语义校验，比手拼 body 安全）
qiyu ticket search --op-since yesterday --op-until 0d

# 危险接口（写/破坏性操作）必须显式确认
qiyu api call message.send --body '{...}' --yes
```

### 命令一览

```
qiyu auth whoami                     检查凭证是否已配置（来源/robots）
qiyu auth login [--profile <name>]   把环境变量里的凭证写入配置文件
qiyu api list [--all]                列出接口
qiyu api call <id> [--body <JSON>] [--yes] [--no-validate] [--strict]
                                     调用接口
qiyu api schema <id>                 查看接口参数表与响应形状
qiyu store init [--db <path>] [--profile <name>] [--backend <name>]
                                     初始化本地数据库（默认 duckdb，可用 --backend sqlite / postgres / mysql）
qiyu store status [--db <path>] [--profile <name>] [--backend <name>]
                                     查看数据库状态与各表行数
qiyu sync tasks                      列出全部同步任务（含敏感列清单）与不支持的数据集
qiyu sync run [任务...] [--full] [--since T] [--until T] [--month YYYY-MM] [--quiet]
                                     同步数据进本地库（缺省全部任务；进度走 stderr）
qiyu sync status [任务...]           水位、区间状态（resolved_range）、缺口（gaps）、锁
qiyu sync coverage --table <表> (--month YYYY-MM | --since T --until T)
                                     本地覆盖自检（只读、零外呼）：期望的自然日 vs 实际覆盖，
                                     报告 missing_dates 与 failed_windows（见「sync 命令的输出」）
qiyu sync verify [任务...]           核对本地与远端一致性（drift 非空退出码 1）
qiyu sync install --schedule CRON [--yes]
                                     安装系统调度条目（默认 dry-run）
qiyu sync uninstall [--yes]          移除系统调度条目（默认 dry-run）
qiyu db tables                       本地表清单 + 粒度 + 行数 + 数据时间范围 + PII 列
qiyu db describe <表>                列名/类型/可空/敏感标记/观测枚举/时间列/单位
qiyu query --sql <SQL>               任意只读 SQL（三层沙箱 + 默认脱敏 + 行数上限 + 超时）
qiyu query --table <表> [--since T] [--until T] [--month YYYY-MM] [--group-by <列>]
                                     受约束查询通道（列白名单、时间列语义化、精确脱敏）
qiyu query --custom-field <字段名> [--month YYYY-MM | --since T --until T]
                                     展开会话 payload 的自定义字段，按取值聚合会话数并解析
                                     选项 label（输出 code / label / sessions，只有字段值与计数，不含声明 PII 列）
qiyu stats fields <报表>              指标自描述（声明 + 本地观测分布 + -1 哨兵）
qiyu kb search --robot-id <id> [--keyword <词>] [--category-id <id>] [--page-size <n>] [--page <n>]
                                     知识库检索（实时通道；只返回标准问，响应无 total/isEnd）
qiyu kb detail --robot-id <id> --knowledge-id <id>
                                     知识库条目详情（knowledgeId 只接受标准问 id）
qiyu kb categories --robot-id <id>   知识库分类树（按 robotId 隔离）
qiyu kb answer --robot-id <id> --question <文本>
                                     完全匹配标准问题并取答复（机器人怎么答这个问题只由它支撑）
qiyu kb common [--robot-id <id>] [--from-type <类型>]
                                     咨询引导常用问题（原载荷透传；空载荷标 not_found = 无配置）
qiyu kb associate --content <文本> [--robot-id <id>]
                                     按访客输入关联问题（咨询引导，不等于答复；空报文 = not_found）
qiyu kb hot --robot-id <id> --category-name <分类名>... [--limit <n>]
                                     分类热门问题排行（1..5 级；limit 默认 10 上限 1000；
                                     近 6 天窗口为文档口径；空数组 = 该窗口无使用记录）
qiyu kb add --robot-id <id> --question <文本> --answer <文本> --category-id <id>
                                     新增标准问题（--similar 可重复 ≤200 条且每条 ≤50 字符，
                                     --answer ≤3500，--validity-switch 默认 1；--yes 门禁 + preview）
qiyu kb edit --robot-id <id> --knowledge-id <id>
                                     读-改-写标准问题（未点名字段按最新 getDetail 回填；
                                     similars 三态：--similar 替换 / --clear-similars 清空 / 都不给不发送）
qiyu kb edit-nosim --robot-id <id> --knowledge-id <id> (--answers-json <JSON数组> | --clear-answers )
                                     读-改-写并联合提交规则答案（写侧字段名 question；规则答案二选一必填；
                                     --answers-json ≤20 项 —— 本 CLI 保守上限，该接口无此项文档限）
qiyu kb channel-answer --robot-id <id> --knowledge-id <id> (--answers-json <JSON数组> | --clear-answers )
                                     只改渠道规则答案（ruleType 固定 1；发送前 getDetail 取快照；
                                     --answers-json ≤20 项，文档限）
qiyu kb delete --robot-id <id> --knowledge-id <id>... --confirm-delete <n>
                                     批量删除标准问题（1..10 个且不重复；首次 preview 给
                                     snapshot_hash，--yes 重跑须带 --confirm-snapshot，内容或凭证身份变化会重新确认）
qiyu resolve --name <名字> [--by auto|username|realname|nickname]
                                     名字 → id（客服/客服组；本地库零外呼，重名返回候选不替你选；
                                     候选超过读取上限（10000 行）时拒绝判定、不猜也不取第一个）
qiyu ticket search [--since T] [--until T] [--op-since T] [--op-until T] [--status n]
                                     [--template-id n] [--limit n] [--offset n] [--profile <档>]
                                     工单检索（实时；双时间轴语义校验：op 轴成对且跨度≤90 天、
                                     opStart 不早于 now−31d；翻页与限流纪律见 --help）
qiyu ticket get --ticket-id <id> [--profile <档>]
                                     工单详情（实时；--profile 仅凭证选档）
qiyu ticket logs --ticket-id <id> [--profile <档>]
                                     工单操作日志（时间降序、无分页）
qiyu ticket list --staff <客服> --filter-id <id> [--limit <n>] [--offset <n>]
                                     [--db <路径>] [--backend <名>] [--profile <档>]
                                     某客服某保存视图下的工单页（默认/上限 50）
qiyu ticket filters [--staff <客服>] [--status 0|1]
                                     [--db <路径>] [--backend <名>] [--profile <档>]
                                     筛选器（保存视图）列表；缺省 = 管理员视角
qiyu ticket count --staff <客服> --filter-id <id>
                                     [--db <路径>] [--backend <名>] [--profile <档>]
                                     某客服某保存视图下的工单数（data 为 {count:N}）
qiyu ticket create --title T --content C --unique-id U --staff S (--uid I | --user-mobile M) [...]
                                     建工单（title≤30、content≤3000；uid/userMobile 至少一个）
qiyu ticket reply --ticket-id <id> --staff S --comment C
                                     回复工单（attachments 文档标必填，未给时发 []）
qiyu ticket finish --ticket-id <id> --staff S [--comment C]
                                     完成工单（comment/attachments 可选，未给不发该键）
qiyu ticket reopen --ticket-id <id> --staff S --comment C (--assignee S | --group G)
                                     重开工单并指派（目标二选一）
qiyu ticket transfer --ticket-id <id> --staff S (--assignee S | --group G)
                                     转交工单（目标二选一）
qiyu ticket apply --ticket-id <id> --staff S
                                     认领工单
qiyu ticket modify --ticket-id <id> --staff S --type T --value V
                                     修改工单字段（type: title/priority/category/custom）
qiyu ticket reminder --ticket-id <id> --staff S --comment C
                                     催单
qiyu ticket followers --ticket-id <id> --staff S --follow 或 --unfollow --follower F...
                                     关注/取消关注（--follower 可重复）
qiyu ticket batch-modify --ticket-id <id> --staff S --custom-fields JSON
                                     批量修改自定义字段（≤20 项）

工单写命令不可逆：全部需要 --yes 确认（未给时返回 needs_confirmation + preview，不发请求）；
工单读命令（search/get/logs/list/filters/count）实时只读、无 --yes；
名字参数（--staff/--assignee/--group/--follower）走本地库解析，歧义拒绝发送。
qiyu session get <session-id> [--profile <档>] [--no-mask]
                                     会话详情（实时；默认 PII 脱敏、--no-mask 拿原值；
                                     工单的 connectionId 可直接当作 session-id 传入）
qiyu session messages <session-id> [--mtypes <csv>] [--profile <档>] [--no-mask]
                                     会话消息记录（mTypes 逗号串，缺省 1..8；msg 正文默认不脱敏）
qiyu session live [--profile <档>] [--no-mask]
                                     实时会话总览（固定筛选：全部；响应 -1 = 无数据）
qiyu session queue <组 id 或组名> [--db <路径>] [--backend <后端>] [--profile <档>] [--no-mask]
                                     组排队情况（组名走本地快照解析；数字 id 零开库；
                                     空数组 = 无人在线；非空行键 id/realname/servingCount/maxServeCount 已按 live 样本登记）
qiyu session categories [--profile <档>] [--no-mask]
                                     咨询分类树（实时；children 叶子是 null 不是空数组）
qiyu session template <session-id> [--profile <档>] [--no-mask]
                                     会话自定义字段模板与历史值（实时）
qiyu session evaluation [--from-type <渠道>] [--profile <档>] [--no-mask]
                                     评价设置（默认渠道 WEB，未带 flag 也显式发送）
会话读命令全部只读、无 --yes，默认 PII 脱敏（--no-mask 才拿原值）；
除 session queue 按组名解析读本地快照外，其余六条不打开本地库（--db/--backend 被叶级拒绝）。
qiyu skill install [--dir <path>] [--link <agent>]... [--no-link] [--force] [--dry-run]
                                     安装 skill 正文并链接进各 Agent 的 skills 目录
qiyu skill check [--installed [--dir <path>] | --compare [--dir <path>]]
                                     校验 skill 引用的命令/表/错误 kind（有违规退出码 1；
                                     --compare 下内容不一致也算失败）
qiyu skill where [--dir <path>]      报告实体目录与各 Agent 链接状态（只读，不修复），
                                     并报已安装正文的契约号与 compatible 判定
qiyu --version                       包版本 + skill_contract_version
```

### 月报取数（按月同步 + 问题类型分布 + 覆盖自检）

以 2026-10 为例，三件套（全程只读七鱼、不写任何服务端数据）：

```bash
# 1. 按月同步会话（窗口自动拆分/重试/断点续跑/幂等由同步引擎负责；
#    --month 等价于 --since <月初> --until <次月初>，与显式两端互斥）
qiyu sync run sessions.export --month 2026-10

# 2. 覆盖自检：期望的上海自然日 vs 库内实际覆盖（只读、零外呼）
qiyu sync coverage --table sessions --month 2026-10

# 3. 问题类型分布：把会话自定义字段的取值（code）聚合成会话数，label 由选项表本地解析
#    （字段名以你企业 payload.customFiled[].name 的实际取值为准，大小写敏感）
#    大月整月单条在 DuckDB 实测 60–80s，建议放宽超时（默认 30s 会超时）
qiyu query --custom-field '<问题类型字段名>' --month 2026-10 --timeout 300
```

判读要点：

- `sync coverage` 覆盖不完整**不改变退出码**（覆盖不完整是查询结果、不是命令错误）——
  按 `data.complete` 分支。`missing_dates` 里某天可能是「那天真的没有会话」、
  「没同步到」，或「该日的行时间值不符合约定形态被过滤」（第三种看 `meta.warnings`
  的脏值诊断）。`failed_windows` 是 `sync_gaps` 里与该区间相交的记录——它收录**全部**
  相交记录，包括成功窗上的业务提示类 reason（窗口数据已提交，但可能个别行没落库或
  只是筛选未命中，判读按 reason 分档，见「sync 命令的输出」的 gaps 图例）；
  `false` 时对同一区间重跑 `sync run` 补齐再复查。
- **大月容量提示**（2026-12-05 真数据实测，12.7 万会话/月；2026-12-06 复核）：DuckDB 读
  沙箱已把 `threads` 封顶 4（默认值等于机器核数，8+ 线程下大查询的每线程缓冲会撞穿
  1GB）——12.7 万会话整月单条 `query --custom-field` 本机 CLI 端到端实测约 60–80s 跑完（纯聚合 SQL 直连 28–45s），结果与
  分周求和逐项一致。**该时长超过默认超时 30s，整月查询请带 `--timeout 300`。** 数据量
  更大或机器更慢时仍可用 `--since`/`--until` 按周分片——query 族的时间谓词是**闭区间**
  （`>= since AND <= until`），相邻分片要在边界毫秒上互补：后一片
  `--since 2026-10-05T00:00:00+08:00`、前一片 `--until 2026-10-04T23:59:59.999+08:00`，
  同一毫秒只落在唯一一片，各 code 的 `sessions` 逐周求和即整月值。分片边界一律用
  **显式 ISO 时刻**：只写日期的 `--until` 上界是当天 0 点（会切掉当天），而相对形态
  （`7d`/`yesterday`）锚定**当前时刻**（`--until 7d` 是 now−1ms，不是 7 天前），
  两者都不构成可拼接的分片边界。
  在慢盘容器化的 MySQL 上整月单条实测约 94s（已去除重复 JSON 解析与 NULL 数组构建），
  配 `--timeout 240` 可一次跑完；更慢的盘上同样建议分周。
  `sync coverage` 的内部预算已按真库实测放宽到 300s（整月日分桶在该环境实测 89s）。
- `query --custom-field` 只输出 code / label / 会话数，payload 不落输出；
  label 匹配不到为 `null`（不猜）；字段与选项表的关系以真实返回为准
  （用 `qiyu query --sql` 抽查一行 payload 可确认字段名）。
- **工单口径**：本 CLI 不为工单域臆造 QIYU 前缀专用列（无真实样例）；工单总量以 ITSM
  的 QIYU 前缀为唯一口径，本地用 `qiyu query --sql` 读工单 payload 做交叉核对
  （字段名以 `qiyu db describe tickets` 与真实返回为准）。
- 时间口径：`--month` 是上海自然月；对 query 族（闭区间谓词）右端取本月最后一刻
  （时刻型列 `resolved_range` 回显 `…-31T23:59:59.999+08:00`；日期型列（iso-day）
  两端取整为上海日零点，回显 `…-31T00:00:00+08:00`），次月 1 日 0 点的会话/日行不计入本月。

## 输出契约

这是本项目的核心。Agent 靠**退出码**和 **stdout 的 JSON** 做决定，不解析人类文本。

### 成功

```json
{"ok":true,"data":<接口载荷>}
```

`ok` 与 `data` 两个键恒在：`data` 即使为空也写成 `null`（不会整个消失），这样 Agent 能区分
"接口无载荷"与"我解析错了"。`meta` 是**条件键**：没有元数据时不出现。当前每条成功命令
都至少带 `meta`（多为 `field_notes`，`api call` 至少带 `endpoint`），但**读 `meta` 前仍要
先判存在** —— 键不出现 = 没有这项信息（与下方失败信封的可选键同一纪律），不是 `null`、
更不是解析失败。

`meta.warnings` 是**全命令共用**的软告警通道（各命令 `field_notes` 不再逐条重复解释它）：
多数命令只在非空时出现（查询命令族例外——它的 `meta` 恒含该键、可为空数组，见下文
「查询命令的输出」），数组，条目是字符串，或 `{kind, message}` 对象（`kind: "skill_drift"` = 本机
装的 skill 正文与当前 CLI 不配套，含义与动作见上文「兜底提示」）。它**不改变退出码、不影响
`data`**；未知条目也要如实转述给人类，不要丢弃。

### 失败

```json
{"ok":false,"error":{"code":"...","kind":"...","retryable":false,"message":"...","hint":"..."}}
```

**请按 `kind` 分支，不要按 `code`。** `code` 只是个标签：它可能是服务端的数字码
（如 `14009`），也可能是本 CLI 合成的词（`usage` / `network` / `internal` /
`auth_missing` / `config_insecure` / `config_invalid` / `confirm_required` / `store_locked` /
`store_not_initialized` / `local_rate_limit` / `query_error` / `sandbox_blocked` /
`query_timeout` / `sync_not_run` / `unknown`）。合成词在官方错误码表里查不到。
⚠️ 上面与 `qiyu --help` 里的是一批**常见值**，不是穷举：`kind` 的单一事实源是
`src/core/errors.ts` 的 `ERROR_KINDS`，逐条的成因与动作表见 skill 文档 `errors.md`
（`qiyu skill install` 后随正文提供）。

错误信封还可能有这几个**可选**键（缺省即不出现该键）：

- `retry_after: {seconds, source}` —— 建议等待秒数与它的来源（`header` = 服务端
  `Retry-After` 响应头直接指定，最可信、优先于其余来源 / `observed` 实测 /
  `doc` 文档值 / `local` 本地令牌桶 / `fallback` 保守兜底）
- `retry_strategy` + `fallback` —— **只在 `api call` 撞限流、且该接口非危险操作、
  有对应本地表、本地库文件存在时出现**：`"switch_to_local"` + 一条
  `qiyu query --table <表>` 命令。⚠️ 表存在**不等于**已同步或覆盖你要的时间窗，
  先 `qiyu db tables` 看行数、`qiyu sync status` 看水位再采信（`hint` 里也写了这句）
- `confirm_required` / `confirm_arg` / `risk` / `target` —— 退出码 4 的四件套

`api schema <id>` 的 `data.rate_limit` 是**三态**：不出现该键 = 该接口未登记在本地限频表
（没测过）；`null` = 实测无限制；对象 = 有限频（含 `scope`，当前恒为 `endpoint`）。

### 退出码

| 退出码 | 含义 | Agent 该做什么 |
|---|---|---|
| `0` | 成功 | 读 `data` |
| `1` | 业务错误 | 看 `kind`/`retryable` 决定重试或上报 |
| `2` | 用法错误 | 改参数重来（`--strict` 误拒除外——那是本地参数表未收录，不要删字段重试） |
| `3` | 网络错误 | 退避后重试 |
| `4` | 需要 `--yes`（写接口仍需显式确认） | **停下来，向人类确认** |

### 用法错误是双通道的

用法错误的**同一句话**会同时写到 `stderr`（给人看）和 `stdout` 的 `{ok:false,error}`
（给 Agent 看）。所以无论人还是 Agent，都不会读到空输出。

### store 命令的输出

`store init` 与 `store status` 成功时输出六字段：`path` / `backend` / `config_path` /
`config_exists` / `schema_version` / `tables`，外加 `meta.field_notes`（逐键释义）。
其中 `tables` 是表清单，但**形状随命令不同**：`store status` 给 `[{name, rows}]`（行数是
真实 `COUNT(*)`），`store init` 给表名数组 `["a","b"]`。
⚠️ 另外两点容易误读：`tables` 只列**本 CLI 声明的表**（`TABLES`，与 `db tables` 同一组、
含内部表 `schema_version` / `sync_state` / `sync_gaps`，所以两边数量应当一致）；库里
有而本 CLI **未声明**的表（旧版 CLI 或其它工具建的）不出现在 `tables` 里，而是在
`meta.warnings` 中点名 —— 数量不等时先读 `warnings` 判成因，不要径直断定「有表缺失」。
与声明表**同名但不是基表**的对象（view、外部表等）同样不进 `tables`、在 `warnings` 里点名
（**点名实际类型**，如 `类型 VIEW` / `类型 FOREIGN` —— 不同类型的成因与改法不同，
只笼统说「view 等」会把外部表引向错误的改法）：
`store status` / `store init` / `db tables` / `sync verify` / `db describe` / `query --table` /
`stats fields` 都不会去执行它（一条同名 view 的本体若读外部文件或引用已删的表，执行它会让整条
命令失败；`db describe` 只出声明元数据、`row_count` / `time_range` 为 null，`query --table` 与
`stats fields` 报 `store_not_initialized` 并给出「换一个 `--db` 重建库 + `sync run`」的恢复动作
—— 措辞按库形态分岔：文件后端是新的数据库文件路径，postgres / mysql 是服务端新建的空库与新连接串）。**大小写也算同名**：DuckDB 标识符大小写不敏感，
`"TAGS"` view 会被 `"tags"` 解析到并执行。

`schema_version` 要跟当前 CLI 的版本（`LATEST_VERSION`）比才有意义，小于它就是
旧版 CLI 建的库，`store init` 只补建缺失的迁移、不重放已应用的。`store status` 的每次调用都要对
各表做全表 `COUNT`（行数无缓存），轮询代价与数据量成正比，Agent 不应把它当作高频健康
检查来用。

### sync 命令的输出

`sync run` 的 stdout 是 `{tasks:[...], truncated:false}`。每个任务含这些字段：

| 字段 | 内容 |
|---|---|
| `task` | 任务 id |
| `status` | `complete` / `partial` / `failed`（逐值见下） |
| `windows` | `{total, succeeded, failed, skipped, contained?}`，恒有 `total = succeeded + failed + skipped` |
| `rows` | `{fetched, written}` |
| `resolved_range` | 本轮请求的 Asia/Shanghai `+08:00` ISO 二元组（含义见 `meta.field_notes`） |
| `watermark` / `last_synced_at` | UTC `Z` 形态，与 `resolved_range` **写法不同**（见下） |
| `gaps` | 本轮失败 / 提示的缺口，`gaps[].range` 与 `resolved_range` 同形态 |
| `notes` | 中文说明数组（恒在，常为空），见下 |

**`windows.skipped` 有三种成因**：跳过的**残段窗**数 + **整窗晚于末端上限被丢弃**的窗数 +
**覆盖窗失败**时其名下被合并、该拉没拉的窗数。

**`windows.contained`** 仅在 > 0 时出现：完全落进前一窗**回看重叠区**、被合并的窗数
（overlapDays > 0 的任务）。**覆盖窗成功**时数据已由那一窗覆盖，所以既不算 skipped、
也不计入 total；覆盖窗失败时这些窗改记 skipped 并逐窗出进度行。
物理切出的窗数 = `total + contained`。

`notes` 是中文说明数组（恒在，常为空），内容是「有意跳过」、**不是故障**——看到它不代表本轮失败。两个生产来源：

- 「请求区间早于接口可得数据的最早边界」（把「区间不可得」与「同步故障」分开）；
- 日对齐任务遇到非上海日界的 `--until`，两档：该日不早于末端上限（调整 `--until` 无用，
  要等上限自然前移再跑增量）；或末窗是半个自然日、按残段窗跳过（该日未同步，
  要含该日请把 `--until` 写到次日 0 点）。

末段有无被跳过看 `windows.skipped`，不要只凭本数组为空判断。

⚠️ **`watermark` / `last_synced_at` 是 UTC `Z` 形态**（引擎写库的原样字符串），与同一行里
`resolved_range` 的 `+08:00` 形态**写法不同**——两者可以是同一时刻
（实测 `"…08:53:20.000Z"` 与 `"…16:53:20+08:00"` 是同一瞬间）。直接按字符串比较会得出
相反结论，先解析成时刻再比。`watermark` 是「数据覆盖到哪」，`last_synced_at` 是
「那次提交发生在什么时候」——注意**它按成功窗更新、不按轮**：一轮里有部分窗口失败
（`sync run` 报 `partial`）时它照样被更新（实测：中窗失败 → `partial` 而它已是末个成功窗
的提交时刻）；它也**可能晚于水位实际前进的时刻**（断链后的成功窗仍刷新它，水位却冻结在
连续成功末端，实测同一轮里两者相差数分钟）。只有整轮没有任何带水位写入的成功提交
（首窗即失败 / 全窗失败 / 快照失败 / 窗口全是被跳过的残段窗）才保留上一轮的值。
`sync status` 的这两个字段形态相同，但它的 `gaps[].range` 与 run 不同（epoch 毫秒原样，
见下）。

**`ok` 与退出码的双轨语义**：`ok:true` 表示「命令已产出结果」，**退出码才是成败的权威
判据**。以下五种情况 stdout 都是 `{ok:true,data:…}`（**没有** `error` 对象）而退出码为 1
——「结果里有问题」就是它要报告的内容：`sync run` 全窗失败（`status:partial` 且
`windows.succeeded = 0`）、`sync verify` 的 `drift` 非空、`sync install` / `sync uninstall
--yes` 有命令执行失败、`skill check` 有违规、`skill check --compare` 两侧不一致。
请先看退出码，再看 `data`；不要因为它们退出码 1 就去读 `error.kind`。

**`tasks[].status` 的三个取值**（`sync run`；逐值动作见输出的 `meta.field_notes`）：

| status | 含义 | 该做什么 |
|---|---|---|
| `complete` | **没有失败窗口**（`windows.failed = 0`） | 正常。⚠️ 不保证「全部窗口都跑了」：`windows.skipped` 可能大于 0（残段窗 / 整窗晚于末端上限两种；覆盖窗失败那种只会出现在 `partial`），判实际覆盖看它 |
| `partial` | 至少一个窗口失败 | 它**也覆盖「一行都没落」**：全窗失败时 `windows.succeeded = 0`，退出码仍为 1。两个计数字段怎么读见下 |
| `failed` | 快照任务的失败（本地限频闸门拦截 / 上游取数失败 / 落库失败或行数核对不符） | 快照没有窗口循环，所以不会出现 `partial`；反过来 windowed 任务也**不会**给出 `failed` —— 全窗失败同样是 `partial` |

上表两处展开：

- **`complete` 时 `windows.skipped > 0` 有两种成因**：跳过的残段窗、整窗晚于末端上限被丢弃。
  第三种成因（覆盖窗失败时其名下被合并的窗转 skipped）必然带 `windows.failed > 0`，
  **只会出现在 `partial`**。
- **`partial` 的两个计数分开读**：`windows.succeeded` 是成功窗数（空窗也算成功，
  大于 0 不代表有行）；`rows.written` 是写入行数（为 0 也可能是「窗口都成功、只是上游没数据」）。
  ⚠️ `count_mismatch` / `write_failed` 的失败窗记的是「参与核对的应写行数」——那批行已回滚、
  实际没落库，这两类失败窗存在时它**偏大**。

`sync status` 的 `data` 是 `{tasks:[…]}`（图例键即该路径下的字段，如 `tasks[].range_status`），
每任务输出 `{task, watermark, range_status, last_synced_at, resolved_range,
gaps, gaps_count, locked}`：`resolved_range` 是上次成功推进的水位区间（形态同 run 的
`resolved_range`，但 `start` 是**水位起点语义**、含可能被跳过的首残段前缀 ——
本命令不输出 `windows.skipped`，判实际覆盖要看 `sync run` 的 `windows.skipped`），
`gaps` 是历史缺口逐条 `{range, reason, detail, recorded_at}`。

**`range_status` 的取值**（逐值动作见 `meta.field_notes`）——⚠️ **两个取值的字面都与
事实不符，别按字面用**（2026-10-27 实测）：

| range_status | 真实含义 | 常见误读 |
|---|---|---|
| `complete` | **水位推进过**（引擎每个成功窗都写它） | ❌ 不是「全窗口成功」：3 窗中窗失败 → run 报 `partial` 而这里仍是 `complete`。判数据完整要综合三个判据，见下 |
| `pending` | **最近一次运行没推进水位**（每轮开跑就置 pending，成功窗才推回 complete） | 有三种误读都要避免，见下 |
| `null` | 该任务在 `sync_state` 里**没有行** | ❌ 不是「同步失败」：从未跑过，或只跑过被跳过的残段窗 |

上表两处展开：

- **`complete` 的「判数据完整」三个判据**：**覆盖范围**（`resolved_range`，以及 `sync run` 的
  `windows.skipped` —— 本命令不输出它）、**历史缺口新鲜度**（按 `range` 对照，见下）、
  **空 `gaps` 不等于完整**（`skipped > 0` 时可能 `gaps` 为空但仍有未覆盖段）。
- **`pending` 的三种误读**：❌ 不是「库里没数据」（首窗失败时后续成功窗照常落库、只是不推水位，
  实测 pending 且表里有 2 行）；❌ 不是「从未同步过」（先成功一轮、再跑一轮首窗失败同样回到 pending，
  而 `watermark` 保留上一轮的值）；❌ 也不要仅凭它断言「没在同步」：DuckDB 后端上并发写者会让本命令
  退避等待（等到后读到的是那一轮的结果），SQLite 后端上读者不被挡住、`pending` 可能正是进行中的写入。

`locked:true` 表示 `sync_state` 里有一枚未清理的写者章。它是否等于「正在同步中」按后端看：
DuckDB 后端上真正持锁的进程会把本命令挡在打开阶段（`readOnlyRetryMs` 退避等待，默认 30 秒），
读到 `true` 说明写锁当前为空、章是上次被强杀留下的残留，重跑 `sync run` 即可；
SQLite 后端上读者不被写者挡住，本命令可以在一次写入进行中打开——`true` 也可能是**正在进行的**
同步（对照 `range_status=pending` 与 `last_synced_at`），确认没有 qiyu 进程在跑而仍为 `true`
时才是残留章。

`gaps` 是 `sync_gaps` 里的**历史**缺口，含已不再适用的旧记录（成功窗只清它自己那个
起点的缺口；换了窗口边界重跑不会清掉旧起点的记录）——`gaps` 非空 ≠ 当前数据有问题。
⚠️ 旧记录与新记录的 `reason` **相同**，按 `reason` 区分不出新旧；`range` 也只能说明
「相关」——换边界重跑后数据可能已补齐，而旧缺口的 `range` 仍与你评估的区间重叠。
**没有一次覆盖核对就不能确认新鲜度**：报「该区间有历史缺口记录，新鲜度未确认」，
不要直接报成当前故障。⚠️ `gaps[].range` 是 epoch 毫秒字符串（原样回显存储值），与 `sync run` 的
`+08:00` ISO 形态**不同**，比较前先统一形态。

`sync verify` 输出 `{tasks:[…]}`，每任务 `{task, local_rows, expected_from_api, state_windows_consistent, drift}`：
**`expected_from_api` 只对快照任务有意义**（上游 fetch 的行数）；windowed 任务不做上游
全量重拉，该字段恒为 `null`，核对方式是「本地行数 ↔ sync_state 成功状态」的一致性
（`state_windows_consistent`）——两种任务的核对方式不同，读 drift 前先看任务 kind。
`local_rows` 在本地同名对象不是基表（view、外部表等）时为 `null`（drift 有 `not_base_table`，
detail 里点名实际类型，见下图例）。
`sync tasks` 每任务含 `sensitive_columns`——该表标注为敏感的 PII 列清单（会话/工单的
`payload` 列在列内，它是整行 PII 的完整副本，不要 `SELECT *`）。本阶段**没有**任务的
启用/停用机制：注册表里的任务总是全部执行（选定任务靠命令行显式列出）。

**`gaps[].reason` 的全部取值**（Agent 按值分支；`sync run` 的 `gaps` 条目不含
`recorded_at`，是本轮即时产出）：

| reason | 含义 | 该做什么 |
|---|---|---|
| `rate_limit_local` | 本地限频冷却未到点（持久化冷却，跨进程有效） | 等到 `detail` 里的时刻再重跑覆盖该区间；提前重跑必然再失败 |
| `fetch_failed` | 取数失败（有界重试后仍失败，本窗未写入） | 稍后重跑覆盖该区间 |
| `write_failed` | 落库失败（事务已回滚，本窗未写入）。⚠️ 若 `detail` 点名「在库里不是基表（view 等，写入被库拒绝）」：该表已被同名 view 取代，**重跑必然再失败** | 一般情况检查本地库（锁/磁盘）后重跑；被 view 取代时按 `detail` 里给出的**完整重建命令**执行（措辞随库形态分岔：文件后端「备份旧库文件 → 新路径」，postgres / mysql「服务端建空库 → 新连接串」） |
| `count_mismatch` | 写入意图行数 ≠ API 声明行数（事务已回滚） | 重跑；持续不符报告人类 |
| `knowledge_row_malformed` | 快照映射时缺键列的行被丢弃（响应形态漂移）；含知识库类目树里缺 id 的节点（连同其子树） | 报告人类核对接口形态；快照全删重插下这些行已消失 |
| `staff_id_list_malformed` | 分两种：`staffIdList` 非数组 → **该组全部成员**未落库（整组跳过）；成员 id 为空 → **该成员**未落库（同组其余成员照常落库） | 报告人类核对接口形态；快照全删重插下这些成员已消失 |
| `row_missing_key` | 映射时行缺主键列（缺键或空串），**该行未落库**；`detail` 是丢弃行数（工单日志另点名整单未拉取数） | 报表 / 工单 / 工单日志：报告人类核对接口形态；行数核对不含这些行，窗口仍可能 complete |
| `filter_matched_no_staff` | 报表筛选条件未命中任何客服（本窗按 0 行记） | 结合筛选条件判断——它不是「没有数据」的证据 |
| `export_fixture_unreported` | 导出流未上报窗口声明行，空窗可能真空也可能被截断 | 抽查该窗行数，必要时重跑 |
| `export_window_mismatch` | 导出声明的窗口宽于请求（重叠行由幂等 upsert 吸收） | 数据不受损，知悉即可 |

⚠️ 上表里 `rate_limit_local` / `fetch_failed` / `write_failed` / `count_mismatch` 是**失败缺口**
（该窗未写入）；其余都是**成功窗上的提示**（窗口数据照常提交）—— `gaps` 非空不等于同步失败。
但「提示」**不等于「数据没缺」**，两档要分开读：
`knowledge_row_malformed` / `staff_id_list_malformed` / `row_missing_key` 描述的行**确实没落库**
（`detail` 是丢失规模，必须核对上游形态；⚠️ `staff_id_list_malformed` 的整组一档只给
**受影响的组数**与「成员数未知」—— 它不是行数，别当规模直接用）；`filter_matched_no_staff` /
`export_fixture_unreported` / `export_window_mismatch` 则**未必缺数据**
（可能只是筛选没命中、或空窗本来就空，按 `detail` 判断）。
新增 reason 必须同时更新本表与源码枚举（`tests/sync-enums.test.ts` 双向核对）。

⚠️ `sync run` 的缺口条目还可能带 `may_have_applied: true`：仅当该缺口的底层失败是**危险
接口（写操作）请求已发出后**的可重试失败时出现（判据同错误信封的 `error.may_have_applied`；
缺席 = 与请求执行无关）。此时该写请求**可能已被服务端执行**（如会话导出可能已建出导出
任务），重跑该窗会再发一次同一写请求 —— 先只读确认再决定。同一句话也写在该缺口的
`detail` 文本里（`sync_gaps` 没有这一列，`sync status` 的历史缺口按 `detail` 判断）。

**`drift[].kind` 的全部取值**（`sync verify`）：`not_synced`（从未同步 → 先 `sync run`）、
`state_pending`（上次运行未完成或中断 → 重跑 `sync run` 补全后再 verify）、
`count_mismatch`（本地行数 ≠ 上游行数，仅快照任务 → 重跑覆盖，持续不符报告人类）、
`fetch_failed`（上游取数失败，**无法核对 ≠ 一致** → 稍后重试 verify）、
`not_base_table`（本地同名对象不是基表（view、外部表等，detail 点名实际类型），**未做行数核对** —— 执行它的主体会读到
错误数据或直接失败，此时 local_rows 为 null、快照任务也不发上游请求 → 用 db tables 看
对象类型；本 CLI 的表已被同名对象取代时需换一个 `--db` 重建库再 `sync run`（文件后端换新路径、
postgres / mysql 换服务端新建的空库与新连接串），detail 里给了完整命令）。

⚠️ `sync verify` 的 `state_windows_consistent: true` **不等于「数据完整」**，`drift` 为空
或退出码 0 **同样不能当完整性证据**。对 **windowed 任务**，本命令只核对同步状态记录，而
`range_status=complete` 只说明水位推进过（见上表）——2026-10-27 实测：3 窗中窗失败的库，
`verify` 直接给出 `drift: []` + 退出码 0，而 `sync_gaps` 里那条 `fetch_failed` 仍在。
（快照任务另有上游行数核对，见上 `expected_from_api`。）windowed 的完整性要另行核对
两处：`sync status` 的 `gaps` 与 `resolved_range`（能否确认新鲜度见该段说明），以及
`sync run` 的 `windows.skipped`（本命令与 `sync status` 都不输出它）。

`sync coverage --table <表>` 的 `data` 是平铺对象
`{table, task, range, complete, days_total, days_covered, missing_dates, failed_windows,
watermark, last_synced_at}`：给定区间（`--month` 或 `--since`+`--until`，**必须完整**），
把区间按上海自然日展开成「期望日期」，再取该表时间列落在区间内的值按天分桶，求差得到
`missing_dates`；`failed_windows` 是 `sync_gaps` 里与该区间**相交**的缺口
（`{start, end, reason}`，同区间同原因去重，`end` 为 null = 未知终点按延伸到无穷保守计入，
非毫秒存量行原样回显）。⚠️ `failed_windows` 收录全部相交记录：成功窗上的业务提示类
reason（如 `row_missing_key` / `filter_matched_no_staff`）也在内——对这些 reason 窗口
数据已提交，但丢失档（`knowledge_row_malformed` 等）的行确实没落库，判读按 `sync run`
的 gaps 图例分档。区间内时间值不符合约定形态的行被排除、不参与分桶（`meta.warnings`
有脏值计数），其所在自然日会被算作缺失。
覆盖不完整**不改变退出码**：`complete` 为 `false` 时按数组补跑，命令本身仍退 0（覆盖
不完整是查询结果，不是命令错误——与 `resolve` 的 `not_found` 同口径）。只接受**同时**
有 windowed 同步任务与时间列的表：快照型任务（`knowledge_items` 等）没有窗口概念 → usage；
有任务但没有时间列的表（`tickets` / `ticket_logs`）无法按自然日统计 → usage；区间里
只给一端是 usage 错误（「应覆盖多少天」无定义）。`watermark` / `last_synced_at` 形态与
`sync run` 相同（UTC `Z` 原样字符串），⚠️ 与 `range` 的 `+08:00` 形态写法不同。

**聚合报表按天切片（窗口 1 天）**：九个报表接口返回的是**窗口聚合值**（`overview` 一行
全局汇总、`staffworklod` 每客服一行、`transferHuman` 恒 1 行），响应里的 `date` 原文是
"this date has no specific meaning, it only indicates the start time of the current query"
——多天窗口会把 N 天汇总标成某一天（`daily_overview` 的「每日概览」会读到 31 天累计值）。
所以窗口上限是 **1 天**（唯一例外：`staff_attendance`/考勤响应逐行带可信小时戳，保持
31 天窗口、`stat_date` 按该行时间戳推导）。**代价如实写在明处：窗口数 = 天数**，
`sync run --full` 对报表任务会从 1970 起切出**上万窗**（≈ 56 年 × 每天 1 窗，每窗至少
一次调用）——首跑与回补历史请用 `--since/--until` 限定区间（如 `--since 30d` = 30 窗/任务）。

**窗口端点按上海日界对齐**：8 张**声明了 `windowAlign: 'shanghaiDay'` 的报表表**（考勤除外）的窗口起点按
上海自然日 0 点对齐——其中 6 张的 `stat_date` 在主键里（`order_performance` 的主键是
`order_id`、`staff_salary_detail` 的是 `staff_id + work_date`），这 6 张才可按 `stat_date` 关联——水位续跑（`watermark+1ms`）或任意时刻
`--since` 产生的「错相位窗」（如 `[今天18:23, 明天18:23)`）只写一行 `stat_date` 却装着
跨两天聚合、还会把「明天」日的行删掉不重写。对齐后：**实际拉取的每窗恰是一个完整上海
自然日**，按日增量的「每日概览」日行恒为全天值。**显式区间的非日界首末段是残段窗**（如
`--since 30d` 的首段 `[起点, 次日0点)` 与末段 `[昨天0点, 终点)`、`--full` 起点钳出的
16 小时段）——引擎**跳过不落库**（半日聚合不写日行，避免覆盖该日的整日聚合值；
`windows.skipped` 如实计数、每窗一条 stderr 进度行）。**`skipped` 也计入「整窗晚于
末端上限被丢弃」的窗**（`windowEndClamp`，考勤/绩效请求到「今天」时）：这类窗同样
不 fetch、不算成功，但会出现在 `skipped` 里并逐窗出「晚于末端上限」进度行。
**第三种成因：覆盖窗失败的合并窗**——overlapDays > 0 的任务里，被前一窗回看重叠区
合并的窗在覆盖窗成功时算 `contained`，覆盖窗失败时就是「该拉的没拉」，改记 `skipped`
并逐窗出「须重跑补齐」进度行；此时本轮 status 必为 `partial`，看 `gaps` 找到失败的覆盖窗。
`skipped > 0` 不等于「都是有意不拉的窗」，判实际覆盖先分清这三种成因。**末残段**的整日值**可能**由其
请求区间覆盖该整天的日对齐 run 补全（水位停在最后一个整日窗末端；若下一轮的请求区间
仍未覆盖该整天，该段仍是残段、继续跳过——不保证「下一次 run」就补上）；
**首残段**不落日行也**不补**——该半日段没有合法落点（写入即半日覆盖整日），属显式
`--since` 的边界语义（`windows.skipped` 与 stderr 进度行如实可见），要覆盖该日请给
更宽的 `--since`（起点落到该日 0 点或更早；`resolved_range.start` 的前缀不会自动前移）。
`resolved_range.start` 是**水位起点语义**（含可能被跳过的首残段前缀，≤ 1 天、不会
自动前移），表内首个整日行可能是 `> start` 的次日——读方按 `resolved_range`
的 end（水位）与 `skipped` 判断真实覆盖。
末窗终点被 `--until` 钳制（窗数至多多 1）。

**`sync install` 与调度环境**：调度条目不继承你的 shell 环境——launchd 的用户域不含
shell rc 变量。存储定位走环境变量（`QIYU_DB_PATH` 等）时，install 会把**解析出的绝对
路径/名称固化为调度命令的 `--db/--profile/--backend` 参数**（显式 flag 优先；只走配置
文件或默认值时不固化，调度任务自己读得到 HOME 下的配置文件）。⚠️ 空串视为未设置
（`export QIYU_PROFILE=` 是"变量没填"的典型形态，不会被固化成 `--profile <空>`——
那会让每次调度执行都报「--profile 不能为空」）。`QIYU_DB_PATH=` / `QIYU_STORE_BACKEND=`
同理：**解析结果不固化**——否则等于把"当时读到的配置文件值"悄悄升级成一个显式 flag，
之后改配置文件对已装的调度任务永远不生效。若凭证走
`QIYU_APP_KEY`/`QIYU_APP_SECRET`，请确认其对该调度上下文可用——调度条目**不写入任何
凭证**（秘密进 plist/unit 文件是安全红线），launchd 也不继承你交互 shell 里的变量。
⚠️ 环境凭证与 `--profile`/`QIYU_PROFILE` 并用是用法错误（退出码 2）：调度命令带了
`--profile <档>` 的，凭证只能来自该档的配置文件（上一节的做法）；要用调度器注入的环境
凭证，调度命令就不能带 `--profile`。
⚠️ 上面说的是**环境变量**的空串。**显式 flag** 的空白取值是用法错误、不是「没给」：
`sync run --since ''` / `--until ''` 退出码 2（不传这个 flag 才是「不给区间」），
`sync install --schedule ''` 同样退出码 2，且消息把取值渲染成 `''` / `'   '`
（否则冒号后一片空白，Agent 读不出自己传了什么）。`query --table … --since ''`
一直是这个口径，sync 侧 2026-10-29 对齐（此前 `--since ''` 被真值判据当成「没给」，
`--full --since ''` 还**绕过互斥守卫**跑了一次全量重刷）。`sync install` 的 cron
解析也排在存储前置探测**之前**：未同步过的库上 `--schedule '不是 cron'` 报参数错误，
而不是先让你「去跑一次同步」再报。

### 查询命令的输出

五个查询命令都走同一个信封 `{ok,data,meta}`，`meta` 恒含 `warnings`（可为空数组）——
**0 行不等于没有数据**：**带时间过滤**而结果 0 行时，`warnings` 会说明「同步可能未覆盖该区间」，
而不是让你据此得出「那段时间真的没数据」。触发条件是**逐个判定的**：`--table` 通道给了
`--since`/`--until` 即触发；`--sql` 通道仅当 SQL 文本引用了业务时间列名
（`stat_date` / `work_date` / `hour_ts` / `startTime` / `endTime`）才触发——它与子句位置无关，
`WHERE stat_date > '…'` 也算；用**其它**列（如 `createtime`）的 `WHERE` 过滤出的 0 行不附带此警告。

`query --sql` 与 `query --table` 的 `data` 形态是 `{columns, rows}`（`rows` 为对象数组）；
`meta` 恒含：
`rows`（截断后的实际行数）/ `truncated`（是否被 `--limit` 截断）/ `limit_applied`（生效上限）/
`masked`（本次是否脱敏）/ `masked_columns`（**实际被改写**的列名，全 null 的列不算）/
`mask_warnings`（脱敏缺口与副作用警告）/ `resolved_range` / `data_coverage` / `warnings`。
**每个键的逐条释义与动作见输出的 `meta.field_notes`**（两个通道同一份，不必回头查本段）；
下面几条是人读版的重点。

- `--table` 通道的输出顺序是**确定的**：无 `--group-by` 时，**有时间列的表**按时间列降序、
  再按主键升序（`--limit` 截到的因此是**最新**的那些行）；**无时间列的表**只能按主键升序。
  有 `--group-by` 时按 `count` 降序、分组列升序。
- `resolved_range`：`--table` 给了 `--since`/`--until` 时回显**实际生效**的区间
  （`+08:00` ISO 二元组），不是原始输入——`iso-day` 表会向下取整到上海自然日，
  所以要按它判断覆盖了哪几天。`--sql` 通道恒为 `null`（任意 SQL 无法通用判定）。
- `data_coverage`：该表时间列在**过滤范围内**的 MIN/MAX（`+08:00` ISO）；`--sql` 通道恒为 `null`。
  它有三种 `null` 成因：`--sql` 通道 / 该表无时间列 / 范围内没有一行的时间值能过形态谓词
  （空表、过滤后 0 行、时间列全是脏值或 NULL）。前两种能从通道与表定义直接看出，
  第三种只能靠这条规则识别——时间列全是脏值时 `rows` 仍可能大于 0，没有时间过滤时这份响应里
  不会有关于它的警告。有些表的时间列里混着少量脏值（不是全是）：给了 `--since`/`--until` 时
  这些脏值行被时间过滤排除在 `rows` 与 `data_coverage` 之外，`warnings` 会点名数量。
  ⚠️ **它只有首尾两点，看不见内部缺口**——7 天里只有第 1、7 天有数据时照样报满区间。
  `iso-day` 表在**给了 `--since`/`--until` 时**另有 `warnings` 兜底（「区间内应有 N 个自然日，
  实际只有 M 个有数据」），**没有时间过滤时这条兜底不触发**；`iso-instant` 与 `epoch-ms` 表
  任何情况下都没有兜底，要核对内部覆盖得自己按自然日 `GROUP BY` 数行。
- `masked` / `mask_warnings` 的两个字面陷阱：`masked: true` 只表示脱敏开关开着，**不代表有值被
  改写**（那看 `masked_columns`，为空是常态）；`mask_warnings: []` 在 `--no-mask` 时**恒为空**，
  空**不等于**脱敏完整——那是「根本没脱敏」，风险警告在 `warnings` 里。⚠️ `mask_warnings`
  非空也**不只**意味着「脱敏不完整」：它还装脱敏对**分析结果**的影响——`GROUP BY` / `DISTINCT`
  的**分组键**是敏感列时，不同原值会被压成同一个脱敏值（分组与计数会失真，
  `SELECT userPhone AS p … GROUP BY p` 也照样报警；敏感列只出现在 WHERE 里不算），
  以及非敏感列按手机号/邮箱/IPv4 形态被误改。逐条读，不要只按一种含义理解。
- **`--sql` 通道的数值是 JSON 安全形态的字符串**：`COUNT(*)` / `SUM` / `BIGINT` / `HUGEINT` /
  `DECIMAL` 一律输出字符串（如 `"n":"12"`、`"d":"1.50"`），这是驱动为避免精度丢失的取舍。
  做算术或比较前先转数字（`Number(x)`）；`--table --group-by` 的 `count`、`db describe` 的
  `row_count`、`stats fields` 的 `observed` 则都是数字——两种口径不同，别混用。
- **`iso-day` 列在库内是 UTC `…Z` 形态**（上海日零点 = 前一日 16:00Z），而所有元数据出口
  （`db tables.time_range`、`db describe` 的 `unit`、`resolved_range`、`data_coverage`）呈现
  的是 `+08:00` 形态。`--table` 通道已处理取整语义；**`--sql` 里直接按字符串比较时要用 UTC 形态**，
  否则会少算一天（如 `WHERE stat_date >= '2026-10-12T16:00:00.000Z'`）。检测到
  「iso-day 列 + 日期形态字面量」时 `meta.warnings` 会明确提示——**只有与库内形态逐字一致
  的 `YYYY-MM-DDT16:00:00.000Z` 才不提示**：空格分隔（`… 16:00:00.000Z`）在字典序上排在
  `T` 之前、前导空白更小，用 `<=` 时会排除边界日甚至全表（判据看不到运算符，按方向安全一律提示）。
- `db tables` / `db describe` 的 `meta.notice` 恒在（本库含客户 PII 的提示）；
  声明与实况不一致（缺表/缺列/多列/时间列脏值）逐条进 `meta.warnings`，不静默——`db tables` 做表级
  与列集核对，`db describe` 给出该表的逐列差异细节。时间列里不符合约定形态的值**不进**
  `time_range`（否则 `not-a-date` 会在字典序上赢下 MAX），并由 warning 点名数量。
  ⚠️ **`columns` / `pii_columns` / `time_column` / `grain` / `primary_key` 是声明，不是库里
  的实况**：表被删、列被删或多出列时它们照旧原样输出，差异只在 `warnings` 里。
  `row_count` 与 `time_range` 则是**实测**（真去库里查）。`db tables` 的 `tables` 数组同理
  **只含库中真实存在的表**——声明有而库中无的表不在这里，只在 `warnings` 里点名。
  逐键释义见输出的 `meta.field_notes`。

`query --custom-field <字段名>` 是第三种查询方式（与 `--sql` / `--table` 三选一互斥）：
把会话 `payload.customFiled` 里 `name` **精确等于**该字段名的项展开，按取值（code）聚合
`COUNT(DISTINCT session_id)`，并用字段自带的选项表（项内 `description` 的
`[{"text":"CODE-LABEL"}]`）本地解析 label。输出 `data.columns = ["code","label","sessions"]`
与 `data.rows`（code 升序、没有 code 的项单独成组排最后），`meta` 含 `field` /
`resolved_range` / `warnings` 等（**没有** masked 系列——聚合结果只有字段取值与计数，不含声明 PII 列；字段本身若是自由文本，其取值原样作为 code 输出、不经过脱敏，
`--no-mask` 对它不适用，同用是 usage 错误；`--group-by` 同理）。
label 匹配不到为 `null`（不猜、不回退成整串）；时间过滤走会话开始时间、与 `--table`
同一套解析（支持 `--month`）；字段名大小写敏感，0 行时 `warnings` 会点名这一点。
坏 JSON 的 payload 行不会炸掉整条查询（方言 SQL 里有形态守卫），也不计入结果。

`stats fields <报表>` 的输出把**声明**与**观测**分开：`table`（回显本次统计的报表表名，
不是「库里有哪张表」的依据）、`declared`（每条带 `source`：
`design-doc` 实测 / `name-suffix` 命名推断）、`observed`（`rows_present` / `minus_one` /
`nulls` / `min` / `max`）、`unknown_fields`（判不出单位的字段）、`sentinel`
（`-1` = 该窗口或筛选条件没有匹配到数据，**不是负数比率**）。

**`declared` 的取值**（Agent 按值分支；每个值都带释义与动作，见 `meta.field_notes`；
本图例与源码枚举由 `tests/stats-field-notes.test.ts` 双向核对）：

`declared.<字段>.unit` —— `ratio` 比率（实测样本 `assignedRatio=0.987` 是 0–1 的小数、
**不是** 0–100 的百分数；但只有该字段经实测，其余 `ratio` 是命名推断，而 `observed` 的
min/max **只能核对一致性、不是量纲证据** —— 量纲不明确时报告原值并标注不确定，不要自行
换算成百分比）/ `count` 计数 / `ms` 毫秒（实测 `loginDuration` 天粒度 = 86400024）/
`unknown` 判不出单位 —— **不是「没有单位」**，如实写「单位未知」、不要猜，这些字段同时
列在 `unknown_fields`。

`declared.<字段>.source` —— `design-doc` 设计稿实测明说（可信度最高）/ `name-suffix`
按字段名后缀推断（`*Ratio`/`*Radio`→`ratio`、`*Count`/`sessions`→`count`、
`*Duration`/`*Time`→`ms`）—— **是命名推断，不是实测**。

`declared.<字段>.higher_is_better` —— **恒为 `null`**：设计稿与本 CLI 都没有
「越大越好还是越小越好」的上游依据，不猜；不要把 `null` 读成「本字段恰好没测到」或
把它当 `false`，判断趋势好坏只能由人给口径。`-1` 是厂商未文档化的哨兵值，
`observed.minus_one` 与 `rows_present` 相等时说明该字段本次全是哨兵。
⚠️ 这是**聚合观测，不是逐行取值**：`rows_present` 为 1 时 `min` 与 `max` 都等于那一行的原值
（例：薪资明细表只有一行时，极值就是该行金额）；`min`/`max` **排除 `-1` 哨兵**，因此某字段
全是 `-1` 时两者均为 `null`（此时看 `minus_one`）。需要逐行数据请用 `query --sql` 并自行承担
脱敏边界；payload 不是合法 JSON 的行不计入统计，**含空字符串键 `""` 的行仍计入该行其它字段**
（只跳过那个键本身），两者都会在 `meta.warnings` 里点名数量。

### skill 命令的输出

**`skill` 输出的状态取值**（Agent 按值分支；命令输出里每个值都带释义与动作，见
`meta.field_notes`；本图例与源码枚举由 `tests/skill-field-notes.test.ts` 三方核对）：

`data.entity.state`（`skill where`）——`ok` 实体目录可用 / `missing` 不存在（= 未安装）/
`not_a_directory` 路径存在但不是目录（install 不会写它，需人先处理）/
`unknown` 无法判定（带 `error`，此时 `exists` 为 `null`）—— **`unknown` 不是「不存在」**。

`data.links[].state`（`skill where` 与 `skill install`）——`ok` 正确指向本实体 /
`missing` 链接不存在（**install 只在该 Agent 的 skills 目录已存在时**创建链接，从不创建
目录；目录不存在时 install 在 `meta.warnings` 里说明，且 `links` 里没有这个 Agent 的条目）/
`dangling` 链接存在但目标已不在（install 会重建）/
`foreign` **路径上是别人的东西**（不是指向本实体的符号链接，install 一律跳过，**不要删**）/
`unknown` 无法判定（带 `error`）——同样**不是「不存在」**。

`skill install --dry-run` 的 `data.action` / `data.planned_status`——`install`/`installed`
首次安装；`update`/`updated` 覆盖正文（`--force`）或只重写落后的清单；`skip`/`skipped`
**实体正文零写入**（内容一致且清单新鲜，或内容不同但没带 `--force`，原因在 `meta.warnings`）。
⚠️ 零写入只针对**实体正文**：链接仍会照常建立/修复 —— 实测「删掉链接后重装」返回
`status: skipped` 且 `links[].state` 回到 `ok`。判断链接发生了什么要看 `links[]`。
真实安装用 `data.status`（`installed`/`updated`/`skipped`，语义同上）；`links[].action`
是**计划动作**（`keep`/`create`/`rebuild`/`skip`/`unknown`，与 `links[].state` 一一对应），
只在 `--dry-run` 的输出里存在 —— 真实安装的 `links[]` 条目只有 `state` 与可选 `error`。

### api call 的 body 校验

body 分级校验：`api call` 的 `--body` 与注册表参数表比对——缺必填拒绝（退出码 2），
未知字段/类型不符出 `meta.warnings`；`--strict` 可升级、`--no-validate` 可关闭。
参数表见 `qiyu api schema <id>`（`data.params`、`data.response_shape`）。
`data.params[]` 的元素字段是 `in`（`query` / `body` / `path` / `header`）、`required`、
`type`、`description`、`example`，以及条件出现的 `auto`（**只挂在这个数组的元素上**，
不是 `data` 的顶层键）。
只依据文档生成的参数表，不构成对服务端行为的保证；**响应体不做校验**；
校验只对 `body_kind: json` 且有 body 参数表的接口生效，其余原样透传。
`--strict` 只做本地参数表闭集一致性检查（「严格」≠「正确严格」），误拒时**不要删字段重试**。

### 输出格式（`--pretty`）

**输出格式**：所有命令默认输出紧凑 JSON（一行、可解析）。`--pretty` 输出缩进 JSON（人类可读）——
写在**具体子命令之后**（如 `qiyu api list --pretty`）。Agent 不需要它：默认输出已是合法 JSON，
缩进只是给人看的。用法错误（退出码 2）仍是紧凑 JSON —— 先修参数，再看格式。

### `api list` 的输出

`api list` 输出的 `data` 是**行数组**（`[{id, title, …}, …]`，不是 `{rows:[…]}` 对象）——
`meta.field_notes` 的键是**行字段名**（`verified` / `dangerous` / `direction` …），
唯一的例外是 `request_schema`：它不是字段，而是一条「本 meta 不含参数表，去
`api schema` 查」的否定声明。`meta.registry_complete` 会如实反映注册表是否已收录全部接口。

## 安全

- **危险操作硬门禁**：标记为 `dangerous` 的接口在缺少 `--yes` 时，**绝不发出任何请求**：body 合法则返回退出码 4，body 缺必填/非对象则**先**报参数错误（退出码 2），并给出 `confirm_required` / `confirm_arg` / `risk` / `target` 四个字段。
  危险接口不可自动重试——避免人工确认过的不可逆操作被自动重放。
- **凭证不外泄（请求/响应链路的输出）**：从请求 URL、服务端 message、网络异常里出来的文本，
  在透出前都会把当前 `appKey` / `appSecret` / `checksum` 抹成 `<已隐藏>`；`auth whoami`
  连末尾四位都不回显。⚠️ 边界：CLI **不扫描你自己的命令行参数**——把凭证直接敲进 argv
  （或把它设成 `--profile` / `QIYU_PROFILE` 的名字）会原样出现在用法错误的回显里，
  这也正是 `auth login` 拒绝 `--app-key` 的原因。
- **服务端内部信息过滤**：服务端偶发的错误消息里会泄漏 Java 包名/类名与请求 id，
  透出前一律替换为占位符。
- **查询默认脱敏**：`query` 两条通道都默认脱敏（`sensitive: true` 的列），
  要原始值必须显式 `--no-mask`（此时 `meta.warnings` 追加 PII 风险提示）。
  脱敏的边界如实写在明处：`--table` 通道是**精确**的（列名来自 `TABLES` 元数据）；
  `--sql` 通道是「列名级 + 值级兜底」，**别名绕过时姓名/地址无法值级检测仍会漏**——
  这类情形会在 `meta.mask_warnings` 里点名（是警告不是防护），要完整覆盖请用 `--table`。
  两个已知缺口同样进 `meta.mask_warnings`，不会静默：**`--sql` 不按列名脱敏 `payload`**
  （报表 payload 是聚合数字，整值替换会误杀；会话/工单的 payload 只靠值级检测，
  其中的姓名/地址会原样输出——SQL 里出现 `payload`、输出含该列、或输出含整行 JSON 值
  即警告，别名 `payload AS p`、`json_extract(payload,…)`、`row_to_json(t)` 都覆盖）；
  **`--table` 通道对 `TABLES` 之外的列不脱敏**
  （库中多出来的列可能来自旧版 CLI，只警告不改写）。
  ⚠️ 这些是**警告不是防护**：`--sql` 通道的 payload 缺口只能靠 Agent 读到警告后改用
  `--table` 或 `--no-mask` 显式承担风险来闭合，CLI 无法在保持报表 payload 可用的前提下
  替你做整值替换。
- **只读沙箱三层缺一不可**：`query --sql` 只接受单条**只读语句**。DuckDB 上判为只读的
  形态都放行（`SELECT` / `DESCRIBE` / `SHOW` / `EXPLAIN` / `PRAGMA` 查询 / `VALUES` /
  `TABLE <表>` / `FROM <表>`；实测 2026-11-09），拒绝的是非只读类型（写操作、`SET`/`CALL`
  之类的实例配置、`PRAGMA x='y'` 这类解析成 SET 的赋值）；每实例首次连接时
  `enable_external_access=false` + `threads=4` + `memory_limit=1GB` +
  `lock_configuration=true`，实例 `access_mode=READ_ONLY`（threads 封顶是 2026-12-06
  的内存修复：默认值等于机器核数，8+ 线程下大查询的每线程缓冲会撞穿 1GB；封顶后同查询
  逐项结果不变）。
  文件读写、网络、`ATTACH`、`COPY TO`、多语句全部被拦；`EXPLAIN ANALYZE` 也拒（它会真正
  执行内层语句）。SQLite 上的等效形态：只读打开 + `PRAGMA query_only=ON` + 语句白名单
  `SELECT` / `WITH` / `VALUES` / `EXPLAIN`（`stmt.readonly` 对 `ATTACH`/`PRAGMA` 也返回
  true，不可作判据；实测 2026-12-02）。SQLite 上 `EXPLAIN` 后面的目标语句是
  `PRAGMA`/`ATTACH`/`DETACH`/`VACUUM` 时同样拒绝（实测 `EXPLAIN PRAGMA query_only=OFF`
  会**真的执行**该 PRAGMA）；`EXPLAIN ANALYZE` 在 SQLite 上本来就是语法错。`--sql` 执行的是**后端方言**的 SQL：同一条语句
  不保证在两个后端上都能跑（DuckDB 的 `TRY_CAST`/`SUMMARIZE` 与 SQLite 的
  `pragma_table_info`/`json_each` 各自是方言差异）；CLI 自己生成的查询（`--table`、
  `db tables`、`stats fields`）才保证跨后端等价。

## 当前状态

本仓库已交付设计稿中的**前六个子项目**：认证与通用 API 通道、API 参数校验
（`api schema`/body 分级校验）、存储层、同步引擎、查询接口与只读沙箱、Skill 化
（`qiyu skill install` / `skill check` / `skill where`，见上方「装完之后：安装 skill」）。

**已实现**：`auth whoami`、`auth login`（从环境变量写入配置文件，原子写 + `0600`）、`api list`、`api call`、`api schema`、完整的错误分类与脱敏、危险门禁、
限频感知（`retry_after`）、本地数据仓库——`store init` / `store status`（存储层已交付，
含 `Store` 抽象、DuckDB / SQLite / PostgreSQL 后端、schema 迁移与 `store_locked`/`store_not_initialized` 错误分类）
与同步引擎——`sync tasks` / `sync run` / `sync status` / `sync verify` / `sync install` / `sync uninstall`
（21 个任务覆盖维度/报表/工单/会话/知识库数据集；增量水位、断点续跑、缺口记录、本地限频冷却持久化、
跨平台调度安装；会话导出走 create→poll→download→unzip→parse 流水线）。
`sync install` 的安装前置是**至少成功同步过一次**（sync_state 有 `range_status=complete`
或 `last_synced_at` 非空的行——全败的 run 只留 pending，不算跑通）。
查询与只读沙箱——`db tables` / `db describe` / `query --sql` / `query --table` / `stats fields`
（三层只读沙箱、默认脱敏、时间列三形态语义化、`-1` 哨兵呈现、声明与观测分离）。
只读语义层——`kb search` / `kb detail` / `kb categories`（知识库实时通道，带上 §10.5 的护栏：
翻页无 `total`/`isEnd`、pageSize 实测上限 200、相似问 id 静默空返回转显式 `not_found`、
`robotId` 在 getDetail 不校验的图例说明）、机器人语义读 4 条（`kb answer` 完全匹配答复、
`kb common` / `kb associate` 咨询引导、`kb hot` 分类热门排行近 6 天窗口（文档口径、未实测））与 `resolve`（名字 → id：username 优先、
展示名/组名歧义时返回 `kind: ambiguous` + `candidates`，**绝不静默取第一个**；本地库零外呼）。
知识库写命令族 5 条（`kb add` / `edit` / `edit-nosim` / `channel-answer` / `delete`，不可逆、
`--yes` 门禁；`preview` 五条都有，`snapshot` 仅 edit/edit-nosim/channel-answer/delete、
`changes` 仅 edit/edit-nosim、`snapshot_hash` 仅 delete，见各自命令表；写前快照落盘失败即拒发；
`delete` 带数量门禁与内容指纹重新确认；写端点信封未实测、写后用只读命令复核）。
实时命令族——工单读族 6 条（`ticket search` / `get` / `logs` / `list` / `filters` / `count`，
实时只读、无 `--yes`；`search` 带双时间轴语义校验）与写族 10 条（`create` / `reply` /
`finish` / `reopen` / `transfer` / `apply` / `modify` / `reminder` / `followers` /
`batch-modify`，不可逆、`--yes` 门禁，未确认时返回 `needs_confirmation` + `preview`）；
会话读族 7 条（`session get` / `messages` / `live` / `queue` / `categories` / `template` /
`evaluation`，只读、默认 PII 脱敏——`session messages` 的 msg 正文是明确例外，默认不脱敏；
除 `queue` 按组名解析外不打开本地库）。
工单写族随 0.7.3 发布；工单读族、会话读族与知识库写命令族/语义读在 main 上已交付、**尚未发布**。
Skill 化——`skill install`（复制正文 + 建 Agent 链接，幂等，`--dry-run` 只算计划）/
`skill check`（校验正文引用的命令、flag、错误 `kind` 与位置参数取值是否与 CLI 契约一致，
并拒绝正文里硬编码表名或完整 SQL 关键字序列；`--installed`/`--compare` 改基准；
有违规退出码 1，`--compare` 下内容不一致也算失败）/
`skill where`（只读报告实体目录与各 Agent 链接状态），
外加 `qiyu --version`（输出包版本与 `skill_contract_version`）。

## 浏览器 / 文档

完整的接口语义、字段行为、限频与错误码的实测记录，见
[`docs/qiyu-cli-design.md`](docs/qiyu-cli-design.md)。

## 开发

```bash
npm install
npm run typecheck         # 类型检查（含测试）
npm test                  # 运行测试（默认 4 分片并行；本机低负载 ≈2.5 分钟、负载高时可到 6 分钟以上；CI 单片串行，整个 job 约 5 分钟）

# ⚠️ 每个分片内部仍是**单进程单 worker**。vitest.config.ts 写死 maxWorkers: 1 +
#    fileParallelism: false，分片 runner 也照传这两个参数——不要去掉。
#    分片数是固定值（默认 4，上限 8），不随 CPU 数放大：2026-10-05 的内存耗尽事故
#    根因是「无界循环 × 无界增长」，不是并发本身。

QIYU_TEST_SHARDS=1 npm test   # 单片串行（全部用例在一个进程里排队跑；排查时序问题用）
npm run test:single           # 等价写法
QIYU_TEST_SHARDS=8 npm test   # 更多分片（16 核机器上收益递减）
QIYU_TEST_HEAP_MB=1024 npm test   # 收紧每片 Node 堆上限（默认 2048）
```

测试覆盖了响应信封归一化、错误分类、签名、脱敏、限频、注册表校验、CLI 契约等。
所有对外部 API 的调用都用 mock，**测试不联网**。

> **本机负载高时会有假红**：4 分片并行下，个别跑完只要几十毫秒的源码扫描用例（`tests/cli.test.ts`
> 的分层约束、`tests/store-hint-selection.test.ts` 的漂移守卫）可能被外部占满的 CPU/磁盘拖过自己的
> 超时（2026-12-15 实测：同一棵树上 4 片跑出两条 `Test timed out`，隔离单跑这两条分别是 12ms / 80ms；
> 负载回落到 loadavg ≈10 后同一棵树 4 片 145s 全绿）。
> 这类失败先看是不是超时、再用 `QIYU_TEST_SHARDS=2 npm test` 或等负载降下来复跑；**不要靠抬高
> 超时把它盖过去**。负载高时 2 片可能比 4 片更快也更稳（2026-12-15 同一棵树实测：4 片 382s
> 且两处超时，2 片 282s 全绿）。CI 用 `QIYU_TEST_SHARDS=1` 单片串行（见下）——本机结果有疑问时以 CI 为准。

CI（`.github/workflows/ci.yml`）在 push/PR 到 `main` 时对 Node 20.12（engines 下限）、
22（维护期 LTS）与 24（当前 LTS）跑 `npm ci` → `npm run typecheck` → `npm test`；测试并发
限制来自 `package.json` 的 test 脚本，CI 另设 `QIYU_TEST_SHARDS=1`（GitHub runner 只有 2 核，
分片反而更慢——每片都要重新起 Node、重建转换缓存）。

除上述三步外，CI 还会在**最低版本矩阵项**跑一次**发布产物门禁**（`npm run check:pack`）：
用 `npm pack --dry-run --json` 取真实包内容，断言 skill 正文逐篇在包内、`dist/postinstall.js`
存在、`dist/core/edition.js` 的版本已注入且与 `package.json` 一致。它防的是「构建脚本退化
（例如 build 只剩 tsc）时功能测试仍全绿、发布包却静默缺文件」——`npm test` 直接 import
`src/**`，从不触碰构建产物，只有这一步会。本地想跑同一条门禁：`npm run check:pack`。

### 目录结构

```
src/
  cli.ts                入口与顶层分派
  output.ts             输出契约（ok / fail / usageFail，退出码）
  store/                存储抽象（src/store/：Store 接口、DuckDB / SQLite / PostgreSQL 后端、schema 与迁移）
  sync/                 同步引擎（src/sync/：引擎、状态、限频门、窗口切分、任务注册表与 21 个任务）
  query/                查询层（src/query/：三层只读沙箱、脱敏、错误分派、表查询构造、指标目录）
  schedule/             跨平台调度安装（launchd / systemd / schtasks）
  commands/             子命令（auth / api / store / sync / db / query / stats）
  core/
    sign.ts             七鱼签名（checksum = SHA1(appSecret + md5(body) + time)）
    http.ts             请求构建、重试、限频
    envelope.ts         响应信封归一化
    errors.ts           按 message 文本的错误分类
    credentials.ts      凭证解析与脱敏
    ratelimit.ts        逐接口限频表
    registry/           接口注册表（specs.json、validate.json、params/）
docs/                   设计文档与实施计划
tests/                  测试
```

## 许可

[MIT](LICENSE)
