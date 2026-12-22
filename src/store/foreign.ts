// src/store/foreign.ts —— 「他人库」指纹的**唯一判据**（C2-core）。
//
// 五类「我们绝不可能产出」的形态（DuckDB 侧 2026-11-14 实测确立，SQLite 侧 C2-core
// 一一对应）：① 有表但无 schema_version；② schema_version 不是基表；③ 缺 version 列；
// ④ schema_version 无记录（空表）；⑤ 版本号高于本 CLI 已知的最新迁移。
//
// ⚠️ 为什么抽成纯函数：DuckDB 与 SQLite 两个后端的**目录查询形态完全不同**
// （information_schema vs sqlite_master/pragma），但「什么算他人库」是同一个业务判据，
// 且文案必须逐字一致 —— 复制两份就是下一次「同一坏库两个后端两种结论」的种子。
// 两个后端各自把目录数据映射成 `StoreIdentity`，判定与文案只在这里发生。
import { isBaseTable, sameObjectName, findSchemaVersionKind, type ObjectKind } from './object-kinds.js'
import { isSqlUri, isPostgresUri } from '../core/db-uri.js'
import { PG_SEARCH_PATH_ALT } from '../output.js'

/** 后端无关的库身份快照（两个后端各自从自己的目录表取）。 */
export interface StoreIdentity {
  /** 全库对象（基表 + view），名字为元数据原样。 */
  kinds: ObjectKind[]
  /** 仅当库里有 schema_version 时取列名；undefined = 未查/无该表。 */
  svColumns?: string[]
  /** 仅当 schema_version 是基表且有 version 列时取。 */
  svRowCount?: number
  /** `MAX(version)` 原值（SQLite 可能以 bigint/string 交回，保精度做比较）。 */
  svMaxVersion?: bigint | number | string
  /** `typeof(MAX(version))` 的存储类型（仅 SQLite 提供）：不是 integer 说明版本列被污染。 */
  svVersionType?: string
}

/**
 * 他人库错误的统一 hint（**唯一渲染点**）：换库，而不是引导去 `store init` —— init 对
 * 他人库会再次拒绝（引导过去 = 死循环，`tests/store-precheck-single-source.test.ts` 钉着）。
 *
 * 措辞按库的形态分岔（Claude recheck28 P2-2）：此前一律写「请换 --db **路径**」，对
 * `postgres://` / `mysql://` 说不上话 —— 那里的 `--db` 是连接串，没有路径可换；
 * PG 还有把 `search_path` 指到另一个 schema 这条退路，MySQL 没有（同一裁决见
 * `query/errors.ts` 的 `missingTableCauses`）。
 *
 * ⚠️ 不说「备份」：他人库不是损坏的缓存，让人先备份自己的文件会误导成因
 * （`tests/store-precheck-single-source.test.ts` 的反例钉着这一点）。
 */
export function notCliCreatedHint(path: string | undefined): string {
  const lead = '目标数据库不是本 CLI 创建的，请换一个 --db'
  if (path !== undefined && isSqlUri(path)) {
    const alt = isPostgresUri(path) ? PG_SEARCH_PATH_ALT : ''
    return `${lead}：在服务端新建一个空库${alt}，再把 --db 换成新库的连接串`
  }
  if (path === undefined) {
    return `${lead}（文件后端换新文件、postgres / mysql 换新库或连接串）`
  }
  return `${lead}，指向新的数据库文件路径（旧文件留着排查，不要指回它）`
}

export function foreignStoreMessage(
  id: StoreIdentity, path: string, latest: number, quotedExact = false,
): string | null {
  const names = id.kinds.map((k) => k.name)
  // ⚠️ 精确拼写优先（Codex recheck27 独立评审 F2）：旧写法是无序 `find(sameObjectName(...))`，
  // 库里同时有 `schema_version`（CLI 的基表）和 `SCHEMA_VERSION`（同名变体）时可能选中
  // 变体 —— 把合法库判成「他人库」或在 init/status 之间给出两个版本号。
  // quotedExact：PG / MySQL(lctn=0) 的带引号标识符按精确拼写比较，变体名不算 schema_version。
  const svKind = findSchemaVersionKind(id.kinds, quotedExact)
  if (names.length > 0 && svKind === undefined) {
    return `目标数据库不是本 CLI 创建的（含表 ${names.join(', ')}）：${path}`
  }
  if (svKind !== undefined && !isBaseTable(svKind)) {
    return `目标数据库不是本 CLI 创建的（schema_version 不是基表，实际是 ${svKind.type || '未知对象'}）：${path}`
  }
  if (svKind === undefined) return null // 空库：init 的正常起点
  const cols = id.svColumns ?? []
  if (!cols.some((c) => sameObjectName(c, 'version'))) {
    return `目标数据库不是本 CLI 创建的（schema_version 缺少 version 列，`
      + `实际列：${cols.join('、') || '无'}）：${path}`
  }
  if (id.svRowCount === 0) {
    return `目标数据库不是本 CLI 创建的（库中有表，但 schema_version 没有任何记录）：${path}`
  }
  // 版本值被文本/浮点污染（SQLite 的列类型不强制）：MAX 会返回该值，按 number 比较会
  // 得到 NaN 并让「超前版本」与「待跑迁移」两个判据一起失效（Codex 2026-12-01 评审 major）。
  if (id.svVersionType !== undefined && id.svVersionType !== 'integer') {
    return `目标数据库不是本 CLI 创建的（schema_version 的 version 列存储类型是 ${id.svVersionType}）：${path}`
  }
  if (id.svMaxVersion !== undefined && id.svMaxVersion !== null) {
    let over = false
    try {
      over = BigInt(String(id.svMaxVersion)) > BigInt(latest)
    } catch { over = true } // 无法解析成整数的版本号同样是「我们绝不可能产出」的形态
    if (over) {
      return `目标数据库不是本 CLI 创建的（schema_version 记录版本 ${String(id.svMaxVersion)}，`
        + `高于本 CLI 已知的最新迁移 ${latest}）：${path}`
    }
  }
  return null
}
