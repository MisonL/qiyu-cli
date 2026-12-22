// src/store/config.ts
//
// store 配置解析（命令行 > 环境变量 > 配置文件 > 内置默认，spec §3.2）。
//
// ⚠️ **G1 起「配置文件」这层载体抽到了 `core/config.ts`**：auth/api 需要读写同一份
// 文件，而它们按分层红线不得 import `store/`。本文件保留全部 store 语义
// （backend 枚举、路径展开、行为参数上界），配置文件的读取/键校验/权限检查
// 一律委托 core 层 —— 这样 auth 与 store 看到的「未知键」「JSON 畸形」「权限过宽」
// 是同一句话，不会出现两套口径。

import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import type { BackendName, StoreConfig } from './types.js'
import { configPathFor, loadConfigFile, checkPermissions, configHasCredentials, insecureConfigError, nonEmptyValue, resolveProfileName } from '../core/config.js'
import type { LoadedConfig, ProfileBlock } from '../core/config.js'
import { isMysqlUri, isPostgresUri } from '../core/db-uri.js'
import { stderrDiagnostic } from '../core/stderr-notice.js'

export interface StoreEnv { QIYU_DB_PATH?: string; QIYU_STORE_BACKEND?: string; QIYU_PROFILE?: string }
export interface StoreFlags { db?: string; backend?: string; profile?: string }
export interface ResolveOpts {
  flags?: StoreFlags; env?: StoreEnv; home?: string; configPath?: string
  /**
   * 已读入的配置文件（**与凭证同一次读取**的配对载体；CodeRabbit recheck26 major）。
   * 给了它就不再读文件 —— 库路径与凭证因此出自同一份修订（默认档位在两次读之间被
   * 改写时，不会出现「A 的库 + B 的凭证」）。
   */
  loaded?: LoadedConfig
}

export const DEFAULTS = {
  relPath: join('.qiyu', 'duckdb', 'qiyu.duckdb'),
  backend: 'duckdb' as BackendName,
  readOnlyRetryMs: 30000,
  batchSize: 1000,
  /** C2-core：SQLite 后端写者等锁的默认上限（毫秒）。仅 sqlite 后端消费。 */
  busyTimeoutMs: 5000,
} as const

/** 后端取值闭集（C2-core）。未知值在 resolveStoreConfig 里点名来源层拒绝。 */
export const BACKEND_NAMES: readonly BackendName[] = ['duckdb', 'sqlite', 'postgres', 'mysql']

/**
 * 按后端取内置默认库路径 —— **唯一渲染点**（C2-core D3）。
 * 三层配置都没给 path 时用；任何需要展示「默认路径长什么样」的文案必须经这里，
 * 不许各自写死 `.qiyu/duckdb/…`（同一句话两种后缀是下一个漂移种子）。
 */
export function defaultRelPath(backend: BackendName): string {
  return backend === 'sqlite'
    ? join('.qiyu', 'sqlite', 'qiyu.sqlite')
    : DEFAULTS.relPath
}

// store 块内的已知键 —— 未知键 fail-closed（spec §3.3）。
// ⚠️ options（D-T13）：配置面的「透传不校验内容」键——StoreConfig.options 的落点。
// config 层只保证它是对象、原样透传（消费方如 sync run 的 knowledgeRobotIds 自行
// 校验内容）；列进已知集让未知键检查放行。
const KNOWN_STORE = new Set(['backend', 'path', 'readOnlyRetryMs', 'batchSize', 'options'])

function assertKnownKeys(obj: Record<string, unknown>, known: Set<string>, prefix: string): void {
  for (const k of Object.keys(obj)) {
    if (!known.has(k)) throw new Error(`配置文件未知键：${prefix}${k}`)
  }
}

function expandHome(p: string, home: string): string {
  return p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p
}

/**
 * 取「命令行 > 环境变量 > 配置文件 > 内置默认」的某一层，**同时返回来源**（spec §3.2）。
 *
 * 为什么要来源：报错得说清是哪一层坏的（见下面的空白守卫）。
 * ⚠️ 环境变量层的空串已由 `nonEmptyValue`（core/config.ts，全仓唯一实现）归一成
 * undefined —— 传进来的 `env.QIYU_*` 必须先过它，否则 `''` 会遮蔽配置文件里的真值。
 */
function pickLayer(
  layers: ReadonlyArray<{ source: string; value: string | undefined }>,
  fallback: string,
): { value: string; source: string } {
  for (const l of layers) if (l.value !== undefined) return { value: l.value, source: l.source }
  return { value: fallback, source: '内置默认' }
}

function assertPositiveInt(v: unknown, key: string, max?: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
    throw new Error(`配置文件 ${key} 必须是正整数，实际为 ${JSON.stringify(v)}`)
  }
  // ⚠️ 上界守卫（R 组 R4）：readOnlyRetryMs=1e15 会让 status 撞锁时挂起 ~31 年
  //（assertPositiveInt 放行 1e15）—— 挂起级 DoS。超上界 → usage 拒绝点名键路径。
  if (max !== undefined && v > max) {
    throw new Error(`配置文件 ${key} 不得超过 ${max}，实际为 ${JSON.stringify(v)}`)
  }
  return v
}

/**
 * 当前进程的三元环境变量（架构审查 M-3）。
 *
 * 此前 6 个调用点各自手写 `{ QIYU_DB_PATH: process.env.QIYU_DB_PATH, … }` ——
 * `resolveStoreConfig` 对缺省 env 是**静默忽略**（`opts.env ?? {}`），所以加第 4 个
 * 环境变量时漏改任何一处，那条命令就会静默用默认库、与同族命令分叉。
 * 调用方应传 `env: currentStoreEnv()`；需要注入的测试自己传对象。
 */
export function currentStoreEnv(): StoreEnv {
  return {
    QIYU_DB_PATH: process.env.QIYU_DB_PATH,
    QIYU_STORE_BACKEND: process.env.QIYU_STORE_BACKEND,
    QIYU_PROFILE: process.env.QIYU_PROFILE,
  }
}

/** 库路径的来源层（见 `resolveStoreConfig().pathSource`）。 */
export type PathSource = '--db' | 'QIYU_DB_PATH' | 'config' | 'default'

/** `pickLayer` 的来源文案 → 闭集枚举（`path.source` 的三种非 flag/env 值都归入 config/default）。 */
function pathSourceOf(layer: string): PathSource {
  return layer === '--db' ? '--db'
    : layer === 'QIYU_DB_PATH' ? 'QIYU_DB_PATH'
    : layer === '内置默认' ? 'default'
    : 'config'
}

/**
 * 解析 store 配置：命令行 > 环境变量 > 配置文件 > 内置默认（spec §3.2）。
 * ⚠️ 只读不写；写入走 `auth login`（`commands/auth.ts` → `core/config.ts`）。
 */
export function resolveStoreConfig(opts: ResolveOpts = {}): {
  config: StoreConfig; configPath: string; configExists: boolean
  /**
   * 本次解析**实际使用**的那份配置文件内容（库与凭证的**配对载体**）。
   *
   * ⚠️ 为什么导出它（CodeRabbit recheck26 major 的推广）：库路径与凭证若各读一次
   * 配置文件，两次读之间配置被改写（`auth login` 是原子 rename 换入）就会**配错对** ——
   * 库取自修订 A（defaultProfile=A）、凭证取自修订 B（defaultProfile=B）→ 用 B 租户的
   * 凭证往 A 的库里写。调用方把本字段交给凭证侧（`resolveCredentialsUsingFile` 的
   * `loaded`），两侧就出自同一份修订。
   *
   * ⚠️ 本字段是**本次实际读到的那份**（`opts.loaded` 给了就用它，没给就是这里读的
   * 那次）—— 调用方不需要知道自己有没有传 `loaded`，拿到的永远是库路径的依据。
   */
  loaded: LoadedConfig
  /**
   * 本次**有显式来源**的档名（`--profile` / `QIYU_PROFILE` / 配置文件 `defaultProfile`）；
   * 无人点名（走内置 `default`）时为 undefined。2026-10-30 新增：恢复命令 hint 必须
   * 回显它 —— `--db` 只固定库文件，而 `sync run` 还从**解析出的档**读
   * `store.options.knowledgeRobotIds` 与 `profiles.<name>.robots`（robotId 注入面），
   * 不带档名的恢复命令会静默用错 robot 集合（真库实测：带 `--profile alpha` 解析出
   * `[1000001]`，不带则空）。
   * ⚠️ 内置 default **不导出**：显式 `--profile default` 会触发下方「点名档必须存在」
   * 守卫，在 profiles 非空且无 default 档时反而让恢复命令失败。
   */
  profileFlag?: string
  /**
   * 本次**有显式来源**的后端（`--backend` / `QIYU_STORE_BACKEND`）；来自配置文件或
   * 内置默认时为 undefined（C2-core，Codex 2026-12-01 评审 major）。
   *
   * 为什么恢复命令 hint 必须回显它：`--backend sqlite` 时 hint 写 `qiyu store init --db …`，
   * 逐字执行会按配置默认（duckdb）**建出错误格式的库** —— 用户照做后拿到一个能建但
   * 后端不对的库，原命令仍失败。
   * 为什么**只导出显式来源**：配置文件/内置默认派生的后端，不带 `--backend` 的恢复命令
   * 会**重新解析同一份配置**得到同一结果；把配置派生值钉进 hint 反而会让 hint 在
   * 配置变更后失真（同 `storeArgsFor` 对 env 派生才固化的口径）。
   */
  backendFlag?: string
  /**
   * 本次库路径的**来源层**（C2 归属披露用，设计稿 §3）：`'--db'` / `'QIYU_DB_PATH'` /
   * `'config'`（配置文件 `profiles.<档>.store.path`）/ `'default'`（内置默认——多档共享，
   * 任何一档都能写到同一文件）。凭证与库的「同档」关系无法从档名证明，读族据此决定
   * 是否披露归属不可确认；**不要**用比较路径字符串的方式在外部重新推导来源 ——
   * 那是同一判据的第二个实现点。
   *
   * ⚠️ `'config'` 只证明**本档指向了该路径**，不证明独占：两个档显式配置同一个
   * `store.path` 时双方都得到 `'config'`，而快照可能由另一租户同步（2026-12-15
   * 评审核实）。触发式披露判不出这种共享，读族的 `resolved` 图例因此**恒含**
   * 「不承诺与本次请求同租户」句（ticket-read/session 共用同一导出）。
   */
  pathSource: PathSource
} {
  const home = opts.home ?? homedir()
  const configPath = opts.configPath ?? configPathFor(home)
  const env = opts.env ?? {}
  const flags = opts.flags ?? {}

  // ⚠️ 读文件与结构解析都在 core 层 —— 「未知键 / JSON 畸形 / 形态不对」的文案
  // 与 auth/api 看到的是同一份，不会出现两套口径。
  const loaded = opts.loaded ?? loadConfigFile(configPath)
  const { file, exists: configExists } = loaded

  if (configExists) {
    // ⚠️ 权限检查（spec §3.4）：文件权限过宽 → 警告；**含凭证时升级为拒绝**（G1）。
    const perm = checkPermissions(configPath, {
      hasCredentials: configHasCredentials(file),
      onWarn: (m) => stderrDiagnostic(m),
    })
    if (!perm.ok) {
      // ⚠️ 必须抛**带 kind** 的错误（2026-10-26 实测修）：这里此前抛普通 Error，而各命令
      // catch 一律 `usageFail(...)` —— 于是「配置含凭证且权限过宽」在 store/db/query/stats/
      // sync 上被降级成退出码 2 + `kind: usage`（"改参数重来"）且 hint 丢失，只有
      // auth/api 那条路径如实给出退出码 1 + `kind: config_insecure`。同一个危险状态两种
      // 行为，Agent 会去改参数而真正的动作是 chmod。统一由 core 的构造点产出。
      throw insecureConfigError(configPath, perm.reason, undefined, process.platform,
        perm.aclProblem === undefined ? undefined : { problem: perm.aclProblem, selfSid: perm.selfSid })
    }
  }

  const profiles = file.profiles as Record<string, ProfileBlock>
  for (const [name, prof] of Object.entries(profiles)) {
    const store = prof.store
    if (store === undefined) continue
    // store 块的**语义**校验仍在本层（core 只管「是对象、键已知」的通用形态）。
    assertKnownKeys(store, KNOWN_STORE, `profiles.${name}.store.`)
    // options：透传不校验内容（D-T13），但形态必须是对象（数组/标量显式拒绝）。
    if (store.options !== undefined &&
        (store.options === null || typeof store.options !== 'object' || Array.isArray(store.options))) {
      throw new Error(`配置文件 profiles.${name}.store.options 必须是对象`)
    }
  }

  // ⚠️ 点名的 profile 必须存在（2026-10-27 实测修）：此前 `profiles[profileName] ?? {}`
  // 把「profile 拼错」和「profile 存在但没配 store」合并成同一个静默回落 ——
  // `--profile prodd`（少一个字母）会读到**默认库**并返回 `ok:true` 与其中的数据，
  // Agent 看不出自己读错了库；`store init --profile prodd` 还会在默认路径上创建
  // 一个用户从未配置的库。与全仓「未知名字必须拒绝并给候选」一致（未知表/未知任务/
  // 未知接口 id/未知后端/未知配置键），也与 §3.3「拼错的配置键静默无效等于让用户
  // 以为设置生效了」同一条理由。
  //
  // 边界（刻意保留的回落）：
  //   · 配置文件不存在 → `loadConfigFile` 给出空 file，`profiles` 为空，
  //     下面的 `available.length > 0` 直接放行（首次运行）—— 所以不需要再判
  //     `configExists`（实测删掉该条件全绿：它与长度判据完全冗余，留着是死条件）；
  //   · 配置文件存在但 `profiles` 为空 → 同上（空配置没有可选项）；
  //   · profile 存在但缺 store 块 → 走默认（tests/store/config.test.ts 钉着）；
  //   · 未点名任何 profile（连 defaultProfile 都没有）→ 用内置 `default`，不查。
  // ⚠️ 空串口径与 auth 侧逐字一致：`--profile ''` 是 usage 错误（`auth login` 的
  // normalizeProfile 同样报「--profile 不能为空」）；`QIYU_PROFILE=`（变量未设的
  // 典型形态）与 `defaultProfile: ''` 当未设置 —— 档名解析走 core 的
  // `resolveProfileName`（唯一实现），凭证侧与 store 侧不得对同一份配置给出两种解读。
  if (flags.profile !== undefined && flags.profile.trim() === '') {
    throw new Error('--profile 不能为空')
  }
  const namedProfile = resolveProfileName({
    flag: flags.profile, envProfile: env.QIYU_PROFILE, defaultProfile: file.defaultProfile,
  })
  const profileName = namedProfile.name
  if (namedProfile.source !== undefined) {
    const available = Object.keys(profiles)
    // ⚠️ own-property 判据（2026-10-27，CodeRabbit）：`profiles[x] === undefined` 会被
    // 原型链绕过 —— `--profile constructor` / `toString` 命中 `Object.prototype` 上的
    // 继承属性，守卫放行后回落默认库。parseConfig 已改用 null 原型对象，这里是第二道锁
    // （resolveStoreConfig 的 profiles 只来自 parseConfig，但判据本身不该依赖来源）。
    if (available.length > 0 && !Object.hasOwn(profiles, profileName)) {
      throw new Error(
        `配置文件里没有 profile ${JSON.stringify(profileName)}（来自 ${namedProfile.source}；` +
        `现有：${available.join('、')}）—— 检查拼写，或先在配置文件里加上这个 profile`,
      )
    }
  }
  const prof = Object.hasOwn(profiles, profileName) ? profiles[profileName] : {}
  const storeBlock = (prof.store ?? {}) as Record<string, unknown>

  // backend 的类型守卫与 path 同款（此前只有 path 有）：配置写 123 / {} 时，
  // `未知后端：[object Object]。目前仅支持 duckdb` 既不点名键路径、也读不出坏了什么。
  if (storeBlock.backend !== undefined && typeof storeBlock.backend !== 'string') {
    throw new Error(`配置文件 profiles.${profileName}.store.backend 必须是字符串`)
  }
  const backend = pickLayer([
    { source: '--backend', value: flags.backend },
    { source: 'QIYU_STORE_BACKEND', value: nonEmptyValue(env.QIYU_STORE_BACKEND) },
    { source: `配置文件 profiles.${profileName}.store.backend`, value: storeBlock.backend as string | undefined },
  ], DEFAULTS.backend)
  const rawBackend = backend.value
  if (!BACKEND_NAMES.includes(rawBackend as BackendName)) {
    // ⚠️ C2-core：闭集有两个成员后，文案必须列出全部合法取值 —— Agent 据错误文本是
    // 唯一能改对参数的线索；只说「仅支持 duckdb」会把 sqlite 用户引向错误方向。
    throw new Error(`未知后端：${JSON.stringify(rawBackend)}（来自 ${backend.source}）。`
      + `合法取值：${BACKEND_NAMES.join('、')}`)
  }
  // ⚠️ path 类型守卫（K 组 M1）：配置写数字/对象时，expandHome 会对非字符串调
  // startsWith 抛裸英文 TypeError，且不点名键路径 —— 违反 fail-closed 点名键路径约定。
  if (storeBlock.path !== undefined && typeof storeBlock.path !== 'string') {
    throw new Error(`配置文件 profiles.${profileName}.store.path 必须是字符串`)
  }
  const path = pickLayer([
    { source: '--db', value: flags.db },
    { source: 'QIYU_DB_PATH', value: nonEmptyValue(env.QIYU_DB_PATH) },
    { source: `配置文件 profiles.${profileName}.store.path`, value: storeBlock.path as string | undefined },
  ], defaultRelPath(rawBackend as BackendName))
  const rawPath = path.value
  // ⚠️ 空串守卫（K 组 M4）：空白值会穿过所有前置检查直达 DuckDB，产出难懂的底层错误。
  // 空串不是合法路径，usage 拒绝。
  // ⚠️ 文案点名**真正给了空白值的那一层**（2026-10-29 实测修）：此前写死
  // 「--db / QIYU_DB_PATH / store.path 均为空」—— 而实测 store.path 明明配了值，
  // 是被 `QIYU_DB_PATH=` 遮蔽的（报错把三层一起指控，Agent 会去改没坏的那层）。
  // ⚠️ 环境变量的**空串**到不了这里（`nonEmptyValue` 已视为未设置）；能到这里的是
  // 显式 flag 的空白值、空白串环境变量（`'   '`）、以及配置文件里的空白 path。
  if (rawPath.trim() === '') {
    throw new Error(`数据库路径不能为空：${path.source} 给了空白值 ${JSON.stringify(rawPath)}。`
      + '空串不是合法路径 —— 想回落到下一层：别传这个 flag / unset 这个变量 / 删掉这个配置键')
  }
  const readOnlyRetryMs = storeBlock.readOnlyRetryMs === undefined
    ? DEFAULTS.readOnlyRetryMs
    : assertPositiveInt(storeBlock.readOnlyRetryMs, `profiles.${profileName}.store.readOnlyRetryMs`, 300_000)
  const batchSize = storeBlock.batchSize === undefined
    ? DEFAULTS.batchSize
    : assertPositiveInt(storeBlock.batchSize, `profiles.${profileName}.store.batchSize`, 100_000)
  // C2-core（D2/D10）：SQLite 写者等锁上限 —— options 里本段唯一被消费的键。
  // ⚠️ 只在 sqlite 后端校验：options 的其余键维持 D-T13 透传不校验（knowledgeRobotIds
  // 等共享键就在其中），把「透传」改成「按键校验」会破坏既有契约。
  if (rawBackend === 'sqlite' && storeBlock.options !== undefined) {
    const opts = storeBlock.options as Record<string, unknown>
    const raw = opts.busyTimeoutMs
    if (raw !== undefined &&
        (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 600_000)) {
      throw new Error(`配置文件 profiles.${profileName}.store.options.busyTimeoutMs `
        + `必须是 1–600000 的整数，实际为 ${JSON.stringify(raw)}`)
    }
  }

  // C2-pg（D2）：非文件后端的 path 是**连接串**，不做 expandHome/join/绝对化
  //（实测 join(home, 'postgres://…') 会拼成一个不存在的文件路径）。必须显式提供且
  // 以 postgres:// / postgresql:// 开头；不给 path（落到内置默认）直接拒绝。
  if (rawBackend === 'postgres') {
    if (path.source === '内置默认') {
      throw new Error('postgres 后端必须提供连接串：--db / QIYU_DB_PATH / 配置文件 store.path 三选一'
        + '（形如 postgres://user:password@host:5432/dbname）')
    }
    if (!isPostgresUri(rawPath)) {
      throw new Error(`postgres 后端的连接串必须以 postgres:// 或 postgresql:// 开头（来自 ${path.source}）；`
        + '不接受文件路径与 key=value 形态（密码脱敏只覆盖 URI）')
    }
  }
  // C2-mysql D2：mysql 与 postgres 同一模型（连接串承载，不做文件路径处理）。
  if (rawBackend === 'mysql') {
    if (path.source === '内置默认') {
      throw new Error('mysql 后端必须提供连接串：--db / QIYU_DB_PATH / 配置文件 store.path 三选一'
        + '（形如 mysql://user:password@host:3306/dbname）')
    }
    if (!isMysqlUri(rawPath)) {
      throw new Error(`mysql 后端的连接串必须以 mysql:// 开头（来自 ${path.source}）；`
        + '不接受文件路径与 key=value 形态（密码脱敏只覆盖 URI）')
    }
  }
  // ⚠️ 逆守卫（2026-12-04 独立评审 P1，实测复现）：URI 只有在 postgres 后端下才是
  // 连接串。漏带 `--backend postgres`（或配置默认 duckdb）时，旧行为把 URI 当相对
  // 路径拼到 home 下（expandHome/join），前缀不再是 `postgres://` —— 后续所有脱敏
  // （redactConnString）与「非文件」判据（isPostgresUri）全部失配：`store init` 会
  // 建出目录名含明文密码的目录，`path` 与缺库 message 原样回显密码，并在错误后端上
  // 建出一个空库。这里在唯一解析点拒绝，一处修全命令。
  // 判据用 trim 后的值：`--db ' postgres://u:p@h/d'` 的前导空白会让 `^postgres://`
  // 失配、绕过守卫，随后被 join 成 `$HOME/ postgres:/u:p@h/d`（目录名含明文口令）——
  // 复审 P3-2 实测。路径本身不 trim，语义不改，只是拒绝判据不再被空白绕过。
  if (rawBackend !== 'postgres' && isPostgresUri(rawPath.trim())) {
    throw new Error(`数据库路径是 PostgreSQL 连接串（来自 ${path.source}），但当前后端是 ${rawBackend}。`
      + '连接串不是文件路径：请加 --backend postgres（或设 QIYU_STORE_BACKEND=postgres）；'
      + '若确实要用文件后端，请换普通文件路径')
  }
  // C2-mysql D2 逆守卫：mysql 连接串出现在非 mysql 后端，同样在解析点拒绝。
  if (rawBackend !== 'mysql' && isMysqlUri(rawPath.trim())) {
    throw new Error(`数据库路径是 MySQL 连接串（来自 ${path.source}），但当前后端是 ${rawBackend}。`
      + '连接串不是文件路径：请加 --backend mysql（或设 QIYU_STORE_BACKEND=mysql）；'
      + '若确实要用文件后端，请换普通文件路径')
  }

  // 相对路径（内置默认 relPath）按 home 解析；~ 前缀展开为 home（M-6）
  // ⚠️ 刻意不按 cwd 解析（2026-11-07 审查）：`--db` 的值会被固化进**调度条目**
  //（sync install），而调度任务的 cwd 不一定是安装时的 cwd；相对 HOME 是唯一在
  // 交互与调度两侧稳定一致的基准。代价是与其他命令「相对路径按 cwd」的直觉相反 ——
  // 所以各命令的 --help 必须写明这一点（`DB_PATH_FLAG_HELP`），否则 Agent 会以为
  // `--db data/q.db` 指向当前目录，实际建到了 ~/data/q.db。
  const expanded = expandHome(rawPath, home)
  const finalPath = rawBackend === 'postgres' || rawBackend === 'mysql'
    ? rawPath
    : isAbsolute(expanded) ? expanded : join(home, expanded)

  return {
    config: {
      backend: rawBackend as BackendName, path: finalPath, readOnlyRetryMs, batchSize,
      // options 透传不校验内容（D-T13）：消费方（sync run 的 knowledgeRobotIds 等）自校验。
      ...(storeBlock.options !== undefined
        ? { options: storeBlock.options as Record<string, unknown> }
        : {}),
      // 显式来源旗标随 config 走（与顶层同值，唯一填充点）：存储层的恢复命令 hint 需要
      // 它们（Claude recheck28 P3-2）—— 四个 openStore 调用点都把本函数的 config 交给
      // store 实现，这里填一次全链路可见，不必在每个调用点各自拼一遍。
      ...(backend.source === '--backend' || backend.source === 'QIYU_STORE_BACKEND'
        ? { backendFlag: rawBackend as string }
        : {}),
      ...(namedProfile.source !== undefined ? { profileFlag: profileName } : {}),
    },
    configPath,
    configExists,
    // ⚠️ 本次实际读到的那份（见返回类型上的说明）：库路径与凭证必须出自同一份修订。
    loaded,
    pathSource: pathSourceOf(path.source),
    ...(backend.source === '--backend' || backend.source === 'QIYU_STORE_BACKEND'
      ? { backendFlag: rawBackend as string }
      : {}),
    ...(namedProfile.source !== undefined ? { profileFlag: profileName } : {}),
  }
}
