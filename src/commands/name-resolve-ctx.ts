// src/commands/name-resolve-ctx.ts —— 名字解析上下文（Ctx）与 `resolveRef` 的**共享实现**。
//
// 两个消费者：写族 `ticket.ts`（`--staff`/`--assignee`/`--group`）与读族
// `ticket-read.ts`（`list`/`count`/`filters` 的 `--staff`）。此前 `resolveRef` 内联在
// 写族里，读族要用只能复制一份 —— 同一判据两份实现必然漂移（本仓库反复的教训），
// 所以抽到这里做**唯一实现点**。
//
// 为什么独立于 `name-resolve.ts`：那个文件是**纯匹配内核**（SQL 判据），被
// `resolve.ts` 引用；本文件依赖 `db.ts`（openGuardedSession）与 `api.ts`（错误出口），
// 混进去会把这些重依赖拖给所有匹配内核的使用者。而写族/读族本来就都依赖 db/api。
import type { SandboxSession } from '../query/sandbox.js'
import type { PathSource } from '../store/config.js'
import type { LoadedConfig } from '../core/config.js'
import {
  fail, usageFail, sanitizeControlChars, describeArgs,
  storeLocationOf, metadataTimeoutHint, syncStatusCommand, syncRunCommand,
  syncRunCommandUnlocated, syncStatusCommandUnlocated,
} from '../output.js'
import { mapThrownToExit } from './api.js'
import { profileFlagProblem } from './credentials-source.js'
import { openGuardedSession } from './db.js'
import { parsePositiveInt, ValueFlagError } from './value-flags.js'
import { resolveStaff, resolveGroups, requireBaseTables, incompleteCandidatesFailure } from './name-resolve.js'

/**
 * 名字解析上下文：本地库会话**惰性打开**（第一次名字解析时才开）。
 * 纯 id 调用全程零 DuckDB；更重要的是**校验顺序**：调用方的纯参数校验
 * （必填/长度/闭集/二选一）都发生在任何名字解析之前 —— 参数错误必然先于
 * 「库打不开/缺表」这类环境错误（仓库既有裁决：参数错误排在环境错误之前）。
 */
export interface Ctx {
  session: SandboxSession | undefined
  dbPath?: string
  profileFlag?: string
  backendFlag?: string
  /**
   * 命令行的 `--profile` **原始取值**（未做任何归一）。`resolveRef` 在名字解析前用它
   * 跑 `profileFlagProblem`（凭证上下文前置校验）——校验必须发生在开库与凭证读取之前，
   * 而 builder 的纯参数校验发生在它之前（仓库既有裁决：参数错误排在环境错误之前）。
   * 与 `profileFlag`（开库后由 store 解析出的**生效档名**）是两个时刻的值，不要混用。
   */
  profileFlagInput?: string
  /**
   * 库路径的来源层（`openGuardedSession` 透传 `resolveStoreConfig().pathSource`）。
   * 读族据此判断「凭证来源与库来源能否对应」——`'config'` 之外的来源
   * （`--db`/`QIYU_DB_PATH`/内置默认）都意味着归属不可确认（设计稿 §3）。
   */
  pathSource?: PathSource
  /**
   * 本次**一次读取**的配置（库与凭证的**配对载体**）。
   *
   * ⚠️ 为什么需要（CodeRabbit recheck26 major 的同族缺陷）：库路径与凭证若各读一次
   * 配置文件，两次读之间配置被改写（`auth login` 是原子 rename 换入）就会**配错对** ——
   * 库取自修订 A、凭证取自修订 B → 用 B 租户的凭证往 A 的库里写。
   * `openGuardedSession` 把库侧实际读到的那份透出到这里；`credOpts` 把它交给凭证侧，
   * 两侧就出自同一份修订。
   *
   * ⚠️ **零开库路径**（纯数字 id，`ensureOpened` 从未跑过）时它是 undefined ——
   * 那种路径本就没有库侧读取，凭证侧自己读一次即可（不是「两次读配错对」）。
   *
   * ⚠️ `loaded` 与 `configPath` **必须成对**：只给内容不给路径，等于让凭证侧
   * 「声称用的文件」与「实际读的文件」可能分叉（见 `credOpts`）。
   */
  loaded?: LoadedConfig
  /** 库侧读配置时用的**路径**（与 `loaded` 配对，见上）。 */
  configPath?: string
  /**
   * 凭证解析选项（**与库侧同一次配置读取**）。
   *
   * ⚠️ `profile` 取 `ctx.profileFlagInput`（命令行的 `--profile` **原始取值**）——
   * 不由调用点再传一遍：两处各读一次 parsed map 就有走偏的可能，而「凭证选档」
   * 与「库选档」必须是同一个 flag（否则 `--profile beta` 的凭证静默失效）。
   *
   * ⚠️ 库侧读过的路径与内容**一起**交给凭证侧：`resolveCredentialsUsingFile` 收到
   * `loaded` 后不再读文件（`fileProfile` 的契约：给了 `loaded` 就不再做权限裁决 ——
   * 裁决已在库侧 `resolveStoreConfig` 里做过，同一份内容同一份裁决）。
   */
  credOpts: () => {
    configPath?: string; profile?: string; loaded?: LoadedConfig
  }
  /** 本地库水位（staff.synchronized_at，取一条）；解析结果里回显，点破快照可能过期。 */
  stamp?: string
  /** 惰性打开本地库；返回 undefined = 已就绪，否则是已渲染的退出码。 */
  ensureOpened: () => Promise<number | undefined>
}

/**
 * 构造名字解析上下文（写族与读族共用，**不要**在调用方各自内联一份）。
 * `store` 是解析后的 `--db`/`--profile`/`--backend` 取值（缺省 = 按环境/配置解析）。
 */
export function nameCtx(
  store: { db?: string; profile?: string; backend?: string },
  opts: { redactConfigValues?: boolean } = {},
): Ctx {
  const ctx: Ctx = {
    session: undefined,
    profileFlagInput: store.profile,
    // ⚠️ 凭证解析选项（**唯一实现点**）：库侧读过的配置与它的路径**一起**交给凭证侧 ——
    // 两侧于是出自同一份修订，不会出现「A 的库 + B 的凭证」（详见 Ctx.credOpts）。
    // 零开库路径（纯数字 id）下库侧没读过配置 → 不给 `loaded`，凭证侧自己读一次。
    // ⚠️ `profile` 取 `ctx.profileFlagInput`（就是本函数收到的 `store.profile`）——
    // 库侧选档与凭证侧选档必须是同一个 flag。
    credOpts: () => (
      ctx.loaded !== undefined
        ? { profile: ctx.profileFlagInput, loaded: ctx.loaded, configPath: ctx.configPath }
        : { profile: ctx.profileFlagInput }
    ),
    ensureOpened: async (): Promise<number | undefined> => {
      if (ctx.session !== undefined) return undefined
      let opened: Awaited<ReturnType<typeof openGuardedSession>>
      try {
        opened = await openGuardedSession({
          db: store.db, profile: store.profile, backend: store.backend,
        }, 'ticket-name-resolution', metadataTimeoutHint,
        { redactConfigValues: opts.redactConfigValues })
      } catch (e) {
        return mapThrownToExit(e)
      }
      if ('exit' in opened) return opened.exit
      ctx.session = opened.session
      ctx.dbPath = opened.dbPath
      ctx.profileFlag = opened.profileFlag
      ctx.backendFlag = opened.backendFlag
      ctx.pathSource = opened.pathSource
      // 库侧读到的那份配置：凭证侧必须复用它（见 Ctx.loaded 的说明）。
      ctx.loaded = opened.loaded
      ctx.configPath = opened.configPath
      // 水位是**声明**而不是保证：拿不到就缺席，不伪造时间（与 hint 里的「快照可能过期」一致）。
      try {
        const r = await opened.session.run('SELECT "synchronized_at" FROM "staff" LIMIT 1', {})
        const v = (r.rows[0] as Record<string, unknown> | undefined)?.synchronized_at
        if (typeof v === 'string' && v !== '') ctx.stamp = v
      } catch { /* 缺表/异常：水位缺席，解析仍可用 */ }
      return undefined
    },
  }
  return ctx
}

/**
 * 数字形态判定（`resolveRef` 的纯前段，导出供**单元级**验证）。
 *
 * 必须覆盖带符号形态：`+1` 能通过 `parseValueFlags`（不以 `-` 开头，不会被当 flag），
 * 漏掉正号会让它掉进名字分支去**开库**；`-1`/`-99` 会被解析器当「flag 缺取值」先行
 * 拒掉、端到端测不到，但数字分支仍要兜住它们（判定与拒绝分开：这里只回答「是不是
 * 数字形态」，合法性由 `parsePositiveInt` 判）。
 */
export function isNumericRef(input: string): boolean {
  return /^[+-]?\d+$/.test(input)
}

/**
 * 把 `--staff`/`--assignee`/`--group` 的一个取值解析成数字 id。
 * 数字 → 直接作为 id（不查库）；非数字 → 复用 name-resolve 的判据（歧义**拒发**）。
 * 解析失败时直接写错误信封并返回退出码。
 */
export async function resolveRef(
  ctx: Ctx, input: string, kind: 'staff' | 'group', flag: string,
  opts: { inputEcho?: boolean } = {},
): Promise<{ id: number; resolved: Record<string, unknown> } | { exit: number }> {
  // `inputEcho:false`（会话读族 2026-12-10）：找不到/重名的错误**不回显输入值**。
  // 默认 `true`——工单族的既有文案逐字不变（其测试钉着原文）。candidates 照常保留：
  // 那是库解析出的实体、供人选定的对象，不是原始输入。
  const echoInput = opts.inputEcho !== false
  // 凭证上下文前置校验（唯一实现点 `profileFlagProblem`）：必须发生在开库与凭证读取之前。
  // 放在这里（而不是命令入口）是为了让 builder 的纯参数校验先跑——10 条 builder 的
  // 必填/长度/闭集/JSON（attachments）/目标二选一都排在第一次 resolveRef 之前（2026-12-10
  // 复评 P3-1 把落后的那几处前移了），两条错误同时存在时报参数错误（用户先改参数），
  // 与读族「纯参数校验 → profile → 名字解析」同一顺序。
  // 数字 ref 也要校验：它零开库，但凭证仍会按错误的档位解析。
  const profileProblem = profileFlagProblem(ctx.profileFlagInput)
  if (profileProblem !== undefined) return { exit: usageFail(profileProblem.message, profileProblem.hint) }
  if (isNumericRef(input)) {
    try {
      return { id: parsePositiveInt(input, flag), resolved: { entity: kind, input, id: input, matched_by: ['id'], source: 'id' } }
    } catch (e) {
      if (e instanceof ValueFlagError) {
        // inputEcho:false（session queue）时不得回显取值——parsePositiveInt 的报文
        // 「必须是正整数（收到 X）」会把 0/负数原样写出来（§4.2 规则 1）。
        if (opts.inputEcho === false) {
          return { exit: usageFail(`${flag} 必须是正整数（不回显取值；组 id 请传正安全整数）`) }
        }
        return { exit: usageFail(sanitizeControlChars(e.message)) }
      }
      throw e
    }
  }
  const openErr = await ctx.ensureOpened()
  if (openErr !== undefined) return { exit: openErr }
  const session = ctx.session!
  const dbPath = ctx.dbPath!
  const opened = { dbPath, profileFlag: ctx.profileFlag, backendFlag: ctx.backendFlag }
  const loc = storeLocationOf(dbPath, ctx.profileFlag, ctx.backendFlag)
  const missing = await requireBaseTables(session, kind === 'group' ? ['staff_groups'] : ['staff'], opened)
  if (missing !== undefined) return { exit: missing }

  if (kind === 'staff') {
    const staff = await resolveStaff(session, input)
    // 候选集被读取上限截断 → 命中数与候选清单都不完整，**拒绝给结论**（写族后果最重：
    // 取错了会把工单派给错的人）。文案与读族同源（`incompleteCandidatesFailure`）。
    if (staff.incomplete) {
      const f = incompleteCandidatesFailure('staff', echoInput
        ? syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag)
        : syncRunCommandUnlocated())
      return { exit: usageFail(f.message, f.hint) }
    }
    const hits = staff.hits
    if (hits.length === 0) {
      return { exit: usageFail(
        `${flag}：${echoInput ? describeArgs([input]) : '（不回显输入值）'} 在本地库里找不到对应客服`,
        echoInput
          ? '先 `' + syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag) + '` 同步，'
            + '或用 `qiyu resolve --name` 查 id；也可直接传数字 id。'
            + '用 `' + syncStatusCommand(loc) + '` 看水位'
          // inputEcho:false（会话读族）：hint 也不嵌取值——只给裸命令，并要求把本次
          // 用到的 --db/--profile/--backend 原样再传（新进程只按自己的 argv/环境/配置
          // 重解析，省略 flag 会落到默认库——2026-12-15 Codex 复审）。
          : '先 `' + syncRunCommandUnlocated() + '` 同步（把本次用到的 --db/--profile/--backend 一并带上），'
            + '或用 `qiyu resolve --name` 查 id；也可直接传数字 id。'
            + '用 `' + syncStatusCommandUnlocated() + '`（同样带上）看水位') }
    }
    if (hits.length > 1) {
      return { exit: fail({
        code: 'ambiguous', kind: 'ambiguous', retryable: false,
        message: `${flag}：${describeArgs([input])} 匹配到 ${hits.length} 个客服（realname/nickname 是展示名，重名正常）`,
        hint: '把 candidates 原样交给人类选定 —— **不要自行选择**（写错人会派错工单）。选定后改用数字 id 传参',
        candidates: hits.map((h) => ({ entity: 'staff', id: h.row.id, username: h.row.username,
          realname: h.row.realname, nickname: h.row.nickname, role: h.row.role, status: h.row.status, matched_by: h.fields })),
      }) }
    }
    const h = hits[0]!
    const rawId = String(h.row.id)
    let staffId: number
    try {
      // ⚠️ 必须用**原始字符串**过 parsePositiveInt：VARCHAR 里的
      // `7.0000000000000001` 先 Number() 会被舍入成 7 并通过一切整数判据，
      // 发出去的 id 与库里的值不符（同一判据只许一个实现点）。
      staffId = parsePositiveInt(rawId, 'staff.id')
    } catch {
      return { exit: fail({
        code: 'internal', kind: 'internal', retryable: false,
        message: `本地库 staff.id 形态异常：${describeArgs([rawId])} 不是正安全整数。`
          + '直接 Number() 会把小数尾数静默舍入（如 7.0000000000000001 → 7），'
          + '本命令拒绝用舍入后的 id 发请求',
        hint: echoInput
          ? '先用 `' + syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag) + '` 重新同步该表，'
            + '或改用数字 id 直接传参'
          : '先用 `' + syncRunCommandUnlocated() + '` 重新同步该表（把本次用到的 --db/--profile/--backend 一并带上），'
            + '或改用数字 id 直接传参',
      }) }
    }
    return { id: staffId, resolved: { entity: 'staff', input, id: h.row.id,
      matched_by: h.fields, ...(ctx.stamp !== undefined ? { synchronized_at: ctx.stamp } : {}) } }
  }

  const groups = await resolveGroups(session, input)
  // 叶子扫描读的是全表：被上限截断时「全库唯一」可能只是「前 10000 行里唯一」——
  // 此时取到的组可能是**错的组**（Codex recheck26 P1 实测），必须拒绝判定。
  if (groups.incomplete) {
    const f = incompleteCandidatesFailure('group', echoInput
      ? syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag)
      : syncRunCommandUnlocated())
    return { exit: usageFail(f.message, f.hint) }
  }
  if (groups.hits.length === 0) {
    const where = echoInput ? describeArgs([input]) : '（不回显输入值）'
    return { exit: usageFail(`${flag}：${where} 在本地库里找不到对应组`,
      echoInput
        ? '组名用完整 `/` 路径（如 上级/下级）；先 `' + syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag) + '` 同步。'
          + '用 `' + syncStatusCommand(loc) + '` 看水位'
        : '组名用完整 `/` 路径（如 上级/下级）；先 `' + syncRunCommandUnlocated() + '` 同步（把本次用到的 --db/--profile/--backend 一并带上）。'
          + '用 `' + syncStatusCommandUnlocated() + '`（同样带上）看水位') }
  }
  if (groups.hits.length > 1) {
    return { exit: fail({
      code: 'ambiguous', kind: 'ambiguous', retryable: false,
      message: `${flag}：${echoInput ? describeArgs([input]) : '（不回显输入值）'} 匹配到 ${groups.hits.length} 个组（裸叶子名可能跨父节点撞名）`,
      hint: '把候选的完整路径交给人类选定 —— 不要自行选择；选定后改用数字 id 或完整路径',
      candidates: groups.hits.map((g) => ({ entity: 'group', id: g.ref.id, name: g.ref.name })),
    }) }
  }
  const g = groups.hits[0]!
  const rawGroupId = String(g.ref.id)
  let groupId: number
  try {
    // 与 staff 分支同一判据（唯一实现点）：原始字符串过 parsePositiveInt。
    groupId = parsePositiveInt(rawGroupId, 'staff_groups.id')
  } catch {
    return { exit: fail({
      code: 'internal', kind: 'internal', retryable: false,
      message: `本地库 staff_groups.id 形态异常：${describeArgs([rawGroupId])} 不是正安全整数。`
        + '直接 Number() 会静默舍入，本命令拒绝用舍入后的 id 发请求',
      hint: echoInput
        ? '先用 `' + syncRunCommand(dbPath, ctx.profileFlag, ctx.backendFlag) + '` 重新同步该表，'
          + '或改用数字 id 直接传参'
        : '先用 `' + syncRunCommandUnlocated() + '` 重新同步该表（把本次用到的 --db/--profile/--backend 一并带上），'
          + '或改用数字 id 直接传参',
    }) }
  }
  return { id: groupId, resolved: { entity: 'group', input, id: g.ref.id,
    matched_by: [g.leaf ? 'name-leaf' : 'name'],
    ...(ctx.stamp !== undefined ? { synchronized_at: ctx.stamp } : {}) } }
}
