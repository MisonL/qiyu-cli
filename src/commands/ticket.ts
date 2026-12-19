// src/commands/ticket.ts —— 工单写命令族（G2b，设计稿 §9.4 的写侧宿主）+ `ticket` 组级入口。
//
// 组级入口（2026-12-10，读族集成）：`cli.ts` 只有 `ticket: ticketCommand` 一个入口，
// 读族六条（search/get/logs/list/filters/count）的实现在 `ticket-read.ts`。本文件负责
// 组级声明与**单点分派**：组帮助/未知子命令清单/`--pretty` 前缀诊断读两族**合并声明**
// （`ALL_TICKET_SPECS`，由两份 spec 派生、不手写第二份），读族子命令经 `READ_SUBS`
// 转发给 `ticketReadCommand`。写族的门禁、preview、控制字符检查一概不动。
//
// 10 条写子命令与 registry 的 10 条 ticket 写端点一一对应（spec §3）。每条命令的固定流程：
//   解析参数 → 本地校验（必填/长度上限/闭集/二选一）→ 名称解析（复用 name-resolve.ts）
//   → 构造 body → assertConfirmed(spec, --yes)（门禁的**唯一实现点**；call() 本身没有闸门）
//       · 未给 --yes → 捕获 needsConfirmation → fail(needs_confirmation + preview)，**不发请求**
//   → call(spec, body) → ok(payload, {unverified_endpoint: true, …})
//
// 三条硬约束（spec §4）：
//   · 一次命令 = 最多一次写调用；命令层不加任何循环/重试（网络故障由 call() 对 dangerous
//     不重发；14003 时间戳重签是 call() 的既有行为，需在文档中如实说明）。
//   · 写端点全 `envelope:null`（从未实测）—— 成功 `data` 是 normalize 解包后的载荷，
//     `{code:200,message:"14500…"}` 这类无载荷键的响应会被判成功且 `data:null`。图例必须点破。
//   · preview 与真实发送体同源（同一个 body 对象），一致性由测试逐键断言。
//
// ⚠️ 命令名是 `ticket`（单数），表是 `tickets` / `ticket_logs` —— skill 正文与图例都要区分。
import { byId, assertConfirmed } from '../core/registry/index.js'
import type { EndpointSpec } from '../core/registry/index.js'
import { call } from '../core/http.js'
import {
  ok, fail, usageFail, sanitizeControlChars, describeArgs, setPretty, EXIT,
} from '../output.js'
import {
  GLOBAL_FLAGS, helpArgsError, REJECTED_FLAGS, STORE_FLAGS,
  prettyAfterSubcommand, prettyPositionalProblem,
} from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parseValueFlags, parsePositiveInt, parseNonNegativeInt, ValueFlagError } from './value-flags.js'
import type { ParsedValueFlags } from './value-flags.js'
import { mapThrownToExit } from './api.js'
import { resolveCredentialsUsingFile, currentCredentialEnv, profileFlagProblem } from './credentials-source.js'
// 读族（2026-12-10）：`ticket-read.ts` 不 import 本文件，无环。
// 这里只取它的四样东西：specs（组级声明合并）、usage（组级帮助合并）、命令入口（单点分派）、
// 归属披露句（2026-12-17 审计 P2：写族的 needs_confirmation 此前只披露档位、不披露
// 「名字参数解析出的 id 来自本地快照、快照归属不可确认」——那三样导出就是为这件事造的，
// 读族在用、写族没用，是同一契约在两个族里的口径差）。
import { TICKET_READ_SPECS, TICKET_READ_USAGE, ticketReadCommand, ATTRIBUTION_LEGEND } from './ticket-read.js'
import { type Ctx, nameCtx, resolveRef } from './name-resolve-ctx.js'
import { assertNoControlChars } from './write-guard.js'

const YES: FlagSpec = { name: '--yes', kind: 'bool' }

/** 每个子命令的声明（spec §3/§5）。 */
interface SubSpec {
  sub: string
  endpoint: string
  flags: FlagSpec[]
  /** USAGE 里的单行用法。 */
  usage: string
}

const SUBSPECS: SubSpec[] = [
  {
    sub: 'create', endpoint: 'ticket.create',
    usage: 'create --title <标题> --content <内容> --unique-id <唯一ID> --staff <客服>\n'
      + '                           (--uid <用户ID> | --user-mobile <手机号>) [--type-id <分类>]\n'
      + '                           [--assignee <客服> | --group <组>] [--priority 5|8|10] [--template-id <模板>]\n'
      + '                           [--custom-fields <JSON>] [--properties <JSON>] [--attachments <JSON>]',
    flags: [
      { name: '--title', kind: 'value' }, { name: '--content', kind: 'value' },
      { name: '--unique-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--uid', kind: 'value' }, { name: '--user-mobile', kind: 'value' },
      { name: '--user-name', kind: 'value' }, { name: '--user-email', kind: 'value' },
      { name: '--type-id', kind: 'value' }, { name: '--assignee', kind: 'value' }, { name: '--group', kind: 'value' },
      { name: '--priority', kind: 'value' }, { name: '--template-id', kind: 'value' },
      { name: '--follower-ids', kind: 'value' }, { name: '--custom-fields', kind: 'value' },
      { name: '--properties', kind: 'value' }, { name: '--attachments', kind: 'value' },
    ],
  },
  {
    sub: 'reply', endpoint: 'ticket.reply',
    usage: 'reply --ticket-id <id> --staff <客服> --comment <内容> [--attachments <JSON>]',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--comment', kind: 'value' }, { name: '--attachments', kind: 'value' },
    ],
  },
  {
    sub: 'finish', endpoint: 'ticket.finish',
    usage: 'finish --ticket-id <id> --staff <客服> [--comment <内容>] [--attachments <JSON>]',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--comment', kind: 'value' }, { name: '--attachments', kind: 'value' },
    ],
  },
  {
    sub: 'reopen', endpoint: 'ticket.reopen',
    usage: 'reopen --ticket-id <id> --staff <客服> --comment <内容> (--assignee <客服> | --group <组>)',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--comment', kind: 'value' }, { name: '--assignee', kind: 'value' }, { name: '--group', kind: 'value' },
    ],
  },
  {
    sub: 'transfer', endpoint: 'ticket.transfer',
    usage: 'transfer --ticket-id <id> --staff <客服> (--assignee <客服> | --group <组>) [--comment <内容>] [--attachments <JSON>]',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--comment', kind: 'value' }, { name: '--assignee', kind: 'value' }, { name: '--group', kind: 'value' },
      { name: '--attachments', kind: 'value' },
    ],
  },
  {
    sub: 'apply', endpoint: 'ticket.apply',
    usage: 'apply --ticket-id <id> --staff <客服>',
    flags: [{ name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' }],
  },
  {
    sub: 'modify', endpoint: 'ticket.modify',
    usage: 'modify --ticket-id <id> --staff <客服> --type title|priority|category|custom --value <值>\n'
      + '                           [--custom-id <id> --field-id <id>]（--type custom 时必填）',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--type', kind: 'value' }, { name: '--value', kind: 'value' },
      { name: '--custom-id', kind: 'value' }, { name: '--field-id', kind: 'value' },
    ],
  },
  {
    sub: 'reminder', endpoint: 'ticket.reminder',
    usage: 'reminder --ticket-id <id> --staff <客服> --comment <内容> [--attachments <JSON>]',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--comment', kind: 'value' }, { name: '--attachments', kind: 'value' },
    ],
  },
  {
    sub: 'followers', endpoint: 'ticket.followers.update',
    usage: 'followers --ticket-id <id> --staff <客服> (--follow | --unfollow) --follower <客服>...',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--follow', kind: 'bool' }, { name: '--unfollow', kind: 'bool' },
      { name: '--follower', kind: 'repeatable' },
    ],
  },
  {
    sub: 'batch-modify', endpoint: 'ticket.batch.modify',
    usage: 'batch-modify --ticket-id <id> --staff <客服> --custom-fields <JSON数组，≤20项>',
    flags: [
      { name: '--ticket-id', kind: 'value' }, { name: '--staff', kind: 'value' },
      { name: '--custom-fields', kind: 'value' },
    ],
  },
]

export const TICKET_SPECS: CommandSpec[] = SUBSPECS.map((s) => ({
  path: ['ticket', s.sub],
  flags: [...GLOBAL_FLAGS, ...s.flags, YES, ...STORE_FLAGS],
  positionals: [],
  rejected: REJECTED_FLAGS,
}))

/**
 * 读族子命令名集合（从 `TICKET_READ_SPECS` 派生，不手写第二份清单 —— 追加读子命令时
 * 分派与清单自动跟上）。
 */
const READ_SUBS: ReadonlySet<string> = new Set(TICKET_READ_SPECS.map((s) => s.path[1]!))

/**
 * 组级合并声明：写 + 读两族 spec 的并集，是组帮助 `helpArgsError`、`--pretty` 前缀
 * 诊断与「可用子命令」清单的**唯一来源**。两族各自仍是自己 flag 的唯一声明处，
 * 这里只做并集、不改写任何 spec。
 */
const ALL_TICKET_SPECS: CommandSpec[] = [...TICKET_SPECS, ...TICKET_READ_SPECS]

/** 组级「可用子命令」清单（写族在前、读族在后；`ticket --help` 与两处报错共用）。 */
const ALL_TICKET_SUBS = ALL_TICKET_SPECS.map((s) => s.path[1]!)

const TICKET_USAGE = `用法：qiyu ticket <子命令> [参数]（写命令另需 --yes）

工单写命令（10 条，逐一对应 registry 的 ticket 写端点）。每条都是一次 HTTP 写调用：
  ${SUBSPECS.map((s) => 'ticket ' + s.usage).join('\n  ')}

确认门禁：不给 --yes 时不发请求，返回 kind: "needs_confirmation"（退出码 4）+ preview
（将要发送的完整请求体）；显式给了 --profile 时另带 profile（本次选中的凭证档位）——
未出现时档位由 QIYU_PROFILE/默认档或环境凭证决定，确认前先核对当前环境。这是
不可逆操作 —— 把 preview、目标与档位一并复述给人类、得到许可后才加 --yes。
⚠️ 写端点的响应信封从未实测：ok:true 只代表 HTTP 200 且按宽松规则解包成功，不代表工单状态
符合预期；服务端把限流/错误塞进纯文本 message 时本 CLI 可能显示成功。务必用只读接口复核。

名称解析：--staff / --assignee / --group 接受数字 id 或名字（名字走本地库；重名返回
kind: "ambiguous" + 候选、拒绝发送）。⚠️ 本地库是同步快照，解析出的 id 可能已失效。

出错时 stdout 是 {"ok":false,"error":{code,kind,retryable,message,hint?,preview?,profile?}}；按 kind 分支。
退出码：0 成功 · 1 业务错误 · 2 用法错误 · 3 网络错误 · 4 需要确认
`

/**
 * 组级帮助正文：写族 usage + 读族 usage（读族正文来自 `ticket-read.ts` 的同一份常量）。
 * 组级只拼接、不另写摘要 —— 两套说法必然漂移。
 */
const TICKET_GROUP_USAGE = `${TICKET_USAGE}\n${TICKET_READ_USAGE}`

// ─────────────────────────── 校验与解析工具 ───────────────────────────

function checkMaxLen(value: string | undefined, flag: string, max: number): void {
  if (value !== undefined && [...value].length > max) {
    throw new ValueFlagError(`${flag} 超长：${[...value].length} 字符，上限 ${max}（文档给出的限制）`)
  }
}

function parseJsonArray(raw: string | undefined, flag: string, maxItems?: number): unknown[] | undefined {
  if (raw === undefined) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch {
    throw new ValueFlagError(`${flag} 必须是合法 JSON 数组（收到 ${describeArgs([raw])}）`)
  }
  if (!Array.isArray(parsed)) throw new ValueFlagError(`${flag} 必须是 JSON 数组（收到 ${describeArgs([raw])}）`)
  if (maxItems !== undefined && parsed.length > maxItems) {
    throw new ValueFlagError(`${flag} 最多 ${maxItems} 项（收到 ${parsed.length} 项，文档给出的限制）`)
  }
  return parsed
}

// 非负整数（typeId 的 0 合法；其余 id 用 parsePositiveInt）—— 判据收在
// value-flags.ts（读族 --status/--offset 共用同一实现点，两处各写一份必然漂移）。

// 控制字符守卫已抽到 write-guard.ts（键+值递归扫描；kb 写族共用同一实现点）。

function requiredValue(values: Map<string, string>, flag: string): string {
  const v = values.get(flag)
  if (v === undefined || v === '') throw new ValueFlagError(`${flag} 必填（这条子命令需要它）`)
  return v
}

/** 一条子命令的 body 构造结果：body + 需要回显的解析结果（`meta.resolved` 的子集）。 */
interface Built {
  body: Record<string, unknown>
  resolved?: Record<string, unknown>
}

/** 构造器签名：拿到解析后的参数、解析上下文，返回 body（或已渲染的退出码）。 */
type Builder = (p: ParsedValueFlags, ctx: Ctx) => Promise<Built | { exit: number }>

/** 解析 `--staff`（必填），返回 id 与 resolved 片段。 */
async function staffOf(p: ParsedValueFlags, ctx: Ctx): Promise<{ id: number; resolved: Record<string, unknown> } | { exit: number }> {
  const raw = p.values.get('--staff')
  if (raw === undefined || raw === '') throw new ValueFlagError('--staff 必填（持有工单的客服）')
  return resolveRef(ctx, raw, 'staff', '--staff')
}

/**
 * 「目标二选一」的**纯参数校验**（不解析名字，唯一实现点）。
 *
 * 必须能在 builder 顶部、任何名字解析（`resolveRef` → 凭证上下文校验）之前调用：
 * 纯参数错误恒先于 profile 校验与环境错误（仓库既有裁决）。`targetOf` 内的同名调用
 * 是幂等兜底 —— 给忘了前移的调用方保底。
 *
 * `mode: 'required'`（reopen/transfer/targetOf）：恰好给一个才放行；
 * `mode: 'optional'`（create 的目标可省略）：允许都不给，但给了就不能两个都给。
 */
function assertTargetPair(values: Map<string, string>, mode: 'required' | 'optional'): void {
  const assignee = values.get('--assignee')
  const group = values.get('--group')
  const given = (assignee !== undefined ? 1 : 0) + (group !== undefined ? 1 : 0)
  if (given === 1 || (given === 0 && mode === 'optional')) return
  throw new ValueFlagError('目标必须恰好给一个：--assignee（客服）或 --group（组）')
}

/** 解析「二选一目标」（`--assignee`/`--group`），把结果写进 `out`，返回解析片段。 */
async function targetOf(
  p: ParsedValueFlags, ctx: Ctx, keys: { assignee: string; group: string }, out: Record<string, unknown>,
): Promise<{ resolved: Record<string, unknown> } | { exit: number }> {
  assertTargetPair(p.values, 'required')
  const assignee = p.values.get('--assignee')
  const group = p.values.get('--group')
  const resolved: Record<string, unknown> = {}
  if (assignee !== undefined) {
    const r = await resolveRef(ctx, assignee, 'staff', '--assignee')
    if ('exit' in r) return r
    out[keys.assignee] = r.id
    resolved.assignee = r.resolved
  } else {
    const r = await resolveRef(ctx, group!, 'group', '--group')
    if ('exit' in r) return r
    out[keys.group] = r.id
    resolved.group = r.resolved
  }
  return { resolved }
}

const MODIFY_TYPES: Record<string, number> = { custom: 0, title: 1, priority: 2, category: 3 }

// ─────────────────────────── 各子命令的构造器 ───────────────────────────

const BUILDERS: Record<string, Builder> = {
  async create(p, ctx) {
    const title = requiredValue(p.values, '--title')
    const content = requiredValue(p.values, '--content')
    const uniqueId = requiredValue(p.values, '--unique-id')
    checkMaxLen(title, '--title', 30)
    checkMaxLen(content, '--content', 3000)
    checkMaxLen(p.values.get('--uid'), '--uid', 64)
    checkMaxLen(p.values.get('--user-name'), '--user-name', 128)
    checkMaxLen(p.values.get('--user-mobile'), '--user-mobile', 128)
    checkMaxLen(p.values.get('--user-email'), '--user-email', 255)
    const uid = p.values.get('--uid')
    const mobile = p.values.get('--user-mobile')
    if ((uid === undefined || uid === '') && (mobile === undefined || mobile === '')) {
      throw new ValueFlagError('--uid 与 --user-mobile 至少给一个（文档：无 userMobile 则 uid 必传，反之亦然）')
    }
    const priorityRaw = p.values.get('--priority')
    let priority: number | undefined
    if (priorityRaw !== undefined) {
      priority = parsePositiveInt(priorityRaw, '--priority')
      if (![5, 8, 10].includes(priority)) throw new ValueFlagError(`--priority 只接受 5/8/10（收到 ${priority}）`)
    }
    const resolved: Record<string, unknown> = {}
    const body: Record<string, unknown> = { title, content, uniqueId }
    if (uid !== undefined && uid !== '') body.uid = uid
    if (mobile !== undefined && mobile !== '') body.userMobile = mobile
    if (p.values.get('--user-name') !== undefined) body.userName = p.values.get('--user-name')
    if (p.values.get('--user-email') !== undefined) body.userEmail = p.values.get('--user-email')
    if (p.values.get('--type-id') !== undefined) {
      // 文档：「分类ID，0表示未分类」—— 0 合法，不能按正整数拒绝。
      body.typeId = parseNonNegativeInt(p.values.get('--type-id')!, '--type-id')
    }
    if (priority !== undefined) body.priority = priority
    if (p.values.get('--template-id') !== undefined) body.templateId = parsePositiveInt(p.values.get('--template-id')!, '--template-id')
    const followerIds = parseJsonArray(p.values.get('--follower-ids'), '--follower-ids')
    if (followerIds !== undefined) body.followerIds = followerIds
    const customFields = parseJsonArray(p.values.get('--custom-fields'), '--custom-fields')
    if (customFields !== undefined) body.customFields = customFields
    // 文档：「附加属性对，json格式，不超过1024个字符」——按**字符串**发送（上限以字符计，
    // 说明服务端收的是原文），本地校验 JSON 合法性与长度。
    const propertiesRaw = p.values.get('--properties')
    if (propertiesRaw !== undefined) {
      try { JSON.parse(propertiesRaw) } catch {
        throw new ValueFlagError(`--properties 必须是合法 JSON（收到 ${describeArgs([propertiesRaw])}）`)
      }
      checkMaxLen(propertiesRaw, '--properties', 1024)
      body.properties = propertiesRaw
    }
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments')
    if (attachments !== undefined) body.attachments = attachments
    // 目标二选一的纯参数校验前移：给了就必须恰好一个 —— 纯参数错误先于 profile
    // 校验（resolveRef 入口）与名字解析（2026-12-10 复评 P3-1）。
    assertTargetPair(p.values, 'optional')

    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    body.staffId = staff.id
    resolved.staff = staff.resolved
    if (p.values.get('--assignee') !== undefined || p.values.get('--group') !== undefined) {
      const t = await targetOf(p, ctx, { assignee: 'targetStaffId', group: 'targetGroupId' }, body)
      if ('exit' in t) return t
      Object.assign(resolved, t.resolved)
    }
    return { body, resolved }
  },

  async reply(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    const comment = requiredValue(p.values, '--comment')
    // reply 的 attachments 文档标必填 → 未给时显式发送 []（图例点破「命令补了空数组」）。
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments') ?? []
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    return { body: { ticketId, staffId: staff.id, comment, attachments }, resolved: { staff: staff.resolved } }
  },

  async finish(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    // 纯参数校验（attachments 的 JSON 合法性）前移到名字解析之前：纯参数错误恒先于
    // profile 校验（resolveRef 入口）与环境错误（2026-12-10 复评 P3-1）。
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments')
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const body: Record<string, unknown> = { ticketId, staffId: staff.id }
    if (p.values.get('--comment') !== undefined) body.comment = p.values.get('--comment')
    if (attachments !== undefined) body.attachments = attachments
    return { body, resolved: { staff: staff.resolved } }
  },

  async reopen(p, ctx) {
    requiredValue(p.values, '--comment')
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    assertTargetPair(p.values, 'required') // 纯参数校验前移（2026-12-10 复评 P3-1）
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const body: Record<string, unknown> = { ticketId, staffId: staff.id, comment: p.values.get('--comment') }
    // reopen 的字段名是 targetStaff/targetGroup（params 表原样）。
    const t = await targetOf(p, ctx, { assignee: 'targetStaff', group: 'targetGroup' }, body)
    if ('exit' in t) return t
    return { body, resolved: { staff: staff.resolved, ...t.resolved } }
  },

  async transfer(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    // 纯参数校验（attachments JSON、目标二选一）前移（2026-12-10 复评 P3-1）。
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments')
    assertTargetPair(p.values, 'required')
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const body: Record<string, unknown> = { ticketId, staffId: staff.id }
    if (p.values.get('--comment') !== undefined) body.comment = p.values.get('--comment')
    if (attachments !== undefined) body.attachments = attachments
    // transfer 的字段名是 targetStaffId/targetGroupId（params 表原样）。
    const t = await targetOf(p, ctx, { assignee: 'targetStaffId', group: 'targetGroupId' }, body)
    if ('exit' in t) return t
    return { body, resolved: { staff: staff.resolved, ...t.resolved } }
  },

  async apply(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    return { body: { ticketId, staffId: staff.id }, resolved: { staff: staff.resolved } }
  },

  async modify(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    const typeRaw = requiredValue(p.values, '--type')
    if (!Object.hasOwn(MODIFY_TYPES, typeRaw)) {
      throw new ValueFlagError(`--type 只接受 ${Object.keys(MODIFY_TYPES).join(' / ')}（收到 ${describeArgs([typeRaw])}）`)
    }
    const value = requiredValue(p.values, '--value')
    const type = MODIFY_TYPES[typeRaw]!
    let customId = 0
    let fieldId = 0
    if (type === 0) {
      customId = parsePositiveInt(requiredValue(p.values, '--custom-id'), '--custom-id')
      fieldId = parsePositiveInt(requiredValue(p.values, '--field-id'), '--field-id')
    } else if (p.values.get('--custom-id') !== undefined || p.values.get('--field-id') !== undefined) {
      throw new ValueFlagError('--custom-id/--field-id 只在 --type custom 时使用')
    }
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    return { body: { ticketId, staffId: staff.id, type, customId, fieldId, value }, resolved: { staff: staff.resolved } }
  },

  async reminder(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    const comment = requiredValue(p.values, '--comment')
    // 纯参数校验（attachments JSON）前移（2026-12-10 复评 P3-1）。
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments')
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const body: Record<string, unknown> = { ticketId, staffId: staff.id, comment }
    if (attachments !== undefined) body.attachments = attachments
    return { body, resolved: { staff: staff.resolved } }
  },

  async followers(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    const follow = p.bools.has('--follow')
    const unfollow = p.bools.has('--unfollow')
    if (follow === unfollow) throw new ValueFlagError('--follow 与 --unfollow 二选一（关注还是取消关注）')
    const followersRaw = p.multi.get('--follower') ?? []
    if (followersRaw.length === 0) throw new ValueFlagError('--follower 至少给一个（关注人，可重复）')
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const followers: number[] = []
    const resolvedFollowers: Array<Record<string, unknown>> = []
    for (const f of followersRaw) {
      const r = await resolveRef(ctx, f, 'staff', '--follower')
      if ('exit' in r) return r
      followers.push(r.id)
      resolvedFollowers.push(r.resolved)
    }
    return {
      body: { ticketId, staffId: staff.id, optype: follow ? 0 : 1, followers },
      resolved: { staff: staff.resolved, followers: resolvedFollowers },
    }
  },

  async 'batch-modify'(p, ctx) {
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
    const customFields = parseJsonArray(requiredValue(p.values, '--custom-fields'), '--custom-fields', 20)
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    return { body: { ticketId, staffId: staff.id, customFields: customFields ?? [] }, resolved: { staff: staff.resolved } }
  },
}

// ─────────────────────────── 执行体 ───────────────────────────

function ticketFieldNotes(): Record<string, string> {
  return {
    data: '**normalize() 解包后**的载荷（不是原始响应体：data/result 等键被取走，message 外壳不保证透出）。'
      + '⚠️ 写端点的响应信封从未实测（envelope:null）：{code:200,message:"14500…"} 这类无载荷键的响应'
      + '会被宽松模式判为成功且 data 为 null —— 服务端把限流/错误塞进纯文本时本 CLI 可能显示成功。'
      + 'ok:true 只代表 HTTP 200 且解包成功，不代表工单状态符合预期；务必用只读接口复核',
    endpoint: '本次调用的接口 id',
    applied: '**实际发送**的请求体（鉴权参数除外）—— 与确认阶段 error.preview 同源',
    resolved: '名称参数的解析结果：input（输入）→ id，matched_by（命中字段：username/realname/nickname/id/name/name-leaf），'
      + 'synchronized_at（本地库 staff 表的水位；缺席 = 取不到）。'
      + '⚠️ 来自本地同步快照，id 可能已失效（离职/调组/删除）—— 必要时先 qiyu sync run 再重试',
    'resolved.staff': '托管/操作客服的解析结果',
    'resolved.assignee': '目标客服的解析结果（--assignee）',
    'resolved.group': '目标组的解析结果（--group）',
    'resolved.followers': '关注人的解析结果数组（--follower，可重复）',
    unverified_endpoint: '恒为 true：写端点的响应信封从未实测。成功/失败判定、data 语义、限流行为都只有文档依据',
    preview: '（仅在 needs_confirmation 错误里）**将要发送**的完整请求体 —— 确认前先看它',
  }
}

async function runTicket(s: SubSpec, argv: string[]): Promise<number> {
  const flags = [...GLOBAL_FLAGS, ...s.flags, YES, ...STORE_FLAGS]
  if (argv.includes('--help') || argv.includes('-h')) {
    const problem = helpArgsError(argv, flags, '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(TICKET_USAGE)
    return EXIT.OK
  }
  let parsed: ParsedValueFlags
  try {
    parsed = parseValueFlags(argv, flags, { command: `ticket ${s.sub}` })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(TICKET_USAGE)
      return EXIT.OK
    }
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  // 本地库**惰性打开**：builder 先做完纯参数校验，第一次名字解析才真正开库
  // （纯 id 调用零 DuckDB；参数错误必然先于「库打不开」的环境错误）。
  // 凭证上下文校验（profileFlagProblem）不在入口：有名字解析的 builder 在
  // resolveRef 入口校验（纯参数之后、开库之前），无名字解析的 builder 在
  // BUILDERS 之后兜底 —— 两处都在门禁与凭证读取之前，且参数错误恒排在最前。
  const ctx: Ctx = nameCtx({
    db: parsed.values.get('--db'), profile: parsed.values.get('--profile'), backend: parsed.values.get('--backend'),
  })

  // 发送出口的 endpoint 来源（2026-12-18 审计 P2）：外层 catch 调 `mapThrownToExit` 时
  // 必须带上 spec —— kb 写族的 failTagged 带 spec，错误信封有 `error.endpoint`；本族此前
  // 不带，同一协议两族两种信封，而 SKILL ⑤/errors.md 的复核第一步就是「按 error.endpoint
  // 选只读命令」。byId 之前（构造/解析阶段）抛的错仍拿不到 spec → 行为与现状一致。
  let sendSpec: EndpointSpec | undefined
  try {
    let built: Built | { exit: number }
    try {
      built = await BUILDERS[s.sub]!(parsed, ctx)
    } catch (e) {
      if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
      throw e
    }
    if ('exit' in built) return built.exit

    // 凭证上下文校验兜底（唯一实现点 `profileFlagProblem`）：当前 10 条 builder 的
    // 成功路径都经 staffOf → resolveRef 校验过（resolveRef 入口），走到这里 profileProblem
    // 必为 undefined —— 本兜底是为将来**不解析名字**的 builder 保留的防线（2026-12-10
    // 复评 P3-2：此前注释误称 create 无名字解析，实际它必须给 --staff）。校验幂等。
    const profileProblem = profileFlagProblem(parsed.values.get('--profile'))
    if (profileProblem !== undefined) return usageFail(profileProblem.message, profileProblem.hint)

    // 控制字符检查必须在门禁与发送之前：它保证 preview（净化前原文）与真实发送体一致。
    try {
      assertNoControlChars(built.body, '工单')
    } catch (e) {
      if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
      throw e
    }

    const spec = byId(s.endpoint)
    sendSpec = spec
    // 门禁的唯一实现点：未给 --yes 时这里抛 needsConfirmation —— body 已构造，但不发请求。
    try {
      assertConfirmed(spec, parsed.bools.has('--yes'))
    } catch (e) {
      const err = e as { needsConfirmation?: true; target?: string }
      if (err.needsConfirmation) {
        // 同一数字 id 的写命令在不同档位下 preview 与 target 完全相同、只有凭证不同——
        // 显式给了 --profile 时把它一并披露，人类确认的才是「哪个租户的哪个操作」。
        const profileInput = parsed.values.get('--profile')
        // 名字参数经本地快照解析时，人类批准的目标是「快照解析出的 id」。快照归属
        // 不可确认（库与凭证可能不同租户），这一事实必须出现在人类批准的那一刻——
        // 与读族共用同一句披露（ATTRIBUTION_LEGEND，不复制第二份）。
        // 判据用 `ctx.pathSource !== undefined`（与读族同源）：纯数字 id 走零开库快路径，
        // id 是用户自己给的、没有快照来源，不披露（把数字 id 说成「快照解析的」是说谎）。
        const resolutionNote = ctx.pathSource !== undefined
          ? '⚠️ preview 里的部分数字 id 由**本地同步快照**解析而来。' + ATTRIBUTION_LEGEND
          : undefined
        return fail({
          code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
          message: e instanceof Error ? e.message : String(e),
          hint: '这是不可逆的写操作。**必须由人类确认**后再执行 —— 不要自动追加 --yes。'
            + '请把 error.preview 里的操作内容、目标与凭证档位（error.profile，若出现）'
            + '复述给人类，得到许可后才可重试。'
            + '⚠️ error.profile 只在显式给了 --profile 时出现；未出现时档位由 QIYU_PROFILE/'
            + '默认档或环境凭证决定 —— 确认前先核对当前环境，避免把一处环境的操作发到另一租户。'
            + (resolutionNote !== undefined ? `${resolutionNote}\n` : '')
            + '⚠️ 确认后重跑同一命令时，名字参数会**重新解析**（本地库可能已同步变化，'
            + '解析出的 id 未必与 preview 相同）—— 必须先把名字换成 preview 里的数字 id '
            + '再重跑，确保发出的目标就是人类确认的那个。',
          confirmRequired: true, target: err.target ?? s.endpoint,
          preview: built.body,
          // 名字解析的完整结果（input/matched_by/synchronized_at）随 preview 一起给：
          // 人类要判断「这个 id 是谁、数据多旧」，只有裸数字不够。与成功路径的
          // meta.resolved 同一形状（ticketFieldNotes 的 resolved.* 图例同源）。
          ...(built.resolved !== undefined ? { resolved: built.resolved } : {}),
          ...(profileInput !== undefined ? { profile: profileInput } : {}),
        })
      }
      return mapThrownToExit(e, spec)
    }

    // `--profile` 必须传给凭证解析（与 store 侧同一选档，读族/`sync-run.ts` 同款先例）：
    // 只按 QIYU_PROFILE 选档会让 `--profile beta` 的凭证静默失效 —— 本地库按 beta 选、
    // 凭证按默认档取，两个来源指向不同租户。
    // ⚠️ `ctx.credOpts` 把库侧**读到的那份**配置交给凭证侧（`resolved.loaded`）——
    // 库路径与凭证必须出自同一份修订，否则两次读之间配置被改写会得到
    // 「A 的库 + B 的凭证」（CodeRabbit recheck26 major 的同族缺陷）。
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(),
      ctx.credOpts())
    if (!credOutcome.ok) {
      // 与 api call 同口径：错误出口也要带未实测标记（写端点信封从未实测）。
      return fail({ ...credOutcome.error, unverifiedEndpoint: { id: spec.id, verified: spec.verified === true } })
    }
    const r = await call(spec, built.body, { credentials: credOutcome.creds })
    // 厂商载荷包在 `data` 键下（与 `kb detail` / `api call` 的透传惯例一致）：图例以
    // `data` 为锚解释整块未实测载荷，shape 随接口变化、不逐字段承诺。
    return ok({ data: r.payload ?? null }, {
      field_notes: ticketFieldNotes(),
      endpoint: spec.id,
      applied: built.body,
      ...(built.resolved !== undefined ? { resolved: built.resolved } : {}),
      unverified_endpoint: true,
    })
  } catch (e) {
    return mapThrownToExit(e, sendSpec)
  } finally {
    if (ctx.session !== undefined) await ctx.session.close()
  }
}

export async function ticketCommand(argv: string[]): Promise<number> {
  setPretty(false) // 每条命令入口重置输出格式（同进程多次 run 不残留）。
  const [sub, ...rest] = argv
  if (sub === undefined) {
    // ⚠️ 可用子命令必须写进 message：usageFail 只把 message 打到 stderr，
    // hint 仅出现在 stdout 的 JSON 信封里（Agent 从 stderr 读到的是不完整信息）。
    return usageFail('用法：qiyu ticket <子命令> [参数]（`qiyu ticket --help` 查看全部）'
      + `\n可用子命令：${ALL_TICKET_SUBS.join('、')}`)
  }
  if (sub === '--help' || sub === '-h') {
    const problem = helpArgsError(rest, ALL_TICKET_SPECS.flatMap((sp) => sp.flags), '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(TICKET_GROUP_USAGE)
    return EXIT.OK
  }
  if (sub === '--pretty') {
    const problem = helpArgsError(rest, ALL_TICKET_SPECS.flatMap((sp) => sp.flags))
    if (problem !== undefined) return usageFail(`${problem}。--pretty 不接受额外参数`)
    const badPos = prettyPositionalProblem(rest, ALL_TICKET_SPECS)
    if (badPos !== undefined) return usageFail(badPos)
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(TICKET_GROUP_USAGE)
      return EXIT.OK
    }
    return usageFail(prettyAfterSubcommand('ticket'))
  }
  // 读族**单点分派**：组级声明（帮助/清单/前缀诊断）已在上面的合并声明里，这里只转发。
  if (READ_SUBS.has(sub)) return ticketReadCommand([sub, ...rest])
  const s = SUBSPECS.find((x) => x.sub === sub)
  if (s === undefined) {
    return usageFail(`未知子命令：${describeArgs([sub])}\n可用子命令：${ALL_TICKET_SUBS.join('、')}`,
      '`qiyu ticket --help` 查看完整用法')
  }
  return runTicket(s, rest)
}
