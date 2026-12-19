// src/commands/kb-write.ts —— 知识库写命令族（2026-12-15 spec §3–§8）：
//   kb add | edit | edit-nosim | channel-answer | delete
//
// 与工单写族同一套安全模型（spec §4）：纯参数校验（零 HTTP）→ profile/凭证 → 只读快照
// （getDetail）→ 组装 body（合并后必填校验）→ 控制字符检查（键+值）→ assertConfirmed 门禁
// →（--yes 时）写前快照落盘 → 发送。门禁的唯一实现点仍是 core/registry 的 assertConfirmed；
// call() 没有闸门。
//
// ⚠️ 零 DuckDB：本模块走实时 HTTP 通道，不 import store/sync/query 任何模块。
// ⚠️ 写端点响应信封从未实测（verified:false / envelope:null）：成功只代表 HTTP 200 且宽松
// 解包成功，不代表知识库状态符合预期。
import { assertConfirmed, byId } from '../core/registry/index.js'
import type { EndpointSpec } from '../core/registry/index.js'
import { call } from '../core/http.js'
import type { CallResult } from '../core/http.js'
import { parseTimePoint } from '../core/time.js'
import { resolveProfileName } from '../core/config.js'
import type { QiyuError } from '../core/errors.js'
import type { Credentials } from '../core/credentials.js'
import {
  currentCredentialEnv, profileFlagProblem, resolveCredentialsWithLabel,
} from './credentials-source.js'
import { mapThrownToExit } from './api.js'
import {
  ok, fail, usageFail, sanitizeControlChars, describeArgs, setPretty, EXIT, sanitizeDeepForOutput,
} from '../output.js'
import { GLOBAL_FLAGS, REJECTED_FLAGS } from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parseValueFlags, parsePositiveInt, requireFlags, ValueFlagError } from './value-flags.js'
import type { ParsedValueFlags } from './value-flags.js'
import { assertNoControlChars } from './write-guard.js'
import {
  computeSnapshotHash, credentialIdentityOf, snapshotContentHash8, writeSnapshotFile,
} from './kb-snapshot.js'

const SUBJECT = '知识库条目'
const MAX_ANSWER_LEN = 3500
const MAX_SIMILARS = 200
const MAX_SIMILAR_LEN = 50
const MAX_CHANNEL_ANSWERS = 20
const MAX_DELETE_IDS = 10

// ─────────────────────────── flag 声明 ───────────────────────────

const YES: FlagSpec = { name: '--yes', kind: 'bool' }
const PROFILE: FlagSpec = { name: '--profile', kind: 'value' }

const ADD_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--question', kind: 'value' },
  { name: '--answer', kind: 'value' },
  { name: '--category-id', kind: 'value' },
  { name: '--similar', kind: 'repeatable' },
  { name: '--validity-switch', kind: 'value' },
  { name: '--effective-time', kind: 'value' },
  { name: '--failure-time', kind: 'value' },
  PROFILE, YES,
]

const EDIT_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--knowledge-id', kind: 'value' },
  { name: '--question', kind: 'value' },
  { name: '--answer', kind: 'value' },
  { name: '--similar', kind: 'repeatable' },
  { name: '--clear-similars', kind: 'bool' },
  { name: '--category-id', kind: 'value' },
  { name: '--validity-switch', kind: 'value' },
  { name: '--effective-time', kind: 'value' },
  { name: '--failure-time', kind: 'value' },
  PROFILE, YES,
]

const EDIT_NOSIM_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--knowledge-id', kind: 'value' },
  { name: '--question', kind: 'value' },
  { name: '--answer', kind: 'value' },
  { name: '--category-id', kind: 'value' },
  { name: '--validity-switch', kind: 'value' },
  { name: '--effective-time', kind: 'value' },
  { name: '--failure-time', kind: 'value' },
  { name: '--answers-json', kind: 'value' },
  { name: '--clear-answers', kind: 'bool' },
  PROFILE, YES,
]

const CHANNEL_ANSWER_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--knowledge-id', kind: 'value' },
  { name: '--answers-json', kind: 'value' },
  { name: '--clear-answers', kind: 'bool' },
  PROFILE, YES,
]

const DELETE_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--knowledge-id', kind: 'repeatable' },
  { name: '--confirm-delete', kind: 'value' },
  { name: '--confirm-snapshot', kind: 'value' },
  PROFILE, YES,
]

export const KB_WRITE_SPECS: CommandSpec[] = [
  { path: ['kb', 'add'], flags: [...GLOBAL_FLAGS, ...ADD_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['kb', 'edit'], flags: [...GLOBAL_FLAGS, ...EDIT_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['kb', 'edit-nosim'], flags: [...GLOBAL_FLAGS, ...EDIT_NOSIM_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['kb', 'channel-answer'], flags: [...GLOBAL_FLAGS, ...CHANNEL_ANSWER_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['kb', 'delete'], flags: [...GLOBAL_FLAGS, ...DELETE_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
]

// ─────────────────────────── 校验工具（纯参数，零 HTTP） ───────────────────────────

function checkMaxChars(value: string, flag: string, max: number): void {
  const len = [...value].length
  if (len > max) {
    throw new ValueFlagError(`${flag} 超长：${len} 字符，上限 ${max}（文档给出的限制）`)
  }
}

function parseValiditySwitch(raw: string | undefined): number {
  if (raw === undefined) return 1 // spec §3.1：文档必填、默认 1（创建即生效），applied 明示默认值
  if (raw !== '0' && raw !== '1') {
    throw new ValueFlagError(`--validity-switch 只接受 0 或 1（收到 ${describeArgs([raw])}）`)
  }
  return Number(raw)
}

function parseSimilars(parsed: ParsedValueFlags): { has: boolean; list: string[] } {
  const raw = parsed.multi.get('--similar')
  if (raw === undefined) return { has: false, list: [] }
  if (raw.length > MAX_SIMILARS) {
    throw new ValueFlagError(`--similar 最多 ${MAX_SIMILARS} 条（收到 ${raw.length} 条，文档给出的限制）`)
  }
  raw.forEach((s, i) => {
    const len = [...s].length
    if (len > MAX_SIMILAR_LEN) {
      throw new ValueFlagError(`--similar 第 ${i + 1} 条超长：${len} 字符，上限 ${MAX_SIMILAR_LEN}（文档给出的限制）`)
    }
  })
  return { has: true, list: raw }
}

/** 写族时间参数只收绝对形态（spec §3.2）：相对时间每次运行解析值不同，preview 会漂移。 */
function parseAbsoluteTime(raw: string, flag: string): number {
  if (/^\d+d$/.test(raw) || raw === 'yesterday') {
    throw new ValueFlagError(
      `${flag} 只接受绝对时刻（YYYY-MM-DD 或完整 ISO 8601），不接受相对时间 ${describeArgs([raw])}`
      + '—— 相对时间每次运行解析出的毫秒数不同，preview 与 --yes 重跑确认的就不是同一个时刻',
    )
  }
  const ms = parseTimePoint(raw, Date.now)
  if (ms === null) {
    throw new ValueFlagError(
      `${flag} 不是合法时间：只接受 YYYY-MM-DD 或完整 ISO 8601（无时区按 Asia/Shanghai；收到 ${describeArgs([raw])}）`,
    )
  }
  return ms
}

function parseTimePair(parsed: ParsedValueFlags): { effectiveTime: number; failureTime: number } | undefined {
  const rawEff = parsed.values.get('--effective-time')
  const rawFail = parsed.values.get('--failure-time')
  if (rawEff === undefined && rawFail === undefined) return undefined
  if (rawEff === undefined || rawFail === undefined) {
    throw new ValueFlagError('--effective-time 与 --failure-time 必须成对给出（文档要求同时存在或同时不存在）')
  }
  const effectiveTime = parseAbsoluteTime(rawEff, '--effective-time')
  const failureTime = parseAbsoluteTime(rawFail, '--failure-time')
  if (failureTime <= effectiveTime) {
    throw new ValueFlagError(
      `--failure-time 必须晚于 --effective-time（收到 ${describeArgs([rawFail])} 不晚于 ${describeArgs([rawEff])}）`,
    )
  }
  return { effectiveTime, failureTime }
}

/**
 * `--answers-json` / `--clear-answers` 二选一（spec §5.6，纯参数阶段：解析+计数+控制字符扫描）。
 *
 * `limitSource` 点名 20 项上限的出处：channel-answer 直接对应 `editChannelAnswer`
 * （官方字段表写「文档限每次最多 20 条规则答案」）；edit-nosim 走 `editKnowledgeNoSimilars`
 * —— 该接口的 attrs **没有**这条文档限，20 是本 CLI 为两命令共用同一实现点而选的
 * 保守上限，报错必须按各自出处说，不能都冒充「文档给出的限制」。
 */
function parseAnswersFlags(parsed: ParsedValueFlags, limitSource: 'doc' | 'cli'): unknown[] | undefined {
  const raw = parsed.values.get('--answers-json')
  const clear = parsed.bools.has('--clear-answers')
  if (raw !== undefined && clear) {
    throw new ValueFlagError('--answers-json 与 --clear-answers 只能给一个（前者原样透传数组 / 后者发送空数组清空规则答案）')
  }
  if (raw === undefined && !clear) return undefined
  if (clear) return []
  let value: unknown
  try {
    value = JSON.parse(raw!)
  } catch {
    throw new ValueFlagError(`--answers-json 不是合法 JSON（收到 ${describeArgs([raw!])}）`)
  }
  if (!Array.isArray(value)) {
    throw new ValueFlagError('--answers-json 必须是 JSON 数组（条目原样透传，本 CLI 不改写或逐字段校验）')
  }
  if (value.length > MAX_CHANNEL_ANSWERS) {
    throw new ValueFlagError(`--answers-json 最多 ${MAX_CHANNEL_ANSWERS} 项（收到 ${value.length} 项，`
      + (limitSource === 'doc' ? '文档给出的限制）' : '本 CLI 的保守上限，该接口无此项文档限）'))
  }
  // 控制字符扫描在纯参数阶段（先于 getDetail 读取）：键+值，含控制字符的键也要零 HTTP 拒掉。
  assertNoControlChars({ channelAnswers: value }, SUBJECT)
  return value
}

/**
 * 写族用的档位标签：凭证**实际选中**的档位。
 *
 * 标签必须与本次真正生效的凭证出自**同一次解析**（含配置 `defaultProfile`）——
 * 先拿凭证、再另读一次配置算标签，两次读之间 `defaultProfile` 被改动就会错档：
 * 快照记 B、凭证来自 A，而 B 侧的人工确认会匹配上 A 凭证算出的 `snapshot_hash`
 * （CodeRabbit 2026-12-17）。故标签只在 `resolveProfileAndCreds` 里从
 * `resolveCredentialsWithLabel` 的返回取，本模块不再提供任何二次读取的旁路。
 *
 * 环境凭证齐备时不读文件（凭证不来自任何档），`profileLabel` 为 undefined，
 * 按 spec §4.6 的审计标签口径回落到 flag/env（不读配置，因此同样没有二次读）。
 */
function auditProfileLabel(
  profileLabel: string | undefined, profileInput: string | undefined,
): string {
  return profileLabel ?? resolveProfileName({ flag: profileInput, envProfile: process.env.QIYU_PROFILE }).name
}

/** 凭证档位前置校验 + 凭证解析（spec §4.7）；返回 exit 时调用方直接返回该退出码。 */
function resolveProfileAndCreds(
  parsed: ParsedValueFlags, spec: EndpointSpec,
):
  | { exit: number }
  | {
      exit?: undefined
      profileInput: string | undefined
      creds: Credentials
      /** 与 `creds` 同一次解析产出的档位标签（见 `auditProfileLabel`）。 */
      profileLabel: string
    } {
  const profileInput = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profileInput)
  if (profileProblem !== undefined) return { exit: usageFail(profileProblem.message, profileProblem.hint) }
  const credOutcome = resolveCredentialsWithLabel(currentCredentialEnv(), { profile: profileInput })
  if (!credOutcome.ok) {
    return {
      exit: fail({
        ...credOutcome.error,
        unverifiedEndpoint: { id: spec.id, verified: spec.verified === true },
      }),
    }
  }
  return {
    profileInput,
    creds: credOutcome.creds,
    profileLabel: auditProfileLabel(credOutcome.profileLabel, profileInput),
  }
}

/** 读/发送路径的带 kind 错误重渲（可加前缀/附加字段）；无 kind 的按 usage 出口。 */
function failTagged(
  e: unknown, spec: EndpointSpec, prefix: string | undefined,
  extra: { snapshot?: unknown; changes?: unknown; snapshotHash?: string; snapshotFile?: string } = {},
): number {
  const err = e as Partial<QiyuError>
  const withPrefix = (msg: string): string => (prefix === undefined ? msg : `${prefix}：${msg}`)
  if (err.kind && err.kind !== 'usage') {
    return fail({
      code: err.code ?? 'unknown', kind: err.kind, retryable: err.retryable ?? false,
      message: withPrefix(err.message ?? String(e)),
      ...(err.hint !== undefined ? { hint: err.hint } : {}),
      ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
      unverifiedEndpoint: { id: spec.id, verified: spec.verified === true },
      ...(extra.snapshot !== undefined ? { snapshot: extra.snapshot } : {}),
      ...(extra.changes !== undefined ? { changes: extra.changes } : {}),
      ...(extra.snapshotHash !== undefined ? { snapshotHash: extra.snapshotHash } : {}),
      ...(extra.snapshotFile !== undefined ? { snapshotFile: extra.snapshotFile } : {}),
      // 「可能已执行」只由 core 对危险接口的已发出后可重试失败设置（QiyuError.mayHaveApplied）；
      // 写族的错误出口必须如实透传 —— 写族正是它唯一有意义的场景。
      ...(err.mayHaveApplied === true ? { mayHaveApplied: true as const } : {}),
    })
  }
  return usageFail(
    sanitizeControlChars(withPrefix(err.message ?? String(e))),
    err.hint,
    { id: spec.id, verified: spec.verified === true },
  )
}

/** 把 needs_confirmation 异常转成错误信封；非门禁异常交回 mapThrownToExit。 */
function handleGateError(
  e: unknown, spec: EndpointSpec,
  envelope: { preview: unknown; hint: string; snapshot?: unknown; changes?: unknown; snapshotHash?: string; profile?: string },
): number {
  const err = e as { needsConfirmation?: true; target?: string }
  if (err.needsConfirmation) {
    return fail({
      code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
      message: e instanceof Error ? e.message : String(e),
      hint: envelope.hint,
      confirmRequired: true, target: err.target ?? spec.id,
      preview: envelope.preview,
      ...(envelope.snapshot !== undefined ? { snapshot: envelope.snapshot } : {}),
      ...(envelope.changes !== undefined ? { changes: envelope.changes } : {}),
      ...(envelope.snapshotHash !== undefined ? { snapshotHash: envelope.snapshotHash } : {}),
      ...(envelope.profile !== undefined ? { profile: envelope.profile } : {}),
    })
  }
  return mapThrownToExit(e, spec)
}

/** 门禁确认提示的公共尾段（与工单写族同文）。 */
const CONFIRM_HINT_TAIL =
  '请把 error.preview 里的操作内容、目标与凭证档位（error.profile，若出现）'
  + '复述给人类，得到许可后才可重试。'
  + '⚠️ error.profile 只在显式给了 --profile 时出现；未出现时档位由 QIYU_PROFILE/'
  + '默认档或环境凭证决定 —— 确认前先核对当前环境，避免把一处环境的操作发到另一租户。'

function parseAndHelp(
  argv: string[], flags: FlagSpec[], command: string, usageText: string,
): { parsed: ParsedValueFlags; exit?: undefined } | { parsed?: undefined; exit: number } {
  let parsed: ParsedValueFlags
  try {
    parsed = parseValueFlags(argv, flags, { command })
  } catch (e) {
    if (e instanceof ValueFlagError) return { exit: usageFail(sanitizeControlChars(e.message)) }
    throw e
  }
  if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
    process.stdout.write(usageText)
    return { exit: EXIT.OK }
  }
  if (parsed.bools.has('--pretty')) setPretty(true)
  return { parsed }
}

// ─────────────────────────── 读-改-写共用件 ───────────────────────────

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

/** `getDetail` 写前快照读取（spec §4.4）：not_found / 形状异常 / 调用失败都整单拒发（零写）。 */
async function readDetailSnapshot(
  robotId: number, knowledgeId: number, creds: Credentials,
): Promise<{ ok: true; snapshot: Record<string, unknown> } | { ok: false; exit: number }> {
  const detailSpec = byId('ai.knowledge.getDetail')
  let d: CallResult
  try {
    d = await call(detailSpec, { robotId, knowledgeId }, { credentials: creds })
  } catch (e) {
    return { ok: false, exit: mapThrownToExit(e, detailSpec) }
  }
  if (d.notFound) {
    return {
      ok: false,
      exit: fail({
        code: 'not_found', kind: 'param', retryable: false,
        message: `getDetail 没有返回 knowledgeId=${knowledgeId} 的数据（robotId=${robotId}）`
          + '—— 最常见成因是它是相似问 id（服务端只接受标准问 id，会静默空返回）或该 id 不存在。'
          + '整单拒发，未发出任何写请求',
        hint: '用 qiyu kb search 查标准问 id 后重试',
      }),
    }
  }
  if (d.payload === null || typeof d.payload !== 'object' || Array.isArray(d.payload)) {
    const actual = d.payload === null ? 'null' : Array.isArray(d.payload) ? '数组' : typeof d.payload
    return {
      ok: false,
      exit: fail({
        code: 'unexpected_shape', kind: 'unknown', retryable: false,
        message: `getDetail 返回的 data 不是对象（收到 ${actual}），无法读-改-写 —— 整单拒发，未发出任何写请求`,
        hint: '服务端响应形状与文档不符 —— 先用 qiyu kb detail 复核该 id 的返回',
      }),
    }
  }
  return { ok: true, snapshot: d.payload as Record<string, unknown> }
}

/** 写前快照落盘；失败 → 退出 1 拒发（零写）。`snapshotForError` 是错误信封里回显的形态。 */
function writeSnapshotOrFail(opts: {
  spec: EndpointSpec; robotId: number; profileLabel: string;
  items: unknown[]; hash8: string; snapshotForError: unknown;
}): { path: string } | { exit: number } {
  try {
    const path = writeSnapshotFile({
      endpoint: opts.spec.id, robotId: opts.robotId, profileLabel: opts.profileLabel,
      items: opts.items, hash8: opts.hash8,
    })
    return { path }
  } catch (e) {
    return {
      exit: fail({
        code: 'snapshot_write_failed', kind: 'snapshot_write_failed', retryable: false,
        message: `写前快照落盘失败，已拒绝发送（未发出任何写请求）：${e instanceof Error ? e.message : String(e)}`,
        hint: '按 message 点名的成因处理 QIYU_SNAPSHOT_DIR（或 ~/.qiyu/snapshots）：目录权限须为 0700 且可写、'
          + '不是普通文件、磁盘有空间、同名文件未冲突；处理后重试',
        snapshot: opts.snapshotForError,
      }),
    }
  }
}

/** 合并后必填字段校验（spec §5.1 第 4 步）：只有「flag 没给且当前值缺失/null」才拒发。 */
function incompleteSourceFail(missing: string[]): number {
  return fail({
    code: 'incomplete_source', kind: 'param', retryable: false,
    message: `当前知识条目缺少合并后必填字段：${missing.join('、')} —— 整单拒发，未发出任何写请求`,
    hint: '读-改-写需要完整对象：请用对应 flag 显式指定缺失字段后重试',
  })
}

/** 合并后答案长度校验（spec §5.1 表格：合并值 ≤3500）：旧值超长时拒发，要求显式 --answer。 */
function mergedAnswerLengthFail(answer: unknown): number | undefined {
  if (typeof answer !== 'string') return undefined
  const len = [...answer].length
  if (len <= MAX_ANSWER_LEN) return undefined
  return usageFail(
    `当前条目的 answer 超长：${len} 字符，上限 ${MAX_ANSWER_LEN}（合并后必填校验）——`
    + '请用 --answer 显式给出不超过上限的文本后重试（未发出任何写请求）',
  )
}

function mergedMissing(
  name: unknown, answer: unknown, validity: unknown, categoryId: unknown, nameField = 'name',
): string[] {
  const missing: string[] = []
  if (name === undefined || name === null) missing.push(`${nameField}（用 --question 显式指定）`)
  if (answer === undefined || answer === null) missing.push('answer（用 --answer 显式指定）')
  if (validity === undefined || validity === null) missing.push('validitySwitch（用 --validity-switch 显式指定）')
  if (categoryId === undefined || categoryId === null) missing.push('categoryId（用 --category-id 显式指定）')
  return missing
}

/** `similarityList`（{id,name}[]）→ 文本列表（spec §5.4 的 changes.from 映射）。 */
function similarNamesOf(snapshot: Record<string, unknown>): unknown[] {
  const list = snapshot.similarityList
  if (!Array.isArray(list)) return []
  return list.map((x) => (
    x !== null && typeof x === 'object' ? (x as { name?: unknown }).name ?? null : x
  ))
}

// ─────────────────────────── 图例（新族从严：无 ** / 换行 / 全角分号） ───────────────────────────

export function kbAddFieldNotes(): Record<string, string> {
  return {
    data: 'addKnowledge 宽松解包后的载荷（文档语义：新知识条目的 id）。⚠️ 写端点响应信封从未实测：'
      + 'ok:true 只代表 HTTP 200 且宽松解包成功，不代表知识库状态符合预期——务必用 qiyu kb search / kb detail 复核',
    applied: '实际发送的请求体（鉴权参数除外）—— 与确认阶段 error.preview 同源。'
      + '默认值（--validity-switch 未给时 1、--similar 未给时 similars:[]）都显式出现在这里',
    endpoint: '本次调用的接口 id',
    unverified_endpoint: '恒为 true：写端点的响应信封从未实测。成功/失败判定、data 语义、限流行为都只有文档依据',
    preview: '（仅在 needs_confirmation 错误里）将要发送的完整请求体 —— 确认前先看它',
    profile: '（仅在显式给了 --profile 的 needs_confirmation 错误里）本次写操作选中的凭证档位',
  }
}

export function kbEditFieldNotes(): Record<string, string> {
  return {
    data: 'editKnowledge 宽松解包后的载荷（文档语义：true）。⚠️ 写端点响应信封从未实测：'
      + 'ok:true 只代表 HTTP 200 且宽松解包成功，不代表知识库状态符合预期——务必用 qiyu kb detail / kb search 复核',
    applied: '实际发送的请求体（鉴权参数除外）—— 与确认阶段 error.preview 同源。'
      + '未点名的字段按发送那次 getDetail 的最新读取回填，点名字段按 flag 覆盖',
    endpoint: '本次调用的接口 id',
    unverified_endpoint: '恒为 true：写端点的响应信封从未实测。成功/失败判定、data 语义、限流行为都只有文档依据',
    snapshot: '写前读取的完整 getDetail 原样载荷（含 relatives、条件性 channelAnswer、similarityList）。'
      + '成功输出里这份已按错误信封同口径净化（控制字符显示为 ·），落盘文件保留原值。'
      + '⚠️ getDetail 不返回 effectiveTime/failureTime，快照无法完整恢复有效期窗口',
    snapshot_file: '写前落盘的快照文件路径（JSON：captured_at / endpoint / robot_id / profile / items 原值）——'
      + '在任何写请求发出之前落盘，落盘失败则拒发',
    changes: '（仅在 needs_confirmation 错误里）显式点名字段的旧→新：键为将要发送的 body 键名，'
      + '值为 {from, to, changed, from_unknown?}。点了名但值与当前相同的字段也列（changed:false）。'
      + '时间字段 getDetail 读不回 → from 固定 null + from_unknown:true、changed 恒为 true。'
      + '⚠️ 省略时间字段时服务端对有效期窗口的处理方式未知（可能变为永久有效）——需要保留窗口请显式传入同一对时间',
    preview: '（仅在 needs_confirmation 错误里）将要发送的完整请求体 —— 确认前先看它。'
      + '确认期间未点名字段可能被他人修改，重跑时按最新读取回填（preview 里未点名部分的当前值只是当时参考）',
    profile: '（仅在显式给了 --profile 的 needs_confirmation 错误里）本次写操作选中的凭证档位',
  }
}

export function kbEditNosimFieldNotes(): Record<string, string> {
  return {
    data: 'editKnowledgeNoSimilars 宽松解包后的载荷（文档语义：true）。⚠️ 写端点响应信封从未实测：'
      + 'ok:true 只代表 HTTP 200 且宽松解包成功，不代表知识库状态符合预期——务必用 qiyu kb detail / kb search 复核',
    applied: '实际发送的请求体（鉴权参数除外）—— 与确认阶段 error.preview 同源。'
      + '问题字段发送为 question（不是 name），ruleType 固定 1，channelAnswers 来自 --answers-json 或 --clear-answers',
    endpoint: '本次调用的接口 id',
    unverified_endpoint: '恒为 true：写端点的响应信封从未实测。成功/失败判定、data 语义、限流行为都只有文档依据',
    snapshot: '写前读取的完整 getDetail 原样载荷。成功输出里这份已按错误信封同口径净化（控制字符显示为 ·），落盘文件保留原值。'
      + '⚠️ getDetail 不返回 effectiveTime/failureTime，快照无法完整恢复有效期窗口',
    snapshot_file: '写前落盘的快照文件路径（JSON：captured_at / endpoint / robot_id / profile / items 原值）——'
      + '在任何写请求发出之前落盘，落盘失败则拒发',
    changes: '（仅在 needs_confirmation 错误里）显式点名字段的旧→新：键为将要发送的 body 键名（question/answer/categoryId/'
      + 'validitySwitch/effectiveTime/failureTime/channelAnswers），值为 {from, to, changed, from_unknown?}。'
      + 'channelAnswers 在读侧是单数对象 channelAnswer、写侧是数组，形态不同不做值比较（from 仅供人工参考，changed 恒为 true）。'
      + '时间字段 getDetail 读不回 → from 固定 null + from_unknown:true',
    preview: '（仅在 needs_confirmation 错误里）将要发送的完整请求体 —— 确认前先看它。'
      + '确认期间未点名字段可能被他人修改，重跑时按最新读取回填（preview 里未点名部分的当前值只是当时参考）',
    profile: '（仅在显式给了 --profile 的 needs_confirmation 错误里）本次写操作选中的凭证档位',
  }
}

export function kbChannelAnswerFieldNotes(): Record<string, string> {
  return {
    data: 'editChannelAnswer 宽松解包后的载荷（文档语义：true）。⚠️ 写端点响应信封从未实测：'
      + 'ok:true 只代表 HTTP 200 且宽松解包成功，不代表知识库状态符合预期——务必用 qiyu kb detail / kb search 复核',
    applied: '实际发送的请求体（鉴权参数除外）—— 与确认阶段 error.preview 同源。'
      + 'ruleType 固定 1，channelAnswers 来自 --answers-json（条目原样透传）或 --clear-answers（空数组清空）',
    endpoint: '本次调用的接口 id',
    unverified_endpoint: '恒为 true：写端点的响应信封从未实测。成功/失败判定、data 语义、限流行为都只有文档依据',
    snapshot: '写前读取的完整 getDetail 原样载荷（含条件性 channelAnswer 对象）。'
      + '成功输出里这份已按错误信封同口径净化（控制字符显示为 ·），落盘文件保留原值。'
      + '⚠️ 读侧 channelAnswer 是单数对象、写侧 channelAnswers 是数组，item 结构未文档化 —— 快照里的规则答案仅供人工参考，不是可直接回传的载荷',
    snapshot_file: '写前落盘的快照文件路径（JSON：captured_at / endpoint / robot_id / profile / items 原值）——'
      + '在任何写请求发出之前落盘，落盘失败则拒发',
    preview: '（仅在 needs_confirmation 错误里）将要发送的完整请求体 —— 确认前先看它',
    profile: '（仅在显式给了 --profile 的 needs_confirmation 错误里）本次写操作选中的凭证档位',
  }
}

export function kbDeleteFieldNotes(): Record<string, string> {
  return {
    data: 'deleteKnowledges 宽松解包后的载荷：服务端文档语义是「失败的 id 列表」（反约定：空数组 = 全部成功）。'
      + '⚠️ 写端点响应信封从未实测：ok:true 只代表 HTTP 200 且宽松解包成功，不代表删除已生效——务必用 qiyu kb search / kb detail 复核，'
      + '并看 meta.result 的形状判定结论',
    applied: '实际发送的请求体（鉴权参数除外）—— 与确认阶段 error.preview 同源',
    endpoint: '本次调用的接口 id',
    unverified_endpoint: '恒为 true：写端点的响应信封从未实测。成功/失败判定、data 语义、限流行为都只有文档依据',
    snapshot: '写前读取的完整 getDetail 原样载荷数组（按请求 id 顺序）。成功输出里这份已按错误信封同口径净化'
      + '（控制字符显示为 ·），落盘文件保留原值。⚠️ getDetail 不返回 effectiveTime/failureTime，快照无法完整恢复有效期窗口',
    snapshot_file: '写前落盘的快照文件路径（JSON：captured_at / endpoint / robot_id / profile / items 原值）——'
      + '在任何写请求发出之前落盘，落盘失败则拒发',
    snapshot_hash: '（仅在 needs_confirmation 错误里）删除内容指纹：64 位小写 sha256 十六进制，绑定 robotId、凭证档位标签'
      + '（--profile > QIYU_PROFILE > 配置 defaultProfile > default，与实际选档同源）、凭证身份'
      + '（本次实际发送所用 appKey 的 sha256 摘要，只进指纹，不回显也不落盘 appKey 原文）与每个 id 的规范 JSON 内容。'
      + '--yes 重跑必须原样回传为 --confirm-snapshot，'
      + '内容或凭证身份变了会重新确认。覆盖边界：只覆盖 getDetail 可见字段（含 updateTime），连 updateTime 都不变的不可见变更'
      + '（例如只改有效期窗口）检测不到，指纹只比对发送前重新读取的内容，N 次读取之间及读取后到删除请求之间的并发修改'
      + '没有服务端版本条件可检测（API 无版本字段）。确认与 --yes 重跑之间，'
      + '只要凭证身份（appKey）或档位标签（--profile / QIYU_PROFILE / 配置 defaultProfile）任一变了就 hash 不符 → 退出 4 重新确认，'
      + '不会把删除发到另一租户的同一 robotId。在环境凭证与文件凭证之间切换来源时，'
      + '只有 appKey 或标签因此不同才失配（同一 appKey + 同一标签 = 同一租户 → 确认继续有效，不会误拒合法确认）。'
      + '只换 QIYU_APP_SECRET 不换 appKey 视为同一应用（身份不变，不触发重新确认）',
    result: '按响应形状判定重组的删除结果。仅当载荷是整数数组、无重复、数量不超过请求数且元素全部在请求 id 集合内才给 status:ok，'
      + '其余形状一律 status:unknown 并附 warning —— 绝不把未知结果报告成全部成功',
    'result.status': 'ok = 响应形状可判定（failed 是失败 id 列表，空数组 = 全部成功）。'
      + 'unknown = 形状不符合预期或载荷缺失，无法判定哪些删除成功',
    'result.requested': '本次请求删除的 id 个数',
    'result.deleted': '判定成功删除的个数（requested 减去失败 id 数）',
    'result.failed': '服务端报告的失败 id 数组（来自响应 data，空数组 = 全部成功）',
    warning: '与未知删除结果配套的人读说明（写响应未实测，无法判定哪些删除成功时出现）',
    preview: '（仅在 needs_confirmation 错误里）将要发送的完整请求体 —— 确认前先看它',
    profile: '（仅在显式给了 --profile 的 needs_confirmation 错误里）本次写操作选中的凭证档位',
  }
}

// ─────────────────────────── kb add ───────────────────────────

export async function kbAdd(argv: string[], usageText: string): Promise<number> {
  const flags = [...GLOBAL_FLAGS, ...ADD_FLAGS]
  const ph = parseAndHelp(argv, flags, 'kb add', usageText)
  if (ph.exit !== undefined) return ph.exit
  const parsed = ph.parsed

  let robotId: number
  let categoryId: number
  let validitySwitch: number
  let similar: { has: boolean; list: string[] }
  let times: { effectiveTime: number; failureTime: number } | undefined
  let answer: string
  let question: string
  try {
    requireFlags(parsed.values, ['--robot-id', '--question', '--answer', '--category-id'])
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    categoryId = parsePositiveInt(parsed.values.get('--category-id')!, '--category-id')
    question = parsed.values.get('--question')!
    answer = parsed.values.get('--answer')!
    checkMaxChars(answer, '--answer', MAX_ANSWER_LEN)
    validitySwitch = parseValiditySwitch(parsed.values.get('--validity-switch'))
    similar = parseSimilars(parsed)
    times = parseTimePair(parsed)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  // body 组装 + 控制字符扫描（键+值）必须在门禁与发送之前：保证 preview 与发送体一致。
  const body: Record<string, unknown> = {
    robotId, name: question, answer, similars: similar.list, validitySwitch, categoryId,
    ...(times !== undefined ? { effectiveTime: times.effectiveTime, failureTime: times.failureTime } : {}),
  }
  try {
    assertNoControlChars(body, SUBJECT)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const spec = byId('ai.knowledge.addKnowledge')
  const rc = resolveProfileAndCreds(parsed, spec)
  if (rc.exit !== undefined) return rc.exit
  const { profileInput, creds } = rc

  try {
    assertConfirmed(spec, parsed.bools.has('--yes'))
  } catch (e) {
    return handleGateError(e, spec, {
      preview: body,
      hint: '这是不可逆的写操作。**必须由人类确认**后再执行 —— 不要自动追加 --yes。' + CONFIRM_HINT_TAIL,
      ...(profileInput !== undefined ? { profile: profileInput } : {}),
    })
  }

  let r: CallResult
  try {
    r = await call(spec, body, { credentials: creds })
  } catch (e) {
    return failTagged(e, spec, undefined)
  }
  return ok({ data: r.payload ?? null }, {
    field_notes: kbAddFieldNotes(),
    endpoint: spec.id,
    applied: body,
    unverified_endpoint: true,
  })
}

// ─────────────────────────── kb edit ───────────────────────────

const EDIT_CONFIRM_HINT =
  '这是对知识库条目的修改写操作（读-改-写）。**必须由人类确认**后再执行 —— 不要自动追加 --yes。'
  + CONFIRM_HINT_TAIL
  + '⚠️ 确认后重跑时，未在命令行点名的字段总是按最新读取回填（期间他人对未点名字段的修改不会被回滚）；'
  + 'error.preview 里未点名部分的当前值只是当时的参考，error.changes 只列点名字段。'
  + '⚠️ 有效期窗口：getDetail 不返回 effectiveTime/failureTime —— 若目标条目原本带有限有效期，'
  + '省略这两个字段时服务端的处理方式未知（可能变为永久有效）；需要保留窗口请显式传入同一对时间。'

export async function kbEdit(argv: string[], usageText: string): Promise<number> {
  const flags = [...GLOBAL_FLAGS, ...EDIT_FLAGS]
  const ph = parseAndHelp(argv, flags, 'kb edit', usageText)
  if (ph.exit !== undefined) return ph.exit
  const parsed = ph.parsed

  const hasQuestion = parsed.values.has('--question')
  const hasAnswer = parsed.values.has('--answer')
  const clearSimilars = parsed.bools.has('--clear-similars')
  const hasCategory = parsed.values.has('--category-id')
  const hasValidity = parsed.values.has('--validity-switch')
  const rawQuestion = parsed.values.get('--question')
  const rawAnswer = parsed.values.get('--answer')

  let robotId: number
  let knowledgeId: number
  let similar: { has: boolean; list: string[] }
  let times: { effectiveTime: number; failureTime: number } | undefined
  let categoryIdFlag: number | undefined
  let validityFlag: number | undefined
  try {
    requireFlags(parsed.values, ['--robot-id', '--knowledge-id'])
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    knowledgeId = parsePositiveInt(parsed.values.get('--knowledge-id')!, '--knowledge-id')
    similar = parseSimilars(parsed)
    if (similar.has && clearSimilars) {
      throw new ValueFlagError(
        '--similar 与 --clear-similars 只能给一个（--similar 替换 / --clear-similars 清空 / 都不给 = 不更新该字段）',
      )
    }
    times = parseTimePair(parsed)
    if (hasCategory) categoryIdFlag = parsePositiveInt(parsed.values.get('--category-id')!, '--category-id')
    if (hasValidity) validityFlag = parseValiditySwitch(parsed.values.get('--validity-switch')!)
    if (hasAnswer) checkMaxChars(rawAnswer!, '--answer', MAX_ANSWER_LEN)
    const hasTimeFlag = parsed.values.has('--effective-time') || parsed.values.has('--failure-time')
    if (!(hasQuestion || hasAnswer || similar.has || clearSimilars || hasCategory || hasValidity || hasTimeFlag)) {
      throw new ValueFlagError(
        '至少点名一个要修改的字段：--question / --answer / --similar / --clear-similars / '
        + '--category-id / --validity-switch / --effective-time+--failure-time',
      )
    }
    // 纯参数阶段先扫点名 flag 的控制字符：含控制字符的输入必须零 HTTP 拒掉。
    const flagScan: Record<string, unknown> = {}
    if (hasQuestion) flagScan.name = rawQuestion
    if (hasAnswer) flagScan.answer = rawAnswer
    if (similar.has) flagScan.similars = similar.list
    assertNoControlChars(flagScan, SUBJECT)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const spec = byId('ai.knowledge.editKnowledge')
  const rc = resolveProfileAndCreds(parsed, spec)
  if (rc.exit !== undefined) return rc.exit
  const { profileInput, creds } = rc

  const detail = await readDetailSnapshot(robotId, knowledgeId, creds)
  if (!detail.ok) return detail.exit
  const snap = detail.snapshot

  const nextName = hasQuestion ? rawQuestion : snap.name
  const nextAnswer = hasAnswer ? rawAnswer : snap.answer
  const nextValidity = hasValidity ? validityFlag : snap.validitySwitch
  const nextCategory = hasCategory ? categoryIdFlag : snap.categoryId
  const missing = mergedMissing(nextName, nextAnswer, nextValidity, nextCategory)
  if (missing.length > 0) return incompleteSourceFail(missing)
  const answerLenFail = mergedAnswerLengthFail(nextAnswer)
  if (answerLenFail !== undefined) return answerLenFail

  const body: Record<string, unknown> = {
    id: knowledgeId, robotId, name: nextName, answer: nextAnswer,
    validitySwitch: nextValidity, categoryId: nextCategory,
  }
  if (similar.has) body.similars = similar.list
  else if (clearSimilars) body.similars = []
  if (times !== undefined) { body.effectiveTime = times.effectiveTime; body.failureTime = times.failureTime }

  try {
    assertNoControlChars(body, SUBJECT)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const changes: Record<string, unknown> = {}
  if (hasQuestion) {
    changes.name = { from: snap.name ?? null, to: nextName, changed: !sameValue(snap.name ?? null, nextName) }
  }
  if (hasAnswer) {
    changes.answer = { from: snap.answer ?? null, to: nextAnswer, changed: !sameValue(snap.answer ?? null, nextAnswer) }
  }
  if (similar.has || clearSimilars) {
    const fromNames = similarNamesOf(snap)
    const to = similar.has ? similar.list : []
    changes.similars = { from: fromNames, to, changed: !sameValue(fromNames, to) }
  }
  if (hasCategory) {
    changes.categoryId = {
      from: snap.categoryId ?? null, to: nextCategory, changed: !sameValue(snap.categoryId ?? null, nextCategory),
    }
  }
  if (hasValidity) {
    changes.validitySwitch = {
      from: snap.validitySwitch ?? null, to: nextValidity,
      changed: !sameValue(snap.validitySwitch ?? null, nextValidity),
    }
  }
  if (times !== undefined) {
    changes.effectiveTime = { from: null, to: times.effectiveTime, changed: true, from_unknown: true }
    changes.failureTime = { from: null, to: times.failureTime, changed: true, from_unknown: true }
  }

  try {
    assertConfirmed(spec, parsed.bools.has('--yes'))
  } catch (e) {
    return handleGateError(e, spec, {
      preview: body,
      snapshot: snap,
      changes,
      hint: EDIT_CONFIRM_HINT,
      ...(profileInput !== undefined ? { profile: profileInput } : {}),
    })
  }

  const profileLabel = rc.profileLabel
  const w = writeSnapshotOrFail({
    spec, robotId, profileLabel, items: [snap],
    hash8: snapshotContentHash8(spec.id, robotId, profileLabel, [snap]),
    snapshotForError: snap,
  })
  if ('exit' in w) return w.exit

  let r: CallResult
  try {
    r = await call(spec, body, { credentials: creds })
  } catch (e) {
    return failTagged(e, spec, undefined, { snapshot: snap, snapshotFile: w.path })
  }
  return ok({ data: r.payload ?? null }, {
    field_notes: kbEditFieldNotes(),
    endpoint: spec.id,
    applied: body,
    unverified_endpoint: true,
    snapshot: sanitizeDeepForOutput(snap),
    snapshot_file: w.path,
  })
}

// ─────────────────────────── kb edit-nosim ───────────────────────────

const EDIT_NOSIM_CONFIRM_HINT =
  '这是对知识库条目的修改写操作（edit-nosim，联合提交问题/答案/规则答案）。**必须由人类确认**后再执行 —— 不要自动追加 --yes。'
  + CONFIRM_HINT_TAIL
  + '⚠️ 确认后重跑时，未在命令行点名的字段总是按最新读取回填（期间他人对未点名字段的修改不会被回滚）；'
  + 'error.preview 里未点名部分的当前值只是当时的参考，error.changes 只列点名字段。'
  + '⚠️ 规则答案由 --answers-json / --clear-answers 显式给出：--clear-answers 会清空该条目的全部渠道规则答案（发送空数组）；'
  + '读侧 channelAnswer 与写侧 channelAnswers 形态不同，快照里的规则答案仅供人工参考。'
  + '⚠️ 有效期窗口：getDetail 不返回 effectiveTime/failureTime —— 若目标条目原本带有限有效期，'
  + '省略这两个字段时服务端的处理方式未知（可能变为永久有效）；需要保留窗口请显式传入同一对时间。'

export async function kbEditNosim(argv: string[], usageText: string): Promise<number> {
  const flags = [...GLOBAL_FLAGS, ...EDIT_NOSIM_FLAGS]
  const ph = parseAndHelp(argv, flags, 'kb edit-nosim', usageText)
  if (ph.exit !== undefined) return ph.exit
  const parsed = ph.parsed

  const hasQuestion = parsed.values.has('--question')
  const hasAnswer = parsed.values.has('--answer')
  const hasCategory = parsed.values.has('--category-id')
  const hasValidity = parsed.values.has('--validity-switch')
  const rawQuestion = parsed.values.get('--question')
  const rawAnswer = parsed.values.get('--answer')

  let robotId: number
  let knowledgeId: number
  let answers: unknown[]
  let times: { effectiveTime: number; failureTime: number } | undefined
  let categoryIdFlag: number | undefined
  let validityFlag: number | undefined
  try {
    requireFlags(parsed.values, ['--robot-id', '--knowledge-id'])
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    knowledgeId = parsePositiveInt(parsed.values.get('--knowledge-id')!, '--knowledge-id')
    const parsedAnswers = parseAnswersFlags(parsed, 'cli')
    if (parsedAnswers === undefined) {
      throw new ValueFlagError(
        '--answers-json 与 --clear-answers 必须给一个：规则答案必须显式声明'
        + '（空数组清空、非空整体替换；读侧 channelAnswer 形态不可回传）。'
        + '若不想动规则答案，请改用 qiyu kb edit（它不发送该字段）',
      )
    }
    answers = parsedAnswers
    times = parseTimePair(parsed)
    if (hasCategory) categoryIdFlag = parsePositiveInt(parsed.values.get('--category-id')!, '--category-id')
    if (hasValidity) validityFlag = parseValiditySwitch(parsed.values.get('--validity-switch')!)
    if (hasAnswer) checkMaxChars(rawAnswer!, '--answer', MAX_ANSWER_LEN)
    const hasTimeFlag = parsed.values.has('--effective-time') || parsed.values.has('--failure-time')
    if (!(hasQuestion || hasAnswer || hasCategory || hasValidity || hasTimeFlag)) {
      throw new ValueFlagError(
        '除规则答案外，至少点名一个要修改的字段：--question / --answer / --category-id / '
        + '--validity-switch / --effective-time+--failure-time（只改渠道规则答案请用 qiyu kb channel-answer）',
      )
    }
    const flagScan: Record<string, unknown> = {}
    if (hasQuestion) flagScan.question = rawQuestion
    if (hasAnswer) flagScan.answer = rawAnswer
    assertNoControlChars(flagScan, SUBJECT)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const spec = byId('ai.knowledge.editKnowledgeNoSimilars')
  const rc = resolveProfileAndCreds(parsed, spec)
  if (rc.exit !== undefined) return rc.exit
  const { profileInput, creds } = rc

  const detail = await readDetailSnapshot(robotId, knowledgeId, creds)
  if (!detail.ok) return detail.exit
  const snap = detail.snapshot

  const nextQuestion = hasQuestion ? rawQuestion : snap.name
  const nextAnswer = hasAnswer ? rawAnswer : snap.answer
  const nextValidity = hasValidity ? validityFlag : snap.validitySwitch
  const nextCategory = hasCategory ? categoryIdFlag : snap.categoryId
  const missing = mergedMissing(nextQuestion, nextAnswer, nextValidity, nextCategory, 'question')
  if (missing.length > 0) return incompleteSourceFail(missing)
  const answerLenFail = mergedAnswerLengthFail(nextAnswer)
  if (answerLenFail !== undefined) return answerLenFail

  const body: Record<string, unknown> = {
    id: knowledgeId, robotId, question: nextQuestion, answer: nextAnswer,
    validitySwitch: nextValidity, categoryId: nextCategory,
    ruleType: 1, channelAnswers: answers,
  }
  if (times !== undefined) { body.effectiveTime = times.effectiveTime; body.failureTime = times.failureTime }

  try {
    assertNoControlChars(body, SUBJECT)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const changes: Record<string, unknown> = {}
  if (hasQuestion) {
    changes.question = { from: snap.name ?? null, to: nextQuestion, changed: !sameValue(snap.name ?? null, nextQuestion) }
  }
  if (hasAnswer) {
    changes.answer = { from: snap.answer ?? null, to: nextAnswer, changed: !sameValue(snap.answer ?? null, nextAnswer) }
  }
  if (hasCategory) {
    changes.categoryId = {
      from: snap.categoryId ?? null, to: nextCategory, changed: !sameValue(snap.categoryId ?? null, nextCategory),
    }
  }
  if (hasValidity) {
    changes.validitySwitch = {
      from: snap.validitySwitch ?? null, to: nextValidity,
      changed: !sameValue(snap.validitySwitch ?? null, nextValidity),
    }
  }
  if (times !== undefined) {
    changes.effectiveTime = { from: null, to: times.effectiveTime, changed: true, from_unknown: true }
    changes.failureTime = { from: null, to: times.failureTime, changed: true, from_unknown: true }
  }
  changes.channelAnswers = { from: snap.channelAnswer ?? null, to: answers, changed: true }

  try {
    assertConfirmed(spec, parsed.bools.has('--yes'))
  } catch (e) {
    return handleGateError(e, spec, {
      preview: body,
      snapshot: snap,
      changes,
      hint: EDIT_NOSIM_CONFIRM_HINT,
      ...(profileInput !== undefined ? { profile: profileInput } : {}),
    })
  }

  const profileLabel = rc.profileLabel
  const w = writeSnapshotOrFail({
    spec, robotId, profileLabel, items: [snap],
    hash8: snapshotContentHash8(spec.id, robotId, profileLabel, [snap]),
    snapshotForError: snap,
  })
  if ('exit' in w) return w.exit

  let r: CallResult
  try {
    r = await call(spec, body, { credentials: creds })
  } catch (e) {
    return failTagged(e, spec, undefined, { snapshot: snap, snapshotFile: w.path })
  }
  return ok({ data: r.payload ?? null }, {
    field_notes: kbEditNosimFieldNotes(),
    endpoint: spec.id,
    applied: body,
    unverified_endpoint: true,
    snapshot: sanitizeDeepForOutput(snap),
    snapshot_file: w.path,
  })
}

// ─────────────────────────── kb channel-answer ───────────────────────────

const CHANNEL_ANSWER_CONFIRM_HINT =
  '这是对知识库条目渠道规则答案的写操作。**必须由人类确认**后再执行 —— 不要自动追加 --yes。'
  + CONFIRM_HINT_TAIL
  + '⚠️ --clear-answers 会清空该条目的全部渠道规则答案（发送空数组）；'
  + '读侧 channelAnswer 与写侧 channelAnswers 形态不同，快照里的规则答案仅供人工参考。'

export async function kbChannelAnswer(argv: string[], usageText: string): Promise<number> {
  const flags = [...GLOBAL_FLAGS, ...CHANNEL_ANSWER_FLAGS]
  const ph = parseAndHelp(argv, flags, 'kb channel-answer', usageText)
  if (ph.exit !== undefined) return ph.exit
  const parsed = ph.parsed

  let robotId: number
  let knowledgeId: number
  let answers: unknown[]
  try {
    requireFlags(parsed.values, ['--robot-id', '--knowledge-id'])
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    knowledgeId = parsePositiveInt(parsed.values.get('--knowledge-id')!, '--knowledge-id')
    const parsedAnswers = parseAnswersFlags(parsed, 'doc')
    if (parsedAnswers === undefined) {
      throw new ValueFlagError(
        '--answers-json 与 --clear-answers 必须给一个（本命令只改渠道规则答案：'
        + '--answers-json <JSON数组> 原样透传，或 --clear-answers 发送空数组清空）',
      )
    }
    answers = parsedAnswers
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const spec = byId('ai.knowledge.editChannelAnswer')
  const rc = resolveProfileAndCreds(parsed, spec)
  if (rc.exit !== undefined) return rc.exit
  const { profileInput, creds } = rc

  const detail = await readDetailSnapshot(robotId, knowledgeId, creds)
  if (!detail.ok) return detail.exit
  const snap = detail.snapshot

  const body: Record<string, unknown> = {
    robotId, knowledgeId, ruleType: 1, channelAnswers: answers,
  }
  try {
    assertNoControlChars(body, SUBJECT)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  try {
    assertConfirmed(spec, parsed.bools.has('--yes'))
  } catch (e) {
    return handleGateError(e, spec, {
      preview: body,
      snapshot: snap,
      hint: CHANNEL_ANSWER_CONFIRM_HINT,
      ...(profileInput !== undefined ? { profile: profileInput } : {}),
    })
  }

  const profileLabel = rc.profileLabel
  const w = writeSnapshotOrFail({
    spec, robotId, profileLabel, items: [snap],
    hash8: snapshotContentHash8(spec.id, robotId, profileLabel, [snap]),
    snapshotForError: snap,
  })
  if ('exit' in w) return w.exit

  let r: CallResult
  try {
    r = await call(spec, body, { credentials: creds })
  } catch (e) {
    return failTagged(e, spec, undefined, { snapshot: snap, snapshotFile: w.path })
  }
  return ok({ data: r.payload ?? null }, {
    field_notes: kbChannelAnswerFieldNotes(),
    endpoint: spec.id,
    applied: body,
    unverified_endpoint: true,
    snapshot: sanitizeDeepForOutput(snap),
    snapshot_file: w.path,
  })
}

// ─────────────────────────── kb delete ───────────────────────────

const DELETE_CONFIRM_HINT =
  '这是对知识库条目的批量删除写操作（不可逆）。**必须由人类确认**后再执行 —— 不要自动追加 --yes。'
  + CONFIRM_HINT_TAIL
  + '⚠️ 首次（无 --yes）已读取每个 id 的当前内容并给出 error.snapshot_hash：确认后重跑必须带 --yes 与 '
  + '--confirm-snapshot <hash>（取 error.snapshot_hash）。'
  + '⚠️ 若目标内容在确认后被修改，重跑会退出 4 并给出新的 snapshot_hash，需要人类重新确认当前内容。'
  + '⚠️ 指纹覆盖 getDetail 可见字段（含 updateTime）——若服务端存在连 updateTime 都不变的不可见变更'
  + '（例如只改有效期窗口），指纹检测不到。'
  + '⚠️ 指纹只比对发送前重新读取的内容：N 次读取之间以及读取后到删除请求之间的并发修改'
  + '（API 没有版本条件可检测）无法拦截，需租户侧串行维护。'
  + '⚠️ 指纹绑定凭证身份（本次实际发送所用 appKey 的 sha256 摘要；不回显也不落盘 appKey 原文）：'
  + '确认与 --yes 重跑之间，只要 appKey（凭证身份）或档位标签（--profile / QIYU_PROFILE / 配置 defaultProfile）'
  + '任一变了就 hash 不符 → 退出 4 重新确认，不会把删除发到另一租户的同一 robotId；'
  + '在环境凭证与文件凭证之间切换来源时只有 appKey 或标签因此不同才失配'
  + '（同一 appKey + 同一标签 = 同一租户 → 确认继续有效，不会误拒合法确认）；'
  + '只换 QIYU_APP_SECRET 不换 appKey 视为同一应用（身份不变，不触发重新确认）。'

export async function kbDelete(argv: string[], usageText: string): Promise<number> {
  const flags = [...GLOBAL_FLAGS, ...DELETE_FLAGS]
  const ph = parseAndHelp(argv, flags, 'kb delete', usageText)
  if (ph.exit !== undefined) return ph.exit
  const parsed = ph.parsed
  const yes = parsed.bools.has('--yes')

  let robotId: number
  let ids: number[]
  let confirmSnapshot: string | undefined
  try {
    requireFlags(parsed.values, ['--robot-id', '--confirm-delete'])
    const rawIds = parsed.multi.get('--knowledge-id')
    if (rawIds === undefined || rawIds.length === 0) {
      throw new ValueFlagError('缺少必填参数：--knowledge-id（可重复，1..10 个）')
    }
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    ids = rawIds.map((r) => parsePositiveInt(r, '--knowledge-id'))
    if (ids.length > MAX_DELETE_IDS) {
      throw new ValueFlagError(`--knowledge-id 一次最多 ${MAX_DELETE_IDS} 个（收到 ${ids.length} 个）—— 请分批调用`)
    }
    const seen = new Set<number>()
    const dup: number[] = []
    for (const id of ids) {
      if (seen.has(id)) { if (!dup.includes(id)) dup.push(id) } else seen.add(id)
    }
    if (dup.length > 0) {
      throw new ValueFlagError(
        `--knowledge-id 含重复 id（${dup.join('、')}）—— 不去重：确认的 id 数必须与实际删除的一致，请去掉重复项`,
      )
    }
    const confirmDelete = parsePositiveInt(parsed.values.get('--confirm-delete')!, '--confirm-delete')
    if (confirmDelete !== ids.length) {
      throw new ValueFlagError(
        `--confirm-delete ${confirmDelete} 与 --knowledge-id 的个数（${ids.length}）不一致 —— 它必须等于本次要删除的 id 个数`,
      )
    }
    confirmSnapshot = parsed.values.get('--confirm-snapshot')
    if (yes && confirmSnapshot === undefined) {
      throw new ValueFlagError(
        '--yes 重跑时必须同时给 --confirm-snapshot <hash>（取上一轮 preview 的 error.snapshot_hash）'
        + '—— 无 --yes 的确认阶段不需要它',
      )
    }
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const spec = byId('ai.knowledge.deleteKnowledges')
  const rc = resolveProfileAndCreds(parsed, spec)
  if (rc.exit !== undefined) return rc.exit
  const { profileInput, creds } = rc

  const detailSpec = byId('ai.knowledge.getDetail')
  const entries: Array<{ id: number; data: Record<string, unknown> }> = []
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!
    let d: CallResult
    try {
      d = await call(detailSpec, { robotId, knowledgeId: id }, { credentials: creds })
    } catch (e) {
      return failTagged(e, detailSpec,
        `delete 快照读取 id=${id} 失败（第 ${i + 1}/${ids.length} 个），整单拒发（未发出任何写请求）`)
    }
    if (d.notFound) {
      return fail({
        code: 'not_found', kind: 'param', retryable: false,
        message: `delete 的第 ${i + 1}/${ids.length} 个目标 id=${id} 读不到详情（getDetail 返回空）`
          + '—— 常见成因：① 相似问 id（服务端只接受标准问 id）或 id 不存在；'
          + '② 上一次 delete 可能已经生效（重复确认或换了一个删过的 id）。整单拒发，未发出任何写请求',
        hint: 'knowledgeId 必须是存在的标准问 id。用 qiyu kb search 核对该 id 是否还在，'
          + '再从列表里去掉已删除的 id 后重试；改动后的目标集要重新走确认（--confirm-delete 与 snapshot 一并更新）',
      })
    }
    if (d.payload === null || typeof d.payload !== 'object' || Array.isArray(d.payload)) {
      return fail({
        code: 'unexpected_shape', kind: 'unknown', retryable: false,
        message: `delete 快照读取 id=${id} 的 data 不是对象 —— 整单拒发，未发出任何写请求`,
        hint: '服务端响应形状与文档不符 —— 先用 qiyu kb detail 复核该 id 的返回',
      })
    }
    entries.push({ id, data: d.payload as Record<string, unknown> })
  }
  const snapshots = entries.map((en) => en.data)
  const profileLabel = rc.profileLabel
  // 凭证身份在指纹内（Codex recheck14 P1）：只从同一次解析产出的 creds 取 appKey 摘要，
  // 确认与 --yes 重跑之间，**appKey（凭证身份）或档位标签任一变了** → 重算 hash 不符 → 退出 4，
  // 而不是删到另一租户；同一 appKey + 同一标签（同一租户）时两者都没变 → 确认继续有效。
  const snapshotHash = computeSnapshotHash(robotId, profileLabel, credentialIdentityOf(creds.appKey), entries)
  const body: Record<string, unknown> = { robotId, knowledgeIds: ids }
  // 防御性对称（2026-12-17 审计 D5）：本命令的 body 只有数字，当前无可注入的字符串 ——
  // 但防线的价值在**将来**（若 ids 换成含字符串的载体、或有人复用这段组装），
  // 与其他写命令一样在确认闸门前扫一遍，避免「别的命令扫了、这条漏了」的分叉。
  try {
    assertNoControlChars(body, SUBJECT)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  try {
    assertConfirmed(spec, yes)
  } catch (e) {
    return handleGateError(e, spec, {
      preview: body,
      snapshot: snapshots,
      snapshotHash,
      hint: DELETE_CONFIRM_HINT,
      ...(profileInput !== undefined ? { profile: profileInput } : {}),
    })
  }

  if (yes && confirmSnapshot !== snapshotHash) {
    return fail({
      code: 'confirm_required', kind: 'needs_confirmation', retryable: false,
      message: `--confirm-snapshot 与重新读取的内容指纹不符（收到 ${confirmSnapshot}，新鲜计算 ${snapshotHash}）`
        + '—— 目标内容在确认后被修改过，或 hash 属于别的目标/档位/凭证身份（换了 appKey）。'
        + '未发出任何写请求，需要重新确认',
      hint: '把新的 error.preview / error.snapshot / error.snapshot_hash 交给人类重新确认；不要自动改用新 hash 重试。'
        + '若本轮换了 appKey 或档位标签（换 --profile/改 defaultProfile），先回到与预览同一套凭证和档位再跑'
        + '——否则人类批准的对象与要删的对象已经不是同一个',
      confirmRequired: true, target: spec.id,
      preview: body, snapshot: snapshots, snapshotHash,
      ...(profileInput !== undefined ? { profile: profileInput } : {}),
    })
  }

  const w = writeSnapshotOrFail({
    spec, robotId, profileLabel, items: snapshots,
    hash8: snapshotHash.slice(0, 8), snapshotForError: snapshots,
  })
  if ('exit' in w) return w.exit

  let r: CallResult
  try {
    r = await call(spec, body, { credentials: creds })
  } catch (e) {
    return failTagged(e, spec, undefined, { snapshot: snapshots, snapshotFile: w.path })
  }

  const payload = r.payload
  const requestedSet = new Set(ids)
  let result: Record<string, unknown>
  let warning: string | undefined
  if (Array.isArray(payload) && payload.every((x) =>
    typeof x === 'number' && Number.isInteger(x) && requestedSet.has(x))
    && new Set(payload as number[]).size === payload.length
    && payload.length <= ids.length) {
    const failed = payload as number[]
    result = { status: 'ok', requested: ids.length, deleted: ids.length - failed.length, failed }
  } else {
    result = { status: 'unknown' }
    warning = '写响应未实测，无法判定哪些删除成功——用 kb search/detail 复核'
      + '（响应形状不符合「失败 id 的整数数组、无重复、数量不超过请求数且全部在请求集合内」的预期）'
  }

  return ok({ data: r.payload ?? null }, {
    field_notes: kbDeleteFieldNotes(),
    endpoint: spec.id,
    applied: body,
    unverified_endpoint: true,
    snapshot: sanitizeDeepForOutput(snapshots),
    snapshot_file: w.path,
    result,
    ...(warning !== undefined ? { warning } : {}),
  })
}

// ─────────────────────────── 分派表 ───────────────────────────
export const KB_WRITE_HANDLERS: Record<string, (argv: string[], usageText: string) => Promise<number>> = {
  add: kbAdd,
  edit: kbEdit,
  'edit-nosim': kbEditNosim,
  'channel-answer': kbChannelAnswer,
  delete: kbDelete,
}
