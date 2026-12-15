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
import { nonEmptyValue } from '../core/config.js'
import type { QiyuError } from '../core/errors.js'
import type { Credentials } from '../core/credentials.js'
import { currentCredentialEnv, profileFlagProblem, resolveCredentialsUsingFile } from './credentials-source.js'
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
  computeSnapshotHash, snapshotContentHash8, writeSnapshotFile,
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

export const KB_WRITE_SPECS: CommandSpec[] = [
  { path: ['kb', 'add'], flags: [...GLOBAL_FLAGS, ...ADD_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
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

function profileLabelOf(profileInput: string | undefined): string {
  if (profileInput !== undefined) return profileInput
  return nonEmptyValue(process.env.QIYU_PROFILE) ?? 'default'
}

/** 凭证档位前置校验 + 凭证解析（spec §4.7）；返回 exit 时调用方直接返回该退出码。 */
function resolveProfileAndCreds(
  parsed: ParsedValueFlags, spec: EndpointSpec,
):
  | { exit: number }
  | { exit?: undefined; profileInput: string | undefined; creds: Credentials } {
  const profileInput = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profileInput)
  if (profileProblem !== undefined) return { exit: usageFail(profileProblem.message, profileProblem.hint) }
  const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), { profile: profileInput })
  if (!credOutcome.ok) {
    return {
      exit: fail({
        ...credOutcome.error,
        unverifiedEndpoint: { id: spec.id, verified: spec.verified === true },
      }),
    }
  }
  return { profileInput, creds: credOutcome.creds }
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

// 占位：供 kb.ts 分派（后续任务逐步补全）
export const KB_WRITE_HANDLERS: Record<string, (argv: string[], usageText: string) => Promise<number>> = {
  add: kbAdd,
}
