// src/commands/tree.ts —— 全 CLI 的 `CommandSpec` 汇总（F 组 D4）。
//
// 为什么单独一个文件、而不是放在 `cli.ts`（计划原文的位置）：`COMMAND_TREE` 的消费者是
// `src/skill/check.ts`，而 `skill/` 是与 `commands/` 平级的**叶子层**。让叶子层 import
// `cli.ts` 会把它反向拉进整个 CLI 入口（含 `run()`、USAGE 与 7 个命令模块的全部依赖），
// 层级倒置；本文件只 import 各命令模块并汇总，`cli.ts` 需要时从它取。
//
// 排序不是契约（`path` 自描述），消费者自行按需索引。但**不得**在这里合并/改写任何
// spec：它是各模块声明的并集，唯一性由 `tests/commands/command-tree.test.ts` 钉住
// （41 条叶命令 + tree 不变量；2026-12-01 工单写族交付后由 24 增至 34，2026-12-04 月报取数新增 sync coverage 后 35，
// 2026-12-10 工单实时读族交付后 41）。
//
// skill 三条（`skill install/check/where`）的 spec 在 `skill-specs.ts` 这个**叶子模块**里，
// 而不是 `commands/skill.ts`：G3 审查 C1。本文件 import 各命令模块，若再 import
// `commands/skill.ts` 就是循环（skill.ts → tree.ts → skill.ts）。skill 的 flag 集与它的
// 解析器同源于 `skill-specs.ts`，`skill.ts` 与本文件各自从那里取一份。
import { AUTH_SPECS } from './auth.js'
import { API_SPECS } from './api.js'
import { STORE_SPECS } from './store.js'
import { SYNC_SPECS } from './sync.js'
import { DB_SPECS } from './db.js'
import { QUERY_SPECS } from './query.js'
import { STATS_SPECS } from './stats.js'
import { SKILL_SPECS } from './skill-specs.js'
import { KB_SPECS } from './kb.js'
import { RESOLVE_SPECS } from './resolve.js'
import { TICKET_SPECS } from './ticket.js'
import { TICKET_READ_SPECS } from './ticket-read.js'
import { SESSION_SPECS } from './session.js'
import type { CommandSpec } from './spec-types.js'

export const COMMAND_TREE: CommandSpec[] = [
  ...AUTH_SPECS, ...API_SPECS, ...STORE_SPECS, ...SYNC_SPECS, ...DB_SPECS, ...QUERY_SPECS, ...STATS_SPECS,
  ...SKILL_SPECS,
  // 只读语义层（2026-11-30）：`kb` 走实时通道（零 DuckDB）、`resolve` 走本地库（零外呼）。
  ...KB_SPECS, ...RESOLVE_SPECS,
  // 工单两族（2026-12-01 写族 / 2026-12-10 实时读族）。两族分文件声明、同属 `ticket` 命令组，
  // 组级分派与合并声明在 `ticket.ts`（`ticket-read.ts` 不 import 它，无环）。
  ...TICKET_SPECS, ...TICKET_READ_SPECS,
  // 会话实时读族（2026-12-10，7 条）：全部只读、默认 PII 脱敏；除 `queue` 的组名解析外零开库。
  ...SESSION_SPECS,
]
