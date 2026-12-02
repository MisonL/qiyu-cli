// src/commands/ticket.ts —— 工单写命令族（G2b，设计稿 §9.4 的写侧宿主）。
//
// 10 条子命令与 registry 的 10 条 ticket 写端点一一对应（spec §3）。每条命令的固定流程：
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
  storeLocationOf, metadataTimeoutHint, dbTablesCommand, syncStatusCommand, syncRunCommand,
} from '../output.js'
import {
  GLOBAL_FLAGS, helpArgsError, REJECTED_FLAGS, STORE_FLAGS,
  prettyAfterSubcommand, prettyPositionalProblem,
} from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parseValueFlags, requireFlags, parsePositiveInt, ValueFlagError } from './value-flags.js'
import type { ParsedValueFlags } from './value-flags.js'
import { mapThrownToExit } from './api.js'
import { resolveCredentialsUsingFile, currentCredentialEnv } from './credentials-source.js'
import { openGuardedSession } from './db.js'
import type { SandboxSession } from '../query/sandbox.js'
import { resolveStaff, resolveGroups, requireBaseTables } from './name-resolve.js'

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

const TICKET_USAGE = `用法：qiyu ticket <子命令> [参数] [--yes]

工单写命令（10 条，逐一对应 registry 的 ticket 写端点）。每条都是一次 HTTP 写调用：
  ${SUBSPECS.map((s) => 'ticket ' + s.usage).join('\n  ')}

确认门禁：不给 --yes 时不发请求，返回 kind: "needs_confirmation"（退出码 4）+ preview
（将要发送的完整请求体）。这是不可逆操作 —— 把 preview 与目标复述给人类、得到许可后才加 --yes。
⚠️ 写端点的响应信封从未实测：ok:true 只代表 HTTP 200 且按宽松规则解包成功，不代表工单状态
符合预期；服务端把限流/错误塞进纯文本 message 时本 CLI 可能显示成功。务必用只读接口复核。

名称解析：--staff / --assignee / --group 接受数字 id 或名字（名字走本地库；重名返回
kind: "ambiguous" + 候选、拒绝发送）。⚠️ 本地库是同步快照，解析出的 id 可能已失效。

出错时 stdout 是 {"ok":false,"error":{code,kind,retryable,message,hint?,preview?}}；按 kind 分支。
退出码：0 成功 · 1 业务错误 · 2 用法错误 · 3 网络错误 · 4 需要确认
`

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

/** 非负整数（typeId 的 0 合法；其余 id 用 parsePositiveInt）。 */
function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new ValueFlagError(`${flag} 必须是非负整数 id（收到 ${describeArgs([raw])}）`)
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) throw new ValueFlagError(`${flag} 超出安全整数范围（收到 ${describeArgs([raw])}）`)
  return n
}

/**
 * 发送前拒绝**控制字符**（除了换行与制表符）。
 *
 * 为什么写族要额外严格：`fail()` 会把 preview 里的字符串净化成 `·`，而真正发送的是
 * **原文**（未净化）—— 若放行控制字符，人类在 preview 里看到的与实际发出的字节不同，
 * 「确认的内容就是发送的内容」就不成立。写进工单的文本也不该携带 C0/C1 控制字节。
 * 拒绝之后 preview 与发送体逐字节一致（对比测试见 tests/commands/ticket.test.ts）。
 */
function assertNoControlChars(body: Record<string, unknown>): void {
  const scan = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(v)) {
        throw new ValueFlagError(
          `${path} 含控制字符（U+0000-U+001F / U+007F-U+009F 中除换行与制表符外的字符）—— `
          + '写族拒绝发送：这类字节在确认预览里会被显示为 ·，与实际发送内容不一致，且不应写进工单',
        )
      }
      return
    }
    if (Array.isArray(v)) { v.forEach((x, i) => scan(x, `${path}[${i}]`)); return }
    if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) scan(x, `${path}.${k}`)
    }
  }
  scan(body, 'body')
}

function requiredValue(values: Map<string, string>, flag: string): string {
  const v = values.get(flag)
  if (v === undefined || v === '') throw new ValueFlagError(`${flag} 必填（这条子命令需要它）`)
  return v
}

/**
 * 名字解析上下文：本地库会话**惰性打开**（第一次名字解析时才开）。
 * 纯 id 调用全程零 DuckDB；更重要的是**校验顺序**：builder 里的纯参数校验
 * （必填/长度/闭集/二选一）都发生在任何名字解析之前 —— 参数错误必然先于
 * 「库打不开/缺表」这类环境错误（仓库既有裁决：参数错误排在环境错误之前）。
 */
interface Ctx {
  session: SandboxSession | undefined
  dbPath?: string
  profileFlag?: string
  backendFlag?: string
  /** 本地库水位（staff.synchronized_at，取一条）；解析结果里回显，点破快照可能过期。 */
  stamp?: string
  /** 惰性打开本地库；返回 undefined = 已就绪，否则是已渲染的退出码。 */
  ensureOpened: () => Promise<number | undefined>
}

/**
 * 把 `--staff`/`--assignee`/`--group` 的一个取值解析成数字 id。
 * 数字 → 直接作为 id（不查库）；非数字 → 复用 name-resolve 的判据（歧义**拒发**）。
 * 解析失败时直接写错误信封并返回退出码。
 */
async function resolveRef(
  ctx: Ctx, input: string, kind: 'staff' | 'group', flag: string,
): Promise<{ id: number; resolved: Record<string, unknown> } | { exit: number }> {
  if (/^\d+$/.test(input)) {
    try {
      return { id: parsePositiveInt(input, flag), resolved: { entity: kind, input, id: input, matched_by: ['id'], source: 'id' } }
    } catch (e) {
      if (e instanceof ValueFlagError) return { exit: usageFail(sanitizeControlChars(e.message)) }
      throw e
    }
  }
  const openErr = await ctx.ensureOpened()
  if (openErr !== undefined) return { exit: openErr }
  const session = ctx.session!
  const dbPath = ctx.dbPath!
  const opened = { dbPath, profileFlag: ctx.profileFlag, backendFlag: ctx.backendFlag }
  const loc = storeLocationOf(dbPath, ctx.profileFlag, ctx.backendFlag)
  const missing = await requireBaseTables(session, kind === 'group' ? ['staff_groups'] : ['staff'], opened)
  if (missing !== undefined) return { exit: missing }

  if (kind === 'staff') {
    const hits = await resolveStaff(session, input)
    if (hits.length === 0) {
      return { exit: usageFail(`${flag}：${describeArgs([input])} 在本地库里找不到对应客服`,
        '先 `' + syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag) + '` 同步，或用 `qiyu resolve --name` 查 id；也可直接传数字 id。'
        + '用 `' + syncStatusCommand(loc) + '` 看水位') }
    }
    if (hits.length > 1) {
      return { exit: fail({
        code: 'ambiguous', kind: 'ambiguous', retryable: false,
        message: `${flag}：${describeArgs([input])} 匹配到 ${hits.length} 个客服（realname/nickname 是展示名，重名正常）`,
        hint: '把 candidates 原样交给人类选定 —— **不要自行选择**（写错人会派错工单）。选定后改用数字 id 传参',
        candidates: hits.map((h) => ({ entity: 'staff', id: h.row.id, username: h.row.username,
          realname: h.row.realname, nickname: h.row.nickname, role: h.row.role, status: h.row.status, matched_by: h.fields })),
      }) }
    }
    const h = hits[0]!
    return { id: Number(h.row.id), resolved: { entity: 'staff', input, id: h.row.id,
      matched_by: h.fields, ...(ctx.stamp !== undefined ? { synchronized_at: ctx.stamp } : {}) } }
  }

  const groups = await resolveGroups(session, input)
  if (groups.length === 0) {
    return { exit: usageFail(`${flag}：${describeArgs([input])} 在本地库里找不到对应组`,
      '组名用完整 `/` 路径（如 上级/下级）；先 `' + syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag) + '` 同步。'
      + '用 `' + syncStatusCommand(loc) + '` 看水位') }
  }
  if (groups.length > 1) {
    return { exit: fail({
      code: 'ambiguous', kind: 'ambiguous', retryable: false,
      message: `${flag}：${describeArgs([input])} 匹配到 ${groups.length} 个组（裸叶子名可能跨父节点撞名）`,
      hint: '把候选的完整路径交给人类选定 —— 不要自行选择；选定后改用数字 id 或完整路径',
      candidates: groups.map((g) => ({ entity: 'group', id: g.ref.id, name: g.ref.name })),
    }) }
  }
  const g = groups[0]!
  return { id: Number(g.ref.id), resolved: { entity: 'group', input, id: g.ref.id,
    matched_by: [g.leaf ? 'name-leaf' : 'name'],
    ...(ctx.stamp !== undefined ? { synchronized_at: ctx.stamp } : {}) } }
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

/** 解析「二选一目标」（`--assignee`/`--group`），把结果写进 `out`，返回解析片段。 */
async function targetOf(
  p: ParsedValueFlags, ctx: Ctx, keys: { assignee: string; group: string }, out: Record<string, unknown>,
): Promise<{ resolved: Record<string, unknown> } | { exit: number }> {
  const assignee = p.values.get('--assignee')
  const group = p.values.get('--group')
  if ((assignee !== undefined) === (group !== undefined)) {
    throw new ValueFlagError('目标必须恰好给一个：--assignee（客服）或 --group（组）')
  }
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
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const body: Record<string, unknown> = { ticketId, staffId: staff.id }
    if (p.values.get('--comment') !== undefined) body.comment = p.values.get('--comment')
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments')
    if (attachments !== undefined) body.attachments = attachments
    return { body, resolved: { staff: staff.resolved } }
  },

  async reopen(p, ctx) {
    requiredValue(p.values, '--comment')
    const ticketId = parsePositiveInt(requiredValue(p.values, '--ticket-id'), '--ticket-id')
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
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const body: Record<string, unknown> = { ticketId, staffId: staff.id }
    if (p.values.get('--comment') !== undefined) body.comment = p.values.get('--comment')
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments')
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
    const staff = await staffOf(p, ctx)
    if ('exit' in staff) return staff
    const body: Record<string, unknown> = { ticketId, staffId: staff.id, comment }
    const attachments = parseJsonArray(p.values.get('--attachments'), '--attachments')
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
  let ctxOpenError: unknown = undefined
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
  const ctx: Ctx = {
    session: undefined,
    ensureOpened: async (): Promise<number | undefined> => {
      if (ctx.session !== undefined) return undefined
      let opened: Awaited<ReturnType<typeof openGuardedSession>>
      try {
        opened = await openGuardedSession({
          db: parsed.values.get('--db'), profile: parsed.values.get('--profile'), backend: parsed.values.get('--backend'),
        }, 'ticket-name-resolution', metadataTimeoutHint)
      } catch (e) {
        ctxOpenError = e
        return mapThrownToExit(e)
      }
      if ('exit' in opened) return opened.exit
      ctx.session = opened.session
      ctx.dbPath = opened.dbPath
      ctx.profileFlag = opened.profileFlag
      ctx.backendFlag = opened.backendFlag
      // 水位是**声明**而不是保证：拿不到就缺席，不伪造时间（与 hint 里的「快照可能过期」一致）。
      try {
        const r = await opened.session.run('SELECT "synchronized_at" FROM "staff" LIMIT 1', {})
        const v = (r.rows[0] as Record<string, unknown> | undefined)?.synchronized_at
        if (typeof v === 'string' && v !== '') ctx.stamp = v
      } catch { /* 缺表/异常：水位缺席，解析仍可用 */ }
      return undefined
    },
  }

  try {
    let built: Built | { exit: number }
    try {
      built = await BUILDERS[s.sub]!(parsed, ctx)
    } catch (e) {
      if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
      throw e
    }
    if ('exit' in built) return built.exit

    // 控制字符检查必须在门禁与发送之前：它保证 preview（净化前原文）与真实发送体一致。
    try {
      assertNoControlChars(built.body)
    } catch (e) {
      if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
      throw e
    }

    const spec = byId(s.endpoint)
    // 门禁的唯一实现点：未给 --yes 时这里抛 needsConfirmation —— body 已构造，但不发请求。
    try {
      assertConfirmed(spec, parsed.bools.has('--yes'))
    } catch (e) {
      const err = e as { needsConfirmation?: true; target?: string }
      if (err.needsConfirmation) {
        return fail({
          code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
          message: e instanceof Error ? e.message : String(e),
          hint: '这是不可逆的写操作。**必须由人类确认**后再执行 —— 不要自动追加 --yes。'
            + '请把 error.preview 里的操作内容与目标复述给人类，得到许可后才可重试。'
            + '⚠️ 确认后重跑同一命令时，名字参数会**重新解析**（本地库可能已同步变化，'
            + '解析出的 id 未必与 preview 相同）—— 最稳的做法是确认后把名字换成 '
            + 'preview 里的数字 id 再重跑。',
          confirmRequired: true, target: err.target ?? s.endpoint,
          preview: built.body,
        })
      }
      return mapThrownToExit(e, spec)
    }

    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv())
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
    return mapThrownToExit(e)
  } finally {
    if (ctx.session !== undefined) await ctx.session.close()
  }
}

export async function ticketCommand(argv: string[]): Promise<number> {
  setPretty(false) // 每条命令入口重置输出格式（同进程多次 run 不残留）。
  const [sub, ...rest] = argv
  if (sub === undefined) {
    return usageFail('用法：qiyu ticket <子命令> [参数]（`qiyu ticket --help` 查看全部）',
      `可用子命令：${SUBSPECS.map((s) => s.sub).join('、')}`)
  }
  if (sub === '--help' || sub === '-h') {
    const problem = helpArgsError(rest, TICKET_SPECS.flatMap((sp) => sp.flags), '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(TICKET_USAGE)
    return EXIT.OK
  }
  if (sub === '--pretty') {
    const problem = helpArgsError(rest, TICKET_SPECS.flatMap((sp) => sp.flags))
    if (problem !== undefined) return usageFail(`${problem}。--pretty 不接受额外参数`)
    const badPos = prettyPositionalProblem(rest, TICKET_SPECS)
    if (badPos !== undefined) return usageFail(badPos)
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(TICKET_USAGE)
      return EXIT.OK
    }
    return usageFail(prettyAfterSubcommand('ticket'))
  }
  const s = SUBSPECS.find((x) => x.sub === sub)
  if (s === undefined) {
    return usageFail(`未知子命令：${describeArgs([sub])}\n可用子命令：${SUBSPECS.map((x) => x.sub).join('、')}`,
      '`qiyu ticket --help` 查看完整用法')
  }
  return runTicket(s, rest)
}
