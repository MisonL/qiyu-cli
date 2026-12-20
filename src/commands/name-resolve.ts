// src/commands/name-resolve.ts —— 名称解析的**唯一实现点**（设计稿 §9.4 读侧化的共享内核）。
//
// 两个消费者：
//   · `qiyu resolve --name`（只读命令，`commands/resolve.ts`）
//   · `qiyu ticket <sub>` 的 `--staff` / `--assignee` / `--group`（写族，`commands/ticket.ts`）
// 判据只写一次：username 唯一优先（先试它，0 命中才落到 realname ∪ nickname）、
// 展示名命中多个 → 交给调用方报 ambiguous（**绝不取第一个**）、组名完整路径精确匹配 +
// 裸叶子名仅全库唯一时接受。改动这里 = 同时改两条入口，这是刻意的。
//
// ⚠️ 判据用 `indexOf` 的**位置**比较，不用任何字符串**相等**比较（除了从库里取回的
// 原始值）：本机环境实测「从长串切出来/拼出来的短串」与一个独立短串即使码点相同也
// `===` 为 false（`'区域/华东/售后'.split('/')[1] === '华东'`；成因未定位）。
// `indexOf` 返回**数字**、算术比较可靠。SQL 侧只做 `"name" = ?` 精确匹配（实测可靠）。
import { fail } from '../output.js'
import { displayStorePath } from '../core/db-uri.js'
import { missingTableCauses } from '../query/errors.js'
import type { SandboxSession } from '../query/sandbox.js'
import { MAX_ROW_LIMIT, readCandidates } from '../query/sandbox.js'
import { catalogExactNames, catalogObjectKinds, nonBaseObjectOf, nonBaseTypeLabel, sameNameUnder } from './store-precheck.js'

export interface StaffRow {
  id: string
  username: string | null
  realname: string | null
  nickname: string | null
  role: string | null
  status: string | null
  groupInfo: string | null
}

/** staff 的投影列（只取解析/展示需要的列；列名来自表定义常量，不承载外部输入）。 */
export const STAFF_COLS_SQL = '"id", "username", "realname", "nickname", "role", "status", "groupInfo"'

export interface GroupRef { id: string; name: string }

export const BY_VALUES = ['auto', 'username', 'realname', 'nickname'] as const
export type ByValue = typeof BY_VALUES[number]

/** `groupInfo`（JSON 字符串列，`[{groupId,groupName}]`）→ 组引用数组；畸形/空 → `[]` + 说明。 */
export function groupsOf(raw: string | null): { groups: GroupRef[]; warning?: string } {
  if (raw === null || raw === '') return { groups: [] }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return { groups: [], warning: '该客服的 groupInfo 不是数组（库内数据畸形），未输出 groups' }
    const groups = parsed.flatMap((g): GroupRef[] => {
      if (g === null || typeof g !== 'object') return []
      const rec = g as Record<string, unknown>
      const id = rec.groupId
      if (id === undefined || id === null || String(id) === '') return []
      return [{ id: String(id), name: typeof rec.groupName === 'string' ? rec.groupName : '' }]
    })
    return { groups }
  } catch {
    return { groups: [], warning: '该客服的 groupInfo 不是合法 JSON（库内数据畸形），未输出 groups' }
  }
}

/** 客服命中 → 输出对象（`target` 与候选共用同一形状）。 */
export function staffTarget(r: StaffRow): Record<string, unknown> {
  return {
    entity: 'staff',
    id: r.id,
    username: r.username,
    realname: r.realname,
    nickname: r.nickname,
    role: r.role,
    status: r.status,
    groups: groupsOf(r.groupInfo).groups,
  }
}

/**
 * 缺表前置检查（与 `stats fields` 同一实现模式）：同名对象不是基表 → 不执行；
 * 表不存在 → `store_not_initialized` + `missingTableCauses`（唯一实现点）。
 * 返回 `undefined` = 通过；否则是已经渲染好的退出码。
 */
export async function requireBaseTables(
  session: SandboxSession,
  needed: readonly string[],
  opened: { dbPath: string; profileFlag?: string; backendFlag?: string },
): Promise<number | undefined> {
  const kinds = await catalogObjectKinds(session)
  const exact = await catalogExactNames(session)
  for (const table of needed) {
    const nonBase = nonBaseObjectOf(kinds, table, exact)
    if (nonBase !== undefined) {
      return fail({
        code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
        message: `数据库中同名对象不是基表：${table}（${nonBaseTypeLabel(nonBase)}，本命令未执行它）`,
        hint: `本地同名对象不是基表（${nonBaseTypeLabel(nonBase)}），本命令未执行它。若本 CLI 的表已被同名对象取代：`
          + '先备份旧库文件，再用 --db 指向新的数据库文件路径重建并重新同步（见 qiyu store init / sync run 帮助）',
      })
    }
    if (!kinds.some((r) => sameNameUnder(exact, String(r.table_name), table))) {
      return fail({
        code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
        message: `数据库中缺表：${table}（${displayStorePath(opened.dbPath)}）`,
        hint: missingTableCauses(opened.dbPath, opened.profileFlag, opened.backendFlag),
      })
    }
  }
  return undefined
}

export interface StaffHit { row: StaffRow; fields: string[] }
export interface GroupHit { ref: GroupRef; leaf: boolean }

/**
 * 客服解析结果：命中 + 候选集是否**被读取上限截断**。
 *
 * `incomplete: true` 时命中数已经 > 1（读到上限行必然是多个），「歧义」这个判断本身
 * 仍成立；但**候选清单与命中数都不完整** —— 调用方必须拒绝给出结论（`incompleteCandidatesFailure`），
 * 不能把读到的行数当成「同名候选总数」报出去。
 */
export interface StaffResolution {
  hits: StaffHit[]
  incomplete: boolean
}

/**
 * 客服匹配。`by='auto'`（默认）：username 是唯一无歧义的解析键 —— 先试它；
 * 只有它 0 命中才落到展示名（realname ∪ nickname 合并去重）。显式 `by` 只查该列。
 *
 * 候选一律经 `readCandidates`（显式上限 + 截断标记）读取：沙箱缺省上限只有 1000 行，
 * 截断页上的「命中数」是假数（Codex recheck26 P1）。
 */
export async function resolveStaff(
  session: SandboxSession,
  name: string,
  by: ByValue = 'auto',
): Promise<StaffResolution> {
  const matchColumn = (column: 'username' | 'realname' | 'nickname') =>
    readCandidates<StaffRow>(
      session,
      `SELECT ${STAFF_COLS_SQL} FROM "staff" WHERE "${column}" = ? ORDER BY "id"`,
      [name],
    )

  const hits = new Map<string, StaffHit>()
  let incomplete = false
  const addHits = (rows: StaffRow[], field: string): void => {
    for (const r of rows) {
      const existing = hits.get(r.id)
      if (existing !== undefined) {
        if (!existing.fields.includes(field)) existing.fields.push(field)
      } else {
        hits.set(r.id, { row: r, fields: [field] })
      }
    }
  }

  if (by === 'auto') {
    const byUsername = await matchColumn('username')
    incomplete ||= byUsername.truncated
    if (byUsername.rows.length > 0) addHits(byUsername.rows, 'username')
    else {
      const byRealname = await matchColumn('realname')
      incomplete ||= byRealname.truncated
      addHits(byRealname.rows, 'realname')
      const byNickname = await matchColumn('nickname')
      incomplete ||= byNickname.truncated
      addHits(byNickname.rows, 'nickname')
    }
  } else {
    const r = await matchColumn(by)
    incomplete = r.truncated
    addHits(r.rows, by)
  }
  return { hits: [...hits.values()], incomplete }
}

/**
 * 组解析结果：命中 + 候选集是否被读取上限截断。
 *
 * ⚠️ 与 `StaffResolution` 不同，这里的 `incomplete` 直接**推翻**「唯一」结论：
 * 叶子扫描读的是全表（`ORDER BY "id"`），被截断时排在截断之后的重名组看不见 ——
 * 于是「全库唯一」可能只是「前 10000 行里唯一」。调用方必须拒绝判定。
 */
export interface GroupResolution {
  hits: GroupHit[]
  incomplete: boolean
}

/**
 * 组匹配：完整路径精确 ∪ 裸叶子名（该组名以 `/` + 输入结尾）。
 * 输入自带 `/` 视为**完整路径**，只认精确相等，不做叶子匹配 —— 否则
 * 「客服中心/售后」的末段「售后」会把「区域/华东/售后」也拉进来，误报歧义。
 * 裸叶子名跨父节点撞名时交由调用方报 ambiguous，不替人挑。
 *
 * 两条查询都经 `readCandidates`：缺省上限 1000 行会把第 1001 行之后的组藏起来
 * （Codex recheck26 P1 在真实 PostgreSQL 上实测：唯一性判断因此失真）。
 */
export async function resolveGroups(session: SandboxSession, name: string): Promise<GroupResolution> {
  const groupHits: GroupHit[] = []
  if (name === '') return { hits: groupHits, incomplete: false }
  const exact = await readCandidates<GroupRef>(
    session,
    `SELECT "id", "name" FROM "staff_groups" WHERE "name" = ? ORDER BY "id"`,
    [name],
  )
  let incomplete = exact.truncated
  const exactIds = new Set(exact.rows.map((r) => String(r.id)))
  for (const r of exact.rows) groupHits.push({ ref: r, leaf: false })
  const leaf = name
  if (!name.includes('/') && leaf !== '') {
    // ⚠️ 谓词下推（Codex recheck27 Orca P2-3 / 《独立审查#1》P2-1）：此前是**全表扫描**
    // `SELECT … FROM staff_groups ORDER BY id` 再在 JS 里筛叶子 —— 组表超过读取上限
    // （10000 行）时整个判定被拒（连全局唯一的叶子名也不可用），且拒绝文案把「表太大」
    // 说成「候选太多」（候选其实只有 1 个）。现在把「以 '/' + leaf 结尾」下推进 SQL，
    // 命中行数就是候选数 —— 截断只在候选真的超过读取上限时发生，文案也随之成立。
    // SQL 侧只是**超集预筛**：SQLite/MySQL 的 LIKE 默认大小写不敏感，精确判据仍是下面
    // JS 的 `endsWith('/' + leaf)`（区分大小写）。转义符用 `!`（四个后端都支持
    // `ESCAPE '!'`；不用反斜杠，免得撞 MySQL 的字符串转义）。
    // ⚠️ 模式位写成 `(?)` 而不是裸 `?`：PG 的 `?` → `$n` 翻译器（core/placeholders.ts）
    // 会把「左邻与右邻都是操作数形态」的 `?` 当作 JSONB 运算符保留 —— `LIKE ? ESCAPE`
    // 正好两边都是字母，裸写会让字面 `?` 进 SQL（真 PG 上实测 `type "escape" does not
    // exist`）。加括号后 `?` 右邻是 `)`，翻译器无需任何关键字例外；`ESCAPE` 作用于
    // 括号内的模式表达式，语义不变（PG/MySQL 真容器实测）。
    const all = await readCandidates<GroupRef>(
      session,
      `SELECT "id", "name" FROM "staff_groups" WHERE "name" LIKE (?) ESCAPE '!' ORDER BY "id"`,
      [leafSuffixLikePattern(leaf)],
    )
    incomplete ||= all.truncated
    for (const r of all.rows) {
      const full = String(r.name)
      if (exactIds.has(String(r.id))) continue
      if (!full.endsWith('/' + leaf)) continue
      groupHits.push({ ref: r, leaf: true })
    }
  }
  return { hits: groupHits, incomplete }
}

/** 「裸叶子名以 '/' + leaf 结尾」的 LIKE 预筛模式（转义 `!`（转义符本身）/ `%` / `_`）。 */
function leafSuffixLikePattern(leaf: string): string {
  return '%/' + leaf.replace(/[!%_]/g, (c) => '!' + c)
}

/**
 * 「候选集被读取上限截断」的**唯一失败文案**（读族 `resolve` 与写族 `resolveRef`
 * 共用同一份 —— 同一成因两种说法是本仓库反复修的缺陷：两处各写一句，下一轮就漂移）。
 *
 * `syncCommand` 由各入口传自己的：`--db`/`--profile`/`--backend` 要原样带上
 * （新进程只按自己的 argv/环境/配置重解析，省略 flag 会落到默认库）。
 */
export function incompleteCandidatesFailure(
  subject: 'staff' | 'group',
  syncCommand: string,
): { message: string; hint: string } {
  // 两侧的候选集都是按匹配条件过滤后的查询（客服：username/realname/nickname 等值；
  // 组：精确名 + 下推 LIKE 的叶子后缀）—— 截断即**候选**超过读取上限，措辞共用成立。
  const subjectCn = subject === 'staff' ? '同名客服候选' : '组候选'
  return {
    message: `本地库里的${subjectCn}超过读取上限（${MAX_ROW_LIMIT} 行），无法判定是否唯一 —— `
      + '本命令不猜，也不静默取第一个。',
    hint: (subject === 'staff'
      ? '同名候选太多，无法逐一列出 —— 改用唯一的用户名解析（username 无歧义）或直接传数字 id；'
      : '候选太多，无法逐一列出 —— 改用完整的 / 路径（组名按层级用 / 连接）或直接传数字 id；')
      + `先 \`${syncCommand}\` 同步最新数据再试。`,
  }
}
