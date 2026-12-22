# 错误处理协议

失败时 stdout 是 `{"ok":false,"error":{code,kind,retryable,message,hint?}}`。
**按 `kind` 分支，不要按 `code` 分支**——`code` 可能是服务端的数字码，也可能是 CLI 合成的词，
查不到统一的错误码表；`kind` 才是 CLI 承诺的闭集。

`retryable` 与 `may_have_applied` 是**两个独立的问题**：前者说「这个错误本身可重试吗」，
后者说「重试会不会把同一个操作再执行一次」。只有 `retryable` 为 true **且**
`may_have_applied` 不出现时，重试才是安全的动作（见下方「重试总则」）。

退出码：`0` 成功 · `1` 业务错误 · `2` 用法错误 · `3` 网络错误 · `4` 需要人工确认。

## kind → 动作

| 信号 | 动作 |
|---|---|
| `kind: auth_missing` | 凭证未配置（环境变量与配置文件都没有）。按 hint 设置 `QIYU_APP_KEY`/`QIYU_APP_SECRET` 或让人类跑 `qiyu auth login`；原命令重试无用 |
| `kind: config_insecure` | 配置文件的**权限**问题，重试无用：①文件含凭证但权限过宽（group/other 有任何权限位，可读时可读到 appSecret）；②文件因权限拒绝**读不出来**（POSIX：`EACCES`/`EPERM`，hint 是 `chmod 600` 文件；Windows：NTFS ACL 拒绝，hint 是 `icacls <路径> /reset`）；③配置**目录**不可搜索/不可进入（POSIX hint 是 `chmod 700` 目录，Windows 同样是 `icacls … /reset`）；④`auth login` 在 Windows 的**写序**失败（如目标缺少删除权限、父目录不可信、`%TEMP%` 不安全）——写入没有完成，**按 hint 点名的阶段/成因修**，修法随成因不同（缺删除权限时是给目标补 `(D)`，不是 `/reset`）。都转告人类执行 hint 里点名的命令后重跑；**不是**凭证缺失；失败命令不是 `auth login` 时不要改去 `auth login` |
| `kind: config_invalid` | 配置文件**内容**读不出来（畸形 JSON / 不认识的键 / 路径不是普通文件），退出码 1。改参数、重试都修不好：按 hint 先修好或移走该文件，再重跑；`auth login` 此时**没有**写入任何内容 |
| `kind: ambiguous` | 名称解析命中**多个**对象（重名客服、裸组名跨父节点撞名、或客服与客服组同名），退出码 1。把 `candidates` **原样交给人类选定**——**不得自行选择**（猜错会把人派错、把工单改错）。每个候选都带 `entity`（命中种类）与 `id`；人类选定后用该 id 继续，不要再拿名字重试。本就有用户名时，可用 `--by username` 只按客服的用户名解析来消除歧义 |
| `kind: auth` | 凭证被服务端拒绝（key 错、IP 不在白名单、接口无权限）。按 hint 修配置；重试无用 |
| `kind: bad_time` | 时间戳超期。CLI 已自动重签重试过；仍失败说明本机时钟真的偏了——校准系统时间 |
| `kind: param` | 参数错误。按 message 与 hint 修正；重试无用 |
| `kind: usage` | 调用方式有误（退出码 2）。改命令或参数重来；原样重试毫无意义。⚠️ 例外：名称解析的「候选超过读取上限（10000 行），无法判定是否唯一」拒绝也是 `kind: usage`，但成因是**本地库的候选集太大**（组/客服在本地库里的候选行超过上限），不是参数错——换个名字重试还是会撞上；按 hint 改用完整 `/` 路径（组）、唯一用户名 `--by username` 或数字 id（客服），或先缩小本地库再试 |
| `kind: rate_limit` | 限流。看 `retry_after`：`source` 为 `fallback` 表示该秒数是保守兜底、不是实测冷却（睡完可能再吃一次限流）；秒数超过 60 就不要干等——转本地查询通道先做别的分析，稍后再回来。若错误里带 `retry_strategy: switch_to_local` 与 `fallback` 命令，说明**该接口在同步任务里有本地表映射、且配置指向的库文件存在**——CLI 只检查了这两件事，**没有打开库、没有确认那张表真的存在**（把库路径指向别的文件时这条建议照样会出现），所以先跑 `qiyu db tables` 确认表在清单里。即便在，那也只是**整表数据源，不是这次请求的等价替代**：它不会带上你 body 里的筛选条件（时间窗/状态/关键字等），要自己补 WHERE（`--sql` 或 `--since`/`--until`）；表存在也不等于已同步或覆盖你要的时间窗，先按 `hint` 用 `qiyu db tables` / `qiyu sync status` 确认行数与水位再采信。⚠️ **危险接口（写操作）请求已发出后的限流都带 `may_have_applied: true`**：不止 HTTP 429（网关可能在转发之后合成 429，上游是否执行过无法从响应判断），业务信封里的限频码（如 `14009`、`code:14500` 配「单位时间内请求过于频繁」措辞）经 classify 归到本行时同样带 —— 判据是「危险且可重试」，不是「429 专有」。此时不要把它读成「未执行的限流」，先按 `error.endpoint` 用只读命令确认状态（kb 写族 `qiyu kb search`/`kb detail`、工单写族 `qiyu ticket get`），确认没生效再按 `retry_after` 等待重发，且重发仍须走完整人工确认。本地令牌桶挡下的 `code: local_rate_limit`（发送前、请求未发出）**不**带该标记，按 `retry_after` 等待后重试即可 |
| `kind: window_too_large` | 时间跨度超限。上限天数看报文里的数字（如「> 31」即 31 天），或查 `qiyu api list` 输出里该接口的 `max_window_days`；按它切片、分批请求 |
| `kind: window_misaligned` | `endTime` 越界：必须**早于**今天 00:00（用纯历史日期，不要包含今天的数据）。切片修不好——把窗口挪到纯历史日期再试。⚠️ 边界值 `endTime = 今天 0:00` 本身实测不稳定（有时 200 有时被拒），别贴着它取值 |
| `kind: module_offline` | 模块未开通。永久失败，找人类开通，不要重试 |
| `kind: not_in_queue` | 业务状态，不是故障。按业务语义处理，不重试 |
| `kind: pending` | 异步任务未完成（如会话导出轮询）。这是正常中间态——稍后再次轮询，不要判成失败 |
| `kind: route_not_found` | 服务端没有这条路由。接口 id 写错，或 CLI 的接口注册表有误；重试无用，报告人类 |
| `kind: internal` | 看 `retryable`：false 时按 message 的两种已知成因查参数（无效参数、翻页越界），重试无用。⚠️ true 时**先看 `may_have_applied`**：它出现 = 这条来自危险接口（写操作）—— 服务端在处理中失败（如 `14500 Internal Error, retry later`），请求可能已被执行或部分执行，**不要重试**：先按 `error.endpoint` 用只读命令确认状态，确认没生效再走完整人工确认重发。`may_have_applied` 不出现才可退避重试（读接口，或执行前拒绝的失败） |
| `kind: network` | 网络层故障（退出码 3）。检查网络后退避重试。⚠️ **先看 `may_have_applied`**：它是 `true` 时这条错误来自**危险接口**（写操作），请求**可能已被服务端执行**——重发会再执行一次（`kb add` 会产生重复条目；`edit` 族会覆盖；`delete` 会先因 getDetail 读空而拒发）。此时**不要重试**：先按 `error.endpoint` 用只读命令确认当前状态（kb 写族用 `qiyu kb search`/`kb detail`，工单写族用 `qiyu ticket get`），确认没生效再决定是否重发，且重发仍须走完整人工确认。`may_have_applied` 不出现 = 本次错误与请求执行无关（读接口的网络错误、或构造阶段失败），按本行正常退避重试 |
| `kind: unknown` | 未分类错误。按 message 判断，不要盲目重试 |
| `kind: needs_confirmation` | 危险操作等待确认（退出码 4）。**停下**，向人类复述该操作及其目标；**绝不自动追加 `--yes`**。工单写族（`qiyu ticket create` 等 10 条子命令）在本错误里带 `error.preview`——那是**将要发送**的完整请求体，显式给了 `--profile` 时另带 `error.profile`（本次选中的凭证档位；未出现时档位由 `QIYU_PROFILE`/默认档或环境凭证决定，确认前先核对当前环境）——复述它们并得到人类许可后才可重试；拿到 `ok:true` 后也要用只读接口复核工单状态（写端点信封从未实测）。知识库写族（`qiyu kb add` 等 5 条子命令）同样带 `error.preview`，显式给了 `--profile` 时另带 `error.profile`；`edit` / `edit-nosim` 另带 `error.snapshot` 与 `error.changes`（只列显式点名字段的旧→新），`channel-answer` 也带 `error.snapshot`（无 `changes`），`delete` 带 `error.snapshot` 与 `error.snapshot_hash`（`add` 没有写前读取，无 `snapshot`）——`delete` 的 `--yes` 重跑必须同时带 `--confirm-snapshot <hash>`（取上一轮 `error.snapshot_hash`），内容或**凭证身份/档位**变化会再退出 4 给出新 hash、需重新确认（指纹绑定本次实际发送所用 appKey 的 sha256 摘要：确认与 `--yes` 重跑之间 appKey 或档位标签任一变了就会失配——在环境凭证与文件凭证之间换来源但两边 appKey 与标签相同（同一租户）则确认继续有效；失配时不会把删除发到另一租户）；知识库成功输出里的 `meta.snapshot` 已净化、`meta.snapshot_file` 的快照文件是原值；`meta.result.status: unknown` 不得当作全部成功。知识库写端点信封同样从未实测，`ok:true` 后也必须用只读命令复核 |
| `kind: store_locked` | 本地库正被其他进程持有（同步进行中，或另一个只读会话；DuckDB 与 SQLite 的读者都会挡住写者的提交；postgres / mysql 后端上是**同一数据库**已有另一个写者——咨询锁/命名锁立即失败、不排队，读者不受影响）。退避后重试；期间可以先用已有数据做分析。⚠️ 例外：`qiyu sync run` 里一次**危险接口请求已发出后**的失败（带 `may_have_applied`）被后续 Store 步骤的失败顶掉时（补记缺口 / 清写者锁 / 汇总读库撞锁重试耗尽、实例退役等），上抛的信封带 `may_have_applied: true`——它的 `kind` 取**顶掉它的那个** Store 失败的归类（多数就是本行 `store_locked`，也可能是 `internal` 等），message 同时给出主失败原文与存储失败原文，hint 带「先只读确认」的恢复提示 —— 此时按本行「退避后重试」重跑**可能**把那次写请求再发一次，先只读确认再决定（见重试总则） |
| `kind: store_not_initialized` | 本地库不可用（文件不存在 / 缺表 / 不是本 CLI 的库 / 文件已损坏 / 依赖未安装 / 声明表名被同名的非基表对象占用——view、外部表等，迁移会停手，`CREATE TABLE IF NOT EXISTS` 会静默跳过该表；postgres / mysql 后端另含连接失败：认证失败、库不存在或无权访问、主机不可达；mysql 另有版本过低 ≥8.0.19）。**按 `hint` 行动**：只有 hint 指向 `qiyu store init` 时才跑它，再跑 `qiyu sync run`；**文件已损坏**时 hint 要求先备份该文件、再用 `--db` 指向新路径重建（对损坏文件原地跑 `store init` 修不好）；**同名非基表对象占名**时先人工处理该对象（改名或删除），或换一个 `--db` 重建（hint 按库的形态给具体动作：文件后端是「备份旧库文件 → 新路径」，postgres / mysql 是「服务端建空库 → 新连接串」，postgres 另可改连接串的 search_path；换库会丢未声明表与超窗历史）——原样重跑 `store init` 无效；`store init` 与 `sync run` 两侧、普通建表与 v10 重建 `sync_gaps` 的自恢复停手都是这个 kind 与同一套 hint；其余成因换 `--db`（文件后端换路径、postgres / mysql 换连接串）或按 hint 安装依赖，原样重跑 `store init` 无效 |
| `kind: query_timeout` | 查询超时。缩小时间窗口、减少分组列或降低 `--limit` 后重试 |
| `kind: sync_not_run` | 还没有成功同步过。这个 kind **只由 `sync install` 的前置探测产出**（`sync status` 不产出它，水位全为 null 时按 `SKILL.md` 的开场协议处理）：先跑一次 `qiyu sync run` 让至少一个任务真正同步成功，再装调度 |
| `kind: snapshot_write_failed` | 知识库写族的写前快照落盘失败，整单拒发（**未发出任何写请求**，可放心重试同一目标）。成因全在本地文件系统，message 点名是哪一种（目录权限过宽 / 不可写 / 不是目录 / 磁盘满 / 同名候选耗尽）：按 message 修好快照目录（`QIYU_SNAPSHOT_DIR` 或 `~/.qiyu/snapshots`）后原样重跑；不动文件系统时重试必然同样失败 |

## 退出码 4 的信号

退出码 4 **一定**同时携带 `confirm_required`、`confirm_arg`、`risk` 与 `target`，且
`retryable` 为 false。收到它时：

1. 向人类复述：哪个接口、目标对象是什么、为什么不可逆。
2. 等人类明确同意后，由人类决定是否加 `--yes` 重跑；**不要自己补**。
3. 人类拒绝时，按业务语义收尾（例如改为查询现状），不要换个接口绕过闸门。

## 歧义信号（`kind: ambiguous`）

名称解析（`qiyu resolve --name <名字>`）在**候选不止一个**时产出它，退出码 1。
这是正常查询结果的一种，不是故障：

- `candidates` 是**完整候选对象**列表，每个带 `entity`（客服或客服组）与 `id`。
- 把候选**原样交给人类选定**，**不得自行选择**（猜错会把人派错、把工单改错）；
  也不要「挑第一个看起来最像的」。
- 选定后用候选里的 id 继续后续操作；不要拿名字再试一次（同一名字仍会歧义）。
- 想消歧：客服有用户名时用 `--by username`（用户名实测唯一）；组名用完整 `/` 路径。
- 不要为了绕开歧义去自己写 SQL 取第一条 —— 那正是这个信号要阻止的行为。

## 重试总则

只在 `retryable` 为 true、`may_have_applied` 不出现、且动作本身安全（只读或幂等）时退避重试；
`needs_confirmation`、`usage`、`param`、`auth` 类错误重试是浪费，危险操作重试是事故。
`may_have_applied: true` 时「重试」这个词不安全：先只读确认，再走人工确认流程（见 `kind: network`、`kind: rate_limit`、`kind: internal` 与 `kind: store_locked` 行——四者都可能带这个标记）。
