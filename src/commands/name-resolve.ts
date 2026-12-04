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
import { displayStorePath } from '../core/pg-uri.js'
import { missingTableCauses } from '../query/errors.js'
import type { SandboxSession } from '../query/sandbox.js'
import { catalogObjectKinds, nonBaseTables, sameObjectName } from './store-precheck.js'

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
  for (const table of needed) {
    const nonBase = nonBaseTables(kinds).some((n) => sameObjectName(table, n))
    if (nonBase) {
      return fail({
        code: 'store_not_initialized', kind: 'store_not_initialized', retryable: false,
        message: `数据库中同名对象不是基表：${table}（view 等，本命令未执行它）`,
        hint: '本地同名对象不是基表（view 等），本命令未执行它。若本 CLI 的表已被同名 view 取代：'
          + '先备份旧库文件，再用 --db 指向新的数据库文件路径重建并重新同步（见 qiyu store init / sync run 帮助）',
      })
    }
    if (!kinds.some((r) => sameObjectName(String(r.table_name), table))) {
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
 * 客服匹配。`by='auto'`（默认）：username 是唯一无歧义的解析键 —— 先试它；
 * 只有它 0 命中才落到展示名（realname ∪ nickname 合并去重）。显式 `by` 只查该列。
 */
export async function resolveStaff(
  session: SandboxSession,
  name: string,
  by: ByValue = 'auto',
): Promise<StaffHit[]> {
  const matchColumn = async (column: 'username' | 'realname' | 'nickname'): Promise<StaffRow[]> =>
    (await session.run(
      `SELECT ${STAFF_COLS_SQL} FROM "staff" WHERE "${column}" = ? ORDER BY "id"`,
      { params: [name] },
    )).rows as unknown as StaffRow[]

  const hits = new Map<string, StaffHit>()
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
    if (byUsername.length > 0) addHits(byUsername, 'username')
    else {
      addHits(await matchColumn('realname'), 'realname')
      addHits(await matchColumn('nickname'), 'nickname')
    }
  } else {
    addHits(await matchColumn(by), by)
  }
  return [...hits.values()]
}

/**
 * 组匹配：完整路径精确 ∪ 裸叶子名（该组名以 `/` + 输入结尾）。
 * 输入自带 `/` 视为**完整路径**，只认精确相等，不做叶子匹配 —— 否则
 * 「客服中心/售后」的末段「售后」会把「区域/华东/售后」也拉进来，误报歧义。
 * 裸叶子名跨父节点撞名时交由调用方报 ambiguous，不替人挑。
 */
export async function resolveGroups(session: SandboxSession, name: string): Promise<GroupHit[]> {
  const groupHits: GroupHit[] = []
  if (name === '') return groupHits
  const exact = (await session.run(
    `SELECT "id", "name" FROM "staff_groups" WHERE "name" = ? ORDER BY "id"`,
    { params: [name] },
  )).rows as unknown as GroupRef[]
  const exactIds = new Set(exact.map((r) => String(r.id)))
  for (const r of exact) groupHits.push({ ref: r, leaf: false })
  const leaf = name
  if (!name.includes('/') && leaf !== '') {
    const all = (await session.run(
      `SELECT "id", "name" FROM "staff_groups" ORDER BY "id"`,
    )).rows as unknown as GroupRef[]
    // 裸叶子：组名**以 `/` + leaf 结尾**。位置判据（见文件头注释）：末段长度先相等，
    // 再要求从最后一个 `/` 的下一字符起恰好是 leaf 的起点。
    for (const r of all) {
      const full = String(r.name)
      if (exactIds.has(String(r.id))) continue
      const last = full.lastIndexOf('/')
      if (last < 0) continue
      if (last + 1 + leaf.length !== full.length) continue
      if (full.indexOf(leaf, last + 1) !== last + 1) continue
      groupHits.push({ ref: r, leaf: true })
    }
  }
  return groupHits
}
