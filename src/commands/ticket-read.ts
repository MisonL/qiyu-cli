// src/commands/ticket-read.ts —— 工单实时读命令族（design 2026-12-09，锁定 v15）。
//
// 定位：把工单六个已实测只读端点包成 Agent 直接可用的命令（与 `kb` 族同构的实时语义层）。
// 本文件当前交付 `search`；get/list/logs/filters/count 按实施计划后续任务追加。
//
// 相对 `api call` 的增量价值（设计稿 §1）：
//   · 双时间轴的**语义**校验 —— 手工 body 能把 `opEnd: 0`、倒序对发出去并拿到合法的
//     全量 `code:200`（实测 2885 条），也能把早于 now−31d 的 opStart 发出去而静默少取；
//   · 容器形态校验 —— `{total: 9007199254740991.1}` 会被 `JSON.parse` 舍入成整数后
//     通过「非负安全整数」检查，本命令按**原始数词**拒绝；
//   · 短读判据与手动翻页固定窗（`meta.resolved_range`）。
//
// 红线（设计稿 §4.7）：只读、无 `assertConfirmed`/`--yes`；不 import store/sync/query
// （零 DuckDB）；限流出口**不消费本地回退建议**（§4.6：本地库与凭证的租户归属无法
// 确认，抑制而非猜测）。
import { byId } from '../core/registry/index.js'
import type { EndpointSpec } from '../core/registry/index.js'
import { call } from '../core/http.js'
import type { CallResult } from '../core/http.js'
import type { QiyuError } from '../core/errors.js'
import { DAY_MS, parseTimePoint, shanghaiIso } from '../core/time.js'
import { scanTopLevelValueToken } from '../core/envelope.js'
import { resolveCredentialsUsingFile, currentCredentialEnv, profileFlagProblem } from './credentials-source.js'
import { mapThrownToExit } from './api.js'
import { ok, fail, usageFail, sanitizeControlChars, describeArgs, setPretty, EXIT } from '../output.js'
import {
  GLOBAL_FLAGS, helpArgsError, prettyAfterSubcommand, prettyPositionalProblem, REJECTED_FLAGS,
} from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parseValueFlags, parsePositiveInt, parseNonNegativeInt, ValueFlagError } from './value-flags.js'

/** `search` 的业务 flag；顺序即「可用：」文案的顺序。
 * ⚠️ **不声明** `--db`/`--backend`：search 全 id、不打开/查询业务库，留一个死参数
 * 等于给 Agent 一个假的控制手段（设计稿 §3）。`--profile` 声明但**仅凭证选档**
 * （帮助文案写明）——否则写命令 `--profile beta` 之后复核命令无法用同一档锁定租户。 */
const SEARCH_FLAGS: FlagSpec[] = [
  { name: '--since', kind: 'value' },
  { name: '--until', kind: 'value' },
  { name: '--op-since', kind: 'value' },
  { name: '--op-until', kind: 'value' },
  { name: '--status', kind: 'value' },
  { name: '--template-id', kind: 'value' },
  { name: '--limit', kind: 'value' },
  { name: '--offset', kind: 'value' },
  { name: '--profile', kind: 'value' },
]

/**
 * 命令契约（F 组 D4）：`skill check` 据此判断 skill 正文里的 `qiyu ticket …` 是否真的存在。
 * `flags` 是**完整接受集**（含全局 flag）。无位置参数（id 一律走 flag，与 `kb` 族同因）。
 */
export const TICKET_READ_SPECS: CommandSpec[] = [
  { path: ['ticket', 'search'], flags: [...GLOBAL_FLAGS, ...SEARCH_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
]

const TICKET_READ_USAGE = `用法：qiyu ticket search [参数]

  qiyu ticket search [--since <时间>] [--until <时间>]
                     [--op-since <时间> --op-until <时间>]
                     [--status <n>] [--template-id <n>] [--limit <n>] [--offset <n>] [--profile <档>]

两条时间轴（二选一，合用会被拒）：
  --since / --until       创建时间轴（请求参数 start/end）。两端都不给且未开 op 轴 →
                          默认窗 [now−30d, now] 显式发送；只给 --since → end=now；
                          只给 --until → start=until−30d
  --op-since / --op-until 操作时间轴（请求参数 opStart/opEnd）。必须成对给出 ——
                          实测缺一端时服务端静默返回全量；跨度 ≤ 90 天；
                          opStart 不得早于 now−31d（更早会被服务端静默钳制）

时间取值：Nd（近 N 天）、yesterday（上海昨日 00:00）、YYYY-MM-DD（上海该日 00:00）、
完整 ISO 8601（无时区后缀按 Asia/Shanghai 解释）

--status       工单状态（原样透传，不校验枚举；0 是合法值）
--template-id  模板 id（正整数）
--limit        每页条数，默认 100，上限 500（实测服务端对更大的值静默钳到 500）
--offset       偏移量，默认 0（非负整数，恒显式发送）
--profile      仅凭证选档：只决定用配置里的哪份凭证，不读写本地库。
               与环境凭证（QIYU_APP_KEY/QIYU_APP_SECRET 任一非空）同时给出会报用法
               错误 —— 环境凭证恒覆盖配置档位，两者同给会指向不同租户

手动翻页：首屏响应带 meta.resolved_range；后续页把它的端点按首屏激活的轴原样传回
（创建轴 → --since/--until，op 轴 → --op-since/--op-until），窗口才不随当前时钟漂移。
限流：本命令不回退本地库（本地库与凭证的租户归属无法确认）——稍后再试或缩小时间窗。

出错时 stdout 是 {"ok":false,"error":{code,kind,retryable,message,hint?}}；按 kind 分支，不要按 code。
退出码：0 成功 · 1 业务错误 · 2 用法错误 · 3 网络错误
`

/** 跨度硬限（设计稿 §4.1：两轴同为 90 天；91 天分别报 14004 的两种措辞）。 */
const MAX_SPAN_MS = 90 * DAY_MS
/** op 轴起点下界（now−31d；更早被服务端静默钳制，§10.1 二分实测 saturate）。 */
const OP_START_FLOOR_MS = 31 * DAY_MS
/** 边界带宽度（now−31d ≤ opStart < now−30d：请求抵达时服务端时钟已推进，边界数据可能被钳掉）。 */
const OP_BAND_MS = 30 * DAY_MS
/** 缺省窗宽度（都不给且 op 轴关闭时的默认窗；`--until` 单给时的回锚宽度）。 */
const DEFAULT_WINDOW_MS = 30 * DAY_MS
/** `--limit` 的 CLI 默认（实测 500 精确兑现：501→500、1000→500，设计稿 §4.3）。 */
const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

/** `planSearchWindow` 的产物：请求体（轴键 + 其余参数由调用方补齐）、同轴回显、警告。 */
interface SearchPlan {
  body: Record<string, unknown>
  resolvedRange: Record<string, string>
  warnings: string[]
}

/** 天数渲染（错误文案用；保留毫秒级差异，90d+1ms 不能显示成「90 天」）。 */
function fmtSpan(ms: number): string {
  return `${(ms / DAY_MS).toFixed(4).replace(/\.?0+$/, '')} 天`
}

/** 单点时间 flag 解析（`parseTimePoint` 的用法错误包装）。 */
function parsePoint(raw: string, flag: string, now: number): number {
  const t = parseTimePoint(raw, () => now)
  if (t === null) {
    throw new ValueFlagError(
      `${flag} 无法解析：${describeArgs([raw])}。支持 Nd（近 N 天）、yesterday、`
      + 'YYYY-MM-DD（上海该日 00:00）、完整 ISO 8601（无时区后缀按 Asia/Shanghai）',
    )
  }
  return t
}

/** 端点必须是有限正数（epoch ISO 合法解析为 0，但服务端会当缺省/零宽处理）。 */
function assertPositiveEndpoint(t: number, flag: string): void {
  if (Number.isFinite(t) && t > 0) return
  throw new ValueFlagError(
    `${flag} 解析结果不是正数时间戳（${t}）：epoch ISO（1970-01-01T00:00:00Z）虽然能合法`
    + '解析为 0，但服务端会把它当作缺省/零宽处理 —— 本命令拒绝发送',
  )
}

/**
 * 两轴时间合成与校验（设计稿 §4.1；冻结时钟 `now` 由调用方取一次）。
 *
 * 合成规则（createTime 轴）：
 *   · 都不给且 op 轴关闭 → 默认窗 [now−30d, now] **显式发送**；
 *   · 只给 --since → end=now；只给 --until → start=until−30d（缺省锚在已给那端）；
 *   · 都不给且 op 轴开启 → createTime 轴**关闭**，请求体不含 start/end（纯 op 查询）。
 * 任一违例抛 `ValueFlagError`（调用方转 usage，fetch 零调用）。
 */
function planSearchWindow(values: Map<string, string>, now: number): SearchPlan {
  const since = values.get('--since')
  const until = values.get('--until')
  const opSince = values.get('--op-since')
  const opUntil = values.get('--op-until')
  const hasCreate = since !== undefined || until !== undefined
  const hasOp = opSince !== undefined || opUntil !== undefined

  if (hasCreate && hasOp) {
    throw new ValueFlagError(
      '--since/--until（创建时间轴）与 --op-since/--op-until（操作时间轴）不能同时使用：'
      + '两轴合用的服务端语义没有任何实测，本命令拒绝猜测。按操作时间找工单请只给 op 轴；'
      + '复核一张已知工单用 `qiyu ticket get` / `qiyu ticket logs`',
    )
  }

  const body: Record<string, unknown> = {}
  const resolvedRange: Record<string, string> = {}
  const warnings: string[] = []

  if (hasOp) {
    if (opSince === undefined || opUntil === undefined) {
      const given = opSince !== undefined ? '--op-since' : '--op-until'
      throw new ValueFlagError(
        `op 轴必须成对给出：${given} 已给出而另一端缺失。实测缺 opEnd（或 opEnd 为 0）时`
        + '服务端会静默忽略整个 op 窗口、返回全量（2885 条），响应仍是合法的 code:200 —— '
        + '本命令拒绝发送这种查询',
      )
    }
    const opStart = parsePoint(opSince, '--op-since', now)
    const opEnd = parsePoint(opUntil, '--op-until', now)
    assertPositiveEndpoint(opStart, '--op-since')
    assertPositiveEndpoint(opEnd, '--op-until')
    if (opStart >= opEnd) {
      throw new ValueFlagError(
        '操作时间窗必须严格递增：opStart 必须小于 opEnd'
        + `（当前 opStart=${shanghaiIso(opStart)}，opEnd=${shanghaiIso(opEnd)}）。`
        + '零宽窗（opStart=opEnd）同样会被服务端忽略并返回全量 —— 本命令拒绝发送',
      )
    }
    if (opEnd - opStart > MAX_SPAN_MS) {
      throw new ValueFlagError(
        `操作时间窗跨度 ${fmtSpan(opEnd - opStart)} 超过 90 天上限`
        + '（服务端硬限：91 天即报 14004 opTime range over limit）—— 请切片后重试',
      )
    }
    if (opStart < now - OP_START_FLOOR_MS) {
      throw new ValueFlagError(
        '--op-since 早于 now−31d：服务端会把更早的 opStart 静默钳到 31 天前'
        + '（不报错、响应照常、数据无声缺失）—— 本命令拒绝发送。请把 opStart 抬到 '
        + 'now−31d 之内，或改用创建时间轴（--since/--until）',
      )
    }
    if (opStart < now - OP_BAND_MS) {
      // 边界带（设计稿 §4.1）：允许但附业务警告 —— 请求抵达时服务端 now 已推进，
      // 31d 钳制下界可能越过给定 opStart，边界附近的数据被静默截断。
      warnings.push(
        '--op-since 贴近服务端 31d 钳制下界（now−31d ≤ opStart < now−30d）：请求抵达时'
        + '服务端时钟已推进，边界数据仍可能被静默截断。首屏取数建议从 now−30d 内起；'
        + '手动翻页一旦触及下界被拒，缩窗从 offset 0 重跑，不要拼接两次结果',
      )
    }
    body.opStart = opStart
    body.opEnd = opEnd
    resolvedRange.op_start = shanghaiIso(opStart)
    resolvedRange.op_end = shanghaiIso(opEnd)
  } else {
    let start: number
    let end: number
    if (since !== undefined && until !== undefined) {
      start = parsePoint(since, '--since', now)
      end = parsePoint(until, '--until', now)
    } else if (since !== undefined) {
      start = parsePoint(since, '--since', now)
      end = now
    } else if (until !== undefined) {
      end = parsePoint(until, '--until', now)
      start = end - DEFAULT_WINDOW_MS
    } else {
      // 默认窗显式发送（文档称不传 start 默认 30 天；显式化消除「默认到底是多少」的歧义）。
      start = now - DEFAULT_WINDOW_MS
      end = now
    }
    assertPositiveEndpoint(start, '--since')
    assertPositiveEndpoint(end, '--until')
    if (start >= end) {
      throw new ValueFlagError(
        '创建时间窗必须严格递增：start 必须小于 end'
        + `（当前 start=${shanghaiIso(start)}，end=${shanghaiIso(end)}）。`
        + '零宽窗没有查询意义 —— 只给 `--since 0d` 时 end=now 与 start 相等，需要窗口请给具体时刻',
      )
    }
    if (end - start > MAX_SPAN_MS) {
      throw new ValueFlagError(
        `创建时间窗跨度 ${fmtSpan(end - start)} 超过 90 天上限`
        + '（服务端硬限：91 天即报 14004 Time range over limit）—— 请切片后重试',
      )
    }
    body.start = start
    body.end = end
    resolvedRange.start = shanghaiIso(start)
    resolvedRange.end = shanghaiIso(end)
  }
  return { body, resolvedRange, warnings }
}

/** 读族容器校验失败 → 形态漂移（kind internal，retryable:false，设计稿 §6）。 */
function driftError(message: string): QiyuError {
  return { code: 'internal', kind: 'internal', retryable: false, message }
}

/** 合法 JSON 整数词法（无前导零/小数点/指数/符号）—— `total` 原始数词的唯一判据。 */
const INT_LEXICAL = /^(0|[1-9]\d*)$/

/** 原始词回显截断（字符串值可能是整段载荷，别把 100KB 塞进错误消息）。 */
function shortToken(token: string): string {
  return token.length > 40 ? `${token.slice(0, 40)}…` : token
}

interface TicketsPage { total: number; tickets: unknown[] }

/**
 * `{total, tickets}` 容器校验（设计稿 §6）：
 *   · `total` 在**原始报文**（`CallResult.messageText`，shape C 的内层原文）上按解码后
 *     键名扫描取值 token —— `JSON.parse` 会把 `9007199254740991.1` 舍入成整数、把
 *     `-1e-400` 舍成 `-0`（序列化成 0），只看解析结果无法拒绝这类静默舍入；
 *   · 重复 `total` 键（含转义拼写同名）拒绝 —— `JSON.parse` 只保留最后一个，
 *     取首个 token 校验的会是一份没被消费的原词；
 *   · `tickets` 必须是数组。
 * 载荷本身**原样透传**（调用方用 `r.payload`，不用本函数的返回值）。
 */
function ticketsPageOf(r: CallResult): TicketsPage {
  const scanned = scanTopLevelValueToken(r.messageText, 'total')
  if (scanned.kind === 'not_object') {
    throw driftError('响应形态漂移：内层报文不是 JSON 对象（ticket.search 应返回 {total, tickets}）')
  }
  if (scanned.kind === 'missing') {
    throw driftError('响应形态漂移：内层报文缺少 total 键（ticket.search 应返回 {total, tickets}）')
  }
  if (scanned.kind === 'duplicate') {
    throw driftError(
      '响应形态漂移：内层报文的 total 键重复（含转义拼写同名键）—— JSON.parse 只保留最后一个，'
      + '无法判定哪份是服务端真值',
    )
  }
  if (!INT_LEXICAL.test(scanned.token)) {
    throw driftError(
      `响应形态漂移：total 的原始数词不是非负整数（原始词 ${shortToken(scanned.token)}）—— `
      + 'JSON.parse 会把小数/指数形态静默舍入，本命令按原文拒绝',
    )
  }
  const total = Number(scanned.token)
  if (!Number.isSafeInteger(total)) {
    throw driftError(`响应形态漂移：total 超出安全整数范围（原始词 ${shortToken(scanned.token)}）`)
  }
  const payload = r.payload
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw driftError('响应形态漂移：内层载荷不是对象（ticket.search 应返回 {total, tickets}）')
  }
  const tickets = (payload as Record<string, unknown>)['tickets']
  if (!Array.isArray(tickets)) {
    throw driftError(
      '响应形态漂移：tickets 不是数组（ticket.search 应返回 {total, tickets}）',
    )
  }
  return { total, tickets }
}

/** 请求体 → `meta.applied`（键名 camelCase → snake_case；`opStart` ↔ `op_start`）。 */
function appliedOf(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body)) {
    out[k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = v
  }
  return out
}

/**
 * 读族错误出口：与 `api call` 共用 `mapThrownToExit`（限流/网络/鉴权/用法双通道同一实现），
 * **但限流分支整体抑制本地回退建议**（设计稿 §4.6）：
 *   · 本地库与本次凭证的租户归属无法确认（库可能由另一套凭证同步而来，档未配显式
 *     store.path 时还会落到多档共享的内置默认路径）——`switch_to_local`/`db tables`
 *     之类的建议会把 Agent 引到可能是**另一个租户**的数据上；
 *   · 实现方式：限流错误**不传 spec** 给 `mapThrownToExit`（该分支只在有 spec 时探测
 *     `localFallbackFor`），hint 追加原因句。其余 kind 照常带 spec（保留未实测信封标记）。
 * ⚠️ 本函数不做任何 `stat`（红线 §4.7：读族不消费本地回退，也就不需要探测库文件）。
 */
function mapReadThrownToExit(e: unknown, spec: EndpointSpec | undefined, command: string): number {
  const err = e as Partial<QiyuError>
  if (err.kind !== 'rate_limit') return mapThrownToExit(e, spec)
  const reason = '本地库与本次凭证的租户归属无法确认，本命令不提供本地回退'
    + (command === 'search' ? '；稍后再试，或缩小时间窗重试' : '；稍后再试')
  const hint = err.hint !== undefined && err.hint !== '' ? `${err.hint}。${reason}` : reason
  return mapThrownToExit({ ...err, hint })
}

/**
 * 图例：`ticket search` 的 data 与 meta 键（设计稿 §6 输出契约）。
 * 形态约束：不含 `**`、换行与 `；`（reverse 守卫的形态清单会收录本函数）。
 */
export function ticketSearchFieldNotes(): Record<string, string> {
  return {
    total: '本窗口内匹配的工单总数（服务端按自己时钟计算）。分页时 total 跨页漂移只发生在两次'
      + '调用之间，单次调用观测不到 —— 两次 total 不一致说明遍历期间上游数据变更，'
      + '不要拼接两次结果，重跑',
    tickets: '本页的工单行（不透明厂商对象，行内字段以响应为准、不裁剪）。翻页按「返回行数」'
      + '推进 offset，不按投影后的行数',
    endpoint: '本次调用的接口 id',
    applied: '本次实际发送的请求体参数（键名转 snake_case，含默认值）—— 用来把结果与请求对上。'
      + '手动翻页时按首屏激活的轴把它作为下一屏的 flag 输入',
    'applied.start': '创建时间轴窗口起点（epoch 毫秒）。未出现 = 本次走操作时间轴（op 轴）',
    'applied.end': '创建时间轴窗口终点（epoch 毫秒）。未出现 = 本次走 op 轴',
    'applied.op_start': '操作时间轴窗口起点（epoch 毫秒）。未出现 = 本次走创建时间轴',
    'applied.op_end': '操作时间轴窗口终点（epoch 毫秒）。未出现 = 本次走创建时间轴',
    'applied.status': '本次的状态筛选值（原样透传，不校验枚举）。未出现 = 未按状态筛选',
    'applied.template_id': '本次的模板筛选值。未出现 = 未按模板筛选',
    'applied.limit': '本次请求的每页条数（CLI 默认 100，上限 500）',
    'applied.offset': '本次请求的偏移量（恒显式发送，含 0）',
    resolved_range: '本次发出的时间窗（上海时区 ISO 8601，按轴排他）：创建轴含 start/end，'
      + 'op 轴含 op_start/op_end。它是「发出的字节」而不是「服务端实际生效的窗口」'
      + '（31d 钳制按服务端时钟发生）。手动翻页必须复用第一页 resolved_range 的端点、'
      + '按首屏激活的轴原样传回（创建轴 → --since/--until，op 轴 → --op-since/--op-until）'
      + '—— 重新按相对时间计算会让窗口随当前时钟漂移',
    'resolved_range.start': '创建轴窗口起点（+08:00 ISO）。手动翻页原样传回 --since',
    'resolved_range.end': '创建轴窗口终点（+08:00 ISO）。手动翻页原样传回 --until',
    'resolved_range.op_start': 'op 轴窗口起点（+08:00 ISO）。手动翻页原样传回 --op-since',
    'resolved_range.op_end': 'op 轴窗口终点（+08:00 ISO）。手动翻页原样传回 --op-until',
    warnings: '本次的软告警（字符串数组，多条可并存、互不覆盖）。可能出现：① op 轴起点贴近 '
      + '31d 钳制下界（边界数据可能被服务端静默截断）。② 短读（返回 0 行但 offset < total '
      + '—— 单次调用能观测到的唯一失败形态，不保证服务端真的还有数据，反过来 total 不变'
      + '也可能漏项或重复）',
  }
}

async function ticketSearch(argv: string[]): Promise<number> {
  const spec = TICKET_READ_SPECS[0]!
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, spec.flags, { command: 'ticket search' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(TICKET_READ_USAGE)
      return EXIT.OK
    }
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  // 冻结一次时钟：四个时间 flag 与全部边界校验共用同一 now（设计稿 §4.1）。
  const now = Date.now()
  let plan: SearchPlan
  let status: number | undefined
  let templateId: number | undefined
  let limit = DEFAULT_LIMIT
  let offset = 0
  try {
    plan = planSearchWindow(parsed.values, now)
    const rawStatus = parsed.values.get('--status')
    if (rawStatus !== undefined) status = parseNonNegativeInt(rawStatus, '--status')
    const rawTemplate = parsed.values.get('--template-id')
    if (rawTemplate !== undefined) templateId = parsePositiveInt(rawTemplate, '--template-id')
    const rawLimit = parsed.values.get('--limit')
    if (rawLimit !== undefined) {
      limit = parsePositiveInt(rawLimit, '--limit')
      if (limit > MAX_LIMIT) {
        throw new ValueFlagError(
          `--limit 超出上限 ${MAX_LIMIT}（收到 ${limit}）：上限来自实测（服务端对 >500 的取值`
          + '静默钳到 500），本命令不替你静默降级',
        )
      }
    }
    const rawOffset = parsed.values.get('--offset')
    if (rawOffset !== undefined) offset = parseNonNegativeInt(rawOffset, '--offset')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  // 凭证上下文校验放在参数校验之后（参数错误先于环境错误；两者都是退出码 2）。
  const profile = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profile)
  if (profileProblem !== undefined) return usageFail(profileProblem.message, profileProblem.hint)

  const body: Record<string, unknown> = {
    ...plan.body,
    ...(status !== undefined ? { status } : {}),
    ...(templateId !== undefined ? { templateId } : {}),
    limit,
    offset,
  }

  let endpoint: EndpointSpec | undefined
  try {
    endpoint = byId('ticket.search')
    // ⚠️ `--profile` 必须传给凭证解析（与 store 侧同一选档；sync-run.ts:378 先例）——
    // 只按 QIYU_PROFILE 选档会让 `--profile beta` 静默失效、拿默认档凭证查另一租户。
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), { profile })
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    const page = ticketsPageOf(r)
    const warnings = [...plan.warnings]
    if (page.tickets.length === 0 && offset < page.total) {
      // 短读判据（与 sync 的 searchAllPages 同源）：不原地重试、不自动翻页，只报告。
      warnings.push(
        `本页返回 0 行，但 offset（${offset}）小于 total（${page.total}）：这是单次调用能`
        + '观测到的唯一失败形态，不原地重试。若 total 与上一页不一致，说明遍历期间上游'
        + '数据变更，不要拼接两次结果，重跑',
      )
    }
    return ok(r.payload, {
      endpoint: endpoint.id,
      field_notes: ticketSearchFieldNotes(),
      applied: appliedOf(body),
      resolved_range: plan.resolvedRange,
      ...(warnings.length > 0 ? { warnings } : {}),
    })
  } catch (e) {
    return mapReadThrownToExit(e, endpoint, 'search')
  }
}

export async function ticketReadCommand(argv: string[]): Promise<number> {
  setPretty(false) // 每条命令入口重置输出格式（同进程多次 run 不残留）。
  const [sub, ...rest] = argv
  if (sub === undefined) {
    // ⚠️ 可用子命令必须写进 message：usageFail 只把 message 打到 stderr，
    // hint 仅出现在 stdout 的 JSON 信封里（Agent 从 stderr 读到的是不完整信息）。
    return usageFail('用法：qiyu ticket <search> [参数]（`qiyu ticket --help` 查看全部）\n可用子命令：search')
  }
  if (sub === '--help' || sub === '-h') {
    const problem = helpArgsError(rest, TICKET_READ_SPECS.flatMap((sp) => sp.flags), '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(TICKET_READ_USAGE)
    return EXIT.OK
  }
  if (sub === '--pretty') {
    const problem = helpArgsError(rest, TICKET_READ_SPECS.flatMap((sp) => sp.flags))
    if (problem !== undefined) return usageFail(`${problem}。--pretty 不接受额外参数`)
    const badPos = prettyPositionalProblem(rest, TICKET_READ_SPECS)
    if (badPos !== undefined) return usageFail(badPos)
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(TICKET_READ_USAGE)
      return EXIT.OK
    }
    return usageFail(prettyAfterSubcommand('ticket'))
  }
  if (sub === 'search') return ticketSearch(rest)
  return usageFail(`未知子命令：${describeArgs([sub])}\n可用子命令：search`,
    '`qiyu ticket --help` 查看完整用法')
}
