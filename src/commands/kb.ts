// src/commands/kb.ts —— 知识库的**只读语义命令**（2026-11-30）：`kb search|detail|categories`。
//
// 定位：把知识库三个实时只读接口包成 Agent 直接可用的命令，并把**只在同步任务里存在的
// 强制护栏**（设计稿 §10.5）带给实时通道 —— 这是语义层相对 `api call` 的增量价值
// （设计稿 §2 状态注与 2026-11-22 裁决记录 §2 的裁定）：
//   · `search` 没有 `total`/`isEnd`（设计稿 §10.5.1）→ 输出里明说翻页判据，
//     不让 Agent 等一个永远不来的 `total`；
//   · `pageSize` 文档写 50、实测服务端接受至 200 → 两者都写出来，超界按实测值拒绝；
//   · `getDetail` 的 `knowledgeId` **只接受标准问 id**，相似问 id 返回 `{code:200}`
//     且无 `data`（静默 not_found）→ 转成显式 `not_found:true` + 可执行 warning；
//   · `getDetail` 的 `robotId` 必填但**不校验** → 图例明说，避免 Agent 以为它在过滤；
//   · `search` 只返回标准问（type=1）、不按 enabled 过滤 → 图例明说。
//
// ⚠️ 零 DuckDB：本命令走实时 HTTP 通道（与 `api call` 同族），**不 import** store/sync/query
// 任何模块（`commands/api.ts` 的同类红线；`tests/store/layering.test.ts` 之外，
// `command-legends` 与启动成本都依赖这一点）。历史数据/聚合请走 `query --table`。
//
// 错误出口复用 `api.ts` 的 `mapThrownToExit`（导出）：限流建议/未实测信封/用法错误
// 双通道等口径必须与 `api call` **同一实现**，两家各写一份必然漂移。
import { byId } from '../core/registry/index.js'
import type { EndpointSpec } from '../core/registry/index.js'
import { call } from '../core/http.js'
import { resolveCredentialsUsingFile, currentCredentialEnv } from './credentials-source.js'
import { mapThrownToExit } from './api.js'
import { ok, fail, usageFail, sanitizeControlChars, describeArgs, setPretty, EXIT } from '../output.js'
import {
  GLOBAL_FLAGS, helpArgsError, prettyAfterSubcommand, prettyPositionalProblem, REJECTED_FLAGS,
} from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parseValueFlags, parsePositiveInt, requireFlags, ValueFlagError } from './value-flags.js'
import { KB_WRITE_SPECS, KB_WRITE_HANDLERS } from './kb-write.js'

/** `kb search` 的业务 flag。 */
const SEARCH_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--keyword', kind: 'value' },
  { name: '--category-id', kind: 'value' },
  { name: '--page-size', kind: 'value' },
  { name: '--page', kind: 'value' },
]
/** `kb detail` 的业务 flag。 */
const DETAIL_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--knowledge-id', kind: 'value' },
]
/** `kb categories` 的业务 flag。 */
const CATEGORIES_FLAGS: FlagSpec[] = [{ name: '--robot-id', kind: 'value' }]
/** 语义读四命令的业务 flag。 */
const ANSWER_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--question', kind: 'value' },
]
const COMMON_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--from-type', kind: 'value' },
]
const ASSOCIATE_FLAGS: FlagSpec[] = [
  { name: '--content', kind: 'value' },
  { name: '--robot-id', kind: 'value' },
]
const HOT_FLAGS: FlagSpec[] = [
  { name: '--robot-id', kind: 'value' },
  { name: '--category-name', kind: 'repeatable' },
  { name: '--limit', kind: 'value' },
]

/**
 * 命令契约（F 组 D4）：`skill check` 据此判断 skill 正文里的 `qiyu kb …` 是否真的存在。
 * `flags` 是**完整接受集**（含全局 flag）。三条命令都**没有位置参数**（id 一律走 flag，
 * 避免把自由文本位置参数塞进 `skill check` 的闭集域机制 —— 那是给枚举值准备的）。
 */
const ANSWER_SPEC: CommandSpec = {
  path: ['kb', 'answer'], flags: [...GLOBAL_FLAGS, ...ANSWER_FLAGS], positionals: [], rejected: REJECTED_FLAGS,
}
const COMMON_SPEC: CommandSpec = {
  path: ['kb', 'common'], flags: [...GLOBAL_FLAGS, ...COMMON_FLAGS], positionals: [], rejected: REJECTED_FLAGS,
}
const ASSOCIATE_SPEC: CommandSpec = {
  path: ['kb', 'associate'], flags: [...GLOBAL_FLAGS, ...ASSOCIATE_FLAGS], positionals: [], rejected: REJECTED_FLAGS,
}
const HOT_SPEC: CommandSpec = {
  path: ['kb', 'hot'], flags: [...GLOBAL_FLAGS, ...HOT_FLAGS], positionals: [], rejected: REJECTED_FLAGS,
}

export const KB_SPECS: CommandSpec[] = [
  { path: ['kb', 'search'], flags: [...GLOBAL_FLAGS, ...SEARCH_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['kb', 'detail'], flags: [...GLOBAL_FLAGS, ...DETAIL_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  { path: ['kb', 'categories'], flags: [...GLOBAL_FLAGS, ...CATEGORIES_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
  ...KB_WRITE_SPECS,
  ANSWER_SPEC, COMMON_SPEC, ASSOCIATE_SPEC, HOT_SPEC,
]

/** 组级可用子命令清单（从 KB_SPECS 派生，不手写第二份）。 */
const ALL_KB_SUBS = KB_SPECS.map((sp) => sp.path[1]!)

const KB_USAGE = `用法：qiyu kb <子命令> [参数]

读命令（实时通道）：
  qiyu kb search --robot-id <id> [--keyword <词>] [--category-id <id>] [--page-size <n>] [--page <n>]
                           检索标准问题（实时通道；返回没有 total/isEnd）
  qiyu kb detail --robot-id <id> --knowledge-id <id>
                           取单个标准问题的详情（knowledgeId 只接受标准问 id）
  qiyu kb categories --robot-id <id>
                           取某个机器人（robotId）的知识分类树

写命令（不可逆；不给 --yes 时输出 preview 并以退出码 4 结束、不发写请求；
        edit/edit-nosim/channel-answer/delete 会先发 getDetail 读请求，读失败按其错误退出）：
  qiyu kb add --robot-id <id> --question <文本> --answer <文本> --category-id <id>
              [--similar <文本>...] [--validity-switch 0|1] [--effective-time <时刻>] [--failure-time <时刻>]
              [--profile <档名>] [--yes]
                           新增标准问题（--validity-switch 默认 1；--similar 可重复，≤200 条且每条 ≤50 字符；
                           --answer ≤3500 字符；时间只收 YYYY-MM-DD 或完整 ISO 8601 且必须成对）
  qiyu kb edit --robot-id <id> --knowledge-id <id>
               [--question <文本>] [--answer <文本>] [--similar <文本>... | --clear-similars]
               [--category-id <id>] [--validity-switch 0|1] [--effective-time <时刻> --failure-time <时刻>]
               [--profile <档名>] [--yes]
                           读-改-写标准问题：先 getDetail 取当前对象，只改点名字段（至少点名一个）。
                           similars 三态：--similar 替换 / --clear-similars 清空 / 都不给不发送（不更新）
  qiyu kb edit-nosim --robot-id <id> --knowledge-id <id> (--answers-json <JSON数组> | --clear-answers)
               [--question <文本>] [--answer <文本>] [--category-id <id>] [--validity-switch 0|1]
               [--effective-time <时刻> --failure-time <时刻>] [--profile <档名>] [--yes]
                           读-改-写标准问题（联合提交规则答案，写侧字段名 question）：
                           规则答案必须显式二选一（--answers-json 原样透传 ≤20 项 —— 本 CLI 的保守
                           上限，该接口无此项文档限 / --clear-answers 发送 [] 清空）
  qiyu kb channel-answer --robot-id <id> --knowledge-id <id> (--answers-json <JSON数组> | --clear-answers)
               [--profile <档名>] [--yes]
                           只改渠道规则答案（ruleType 固定 1）：--answers-json 原样透传 ≤20 项（文档限）/
                           --clear-answers 发送 [] 清空；发送前 getDetail 取快照
  qiyu kb delete --robot-id <id> --knowledge-id <id>... --confirm-delete <n>
               [--confirm-snapshot <hash>] [--profile <档名>] [--yes]
                           批量删除标准问题（一次 1..10 个且不可重复；--confirm-delete 必须等于 id 个数）。
                           首次无 --yes 只读取并给 preview/snapshot/snapshot_hash；
                           --yes 重跑必须带 --confirm-snapshot <hash>（取 preview 的 snapshot_hash），内容或凭证身份变了会重新确认

语义读命令（实时通道，只读；不加 --profile）：
  qiyu kb answer --robot-id <id> --question <文本>
                           完全匹配标准问题并取答复（机器人会怎么答只由它支撑）
  qiyu kb common [--robot-id <id>] [--from-type <类型>]
                           咨询引导常用问题（原载荷透传；空载荷标 not_found —— 空是合法结果为「无配置」）
  qiyu kb associate --content <文本> [--robot-id <id>]
                           按访客输入关联问题（咨询引导，不等于答复；空报文即 not_found = 没有关联到任何问题）
  qiyu kb hot --robot-id <id> --category-name <分类名>... [--limit <n>]
                           分类热门问题排行（--category-name 可重复 ≤5 级：文档口径是「分类名完全匹配、
                           最多五级分类」—— 按分类路径逐级给出（根→叶），顺序与是否需要逐级给全未实测；
                           --limit 1..1000 默认 10；
                           默认时间窗近 6 天（文档口径、未实测），空数组 = 该窗口无使用记录，不等于分类无知识）

--robot-id     机器人 id（search/detail/categories、五条写命令、answer/hot 必填；common/associate 可选）。
               search/categories 实测按它隔离；detail 必填但服务端不校验 —— 用别的机器人的
               robotId 查同一个 knowledgeId 返回相同内容
--keyword      关键词（服务端子串匹配；省略 = 不限）
--category-id  只查该分类（id 取自 kb categories 的分类树）
--page-size    每页条数，默认 10；文档写上限 50，实测服务端接受至 200
--page         页码，从 1 开始（服务端字段名 curPage）

⚠️ 本命令走实时 API：需要有效凭证，且受接口限频约束（逐接口、差异大，不要外推）：
    实测 1 次/秒 —— search / categories / answer / hot；
    文档 10 次/秒（未实测）—— detail（写命令的 getDetail 预读同此）与 edit-nosim / channel-answer；
    文档 1 次/秒（未实测）—— add / edit / delete；common / associate 未实测。
⚠️ search 只返回标准问题（type=1），不返回相似问，也不按启用状态过滤。
⚠️ 历史/聚合/跨表分析请走本地通道（query --table / query --sql），本命令不做。

出错时 stdout 是 {"ok":false,"error":{code,kind,retryable,message,hint?}}；按 kind 分支，不要按 code。
退出码：0 成功 · 1 业务错误 · 2 用法错误 · 3 网络错误 · 4 需要人工确认（写命令缺 --yes 或快照指纹不符）
`

/** `search` 的默认分页（服务端文档默认值；本 CLI 总是显式发送，避免「默认到底是多少」的歧义）。 */
const DEFAULT_PAGE_SIZE = 10
/** 实测服务端接受的最大 pageSize（设计稿 §10.5.1；文档写 50，以实测为准并两者都说明）。 */
const MAX_PAGE_SIZE_OBSERVED = 200

/**
 * 「成功但载荷为空」的形状集合 —— 与 `core/envelope.ts` 的 `isEmptyPayload` 判据同源：
 * data 键缺失、null、空对象、空数组都会被判成 notFound。各命令的 warning/图例**不许**
 * 各写各的子集（此前 answer 写「缺失或空对象」、common 图例写「缺失或空数组」、
 * common 运行时 warning 又写「缺失或空对象」—— 同一判据三份文案互相矛盾）。
 */
const EMPTY_SHAPE_NOTE = 'data 缺失、null、空对象或空数组'

/** 三个 leaf 共用的执行体：凭证 → call → 成功信封；错误走 `api call` 同一出口。 */async function runKb(
  specId: string,
  body: Record<string, unknown>,
  onSuccess: (r: { payload: unknown; notFound: boolean }, spec: EndpointSpec) => number,
): Promise<number> {
  let spec: EndpointSpec | undefined
  try {
    spec = byId(specId)
    const credOutcome = resolveCredentialsUsingFile(currentCredentialEnv())
    if (!credOutcome.ok) return fail(credOutcome.error)
    const r = await call(spec, body, { credentials: credOutcome.creds })
    return onSuccess(r, spec)
  } catch (e) {
    // 与 `api call` 共用唯一出口（限流本地建议 / 未实测信封 / usage 双通道）。
    return mapThrownToExit(e, spec)
  }
}

/** 图例：`kb search` 的 data 元素键（六个键，设计稿 §10.5.1 实测返回形状）。
 * ⚠️ data 是**根数组**，图例键就是元素字段名本身（与 `api list` 同口径，不带 `data[].` 前缀）。 */
export function kbSearchFieldNotes(): Record<string, string> {
  return {
    id: '标准问 id。把它作为 `kb detail --knowledge-id` 的取值 —— 相似问 id 不受支持'
      + '（会静默返回空，见 kb detail 的 warning）',
    name: '问题文本（标准问题，type=1）',
    answer: '答案（HTML）。相似问不会出现在本命令的结果里（服务端只返回标准问）',
    categoryId: '所属分类 id（分类树见 `qiyu kb categories`）',
    questionStatus: '派生状态枚举（实测出现 1/2/3）。⚠️ 它是状态词、**不是布尔**：'
      + '厂商未文档化各值的业务含义，不要把它读成 enabled/有效，也不要当成「已发布」',
    updateTime: '最后更新时间（毫秒时间戳）',
    applied: '本次**实际发送**的分页参数（含默认值），用来把结果与请求对上、并计算下一页'
      + '（`page + 1`）。`keyword`/`category_id` 为 null = 本次没有该筛选条件',
    'applied.robot_id': '本次查询的机器人 id（回显输入）',
    'applied.keyword': '本次的关键词；null = 未传（不限）',
    'applied.category_id': '本次的分类筛选；null = 未传（不限）',
    'applied.page_size': '本次请求的每页条数',
    'applied.page': '本次请求的页码（从 1 开始）',
    note: '本命令的翻页语义。⚠️ 响应**没有 total/isEnd**（设计稿 §10.5.1 实测）：'
      + '只能按「返回条数是否小于 page_size」判断是否还有下一页；page_size 文档写 50、'
      + '实测服务端接受至 200。本命令的作用域是标准问题（type=1），且服务端不按启用状态过滤',
    endpoint: '本次调用的接口 id',
    not_found: '接口返回成功但无数据（结构性为空）。对 search 而言意味着「本页/本次筛选没有匹配」'
      + '（不是「整个知识库为空」）；换关键词/分类或翻页再看',
    warning: '与 not_found 配套的人读说明',
  }
}

export function kbDetailFieldNotes(): Record<string, string> {
  return {
    data: '**原样透传**的问题详情对象（含答案、有效期开关 validitySwitch 等字段；'
      + '⚠️ 本接口读不回 effectiveTime/failureTime 有效期窗口，见 kb 写命令的时间警示）。本 CLI 不裁剪形状；'
      + '字段集合以厂商文档 `ai.knowledge.getDetail` 页为准'
      + '（该接口是唯一返回 `validitySwitch` 的接口 —— 写 `editKnowledge` 必须从它取这个值）。'
      + '⚠️ `knowledgeId` 只接受**标准问** id：传相似问 id 会得到成功响应但无 data'
      + '（本 CLI 会报 not_found:true，见 warning）',
    applied: '本次实际发送的参数（回显输入，用来把结果与请求对上）',
    'applied.robot_id': '本次查询的机器人 id。⚠️ 服务端**必填但不校验**：用别的机器人的 '
      + 'robotId 查同一个 knowledgeId 返回相同内容（设计稿 §10.5.2 实测）—— 不要把它当过滤条件',
    'applied.knowledge_id': '本次查询的知识 id（回显输入）',
    endpoint: '本次调用的接口 id',
    not_found: '接口返回成功但无 data。最常见成因：`knowledgeId` 是**相似问** id（服务端静默'
      + '空返回，不会自动解析到所属标准问）；也可能该 id 不存在。先用 `qiyu kb search` 取标准问 id',
    warning: '与 not_found 配套的人读说明',
  }
}

export function kbCategoriesFieldNotes(): Record<string, string> {
  return {
    id: '分类 id。作为 `qiyu kb search --category-id` 的取值',
    name: '分类名（分类树是**按 robotId 隔离**的：换 robotId 得到另一棵树，'
      + '不要从知识条目里推断分类树）',
    children: '子分类数组，与父节点同形、可任意递归（叶子节点的 children 实测为 null —— '
      + 'null 与空数组都表示没有子分类）',
    applied: '本次实际发送的参数（回显输入）',
    'applied.robot_id': '本次查询的机器人 id（回显输入）',
    endpoint: '本次调用的接口 id',
    not_found: '接口返回成功但无数据：该 robotId 下**没有分类**（空树时服务端丢弃 data 键，'
      + '设计稿 §10.5.1 实测）。⚠️ 常见成因是 robotId 写错 —— 先确认机器人 id',
    warning: '与 not_found 配套的人读说明',
  }
}

async function kbSearch(argv: string[]): Promise<number> {
  const flags = KB_SPECS[0]!.flags
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, flags, { command: 'kb search' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
    requireFlags(parsed.values, ['--robot-id'])
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  let robotId: number
  let categoryId: number | undefined
  let pageSize: number
  let page: number
  try {
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    const rawCat = parsed.values.get('--category-id')
    categoryId = rawCat === undefined ? undefined : parsePositiveInt(rawCat, '--category-id')
    const rawSize = parsed.values.get('--page-size')
    pageSize = rawSize === undefined ? DEFAULT_PAGE_SIZE : parsePositiveInt(rawSize, '--page-size')
    if (pageSize > MAX_PAGE_SIZE_OBSERVED) {
      throw new ValueFlagError(
        `--page-size 超出上限 ${MAX_PAGE_SIZE_OBSERVED}（收到 ${pageSize}）。`
        + '该上限是**实测**服务端接受的最大值（文档写 50，实测接受至 200）—— '
        + '超过它服务端行为未验证，本 CLI 不替你发出去',
      )
    }
    const rawPage = parsed.values.get('--page')
    page = rawPage === undefined ? 1 : parsePositiveInt(rawPage, '--page')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  const keyword = parsed.values.get('--keyword')
  const body: Record<string, unknown> = {
    robotId,
    pageSize,
    curPage: page,
    ...(keyword !== undefined && keyword !== '' ? { keyWord: keyword } : {}),
    ...(categoryId !== undefined ? { categoryId } : {}),
  }
  return runKb('ai.knowledge.search', body, (r, spec) => ok(r.payload, {
    endpoint: spec.id,
    field_notes: kbSearchFieldNotes(),
    // 图例键 note 解释的正是这个键 —— 必须真的发出（Codex 2026-12-01：此前只写进
    // field_notes、输出里没有 meta.note，「声明了但没人读」）。
    note: '翻页语义：响应没有 total/isEnd（设计稿 §10.5.1 实测），按「返回条数 < page_size」'
      + '判断是否还有下一页；page_size 文档写 50、实测服务端接受至 200；'
      + '只返回标准问题（type=1），不按启用状态过滤',
    applied: {
      robot_id: robotId,
      keyword: keyword !== undefined && keyword !== '' ? keyword : null,
      category_id: categoryId ?? null,
      page_size: pageSize,
      page,
    },
    ...(r.notFound
      ? { not_found: true, warning: '本页没有匹配的标准问题（接口返回成功但载荷为空）——'
        + '换关键词/分类，或回到第 1 页；这不等于「整个知识库为空」' }
      : {}),
  }))
}

async function kbDetail(argv: string[]): Promise<number> {
  const flags = KB_SPECS[1]!.flags
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, flags, { command: 'kb detail' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
    requireFlags(parsed.values, ['--robot-id', '--knowledge-id'])
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  let robotId: number
  let knowledgeId: number
  try {
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    knowledgeId = parsePositiveInt(parsed.values.get('--knowledge-id')!, '--knowledge-id')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  // 厂商载荷包在 `data` 键下（与 `api call` 的透传惯例一致）：图例以 `data` 为锚解释
  // 「这是一整块原样透传的对象」，形状随厂商变化、不逐字段承诺。
  return runKb('ai.knowledge.getDetail', { robotId, knowledgeId }, (r, spec) => ok({ data: r.payload ?? null }, {
    endpoint: spec.id,
    field_notes: kbDetailFieldNotes(),
    applied: { robot_id: robotId, knowledge_id: knowledgeId },
    ...(r.notFound
      ? { not_found: true, warning: '该 knowledgeId 没有返回数据 —— 最常见成因是它是**相似问** id'
        + '（服务端只接受标准问 id，相似问 id 会静默空返回，不会解析到所属标准问）。'
        + '用 `qiyu kb search` 查到标准问 id 后重试' }
      : {}),
  }))
}

async function kbCategories(argv: string[]): Promise<number> {
  const flags = KB_SPECS[2]!.flags
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, flags, { command: 'kb categories' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
    requireFlags(parsed.values, ['--robot-id'])
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  let robotId: number
  try {
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }

  return runKb('ai.knowledge.getCategoryTree', { robotId }, (r, spec) => ok(r.payload ?? null, {
    endpoint: spec.id,
    field_notes: kbCategoriesFieldNotes(),
    applied: { robot_id: robotId },
    ...(r.notFound
      ? { not_found: true, warning: '该 robotId 下没有任何分类（空树时服务端丢弃 data 键）。'
        + '⚠️ 常见成因是 robotId 写错 —— 先确认机器人在本租户里的 id' }
      : {}),
  }))
}

export function kbAnswerFieldNotes(): Record<string, string> {
  return {
    answer: '接口载荷字段（answer 的 {answer}）：命中标准问题的答复文本。'
      + '⚠️ 本接口是完全匹配（questionName 必须与标准问题文本完全一致）——机器人会怎么答这个问题只由它支撑',
    applied: '本次实际发送的参数（回显输入，用来把结果与请求对上）',
    'applied.robot_id': '本次查询的机器人 id（回显输入）。⚠️ 该参数真正生效，但缺省会静默退化为无数据',
    'applied.question': '本次查询的问题文本（questionName，完全匹配）',
    endpoint: '本次调用的接口 id',
    not_found: `接口返回成功但载荷为空（${EMPTY_SHAPE_NOTE}）。最常见成因：问题文本与标准问题不完全一致`
      + '（本接口为完全匹配，多一个字都不命中），或该 robotId 下没有对应标准问题',
    warning: '与 not_found 配套的人读说明',
  }
}

export function kbCommonFieldNotes(): Record<string, string> {
  return {
    groupQuestions: '原样透传的厂商载荷字段（分组常用问题）。元素结构未实测，以接口文档为准',
    questionGuide: '原样透传的厂商载荷字段（问题引导）。元素结构未实测，以接口文档为准',
    questionList: '原样透传的厂商载荷字段（常用问题列表）。元素结构未实测，以接口文档为准',
    robotId: '机器人 id（载荷回显）',
    applied: '本次实际发送的参数（回显输入）',
    'applied.robot_id': '本次查询的机器人 id，null 表示未传',
    'applied.from_type': '本次的 fromType 取值，null 表示未传',
    endpoint: '本次调用的接口 id',
    not_found: `接口返回成功但载荷为空（${EMPTY_SHAPE_NOTE}）。空是合法结果：通常表示该机器人没有常用问题配置，`
      + '或 robotId/fromType 组合下无数据 —— 不等于接口出错',
    warning: '与 not_found 配套的人读说明',
  }
}

export function kbAssociateFieldNotes(): Record<string, string> {
  return {
    content: '原样透传的厂商载荷字段（本次请求的访客输入内容回显）',
    questionList: '原样透传的厂商载荷字段（关联问题列表，历史实测元素含 id / question / type）。'
      + '这是咨询引导，不等于标准答复（答复请用 kb answer）',
    robotId: '机器人 id（载荷回显）',
    applied: '本次实际发送的参数（回显输入）',
    'applied.content': '本次请求的访客输入文本',
    'applied.robot_id': '本次查询的机器人 id，null 表示未传',
    endpoint: '本次调用的接口 id',
    not_found: `接口返回成功但载荷为空（${EMPTY_SHAPE_NOTE}。本接口的 not-found 路径就是无 data 的空报文）——`
      + '该访客输入没有关联到任何问题。这是咨询引导的空结果，不等于该问题没有标准答案',
    warning: '与 not_found 配套的人读说明',
  }
}

export function kbHotFieldNotes(): Record<string, string> {
  return {
    question: '原样透传的厂商载荷元素字段（该分类下的热门问题文本，历史实测元素只含 question 键）。'
      + '这是使用排行（默认时间窗近 6 天，文档口径、未实测），不是答复或全量知识',
    applied: '本次实际发送的参数（回显输入，含默认 limit）',
    'applied.robot_id': '本次查询的机器人 id',
    'applied.category_names': '本次查询的分类名数组（知识库分类树的名字，≤5 级）',
    'applied.limit': '本次请求的条数上限（默认 10，1..1000）',
    endpoint: '本次调用的接口 id',
    not_found: '接口返回成功但结果为空数组：该分类近 6 天窗口内没有使用记录（窗口长度是文档口径、未实测）。'
      + '⚠️ 空数组是合法成功结果，不等于该分类没有知识',
    warning: '与 not_found 配套的人读说明',
  }
}

async function kbAnswer(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, ANSWER_SPEC.flags, { command: 'kb answer' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
    requireFlags(parsed.values, ['--robot-id', '--question'])
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  let robotId: number
  try {
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const question = parsed.values.get('--question')!
  return runKb('robot.data.queryStandardByEffectiveQuestion', { robotId, questionName: question }, (r, spec) => ok(r.payload ?? null, {
    endpoint: spec.id,
    field_notes: kbAnswerFieldNotes(),
    applied: { robot_id: robotId, question },
    ...(r.notFound
      ? { not_found: true, warning: '接口返回成功但载荷为空 —— 该接口是完全匹配（questionName 必须与标准问题文本完全一致），'
        + '多一个字都不命中；请核对文本，或用 qiyu kb search 模糊检索' }
      : {}),
  }))
}

async function kbCommon(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, COMMON_SPEC.flags, { command: 'kb common' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  let robotId: number | undefined
  try {
    const rawRobot = parsed.values.get('--robot-id')
    robotId = rawRobot === undefined ? undefined : parsePositiveInt(rawRobot, '--robot-id')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const fromType = parsed.values.get('--from-type')
  const body: Record<string, unknown> = {}
  if (robotId !== undefined) body.robotId = robotId
  if (fromType !== undefined) body.fromType = fromType
  return runKb('robot.session.commonQuestions', body, (r, spec) => ok(r.payload ?? null, {
    endpoint: spec.id,
    field_notes: kbCommonFieldNotes(),
    applied: { robot_id: robotId ?? null, from_type: fromType ?? null },
    ...(r.notFound
      ? { not_found: true, warning: `接口返回成功但载荷为空（${EMPTY_SHAPE_NOTE}）——`
        + '通常是该机器人没有常用问题配置，或该 robotId/fromType 组合下无数据（结构性空载荷的推断，载荷语义未实测）' }
      : {}),
  }))
}

async function kbAssociate(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, ASSOCIATE_SPEC.flags, { command: 'kb associate' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
    requireFlags(parsed.values, ['--content'])
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  let robotId: number | undefined
  try {
    const rawRobot = parsed.values.get('--robot-id')
    robotId = rawRobot === undefined ? undefined : parsePositiveInt(rawRobot, '--robot-id')
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  const content = parsed.values.get('--content')!
  const body: Record<string, unknown> = { ...(robotId !== undefined ? { robotId } : {}), content }
  return runKb('robot.session.msgAssociate', body, (r, spec) => ok(r.payload ?? null, {
    endpoint: spec.id,
    field_notes: kbAssociateFieldNotes(),
    applied: { content, robot_id: robotId ?? null },
    ...(r.notFound
      ? { not_found: true, warning: '该访客输入没有关联到任何问题（形状 D-nf：空报文即查无此物）。'
        + '这是咨询引导的空结果，不等于该问题没有标准答案（答复请用 kb answer）；换一种表述再试也可能有结果' }
      : {}),
  }))
}

async function kbHot(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseValueFlags>
  let robotId: number
  let names: string[]
  let limit: number
  try {
    parsed = parseValueFlags(argv, HOT_SPEC.flags, { command: 'kb hot' })
    if (parsed.bools.has('--help') || parsed.bools.has('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
    requireFlags(parsed.values, ['--robot-id'])
    robotId = parsePositiveInt(parsed.values.get('--robot-id')!, '--robot-id')
    const rawNames = parsed.multi.get('--category-name')
    if (rawNames === undefined || rawNames.length === 0) {
      throw new ValueFlagError('缺少必填参数：--category-name（可重复，1..5 级）')
    }
    if (rawNames.length > 5) {
      throw new ValueFlagError(`--category-name 最多 5 级（收到 ${rawNames.length} 级）`)
    }
    names = rawNames
    const rawLimit = parsed.values.get('--limit')
    limit = rawLimit === undefined ? 10 : parsePositiveInt(rawLimit, '--limit')
    if (limit > 1000) throw new ValueFlagError(`--limit 超出上限 1000（收到 ${limit}）`)
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  return runKb('robot.data.getQuestionsByCategoryName', { robotId, categoryName: names, limit }, (r, spec) => ok(r.payload ?? null, {
    endpoint: spec.id,
    field_notes: kbHotFieldNotes(),
    applied: { robot_id: robotId, category_names: names, limit },
    ...(r.notFound
      ? { not_found: true, warning: '该分类近 6 天窗口内没有使用记录（接口返回空数组，窗口长度是文档口径、未实测）——'
        + '空数组是合法成功结果，不等于该分类没有知识；默认时间窗为近 6 天（文档口径）' }
      : {}),
  }))
}

export async function kbCommand(argv: string[]): Promise<number> {
  setPretty(false) // G1：每条命令入口重置输出格式（同进程多次 run 不残留）。
  const [sub, ...rest] = argv
  if (sub === undefined) {
    return usageFail('用法：qiyu kb <子命令> [参数]（`qiyu kb --help` 查看全部）',
      `可用子命令：${ALL_KB_SUBS.join('、')}`)
  }
  if (sub === '--help' || sub === '-h') {
    const problem = helpArgsError(rest, KB_SPECS.flatMap((sp) => sp.flags), '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(KB_USAGE)
    return EXIT.OK
  }
  if (sub === '--pretty') {
    const problem = helpArgsError(rest, KB_SPECS.flatMap((sp) => sp.flags))
    if (problem !== undefined) return usageFail(`${problem}。--pretty 不接受额外参数`)
    const badPos = prettyPositionalProblem(rest, KB_SPECS)
    if (badPos !== undefined) return usageFail(badPos)
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(KB_USAGE)
      return EXIT.OK
    }
    return usageFail(prettyAfterSubcommand('kb'))
  }
  if (sub === 'search') return kbSearch(rest)
  if (sub === 'detail') return kbDetail(rest)
  if (sub === 'categories') return kbCategories(rest)
  if (sub === 'answer') return kbAnswer(rest)
  if (sub === 'common') return kbCommon(rest)
  if (sub === 'associate') return kbAssociate(rest)
  if (sub === 'hot') return kbHot(rest)
  if (Object.hasOwn(KB_WRITE_HANDLERS, sub)) {
    return KB_WRITE_HANDLERS[sub]!(rest, KB_USAGE)
  }
  return usageFail(`未知子命令：${describeArgs([sub])}\n可用子命令：${ALL_KB_SUBS.join('、')}`,
    '`qiyu kb --help` 查看完整用法')
}
