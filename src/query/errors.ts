// src/query/errors.ts
// DuckDB 原生错误 → 中文 QueryFailure（spec §十一 分派表）—— 查询层唯一的错误翻译出口。
//
// 分工（plan Task 3/5 裁决）：
//   · `query/sandbox.ts` 只抛**已分类**的错误（带 kind，部分带 code/hint/retryable）；
//   · 本文件负责把**执行期原生错误**（无 kind 的英文原文）细化成中文 + 表/列候选；
//   · 命令层统一走 `thrownToQueryExit`，不自己拼 fail/usageFail。
//
// 三条硬规则：
//   1. **已带 kind 的错误原样透传** —— 不重新分类。sandbox 的 usage/sandbox_blocked/
//      query_timeout/store_locked 都是有意分好的，这里再猜一次只会把语义改坏。
//      唯一例外（裁决 R9）：sandbox 把原生错误挂在 `cause` 上时，kind/code 仍以 sandbox
//      为准，但「表/列不存在」的中文消息与候选从 cause 原文补算（见 classifyDuckDbError ①）。
//   2. **不裸透英文**：所有 message 以中文开头，原生原文放在括号/冒号后（spec §十一）。
//   3. **候选不硬凑**：DuckDB 自己的 `Did you mean "x"` 可能是系统表噪音（探针 15：
//      未知表时给出 `pg_constraint`）；以 `TABLES` 计算出的候选为先，原生候选只补位。
//
// ⚠️ 分层约束（spec §5.1）：不 import `sync/`、`commands/`。`output.ts` 是 CLI 输出层
// （信封与退出码），不是命令层，可以 import。
import { fail, failCompact, sanitizeMessage, stripSqlEcho, storeInitCommand, syncRunCommand, dbTablesCommand, dbDescribeCommand, querySqlCommand, SQL_ARG_REPLACE_NOTE, PG_SEARCH_PATH_ALT } from '../output.js'
import type { StoreLocation } from '../output.js'
import type { TableDef } from '../store/schema.js'
import {
  isLayer2Blocked, duckDbSaysMissingName, isOutOfMemory, isBinderOrCatalogError,
  isParserError, withoutSqlEcho, stripOomSolutions, sqliteSaysMissingName, isSqliteSyntaxError,
  pgSaysMissingName, isPgSyntaxError, isPgMissingFunction,
} from './native-error.js'
import { stderrDiagnostic } from '../core/stderr-notice.js'
import { isPostgresUri, isSqlUri } from '../core/db-uri.js'

/**
 * OOM 的可操作 hint（2026-11-05：两处出口共用一份，避免同一成因两种说法）。
 *
 * ⚠️ 不能照抄 DuckDB 报文里的「Possible solutions」：那三条 SET 在只读沙箱里**必然失败**
 * （`lock_configuration=true`，实测报 `configuration has been locked`）—— 建议一串
 * 跑不动的命令比不给建议更糟。给的是本通道真能做的动作。
 */
export const OOM_HINT = '缩小时间范围、加过滤条件或减少排序/分组的列再试。'
  + '⚠️ 只读沙箱锁定了配置，DuckDB 报错里建议的 SET memory_limit / threads 等在这里会以 '
  + 'configuration has been locked 失败，不要照做'

export interface QueryFailure {
  code: string
  kind: string
  retryable: boolean
  message: string
  hint?: string
}

/** 候选上限（spec §十一 / brief）：超过即截断并加「等」。 */
const CANDIDATE_LIMIT = 5
/** 编辑距离上限：只接受「打错一两个字符」的输入，再远就不是同一个名字了。 */
const MAX_DISTANCE = 2

/** 已分类错误的可选字段（sandbox.ts 的 SandboxError 形态）。 */
interface ClassifiedError {
  message: string
  kind: string
  code?: string
  hint?: string
  retryable?: boolean
  /** 原生错误原文（sandbox 在 prepare 期包装时挂上，裁决 R9）。 */
  cause?: unknown
}

function asClassified(e: unknown): ClassifiedError | null {
  if (typeof e !== 'object' || e === null) return null
  const o = e as Record<string, unknown>
  if (typeof o.kind !== 'string' || o.kind === '') return null
  return {
    message: typeof o.message === 'string' ? o.message : String(e),
    kind: o.kind,
    code: typeof o.code === 'string' ? o.code : undefined,
    hint: typeof o.hint === 'string' ? o.hint : undefined,
    retryable: typeof o.retryable === 'boolean' ? o.retryable : undefined,
    cause: o.cause,
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Levenshtein 编辑距离（两行滚动数组；名字都很短，无需优化）。 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[b.length]
}

/**
 * 从候选名字里挑出与输入相关的（spec §十一「无候选时从 TABLES 计算」）。
 *
 * 排序规则：前缀匹配优先（`sess` → `sessions`），其次编辑距离 ≤ 2（`sessons` → `sessions`）。
 * 大小写不敏感比较（DuckDB 标识符大小写不敏感，探针 15），返回**定义时的大小写**。
 * 完全不相干的输入返回空数组 —— 不硬凑候选比给一堆噪音更有用。
 */
export function suggestNames(input: string, names: readonly string[], max = CANDIDATE_LIMIT): string[] {
  const needle = input.toLowerCase()
  if (needle === '' || max <= 0) return []
  const scored: Array<{ name: string; rank: number; distance: number }> = []
  const seen = new Set<string>()
  for (const name of names) {
    const lower = name.toLowerCase()
    if (seen.has(lower)) continue // 名字池里重复（列名跨表重名）
    seen.add(lower)
    const distance = levenshtein(needle, lower)
    // 仅大小写不同的精确同名（edge F6）：`SESSIONS` → `sessions`。此前 `lower === needle`
    // 直接 continue 把「只差大小写」的正确答案排除了，Agent 反而拿不到候选；而 DuckDB
    // 标识符大小写不敏感（同一写法在 --sql 通道能跑通），必须把该名字本身作为候选。
    if (lower === needle) {
      if (name !== input) scored.push({ name, rank: -1, distance: 0 })
      continue
    }
    const isPrefix = lower.startsWith(needle) || needle.startsWith(lower)
    if (isPrefix) scored.push({ name, rank: 0, distance })
    else if (distance <= MAX_DISTANCE) scored.push({ name, rank: 1, distance })
  }
  // 同 rank 内距离近者优先；再按名字排序保证输出稳定（不依赖 TABLES 的定义顺序）。
  scored.sort((x, y) => x.rank - y.rank || x.distance - y.distance || x.name.localeCompare(y.name))
  return scored.slice(0, max).map((s) => s.name)
}

/**
 * 原生候选：`Did you mean "x"?`、`Candidate bindings: "a", "b"` 或
 * `Candidate tables: "t"`（探针 15 + 审查实测）。
 * ⚠️ 容忍双冒号变体 `Candidate bindings: : "payload"`（DuckDB 1.5.6-r.1 实测）。
 */
function nativeCandidates(msg: string): string[] {
  const didYouMean = /Did you mean "([^"]+)"/.exec(msg)
  if (didYouMean) return [didYouMean[1]]
  const bindings = /Candidate (?:bindings|tables):\s*:?\s*((?:"[^"]+"(?:,\s*)?)+)/.exec(msg)
  if (bindings) return [...bindings[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
  return []
}

/**
 * 候选合并：`suggestNames` 的结果在前（来自 TABLES，是用户真正可能想要的），
 * 原生候选只补位 —— 原生候选可能是系统表（`pg_constraint`），不能无条件排第一。
 *
 * ⚠️ 原生候选必须**再过一次相关性闸门**（正确性 P2）：DuckDB 的 binder 会给出与自己
 * 无关的候选（实测删掉 `robot_summary` 后 → `候选：staff_group_members`），照单全收会
 * 把 Agent 推向另一张表、且与 `TABLES` 无关。`suggestNames` 用的同一阈值（前缀或距离 ≤2）
 * 在这里同样适用 —— 不硬凑（spec §十一）。过滤后为空则退回「用 db tables 查看」。
 */
function mergeCandidates(primary: string[], native: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const n of [...primary, ...native]) {
    // 大小写不敏感去重：DuckDB 标识符大小写不敏感，`Sessions` 与 `sessions` 是同一个名字。
    const key = n.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(n)
  }
  return out
}

/** 「候选：a、b、c」（超过上限截断并加「等」，spec §十一）。 */
function candidateHint(candidates: string[]): string {
  const shown = candidates.slice(0, CANDIDATE_LIMIT)
  const suffix = candidates.length > CANDIDATE_LIMIT ? '等' : ''
  return `候选：${shown.join('、')}${suffix}`
}

// —— 表/列不存在的四种原生形态（探针 15 + 审查实测，1.5.6-r.1）——
// ① `Catalog Error: Table with name sessons does not exist!`
// ② `Binder Error: Referenced table "sessons" not found!`（限定名 `sessons.paylod`）
// ③ `Binder Error: Table "sessions" does not have a column named "paylod"`
// ④ `Binder Error: Referenced column "paylod" was not found because the FROM clause is missing`
// 四条都锚定错误类别前缀（`Binder Error:` / `Catalog Error:`）——不能省（审查 Minor 20）：
// DuckDB 的错误消息会**回显 SQL 原文**（`LINE 1: …`），Parser Error 的报错里若恰好含
// `Referenced column "x" not found` 字样，无锚的正则会把「语法错」误判成「列不存在」。
// 实测：`SELECT 1 WHERE x = Referenced column "zzz" not found` → 原文是 Parser Error。
//
// ⚠️⚠️ **只锚类别前缀还不够**（2026-11-01 审查实测，与 PR #54 的报文回声污染同一形态）：
// 回显区与列值都是**用户写的文本**，里面可以逐字含类别前缀。实测两个假归因：
//   · `Parser Error: …` 的 `LINE 1:` 回显里写 ``SELEC'Binder Error: Referenced table "sessons" not found!'``
//     → 纯**语法错**被报成「表 sessons 不存在」+ 候选 `sessions`（Agent 会去改它没写过的表名）；
//   · `SELECT … LIMIT '<值>'` 在 **prepare 期**常量折叠，`Conversion Error: Could not convert
//     string 'Catalog Error: Table with name zzz does not exist!' to INT64 …` —— 值里的类别前缀
//     让 `TABLE_NAME_RE` 命中，**类型转换错误**被报成「表 zzz 不存在」。
// 判据因此收进 `native-error.ts` 的 `duckDbSaysMissingName`（**唯一实现点**）：先剥 SQL 回显，
// 再要求 DuckDB **自己那句话在开头** —— 真报文的类别前缀就在报文开头（探针逐字核对：
// `Catalog Error: Table with name sessons does not exist!`），唯一带包装的是 Parser
//（`Failed to extract statements: Parser Error:`），而它不在本判据要认的类别里。
const TABLE_NAME_RE = /Catalog Error: Table with name ([^\s]+) does not exist/
const TABLE_REF_RE = /Binder Error: Referenced table "([^"]+)" not found/
const COLUMN_NAMED_RE = /Binder Error: Table "[^"]+" does not have a column named "([^"]+)"/
const COLUMN_NAME_RE = /Binder Error: Referenced column "([^"]+)" (?:was )?not found/

/** 四条的**唯一判定入口**：DuckDB 自己说「表/列不存在」才算（回显/列值里的仿冒串不算）。 */
function matchMissingName(msg: string, patterns: readonly RegExp[]): RegExpExecArray | null {
  for (const p of patterns) {
    const m = duckDbSaysMissingName(msg, p)
    if (m !== null) return m
  }
  return null
}

/**
 * 「声明有而库中无」的成因与对策（**唯一实现**：db tables 的 warning、db describe 的
 * warning、query --table 与 stats fields 的 hint 四个出口共用——同一事实四处拷贝必然漂移，
 * 而 `db describe` 曾经独立写成「未同步或未建库」，两个成因都到不了该分支）。
 *
 * ⚠️ 成因口径经实测收窄（2026-10-29），「未同步」「未建库」两条都到不了这里：
 * · 「未同步」不产生缺表：`store init` 的迁移一次建全部声明表，从未同步的库 25 张声明表
 *   全在（row_count=0，无缺表警告）；`sync run` 自身也先调 `store.init()`（sync-run.ts）。
 * · 「未建库」到不了这个分支：`openGuardedSession` 先要求 `schema_version` 存在——库文件
 *   不存在或零表时早已是 `store_not_initialized`（实测）。
 * 能到达的只有两种：① 旧版 CLI 建的库，部分迁移没跑完（store init 会重放
 * `version > MAX(version)` 的迁移，可补建）；② 迁移已完成后表被删/损坏（store init
 * 返回 ok 但**不会**重建该表——迁移已跳过；重新同步只会 Catalog Error
 * `Table with name … does not exist`，实测）。
 * 故文案不得承诺「store init 一定能修」，也不得把 Agent 指向「先同步一次」。
 * ⚠️ 「重建库」是**破坏性**动作（CodeRabbit 2026-10-29 major）：库中可能有 `db tables`
 * 警告过的「未声明表」，也可能有超出 API 回补窗口的本地历史——删除库文件后，重建 +
 * 重新同步都拿不回来。文案必须要求先备份再删除。
 * ⚠️ 命令必须**指向本次的库**（2026-10-30 真库实测）：这些 hint 出现在
 * `--db <自定义路径>` 的输出里，裸 `qiyu store init` 会建**默认库**、原命令仍缺表。
 * 渲染走 `storeInitCommand(path)` / `syncRunCommand(path)`（output.ts 的唯一实现）。
 */
export function missingTableCauses(path: string, profileFlag?: string, backendFlag?: string): string {
  const head = '若为建库未完成（迁移未跑完），运行 ' + storeInitCommand(path, profileFlag, backendFlag)
    + ' 可补建缺失的迁移；'
    + '若迁移已完成而表被删或损坏，store init 不会重建该表，重新同步也只会写入失败（缺表）——'
  // ⚠️ 「删库重建」只对**文件型**库成立（Codex recheck27 Orca P2-2）：postgres / mysql 的库
  // 由服务端持有，没有「库文件」可备份/删除（旧文案教用户删一个不存在的东西，且 PG 的库
  // 还可能装着别的 schema 的业务表 —— 照做会误伤）。服务器型后端给「换新的库/连接串」。
  if (isSqlUri(path)) {
    // search_path 替代方案只对 PostgreSQL 成立（它的 schema = 连接串里的 search_path）；
    // MySQL 没有这层可选范围（库名就是连接串 path），给 MySQL 用户的 hint 不得提它
    // （CodeRabbit recheck27 delta minor）。
    const alt = isPostgresUri(path) ? PG_SEARCH_PATH_ALT : ''
    return head + '需换一个库：在服务端新建一个空库' + alt + '，'
      + '再把 --db 换成新库的连接串跑 ' + storeInitCommand('<新连接串>', profileFlag, backendFlag) + ' 建库、'
      + syncRunCommand('<新连接串>', profileFlag, backendFlag) + ' 重新拉取'
      + '（把 <新连接串> 整段替换成新连接串，不要指回原库）'
      // 换库与文件型库的「重建」一样会丢本地历史（Codex recheck27 复审 P3-3：此前只有
      // 文件型分支写了这句，而换新库恰恰是「不删原库」的推荐路径，更容易被当成无所谓）。
      + '（新库里不会带过去未声明表与超出 API 回补窗口的本地历史 —— 切换前先备份或保留原库）'
  }
  return head + '需重建库：先备份库文件，再删除并重新 ' + storeInitCommand(path, profileFlag, backendFlag) + '、'
    + syncRunCommand(path, profileFlag, backendFlag)
    + '（未声明表与超出 API 回补窗口的本地历史无法靠重建恢复，删除前先确认）'
}

/** 表不存在的中文消息 + 候选 hint（原生分支与 cause 补算分支共用，裁决 R9）。 */
function tableNotFound(name: string, msg: string, tables: readonly TableDef[], loc?: StoreLocation): { message: string; hint: string } {
  const candidates = mergeCandidates(
    // 多要一个：只有知道「还有第 6 个」才能决定 hint 末尾加不加「等」。
    suggestNames(name, tables.map((t) => t.name), CANDIDATE_LIMIT + 1),
    // 原生候选（正确性 P2）同样过相关性闸门：DuckDB 的 `Candidate bindings/tables`
    // 可能给出与本输入毫无关系的名字（实测 `robot_summary` → `staff_group_members`），
    // 直接当「候选」展示会把 Agent 推向另一张表。只保留通过 `suggestNames` 阈值的那部分。
    suggestNames(name, nativeCandidates(msg), CANDIDATE_LIMIT + 1),
  )
  return {
    message: `表 ${name} 不存在`,
    hint: candidates.length > 0 ? candidateHint(candidates) : '用 `' + dbTablesCommand(loc) + '` 查看可用表',
  }
}

/** 列不存在的中文消息 + 候选 hint（候选池 = 全部表的全部列名：SQL 不告诉我们 FROM 哪张表）。 */
function columnNotFound(name: string, msg: string, tables: readonly TableDef[], loc?: StoreLocation): { message: string; hint: string } {
  const allColumns = [...new Set(tables.flatMap((t) => t.columns.map((c) => c.name)))]
  const candidates = mergeCandidates(
    suggestNames(name, allColumns, CANDIDATE_LIMIT + 1),
    // 同 tableNotFound：原生候选须过相关性闸门（正确性 P2）。
    suggestNames(name, nativeCandidates(msg), CANDIDATE_LIMIT + 1),
  )
  return {
    message: `列 ${name} 不存在`,
    hint: candidates.length > 0
      ? candidateHint(candidates)
      : '用 `' + dbDescribeCommand('<表>', loc) + '` 查看列清单',
  }
}

/**
 * 原文 → 表/列不存在的 { message, hint }（四种形态统一入口）。
 * 不是表/列不存在时返回 null —— 调用方自行决定后续分派。
 */
function missingNameFailure(
  msg: string,
  tables: readonly TableDef[],
  loc?: StoreLocation,
): { message: string; hint: string } | null {
  const byTableName = matchMissingName(msg, [TABLE_NAME_RE, TABLE_REF_RE])
  if (byTableName) return tableNotFound(byTableName[1], msg, tables, loc)
  const byColumn = matchMissingName(msg, [COLUMN_NAMED_RE, COLUMN_NAME_RE])
  if (byColumn) return columnNotFound(byColumn[1], msg, tables, loc)
  // SQLite（C2-read）：`no such table: X` / `no such column: X`，判据自带开头锚定
  //（`native-error.ts` 的 `sqliteSaysMissingName`）。`main.` 限定名去掉后再算候选，
  // 消息里保留原文（用户写的就是它）。
  const sqlite = sqliteSaysMissingName(msg)
  if (sqlite !== null) {
    const bare = sqlite.name.startsWith('main.') ? sqlite.name.slice('main.'.length) : sqlite.name
    return sqlite.kind === 'table'
      ? tableNotFound(bare, msg, tables, loc)
      : columnNotFound(bare, msg, tables, loc)
  }
  // PostgreSQL（C2-pg）：`relation "X" does not exist` / `column "X" does not exist`。
  const pg = pgSaysMissingName(msg)
  if (pg !== null) {
    return pg.kind === 'table'
      ? tableNotFound(pg.name, msg, tables, loc)
      : columnNotFound(pg.name, msg, tables, loc)
  }
  return null
}

/**
 * PG「函数不可见」的唯一文案（未包装分支与已分类分支共用）。
 *
 * ⚠️ 报文的成因**不是**「函数不存在」（2026-12-20 全项目复评 recheck27 P1-1 实测）：
 * PG 对「函数不存在」与「函数不在当前 `search_path` 里」**一律**说
 * `function X(...) does not exist`。本 CLI 把会话 `search_path` 钉到 `current_schema()`
 * （`core/pg-session.ts`），于是当前 schema 之外的扩展函数（如装在 `public` 的
 * pgcrypto 的 `digest`）会以这句话报错 —— **函数其实存在**，只是被移出了解析范围。
 *
 * ⚠️ 照原文说「函数不存在」会把 Agent 引向错误结论（改函数名、放弃调用）。报文必须
 * 点破真实成因，并把**唯一可用的改法**说出来：显式写 schema 名。
 *
 * ⚠️ 这条只覆盖 PG；别的后端没有 `search_path` 概念，函数不在解析范围是字面意思上的
 * 不存在（那条走 ⑥ 的通用「SQL 无法执行」，不在本函数范围内）。
 */
function pgMissingFunctionFailure(msg: string): { message: string; hint: string } {
  return {
    message: `SQL 引用的函数在当前 schema 的搜索路径里不可见：${msg}`,
    hint: '本 CLI 把会话 search_path 钉到本库所在的 schema，未限定名只解析该 schema 内的对象；'
      + '该函数若装在别的 schema，请显式写 schema 名调用（如 public.digest(...)）',
  }
}

/**
 * 原生错误 → QueryFailure（spec §十一 分派表）。
 *
 * 分派顺序有意义：先透传已分类错误，再按原文形态分流。
 * ⚠️ layer2 的判定与 sandbox **同源**（`query/native-error.ts` 的 `isLayer2Blocked`，
 * 2026-11-01 单一实现点；此前两处各写一份逐字相同的正则）：锚类别前缀
 * `Permission Error:` + 特征句，并在判定前剥掉 SQL 回显 —— 只认「配置禁用了文件系统」
 * 的措辞，**不认裸 `Permission Error`**（读库文件本身的 OS 权限错误也带这个前缀，
 * 误报成「已被只读沙箱拦截」会把环境问题说成用法问题）。
 * `retryable` 一律 false：这些都是确定性错误，重试同一个查询只会得到同样的结果。
 */
export function classifyDuckDbError(e: unknown, tables: readonly TableDef[], loc?: StoreLocation): QueryFailure {
  // ① 已分类错误原样透传（sandbox 的分工：它分类，这里不重新分类）。
  // ⚠️ 唯一例外（裁决 R9）：sandbox 在 prepare 期把原生 Catalog/Binder 错误包成
  // `usage`/`query_error` 并把原文挂在 `cause` 上 —— kind/code 仍以 sandbox 为准，
  // 但「表/列不存在」的中文消息与候选要从 cause 原文补算，否则候选永远算不出来
  //（Task 8 验收「未知表 → 候选」）。cause 无关时一律不动，message 保持 sandbox 原文。
  const classified = asClassified(e)
  if (classified) {
    const f: QueryFailure = {
      code: classified.code ?? classified.kind,
      kind: classified.kind,
      retryable: classified.retryable ?? false,
      message: classified.message,
    }
    if (classified.hint !== undefined) f.hint = classified.hint
    if (classified.cause !== undefined && classified.cause !== null) {
      const causeMsg = errorText(classified.cause)
      // 表/列不存在只对 usage 补算（sandbox 的 prepare 期包装；Minor #6 守卫）。
      if (classified.kind === 'usage') {
        const refined = missingNameFailure(causeMsg, tables, loc)
        if (refined) {
          f.message = refined.message
          f.hint = refined.hint
        } else if (isParserError(causeMsg) || isSqliteSyntaxError(causeMsg)) {
          // cause 是原生语法错时把包装语从「SQL 无法执行」纠正为「SQL 语法错误」——
          // 与未包装分支同一措辞（两条路径对同一成因说法一致）。DuckDB 与 SQLite 共用。
          f.message = `SQL 语法错误：${causeMsg}`
        } else if (isPgMissingFunction(causeMsg)) {
          // ⚠️ PG 函数不可见（2026-12-20 全项目复评 recheck27 P3-5）：此前这条补算
          // **只存在于未包装分支**（④d），而 PG 沙箱把 42883 分类成 usage 并挂了 cause
          // → 走的是本分支（已分类）→ ④d 永远走不到，文案与 hint 从落地起就没生效过。
          // 补在这里（与 ④d 同一份文案，见 `pgMissingFunctionFailure`）才真正可达。
          const pgFn = pgMissingFunctionFailure(causeMsg)
          f.message = pgFn.message
          f.hint = pgFn.hint
        }
      }
      // R11：sandbox 的执行期 catch 把 OOM 包成 internal 且（修复后）挂 cause ——
      // message 保持 sandbox 原文，只补可操作 hint。⚠️ 原文里那段「Possible solutions」
      // 的 SET 在只读沙箱里必然失败（见 `stripOomSolutions` 与 `OOM_HINT`），必须剥掉。
      if (classified.kind === 'internal' && isOutOfMemory(causeMsg)) {
        f.message = stripOomSolutions(f.message)
        f.hint = OOM_HINT
      }
    }
    return f
  }

  const msg = errorText(e)

  // ② layer2 拦截（文件/网络）：spec §十一 行 4。判据与 sandbox 同源
  // （`native-error.ts` 的 `isLayer2Blocked`，单一实现点；形态与边界见那里）。
  if (isLayer2Blocked(msg)) {
    return {
      kind: 'usage', code: 'sandbox_blocked', retryable: false,
      message: '该语句尝试访问文件或网络，已被只读沙箱拦截',
    }
  }

  // ③ 表/列不存在：spec §十一 行 5（四种原生形态统一走 missingNameFailure）。
  const missing = missingNameFailure(msg, tables, loc)
  if (missing) {
    return { kind: 'usage', code: 'query_error', retryable: false, ...missing }
  }

  // ④ SQL 语法错：spec §十一 行 6 —— 中文包装 + 底层原文（原文自带位置信息，保留全部行）。
  // 判据走唯一实现点（锚开头 + 剥回显）：子串判会被列值里那句 `Parser Error` 伪造，
  // 把类型转换错误说成语法错（修法完全不同：改数据 vs 改 SQL）。
  if (isParserError(msg)) {
    return {
      kind: 'usage', code: 'query_error', retryable: false,
      message: `SQL 语法错误：${msg}`,
    }
  }

  // ④b SQLite 语法错（C2-read）：`near "…": syntax error` / `incomplete input`。
  // 判据锚在报文开头（`native-error.ts` 的 `isSqliteSyntaxError`）——SQLite 的
  // `near` 片段是用户自己的 SQL 文本，保留但由唯一出口 `sanitizeMessage` 净化。
  if (isSqliteSyntaxError(msg)) {
    return {
      kind: 'usage', code: 'query_error', retryable: false,
      message: `SQL 语法错误：${msg}`,
    }
  }

  // ④c PostgreSQL 语法错（C2-pg）：`syntax error at or near "…"`。
  if (isPgSyntaxError(msg)) {
    return {
      kind: 'usage', code: 'query_error', retryable: false,
      message: `SQL 语法错误：${msg}`,
    }
  }

  // ④d PostgreSQL 函数不可见（C2-pg）：**唯一实现点**（未包装分支与已分类分支共用 ——
  // 2026-12-20 全项目复评 recheck27 P3-5：此前它只写在未包装分支里，而 PG 沙箱把
  // 42883 分类成 usage 并挂 cause → 走的永远是已分类分支 → 这段从落地起就是死代码）。
  if (isPgMissingFunction(msg)) {
    return { kind: 'usage', code: 'query_error', retryable: false, ...pgMissingFunctionFailure(msg) }
  }

  // ⑤ 未绑参：spec §十一 行 6（「SQL 语法错 / 未绑参」同归 usage/query_error）。
  // ⚠️ 实测两件事：① 真报文前缀是 `Invalid Input Error: Expected 1 parameters, but none were
  // supplied`（探针：`conn.run('SELECT ?')`）；prepared 路径抛的是另一句
  // `Values were not provided for the following prepared statement parameters`。本 CLI 的
  // 沙箱在 layer1-③ 用 `parameterCount !== params.length` **提前拦下**，所以这一支在
  // 用户 SQL 路径上不可达，是防御支；② 即便如此也**锚开头 + 剥回显** —— 子串判同样可被
  // 回显里那句字面量伪造（与 ③⑥⑦ 同族），假归因不会因为分支不可达就变得无害。
  if (/^\s*Invalid Input Error:\s*Expected \d+ parameters/i.test(withoutSqlEcho(msg))) {
    return {
      kind: 'usage', code: 'query_error', retryable: false,
      message: `SQL 参数个数不匹配：${msg}`,
      hint: '请把过滤条件写成字面量；参数化查询仅供 CLI 内部代码使用',
    }
  }

  // ⑥ 其余 Binder / Catalog 错误（函数不存在、类型不匹配等）：同样是 SQL 写错了。
  // 判据走唯一实现点（锚开头 + 剥回显，容忍 `Failed to extract statements: ` 包装）：
  // 子串判会被列值/回显里的 `Catalog Error:` 伪造，把类型转换错误说成 SQL 写错。
  if (isBinderOrCatalogError(msg)) {
    return {
      kind: 'usage', code: 'query_error', retryable: false,
      message: `SQL 无法执行：${msg}`,
      hint: '请检查表名、列名与 SQL 语法',
    }
  }

  // ⑦ 内存不足：环境问题，不是 SQL 写错 —— internal + 可操作 hint。
  // 判据走唯一实现点：子串判会被列值里的 `Out of Memory Error` 伪造，给类型转换错误
  // 补一条「缩小时间范围」的假修法。
  if (isOutOfMemory(msg)) {
    return {
      kind: 'internal', code: 'internal', retryable: false,
      message: `查询内存不足（${stripOomSolutions(msg)}）`,
      hint: OOM_HINT,
    }
  }

  // ⑧ 其余执行期错误 → internal，中文包装 + 底层原文（不裸透，spec §十一 末行）。
  return {
    kind: 'internal', code: 'internal', retryable: false,
    message: `查询执行失败（底层：${msg}）`,
    hint: '请检查查询条件；若反复出现请报告此问题',
  }
}

/**
 * 命令层统一出口：分类后写信封并返回退出码。
 *
 * usage 错误必须**双通道**：stderr 给人读的纯文本 + stdout 的 `{ok:false,error}` JSON
 * （与 `output.usageFail` 同一契约）。但 `usageFail` 把 code 固定成 `'usage'`，会丢掉
 * spec §十一 分派表的 code 列（`query_error` / `sandbox_blocked`）——而命令层测试
 * （plan Task 8「多语句 / COPY / ATTACH → sandbox_blocked」）正是按 code 断言的。
 * ⚠️ **这是有意偏离 `usageFail`，不是遗漏**（controller 裁决 R9 concern #2 确认保留）：
 * 故这里复刻 usageFail 的 stderr 写法，stdout 交回 `output.ts` 的出口渲染，保留真实 code。
 * ⚠️ 紧凑信封**必须复用 `failCompact`**（2026-11-02 实测修）：此前这里只复刻了 stderr
 * 写法、直接调 `fail()`，于是 `query --sql 'SELEC 1' --pretty` 输出**缩进**错误信封、
 * 退出码 2 —— 与 `usageFail` 承诺的「用法错误永远紧凑」相反。复刻一半比不复刻更危险：
 * 两处看着都在「照同一份契约做」，行为却不同。
 */
export function thrownToQueryExit(
  e: unknown, tables: readonly TableDef[], noMask = false, loc?: StoreLocation,
): number {
  return emitQueryFailure(classifyDuckDbError(e, tables, loc), noMask)
}

/**
 * 已分类失败的唯一出口（`thrownToQueryExit` 与 `--table` 漂移识别共用）。
 * usage 双通道：stderr 纯文本 + stdout JSON（见上一段的说明）。
 *
 * `noMask` 只影响**转换错误回显里的值**（见下）；默认（false）脱敏。
 */
export function emitQueryFailure(f: QueryFailure, noMask = false): number {
  // security S3/S4：DuckDB 原文与调用方输入都可能带终端控制字符，且 Parser/Binder 错误
  // 会回显整行 SQL（其中可能含调用方写进 SQL 的 PII）。在**唯一出口**统一净化 + 裁掉
  // SQL 回显 —— 逐调用点补会漏（security 实测同文件内两种行为并存）。
  //
  // ⚠️ 转换错误还会回显**表里的真实值**（CodeRabbit 终审 major）：实测
  // `SELECT CAST(userPhone AS INT) FROM sessions` →
  // `Conversion Error: Could not convert string '13800138000' to INT32 …`
  // —— 那是查询结果行之外的一条独立泄漏通道（脱敏只作用于 rows，错误消息不经过它）。
  //
  // ⚠️ **不止单引号一种句式**（安全审查 Major，2026-10-20 用随包 `libduckdb.dylib` 的
  // 格式串 + 实跑核对）：同一个值会以不同包装回显，只挡一种就漏其余——
  //   · `Could not convert string '…' to INT32`        （单引号，INT/BIGINT）
  //   · `Could not convert string "…" to DECIMAL(5,2)` （双引号，实测）
  //   · `Could not parse string "…" according to format specifier "%Y"`（strptime，实测）
  //   · `Casting value "…" to type … failed: value is out of range!`
  //   · `Malformed JSON … Input: "<payload 原文片段>"`（payload 是 PII 完整副本，实测）
  //   · `Failed to cast value: …` / `Failed to cast value to decimal: …`
  // 只替换**值**的位置，保留错误类别与列名等可读信息（usage 错误里的引号标识符不受影响）。
  // ⚠️ **值内部可能含未转义的引号**（CodeRabbit 复审 Major，2026-10-20 实测）：
  // payload 是 JSON，DuckDB 回显时**不转义**内层引号——
  //   `Could not convert string "{"userName":"张三","x":1}" to DECIMAL(5,2)`
  // 若按「引号到下一个引号」匹配，只会吃掉 `"{"`，剩余 `userName":"张三"...` 原样留在
  // 消息里（strptime 更会在下一行再回显一遍原值）。故必须**锚定固定后缀**、贪婪匹配：
  //   · `… string <quote>…<quote> to …` / `… according to …`
  //   · `Casting value "…" to type …`
  const redactValueEcho = (s: string): string => s
    .replace(/(Could not (?:convert|parse) string )(['"])[\s\S]*\2(?=\s+(?:to|according)\b)/gi,
      "$1'<已脱敏>'")
    .replace(/(Casting value )"[\s\S]*"(?=\s+to type\b)/gi, "$1'<已脱敏>'")
    // `Input: "…"` 之后整段都是原始输入（可能跨行）—— 到消息结尾全裁掉。
    .replace(/(Malformed JSON[\s\S]*?\bInput: )"[\s\S]*$/i, "$1'<已脱敏>'")
    .replace(/(Failed to cast value(?: to (?:decimal|numerical))?: )[\s\S]*$/i, "$1'<已脱敏>'")
    // strptime 的第二处回显：`… according to format specifier "%Y"\n<原值>\n<缩进>^`
    // —— 头部已脱敏，但下一行会把原值再打印一遍（实测，payload 场景同样中招）。
    // ⚠️ 插入符可能带**前导空白**（DuckDB 按出错列位置缩进），lookahead 必须容忍。
    .replace(/(according to format specifier "[^"]*"\n)[\s\S]*?\n(?=[ \t]*\^)/i, '$1<已脱敏>\n')
  const clean = (s: string): string => {
    const withoutSql = stripSqlEcho(s)
    return sanitizeMessage(noMask ? withoutSql : redactValueEcho(withoutSql))
  }
  const message = clean(f.message)
  const hint = f.hint === undefined ? undefined : clean(f.hint)
  const render = f.kind === 'usage' ? failCompact : fail
  if (f.kind === 'usage') stderrDiagnostic(message)
  return render({
    code: f.code, kind: f.kind, retryable: f.retryable,
    message: message.replace(/\n+$/, ''),
    ...(hint !== undefined ? { hint } : {}),
  })
}

/**
 * `--table` 通道的**库漂移**识别（PR 前契约审查 Minor）。
 *
 * 该通道的 SQL 由代码按 `TABLES` 生成，用户没写列名/表名 —— 撞上库漂移（列被删、表被删）
 * 时，`classifyDuckDbError` 的「SQL 无法执行，请检查表名、列名与 SQL 语法」与候选清单
 * 会把 Agent 指向**它无法修改的东西**（它没写 SQL），而唯一有效动作是核对漂移
 *（`db describe` 对同一状态会给出「实际多列/少列」的警告）。
 *
 * 判据收紧到「缺失名确实属于该表的声明」才认作漂移 —— 否则可能把真实的代码 bug
 *（生成的 SQL 里写错了列名）掩盖成环境问题。不属于时返回 null，交回原生分派。
 */
export function driftFailureFor(
  table: TableDef, e: unknown, loc: StoreLocation & { db: string },
): QueryFailure | null {
  // ⚠️ 判据要吃**原生原文**：sandbox 把 prepare 期的原生错误包成 `SQL 无法执行：…` 并把原文
  // 挂在 `cause` 上（裁决 R9），而 2026-11-01 起表/列判据要求「DuckDB 自己那句话在报文
  // 开头」—— 拿包装后的中文串去判会**永远不命中**（本用例实测：删列后 hint 退化成
  // 「用 db describe <表> 查看列清单」，把用户支使去改一个它没写过的东西，正是本函数要防的）。
  const msg = errorText((e as { cause?: unknown } | null)?.cause ?? e)
  const byTable = matchMissingName(msg, [TABLE_NAME_RE, TABLE_REF_RE])
  if (byTable !== null && byTable[1] === table.name) {
    // ⚠️ 可达性（2026-12-23 真 DuckDB 探针）：常见的三种缺表状态都**到不了**这里 —— 删声明表由
    // `tableUsableProblem` 先拦（「数据库中缺表」），删 schema_version 由 openGuardedSession 的
    // 结构守卫先拦。本分支是「预检与 binder 结论不一致」时的兜底（如预检之后、prepare 之前表被
    // 外部进程删除），所以端到端造不出稳定用例；渲染口径由 `tests/query/drift-failure-hint.test.ts`
    // 用探针采到的真报文直接钉住（列分支才是活的，见 `tests/commands/query.test.ts`）。
    return {
      code: 'query_error', kind: 'usage', retryable: false,
      message: `表 ${table.name} 在库中不存在——与 TABLES 声明漂移（表被删或建库不完整）`,
      hint: '这不是你的查询写错了：本命令的 SQL 由 CLI 生成。用 `' + dbDescribeCommand(table.name, loc) + '` 核对，'
        + '并考虑重新同步或重建库（`'
        + storeInitCommand(loc.dbArg ?? loc.db, loc.profile, loc.backend)
        + '` 只补未执行的迁移，不重建已删的表）',
    }
  }
  const byColumn = matchMissingName(msg, [COLUMN_NAMED_RE, COLUMN_NAME_RE])
  if (byColumn !== null && table.columns.some((c) => c.name === byColumn[1])) {
    const missing = byColumn[1]
    // 被删的恰好是**时间列**时，hint 只指 db describe 等于没有出路（2026-11-09 审计实测）：
    // 本命令的 WHERE/SELECT 由代码按声明生成，只要时间列不在库里，任何 --since/--until
    // 查询都会以同一条错误失败，--group-by 也绕不过 SELECT 列表里的该列。所以必须说明
    // 「修好之前哪些用法不可用」，并给出真能跑的替代（--sql 不行——它同样在 SELECT * 时撞列，
    // 但可以显式列只取保留下来的列）。
    const timeCol = table.timeColumn
    const isTimeCol = timeCol !== undefined && timeCol.name === missing
    const hint = isTimeCol
      ? '这不是你的查询写错了：本命令的 SQL 由 CLI 生成，列名来自 TABLES 声明。'
        + `时间列 ${missing} 恢复前，本命令对该表的 --since/--until（以及默认的整表查询）都会失败；`
        + '用 `' + querySqlCommand(loc) + '` 显式列出其余列（不选 ' + missing + '）可先把已有数据读出来（'
        + SQL_ARG_REPLACE_NOTE + '），'
        + '根因修复用 `' + dbDescribeCommand(table.name, loc) + '` 核对漂移后重新同步或重建库'
      : '这不是你的查询写错了：本命令的 SQL 由 CLI 生成，列名来自 TABLES 声明。'
        + '用 `' + dbDescribeCommand(table.name, loc) + '` 查看实际列集与漂移警告，'
        + '并按提示重新同步或重建库'
    return {
      code: 'query_error', kind: 'usage', retryable: false,
      message: `列 ${missing} 在库中不存在（表 ${table.name}）——库与 TABLES 声明漂移`,
      hint,
    }
  }
  return null
}
