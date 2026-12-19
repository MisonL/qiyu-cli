// src/commands/ticket-read.ts —— 工单实时读命令族（design 2026-12-09，锁定 v15）。
//
// 定位：把工单六个已实测只读端点包成 Agent 直接可用的命令（与 `kb` 族同构的实时语义层）。
// 本文件交付 `search` / `get` / `logs`（全 id、零开库）与 `list` / `filters` / `count`
// （名字解析路径惰性只读开库，数字 id 路径同样零开库）。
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
import { nonEmptyValue } from '../core/config.js'
import { DAY_MS, parseTimePoint, shanghaiIso } from '../core/time.js'
import { scanTopLevelValueToken } from '../core/envelope.js'
import { resolveCredentialsUsingFile, currentCredentialEnv, profileFlagProblem } from './credentials-source.js'
import { mapThrownToExit } from './api.js'
import { repairedWarningText } from './api-notes.js'
import { ok, fail, usageFail, sanitizeControlChars, describeArgs, setPretty, EXIT } from '../output.js'
import {
  GLOBAL_FLAGS, helpArgsError, prettyAfterSubcommand, prettyPositionalProblem, REJECTED_FLAGS, STORE_FLAGS,
} from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parseValueFlags, requireFlags, parsePositiveInt, parseNonNegativeInt, ValueFlagError } from './value-flags.js'
import { type Ctx, nameCtx, resolveRef } from './name-resolve-ctx.js'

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

/** `get`/`logs` 的业务 flag：全 id、零开库；`--profile` 同样仅凭证选档（见 SEARCH_FLAGS 注释）。 */
const ID_FLAGS: FlagSpec[] = [
  { name: '--ticket-id', kind: 'value' },
  { name: '--profile', kind: 'value' },
]

/** `list` 的业务 flag（存储定位三件套由 `STORE_FLAGS` 追加，设计稿 §3）。 */
const LIST_FLAGS: FlagSpec[] = [
  { name: '--staff', kind: 'value' },
  { name: '--filter-id', kind: 'value' },
  { name: '--limit', kind: 'value' },
  { name: '--offset', kind: 'value' },
]

/** `filters` 的业务 flag：`--staff` 可选（缺省 = 管理员视角）。 */
const FILTERS_FLAGS: FlagSpec[] = [
  { name: '--staff', kind: 'value' },
  { name: '--status', kind: 'value' },
]

/** `count` 的业务 flag。 */
const COUNT_FLAGS: FlagSpec[] = [
  { name: '--staff', kind: 'value' },
  { name: '--filter-id', kind: 'value' },
]

/**
 * 命令契约（F 组 D4）：`skill check` 据此判断 skill 正文里的 `qiyu ticket …` 是否真的存在。
 * `flags` 是**完整接受集**（含全局 flag）。无位置参数（id 一律走 flag，与 `kb` 族同因）。
 * `list`/`filters`/`count` 声明存储定位三件套（`STORE_FLAGS`）——名字解析要能指向非默认库；
 * `search`/`get`/`logs` 全 id、不声明 `--db`/`--backend`（不打开业务库，不留死参数）。
 */
export const TICKET_READ_SPECS: CommandSpec[] = [
  { path: ['ticket', 'search'], flags: [...GLOBAL_FLAGS, ...SEARCH_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['ticket', 'get'], flags: [...GLOBAL_FLAGS, ...ID_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['ticket', 'logs'], flags: [...GLOBAL_FLAGS, ...ID_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['ticket', 'list'], flags: [...GLOBAL_FLAGS, ...LIST_FLAGS, ...STORE_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['ticket', 'filters'], flags: [...GLOBAL_FLAGS, ...FILTERS_FLAGS, ...STORE_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['ticket', 'count'], flags: [...GLOBAL_FLAGS, ...COUNT_FLAGS, ...STORE_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
]

/** 组帮助/未知子命令文案里的可用子命令清单（派生自 specs，不另写一份）。 */
const READ_SUBCOMMANDS = TICKET_READ_SPECS.map((s) => s.path[1]).join('、')

/** 按子命令取声明（唯一事实源；索引硬编码会在追加子命令时静默错位）。 */
function readSpec(sub: string): CommandSpec {
  const spec = TICKET_READ_SPECS.find((s) => s.path[1] === sub)
  if (spec === undefined) throw new Error(`TICKET_READ_SPECS 缺少子命令 ${sub}`)
  return spec
}

/**
 * 读族六条的用法正文。**导出**给 `ticket.ts` 的组级帮助合并（`qiyu ticket --help`
 * 必须同时列出读写两族）—— 帮助文本只有这一份，组级不另写摘要（两套说法必然漂移）。
 */
export const TICKET_READ_USAGE = `用法：qiyu ticket <search|get|logs|list|filters|count> [参数]

  qiyu ticket search [--since <时间>] [--until <时间>]
                     [--op-since <时间> --op-until <时间>]
                     [--status <n>] [--template-id <n>] [--limit <n>] [--offset <n>] [--profile <档>]
  qiyu ticket get     --ticket-id <id> [--profile <档>]
  qiyu ticket logs    --ticket-id <id> [--profile <档>]
  qiyu ticket list    --staff <客服> --filter-id <id> [--limit <n>] [--offset <n>]
                      [--db <路径>] [--profile <档>] [--backend <名>]
  qiyu ticket filters [--staff <客服>] [--status 0|1]
                      [--db <路径>] [--profile <档>] [--backend <名>]
  qiyu ticket count   --staff <客服> --filter-id <id>
                      [--db <路径>] [--profile <档>] [--backend <名>]

get / logs（全 id、不打开本地库）：
  get   工单详情（{data:{…}} 原样透传，不裁剪厂商键；follower 在本端点是对象）
  logs  操作日志（根数组，时间降序、无分页；lastFinishTime 不能当完整动作历史）
  --ticket-id  工单 id（正整数）
  空形：get 的 data 为 null/缺键/空对象、logs 的 data 为空数组 → not_found:true + warning
  14106（bad ticketId）→ kind:param（工单不存在或 worksheet 参数无效）
  畸形 follower（整数键未加引号的历史数据）：get 会定点修复并标 repaired:true + warning，
  只表示外层重解析成功、不承诺数据语义无损

search 参数：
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

list / filters / count（保存视图查询；--staff 支持名字或数字 id）：
  list    某客服的某个过滤器（保存视图）下的工单页。--staff/--filter-id 必填；
          --limit 默认 50、上限 50（实测服务端对更大的值硬钳到 50，本命令不静默降级）；
          返回 0 行但 offset < total 时 meta.warning 带短读说明（不原地重试、不自动翻页）
  filters 过滤器（视图）列表。--staff 缺省 = 管理员视角、给定 = 该客服视角；
          --status 0=所有 / 1=已启用（筛视图，与客服状态同名不同义）；空数组 → not_found + warning
  count   某客服的某个过滤器下的工单数。data 是 {count:N} 包层；
          0 是正常业务答案（视图匹配 0 条），不是 not_found

--staff      客服名字（本地库快照解析）或数字 id。数字 id 零开库；名字解析零命中退出 2、
             重名 kind:ambiguous（candidates 交人类选定，不替 Agent 选）。快照归属无法确认
             （环境凭证在效、--db/QIYU_DB_PATH 覆盖库路径、或档未配显式 store.path 落
             多档共享的内置默认路径）时，meta.warning 带归属披露
--db         只影响本地库；相对路径按 HOME 解析（不是当前目录）
--backend    只影响本地库
--profile    以上三条命令里同时决定凭证与本地库的选档（两者取同一档），与 search/get/logs
             的「仅凭证」语义不同。与环境凭证（QIYU_APP_KEY/QIYU_APP_SECRET 任一非空）
             互斥，同给报用法错误（退出码 2）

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

/** `list` 的 limit 默认与硬上限（实测 51/100/500/1000 全部只返回 50，设计稿 §4.3）。 */
const LIST_DEFAULT_LIMIT = 50
const LIST_MAX_LIMIT = 50

/** `planSearchWindow` 的产物：请求体（轴键 + 其余参数由调用方补齐）、同轴回显、警告。 */
interface SearchPlan {
  body: Record<string, unknown>
  resolvedRange: Record<string, string>
  warnings: string[]
}

/** 天数渲染（错误文案用；保留毫秒级余量，90d+1ms 不能显示成「90 天」）。 */
function fmtSpan(ms: number): string {
  const days = Math.floor(ms / DAY_MS)
  const rest = ms - days * DAY_MS
  if (rest === 0) return `${days} 天`
  if (rest % 3_600_000 === 0) return `${days} 天 ${rest / 3_600_000} 小时`
  if (rest % 60_000 === 0) return `${days} 天 ${rest / 60_000} 分钟`
  if (rest % 1_000 === 0) return `${days} 天 ${rest / 1_000} 秒`
  return `${days} 天 ${rest} 毫秒`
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

/**
 * 原始词的安全描述（**不回显内容**）：`total`/`count` 的值位漂移时该 token 可能是
 * 任意文本（含客户 PII），错误文本只写形态类别与长度，不复制外部字节；需要原文时
 * 用 `api call` 诊断（与会话族的「上游正文不回显」同一条防线，2026-12-15 评审）。
 */
function tokenShape(token: string): string {
  const quoted = token.length >= 2 && token.startsWith('"') && token.endsWith('"')
  const body = quoted ? token.slice(1, -1) : token
  const kind = /^-?\d+\.\d+([eE][+-]?\d+)?$/.test(body)
    ? '小数'
    : /^-?\d+[eE][+-]?\d+$/.test(body) ? '指数'
      : /^-?\d+$/.test(body) ? '整数' : '非数字'
  return `${quoted ? '被引号包裹的' : ''}${kind}形态，长度 ${token.length}`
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
function ticketsPageOf(r: CallResult, endpointId: string): TicketsPage {
  const scanned = scanTopLevelValueToken(r.messageText, 'total')
  if (scanned.kind === 'not_object') {
    throw driftError(`响应形态漂移：内层报文不是 JSON 对象（${endpointId} 应返回 {total, tickets}）`)
  }
  if (scanned.kind === 'missing') {
    throw driftError(`响应形态漂移：内层报文缺少 total 键（${endpointId} 应返回 {total, tickets}）`)
  }
  if (scanned.kind === 'duplicate') {
    throw driftError(
      '响应形态漂移：内层报文的 total 键重复（含转义拼写同名键）—— JSON.parse 只保留最后一个，'
      + '无法判定哪份是服务端真值',
    )
  }
  if (!INT_LEXICAL.test(scanned.token)) {
    throw driftError(
      `响应形态漂移：total 的原始数词不是非负整数（${endpointId}；${tokenShape(scanned.token)}；原文不回显，诊断用 \`api call\`）—— `
      + 'JSON.parse 会把小数/指数形态静默舍入，本命令按原文拒绝',
    )
  }
  const total = Number(scanned.token)
  if (!Number.isSafeInteger(total)) {
    throw driftError(
      `响应形态漂移：total 超出安全整数范围（${endpointId}；${tokenShape(scanned.token)}）`,
    )
  }
  const payload = r.payload
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw driftError(`响应形态漂移：内层载荷不是对象（${endpointId} 应返回 {total, tickets}）`)
  }
  const tickets = (payload as Record<string, unknown>)['tickets']
  if (!Array.isArray(tickets)) {
    throw driftError(
      `响应形态漂移：tickets 不是数组（${endpointId} 应返回 {total, tickets}）`,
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
 * `--profile` 选档披露（search/get/logs 的 `applied` 图例共用同一句）。
 * 为什么必须进图例（设计稿 §3）：写命令用了 `--profile <档>` 的，复核命令若不带同一个
 * flag 会落到环境默认档 —— 把**另一租户的同 id 单据**当成复核结果，且输出里没有任何
 * 迹象表明选错了档。让 Agent 在 `meta.field_notes` 里直接读到这条纪律。
 */
const CREDENTIAL_SELECTION_NOTE = '⚠️ 凭证按 --profile 选档（仅凭证、绝不打开本地库）。'
  + '与环境凭证（QIYU_APP_KEY/QIYU_APP_SECRET 任一非空）互斥，同给拒发（退出码 2）。'
  + '未带该 flag 时按 QIYU_PROFILE/默认档选档 —— 写命令用了 --profile <档> 的，复核必须带'
  + '同一个 --profile <档>，否则会落到环境默认档、把另一租户的同 id 单据当成复核结果'

/**
 * `list`/`filters`/`count` 的存储定位披露（`applied` 图例共用同一句）：
 * 这三条命令的 `--profile` 同时决定凭证与本地库（两者取同一档），与 search/get/logs 的
 * 「仅凭证」语义不同 —— 不写进图例，Agent 会把「复核命令不带 --profile」的纪律套错。
 */
const STORE_SELECTION_NOTE = '⚠️ 本命令的 --profile 同时决定凭证与本地库的选档（两者取同一档），'
  + '与 search/get/logs 的「仅凭证」语义不同。--db/--backend 只影响本地库。'
  + '环境凭证（QIYU_APP_KEY/QIYU_APP_SECRET 任一非空）与 --profile 互斥，同给拒发（退出码 2）'

/**
 * 归属披露的恒含句（设计稿 §3）：`meta.warning` 与三个图例共用同一句，避免两处措辞漂移。
 * ⚠️ 不得含全角分号 `；` —— 它是警告叠加的拼接符（§6），披露句里出现会把
 * 「两因连接成一条」的段数判据弄错。
 */
/** 归属披露的句子：会话读族（session queue）也消费同一份——导出，不允许复制第二份。 */
export const ATTRIBUTION_SENTENCE = '快照归属无法确认，建议以当前凭证先 `sync run` 再解析，或直接用数字 id'

/** 归属不可确认的 `meta.warning` 披露（触发条件见 `attributionUnconfirmable`）。 */
export const ATTRIBUTION_WARNING = ATTRIBUTION_SENTENCE
  + '（触发原因：环境凭证在效、库路径被 --db/QIYU_DB_PATH 覆盖、或所在档未配置显式 '
  + 'store.path、落多档共享的内置默认路径 —— 本地库只承诺当前快照的内容，不承诺与本次请求同租户）'

/** 三个图例 `resolved` 的恒含句（§3：不承诺与本次请求同租户）。 */
export const ATTRIBUTION_LEGEND = '⚠️ 本地库只承诺「当前快照的内容」、不承诺与本次请求同租户。'
  + ATTRIBUTION_SENTENCE

/** `filters` 空数组的说明（§4.6：措辞限定在实测范围内）。 */
const FILTERS_EMPTY_WARNING = '响应 data 为空数组：是「该视角下没有可见的筛选器」还是别的'
  + '厂商语义未实测，可用管理员视角（不带 --staff）复核'

/**
 * 多因警告合成（§6）：按调用方给定的固定顺序用全角分号连接成**一条**字符串
 * （`meta.warning` 是单个字符串，不随条数变形）；缺席的原因跳过，全缺席 → undefined。
 */
function joinWarning(parts: Array<string | undefined>): string | undefined {
  const present = parts.filter((p): p is string => p !== undefined && p !== '')
  return present.length === 0 ? undefined : present.join('；')
}

/**
 * 归属不可确认判据（§3 三个触发条件）：
 *   ① 环境凭证在效（QIYU_APP_KEY/QIYU_APP_SECRET 任一非空）——凭证来源与库来源无法对应；
 *   ② 库路径被 `--db`/`QIYU_DB_PATH` 覆盖；
 *   ③ 档未配显式 `store.path`、落多档共享的内置默认路径（任何一档都能写到同一文件）。
 * `ctx.pathSource === undefined` 精确表示「零开库（数字 id 路径）」→ 不披露。
 * ⚠️ 不在这里比较路径字符串重新推导来源 —— `pathSource` 是唯一判据（设计稿 §3 注释）。
 */
function attributionUnconfirmable(ctx: Ctx): boolean {
  if (ctx.pathSource === undefined) return false
  const env = currentCredentialEnv()
  if (nonEmptyValue(env.appKey) !== undefined || nonEmptyValue(env.appSecret) !== undefined) return true
  return ctx.pathSource !== 'config'
}

/** 短读判据（与 sync 的 searchAllPages 同源语义；`search` 与 `list` 共用同一句）。 */
function shortReadWarning(offset: number, total: number): string {
  return `本页返回 0 行，但 offset（${offset}）小于 total（${total}）：这是单次调用能`
    + '观测到的唯一失败形态，不原地重试。若 total 与上一页不一致，说明遍历期间上游'
    + '数据变更，不要拼接两次结果，重跑'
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
      + '⚠️ 时间字段是 epoch 毫秒，不能直接作为 flag 输入 —— 手动翻页请复用 resolved_range 的 '
      + 'ISO 端点（按首屏激活的轴传回对应 flag）。' + CREDENTIAL_SELECTION_NOTE,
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
    warnings: '本次的软告警（数组，多条可并存、互不覆盖）。本命令产出的每条都是字符串 —— '
      + '对象条目形态（{kind, message}）只出现在以对象条目起头的命令里（如 api call），'
      + '全通道口径见 README 的 meta.warnings 段。本命令自有两种：① op 轴起点贴近 '
      + '31d 钳制下界（边界数据可能被服务端静默截断）。② 短读（返回 0 行但 offset < total '
      + '—— 单次调用能观测到的唯一失败形态，不保证服务端真的还有数据，反过来 total 不变'
      + '也可能漏项或重复）。此外全命令共用的系统级提示（如 skill 安装态）也经这个通道出现，'
      + '本清单不是穷举',
  }
}

/**
 * 图例：`ticket get` 的 data 与 meta 键（设计稿 §6；data 与 `kb detail` 同构 —— 多包一层
 * `data` 锚住「整块原样透传」）。reverse 守卫的 OPAQUE 会把 `data` 当不透明容器。
 */
export function ticketGetFieldNotes(): Record<string, string> {
  return {
    data: '原样透传的工单详情对象（本 CLI 不裁剪厂商键）。实测含 9 个未文档化键：'
      + 'connectionId、connectionType、foreword、fromType、holderPlatformId、isRichText、'
      + 'receiver、sender、lastFinishTime。没有 modifyTime。lastFinishTime 仅 status=20'
      + '（已关闭）时出现（119/119 对 0/30）。follower 在本端点是对象（在 ticket list 行里'
      + '却是字符串 —— 同名字段形状随命令不同）。data 为 null 表示结构为空（见 not_found），'
      + '不是「工单内容为空」',
    endpoint: '本次调用的接口 id',
    applied: '本次实际发送的请求参数（回显输入）。' + CREDENTIAL_SELECTION_NOTE,
    'applied.ticket_id': '本次查询的工单 id（回显输入）',
    repaired: '本次响应体含未加引号的整数键、经定点修复后重解析（仅表示外层重解析成功，'
      + '不承诺数据语义无损）',
    not_found: '接口返回成功但 data 为空（null、缺键或空对象）。⚠️ ticketId 不存在时'
      + '服务端实测返回 14106（kind:param），走不到这里 —— 本形态的厂商语义未实测',
    warning: '与 not_found 或 repaired 配套的人读说明',
  }
}

/**
 * 图例：`ticket logs` 的日志行字段（data 是根数组，图例键 = 元素字段名，与 `kb search`
 * 同口径）。锚点全部出自设计稿 §5.4 的实测。
 */
export function ticketLogsFieldNotes(): Record<string, string> {
  return {
    id: '日志行 id（非升序 —— 不要按 id 推断先后，顺序以数组为准）',
    time: '动作时间（毫秒时间戳）。数组按它降序排列（最新在前）。本接口无分页'
      + '（limit/pageNo/pageSize 全被服务端忽略）',
    action: '动作标签（人读）。⚠️ 不能由它反推 actionType，也不能由 actionType 反推它',
    actionType: '动作类型（开集：抽样出现 12 种、未穷举）。⚠️ 不能由 action 反推本字段'
      + '（actionType 2/15/100 渲染同一个标签），同一 actionType 的 info 内容也不一致',
    info: '动作内容数组。正文在 content，title 可为空',
    'info.title': '内容标题。实测 5.4%（22/410）为空，集中在 actionType 20（14/14）与 '
      + '25（8/26）—— title 为空时读 content',
    'info.content': '内容正文（title 为空时唯一的正文来源）',
    corpName: '厂商文档标注必填，实测 0/177 行存在 —— 不要依赖它',
    staffId: '动作发起客服 id。⚠️ -1 = 无处理人（系统哨兵），统计前必须过滤',
    holderId: '处理人 id。⚠️ -99 = System（系统哨兵），统计前必须过滤',
    operator: '操作人展示名（未文档化字段，与 operatorId 并存）—— 与 staffId 的对应关系'
      + '未实测，不要用它们互相推断',
    operatorId: '操作人 id（实测与 operator 字段并存，与 staffId 的对应关系未实测 —— '
      + '不要用两者互相推断）',
    operatorCorpId: '操作人所属企业 id（未文档化字段，实测为数字）—— 与租户/配置档位的'
      + '对应关系未实测',
    actionLang: 'action 的语言变体（未文档化，177/177 行存在）。本样本与 action 同值 —— 读 action 即可',
    customerSee: '未文档化布尔（177/177 行存在）。语义未实测 —— 不要按字段名推断含义',
    isEditor: '未文档化字段（177/177 行存在，实测取值 0）—— 语义与类型（布尔/枚举）未实测',
    worksheetMailBoo: '未文档化布尔（177/177 行存在，原文如此拼写、少一个字母）。语义未实测',
    'info.titleLang': '标题的展示变体（未文档化）。实测 12 项里 3 项与 title 不同'
      + '（如「用户姓名」→「姓名」）—— 需要标题时读 title，不要按本字段对 title 做映射推断',
    connectionId: '关联会话 id 的来源 —— 实测它是 sessionId（传工单 id/userId 去查会话'
      + '会报 14004）',
    custom: '自定义字段数组。value 永远是字符串',
    'custom[].value': '自定义字段值（字符串）。⚠️ 单选选项值本身又是 JSON 字符串，'
      + '需再解析一次',
    nodeInfoList: '自动流转规则信息（如 TRIGGER_TASK/自动关闭）—— 系统动作会混进日志。'
      + '实测 50 张里 50 张有 2 个及以上「关闭」动作：不能拿 lastFinishTime 当完整动作历史',
    endpoint: '本次调用的接口 id',
    applied: '本次实际发送的请求参数（回显输入）。' + CREDENTIAL_SELECTION_NOTE,
    'applied.ticket_id': '本次查询的工单 id（回显输入）',
    not_found: '接口返回成功但 data 是空数组。⚠️ 该位只表示「结构为空」：是「无操作记录」'
      + '还是别的厂商语义未实测，可用 get 复核单据存在',
    warning: '与 not_found 配套的人读说明',
  }
}

/**
 * 图例：`ticket list` 的 data 与 meta 键（设计稿 §6 输出契约；形态约束同 search）。
 */
export function ticketListFieldNotes(): Record<string, string> {
  return {
    total: '该客服在该过滤器（保存视图）下匹配的工单总数（服务端按自己时钟计算）。与 '
      + 'ticket count 在同一配对下实测 7/7 个筛选器一致',
    tickets: '本页的工单行（不透明厂商对象，行内字段以响应为准、不裁剪）。follower 在本端点'
      + '是 JSON 数组字符串（与 ticket get 的 follower 对象形态不同 —— 同名字段形状随命令不同）。'
      + '翻页按「返回行数」推进 offset，不按投影后的行数',
    endpoint: '本次调用的接口 id',
    applied: '本次实际发送的请求体参数（键名转 snake_case，含默认值）。' + STORE_SELECTION_NOTE,
    'applied.staff_id': '本次解析出的客服数字 id（数字输入原样、名字输入经本地库快照解析）',
    'applied.filter_id': '本次的保存视图（过滤器）id（回显输入）',
    'applied.limit': '本次请求的每页条数（CLI 默认 50，硬上限 50 —— 实测服务端对更大的值'
      + '硬钳到 50，本命令不静默降级）',
    'applied.offset': '本次请求的偏移量（恒显式发送，含 0）',
    resolved: '--staff 的解析结果（数字输入带 source:id，名字输入带 matched_by 与本地库水位 '
      + 'synchronized_at）。' + ATTRIBUTION_LEGEND,
    'resolved.staff': '同上，--staff 的解析分片（结构复用写族：entity/input/id/matched_by/'
      + 'source?/synchronized_at?）',
    warning: '人读软告警（单个字符串，多因按固定顺序用全角分号连接成一条）：可能包含归属'
      + '不可确认披露与短读说明（返回 0 行但 offset < total —— 单次调用能观测到的唯一'
      + '失败形态，不原地重试、不自动翻页）',
  }
}

/**
 * 图例：`ticket filters` 的筛选器元素字段与 meta 键（data 是根数组，图例键 = 元素字段名）。
 * 元素字段语义出自 Apifox 文档、**未实测**（§5.3 注明）。
 */
export function ticketFiltersFieldNotes(): Record<string, string> {
  return {
    id: '筛选器（保存视图）id。供 ticket list --filter-id 与 ticket count --filter-id 使用',
    name: '筛选器名称（人读）',
    status: '视图的启用状态（1=已启用，2=禁用）。⚠️ 与 14100 hint 里的客服 status=1（在职）'
      + '同名不同义：这里是视图状态、那里是客服状态。语义出自厂商文档、未实测',
    crossType: '视图的跨企业标记（0=企业内，1=跨企业）。语义出自厂商文档、未实测',
    endpoint: '本次调用的接口 id',
    applied: '本次实际发送的请求体参数（键名转 snake_case）。空对象 = 管理员视角、不筛状态。'
      + STORE_SELECTION_NOTE,
    'applied.staff_id': '本次的客服视角（数字输入原样、名字输入经本地库快照解析）。未出现 = '
      + '管理员视角（服务端语义）',
    'applied.status': '本次的视图状态筛选（0=所有视图，1=仅已启用的视图 —— 筛的是视图，'
      + '不是客服状态）',
    resolved: '--staff 的解析结果。未出现 = 未给 --staff、按管理员视角查询。' + ATTRIBUTION_LEGEND,
    'resolved.staff': '同上，--staff 的解析分片（结构复用写族）',
    not_found: '接口返回成功但 data 是空数组。⚠️ 该位只表示「结构为空」：可能是租户没有'
      + '任何保存视图，也可能是 --status 1 时没有启用的视图 —— 具体厂商语义未实测',
    warning: '人读软告警（单个字符串，多因按固定顺序用全角分号连接成一条）：可能包含归属'
      + '不可确认披露与空数组说明（data 为空数组 → not_found，厂商语义未实测）',
  }
}

/**
 * 图例：`ticket count` 的 data 与 meta 键（`{count}` 包层保证根标量有锚，§6）。
 */
export function ticketCountFieldNotes(): Record<string, string> {
  return {
    count: '该客服在该过滤器（保存视图）下的工单数（服务端计算，与 ticket list 的 total 在 '
      + '7/7 个筛选器上实测一致）。0 是正常业务答案（视图匹配 0 条），不是 not_found',
    endpoint: '本次调用的接口 id',
    applied: '本次实际发送的请求体参数（键名转 snake_case）。' + STORE_SELECTION_NOTE,
    'applied.staff_id': '本次解析出的客服数字 id（数字输入原样、名字输入经本地库快照解析）',
    'applied.filter_id': '本次的保存视图（过滤器）id（回显输入）',
    resolved: '--staff 的解析结果（结构复用写族）。' + ATTRIBUTION_LEGEND,
    'resolved.staff': '同上，--staff 的解析分片',
    warning: '人读软告警（单个字符串，多因按固定顺序用全角分号连接成一条）：可能包含归属'
      + '不可确认披露与计数形态漂移纠正说明（计数字段以带引号的字符串返回时，已按数字解读）',
  }
}

/** `get` 的容器判据（设计稿 §6）：data 必须是对象或 null/缺键；空对象同样是「结构为空」。 */
function detailEmptyOf(r: CallResult): boolean {
  const p = r.payload
  if (p === undefined || p === null) return true
  if (Array.isArray(p) || typeof p !== 'object') {
    throw driftError('响应形态漂移：data 不是对象（ticket.new.detail 应返回 {code, data:{…}}）')
  }
  return Object.keys(p as Record<string, unknown>).length === 0
}

/** `logs` 的容器判据（设计稿 §6）：data 必须是数组（空数组合法，空形在命令层统一判）。 */
function logsRowsOf(r: CallResult): unknown[] {
  const p = r.payload
  if (!Array.isArray(p)) {
    throw driftError('响应形态漂移：data 不是数组（ticket.log 应返回 {code, data:[…]}）')
  }
  return p
}

/** `filters` 的容器判据（设计稿 §6）：data 必须是数组（空数组合法，not_found 在命令层统一判）。 */
function filtersRowsOf(r: CallResult): unknown[] {
  const p = r.payload
  if (!Array.isArray(p)) {
    throw driftError('响应形态漂移：data 不是数组（ticket.filter.list 应返回筛选器数组）')
  }
  return p
}

interface CountResult { count: number; warning?: string }

/**
 * `count` 的 N 类型守卫（设计稿 §6，七型）：**先按原始报文文本分支**
 * （`CallResult.messageText`，去首尾空白）——
 *   · 合法 JSON 整数词法 `/^(0|[1-9]\d*)$/` → `Number()` 且必须非负安全整数
 *     （309 位数字串会落到有限巨值或 Infinity、超 2^53−1 会丢精度，一并拒绝）；
 *   · 被引号包裹的纯数字串 `/^"(0|[1-9]\d*)"$/` → 同法转换 + 形态漂移纠正 warning；
 *   · 其余（小数/指数/舍入陷阱/空文）→ 形态漂移错误（kind:internal，retryable:false）。
 * **不允许把越界或舍入后的数悄悄输出成 null/近似值**。
 * 分工边界：`0007` 这类非法词法在**信封层**就以 unknown 退出、到不了这里（§6）。
 */
function countOf(r: CallResult): CountResult {
  const raw = (r.messageText ?? '').trim()
  const quoted = /^"(0|[1-9]\d*)"$/.exec(raw)
  if (INT_LEXICAL.test(raw) || quoted !== null) {
    const digits = quoted !== null ? quoted[1]! : raw
    const n = Number(digits)
    if (!Number.isSafeInteger(n) || n < 0) {
      throw driftError(
        `响应形态漂移：计数字段超出安全整数范围（${tokenShape(digits)}）—— `
        + '不允许把越界或舍入后的数悄悄输出成近似值',
      )
    }
    return quoted !== null
      ? { count: n, warning: '计数字段形态漂移（字符串），已按数字解读' }
      : { count: n }
  }
  throw driftError(
    `响应形态漂移：计数字段不是非负整数（${tokenShape(raw)}）—— `
    + 'JSON.parse 会把小数/指数形态静默舍入，本命令按原文拒绝',
  )
}

/** `get` 的空形说明（设计稿 §6 要求 warning；措辞限定在实测范围内）。 */
const GET_EMPTY_WARNING = '响应 data 为空（null、缺键或空对象）：ticketId 不存在时服务端实测'
  + '返回 14106（kind:param）、走不到这里 —— 本形态的厂商语义未实测，'
  + '可用 `qiyu ticket search` 复核该单据是否在查询窗口内'

/** `logs` 的空形说明（设计稿 §4.6 逐字限定的措辞）。 */
const LOGS_EMPTY_WARNING = '响应 data 为空数组：是「无操作记录」还是别的厂商语义未实测，'
  + '可用 get 复核单据存在'

async function ticketSearch(argv: string[]): Promise<number> {
  const spec = readSpec('search')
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
    const page = ticketsPageOf(r, 'ticket.search')
    const warnings = [...plan.warnings]
    if (page.tickets.length === 0 && offset < page.total) {
      // 短读判据（与 sync 的 searchAllPages 同源）：不原地重试、不自动翻页，只报告。
      warnings.push(shortReadWarning(offset, page.total))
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

/**
 * `get`/`logs` 共用的 ID 命令壳（两接口都是 `{ticketId}` 请求体、shape A 响应、零开库）。
 * 差异只在「载荷校验 + meta 分支」：`which === 'get'` 包一层 `{data}`，`logs` 根数组透传。
 */
async function ticketById(
  argv: string[],
  which: 'get' | 'logs',
  endpointId: string,
  fieldNotes: () => Record<string, string>,
): Promise<number> {
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, readSpec(which).flags, { command: `ticket ${which}` })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(TICKET_READ_USAGE)
      return EXIT.OK
    }
    requireFlags(parsed.values, ['--ticket-id'])
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  let ticketId: number
  try {
    ticketId = parsePositiveInt(parsed.values.get('--ticket-id')!, '--ticket-id')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const profile = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profile)
  if (profileProblem !== undefined) return usageFail(profileProblem.message, profileProblem.hint)

  const body = { ticketId }
  let endpoint: EndpointSpec | undefined
  try {
    endpoint = byId(endpointId)
    // 与 search 同一选档纪律：`--profile` 必须传给凭证解析，否则复核会落到另一租户。
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), { profile })
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    const empty = which === 'get' ? detailEmptyOf(r) : logsRowsOf(r).length === 0
    const warning = which === 'get'
      ? (r.repaired === true ? repairedWarningText() : (empty ? GET_EMPTY_WARNING : undefined))
      : (empty ? LOGS_EMPTY_WARNING : undefined)
    return ok(which === 'get' ? { data: r.payload ?? null } : r.payload, {
      endpoint: endpoint.id,
      field_notes: fieldNotes(),
      applied: { ticket_id: ticketId },
      ...(empty ? { not_found: true } : {}),
      ...(r.repaired === true ? { repaired: true } : {}),
      ...(warning !== undefined ? { warning } : {}),
    })
  } catch (e) {
    return mapReadThrownToExit(e, endpoint, which)
  }
}

/**
 * `list`/`filters`/`count` 共用的参数壳：解析 flag、处理 `--help`/`--pretty`、
 * 执行调用方给的纯参数校验。返回值二选一：已渲染的退出码，或解析结果。
 * ⚠️ 校验顺序（写族裁决）：纯参数校验（含调用方的 requireFlags/闭集/取值）→
 * `profileFlagProblem` → 名字解析（才开库）→ 凭证 → 调用。参数错误必然先于
 * 「库打不开」的环境错误，且两条分支（数字/名字）都零开库零 fetch。
 */
async function parseViewFlags(
  argv: string[],
  which: 'list' | 'filters' | 'count',
  check: (parsed: ReturnType<typeof parseValueFlags>) => void,
): Promise<ReturnType<typeof parseValueFlags> | { exit: number }> {
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, readSpec(which).flags, { command: `ticket ${which}` })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(TICKET_READ_USAGE)
      return { exit: EXIT.OK }
    }
    check(parsed)
  } catch (e) {
    if (e instanceof ValueFlagError) return { exit: usageFail(sanitizeControlChars(e.message)) }
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)
  const profile = parsed.values.get('--profile')
  const profileProblem = profileFlagProblem(profile)
  if (profileProblem !== undefined) return { exit: usageFail(profileProblem.message, profileProblem.hint) }
  return parsed
}

/** `--staff` 的空串判据（必填语义下的空串同样是用法错误，不能掉进名字分支去开库）。 */
function requireStaffNonEmpty(values: Map<string, string>): void {
  if (values.get('--staff') === '') {
    throw new ValueFlagError('--staff 不能为空：需要客服名字或数字 id')
  }
}

async function ticketList(argv: string[]): Promise<number> {
  let filterId = 0
  let limit = LIST_DEFAULT_LIMIT
  let offset = 0
  const parsed = await parseViewFlags(argv, 'list', (p) => {
    requireFlags(p.values, ['--staff', '--filter-id'])
    requireStaffNonEmpty(p.values)
    filterId = parsePositiveInt(p.values.get('--filter-id')!, '--filter-id')
    const rawLimit = p.values.get('--limit')
    if (rawLimit !== undefined) {
      limit = parsePositiveInt(rawLimit, '--limit')
      if (limit > LIST_MAX_LIMIT) {
        throw new ValueFlagError(
          `--limit 超出上限 ${LIST_MAX_LIMIT}（收到 ${limit}）：上限来自实测（服务端对更大的值`
          + '硬钳到 50），本命令不替你静默降级',
        )
      }
    }
    const rawOffset = p.values.get('--offset')
    if (rawOffset !== undefined) offset = parseNonNegativeInt(rawOffset, '--offset')
  })
  if ('exit' in parsed) return parsed.exit

  const profile = parsed.values.get('--profile')
  const ctx = nameCtx({ db: parsed.values.get('--db'), profile, backend: parsed.values.get('--backend') })
  let endpoint: EndpointSpec | undefined
  try {
    const ref = await resolveRef(ctx, parsed.values.get('--staff')!, 'staff', '--staff')
    if ('exit' in ref) return ref.exit
    const body = { staffId: ref.id, filterId, limit, offset }
    endpoint = byId('ticket.list')
    // `--profile` 必须同时传给凭证解析与 nameCtx（同一选档，设计稿 §3）。
    // ⚠️ `ctx.credOpts` 把库侧**读到的那份**配置交给凭证侧 —— 库路径与凭证必须
    // 出自同一份修订，否则两次读之间配置被改写会得到「A 的库 + B 的凭证」
    // （CodeRabbit recheck26 major 的同族缺陷）。
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), ctx.credOpts())
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    const page = ticketsPageOf(r, 'ticket.list')
    const warning = joinWarning([
      attributionUnconfirmable(ctx) ? ATTRIBUTION_WARNING : undefined,
      page.tickets.length === 0 && offset < page.total ? shortReadWarning(offset, page.total) : undefined,
    ])
    return ok(r.payload, {
      endpoint: endpoint.id,
      field_notes: ticketListFieldNotes(),
      applied: appliedOf(body),
      resolved: { staff: ref.resolved },
      ...(warning !== undefined ? { warning } : {}),
    })
  } catch (e) {
    return mapReadThrownToExit(e, endpoint, 'list')
  } finally {
    if (ctx.session !== undefined) await ctx.session.close()
  }
}

async function ticketFilters(argv: string[]): Promise<number> {
  let status: number | undefined
  const parsed = await parseViewFlags(argv, 'filters', (p) => {
    requireStaffNonEmpty(p.values)
    const rawStatus = p.values.get('--status')
    if (rawStatus !== undefined) {
      status = parseNonNegativeInt(rawStatus, '--status')
      if (status !== 0 && status !== 1) {
        throw new ValueFlagError(
          `--status 只接受 0（所有视图）或 1（仅已启用的视图）（收到 ${status}）：`
          + '筛的是视图状态，与客服 status（1=在职）同名不同义',
        )
      }
    }
  })
  if ('exit' in parsed) return parsed.exit

  const profile = parsed.values.get('--profile')
  const ctx = nameCtx({ db: parsed.values.get('--db'), profile, backend: parsed.values.get('--backend') })
  let endpoint: EndpointSpec | undefined
  try {
    const staffRaw = parsed.values.get('--staff')
    const body: Record<string, unknown> = {}
    let resolved: Record<string, unknown> | undefined
    if (staffRaw !== undefined) {
      const ref = await resolveRef(ctx, staffRaw, 'staff', '--staff')
      if ('exit' in ref) return ref.exit
      body.staffId = ref.id
      resolved = { staff: ref.resolved }
    }
    if (status !== undefined) body.status = status
    endpoint = byId('ticket.filter.list')
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), ctx.credOpts())
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    const rows = filtersRowsOf(r)
    const empty = rows.length === 0
    const warning = joinWarning([
      attributionUnconfirmable(ctx) ? ATTRIBUTION_WARNING : undefined,
      empty ? FILTERS_EMPTY_WARNING : undefined,
    ])
    return ok(r.payload, {
      endpoint: endpoint.id,
      field_notes: ticketFiltersFieldNotes(),
      applied: appliedOf(body),
      ...(resolved !== undefined ? { resolved } : {}),
      ...(empty ? { not_found: true } : {}),
      ...(warning !== undefined ? { warning } : {}),
    })
  } catch (e) {
    return mapReadThrownToExit(e, endpoint, 'filters')
  } finally {
    if (ctx.session !== undefined) await ctx.session.close()
  }
}

async function ticketCount(argv: string[]): Promise<number> {
  let filterId = 0
  const parsed = await parseViewFlags(argv, 'count', (p) => {
    requireFlags(p.values, ['--staff', '--filter-id'])
    requireStaffNonEmpty(p.values)
    filterId = parsePositiveInt(p.values.get('--filter-id')!, '--filter-id')
  })
  if ('exit' in parsed) return parsed.exit

  const profile = parsed.values.get('--profile')
  const ctx = nameCtx({ db: parsed.values.get('--db'), profile, backend: parsed.values.get('--backend') })
  let endpoint: EndpointSpec | undefined
  try {
    const ref = await resolveRef(ctx, parsed.values.get('--staff')!, 'staff', '--staff')
    if ('exit' in ref) return ref.exit
    const body = { staffId: ref.id, filterId }
    endpoint = byId('ticket.filter.count')
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv(), ctx.credOpts())
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(endpoint, body, { credentials: credOutcome.creds })
    const counted = countOf(r)
    const warning = joinWarning([
      attributionUnconfirmable(ctx) ? ATTRIBUTION_WARNING : undefined,
      counted.warning,
    ])
    return ok({ count: counted.count }, {
      endpoint: endpoint.id,
      field_notes: ticketCountFieldNotes(),
      applied: appliedOf(body),
      resolved: { staff: ref.resolved },
      ...(warning !== undefined ? { warning } : {}),
    })
  } catch (e) {
    return mapReadThrownToExit(e, endpoint, 'count')
  } finally {
    if (ctx.session !== undefined) await ctx.session.close()
  }
}

export async function ticketReadCommand(argv: string[]): Promise<number> {
  setPretty(false) // 每条命令入口重置输出格式（同进程多次 run 不残留）。
  const [sub, ...rest] = argv
  if (sub === undefined) {
    // ⚠️ 可用子命令必须写进 message：usageFail 只把 message 打到 stderr，
    // hint 仅出现在 stdout 的 JSON 信封里（Agent 从 stderr 读到的是不完整信息）。
    return usageFail(`用法：qiyu ticket <search|get|logs|list|filters|count> [参数]（\`qiyu ticket --help\` 查看全部）`
      + `\n可用子命令：${READ_SUBCOMMANDS}`)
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
  if (sub === 'get') return ticketById(rest, 'get', 'ticket.new.detail', ticketGetFieldNotes)
  if (sub === 'logs') return ticketById(rest, 'logs', 'ticket.log', ticketLogsFieldNotes)
  if (sub === 'list') return ticketList(rest)
  if (sub === 'filters') return ticketFilters(rest)
  if (sub === 'count') return ticketCount(rest)
  return usageFail(`未知子命令：${describeArgs([sub])}\n可用子命令：${READ_SUBCOMMANDS}`,
    '`qiyu ticket --help` 查看完整用法')
}
