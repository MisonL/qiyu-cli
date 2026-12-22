// src/store/object-kinds.ts —— 库内对象类型（基表 / view …）的**唯一实现点**
// （2026-11-14，Codex PR#76）。
//
// 为什么在 store/ 而不是 commands/：`store/duckdb.ts` 的 `init()` 自身也必须判断
// 「这个对象是不是基表」（他人库指纹不认同名 view），而 `store/` 不得 import
// `commands/`。SQL 字符串在 `store/catalog.ts`（`readObjectsSql` / 两个后端常量）
// （那里按命令层用法导出），本模块只放**判据**——两边共用这一份。
import { NON_BASE_OCCUPIED_ACTION, switchDbRebuildHint, type RecoveryFlags } from '../output.js'
import type { StoreConfig } from './types.js'

/**
 * 渲染恢复命令 hint 所需的库上下文：库形态（文件路径 / 连接串 —— 只用于措辞分岔，
 * **不回显**）+ 本次显式来源的 --profile/--backend。取值点唯一：`recoveryOf(cfg)`。
 */
export interface StoreRecovery extends RecoveryFlags {
  path: string
}

/** `StoreConfig` → 恢复命令上下文（四个后端共用；Claude recheck28 P3-2）。 */
export function recoveryOf(cfg: StoreConfig): StoreRecovery {
  return { path: cfg.path, profileFlag: cfg.profileFlag, backendFlag: cfg.backendFlag }
}

/** `{table_name, table_type}` 行（对象清单 SQL 的结果形态）。 */
export interface ObjectKind {
  name: string
  /** 元数据原样（`BASE TABLE` / `VIEW`），未大小写归一。 */
  type: string
}

export function objectKinds(rows: ReadonlyArray<Record<string, unknown>>): ObjectKind[] {
  return rows.map((r) => ({ name: String(r.table_name), type: String(r.table_type ?? '') }))
}

/** 是否为基表（类型缺失一律按「不是」处理 —— 宁可多拦，不可漏拦）。 */
export function isBaseTable(o: ObjectKind): boolean {
  return o.type.toUpperCase() === 'BASE TABLE'
}

/**
 * 非基表对象的类型标签（`类型 VIEW`；类型为空串/缺省 → `类型未知`）—— 命令层
 * （store-precheck 的 `nonBaseTypeLabel`）与迁移层（`nonBaseClaimError` / v10 自恢复）
 * 共用的**唯一渲染点**（Claude recheck28 P3-1：此前迁移层写 `p.type ?? '未知'` ——
 * `ObjectKind.type` 恒为 string，那是死分支；元数据 type 为空串时渲染成「（类型 ）」，
 * 与命令层的「类型未知」两套写法）。
 */
export function nonBaseTypeLabelOf(type: string | undefined): string {
  const t = (type ?? '').trim()
  return t === '' ? '类型未知' : `类型 ${t}`
}

/**
 * 库内**非基表**对象清单（按名字排序）—— 命令层「同名对象不是基表」诊断的**唯一来源**，
 * 带着元数据原样类型（`VIEW` / `FOREIGN` / `VIRTUAL` …）。
 *
 * ⚠️ 为什么要带类型（Codex recheck26 P2）：PG 的对象清单里除 view 还有 `FOREIGN`（外部表），
 * 命令层此前只报「view 等」并建议「被同名 view 取代 → 重建」，对一条外部表这是**错误的
 * 成因与改法**；迁移侧已能点名 `FOREIGN`（`tablePresenceOf`），两条路径的措辞从此同一来源。
 */
export function nonBaseObjects(rows: ReadonlyArray<Record<string, unknown>>): ObjectKind[] {
  return objectKinds(rows)
    .filter((o) => !isBaseTable(o))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * 声明名对应的**非基表**对象（带原样类型）—— 没有这样的对象则 `undefined`。
 * 调用方据此区分「同名对象不是基表」（有类型可点名）与「缺表」（没有）。
 */
export function nonBaseObjectOf(
  rows: ReadonlyArray<Record<string, unknown>>, declared: string, exact: boolean,
): ObjectKind | undefined {
  return nonBaseObjects(rows).find((o) => sameNameUnder(exact, o.name, declared))
}

/**
 * 是否为同一个对象名（DuckDB 标识符大小写不敏感）。
 *
 * ⚠️ 实测（Codex PR#76）：`CREATE VIEW "TICKETS"` 之后 `SELECT COUNT(*) FROM "tickets"`
 * 执行的就是这条 view —— 元数据里的名字是 `TICKETS`，本 CLI 的声明名全是小写，
 * 精确字符串比较会漏掉它并继续执行 view 本体。所有「声明名 ↔ 库内对象」的比对都走这里。
 *
 * ⚠️ **只折叠 ASCII A–Z**（CodeRabbit PR#76 第二轮）：DuckDB 的标识符大小写不敏感只针对
 * ASCII 字母 —— 实测引号建的 `"ticKets"`（U+212A KELVIN SIGN）与 `"tickets"` 是两个对象，
 * 而 JS 的 `toLowerCase()` 会把它折叠成 `tickets`（`"ticKets".toLowerCase() === "tickets"`），
 * 于是两条同名字符串上本存在一个名字含 `K` 的基表、一个含 `K` 的 view 时，会把基表也当成
 * 非基表跳过。用 `replace(/[A-Z]/g, …)` 替代 `toLowerCase()` / `localeCompare`（后者同样做
 * Unicode 折叠与区域设置相关的排序）。
 */
export function sameObjectName(a: string, b: string): boolean {
  return foldAscii(a) === foldAscii(b)
}

/**
 * 「声明名 ↔ 元数据对象名」的同一性口径，**按后端**（Codex recheck27 独立评审 F2/F6）：
 *   · exact=true —— PG 与 MySQL(lower_case_table_names=0)：带引号标识符按**精确拼写**比较。
 *     大小写变体是**另一个对象**（CLI 自己的带引号 DDL 命不中它），按 `===` 比。
 *   · exact=false —— DuckDB / SQLite / MySQL(lctn≠0)：标识符大小写不敏感 → `sameObjectName`
 *     （ASCII 折叠；`"TICKETS"` view 会被 `"tickets"` 解析到，必须认成同一个对象）。
 * ⚠️ 此前命令层无条件走 `sameObjectName`：PG 上一条 `SCHEMA_VERSION` view 会让真正的
 * `schema_version` 基表被当成「同名非基表」跳过、`store init` 把合法库判成他人库
 * （无序 `find` + 折叠匹配，见 `findSchemaVersionKind`）。
 */
export function sameNameUnder(exact: boolean, a: string, b: string): boolean {
  return exact ? a === b : sameObjectName(a, b)
}

/**
 * 在对象清单里定位本 CLI 的 `schema_version` 对象 —— **精确拼写优先**（与 `tablePresenceOf`
 * 同一条规则）。
 *
 * ⚠️ 为什么不能 `kinds.find((k) => sameObjectName(k.name, 'schema_version'))`（旧写法，
 * Codex recheck27 F2）：`information_schema.tables` 的返回顺序由服务端决定（PG 跟创建
 * 顺序，MySQL 按 `utf8mb3_bin` 排序把大写变体排前面）—— 库里同时有 `schema_version`
 * （CLI 的基表）和 `SCHEMA_VERSION`（同名变体 view）时，旧写法可能选中后者，把内容完好的
 * 合法库判成「他人库」（`store init` 拒绝、`store status` 报 0），且结论随创建顺序翻转。
 *
 * · 精确名在场 → 就是它（精确后端上两者是不同对象，取精确的那个）。
 * · 精确名缺席：exact=true（PG / MySQL lctn=0）→ `undefined`（变体名不是 CLI 的
 *   schema_version：CLI 的未加引号语句命不中它，按「没有 schema_version」处理）；
 *   其余（DuckDB / SQLite / MySQL lctn≠0）→ 按 `sameObjectName` 找变体（服务端解析就是
 *   不区分大小写，变体名就是同一个对象）。
 */
export function findSchemaVersionKind(
  kinds: ReadonlyArray<ObjectKind>, exact: boolean,
): ObjectKind | undefined {
  const exactKind = kinds.find((k) => k.name === 'schema_version')
  if (exactKind !== undefined) return exactKind
  if (exact) return undefined
  return kinds.find((k) => sameObjectName(k.name, 'schema_version'))
}

/**
 * 同名对象的存在形态（迁移自恢复用；Codex recheck23 P2-3 / recheck24 P2）。
 *   · 'absent'  —— 当前 schema 里没有同一个对象；
 *   · 'table'   —— 同一个对象是**基表**（重建型迁移的 COPY/DROP/RENAME 会作用在它上面）；
 *   · 'other'   —— 同一个对象但不是基表（view 等）—— 对它发 TABLE 语句只会得到
 *                  「对象类型不对」的困惑报错，调用方应停手并给出诊断；
 *   · 'conflict'—— 只在**按精确名匹配标识符**的后端出现（见 `quotedExactMatch`）：
 *                  库里只有一个大小写变体名，迁移发出的带引号 DDL 命不中它。
 */
export interface TablePresence {
  kind: 'absent' | 'table' | 'other' | 'conflict'
  /** 命中对象的原样名字（`kind === 'absent'` 时缺席）。 */
  name?: string
  /** 命中对象的原样类型（如 `VIEW`；`kind === 'absent'` 时缺席）—— 诊断文案用。 */
  type?: string
}

const classify = (o: ObjectKind): TablePresence =>
  ({ kind: isBaseTable(o) ? 'table' : 'other', name: o.name, type: o.type })

/**
 * 迁移建表前的占位检查：声明表名被**非基表**对象占住时，`CREATE TABLE IF NOT EXISTS`
 * 会**静默跳过**，声明表永远建不出来（2026-12-21 实测四后端同款：PG 只发 NOTICE 就跳过；
 * MySQL / SQLite / DuckDB 的 `CREATE TABLE IF NOT EXISTS` 在存在同名 view 时直接返回成功、
 * 表一张没建）。此前只有 PostgreSQL 的 `migrationExec.ddl` 有这道判据，另三个后端落到
 * 「init 报 ok 但声明表缺失」或一条原始「已存在」错误（recheck27 复审 P3-2）。
 *
 * 返回要在 DDL 前抛出的错误（四后端共用同一文案）；没有非基表占位 → `undefined`。
 * 大小写变体只在 `quotedExactMatch=false` 时算同一个对象（见 `tablePresenceOf`）。
 *
 * ⚠️ 错误必须带 `kind`（Claude recheck27 P2）：裸 Error 会落 `thrownToExit` 的 internal
 * 兜底——报文被包成「存储操作失败（底层：…）」，hint 变成文件型的「备份该文件 + 换 --db
 * 路径」，对 `postgres://` / `mysql://` 根本不成立。这与 `store/duckdb.ts` 的他人库
 * 判据同类（库状态不对，退出码 1）：kind 用 `store_not_initialized`，修法写进 hint。
 * 构造统一收口到 `storeStateStopError`（v10 自恢复的三条停手共用，Claude recheck28 P2-1）。
 *
 * @param recovery 库上下文（path 决定措辞分岔，profileFlag/backendFlag 决定命令回显）
 */
export function nonBaseClaimError(
  kinds: ReadonlyArray<ObjectKind>, declared: string, quotedExactMatch: boolean,
  recovery: StoreRecovery,
): Error | undefined {
  const p = tablePresenceOf(kinds, declared, quotedExactMatch)
  if (p.kind !== 'other') return undefined
  return storeStateStopError(
    `迁移无法建表 ${declared}：库里存在同名但不是基表的对象 ${p.name}（${nonBaseTypeLabelOf(p.type)}）`
    + '—— CREATE TABLE IF NOT EXISTS 会跳过它，声明表不会被建出来',
    NON_BASE_OCCUPIED_ACTION, recovery)
}

/**
 * 「库状态问题，迁移停手」错误（`kind: store_not_initialized`，退出码 1）的**唯一构造点** ——
 * 迁移建表占名（`nonBaseClaimError`）与 v10 自恢复（`schema.ts`）的停手共用
 * （Claude recheck28 P2-1：v10 三条此前是裸 Error，落 `thrownToExit` 的 internal 兜底 ——
 * 报文被包成「存储操作失败（底层：…）」、hint 是只对文件后端成立的「备份该文件 + 换 --db
 * 路径」，与 errors.md 承诺的 `store_not_initialized` 成因清单相反）。
 *
 * 报文只写成因；修法统一由 hint 给出（`switchDbRebuildHint` 按库形态分岔渲染重建命令）。
 *
 * @param action 首选人工动作（「请先」后直接接的内容）
 * @param note   追加在修法后的补充句
 */
export function storeStateStopError(
  message: string, action: string, recovery: StoreRecovery, note?: string,
): Error {
  const err = new Error(message) as Error & { kind?: string; hint?: string }
  err.kind = 'store_not_initialized'
  err.hint = '这属于库状态问题，迁移已停手。'
    + switchDbRebuildHint(recovery.path, action, recovery, note)
  return err
}

/**
 * 在对象清单里找声明名对应的对象并判定形态 —— 迁移自恢复的**唯一判据**
 * （四个后端共用；Codex recheck24 P2：DuckDB/MySQL/PG 此前各自数
 * `information_schema.tables` 的行数、SQLite 只认 `type = 'table'`，三方口径不一致，
 * 且都把同名 view 当成「这张表在」）。
 *
 * @param quotedExactMatch 本后端**带引号的标识符**是否按精确拼写比较（迁移的 DDL 全带引号）：
 *   · false（DuckDB、SQLite）—— 带引号也大小写不敏感（实测见 `sameObjectName`：库里建
 *     `"TICKETS"`，`FROM "tickets"` 用的就是它）。大小写变体**就是同一个对象**，
 *     按类型判定即可；报成冲突会把合法状态判红（过严判据，PR#76 同类教训）。
 *   · true（PostgreSQL；MySQL 在 `lower_case_table_names=0` 时）—— `"sync_gaps"` 命不中
 *     `SYNC_GAPS`。变体名不是迁移要动的对象，也不能报 'absent'：那样迁移会继续跑到
 *     拷贝那步才撞出「表不存在」，看不出「库里那张同名不同拼写的表才是成因」。
 *     精确拼写在场时优先精确（库里可能同时有 `sync_gaps` 和 `SYNC_GAPS` 两个对象）。
 */
export function tablePresenceOf(
  kinds: ReadonlyArray<ObjectKind>, declared: string, quotedExactMatch: boolean,
): TablePresence {
  const exact = kinds.find((k) => k.name === declared)
  if (exact !== undefined) return classify(exact)
  const variant = kinds.find((k) => sameObjectName(k.name, declared))
  if (variant === undefined) return { kind: 'absent' }
  if (!quotedExactMatch) return classify(variant)
  return { kind: 'conflict', name: variant.name, type: variant.type }
}

const foldAscii = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
