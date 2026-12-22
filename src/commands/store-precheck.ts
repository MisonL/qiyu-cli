// src/commands/store-precheck.ts —— 只读命令的「库前置检查」：**唯一实现点**
// （2026-10-31，PR #54）。
//
// 背景（起因 × 九个命令逐条对照的 E2E 矩阵实测）：这套前置检查此前在**三个文件**里
// 各写了一份 —— `commands/db.ts`（E 族四命令共用）、`commands/sync.ts`（sync 三命令）、
// `commands/store.ts` 的 status 路径。复制出来的那几份已经漂移，其中一处是**事实错误**：
//   · `store status --db <FIFO>` / `--db /dev/null` 说「**--db 指向的是目录**而非数据库文件」,
//     而那个路径根本不是目录（`mkfifo`、字符设备实测）—— 判据是 `!isFile()`（覆盖
//     命名管道 / 设备 / 套接字），文案却按「目录」这一种成因写死；
//   · 同一成因在其余八个命令上是「指向的不是普通文件」—— **同一输入两种说法**，
//     且前一种把 Agent 引向「我传了个目录」这个不存在的方向；
//   · 「缺 schema_version」同理：`store status` 说「请运行：qiyu store init」，
//     其余命令说「空库（无任何表）。请先运行：…」。
// 形态归属：「同一份解码规则复制到多处 → 同一输入两个结论」。
// 同族前科：`nonEmptyValue` 空串判据（`tests/empty-string-single-source.test.ts`）、
// profile 名解析（PR #41）、打开失败成因（PR #53）。
//
// ⚠️ **本模块只服务只读命令**。`store init` 的前置检查是**另一条规则**（用 `lstatSync`
// 拒绝符号链接 + 建父目录，出口是「写」），结构不并入此处；它只复用本模块的两条
// **非普通文件**文案，免得同一成因在 init 与只读命令上说两套话。
import { isSqlUri, displayStorePath } from '../core/db-uri.js'
import { lstatSync, statSync } from 'node:fs'
import { fail, storeInitCommand } from '../output.js'
import type { ErrorInput } from '../output.js'
import { TABLES } from '../store/schema.js'
import { mapSqliteKindRows, readColumnsSql, readObjectsSql, readTableNamesSql, svColumnsQueryOf, exactFromLowerCaseTableNames, MYSQL_LOWER_CASE_TABLE_NAMES_SQL } from '../store/catalog.js'
import type { BackendName } from '../store/types.js'
import { sameObjectName, sameNameUnder, nonBaseObjects, nonBaseObjectOf, nonBaseTypeLabelOf } from '../store/object-kinds.js'
import type { ObjectKind } from '../store/object-kinds.js'
import { notCliCreatedHint } from '../store/foreign.js'
import { missingTableCauses } from '../query/errors.js'
import { MAX_ROW_LIMIT } from '../query/sandbox.js'
import { isObjectDefinitionFailure } from '../query/sandbox-sqlite.js'

/**
 * 「库尚未初始化」的恢复命令 hint —— **唯一渲染点**。
 *
 * 两个产地共用这一句：① 本模块 `statGuard` 的 ENOENT 分支；② `sync-run.ts` 的
 * `storeInitFail` 兜底（store 打开失败但底层没带 hint 时）。两处成因不同、**动作相同**
 * （都是「跑一次 store init」），文案因此也必须同源 —— 各写一份就是下一次漂移的种子
 * （本轮 `store-precheck-single-source.test.ts` 的指纹扫描正是从 `sync-run.ts` 抓到它的）。
 */
export function storeNotInitializedHint(path: string, profileFlag?: string, backendFlag?: string): string {
  return '数据库尚未初始化。请先运行：' + storeInitCommand(path, profileFlag, backendFlag)
}

/** `--db` 指向**目录**时的 hint。 */
export const DIRECTORY_DB_HINT =
  '--db 指向的是目录而非数据库文件，请给出数据库文件路径'

/**
 * `--db` 指向目录以外的非普通文件（命名管道 / 设备 / 套接字）时的 hint。
 * ⚠️ **不能**与 `DIRECTORY_DB_HINT` 合并成一句：「是目录」对 FIFO 是**假话**，
 * Agent 会去查自己是不是传了目录（它没有），而真正要做的只是换个路径。
 */
export const NON_REGULAR_DB_HINT =
  '--db 指向的不是普通文件（命名管道 / 设备 / 套接字等特殊文件），请给出数据库文件路径'

/**
 * 非普通文件的 hint —— 按 `stat` 的**实际结果**分形。
 * 判据只问「是不是普通文件」，成因却有两种；把一种当成全部就是本轮修的那个错。
 */
export function nonRegularFileHint(isDirectory: boolean): string {
  return isDirectory ? DIRECTORY_DB_HINT : NON_REGULAR_DB_HINT
}

/**
 * `statSync` 失败（ENOENT 之外）的 hint —— **按 errno 分形**。
 *
 * ⚠️ 2026-11-07 审查实测：此前所有非 ENOENT 错误一律说「请检查路径权限」，
 * 而实测 `statSync` 的失败原因至少还有三种，逐字报文（macOS）：
 *   · `ELOOP: too many symbolic links encountered`（`ln -s loop loop`）
 *   · `ENOTDIR: not a directory`（`plain.txt/child`）
 *   · `ENAMETOOLONG: name too long`（300 字符路径）
 * 这三种都不是权限问题 —— 让 Agent 去查权限，它会在一个没有权限问题的地方白找一轮。
 * 判据只问「能不能 stat」，成因必须由 errno 说出来。
 * 未归类的 errno 如实说「未专门归类」，不猜成权限。
 */
export function statFailureHint(errno: string | undefined): string {
  switch (errno) {
    case 'EACCES':
    case 'EPERM':
      return '请检查路径权限（只读命令不需要写权限）'
    case 'ELOOP':
      return '路径中存在符号链接成环（ELOOP），stat 无法解析 —— 请改用真实路径，或先修掉循环链接'
    case 'ENOTDIR':
      return '路径中有一段不是目录（ENOTDIR）—— 请检查 --db 的拼写（它可能把文件当成了目录）'
    case 'ENAMETOOLONG':
      return '路径过长（ENAMETOOLONG）—— 请缩短 --db 路径'
    default:
      return `无法访问该路径（errno=${errno ?? '未知'}）：本 CLI 只按 errno 归类了权限 / 链接成环 /`
        + '路径中有非目录段 / 路径过长四种，其余请按报文里的系统错误码定位'
  }
}

/**
 * 断链符号链接的 hint（`statGuard` 的 ENOENT 分流用）；不是断链时返回 `null`。
 *
 * 只读命令对断链必须说「链接目标不存在」，**不得**指向 `store init` ——
 * `store init` 拒绝符号链接（`目标是符号链接，请给出真实路径`），照 hint 执行只会换一句错。
 * `lstat` 本身再失败（父目录不存在等）时同样返回 `null`，交回「路径不存在」原分支。
 */
function danglingSymlinkHint(path: string): string | null {
  let lst: ReturnType<typeof lstatSync>
  try { lst = lstatSync(path) } catch { return null }
  if (!lst.isSymbolicLink()) return null
  return `路径是一个符号链接，但它指向的目标不存在（stat 跟随链接后得到 ENOENT）。`
    + '请改用真实路径，或把链接改指向存在的库；`store init` 不接受符号链接路径，'
    + '照「先运行 store init」执行只会得到第二条错误'
}

/**
 * 只读命令的库前置检查（`statSync` 的 ENOENT / 非普通文件 / 其余 errno 三分）。
 * 合格（是一个普通文件）→ `null`，调用方继续打开库。
 *
 * hint 一律指向 `qiyu store init` 的**完整命令**（带本次 `--db` 绝对路径）——
 * 裸命令会作用在默认库上，逐字执行即死循环（`tests/store-hint-selection.test.ts`）。
 * 两个旗标的语义见 `storeNotInitializedHint`；**顺序与 `storeInitCommand` 一致**
 * （`path, profileFlag, backendFlag`）—— 相邻函数各用一套顺序时，调用点写反了编译器
 * 不会报错，只会渲染出 `--profile postgres --backend alpha` 这种互换取值。
 */
export function statGuard(path: string, profileFlag?: string, backendFlag?: string): number | null {
  // C2-pg（D2）：postgres 的 path 是连接串，没有「文件存在性」可言——stat 只会得到
  // ENOENT 并误报「数据库文件不存在」。非文件后端在这里直接放行，连接错误由打开阶段交回。
  if (isSqlUri(path)) return null
  let st: ReturnType<typeof statSync>
  try { st = statSync(path) } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') {
      // ⚠️ 断链符号链接的 `statSync` 也抛 ENOENT（跟随链接后目标不存在），与「路径真的
      // 不存在」在 errno 上无法区分 —— 但两者该给的 hint 相反（2026-11-09 审计实测）：
      // 前者说「请运行 store init」，而 `store init` 自己 lstat 出是符号链接、拒绝执行，
      // 用户被两条 hint 锁进死循环。先 lstat 一次分流：lstat 层存在 → 一定是断链。
      const link = danglingSymlinkHint(path)
      if (link !== null) {
        return fail({
          code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
          message: `符号链接指向不存在的目标：${path}`,
          hint: link,
        })
      }
      return fail({
        code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
        message: `数据库文件不存在：${path}`,
        hint: storeNotInitializedHint(path, profileFlag, backendFlag),
      })
    }
    return fail({
      code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: `无法访问 ${path}：${e instanceof Error ? e.message : String(e)}`,
      hint: statFailureHint((e as { code?: string }).code),
    })
  }
  if (!st.isFile()) {
    return fail({
      code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
      message: `不是普通文件：${path}`,
      hint: nonRegularFileHint(st.isDirectory()),
    })
  }
  return null
}

/**
 * 库里**本 CLI 未声明**的表名（`TABLES` 之外）。
 *
 * ⚠️ 为什么必须是共享实现（2026-11-01 实测修）：`store status` 与 `store init` 都用
 * **全库** `information_schema` 拿表名，但 `store.count()` 内部走 `assertTable` ——
 * 库里有未声明的表时抛 `usage`（`未知表：xxx`，退出码 2），于是 `store status` 在
 * **库恰好有漂移时整条命令失败**（连 `schema_version` 都拿不到）。而 `db tables` 对
 * 同一状态只是把它列进 warnings ——「库中有而声明无」是全仓一致认可**要警告不失败**的
 * 漂移状态（`db tables` 的实现与 README 都这么写）。成因：判据只问了「库里有几张表」，
 * 没问「这几张是不是本 CLI 的」。
 */
export function undeclaredTables(names: readonly string[], exact: boolean): string[] {
  // ⚠️ 声明 vs 实际按 `sameNameUnder` 比（Codex PR#76：DuckDB 里 `"SCHEMA_VERSION"` 与
  // `schema_version` 是同一个对象，精确比较会把它同时报成两个方向；Codex recheck27 F6：
  // PG / MySQL(lctn=0) 上变体名是**另一个对象**，exact=true 时只有精确拼写才算声明表）。
  const declared = new Set(TABLES.map((t) => t.name))
  // 排序：`information_schema` 不保证顺序，`db tables` 此前自己 `.sort()`、`store`
  // 不排序 —— 同一库两次输出 warnings 顺序不同。统一在唯一实现点排序。
  return names.filter((n) => ![...declared].some((d) => sameNameUnder(exact, d, n))).sort()
}

/**
 * 「声明有而库中无」的表名（以 `TABLES` 为权威、按声明顺序）。
 *
 * ⚠️ 为什么必须是共享实现（2026-11-02 实测修）：`db tables` / `db describe` 会把它
 * 列进 warnings 并给出成因与对策（`missingTableCauses`），而 `store status` / `store init`
 * 此前只算了「库中有而声明无」那一半 —— 同一库、同一时刻，`db tables` 警告
 * `tickets` 不在，`store status` 却报 `ok` 且零 warnings（README 承诺两边表集一致，
 * 缺表时恰恰不一致，而 Agent 拿到的却是干净的成功）。只说一半漂移是比不说更容易被
 * 当成没事的形态：Agent 见 warnings 为空就以为「声明与实况已对齐」。
 */
export function declaredMissingTables(names: readonly string[], exact: boolean): string[] {
  return TABLES.map((t) => t.name).filter((n) => !names.some((a) => sameNameUnder(exact, n, a)))
}

/**
 * 「库中有而声明无」的 warning 文案 —— **唯一渲染点**（`store init` / `store status` /
 * `db tables` 共用；`db tables` 走下面的 `storeTablesWarnings`）。
 * 空数组 → `undefined`（不产生 `meta.warnings` 键：该键是**条件键**）。
 */
export function undeclaredTablesWarning(undeclared: readonly string[]): string[] | undefined {
  if (undeclared.length === 0) return undefined
  return [`库中有而声明无：${undeclared.join('、')}。这些表没有元数据声明（可能来自旧版 CLI `
    + '或其他工具），不出现在 tables 中']
}

/**
 * 库内对象的**类型**清单 SQL（C2-read 起由 `store/catalog.ts` 的 `readObjectsSql()` 选择）：
 * 由各命令经自己的会话执行，判据本体在下面的纯函数里。
 *
 * ⚠️ 必须查出**元数据里的原样名字**（不是 `lower(table_name)`，Codex PR#76）：DuckDB 的
 * 标识符大小写不敏感 —— 引号建的 `"TICKETS"` view 会被 `"tickets"` 解析到（实测
 * `SELECT COUNT(*) FROM "tickets"` 执行的是那个 view），而本 CLI 的表名全是小写。
 * 判据见 `nonBaseObjects()`：按「声明 vs 实际」比对，声明名一律小写，所以元数据必须保留原样。
 */

/**
 * 目录类 SQL（对象/列/schema_version 清单）经查询沙箱执行时的行数上限 ——
 * **必须显式传**（CodeRabbit + Codex PR#78 实测）：`SandboxSession.run` 缺省 `limit: 1000`，
 * 一个 1125 个对象的库会返回 1000 行并置 `truncated: true`（探针实测），于是目标表若排在
 * 截断之后就被误报成「缺表」。上限取 `MAX_ROW_LIMIT`（= `run` 允许的最大值，唯一出处）；
 * 对象数超过它仍会截断，判定前必须检查 `truncated`（沿 `catalogRows()` 的 fail-closed 处理）。
 *
 * `store.query()`（非沙箱路径）没有行数上限，不需要这个常量。
 */
export const CATALOG_ROW_LIMIT = MAX_ROW_LIMIT

/**
 * 目录查询的**唯一读取点**（沙箱路径）：显式放大上限，并拒绝在截断结果上做「存不存在 /
 * 是不是基表」的判定 —— 截断页当成完整目录，会把真实存在的表说成缺失（假归因）。
 */
export async function catalogRows(
  session: { run: (sql: string, opts?: { limit?: number; params?: unknown[] }) => Promise<{ rows: Array<Record<string, unknown>>; truncated: boolean }> },
  sql: string,
  params: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const r = await session.run(sql, { limit: CATALOG_ROW_LIMIT, params })
  if (r.truncated) {
    throw Object.assign(
      new Error(`库内对象超过 ${CATALOG_ROW_LIMIT} 个，目录查询被截断，无法可靠判定表是否存在`),
      { kind: 'internal', retryable: false,
        hint: '请在库侧减少对象数量（例如删除测试用的临时表）后重试；本地库只是缓存，'
          + '换一个 --db 指向新建的库也能绕过' })
  }
  return r.rows
}

/** 目录会话的最小形态（DuckDB/SQLite 两种 SandboxSession 都满足）。 */
interface CatalogSession {
  readonly backend: BackendName
  run: (sql: string, opts?: { limit?: number; params?: unknown[] }) => Promise<{ rows: Array<Record<string, unknown>>; truncated: boolean }>
}

/**
 * 全库对象清单（`{table_name, table_type}`，SQLite 行已归一到 `information_schema`
 * 词汇：`BASE TABLE`/`VIEW` 等）。读路径所有「对象在不在 / 是不是基表」判定共用这一处
 * —— 命令层不得再内联 `information_schema` 或 `pragma_table_list` 字面量（C2-read D9）。
 */
export async function catalogObjectKinds(
  session: CatalogSession,
): Promise<Array<Record<string, unknown>>> {
  const rows = await catalogRows(session, readObjectsSql(session.backend))
  return session.backend === 'sqlite' ? mapSqliteKindRows(rows) : rows
}

/** 全库对象名（与 `catalogObjectKinds` 同源，只是投影出名字）。 */
export async function catalogObjectNames(session: CatalogSession): Promise<string[]> {
  return (await catalogRows(session, readTableNamesSql(session.backend))).map((r) => String(r.table_name))
}

/**
 * 列清单（全库或单表）：`{table_name, column_name}` / 单表时 `{column_name}`。
 * 全库形态里查不出列的对象（SQLite：引用已删底表的 view 等）给 `{ table_name, error }`
 * 行 —— 单个坏对象只降级，不让整条目录命令失败（见 `readColumnsSql` 的说明）。
 */
export async function catalogColumns(
  session: CatalogSession, table?: string,
): Promise<Array<Record<string, unknown>>> {
  const q = readColumnsSql(session.backend, table)
  if (q.objectsSql !== undefined) {
    const objects = await catalogRows(session, q.objectsSql)
    const out: Array<Record<string, unknown>> = []
    // 并发有界（每个查询是一次子进程往返；顺序发在 100+ 对象的库上要等 100+ 次往返）。
    const PARALLEL = 8
    for (let i = 0; i < objects.length; i += PARALLEL) {
      const batch = objects.slice(i, i + PARALLEL)
      const parts = await Promise.all(batch.map(async (o): Promise<Array<Record<string, unknown>>> => {
        const name = String(o.table_name)
        try {
          return (await catalogRows(session, q.perObjectSql, [name]))
            .map((r) => ({ table_name: name, column_name: r.column_name }))
        } catch (e) {
          // 只降级「对象定义本身坏了」（坏视图/坏触发器）；撞锁耗尽、超时、子进程崩溃是
          // 运行状况问题，原样抛出由命令层报错（CodeRabbit 2026-12-02）。
          if (!isObjectDefinitionFailure(e)) throw e
          return [{ table_name: name, error: e instanceof Error ? e.message : String(e) }]
        }
      }))
      for (const p of parts) out.push(...p)
    }
    return out
  }
  return await catalogRows(session, q.sql, q.params)
}

/** `catalogColumns` 全库形态里「查不出列」的对象（只应出现在降级行上）。 */
export function catalogColumnFailures(rows: ReadonlyArray<Record<string, unknown>>): string[] {
  return rows.filter((r) => typeof r.error === 'string').map((r) => String(r.table_name)).sort()
}

/** `schema_version` 的列名（按**实际对象名**精确匹配；`svName` 由 `findSchemaVersionKind` 解析）。 */
export async function catalogSchemaVersionColumns(
  session: CatalogSession, svName: string,
): Promise<string[]> {
  const q = svColumnsQueryOf(session.backend, svName)
  return (await catalogRows(session, q.sql, q.params)).map((r) => String(r.column_name))
}

/**
 * 本后端「声明名 ↔ 元数据对象名」是否按**精确拼写**比较（会话侧；口径与
 * `store/catalog.ts` 的 `exactNamesOfStore` 同源，见 `object-kinds.ts` 的 `sameNameUnder`）。
 */
export async function catalogExactNames(session: CatalogSession): Promise<boolean> {
  if (session.backend === 'postgres') return true
  if (session.backend !== 'mysql') return false
  const rows = await catalogRows(session, MYSQL_LOWER_CASE_TABLE_NAMES_SQL)
  // 取值白名单与错误文案的唯一实现点（recheck27 复审 P2-2：此前三处各写一份）。
  return exactFromLowerCaseTableNames(rows[0]?.['v'])
}

/**
 * 库内**不是基表**的对象（view / 外部表等）—— 判据在 `store/object-kinds.ts`
 * （`nonBaseObjects` / `nonBaseObjectOf`），此处只做再导出。
 *
 * ⚠️ 为什么必须按类型过滤（2026-11-14，历史审查 PR#4 复核实测）：`store status` 对全库逐表 COUNT，
 * 而 `information_schema.tables` **把 view 也算作表** —— 一条与声明表同名的 view 会作为
 * `COUNT(*)` 的**本体**以用户权限执行（实测：含 `read_csv_auto(…/probe.csv)` 的 `tags`
 * view 让 status 抛 IO Error、整条命令退出 1，而「库有漂移只警告、不失败」是对外承诺）。
 * 表名匹配 ≠ 对象类型匹配：计数前必须先按类型过滤，不是基表就不执行它。
 *
 * ⚠️ 大小写（Codex PR#76 实测确认）：DuckDB 标识符大小写不敏感 —— 一条 `"TICKETS"` view
 * 会在 `COUNT(*) FROM "tickets"` 时被执行，而元数据里的名字是 `TICKETS`、本 CLI 的声明名
 * 全是小写。调用方用**声明名**去比对时（`store status` / `db tables` / `store init` /
 * `sync verify` / `detectForeignStore`），必须用 `sameObjectName()`，不能 `Set.has()` 精确比。
 *
 * ⚠️ 类型必须点名（Codex recheck26 P2）：PG 的清单里除 view 还有 `FOREIGN`（外部表），
 * 只报「view 等」会把外部表引向错误的成因与改法（迁移侧已能点名 `FOREIGN`）。
 */

/** 名字比对的大小写规则唯一实现点在 `store/object-kinds.ts`，此处经上面的 import 再导出。 */
export { sameObjectName, sameNameUnder }

/** 非基表对象的清单与单名查询 —— 判据在 `store/object-kinds.ts`，此处只做再导出。 */
export { nonBaseObjects, nonBaseObjectOf }
export type { ObjectKind }

/**
 * 非基表对象的类型标签（渲染用）：元数据原样类型（`VIEW` / `FOREIGN` / `VIRTUAL` …）。
 * 类型缺失时明说「类型未知」—— 不猜成 view（Codex recheck26 P2：只报「view 等」会把
 * 外部表引向错误的成因与改法）。
 * 渲染口径的唯一实现在 `store/object-kinds.ts` 的 `nonBaseTypeLabelOf`（Claude recheck28
 * P3-1：迁移层与命令层此前各写一份，迁移层那份对空类型渲染成「（类型 ）」）。
 */
export function nonBaseTypeLabel(o: ObjectKind): string {
  return nonBaseTypeLabelOf(o.type)
}

/**
 * 非基表对象的警告（空数组 → `undefined`，与 `undeclaredTablesWarning` 同约定）。
 *
 * ⚠️ 分两段渲染（Codex recheck27 复审 P3-3）：此前所有非基表对象一律写成「库中有**同名**
 * 对象但不是基表」—— 但「同名」只对**占用声明表名**的那批成立；未声明的用户 view / 物化
 * 视图与任何声明表都不同名，被叫「同名对象」措辞不实。现在：占用声明名的点明冲突
 * （这才是迁移要停手的那批），未声明的一段单独点名并带类型。
 * ⚠️ 未声明的那批**同时**出现在 `undeclaredTablesWarning` 的「库中有而声明无」里
 * （那是比对结果，本函数补的是对象类型）—— 括注必须如实说明，不能写成「不参与声明比对」
 * （Claude recheck27 P3-2：两者放同一份 warnings 里，自相矛盾）。
 */
export function nonBaseTablesWarning(
  nonBase: ReadonlyArray<ObjectKind>, exact: boolean,
): string[] | undefined {
  if (nonBase.length === 0) return undefined
  const isDeclared = (n: string): boolean => TABLES.some((t) => sameNameUnder(exact, t.name, n))
  const fmt = (os: ReadonlyArray<ObjectKind>): string =>
    [...new Set(os.map((o) => `${o.name}（${nonBaseTypeLabel(o)}）`))].join('、')
  const conflicts = nonBase.filter((o) => isDeclared(o.name))
  const others = nonBase.filter((o) => !isDeclared(o.name))
  const parts: string[] = []
  if (conflicts.length > 0) {
    parts.push(`库中有与声明表同名、但不是基表的对象：${fmt(conflicts)}。它们占用了声明名，不被计数、不出现在 tables 中`)
  }
  if (others.length > 0) {
    parts.push(`库中另有未声明的非基表对象：${fmt(others)}（这些名字同时列在「库中有而声明无」里，此处补上对象类型）`)
  }
  return parts
}

/**
 * 「声明 vs 实况」两个方向的 `meta.warnings` —— **唯一渲染点**（`store init` /
 * `store status` / `db tables` 三处此前各拼一遍）。
 *
 * 两半都必须在场：只报「库中有而声明无」会让缺表静默（见 `declaredMissingTables` 的说明）。
 * 缺表那半的成因与对策**不得**自带一份，取 `query/errors.ts` 的 `missingTableCauses()`
 * （与 db/query/stats 四个出口逐字同源 —— tests/missing-table-causes.test.ts 钉着）。
 * 两半都为空 → `undefined`（`meta.warnings` 是条件键）。
 */
export function storeTablesWarnings(
  names: readonly string[], path: string, profileFlag: string | undefined, backendFlag: string | undefined, exact: boolean,
): string[] | undefined {
  const warnings: string[] = []
  const missing = declaredMissingTables(names, exact)
  if (missing.length > 0) {
    warnings.push(`声明有而库中无：${missing.join('、')}。这些表不出现在 tables 中。`
      + missingTableCauses(path, profileFlag, backendFlag))
  }
  warnings.push(...(undeclaredTablesWarning(undeclaredTables(names, exact)) ?? []))
  return warnings.length > 0 ? warnings : undefined
}

/**
 * 查 `schema_version` 表列名的 SQL —— **唯一字符串**（db/store/sync 三个调用点共用，
 * 各自经自己的会话执行；判据本体在 `schemaVersionMissing`）。
 * 列名原样返回（调用方按 `versionColumns` 判），表名匹配交给 DuckDB 解析器 —— 它在
 * 目录表上不区分大小写，`"SCHEMA_VERSION"` 表同样会返回它的列。
 */

/**
 * 库结构校验：已有 `schema_version` → `null`；否则给出**按成因分形**的失败载荷。
 *
 * ⚠️ **成因必须分形**：「有表但无 `schema_version`」是**他人库** —— `store init` 会再次
 * 拒绝（`store/duckdb.ts` 的他人库防线），把它一并引导向 `store init` 就是
 * `store init` → 原命令的死循环；「零表」才是 `init` 可补的成因。
 *
 * ⚠️ **表名不是身份证明**（2026-11-07 审查实测）：别的工具也会建叫 `schema_version`
 * 的表。探针实测 `schema_version(version_id, applied_at)` 的库：旧判据放行，`store status`
 * 落 internal「存储操作失败（底层：Binder Error: … version not found）」+「备份重建」hint
 * —— 把一个只是**不是本 CLI 的库**说成损坏缓存。调用方用 `catalogSchemaVersionColumns()`
 * 查到列名后传 `versionColumns`；**没传**时保持旧判据（不猜）。
 *
 * ⚠️ 返回载荷而不是自己 `fail()`：调用方失败前还得先关掉自己持有的会话
 * （`openSandbox` 的 session / `openStore` 的 store），关会话是调用方的所有权责任。
 */
export function schemaVersionMissing(
  path: string, names: readonly string[], versionColumns: readonly string[] | undefined,
  profileFlag: string | undefined, backendFlag: string | undefined, exact: boolean,
): ErrorInput | null {
  // ⚠️ 存在性同样走 `sameNameUnder`（Codex PR#76：DuckDB 的 `"SCHEMA_VERSION"` 表会被后续
  // 按小写名的查询解析到；Codex recheck27 F6：PG / MySQL(lctn=0) 的变体名不是 CLI 的
  // schema_version —— CLI 的未加引号语句命不中它，按「没有 schema_version」判）。
  if (names.some((n) => sameNameUnder(exact, 'schema_version', n))) {
    // ⚠️ 列名比较必须与 DuckDB 的解析规则一致（Codex 2026-11-09 第十三轮 P2，真机实测）：
    // `CREATE TABLE schema_version ("VERSION" INTEGER, …)` 反射出 `VERSION`/`Version`，
    // 而 `SELECT MAX(version)` 照样解析成功 —— 旧的小写精确比较会把**可用的库**判成他人库、
    // 挡住全部读命令。反例同样实测过：带空格的 `" version"` / `"version "` 与 `version_id`
    // 确实解析失败，只有大小写变体不可区分。
    if (versionColumns !== undefined
      && !versionColumns.some((c) => c.toLowerCase() === 'version')) {
      return {
        code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
        message: `目标数据库不是本 CLI 创建的（schema_version 表缺少 version 列，`
          + `实际列：${versionColumns.join('、')}）：${displayStorePath(path)}`,
        hint: notCliCreatedHint(path),
      }
    }
    return null
  }
  return {
    code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
    message: `数据库结构不完整（缺表）：${displayStorePath(path)}`,
    hint: names.length > 0
      ? notCliCreatedHint(path)
      : '空库（无任何表）。请先运行：' + storeInitCommand(path, profileFlag, backendFlag),
  }
}
