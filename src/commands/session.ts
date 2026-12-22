// src/commands/session.ts —— 会话实时读命令族（design 2026-12-10 v4）。
//
// 7 条只读命令：get/messages/live/queue/categories/template/evaluation。
// 唯一横切语义：PII 默认脱敏（§4.1）+ 错误文本零回显（§4.2）。
//
// 红线：不发真实请求（测试期 fetch 桩）；不 import store/sync（零开库，queue 按名
// 解析只经 name-resolve-ctx 的守卫）；`src/query/mask.ts` 是纯函数例外；本族无 --yes。
import { byId } from '../core/registry/index.js'
import type { EndpointSpec } from '../core/registry/index.js'
import { call } from '../core/http.js'
import type { CallResult } from '../core/http.js'
import type { QiyuError } from '../core/errors.js'
import { nonEmptyValue } from '../core/config.js'
import { ok, fail, usageFail, sanitizeControlChars, setPretty, EXIT } from '../output.js'
import {
  GLOBAL_FLAGS, STORE_FLAGS, helpArgsError, prettyAfterSubcommand, REJECTED_FLAGS,
} from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parsePositiveInt, ValueFlagError } from './value-flags.js'
import { resolveCredentialsUsingFile, currentCredentialEnv, profileFlagProblem } from './credentials-source.js'
import { type Ctx, nameCtx, resolveRef } from './name-resolve-ctx.js'
import { maskValue, maskPhoneLike, FULL, NO_MASK_WARNING } from '../query/mask.js'
import { captureFailures, replayCapturedFailure } from '../output.js'
// 归属披露句子单一来源（ticket-read.ts 导出）：复制第二份必然漂移（2026-12-10 评审）。
import { ATTRIBUTION_LEGEND, ATTRIBUTION_WARNING } from './ticket-read.js'

/** 用法错误（退出码 2）：文案自构，**任何未知 token 都不回显**（v4 §4.2）。 */
class SessionArgError extends Error {}

type SessionRule = 'phone' | 'id' | 'email' | 'ip' | 'full' | 'raw'

interface SessionEndpointSpec {
  endpoint: string
  flags: FlagSpec[]
  positionals: number
  container: 'object' | 'array'
  fieldNotes: () => Record<string, string>
  mask: Record<string, SessionRule>
  nested: Record<string, Record<string, SessionRule>>
  /** 嵌套数组裁行键集（与 nested 同父键）：行内未登记键走 mask_warnings。 */
  nestedRowKnown: Record<string, ReadonlySet<string>>
  knownKeys: ReadonlySet<string>
  /** `--no-mask` 时调用方要求原值（含 applied 里的 session_id）——默认才打码。 */
  appliedOf: (body: Record<string, unknown>, opts: { noMask: boolean }) => Record<string, unknown>
}

const GET_SPEC: CommandSpec = {
  path: ['session', 'get'],
  flags: [...GLOBAL_FLAGS, { name: '--profile', kind: 'value' }, { name: '--no-mask', kind: 'bool' }],
  positionals: [{ name: 'session-id', domain: 'open' }],
  // `--db`/`--backend` 是已知 flag 但叶级拒绝（rejected 机制与 ticket 族一致）。
  rejected: ['--db', '--backend'],
}
const TEMPLATE_SPEC: CommandSpec = {
  path: ['session', 'template'],
  flags: [...GLOBAL_FLAGS, { name: '--profile', kind: 'value' }, { name: '--no-mask', kind: 'bool' }],
  positionals: [{ name: 'session-id', domain: 'open' }],
  rejected: ['--db', '--backend'],
}
const MESSAGES_SPEC: CommandSpec = {
  path: ['session', 'messages'],
  flags: [...GLOBAL_FLAGS, { name: '--profile', kind: 'value' }, { name: '--no-mask', kind: 'bool' },
    { name: '--mtypes', kind: 'value' }],
  positionals: [{ name: 'session-id', domain: 'open' }],
  rejected: ['--db', '--backend'],
}

const LIVE_SPEC: CommandSpec = {
  path: ['session', 'live'],
  flags: [...GLOBAL_FLAGS, { name: '--profile', kind: 'value' }, { name: '--no-mask', kind: 'bool' }],
  positionals: [],
  rejected: ['--db', '--backend'],
}
const CATEGORIES_SPEC: CommandSpec = {
  path: ['session', 'categories'],
  flags: [...GLOBAL_FLAGS, { name: '--profile', kind: 'value' }, { name: '--no-mask', kind: 'bool' }],
  positionals: [],
  rejected: ['--db', '--backend'],
}

const QUEUE_SPEC: CommandSpec = {
  path: ['session', 'queue'],
  flags: [...GLOBAL_FLAGS, { name: '--profile', kind: 'value' }, { name: '--no-mask', kind: 'bool' },
    { name: '--db', kind: 'value' }, { name: '--backend', kind: 'value' }],
  positionals: [{ name: 'group', domain: 'open' }],
  // queue 是本族唯一接受 --db/--backend 的命令（组名解析要开本地库）；
  // 数字 id 路径零开库、这两个 flag 无效——帮助与图例点破（v4 §3）。
  rejected: [],
}

const EVALUATION_SPEC: CommandSpec = {
  path: ['session', 'evaluation'],
  flags: [...GLOBAL_FLAGS, { name: '--profile', kind: 'value' }, { name: '--no-mask', kind: 'bool' },
    { name: '--from-type', kind: 'value' }],
  positionals: [],
  rejected: ['--db', '--backend'],
}

export const SESSION_SPECS: CommandSpec[] = [
  GET_SPEC, TEMPLATE_SPEC, MESSAGES_SPEC, LIVE_SPEC, CATEGORIES_SPEC, QUEUE_SPEC, EVALUATION_SPEC,
]


const GET_FLAGS = GET_SPEC.flags

/** `get` 的键→规则映射（`key-sets.md` 的样本键集；未在表中的键原样透出并 warning）。 */
const GET_MASK: Record<string, SessionRule> = {
  userPhone: 'phone',
  id: 'id', relatedId: 'id', humanTransferSessionId: 'id', userId: 'id',
  userEmail: 'email', fromIp: 'ip',
  userName: 'full', userAddress: 'full', userCrmInfo: 'full', userIpCity: 'full',
  landPage: 'full', fromPage: 'full', fromTitle: 'full', description: 'full',
  searchKey: 'full', evaluationRemark: 'full', transferRemarks: 'full',
  foreignId: 'full', agentSensitiveWords: 'full', customerSensitiveWords: 'full',
}
/** 嵌套键：数组父路径 → 叶子键 → 规则（叶子名只在该父路径下生效）。 */
const GET_NESTED: Record<string, Record<string, SessionRule>> = { customFiled: { value: 'full' } }
/** customFiled 行的键集（证据 key-sets.md §export.session.one：31 项样本的 10 键）——
 *  该分支不经过通用未登记键守卫，行内新键在此补告警（厂商最可能扩 PII 的面）。 */
const CUSTOM_FIELD_ROW_KNOWN = new Set([
  'assignType', 'description', 'fieldId', 'id', 'name', 'required', 'status', 'type', 'value', 'valueEditable',
])

/** 已知键集（97 键人工会话 ∪ 89 键机器人会话的超集；只含键名、无值）。 */
const GET_KNOWN = new Set([
  'agentReplied', 'agentRetractedMessageCount', 'agentSensitiveWords', 'agentSentForm', 'alarmTimes',
  'assistStaffIdList', 'avgRespDuration', 'beginer', 'category', 'categoryDetail', 'categoryId',
  'clientFirstMessageTime', 'closeReason', 'createTime', 'customFiled', 'customerSensitiveWords',
  'description', 'endTime', 'ender', 'evaluation', 'evaluationAlarm', 'evaluationRemark',
  'evaluationType', 'firstReplyCost', 'firstResponseTimeout', 'foreignId', 'fromGroup',
  'fromGroupId', 'fromHumanTransfer', 'fromIp', 'fromPage', 'fromStaff', 'fromSubType',
  'fromTitle', 'fromType', 'humanTransferSessionId', 'id', 'inQueueTime', 'interaction',
  'invitationSession', 'isEvaluationInvited', 'isRobotHosting', 'isRobotHostingAlertTriggered',
  'isValid', 'landPage', 'level1Category', 'llmConsumptionCount', 'multipleVisitAlarm',
  'noneOneOffSessionIdList', 'oneOff', 'originPlatform', 'overflowCondition', 'overflowFrom',
  'overflowRuleName', 'queueDuration', 'relatedId', 'relatedType', 'responseTimeout',
  'robotHosting', 'robotHostingAlertTriggered', 'robotHostingDuration', 'roundNumber', 'sType',
  'satisfyMsgCount', 'searchKey', 'sessionDuration', 'sessionTimeout', 'staffAccount',
  'staffFirstReplyTime', 'staffId', 'staffInvitedEvaluateTime', 'staffMessageCount',
  'staffName', 'staffReceptionDuration', 'startReason', 'startTime', 'status',
  'stickDuration', 'transferFromGroup', 'transferFromStaffName', 'transferRemarks',
  'transferType', 'treatedTime', 'unsatisfyMsgCount', 'userAddress', 'userCrmInfo',
  'userId', 'userIpCity', 'userJoinEvaluateTime', 'userMessageCount', 'userName',
  'userPhone', 'userResolvedStatus', 'userTags', 'vipLevel', 'visitRange', 'visitTimes',
  'worksheetIds', 'level2Category', 'level3Category', 'level4Category',
])

const VOID_NOTES: Record<string, string> = {}
const GET_ENDPOINT: SessionEndpointSpec = {
  endpoint: 'export.session.one', flags: GET_FLAGS, positionals: 1, container: 'object',
  fieldNotes: sessionGetFieldNotes, mask: GET_MASK, nested: GET_NESTED,
  nestedRowKnown: { customFiled: CUSTOM_FIELD_ROW_KNOWN }, knownKeys: GET_KNOWN,
  appliedOf: (body, { noMask }) => ({
    session_id: noMask ? String(body.sessionId) : maskPhoneLike(String(body.sessionId)),
  }),
}

/**
 * 开放槽解析器（本族唯一实现点）：不复用 `parseValueFlags`——它的报错会把取值
 * 经 `describeArgs` 回显，与本族错误零回显冲突（v4 §3）。
 * 错误一律只点名**预定义参数名/槽位名**，不回显任何未知 token。
 *
 * 校验按**语义分组**而不是按字符集合一刀切（2026-12-10 评审 P1）：`--db` 是本地
 * 路径，必须允许空格；session-id / --from-type / --profile / --backend 是标识或
 * 开放取值，禁一切空白（含 NBSP/U+3000 等 Unicode 空白——此前手写字符类只盖了
 * ASCII 空白，`"1… "` 能通过校验且号码形态失配后**原样**进 applied）；
 * queue 的组名是租户数据，允许内部空格但纯空白与 C0/C1 控制字符拒发。
 */
// \s 覆盖 Unicode 空白（NBSP/U+3000/U+2028…）；C0/DEL/C1 之外再补 Cf 格式字符
// （U+00AD 软连字符、U+200B–U+200F 零宽系、U+202A–U+202E 方向控制、U+2060–U+2064、BOM）——
// 这些不可见字符能让「带尾巴的号码」通过肉眼核对又让形态匹配失配（2026-12-10 评审）。
const UNICODE_WS_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/
const CONTROL_ONLY = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/

export function parseSessionArgv(
  argv: string[],
  spec: {
    flags: readonly FlagSpec[]; rejected?: readonly string[]; positionals: number
    command: string
    /** 位置参数的语义（决定空白规则）：缺省按 session-id 严格处理。 */
    positionalsKind?: 'session-id' | 'group'
  },
): { values: Map<string, string>; bools: Set<string>; positionals: string[] } {
  const known = new Map(spec.flags.map((f) => [f.name, f]))
  const values = new Map<string, string>()
  const bools = new Set<string>()
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a.startsWith('-')) {
      if (!known.has(a)) {
        // 已知但叶级拒绝的 flag（如 --db/--backend）可点名；真正未知 token 不回显。
        if (spec.rejected?.includes(a)) throw new SessionArgError(`${a} 在本命令不适用（不打开本地库）`)
        throw new SessionArgError('存在无法识别的参数（不回显）；本命令可用参数见 --help')
      }
      const f = known.get(a)!
      if (f.kind === 'bool') { bools.add(a); continue }
      if (values.has(a)) throw new SessionArgError(`${a} 只能出现一次`)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) {
        throw new SessionArgError(`${a} 缺少取值（取值不能以 - 开头）`)
      }
      values.set(a, next)
      i++
      continue
    }
    positionals.push(a)
  }
  const positionalsSeen = positionals.length
  if (positionals.length > spec.positionals) {
    throw new SessionArgError(`多出 ${positionals.length - spec.positionals} 个位置参数（不回显）；本命令用法见 --help`)
  }
  // 缺位置参数的校验在 help 之后：调用方先查 bools 再决定是否抛；
  // 这里只记录数量，由调用方在确认非 help 请求后显式校验（v4 §4.4 顺序）。
  void positionalsSeen
  // 叶级拒绝只走 spec.rejected（上面 unknown-token 分支点名）；
  // 此处不得按「flag 已知」硬判——queue 合法接受 --db/--backend 做组名解析。
  // 校验错误一律不回显取值：仅预定义参数名/槽位名出现。
  for (const [k, v] of values) {
    if (k === '--db') {
      // 本地路径：允许空格（含 U+3000 之外的一切可打印字符）；控制字符判坏值。
      if (v === '') throw new SessionArgError('--db 不能为空（不回显取值）')
      if (CONTROL_ONLY.test(v)) throw new SessionArgError('--db 含控制或不可见格式字符（不回显取值）')
      continue
    }
    if (v === '' || UNICODE_WS_OR_CONTROL.test(v)) {
      throw new SessionArgError(`${k} 含空白、控制或不可见格式字符（不回显取值）`)
    }
    if (k === '--profile' && v.length > 128) throw new SessionArgError(`${k} 过长`)
    // --from-type 是开放取值（服务端不校验未知值），长度上限必须硬卡；
    // 取值一律不回显（v4 §4.2 规则 1）。
    if (k === '--from-type' && v.length > 32) {
      throw new SessionArgError(`${k} 长度不得超过 32（不回显取值）`)
    }
  }
  for (const p of positionals) {
    if (spec.positionalsKind === 'group') {
      // 组名是租户数据：内部空格合法；纯空白与 C0/C1 不是任何真实组名。
      if (p.trim() === '') throw new SessionArgError('组名不能为空白（不回显取值）')
      if (CONTROL_ONLY.test(p)) throw new SessionArgError('组名含控制或不可见格式字符（不回显取值）')
      continue
    }
    if (p === '' || UNICODE_WS_OR_CONTROL.test(p)) {
      throw new SessionArgError(`${spec.command} 的 session-id 含空白、控制或不可见格式字符（不回显取值）`)
    }
    if (p.length > 128) throw new SessionArgError('session-id 长度不得超过 128')
  }
  return { values, bools, positionals }
}

/** 错误文本零回显（v4 §4.2 规则 3/4）：可信 kind 分类 → 固定文案；其余共用中性句。 */
export function sessionErrorText(err: QiyuError): { message: string; hint?: string } {
  const safeCode = /^\d{1,5}$/.test(String(err.code)) ? String(err.code) : 'unknown'
  switch (err.kind) {
    case 'rate_limit': return { message: '上游限流，请按 retry_after 退避后重试（响应正文不回显）' }
    case 'auth': case 'bad_time': case 'auth_missing':
      return { message: '凭证或签名校验失败（响应正文不回显）, 检查凭证档位或系统时间' }
    case 'network': return { message: '上游请求失败（响应正文不回显），可退避重试' }
    case 'route_not_found': return { message: '接口路由不可用（响应正文不回显）' }
    case 'param':
      return { message: '上游参数/处理失败（正文不回显）' }
    // internal/unknown/usage 等不可信分类 → 共用中性句（§4.2 规则 3：畸形正文与未知
    // 业务错在这一层不可区分；usage 也不在规则 3 的可信 kind 清单里）。
    case 'internal':
    default: return { message: '上游返回未分类失败（原始正文不回显；诊断用 `api call`）' }
  }
}

/**
 * 本地存储链（queue 组名解析的开库捕获链）的固定分类文案（§4.2 规则 2 v4）。
 *
 * 名单与文案的**唯一实现点**：重渲不再经过 sessionErrorText（那是上游口径），
 * 也不再维护第二份 allow-list（scoped 复评 N3：同一名单两处写必然漏一处）。
 * `code` 是本地代码常量（非厂商字段），重渲时原样保留，不走上游码白名单。
 *
 * `platform` 可注入仅为**可测性**：win32 分支若只靠平台守卫，非 Windows 环境下永远
 * 执行不到（2026-12-15 评审）；生产调用点一律走缺省。
 */
export function storeChainErrorText(kind: string, platform: string = process.platform): { message: string; hint?: string } {
  switch (kind) {
    case 'store_not_initialized':
      return {
        message: '存储后端不可用（可能尚未初始化；路径与底层正文不回显）',
        hint: '确认库文件位置与状态：运行 `qiyu store status`（同一 --db/档位）；'
          + '需要新建库时用 `qiyu store init`（同样带上本次 --db/档位；保留已有文件），再 `qiyu sync run` 同步',
      }
    case 'store_locked':
      return {
        message: '本地库被其他进程占用（路径与底层正文不回显），可稍后重试',
        hint: '读者会按 readOnlyRetryMs（默认 30000 毫秒，可经配置调大）退避重试；'
          + '若持续，确认没有其他同步/查询进程正在写同一库，或把 --db 指向其他数据库文件',
      }
    case 'config_insecure':
      // 成因有六种（file/dir/acl/acl-unchecked/unreadable/dir-unreadable），其中
      // unreadable 系与「过宽」**方向相反**，且 Windows 上修法不是 chmod —— 文案
      // 必须平台化并同时覆盖两个方向（scoped 复评第四轮 P2；core/config.ts:265
      // 的 insecureConfigError 是带路径的完整版，这里只能给路径无关的执行口径）。
      return {
        message: '配置文件权限配置不安全（位置与底层正文不回显），重试无用',
        hint: platform === 'win32'
          ? '这是配置文件或其目录的权限/ACL 问题：用 icacls 查看并收紧到仅当前用户可读写，'
            + '或对读取被拒的情形恢复继承 ACL 后重试'
          : '这是配置文件或其目录的权限问题：把配置文件收紧到仅本人可读（chmod 600，目录建议 700）；'
            + '若错误是「无读取权限」（与过宽方向相反），需为本用户添加读取权限后重试',
      }
    default:
      // 打开失败也可能来自远端后端（postgres/mysql 连接类失败会落到这里），
      // 不能一律假定「本地库文件」（scoped 复评第四轮 P3）。
      return {
        message: '存储后端不可访问（连接信息与底层正文不回显）',
        hint: '运行 `qiyu store status` 查看后端与库位置；postgres/mysql 另查网络连通与数据库服务状态；'
          + '本地库文件损坏时可用 `qiyu store init`（同样带本次 --db/档位）指向新文件重建并重新同步',
      }
  }
}

/** 把任意抛出的错误收敛成固定文案的错误信封，保留 code 白名单/kind/retryable/retry_after。 */
function failSessionError(e: unknown): number {
  const err = e as Partial<QiyuError>
  const t = sessionErrorText(err as QiyuError)
  const code = /^\d{1,5}$/.test(String(err.code)) ? String(err.code) : 'unknown'
  const kind = err.kind ?? 'unknown'
  return fail({
    code, kind, retryable: err.retryable ?? false,
    message: t.message,
    ...(t.hint !== undefined ? { hint: t.hint } : {}),
    ...(err.retryAfter ? { retryAfter: err.retryAfter } : {}),
  })
}

/** 成功/空载荷统一出口（v4 §4.3）：notFound 一律 data:null；错型 → internal。 */
function sessionExit(r: CallResult, spec: SessionEndpointSpec, noMask: boolean, applied: Record<string, unknown>,
                    extraMeta: Record<string, unknown> = {}): number {
  const { warnings: extraWarnings, ...restMeta } = extraMeta as { warnings?: string[] }
  if (r.notFound) {
    // 空载荷不等于「没有适用警告」：--no-mask 的关闭告警与调用方的披露句
    // （如 queue 的归属披露）在 data:null 时同样适用于这次调用。
    const nfWarnings = [...(extraWarnings ?? []), ...(noMask ? [NO_MASK_WARNING] : [])]
    return ok(null, {
      endpoint: spec.endpoint, field_notes: spec.fieldNotes(), applied,
      masked: !noMask, masked_columns: [], mask_warnings: [],
      ...(nfWarnings.length > 0 ? { warnings: nfWarnings } : {}),
      warning: '接口返回成功但无数据', not_found: true, ...restMeta,
    })
  }
  const p = r.payload
  const containerOk = spec.container === 'array'
    ? Array.isArray(p) && p.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))
    : p !== null && typeof p === 'object' && !Array.isArray(p)
  if (!containerOk) return failSessionError(Object.assign(new Error(), {
    code: 'internal', kind: 'internal', retryable: false,
  }))
  if (noMask) {
    return ok(p, {
      endpoint: spec.endpoint, field_notes: spec.fieldNotes(), applied,
      masked: false, masked_columns: [], mask_warnings: [],
      warnings: [...(extraWarnings ?? []), NO_MASK_WARNING], ...restMeta,
    })
  }
  const maskedColumns: string[] = []
  const maskWarnings: string[] = []
  const addCol = (path: string) => {
    if (!maskedColumns.includes(path)) maskedColumns.push(path)
  }
  const applyRule = (v: unknown, rule: SessionRule): unknown => {
    if (rule === 'raw' || v === null || v === undefined) return v
    if (rule === 'id') {
      return typeof v === 'string' || typeof v === 'number' ? maskPhoneLike(v) : FULL
    }
    if (Array.isArray(v)) return v.map((x) => applyRule(x, rule))
    if (typeof v === 'string') return maskValue(v, rule as 'phone' | 'email' | 'ip' | 'full')
    // full/phone/email/ip 的非常规载体（数值/对象）：整值遮盖。
    // 此前这里走 maskPhoneLike —— 非号码形态原样返回，等于默认脱敏开了个洞
    // （customFiled[].value=123456 会原样透出）。ID 规则在上面单独分支，不受影响。
    return FULL
  }
  const transform = (value: unknown, prefix = ''): unknown => {
    if (Array.isArray(value)) return value.map((row) => transform(row, `${prefix}[]`))
    if (value === null || typeof value !== 'object') return value
    const o = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(o)) {
      const path = prefix === '' ? k : `${prefix}.${k}`
      if (!Object.prototype.hasOwnProperty.call(spec.mask, k)
          && !Object.prototype.hasOwnProperty.call(spec.nested, k)
          && !spec.knownKeys.has(k) && !maskWarnings.some((w) => w.includes(` ${k}（`))) {
        maskWarnings.push(`响应出现未登记键 ${k}（未脱敏，可能含 PII）`)
      }
      const rule = spec.mask[k]
      if (rule !== undefined) {
        const masked = applyRule(v, rule)
        // 值相等比较而不是引用比较：数组规则 map 后必然产生新引用，
        // 用 !== 会把「规则命中但值没变」（如空敏感词数组）误计进 masked_columns。
        if (JSON.stringify(masked) !== JSON.stringify(v)) addCol(Array.isArray(v) ? `${path}[]` : path)
        out[k] = masked
        continue
      }
      if (Object.prototype.hasOwnProperty.call(spec.nested, k) && Array.isArray(v)) {
        // 未登记行键集 → 全告警（安全默认）；取键同样走 hasOwn（防原型链）
        const rowKnown = Object.prototype.hasOwnProperty.call(spec.nestedRowKnown, k)
          ? spec.nestedRowKnown[k]! : new Set<string>()
        out[k] = v.map((item) => {
          // 声明的行容器是对象；标量/null/数组行无法按键脱敏，也不能静默透出
          // （与未登记键同口径：说出来，而不是假装脱敏过）。
          if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            const warn = `响应出现未登记的 ${k}[] 行形态（未脱敏，可能含 PII）`
            if (!maskWarnings.includes(warn)) maskWarnings.push(warn)
            return item
          }
          const row = item as Record<string, unknown>
          for (const rk of Object.keys(row)) {
            if (!rowKnown.has(rk) && !maskWarnings.some((w) => w.includes(` ${rk}（`))) {
              maskWarnings.push(`响应出现未登记键 ${rk}（未脱敏，可能含 PII）`)
            }
          }
          const next = { ...row }
          for (const [nk, rule] of Object.entries(spec.nested[k] ?? {})) {
            if (Object.prototype.hasOwnProperty.call(row, nk)) {
              const masked = applyRule(row[nk], rule)
              // 与顶层判据同源：值相等而不是引用（数组 map 必产生新引用）。
              if (JSON.stringify(masked) !== JSON.stringify(row[nk])) addCol(`${k}[].${nk}`)
              next[nk] = masked
            }
          }
          return next
        })
        continue
      }
      out[k] = transform(v, path)
    }
    return out
  }
  return ok(transform(p), {
    endpoint: spec.endpoint, field_notes: spec.fieldNotes(), applied,
    masked: true, masked_columns: maskedColumns, mask_warnings: maskWarnings,
    ...(extraWarnings !== undefined && extraWarnings.length > 0 ? { warnings: extraWarnings } : {}),
    ...restMeta,
  })
}

/** messages 行键集（key-sets.md 的 18 键；值合成）。 */
const MSG_KNOWN = new Set([
  'autoReply', 'clickType', 'escrowAccount', 'evaluation', 'from', 'id', 'isRichMedia',
  'mType', 'matchKnowledgeId', 'matchType', 'msg', 'sessionId', 'staffId', 'staffName',
  'status', 'time', 'userId', 'userName',
])
// ⚠️ userId 与 get 的 GET_MASK 同口径（2026-12-15 评审）：同名字段两种策略是隐性
// 旁路——get 打码的号码形态 userId，在 messages 上原样透出。msg 正文不脱敏是本命令
// 的声明语义，不构成对 userId 的豁免。
const MSG_MASK: Record<string, SessionRule> = { sessionId: 'id', userId: 'id', userName: 'full' }
const MESSAGES_APPLIED = (body: Record<string, unknown>, { noMask }: { noMask: boolean }): Record<string, unknown> => ({
  session_id: noMask ? String(body.sessionId) : maskPhoneLike(String(body.sessionId)),
  mtypes: body.mTypes,
})
const MESSAGES_ENDPOINT: SessionEndpointSpec = {
  endpoint: 'export.session.one.message', flags: MESSAGES_SPEC.flags, positionals: 1,
  container: 'array', fieldNotes: () => ({
    sessionId: '会话 id（数值）；号码形态打码、否则原样（非常规载体整值遮盖）',
    userId: '客户内部 id，号码形态打码、否则原样（非常规载体整值遮盖），与 get 同口径',
    userName: '客户姓名，整值脱敏（--no-mask 时原样）',
    msg: '消息正文，默认不脱敏（本命令的存在意义），可能携带客户 PII',
    mType: '消息类型（枚举语义未文档化，原样透传）',
    time: '消息时间，数值形态（单位以响应为准，本命令不承诺单位）',
    staffName: '客服姓名（员工名不是客户 PII，不脱敏）',
    matchKnowledgeId: '命中的知识库条目 id（机器人侧），原样',
    isRichMedia: '是否富媒体消息标志（枚举语义未文档化），原样',
    masked_columns: '实际被改写的键路径列表，行级路径形如 [].sessionId',
    mask_warnings: '响应出现未登记的键时在此告警（该键未脱敏）',
    applied: '已发请求参数回显；session_id 默认按号码形态打码（--no-mask 时为原值），打码时不能反推完整输入',
  }),
  mask: MSG_MASK, nested: {}, nestedRowKnown: {}, knownKeys: MSG_KNOWN, appliedOf: MESSAGES_APPLIED,
}

/** `--mtypes` 形态校验（spec §4.4：逗号分隔 1–3 位整数，总长 ≤128；错误不回显取值）。 */
function validateMtypes(raw: string): void {
  if (!/^\d{1,3}(,\d{1,3})*$/.test(raw) || raw.length > 128) {
    throw new SessionArgError('--mtypes 形态不符合要求：逗号分隔的 1–3 位整数，总长 ≤128（不回显取值）')
  }
}

async function sessionMessages(argv: string[]): Promise<number> {
  const spec = MESSAGES_SPEC
  let parsed: ReturnType<typeof parseSessionArgv>
  try {
    parsed = parseSessionArgv(argv, {
      flags: spec.flags, rejected: spec.rejected, positionals: 1, command: 'messages',
    })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write('用法：qiyu session messages <session-id> [--mtypes <csv>] [--profile <档>] [--no-mask]\n'
        + '默认 mTypes=1,2,3,4,5,6,7,8；只读；不打开本地库；--db/--backend 不适用。\n')
      return EXIT.OK
    }
    if (parsed.positionals.length < 1) {
      throw new SessionArgError('messages 缺少位置参数（不回显）；本命令用法见 --help')
    }
    if (parsed.bools.has('--pretty')) setPretty(true)
    const rawMtypes = parsed.values.get('--mtypes')
    if (rawMtypes !== undefined) validateMtypes(rawMtypes)
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const profile = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profile)
  if (profileProblem !== undefined) return usageFail(profileProblem.message, profileProblem.hint)
  const sessionId = parsed.positionals[0]!
  const body: Record<string, unknown> = {
    sessionId, mTypes: parsed.values.get('--mtypes') ?? '1,2,3,4,5,6,7,8',
  }
  try {
    const endpoint = byId(MESSAGES_ENDPOINT.endpoint)
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), { profile })
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    return sessionExit(r, MESSAGES_ENDPOINT, parsed.bools.has('--no-mask'),
      MESSAGES_ENDPOINT.appliedOf(body, { noMask: parsed.bools.has('--no-mask') }), { warnings: BODY_RISK_WARNING() })
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    return failSessionError(e)
  }
}

/** messages 的恒含正文警告（默认与 --no-mask 都在；与 NO_MASK_WARNING 叠加）。 */
function BODY_RISK_WARNING(): string[] {
  return ['响应含会话正文（未脱敏），可能携带客户 PII']
}

export function sessionGetFieldNotes(): Record<string, string> {
  return {
    customFiled: 'customFiled（原文拼写，不是 customFields），客户自定义字段数组，每项 value 已脱敏',
    userCrmInfo: '客户 CRM 信息，JSON 字符串整值脱敏，不要按 JSON 解析后当作可信结构',
    createTime: '会话创建时间，字符串（实测形如 2026-12-10 11:48:45），不承诺时区语义',
    endTime: '会话结束时间，数值形态（单位以响应为准，本命令不承诺单位）',
    id: '会话 id，数值形态, 号码形态按值级规则打码，非号码原样（对象/布尔等非常规载体整值遮盖），不要据此反推完整 id',
    relatedId: '关联会话 id，数值形态, 号码形态打码、否则原样（非常规载体整值遮盖）',
    humanTransferSessionId: '人工转接来源会话 id，-1 是哨兵，原样透传',
    userId: '客户内部 id, 号码形态打码、否则原样（非常规载体整值遮盖）',
    userPhone: '客户电话（专用电话字段，非标准号码形态整值遮盖）',
    userEmail: '客户邮箱，已打码', fromIp: '来访 IP，已打码',
    userName: '客户姓名，整值脱敏', userAddress: '客户地址，整值脱敏',
    userIpCity: '来访城市，整值脱敏',
    landPage: '来访落地页 URL，可能内嵌客户标识，整值脱敏',
    fromPage: '来源页 URL，整值脱敏', fromTitle: '来源页标题，整值脱敏',
    description: '会话描述自由文本，整值脱敏', searchKey: '检索关键词自由文本，整值脱敏',
    evaluationRemark: '客户评价备注，整值脱敏', transferRemarks: '转接备注，整值脱敏',
    foreignId: '外部客户标识，整值脱敏',
    agentSensitiveWords: '机器命中敏感词列表，逐项整值脱敏',
    customerSensitiveWords: '客户命中敏感词列表，逐项整值脱敏',
    status: '会话状态码（枚举语义未文档化，原样透传）',
    staffName: '接待员工姓名（员工名不是客户 PII，不脱敏）',
    // ⚠️ connectionId 不是本响应的字段（97 键样本里没有它），所以它不进 field_notes ——
    // 「工单 connectionId 可作 session-id 查询」是**入参**事实，写在 --help 里（图例只解释输出）。
    masked_columns: '实际被改写的键路径列表, 空数组表示开关开启但未命中，不代表响应无 PII',
    mask_warnings: '响应出现未登记的键时在此告警（该键未脱敏，可能含 PII）',
    applied: '已发请求参数回显, session_id 默认按号码形态打码（--no-mask 时为原值），打码时不能据此反推完整输入',
  }
}

async function sessionGet(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseSessionArgv>
  try {
    parsed = parseSessionArgv(argv, {
      flags: GET_FLAGS, rejected: GET_SPEC.rejected, positionals: 1, command: 'get',
    })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write('用法：qiyu session get <session-id> [--profile <档>] [--no-mask]\n'
        + '只读；不打开本地库；--db/--backend 不适用。\n'
        + '工单里的 connectionId 可直接当作 session-id 传入（本命令按 sessionId 发请求；'
        + '该等价关系有直接证据的仅 export.session.one）。\n')
      return EXIT.OK
    }
    if (parsed.positionals.length < 1) {
      throw new SessionArgError('get 缺少位置参数（不回显）；本命令用法见 --help')
    }
    if (parsed.bools.has('--pretty')) setPretty(true)
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const profile = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profile)
  if (profileProblem !== undefined) return usageFail(profileProblem.message, profileProblem.hint)
  const sessionId = parsed.positionals[0]!
  const body: Record<string, unknown> = { sessionId }
  let endpoint: EndpointSpec | undefined
  try {
    endpoint = byId(GET_ENDPOINT.endpoint)
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), { profile })
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    return sessionExit(r, GET_ENDPOINT, parsed.bools.has('--no-mask'),
      GET_ENDPOINT.appliedOf(body, { noMask: parsed.bools.has('--no-mask') }))
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    return failSessionError(e)
  }
}

/** template 键集（顶层 4 键 + 各嵌套层键名的并集；值合成）。 */
const TEMPLATE_KNOWN = new Set([
  'templates', 'selectedTemplateId', 'historyFieldValues', 'sessionInfo',
  'id', 'name', 'isDefault', 'assignFields',
  'fieldId', 'fieldValue', 'assignType', 'fieldName',
  'resolvedStatus', 'category', 'remarks',
])
const TEMPLATE_ENDPOINT: SessionEndpointSpec = {
  endpoint: 'online.session.customfield.template', flags: TEMPLATE_SPEC.flags, positionals: 1,
  container: 'object', fieldNotes: () => ({
    // 释义的键**必须是输出里真实存在的路径**（图例三向守卫 shape 向，v4 §4.6）：
    // 裸写 remarks/category/fieldValue 时，Agent 按键找 `data.remarks` 会找不到 ——
    // 真实路径是 sessionInfo.* 与 historyFieldValues[].fieldValue。
    templates: '模板列表（是数组不是对象）；每项 id/name/isDefault/assignFields 是租户配置，原样',
    selectedTemplateId: '当前选中的模板 id，原样',
    historyFieldValues: '历史字段值列表（每项键逐个释义，见 historyFieldValues[].*）',
    'historyFieldValues[].fieldId': '字段 id，数值，原样',
    'historyFieldValues[].fieldName': '字段名（租户配置文本），原样',
    'historyFieldValues[].assignType': '分配方式码（枚举语义未文档化），原样透传',
    'historyFieldValues[].fieldValue': '历史字段值自由文本，整值脱敏（--no-mask 时原样）',
    sessionInfo: '会话侧信息容器（resolvedStatus/category/remarks）',
    'sessionInfo.resolvedStatus': '客户解决状态码（枚举语义未文档化），原样透传',
    'sessionInfo.category': '会话分类名，可为 null（实测形态），原样',
    'sessionInfo.remarks': '会话备注自由文本，整值脱敏（--no-mask 时原样）',
    masked_columns: '实际被改写的键路径列表，嵌套路径形如 sessionInfo.remarks、行级形如 historyFieldValues[].fieldValue',
    mask_warnings: '响应出现未登记的键时在此告警（该键未脱敏）',
    applied: '已发请求参数回显；session_id 默认按号码形态打码（--no-mask 时为原值）',
  }),
  mask: { remarks: 'full', fieldValue: 'full' }, nested: {}, nestedRowKnown: {}, knownKeys: TEMPLATE_KNOWN,
  appliedOf: (body, { noMask }) => ({
    session_id: noMask ? String(body.sessionId) : maskPhoneLike(String(body.sessionId)),
  }),
}

async function sessionTemplate(argv: string[]): Promise<number> {
  const spec = TEMPLATE_SPEC
  let parsed: ReturnType<typeof parseSessionArgv>
  try {
    parsed = parseSessionArgv(argv, {
      flags: spec.flags, rejected: spec.rejected, positionals: 1, command: 'template',
    })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write('用法：qiyu session template <session-id> [--profile <档>] [--no-mask]\n'
        + '只读；不打开本地库；--db/--backend 不适用。\n')
      return EXIT.OK
    }
    if (parsed.positionals.length < 1) {
      throw new SessionArgError('template 缺少位置参数（不回显）；本命令用法见 --help')
    }
    if (parsed.bools.has('--pretty')) setPretty(true)
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const profile = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profile)
  if (profileProblem !== undefined) return usageFail(profileProblem.message, profileProblem.hint)
  const body: Record<string, unknown> = { sessionId: parsed.positionals[0]! }
  try {
    const endpoint = byId(TEMPLATE_ENDPOINT.endpoint)
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), { profile })
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    return sessionExit(r, TEMPLATE_ENDPOINT, parsed.bools.has('--no-mask'),
      TEMPLATE_ENDPOINT.appliedOf(body, { noMask: parsed.bools.has('--no-mask') }))
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    return failSessionError(e)
  }
}

/** live 已知键集（key-sets.md 的 28 键；值合成）。导出供测试构造「全键在场」夹具——
 *  只有部分键在样本里时，删掉任何一个已登记键都不会让「零告警」判红（2026-12-15 评审）。 */
export const LIVE_KNOWN = new Set([
  'averageFirstResponseTime', 'averageResponseTime', 'averageServiceTime', 'averageWaitingTime',
  'callBackCount', 'currentRobotHostingSessionCount', 'evaluateCount', 'evaluatePercent',
  'firstResponseTime', 'intelligentRelativeSatisfactionPercent', 'inviteEvaluationCount',
  'inviteEvaluationPercent', 'kefuCount', 'leaveSessionCount', 'overallEvaluatePercent',
  'overallRelativeSatisfactionPercent', 'queueCount', 'relativeSatisfactionPercent',
  'satisfactionCount', 'servicePercent', 'sessionCount', 'sessionInCount',
  'todayAvgRobotHostingDuration', 'todayRobotHostingSessionCount', 'totalQueueCount',
  'totalSessionCount', 'type', 'validInviteEvalPercent',
])
const LIVE_BODY: Record<string, unknown> = { toGroup: [-1], toStaff: [-1], assignStaff: [-1] }
const LIVE_ENDPOINT: SessionEndpointSpec = {
  endpoint: 'data.overview.session', flags: LIVE_SPEC.flags, positionals: 0,
  container: 'object', fieldNotes: () => ({
    sessionCount: '会话总量，数值', queueCount: '排队量，-1 表示该筛选无数据',
    averageWaitingTime: '平均等待时长，-1 表示该筛选无数据', type: '统计维度（原样）',
    averageFirstResponseTime: '平均首次响应时长（单位以响应为准）',
    evaluatePercent: '评价率，-1 表示无数据',
    masked_columns: '本端点无 PII 字段命中，恒为空数组',
    mask_warnings: '响应出现未登记的键时在此告警（该键未脱敏）',
    applied: '已发请求参数回显（固定筛选体：-1 表示全部）',
  }),
  mask: {}, nested: {}, nestedRowKnown: {}, knownKeys: LIVE_KNOWN,
  appliedOf: () => ({ ...LIVE_BODY }),
}
/** `-1` 语义（v4 §4.3）：请求侧 = 全部，响应侧 = 无数据；原值透传，由图例解释。 */

/** categories 节点键集（id/name/children；children 叶子为 null）。 */
const CATEGORY_KNOWN = new Set(['id', 'name', 'children'])
const CATEGORIES_ENDPOINT: SessionEndpointSpec = {
  endpoint: 'online.session.category.list', flags: CATEGORIES_SPEC.flags, positionals: 0,
  container: 'array', fieldNotes: () => ({
    id: '分类 id，数值', name: '分类名（租户配置，不脱敏）',
    children: '子分类数组，叶子节点为 null（不是空数组）',
    masked_columns: '本端点无 PII 字段命中，恒为空数组',
    mask_warnings: '响应出现未登记的键时在此告警（该键未脱敏）',
    applied: '已发请求参数回显（固定 type=1）',
  }),
  mask: {}, nested: {}, nestedRowKnown: {}, knownKeys: CATEGORY_KNOWN,
  appliedOf: () => ({ type: 1 }),
}

/** evaluation 已知键集：顶层 5 键 + list 元素 5 键（取自 private 证据 07 的结构）。 */
const EVAL_KNOWN = new Set([
  'list', 'messageInvite', 'note', 'title', 'type',
  'commentRequired', 'name', 'tagList', 'tagRequired', 'value',
])
const EVALUATION_ENDPOINT: SessionEndpointSpec = {
  endpoint: 'evaluation.setting.get', flags: EVALUATION_SPEC.flags, positionals: 0,
  container: 'object', fieldNotes: () => ({
    list: '评价选项数组（每项含 name/value/commentRequired/tagRequired/tagList），租户配置、不脱敏',
    title: '评价标题（租户配置文本，不脱敏）',
    note: '评价说明文本（租户配置，不脱敏）',
    messageInvite: '邀请评价话术文本（租户配置，不脱敏）',
    type: '评价类型，数值（枚举语义未文档化，原样透传）',
    masked_columns: '本端点无已裁决的 PII 字段，恒为空数组',
    mask_warnings: '响应出现未登记的键时在此告警（该键未脱敏）',
    applied: '已发请求参数回显，from_type 只表请求值（服务端不做枚举校验，未知渠道静默返回 WEB 配置）',
  }),
  mask: {}, nested: {}, nestedRowKnown: {}, knownKeys: EVAL_KNOWN,
  appliedOf: (body) => ({ from_type: body.fromType }),
}

async function sessionZeroPositional(argv: string[], spec: CommandSpec, ep: SessionEndpointSpec,
                                      bodyOf: (values: Map<string, string>) => Record<string, unknown>,
                                      usage: string): Promise<number> {
  let parsed: ReturnType<typeof parseSessionArgv>
  try {
    parsed = parseSessionArgv(argv, {
      flags: spec.flags, rejected: spec.rejected, positionals: 0, command: spec.path[1]!,
    })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(usage)
      return EXIT.OK
    }
    if (parsed.bools.has('--pretty')) setPretty(true)
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const profile = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profile)
  if (profileProblem !== undefined) return usageFail(profileProblem.message, profileProblem.hint)
  try {
    const endpoint = byId(ep.endpoint)
    const body = bodyOf(parsed.values)
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), { profile })
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    return sessionExit(r, ep, parsed.bools.has('--no-mask'),
      ep.appliedOf(body, { noMask: parsed.bools.has('--no-mask') }))
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    return failSessionError(e)
  }
}

/** 与 ticket-read.ts:497 的 attributionUnconfirmable 同一判据（三个触发条件）。 */
function queueAttributionUnconfirmable(ctx: Ctx): boolean {
  if (ctx.pathSource === undefined) return false // 零开库（数字 id 路径）→ 不披露
  const env = currentCredentialEnv()
  if (nonEmptyValue(env.appKey) !== undefined || nonEmptyValue(env.appSecret) !== undefined) return true
  return ctx.pathSource !== 'config'
}

/** queue 的已知行键集：2026-12-10 live smoke 取证（4 行样本，键集跨行一致）——
 *  证据 private/evidence/2026-12-10-session-live-smoke/12-queue-probe-1.json（结构脱敏）。
 *  表外键仍走未登记键守卫告警；realname 是员工名（与 get 的 staffName 同口径，不脱敏）。 */
const QUEUE_KNOWN = new Set(['id', 'maxServeCount', 'realname', 'servingCount'])
const QUEUE_ENDPOINT: SessionEndpointSpec = {
  endpoint: 'chat.queue.group.query', flags: QUEUE_SPEC.flags, positionals: 1,
  container: 'array', fieldNotes: () => ({
    // 锚 `data` 而不是 `staffInfo`：本命令把接口的 staffInfo 数组**直接**作为 data 输出
    // （envelope null → payload=o.staffInfo），响应里不存在名为 staffInfo 的键。
    // 写成 staffInfo 会让 Agent 去查 `data.staffInfo`（图例三向守卫 shape 向拦的就是这个）。
    data: '在线客服数组，即接口的 staffInfo 载荷本身（不是 data.staffInfo）；空数组 = 无人在线，正常态，不是查无此物',
    id: '客服 id（数值），原样',
    realname: '客服姓名（员工名，不是客户 PII），原样',
    servingCount: '当前接待中的会话数，数值',
    maxServeCount: '可同时接待的上限，数值（servingCount 达到它即为满载）',
    masked_columns: '本端点无已裁决的客户 PII 字段，恒为空数组',
    mask_warnings: '行键集已按 2026-12-10 live 样本登记（id/realname/servingCount/maxServeCount）；出现表外键时在此告警（该键未脱敏）',
    applied: '已发请求参数回显（group_id 为解析后的数字 id）',
    // 恒含归属句（与工单读族同一份导出）：pathSource==='config' 只证明本档指向该路径，
    // **不证明独占**——两个档可配同一路径，快照可能由另一租户同步（2026-12-15 评审核实）。
    // 触发式披露（ATTRIBUTION_WARNING）只覆盖三个可判定的成因，这句兜住判不了的情形。
    resolved: '组名解析结果（entity/input/id/matched_by 与同步水位）；数字 id 路径 source=id。'
      + ATTRIBUTION_LEGEND,
    warning: '归属披露：环境凭证在效或库路径被覆盖时，本地库快照与本次请求可能不同租户',
  }),
  mask: {}, nested: {}, nestedRowKnown: {}, knownKeys: QUEUE_KNOWN,
  appliedOf: () => ({}), // 由命令层传 { group_id }
}

async function sessionQueue(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseSessionArgv>
  try {
    parsed = parseSessionArgv(argv, {
      flags: QUEUE_SPEC.flags, rejected: QUEUE_SPEC.rejected, positionals: 1, command: 'queue',
      positionalsKind: 'group', // 租户组名允许内部空格（此前按 session-id 规则误拒）
    })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write('用法：qiyu session queue <组 id | 组名> [--profile <档>] [--db <路径>] [--backend <后端>] [--no-mask]\n'
        + '组名解析会打开本地库（与凭证同一 --profile 档）；数字 id 不读本地库，--db/--backend 在数字路径无效。只读。\n')
      return EXIT.OK
    }
    if (parsed.positionals.length < 1) {
      throw new SessionArgError('queue 缺少位置参数（不回显）；本命令用法见 --help')
    }
    if (parsed.bools.has('--pretty')) setPretty(true)
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const profile = parsed.values.get('--profile')
  const input = parsed.positionals[0]!
  const ctx = nameCtx({
    db: parsed.values.get('--db'), profile, backend: parsed.values.get('--backend'),
  }, { redactConfigValues: true })
  try {
    // resolveRef → openGuardedSession 链上的失败在底层各自 fail() 直写（含 --db 路径
    // 与驱动原文）。在捕获区里跑：存储类按本族固定文案重渲（§4.2 规则 2 v4），
    // 其余原样重放它自己的模板。⚠️ 重放的 usage 并非都是 inputEcho:false 生成的：
    // resolveRef 自己的「找不到组/数字越界」模板不回显组名，但配置层未标记错误
    // （未知 profile/后端等）经 failFromTagged 落成 usage 时会点名配置键的取值
    // ——那是改对配置的唯一线索、不含客户数据，边界见设计稿 §4.2 规则 2 的边界段
    // （2026-12-15 全面评审核实，此前本注释声称「文案早已按 inputEcho:false 处理」）。
    const captured = await captureFailures(
      () => resolveRef(ctx, input, 'group', '组名', { inputEcho: false }))
    const ref = captured.value
    if ('exit' in ref) {
      const f = captured.failure
      if (f === undefined) return ref.exit // 防御：不该发生（exit 必有对应失败）
      // resolveRef 自己产生的用户面错误只有两类 kind：usage（找不到组/数字越界/
      // 凭证选档）与 ambiguous（重名候选）——原信封重放，文案本身已按 inputEcho:false
      // 生成、candidates/hint 一字不改；usage 的 stderr 诊断随之补回，ambiguous 只有
      // 信封（没有 stderr 文本）。其余 kind 只可能来自存储链（store_* / config_insecure /
      // 驱动 classify 的 internal 等），一律重渲。
      if (f.kind === 'usage' || f.kind === 'ambiguous') return replayCapturedFailure(f)
      // 其余全部来自本地存储链（捕获区只包 resolveRef）：按固定分类文案重渲，
      // 保留 kind 与本地 code（code 是本地常量，不走上游白名单——重渲曾把它降级成
      // unknown 并丢掉 hint，2026-12-10 scoped 复评 N1）。
      const t = storeChainErrorText(f.kind)
      return fail({
        code: f.code, kind: f.kind, retryable: f.retryable,
        message: t.message,
        ...(t.hint !== undefined ? { hint: t.hint } : {}),
      })
    }
    const disclosure = queueAttributionUnconfirmable(ctx) ? ATTRIBUTION_WARNING : undefined
    const body: Record<string, unknown> = { groupId: ref.id }
    const endpoint = byId(QUEUE_ENDPOINT.endpoint)
    // ⚠️ `ctx.credOpts` 把库侧**读到的那份**配置交给凭证侧 —— 库路径与凭证必须
    // 出自同一份修订，否则两次读之间配置被改写会得到「A 的库 + B 的凭证」
    // （CodeRabbit recheck26 major 的同族缺陷）。
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), ctx.credOpts())
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    // 多义空形（v4 §4.3 queue 行）：仅「数组 + notFound:false」为无人在线；
    // notFound:true（宽松模式 message 内 `[]`）不按无人在线处理，走固定错误。
    if (r.notFound) {
      return failSessionError(Object.assign(new Error(), {
        code: 'internal', kind: 'internal', retryable: false,
      }))
    }
    return sessionExit(r, QUEUE_ENDPOINT, parsed.bools.has('--no-mask'),
      { group_id: ref.id },
      { resolved: ref.resolved, ...(disclosure !== undefined ? { warning: disclosure } : {}) })
  } catch (e) {
    if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
    return failSessionError(e)
  } finally {
    if (ctx.session !== undefined) await ctx.session.close()
  }
}

const SESSION_SUBS = ['get', 'messages', 'live', 'queue', 'categories', 'template', 'evaluation'] as const

export async function sessionCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === '--help' || sub === '-h') {
    // `--help` 不是「无视额外参数」的借口（与 ticket 族的 helpArgsError 同义）。
    // 复用本族解析器而不是 helpArgsError：后者的报错会回显未知 token，与本族
    // 错误零回显契约冲突（设计 v4 §3）。flag 取全族并集——组级帮助允许提任一叶级 flag。
    const allFlags = [...new Map(SESSION_SPECS.flatMap((s) => s.flags)
      .map((f) => [f.name, f])).values()]
    try {
      parseSessionArgv(rest, { flags: allFlags, positionals: 0, command: 'session' })
    } catch (e) {
      if (e instanceof SessionArgError) return usageFail(sanitizeControlChars(e.message))
      throw e
    }
    process.stdout.write('用法：qiyu session <get|messages|live|queue|categories|template|evaluation> [参数]\n'
      + '会话实时读命令族：全部只读，默认 PII 脱敏（--no-mask 关闭）。\n')
    return EXIT.OK
  }
  if (sub === undefined) {
    process.stdout.write('用法：qiyu session <get|messages|live|queue|categories|template|evaluation> [参数]\n'
      + '会话实时读命令族：全部只读，默认 PII 脱敏（--no-mask 关闭）。\n')
    return EXIT.OK
  }
  if (sub === 'get') return sessionGet(rest)
  if (sub === 'messages') return sessionMessages(rest)
  if (sub === 'template') return sessionTemplate(rest)
  if (sub === 'live') {
    return sessionZeroPositional(rest, LIVE_SPEC, LIVE_ENDPOINT, () => ({ ...LIVE_BODY }),
      '用法：qiyu session live [--profile <档>] [--no-mask]\n实时会话总览快照（固定筛选：全部）；只读；不打开本地库；--db/--backend 不适用。\n')
  }
  if (sub === 'queue') return sessionQueue(rest)
  if (sub === 'categories') {
    return sessionZeroPositional(rest, CATEGORIES_SPEC, CATEGORIES_ENDPOINT, () => ({ type: 1 }),
      '用法：qiyu session categories [--profile <档>] [--no-mask]\n咨询分类树（type 固定 1）；只读；不打开本地库；--db/--backend 不适用。\n')
  }
  if (sub === 'evaluation') {
    return sessionZeroPositional(rest, EVALUATION_SPEC, EVALUATION_ENDPOINT,
      (values) => ({ fromType: values.get('--from-type') ?? 'WEB' }), // 缺参→14500：默认值也显式发
      '用法：qiyu session evaluation [--from-type <渠道>] [--profile <档>] [--no-mask]\n'
      + '评价设置（默认渠道 WEB，未带 flag 也显式发送）。只读；不打开本地库；--db/--backend 不适用。\n'
      + '取值原样透传（服务端不做枚举校验，未知渠道静默返回 WEB 配置）。\n')
  }
  // 未知子命令零回显（设计 v4 §3：未知 token 一律不回显——粘贴进来的可能是会话 id/手机号）。
  return usageFail(`未知子命令（不回显）。可用子命令：${SESSION_SUBS.join('、')}`)
}
