// src/commands/resolve.ts —— 名称解析的**只读侧**（设计稿 §9.4 的读侧化，2026-11-30）：
// `qiyu resolve --name <名字>` —— 把一个显示名/组名解析成可直接使用的 id。
//
// 为什么做成独立的只读命令，而不是等工单写族（§9.4 原本的宿主）：
//   2026-11-22 裁决记录 §4 已把 §9.4 拆成 G2a（名称解析读侧化，零外呼）与 G2b（不可逆写族，
//   需用户单独拍板）。名字 → id 的映射对「给 Agent 一个可直接使用的 id」本身就是完整能力，
//   不依赖任何写操作。
//
// 三条硬约束（全部来自 §9.4 的实测）：
//   · **username 是唯一无歧义的解析键**（330 去重）。realname 280 值/46 组冲突、
//     nickname 279 值/44 组冲突（单值最多 7 候选）—— 用它们解析**必然**遇到歧义，
//     所以 `--by auto` 先试 username，落到展示名时一律按「候选列表」处理，
//     **绝不静默取第一个**（猜错会把人派错、把工单改错）。
//   · **组名必须用完整 `/` 路径**：33 个组名中 21 个含 `/`，裸叶子名可能撞名。
//     裸名只在**唯一命中**时接受（与客服的命中一起计数）；多个命中 → `kind: 'ambiguous'`。
//   · 歧义用 `kind: 'ambiguous'` + `candidates`（错误信封，退出码 1）—— 候选是
//     **完整对象**（带 entity 与 id），人类选定后其 id 可直接用于后续命令，无需再查。
//
// ⚠️ 为什么是**一个**命令而不是 `resolve staff` / `resolve group` 两个子命令：
//   `skill check` 的红线禁止 skill 正文的代码片段里出现表名（含 `staff`）——
//   一个名叫 `staff` 的子命令会让它自己的用法示例被判违规（`qiyu resolve staff …` 里的
//   `staff` 与表名逐字相同）。这不是绕过检查：表名红线的目的是「数据侧事实必须运行时
//   获取」，命令词不是数据事实；单命令 + `--name` 让两者都成立，**不为文档放水**。
//   命中对象的种类由 `target.entity`（`staff` / `group`）显式给出。
//
// 数据来源是**本地库**（staff / staff_groups / staff_group_members 三张表，均已随
// `sync run` 同步；零外呼）。库未同步时按 `store_not_initialized` 口径报。
//
// ⚠️ 本命令的 data 形态是**本 CLI 的契约**（不是厂商载荷透传），字段都要有图例；
// `tests/command-legends-reverse.test.ts` 逐叶子断言，新增字段必须同步图例。
import { TABLES } from '../store/schema.js'
import { thrownToQueryExit } from '../query/errors.js'
import { MAX_ROW_LIMIT, readCandidates } from '../query/sandbox.js'
import { openGuardedSession } from './db.js'
import { DB_PATH_HELP } from './store-flags.js'
import {
  ok, fail, usageFail, sanitizeControlChars, describeArgs, setPretty,
  storeLocationOf, metadataTimeoutHint,
  dbTablesCommand, syncStatusCommand, syncRunCommand,
} from '../output.js'
import {
  GLOBAL_FLAGS, helpArgsError, REJECTED_FLAGS, STORE_FLAGS,
} from './spec-types.js'
import type { CommandSpec, FlagSpec } from './spec-types.js'
import { parseValueFlags, requireFlags, ValueFlagError } from './value-flags.js'
import {
  type GroupHit, BY_VALUES, type ByValue,
  groupsOf, staffTarget, requireBaseTables, resolveStaff, resolveGroups,
  incompleteCandidatesFailure,
} from './name-resolve.js'

const RESOLVE_FLAGS: FlagSpec[] = [
  { name: '--name', kind: 'value' },
  { name: '--by', kind: 'value' },
]

export const RESOLVE_SPECS: CommandSpec[] = [
  { path: ['resolve'], flags: [...GLOBAL_FLAGS, ...RESOLVE_FLAGS, ...STORE_FLAGS], positionals: [], rejected: REJECTED_FLAGS },
]

const USAGE = `用法：qiyu resolve --name <名字> [--by auto|username|realname|nickname]
              [--db <path>] [--profile <name>] [--backend <name>]

把名字解析为可直接使用的 id（本地库，零外呼）：
  · 客服：按 username / realname / nickname 精确匹配
  · 客服组：按完整 '/' 路径精确匹配；裸叶子名只在唯一命中时接受

--name    要解析的名字（精确匹配；不做模糊/拼音匹配）
--by      客服的解析字段（默认 auto：先 username，再 realname/nickname）：
          · username 实测唯一（无歧义）—— 能拿到用户名时优先用它
          · realname / nickname 是展示名，重名是正常现象 → 命中多个时返回
            kind: "ambiguous" + candidates，绝不静默取第一个
          · 显式给 --by 时只查客服（不再同时匹配组名）；auto 两者都查

歧义（kind: "ambiguous"，退出码 1）：把 candidates 原样交给人类选定 ——
每个候选都是完整对象（带 entity 与 id），选定后其 id 可直接用于后续命令。
组名用完整 '/' 路径（如 上级/下级）；裸叶子名跨父节点撞名时同样走 ambiguous。

存储定位：--db / --profile / --backend（store 命令同族）。
${DB_PATH_HELP}
`

/** 组成员行（staff_group_members × staff 的联表投影）。 */
interface MemberRow {
  /** staffId；staff 侧找不到该成员时为 null（LEFT JOIN，见成员列表的说明，Codex recheck27 P2-4）。 */
  id: string | null; username: string | null; realname: string | null
  nickname: string | null; status: string | null
}

/** `--by` 的闭集。`auto` = username 优先、再展示名，并同时匹配组名。 */
export async function resolveCommand(argv: string[]): Promise<number> {
  setPretty(false)
  if (argv.includes('--help') || argv.includes('-h')) {
    const problem = helpArgsError(argv, RESOLVE_SPECS[0]!.flags, '。--help 不接受额外参数')
    if (problem !== undefined) return usageFail(problem)
    process.stdout.write(USAGE)
    return 0
  }
  let parsed: ReturnType<typeof parseValueFlags>
  try {
    parsed = parseValueFlags(argv, RESOLVE_SPECS[0]!.flags, { command: 'resolve' })
    requireFlags(parsed.values, ['--name'])
  } catch (e) {
    if (e instanceof ValueFlagError) return usageFail(sanitizeControlChars(e.message))
    throw e
  }
  if (parsed.bools.has('--pretty')) setPretty(true)

  const name = parsed.values.get('--name')!
  if (name.trim() === '') {
    return usageFail(`--name 不能为空（收到 ${describeArgs([name])}）`)
  }
  const by = (parsed.values.get('--by') ?? 'auto') as ByValue
  if (!(BY_VALUES as readonly string[]).includes(by)) {
    return usageFail(`--by 只接受 ${BY_VALUES.join(' / ')}（收到 ${describeArgs([by])}）`)
  }
  // 显式 --by 是「只查客服」的窄化；auto 同时匹配组名。
  const searchGroups = by === 'auto'

  const opened = await openGuardedSession({
    db: parsed.values.get('--db'),
    profile: parsed.values.get('--profile'),
    backend: parsed.values.get('--backend'),
  }, 'resolve', metadataTimeoutHint)
  if ('exit' in opened) return opened.exit
  const loc = storeLocationOf(opened.dbPath, opened.profileFlag, opened.backendFlag)

  try {
    const missing = await requireBaseTables(opened.session,
      searchGroups ? ['staff', 'staff_groups'] : ['staff'], opened)
    if (missing !== undefined) return missing

    // 解析判据的唯一实现在 `name-resolve.ts`（写族 `ticket` 复用同一份）。
    const staffRes = await resolveStaff(opened.session, name, by)
    // 候选集被读取上限截断 → 命中数与候选清单都不完整，拒绝给出结论（Codex recheck26 P1）。
    if (staffRes.incomplete) {
      const f = incompleteCandidatesFailure('staff',
        syncRunCommand(opened.dbPath, opened.profileFlag, opened.backendFlag))
      return usageFail(f.message, f.hint)
    }
    const staffList = staffRes.hits
      .sort((a, b) => (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0))
    const hits = new Map(staffList.map((h) => [h.row.id, h]))
    const groupRes = searchGroups
      ? await resolveGroups(opened.session, name)
      : { hits: [] as GroupHit[], incomplete: false }
    if (groupRes.incomplete) {
      const f = incompleteCandidatesFailure('group',
        syncRunCommand(opened.dbPath, opened.profileFlag, opened.backendFlag))
      return usageFail(f.message, f.hint)
    }
    const groupHits = groupRes.hits

    const total = hits.size + groupHits.length

    if (total === 0) {
      // 0 命中是**查询结果**不是错误（api call 的 not_found 同口径）。用成功信封 + not_found，
      // Agent 的错误分支不会误触发。
      return ok({ query: { name, by }, matched_by: [], target: null }, {
        field_notes: resolveFieldNotes(loc),
        not_found: true,
        warning: `本地库里没有与 ${describeArgs([name])} 精确相等的`
          + (searchGroups ? '客服 username/realname/nickname 或组名' : `客服 ${by}`)
          + '（本命令不做模糊/拼音匹配；展示名重名时也不会替你挑一个）。'
          + '⚠️ 也可能是库未同步到最新：先 `' + syncStatusCommand(loc) + '` 看水位，'
          + '必要时 `' + syncRunCommand(opened.dbPath, opened.profileFlag, opened.backendFlag) + '`。'
          + '要看库里全部客服，用 `' + dbTablesCommand(loc) + '` 确认表状态，再按表结构查询',
      })
    }

    if (total > 1) {
      // §9.4 的核心裁决：绝不静默取第一个。候选是**完整对象** —— 人类选定后 id 直接可用。
      const candidates: Array<Record<string, unknown>> = [
        ...staffList.map((h) => ({ ...staffTarget(h.row), matched_by: h.fields })),
        ...groupHits.map((g) => ({ entity: 'group', id: g.ref.id, name: g.ref.name })),
      ]
      const reason = staffList.length > 1
        ? '（realname/nickname 是展示名，重名是正常现象）'
        : groupHits.length > 1
          ? '（组名用 `/` 表达层级，裸叶子名可能跨父节点撞名 —— 设计稿 §9.4 实测）'
          : '（客服与客服组都命中了这个名字）'
      return fail({
        code: 'ambiguous', kind: 'ambiguous', retryable: false,
        message: `名称 ${describeArgs([name])} 匹配到 ${total} 个对象${reason}`,
        hint: '把 candidates 原样交给人类选定 —— **不要自行选择**（猜错会把人派错、把工单改错）。'
          + '每个候选都带 entity 与 id；人类选定后，用该 id（而不是这个名字）继续后续操作。'
          + '若本就有用户名，用 `--by username` 可只按客服的用户名解析',
        candidates,
      })
    }

    // 唯一命中：客服优先于组（只有一种存在）。
    if (staffList.length === 1) {
      const hit = staffList[0]!
      const warning = groupsOf(hit.row.groupInfo).warning
      return ok({
        query: { name, by },
        matched_by: hit.fields,
        target: staffTarget(hit.row),
      }, {
        field_notes: resolveFieldNotes(loc),
        ...(warning !== undefined ? { warnings: [warning] } : {}),
      })
    }

    // 唯一命中的组：附成员表（本地联表；0 成员是合法状态、见 warnings）。
    const g = groupHits[0]!
    const warnings: string[] = []
    // ⚠️ LEFT JOIN（Codex recheck27 P2-4）：`staff_group_members` 与 `staff` 是两个独立的
    // 同步任务、没有外键 —— INNER JOIN 会把「有成员行但 staff 侧暂无该客服」的行静默丢掉，
    // 成员数为 0 却被说成「该组当前没有成员记录」。LEFT JOIN 保留成员行（staff 侧字段为
    // null），并在下面点名「对不上 staff」的成因。排序按 m.staff_id（孤儿行的 s.id 是 null）。
    const membersRead = await readCandidates<MemberRow>(opened.session,
      `SELECT s."id", s."username", s."realname", s."nickname", s."status"
       FROM "staff_group_members" m LEFT JOIN "staff" s ON s."id" = m."staff_id"
       WHERE m."group_id" = ? ORDER BY m."staff_id"`,
      [g.ref.id])
    const members = membersRead.rows
    // 成员数：列表**没被截断**时列表长度就是准确计数；被截断时列表只是前 MAX_ROW_LIMIT 行，
    // 直接拿长度当计数会**少报**（Codex recheck26 P1）—— 另跑一次 COUNT 拿准确值，
    // 并用 `members_truncated` 明说列表是残的。
    let memberCount = members.length
    if (membersRead.truncated) {
      const c = await opened.session.run(
        `SELECT COUNT(*) AS n FROM "staff_group_members" WHERE "group_id" = ?`,
        { params: [g.ref.id] },
      )
      // ⚠️ COUNT 是 BIGINT，经沙箱的 JSON 层是**字符串** —— 必须 Number() 收敛（见 db.ts 同款）。
      const n = Number((c.rows[0] ?? {}).n)
      if (Number.isFinite(n)) memberCount = n
    }
    if (members.length === 0) {
      warnings.push('该组当前没有成员记录。两种成因：①该组确实没有成员（含管理员也未加入）；'
        + '②staff_group_members 尚未同步 —— 权威来源是 staff.group.list?staff=true 的 staffIdList'
        + '（含组管理员），用 `' + syncStatusCommand(loc) + '` 确认该任务水位')
    }
    // ⚠️ 「有成员行但对不上 staff」（LEFT JOIN 的孤儿行，Codex recheck27 P2-4）：成员行在
    // staff_group_members 里，staff 表里却没有对应 staff_id —— 成因在 **staff** 任务的水位
    // （或该成员已从 staff 侧消失），与上面 0 成员那两种成因不同，不能混在一起。
    const orphans = members.filter((m) => m.id === null).length
    if (orphans > 0) {
      // 截断时只能数到前 MAX_ROW_LIMIT 行 → 这是**下限**，文案必须说清（Codex recheck27
      // 复审 P2-4）：否则读起来像全量结论，Agent 会低估 staff 任务的水位落后程度。
      const scope = membersRead.truncated
        ? `已列出的 ${members.length} 行成员里有 ${orphans} 个在 staff 表里找不到对应客服记录（列表被截断，真实数量 ≥ 该数）`
        : `有 ${orphans} 个成员在 staff 表里找不到对应客服记录`
      warnings.push(scope + '（id/username 等字段为 null）。'
        + '成因：staff 任务尚未同步，或该成员已从 staff 侧消失 —— 用 `'
        + syncStatusCommand(loc) + '` 确认 staff 任务的水位')
    }
    if (membersRead.truncated) {
      warnings.push(`该组成员超过读取上限（${MAX_ROW_LIMIT} 行），members 只列出了前 ${members.length} 行；`
        + 'member_count 是准确总数（另跑 COUNT 得出），不是列表长度。')
    }
    return ok({
      query: { name, by },
      matched_by: [g.leaf ? 'name-leaf' : 'name'],
      target: {
        entity: 'group',
        id: g.ref.id,
        name: g.ref.name,
        member_count: memberCount,
        members,
        members_truncated: membersRead.truncated,
      },
    }, {
      field_notes: resolveFieldNotes(loc),
      ...(warnings.length > 0 ? { warnings } : {}),
    })
  } catch (e) {
    return thrownToQueryExit(e, TABLES, false, loc)
  } finally {
    await opened.session.close()
  }
}

/** `resolve` 的图例（data 是我们的契约 —— 每个叶子都要释义）。 */
export function resolveFieldNotes(loc?: { db?: string; profile?: string }): Record<string, string> {
  return {
    query: '本次解析请求的回显（name/by），用来把结果与请求对上',
    'query.name': '本次要解析的名字（回显输入）',
    'query.by': '本次的客服解析字段（回显输入；auto = 先 username、再 realname/nickname，'
      + '并且同时匹配组名）',
    matched_by: '实际命中的方式数组。客服：`username` / `realname` / `nickname`'
      + '（同一客服可能同时命中两个展示名）；组：`name` = 完整路径精确命中，'
      + '`name-leaf` = 裸叶子名唯一命中。**空数组 = 没有命中**（配合 meta.not_found）',
    target: '唯一命中的对象（歧义时不会走到这里 —— 那是 kind: "ambiguous" 错误信封）；'
      + '没有命中时为 null。种类由 `target.entity` 区分',
    'target.entity': '命中对象的种类：`staff` = 客服（id 是 staffId）；`group` = 客服组（id 是组 id）',
    'target.id': '对象 id（staff 为 staffId，group 为组 id）—— 后续命令要用的值',
    'target.username': '用户名。**唯一无歧义的客服解析键**（本租户实测 330 个去重）；'
      + '能拿到时优先用它解析',
    'target.realname': '真实姓名（展示名）。**不是唯一键**：实测 46 个值被 2–3 人共用 —— '
      + '重名正常，命中多个时返回 ambiguous 候选',
    'target.nickname': '昵称（展示名）。**不是唯一键**：实测 44 个值被共用（单值最多 7 人）',
    'target.role': '客服角色枚举（观测值 0/1/2/-2；1 实测为**组管理员**——成员关系的对称差恰是这批人）。'
      + '⚠️ 观测集不完整：-1 从未观测到但作为筛选项被服务端接受，不要把它当值域',
    'target.status': '客服在/离职状态（观测值 1/2/3）。实测 **1 = 在职**（ticket.list 可用），'
      + '2/3 被服务端以 14100 拒绝（「客服不在职」）；**2 与 3 之间没有依据可区分**，不要赋予语义',
    'target.groups': '该客服在 staff.list 的 groupInfo 里**显式列出**的组（可能为空数组 —— '
      + '实测 160/330 为空）。⚠️ 组管理员不在此列；权威成员关系看组目标的 members',
    'target.groups[].id': '组 id',
    'target.groups[].name': '组名（完整 `/` 路径）',
    'target.name': '组名（完整 `/` 路径）',
    'target.member_count': '组成员数（= staff_group_members 里该组的成员行数；members 未被截断时 = members.length —— 等号依赖 staff.id 唯一，LEFT JOIN 不放大行数）。'
      + '⚠️ 允许为 0：要么该组确实无成员，要么 staff_group_members 未同步（见 meta.warnings）。'
      + '⚠️ 成员超过读取上限时它**仍然是准确总数**（另跑 COUNT 得出），而 members 只列前若干行',
    'target.members': '组成员列表（staff_group_members LEFT JOIN staff）。'
      + '⚠️ 成员在 staff 表里找不到记录时，该成员的 id/username 等字段为 null（见 meta.warnings 的点名）。'
      + '⚠️ 成员超过读取上限时这是**残缺列表**（见 target.members_truncated）',
    'target.members_truncated': 'true = 成员数超过读取上限，members 只列出了前若干行（不完整）；'
      + '此时 member_count 仍是准确总数。false = members 就是完整列表',
    'target.members[].id': 'staffId（staff 侧无对应记录时为 null）',
    'target.members[].username': '用户名（唯一无歧义的客服解析键）',
    'target.members[].realname': '真实姓名（展示名，可能重名）',
    'target.members[].nickname': '昵称（展示名，可能重名）',
    'target.members[].status': '在/离职状态（1 = 在职；2/3 被 14100 拒绝且二者无依据区分）',
    not_found: 'true = 本地库里没有与 name 精确相等的记录（这是**查询结果**，不是错误）：'
      + '本命令不做模糊/拼音匹配；也可能是库未同步到最新（先 `' + syncStatusCommand(loc) + '`）',
    warning: '与 not_found 配套的人读说明（含下一步动作）',
  }
}
