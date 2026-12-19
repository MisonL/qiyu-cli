// src/core/edition.ts —— 版本常量唯一定义点。
//
// 为什么放 `core/` 而不是 `skill/`：`qiyu --version`（Task 12，cli.ts）与 skill 安装
// （Task 9/11/13）都要消费，而 `commands/` 不得反向 import `skill/`（分层红线），
// `cli.ts` 同理。skill 正文发生**结构性**改变（增删协议段落形态）时递增
// `SKILL_CONTRACT_VERSION`；命令/flag 变化但 skill 正文未受影响则不动（spec D6）。
//
// `PACKAGE_VERSION` 是构建期占位：发布包**顶层**有 package.json（npm 永远带上它），
// 但 `files: ["dist"]` 下 `dist/` 内部没有——运行时代码在 `dist/core/`，相对路径
// `../package.json` 解析不到包元数据；跨层猜路径（`../../package.json`）又依赖
// 构建层级，发布前后两种形态会分叉。所以版本在构建期注入：
// `scripts/copy-assets.mjs`（Task 13）在 tsc 之后把 dist/core/edition.js 里的
// '0.0.0-dev' 字面量正则替换为 package.json 的 version。源码里永远保持占位值，
// 靠测试钉住「构建产物非占位」这一契约。

/**
 * skill 正文契约版本：结构性改变才递增（spec D6）。
 *
 * 变更记录：
 *   · 1 —— F 子项目交付时的初版（六篇正文）。
 *   · 2 —— 2026-10-26：`SKILL.md` 新增「`qiyu skill where` 报出已安装正文的契约号与
 *     `compatible`」这一协议段落。**必须递增**：新正文要求 CLI 输出
 *     `data.entity.installed` 与 `data.cli_contract_version`，而 0.2.0 的 CLI 没有这些
 *     字段 —— 若不递增，新正文配旧 CLI 会被 `compatible` 判成「配套」，Agent 照着读
 *     会拿到 `undefined`（正是本字段要防的那种「看起来能用、实际不能用」）。
 *   · 3 —— 2026-11-30：只读语义层交付。`SKILL.md` 的通道路由表新增「知识库实时语义命令」
 *     与「名称解析」两行及相应判据；`errors.md` 的歧义段由「尚未启用」翻转为已启用的
 *     `kind: ambiguous` 动作（含 `candidates` 处理）。**必须递增**：新正文引用
 *     `qiyu kb …` / `qiyu resolve …` 两类命令、并要求按 `ambiguous` 分支 —— 0.2.4 的 CLI
 *     既没有这两类命令，也从不会产出该 kind，旧 CLI 配新正文会把 Agent 引向不存在的入口。
 *   · 4 —— 2026-12-01：工单写命令族交付。`SKILL.md` 路由表新增 `ticket` 写族行及判据
 *     （--yes 门禁、preview、只读复核、快照 id 可能过期）；`errors.md` 补写族专用
 *     `needs_confirmation` 与 ambiguous 拒发语义。**必须递增**：0.2.4 的 CLI 没有 ticket
 *     命令，旧 CLI 配新正文会把 Agent 引向不存在的入口。
 *   · 5 —— 2026-12-01：C2-core SQLite 写后端。`errors.md` 的 `store_locked` 语义按后端分写
 *     （SQLite 的读者会挡住写者提交）；旧 CLI 不认 `--backend sqlite`。
 *   · 6 —— 2026-12-01：`protocols.md` 的 `locked` 章按后端分写（SQLite 读者不被写者挡住，
 *     `true` 可能就是在同步中）；旧 CLI 的同一字段只有 duckdb 语义。
 *   · 7 —— 2026-12-04：C2-pg PostgreSQL 后端。`errors.md` 的 `store_locked` /
 *     `store_not_initialized` 增补 postgres 语义（咨询锁立即失败、连接失败成因），
 *     `protocols.md` 的 `locked` 章增补 postgres 读法。**必须递增**：旧 CLI 不认
 *     `--backend postgres`，新正文引用的后端取值与错误成因它都没有。
 *   · 8 —— 2026-12-04：月报取数入口。`protocols.md` 新增 §6「按月取数（月报）与覆盖
 *     自检」（同期/覆盖自检/自定义字段分布三入口与 complete 判读）；`SKILL.md` 路由表
 *     与开场自描述新增 `--month` / `query --custom-field` / `sync coverage`。**必须递增**：
 *     旧 CLI 没有 `sync coverage`、`query --custom-field` 与任何 `--month`，新正文会把
 *     Agent 引向不存在的入口。
 *   · 9 —— 2026-12-05：MySQL 后端。`errors.md` 的 `store_locked`/`store_not_initialized`
 *     与 `protocols.md` 的 locked 章增补 mysql 语义（连接级 `GET_LOCK`、连接失败成因、
 *     版本下限）。**必须递增**：旧 CLI 不认 `--backend mysql`，新正文引用的后端取值与
 *     错误成因它都没有。
 *   · 10 —— 2026-12-10：工单实时读族交付。`SKILL.md` 路由表新增 ticket 读族行，写族
 *     纪律的复核入口从 `api call ticket.search` 改指读族命令，并新增「复核沿用写命令的
 *     凭证上下文」纪律（`--profile` / `QIYU_PROFILE` / 环境凭证在写与复核之间必须一致）。
 *     **必须递增**：旧 CLI 没有 `ticket search/get/logs/list/filters/count`，新正文会把
 *     Agent 引向不存在的入口。
 *   · 11 —— 2026-12-10：会话实时读族交付。`SKILL.md` 路由表新增 session 组（7 条实时
 *     只读）、「工单 → 会话」直达纪律（ticket 的 connectionId 可当 session-id）与默认
 *     PII 脱敏口径（`--no-mask` 才拿原值）。**必须递增**：旧 CLI 没有 `session` 组，
 *     新正文会把 Agent 引向不存在的入口，且旧版本不知道「响应里 PII 默认已打码」——
 *     Agent 会把 `138****8000` 当成真实号码转述给用户。
 *   · 12 —— 2026-12-15：知识库写命令族与机器人语义读。`SKILL.md` 路由表新增 kb 写族
 *     （5 条，--yes 门禁 + preview/changes/snapshot/snapshot_hash）与语义读四命令
 *     （answer/common/associate/hot），`errors.md` 的 needs_confirmation 补齐 kb 写族
 *     字段与删除指纹流程。**必须递增**：旧 CLI 没有这些入口、旧正文不知道确认信封与
 *     写前快照/内容指纹流程，Agent 会把写命令当成不存在或跳过复核。
 *   · 13 —— 2026-12-17：`may_have_applied` 语义交付（危险接口网络出口标记「请求可能已执行」）。
 *     `errors.md` 的 `kind: network` 行与重试总则改为「先看 `may_have_applied`」两问分流，
 *     `SKILL.md` 的 kb 写族加第 ⑦ 条、ticket 写族加第 ⑤ 条（先只读确认再决定重发）；
 *     敏感 k 的 guard 冲突（环境凭证 + QIYU_PROFILE 拒绝）、kb 快照只增不删、
 *     `kb common`/`associate` 的 not_found 口径、新 `kind: snapshot_write_failed` 一并入正文。
 *     **必须递增**：旧 CLI 不产出 `may_have_applied`，新正文教 Agent 按它分流 ——
 *     字段不出现会被旧正文式地读成「与请求执行无关」，把危险写的重发当成安全动作。
 *   · 14 —— 2026-12-18：执行标记的载体扩展到 `kind: store_locked`。`errors.md` 的
 *     `store_locked` 行补写「`sync run` 里带标记的主失败被补记缺口/清写者锁的次生
 *     Store 失败替换时，信封仍是 store_locked 但带 `may_have_applied: true`」，重试总则
 *     的载体枚举由「三者」改成「四者」。**必须递增**：13 的正文把该 kind 的动作写成
 *     无条件的「退避后重试」，旧正文配新 CLI 会按它重跑一条可能已被服务端执行的写请求。
 *   · 15 —— 2026-12-19：`kb delete` 的 `snapshot_hash` **绑定凭证身份**（本次实际发送所用
 *     appKey 的 sha256 摘要；不回显也不落盘 appKey 原文）。`SKILL.md` kb 写族 ③ 与
 *     `errors.md` 的 `needs_confirmation` 行从「指纹不绑定环境凭证、确认与 `--yes` 重跑之间
 *     不要切换凭证（人工纪律）」改为「appKey（凭证身份）或档位标签任一变化会 hash 失配 →
 *     退出 4 重新确认（机制拦截）；同一 appKey + 同一标签时确认继续有效」。**必须递增**：旧 CLI 不绑定凭证，15 的正文承诺「换凭证会被拒」在旧 CLI 上不成立，
 *     Agent 会以为换凭证后回传旧 hash 仍会被拦下，实际旧 CLI 照样把删除发到另一租户。
 *   · 16 —— 2026-12-19：机器人编号（robotId）的安全整数约束。`setup.md` 的「机器人编号」
 *     章补写「编号必须是正的、可精确表示的整数（≤ 2^53−1）：越界的编号会被舍入成**另一个**
 *     机器人的编号，CLI 直接拒绝并点名，不做舍入」，并把 `profiles.<name>.robots` 的**键**
 *     纳入同一条约束（键不合法会让整份配置被拒）。**必须递增**：旧 CLI 放行越界编号 ——
 *     新正文的「会被拒绝」在它身上不成立，Agent 会照着写一个 2^53 以上的编号并以为生效，
 *     实际请求发到了被舍入出来的另一个机器人。
 */
export const SKILL_CONTRACT_VERSION = 16

/** 包版本占位值；构建期被 copy-assets.mjs 替换为 package.json 的 version。 */
export const PACKAGE_VERSION = '0.0.0-dev'
