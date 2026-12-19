---
name: qiyu
description: 查询与分析网易七鱼客服数据（会话、工单、知识库、统计报表）的 CLI 使用协议——先同步本地库再查，事实一律运行时获取。
---

# 七鱼数据操作手册

本 skill 教你在七鱼（网易七鱼客服系统）数据上正确工作：查会话、查工单、查知识库、算统计报表。
所有表名、列名、接口清单、指标单位都**不写死在本 skill 里**——用 CLI 的自描述在运行时获取，
因为写死的名字会随版本漂移，而猜错是静默失败。

## 开场协议：任何数据任务的第一步

```
qiyu sync status
```

它给出每条同步任务的水位、上次成功同步时间、实际覆盖区间、缺口与锁。在看过它之前，
不要对数据下任何结论。**如果所有任务的水位与覆盖区间都是 null**（说明还没有成功同步过），
先跑 `qiyu sync run`，跑完再看。（安装调度时，`sync install` 的前置探测会以
`kind: sync_not_run` 报同一事实。）

拿到覆盖范围后，按需自描述：

- 有哪些表、行数、粒度、时间范围、PII 标注：`qiyu db tables`
- 单表的列定义：`qiyu db describe <表>`
  （⚠️ 要分清**声明**与**实测**：`columns` / `pii_columns` / `time_column` / `grain` /
  `primary_key` 来自本 CLI 的表定义，是声明——表被删或列被删时照旧输出，差异只在
  `meta.warnings` 里。`row_count` 与 `time_range` 则是**实测**（真去库里查）。另外
  `db describe` 有列级字段，`db tables` 只有表级字段（`grain` / `time_range` /
  `pii_columns`）——别去后者找列清单。`db tables` 的清单也只含库里真实存在的表。
  逐键释义见输出的 `meta.field_notes`。）
- 报表指标的单位、本地观测分布、哨兵值：`qiyu stats fields <报表表>`
- 接口清单与参数表：`qiyu api list`、`qiyu api schema <接口id>`
- 同步任务清单：`qiyu sync tasks`
- 覆盖自检（出月报前）：`qiyu sync coverage --table <表> --month <YYYY-MM>`
  （只读零外呼；覆盖不完整**不改退出码**，按 `data.complete` 分支，详见 protocols.md §6）
- 凭证是否已配置：`qiyu auth whoami`
- 库状态与各表行数：`qiyu store status`

## 这份协议自己的安装与配套

本 skill 是随 CLI 分发的正文，装到本机后可能与包内那份不一致。以下三件事都靠 CLI 回答，
不要凭记忆判断。

- **`meta.warnings` 里的 skill 提示**：任何一条成功输出都可能带一句，按它的开头认四种实况：
  「skill 未安装」（→ 下方裸 `qiyu skill install`）、
  「无法确认已安装 skill 的版本（安装清单缺失或损坏）」（→ 裸 `qiyu skill install` 先补清单）、
  「已安装的 skill 内容与包内当前版本不一致（版本 <v>）」（版本相同、正文漂移 → `--force`）、
  「已安装的 skill 与当前 CLI 版本不一致（安装于 <旧>，当前 <新>）」（→ `--force`）。
  它只提示、不改退出码、不改 `data`，也**没有自动改过任何文件**。
  含义是本机装的正文与这份 CLI 不配套；更新方式是 `qiyu skill install --force`——它会写到本机
  的 skill 实体目录与各 Agent 的 skills 目录。**只在人类允许写 home 时执行**，不要自作主张
  改动用户目录；不允许时把这条提示原样转述给人类。
  提示里同时给出裸 `qiyu skill install` 与 `--force` 时（清单缺失/损坏），按这个次序做：
  **先跑裸 `qiyu skill install`**；返回 `status: "skipped"` 且 `meta.warnings` 说「实体目录内容
  与包内不同（可能被手工修改）」就说明正文被手工改过——此时**先问人类**，得到允许再用 `--force`
  覆盖（那会丢掉手工改动）。
  提示里只有 `--force` 时（版本不一致 / 正文漂移）：**正文可能被手工改过**，`--force`
  会丢掉那些改动——先问人类是否允许覆盖，得到允许再执行。
  若 install 的 `meta.warnings` 说「…已被非普通文件占用（符号链接/目录等），不覆盖、保留用户
  内容」，**先清理那个占用**（那是人该做的事）：
  两个动词都写不进清单；正文被改过时 `--force` 还会只覆盖正文、留下「状态 updated 但提示仍在」的
  半截结果，正文与包内一致时连 `--force` 也零写入（status 报 `skipped`）。
- **`qiyu --version`**：输出包版本（`data.version`）与 `data.skill_contract_version`
  （**这份 CLI** 的正文契约号）。
- **`qiyu skill where`**：报告实体目录与各 Agent 链接状态，并给出**已安装那份正文**的
  版本元数据：`data.entity.installed.skill_contract_version`（装的那份的契约号）、
  `data.cli_contract_version`（本 CLI 的）与 `data.entity.installed.compatible`
  （两者是否相等）。判断「手上的正文能否配这份 CLI」看 `compatible`，但先看它是不是
  `null`：**这个判定只对「已安装正文与安装清单记录的一致」的那份成立** —— 正文被手工
  改过（或读不动）时清单仍指着旧正文，`compatible` 报 `null`（判定不了），不会拿旧清单
  给改过的正文背书。不要拿包版本号去比 —— 包版本不同但契约号相同，正文仍然能用。
  `installed` 为 `null` = 实体不可用，或清单缺失/损坏，判定不了，不要当成「兼容」。
  `links[].state` 的 `foreign` 表示**那个路径上是别人的东西**（不是本 CLI 建的链接）——
  install 会跳过它，**不要删、不要覆盖**；`unknown` 是「判定不了」，不是「不存在」。
  各状态的完整含义见该命令输出里的 `meta.field_notes`（每个值都带释义与动作）。
- **`qiyu skill check`**：正文自身的防漂移校验（命令、flag、错误 `kind` 与位置参数取值是否
  符合当前 CLI 契约；正文里**出现表名或完整 SQL 序列**也算违规——这类事实必须运行时获取）。
  默认校验包内那份；`--installed` 校验已安装的那份，`--compare` 比对
  两份并报告差异。有违规时退出码 1。
- **不要手工编辑已安装的正文**：手工改过之后，`qiyu skill install`（不带 `--force`）
  会判定「内容与包内不同」而**跳过不覆盖**，你改的那份会一直留着、也一直与包内不一致。
  要改就改包内（发行包里的）那份，再 `qiyu skill install --force` 覆盖本机那份。

## 通道路由决策树

先判断任务特征，再选通道——不要一律走 API，也不要一律查本地。

| 任务特征 | 通道 | 起点命令 |
|---|---|---|
| 历史趋势、聚合、跨天/跨窗口统计 | 本地同步库（受约束查询） | `qiyu query --table <表>` |
| 月报：按月同步 + 自定义字段分布 + 覆盖自检 | 本地同步库（按月便捷入口） | `qiyu query --custom-field <字段名> --month <YYYY-MM>`（覆盖自检用 `qiyu sync coverage --table <表> --month <YYYY-MM>`） |
| 需要 JOIN、跨表聚合，受约束查询表达不了 | 本地同步库（只读 SQL） | `qiyu query --sql <SQL>` |
| 刚刚发生的事、单条记录明细 | 实时 API | `qiyu api list` 找接口 → `qiyu api call <接口id>` |
| 知识库检索/看一条知识/看分类树（实时） | 实时 API（知识库语义命令，只读） | `qiyu kb search`（另有 detail/categories，见 `qiyu kb detail --help`） |
| 知识库答复查询/常用问题/关联问题/分类热门（实时） | 实时 API（kb 语义读 4 条，只读、无 `--yes`） | `qiyu kb answer`（另有 common/associate/hot，见 `qiyu kb answer --help`） |
| 知识库新增/修改/改规则答案/删除标准问题（5 条语义命令） | 实时 API（kb 写命令，--yes 门禁 + preview；snapshot/changes/snapshot_hash 按命令不同，见下） | `qiyu kb add --help`（另有 edit/edit-nosim/channel-answer/delete） |
| 只有人名/组名，要拿 id 去查或指派 | 本地同步库（名称解析，零外呼） | `qiyu resolve --name <名字>` |
| 工单检索/详情/操作日志/保存视图（列表、筛选器、计数，实时） | 实时 API（ticket 读命令，只读、无 `--yes`） | `qiyu ticket search`（另有 get/logs/list/filters/count，见 `qiyu ticket search --help`） |
| 工单的建/回/关/重开/转交/认领/改字段/催单/关注（10 条语义命令） | 实时 API（ticket 写命令，--yes 门禁 + preview） | `qiyu ticket create`（另有 reply/finish/reopen/transfer/apply/modify/reminder/followers/batch-modify，见 `qiyu ticket create --help`） |
| 会话详情/消息记录/排队人数/咨询分类/评价设置模板（实时） | 实时 API（session 读命令，只读、默认 PII 脱敏） | `qiyu session get <session-id>`（另有 messages/live/queue/categories/template/evaluation，各自参数见 `qiyu session get --help` / `qiyu session messages --help` 等叶级用法） |
| 其他写操作（未包成语义命令的接口） | 实时 API（有确认闸门） | `qiyu api call <接口id> --body <JSON>` |
| 本地库里没有要的表 | 先补同步，或走实时 API | `qiyu db tables` 确认 → `qiyu sync run` 或 `qiyu api call <接口id>` |

三条判据：

- `qiyu query --table <表>` 是受约束通道：表名闭集校验、时间过滤、分组计数、默认脱敏。
  **单表的行、计数、时间范围一律优先用它**。
- `qiyu query --sql <SQL>` 只用于受约束通道表达不了的 JOIN / 跨表聚合；拿它跑单表简单过滤
  是绕过列白名单与精确脱敏（见 forbidden.md）。
- 写操作命中确认闸门时返回退出码 4 与 `kind: needs_confirmation`——停下来向人类复述操作与
  目标，**绝不自动追加 `--yes`**（见 errors.md）。
- **名字 → id 一律走 `qiyu resolve`**，不要自己拼 SQL 从本地表里取第一个同名行：它按
  「username 优先、展示名歧义即返回候选」的口径解析，重名时返回 `kind: ambiguous` +
  `candidates`——把候选原样交给人类选定，**不要自行选择**（见 errors.md）。
- 知识库结论要分清口径：`qiyu kb search` 等三条只读检索命令是**实时**通道（只查标准问题、不按启用状态过滤、
  响应没有 `total`/`isEnd`）；本地的知识库表是**企业级全量并集**，且「行数 ≠ 知识条数」
  （相似问占多数，见 metrics.md）。两者不要互相推断。
- `qiyu kb search` / `qiyu kb detail` / `qiyu kb categories` / `qiyu kb answer` / `qiyu kb hot` 与写族五条都要求 `--robot-id`，该编号必须由人类提供（见 setup.md）；语义读的 `qiyu kb common` / `qiyu kb associate` 的 `--robot-id` 可选。
- **知识库写操作优先用 `qiyu kb add` / `edit` / `edit-nosim` / `channel-answer` / `delete` 五条语义子命令，不要用 `api call` 手拼知识库写接口**。七条纪律：
  ① 未给 `--yes` 时**不发写请求**，返回退出码 4 + `kind: needs_confirmation`：`error.preview` 是将要发送的完整请求体（五条都有）；`edit` / `edit-nosim` 另带 `error.snapshot`（写前 `getDetail` 原样载荷）与 `error.changes`（只列显式点名字段的旧→新）；`channel-answer` 也带 `error.snapshot`（无 `changes`）；`delete` 带 `error.snapshot` 与 `error.snapshot_hash`（`add` 没有写前读取，无 `snapshot`）；显式给了 `--profile` 时另带 `error.profile`。把 preview、目标与档位复述给人类，得到许可后才加 `--yes`，**绝不自动追加**；
  ② `edit` / `edit-nosim` 是读-改-写：**未点名的、`getDetail` 可读的字段按 `--yes` 那次发送前最新读取的 `getDetail` 回填**（不是预览时的旧值），确认期间别人改过的字段不会被覆盖；⚠️ 有效期窗口（`effectiveTime`/`failureTime`）`getDetail` 读不回，不在回填保证内（见 ⑤）；但 `getDetail` 到写调用之间若他人修改同一条目，本命令会以读到的值覆盖（API 没有版本条件可拦截），并发维护同一知识条目需租户侧串行；必须至少点名一个改动项；`edit-nosim` 的 `--question` 对应写体 `question`、`edit` 对应 `name`；`edit` 的 similars 三态：`--similar` 替换 / `--clear-similars` 清空 / 都不给不发送该字段；`edit-nosim` 与 `channel-answer` 必须显式二选一 `--answers-json` 或 `--clear-answers`（`[]` 会**清空**全部规则答案，不是无操作）；
  ③ `delete` 必须 `--confirm-delete <n>`（等于 `--knowledge-id` 个数，1..10 个且不重复）；`--yes` 的同一调用还必须带 `--confirm-snapshot <hash>`（取上一次 `needs_confirmation` 的 `error.snapshot_hash`）。确认后内容变化会再退出 4 并给出新 hash，**必须重新交给人类确认**；指纹绑定 robotId、档位标签与**凭证身份**（本次实际发送所用 appKey 的 sha256 摘要，不回显也不落盘 appKey 原文）——确认与 `--yes` 重跑之间，**appKey（凭证身份）或档位标签（`--profile`/`QIYU_PROFILE`/配置 defaultProfile）任一变了**，重跑的 hash 就与 `--confirm-snapshot` 不符 → 退出 4 重新确认，**不会**把删除发到另一租户的同一 robotId；在环境凭证与文件凭证之间切换来源时，只有 appKey 或标签因此不同才失配（同一 appKey + 同一标签 = 同一租户 → 确认继续有效）；只换 `QIYU_APP_SECRET` 不换 appKey 视为同一应用（不触发重新确认）；指纹只比对发送前重新读取的内容，N 次读取之间以及读取后到删除请求之间的并发修改检测不到（API 没有版本条件可检测，需租户侧串行维护）；成功输出的 `meta.result.status` 为 `ok` 才可断言删除结果，`unknown` 表示响应形状不可判定、**不得当作全部成功**，用 `qiyu kb search` / `qiyu kb detail` 复核；
  ④ 写前快照：`edit` / `edit-nosim` / `channel-answer` / `delete` 在发写请求前把 `getDetail` 原样载荷落盘到 `~/.qiyu/snapshots/`（可用环境变量 `QIYU_SNAPSHOT_DIR` 改目录；POSIX 上目录须 0700，权限过宽即拒写，**Windows 上权限位不生效、文件权限由父目录 ACL 决定**），**落盘失败即拒发**；本 CLI 对快照**只增不删**（每次实际发送写一份、同名内容重复确认时追加 `-2`/`-3` 后缀、绝不覆盖），空间需要清理时由人类删除旧文件（删快照不影响 CLI 功能）；成功输出的 `meta.snapshot` 已净化（控制字符显示为 `·`），`meta.snapshot_file` 指向的快照文件是**原值**（含客户内容，转述前当心）；
  ⑤ 时间字段只收绝对形态（`YYYY-MM-DD` 或完整 ISO 8601；拒绝 `7d` / `yesterday` 这类相对写法），`--effective-time` 与 `--failure-time` 必须成对且后者更晚；`getDetail` 不返回原有效期窗口，**两个都不给时服务端对原窗口怎么处理没有文档依据**（可能变成永久有效），需要保留窗口时先向人类说明，由人类给出原窗口的两个值并按同一对显式传入——`qiyu kb detail` 也只读 `getDetail`，**读不回窗口，不能用它复核**；
  ⑥ 写端点响应信封从未实测：`ok:true` 只代表 HTTP 200 且宽松解包成功，写完**必须**用 `qiyu kb search` / `qiyu kb detail` 复核，并保持与写调用相同的凭证上下文——kb 读命令**不接受 `--profile`**：写时用了 `--profile <档>` 的，复核前显式设 `QIYU_PROFILE=<同一档>` 且不要同时设 `QIYU_APP_KEY`/`QIYU_APP_SECRET`；写时用环境凭证的保持这两个变量不变；**不要丢掉档位按默认档复核**（会查到另一租户、把成功写入误判为失败）；新增/修改/删除限频 1 次/秒（规则答案两条 10 次/秒），被限流按 `retry_after` 退避，不要连打。⑦ **写请求已发出后失败**是一个独立的状态（危险接口**请求已发出后**的可重试失败都带 `error.may_have_applied: true`：`kind: network`、`kind: rate_limit`（含网关合成 429 与业务限频码如 14009）、`kind: internal` 的 14500——服务端处理中失败，可能已执行；发送前被本地令牌桶挡下的 `local_rate_limit` 不带——根本没发出）：请求**可能已被服务端执行**，重发会再执行一次——`kb add` 会生成重复条目、`edit` 族会覆盖、`delete` 重跑会先因 getDetail 读空而整单拒发。此时**先只读确认**（`qiyu kb search --keyword <原问题>` / `qiyu kb detail`），确认没生效再决定是否重发，且重发仍须走完整人工确认（`--yes` 门禁）；不要把 `retryable: true` 当作可以重试的许可——两个字段看的是不同的问题（见 `errors.md`）。同理，`add` 重跑前查重是本命令唯一的去重手段（CLI 不做内容唯一性检查）。
- **知识库机器人语义读优先用 `qiyu kb answer` / `common` / `associate` / `hot` 四条只读命令（无 `--yes`），不要用 `api call` 手拼**。口径：
  `qiyu kb answer` 是完全匹配——多一个字都不命中，机器人会怎么答这个问题只由它支撑，空结果仍是退出码 0（`meta.not_found: true` + `meta.warning`），不代表没有相似知识；
  `qiyu kb common`（咨询引导常用问题）与 `qiyu kb associate`（按访客输入关联问题）是引导/推荐，不是答复承诺；空载荷/空报文仍是退出码 0（`meta.not_found: true` + `meta.warning`），表示没有配置或没有关联到问题——不等于问题没有标准答案；
  `qiyu kb hot` 返回分类热门排行，默认近 6 天窗口（**文档口径、未实测**；`--category-name` 可重复 ≤5 级 —— 文档语义是「分类名完全匹配、最多五级分类」，按分类路径逐级给（根→叶），顺序与能否只给叶名未实测；`--limit` 默认 10 上限 1000），空数组仍是退出码 0（`meta.not_found: true` + `meta.warning`），只说明**该窗口没有使用记录**，不等于该分类没有知识；
  四条命令不打开本地库（`--db`/`--backend` 被叶级拒绝）；`common` / `associate` 未实测限流，不要连续高频打；字段释义见各自 `--help` 输出的 `meta.field_notes`。
- **工单查询优先用 `qiyu ticket search` 等读族六条（search/get/logs/list/filters/count，实时只读、无 `--yes`），不要用 `api call` 手拼 ticket 读接口**。search 的创建/操作两条时间轴、op 轴的成对与跨度纪律由命令校验（手拼 body 会把 `opEnd:0`、倒序对发出去并拿到合法的全量响应）；分页与限流口径见 `qiyu ticket search --help`。
- **工单写操作优先用 `qiyu ticket create` 等 10 条语义子命令，不要用 `api call` 手拼 ticket 写接口**。五条纪律：
  ① 未给 `--yes` 时命令**不发请求**，返回退出码 4 + `error.preview`（将要发送的完整请求体；
  显式给了 `--profile` 时另带 `error.profile` = 本次选中的凭证档位；**未出现时**档位由
  `QIYU_PROFILE`/默认档或环境凭证决定——确认前先核对当前环境）——
  把 preview、目标与档位复述给人类，得到许可后才加 `--yes`，**绝不自动追加**；
  ② 写端点的响应信封从未实测：`ok:true` 只代表 HTTP 200 且按宽松规则解包成功，**不代表工单状态
  符合预期**（服务端把限流/错误塞进纯文本 message 时可能显示成功）——写完**必须**用实时读族命令
  （`qiyu ticket get --ticket-id <id>` / `qiyu ticket logs --ticket-id <id>` / `qiyu ticket search`）
  复核；本地表只能当补充证据：它是同步水位时的快照，水位早于本次写入时**不能证明写成功**
  （看起来一致可能只是旧状态）；
  ③ `--staff`/`--assignee`/`--group`/`--follower` 的名字解析走**本地同步快照**，id 可能已失效
  （离职/调组）——需要最新时先 `qiyu sync run`；重名返回 `kind: ambiguous` + 候选、**拒绝发送**，
  把候选交给人类选定后改用数字 id。确认后重跑会**重新解析**名字（快照可能已变）——
  **必须**先把名字换成 `preview` 里的数字 id 再重跑，否则请求可能发往与人类确认时不同的目标；
  ⚠️ 解析出的 id 来自**本地库归属不可确认**的快照（它可能属于另一租户的同步库）：把 preview 与
  目标复述给人类时**一并说明这一点**，人类确认的目标是「当前凭证租户里的那个 id」；
  ④ **复核沿用写命令的凭证上下文**：写命令用了 `--profile <档>` 的，复核命令带同一个
  `--profile <档>`；没显式给档时，`QIYU_PROFILE` 与默认档在写与复核两个进程里必须一致；
  用环境凭证（`QIYU_APP_KEY`/`QIYU_APP_SECRET`）的，复核时保持环境变量不变。读族
  search/get/logs 的 `--profile` **仅凭证选档**（不读写本地库），与写命令的选档语义对齐——
  换了档等于换了租户，会查不到刚写的工单或查到别人的。
  ⑤ **写请求已发出后失败**（危险接口**请求已发出后**的可重试失败都带 `error.may_have_applied: true`：
  `kind: network`、`kind: rate_limit`（含网关合成 429 与业务限频码如 14009）、`kind: internal`
  （14500 = 业务层处理中失败）——发送前的 `local_rate_limit` 不带）：请求可能已被
  服务端执行，重发会再执行一次——先按 `error.endpoint` 用只读命令确认状态（`ticket get`/`logs`），
  确认没生效再决定是否重发，且重发仍须走完整人工确认；不要把 `retryable: true` 当重试许可。
- **会话实时查询优先用会话读族命令（`qiyu session get` 等 7 条，只读、无 `--yes`），不要用
  `api call` 手拼 `export.session.one` 等接口**。默认 PII 脱敏：电话/姓名/邮箱/地址与自由文本类字段按值级
  规则打码，`meta.masked_columns` 列出实际被改写的路径——**打码值不是真实数据**，不要把
  `138****8000` 这类形态当作原值转述；**例外：`session messages` 的 `msg` 消息正文默认
  不脱敏**（该命令的存在意义），转述消息内容前先看 `meta.field_notes` 里对 `msg` 的说明；
  确需原值才加 `--no-mask`，且原值不得写进日志或
  大范围传播。工单的 `connectionId` 可直接当作 `session-id` 传给 `qiyu session get`
  （该等价关系的直接证据仅 `export.session.one`）。除 `session queue` 按组名解析要读本地快照外，
  其余六条不打开本地库（`--db`/`--backend` 被叶级拒绝）。

## 输出与退出码

- stdout 只有一行 JSON：成功为 `{"ok":true,"data":…}`（部分命令附带 `"meta":…`），失败为
  `{"ok":false,"error":…}`；日志与进度走 stderr，不要把 stderr 当数据。
- 出错时按 `error.kind` 分支，不要按 `code`（见 errors.md）。
- 退出码：`0` 成功 · `1` 业务错误 · `2` 用法错误 · `3` 网络错误 · `4` 需要人工确认。
- ⚠️ 退出码 `1` 但 stdout 仍是 `{ok:true,data:…}`（**没有** `error`）的五种情况：
  `sync run` 全窗失败、`sync verify` 的 `drift` 非空、`sync install`/`sync uninstall --yes`
  有命令执行失败、`skill check` 有违规、`skill check --compare` 两侧不一致。这时按 `data`
  读问题，不要去找 `error.kind`。

## 其余五份协议（按需阅读）

- [protocols.md](protocols.md)——数据可信度：下结论前看什么、0 行怎么解读、单位与时间怎么核对。
- [metrics.md](metrics.md)——指标语义：三处「行数 ≠ 实体数」。
- [errors.md](errors.md)——错误处理：按 kind 分支的动作表。
- [forbidden.md](forbidden.md)——禁止事项。
- [setup.md](setup.md)——需要人工配置的机器人编号等 ID。
