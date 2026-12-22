
export const EXIT = {
  OK: 0,            // 成功
  BUSINESS: 1,      // 业务错误
  USAGE: 2,         // 用法错误
  NETWORK: 3,       // 网络错误
  NEEDS_CONFIRM: 4, // 需要 --yes
} as const

/** 调用方传进来的形态：驼峰，因为这是 TypeScript 侧的内部约定。 */
export interface ErrorInput {
  code: string
  kind: string
  retryable: boolean
  message: string
  hint?: string
  retryAfter?: { seconds: number; source: 'observed' | 'doc' | 'local' | 'header' | 'fallback' }
  /**
   * 限流错误附加的「改用本地查询」策略（G1 已实现）：仅当接口在同步任务里有本地表映射、
   * 且配置指向的库文件存在时由 `commands/api.ts` 填入（危险接口不给）。
   * ⚠️ 只表示「有表可查」，不承诺表存在/非空/覆盖调用方的窗口 —— 边界写在 hint 里。
   */
  retryStrategy?: string
  /** 同上的落点命令（`qiyu query --table <表>`）。未命中映射 / 库文件不存在时不输出该键。 */
  fallback?: string
  /**
   * 设为 true 即请求"这是危险操作"。**它同时决定三件事**，调用方只需给这一个字段：
   * 出参的 `confirm_required`、`confirm_arg`（硬编码 `--yes`）、`risk`（硬编码 `irreversible`）
   * 全部由 `fail()` 补齐。调用方**不需要也不应该**传 `confirmArg` / `risk` ——
   * 这两个值没有第二种可能，让调用方传只会多出两个可以被传错的地方。
   */
  confirmRequired?: true
  /** 被拦下的接口 id。缺省时空串 —— 但 `needs_confirmation` 下传空串是无意义的，
   *  门禁路径（任务 11）保证一定给值。 */
  target?: string
  /**
   * `api call` 专用：这次调用涉及**响应信封从未实测**的接口（注册表 `verified:false`）。
   * 成功路径与错误路径**都**要带（Codex 2026-11-13 P2：只在 `ok()` 里给出声明、
   * 错误分支却沉默，而图例明说「错误分类也只有文档依据」，自相矛盾）。
   * 其余命令永远不传。
   */
  unverifiedEndpoint?: { id: string; verified: boolean }
  /**
   * 名称解析的歧义候选（`kind: 'ambiguous'` 专用，设计稿 §9.4）。每条是一个**完整**的
   * 候选对象（`resolve` 命令构造：staff 含 id/username/realname/nickname/status/groups，
   * group 含 id/name）。给了 `candidates` 就等于声明「这个名字对应多个对象，我不替你选」——
   * 收件方原样交给人类，绝不自行取第一条。
   * ⚠️ 候选里的字符串是**库内数据**（人名/组名可由外部同步写入），出口统一净化。
   */
  candidates?: readonly unknown[]
  /**
   * 写族（`ticket`）确认门禁专用：未给 `--yes` 时**将要发送**的请求体（鉴权参数除外）。
   * 配套 `confirmRequired`：先看到完整请求体、再由人类决定是否确认 —— 构造了 body 却
   * 不发请求。与 `candidates` 同样含外部字节（comment 原文/附件 JSON），出口统一净化。
   */
  preview?: unknown
  /**
   * 写族确认门禁专用：本次写操作选中的凭证档位（仅当显式给了 `--profile`）。
   * 同一数字 id 的写命令在 beta/prod 两档下 preview 与 target 完全相同、只有凭证不同——
   * 不披露档位时，人类确认的是一个「看不出租户」的操作（2026-12-10 双路评审）。
   * 未给 `--profile` 时不出现：租户由 QIYU_PROFILE/默认档/环境凭证决定。
   */
  profile?: string
  /**
   * 写族（`ticket`/`kb`）确认与发送路径的写前快照（`kb` 族专用，2026-12-15 spec §4.4）：
   * 将被修改对象的 `getDetail` 原样载荷。走 `sanitizeDeep` 出口（键+值）。
   */
  snapshot?: unknown
  /** `edit`/`edit-nosim` 的点名字段旧→新（spec §5.4）。走 `sanitizeDeep`。 */
  changes?: unknown
  /** `delete` 的内容指纹（spec §5.7）。出口净化同文本字段。 */
  snapshotHash?: string
  /** 写前落盘的快照文件路径（spec §4.4）。出口净化同文本字段。 */
  snapshotFile?: string
  /**
   * 请求**可能已被服务端执行**（见 `QiyuError.mayHaveApplied`）：危险接口**请求已发出后**
   * 的可重试失败为 true（network 类四出口、rate_limit 类含 429 与业务限频码如 14009、
   * internal 的 14500 等 —— 判据是「危险且可重试」）。
   * 渲染为 `may_have_applied: true`，只有 true 才出现键。
   *
   * ⚠️ 它与 `retryable: true` **并存**是刻意的：`retryable` 说的是「这个错误本身可重试」，
   * `may_have_applied` 说的是「重试会再执行一次」。Agent 必须同时看两个字段——
   * 只看 `retryable` 就重发，是 2026-12-17 审计里最贵的那条路径（`kb add` 会产生重复条目）。
   */
  mayHaveApplied?: true
  /**
   * 名字解析的完整结果（`input` / `id` / `matched_by` / `synchronized_at`），写族确认门禁专用。
   * 与成功路径 `meta.resolved` 同形状（图例见 `ticketFieldNotes` 的 `resolved.*`）。
   * ⚠️ 人类批准的那一刻需要它：preview 里只有裸数字 id，看不出「这个 id 是谁、数据多旧」。
   * 含库内数据（人名等外部字节），出口走 `sanitizeDeep`。
   */
  resolved?: unknown
}

/** 真正写进 stdout 的形态：下划线命名。这是 Agent 契约的一部分，不可随意改名。 */
export interface ErrorPayload {
  code: string
  kind: string
  retryable: boolean
  message: string
  hint?: string
  retry_after?: { seconds: number; source: 'observed' | 'doc' | 'local' | 'header' | 'fallback' }
  retry_strategy?: string
  fallback?: string
  confirm_required?: true
  confirm_arg?: '--yes'
  risk?: 'irreversible'
  target?: string
  /** 错误信封：已定位接口时**显式给出** true/false（见 `ErrorInput.unverifiedEndpoint`）。 */
  unverified_endpoint?: boolean
  endpoint?: string
  /** 歧义候选（见 `ErrorInput.candidates`）。只在 `kind: 'ambiguous'` 的错误里出现。 */
  candidates?: unknown[]
  /** 将要发送的请求体（见 `ErrorInput.preview`）。只在写族 `needs_confirmation` 里出现。 */
  preview?: unknown
  /** 本次写操作选中的凭证档位（见 `ErrorInput.profile`）。只在显式给了 `--profile` 时出现。 */
  profile?: string
  /** 写前快照（见 `ErrorInput.snapshot`，kb 写族）。 */
  snapshot?: unknown
  /** 点名字段旧→新（见 `ErrorInput.changes`，kb edit/edit-nosim）。 */
  changes?: unknown
  /** 删除内容指纹（见 `ErrorInput.snapshotHash`，kb delete）。 */
  snapshot_hash?: string
  /** 写前快照文件路径（见 `ErrorInput.snapshotFile`）。 */
  snapshot_file?: string
  /** 请求可能已被服务端执行（见 `ErrorInput.mayHaveApplied`）；只有 true 才出现键。 */
  may_have_applied?: true
  /** 名字解析的完整结果（见 `ErrorInput.resolved`）。写族确认门禁专用。 */
  resolved?: unknown
}

/**
 * 输出是否缩进（`--pretty`，G1 交付）。
 *
 * ⚠️ **为什么是模块级开关 + 各命令自设，而不是在 `cli.ts` 统一检测**：
 * ① `--pretty` 的**值位语义**必须由各命令自己的解析器裁决 —— `--body --pretty`
 *    里的 `--pretty` 是 body 的值（`api call` 实测报「不是合法 JSON」），
 *    cli.ts 在分派前扫描 argv 会把它误当成开关；
 * ② 命令模块的测试直接调用 `xxxCommand(argv)`（不经 cli.ts），入口层统一检测
 *    在那些测试里根本不会跑；
 * ③ 各命令原有的「未知/位置参数 → help → --pretty」次序必须逐字保留 ——
 *    设置点就放在**原先拒绝 `--pretty` 的同一位置**，次序天然不变。
 *
 * 生命周期：每条命令入口在函数开头 `setPretty(false)` 重置（同一进程内
 * `run()` 会被测试反复调用，不重置会让上一条命令的开关泄漏到下一条）。
 * 进程级只有一次真实设置点：命令在「命令行已证明合法」之后调用 `setPretty(true)`。
 */
let prettyOutput = false

/** 设置输出是否缩进。命令入口以 `false` 重置，原拒绝点以 `true` 打开。 */
export function setPretty(on: boolean): void {
  prettyOutput = on
}

/**
 * C1 控制字符（U+007F–U+009F）在 JSON 文本里的等值转义 —— 全 CLI stdout 的唯一防线。
 *
 * `JSON.stringify` 只转义 U+0000–U+001F，**不**转义 U+007F–U+009F（C1）：其中
 * U+009B（CSI）、U+009D（OSC）是 8 位终端控制序列引导符，原样落到 stdout 就是终端
 * 注入面。`fail()` 的文本字段（message/hint/code/target/snapshot…）在 `fail()` 内已
 * 经 `sanitizeMessage` 换成 `·`；但 `ok()` 的 `data` 是**外部数据**（库内值/服务端
 * 载荷），就地替换 `·` 会改写数据的值（连 `api call` 透传都受损）—— Codex recheck22 P2
 * 实测：`resolve` 成功输出把库里的 `u\u009b31m` 原样带出 stdout（`c2 9b 33 31 6d`），
 * 而同一数据走歧义错误路径却已被净化成 `·31m`，同一命令两种行为。
 * 修法：在**唯一的 JSON 输出口**把 C1 转义成 `\uXXXX`（等值编码 —— JSON 解析器读回
 * 同一字符串，stdout 字节里不再有原始 C1 控制字节）。这样「不**改** `ok()` 全局行为
 * （不重写 data 的值，kb 写族文档承诺的 `·` 占位契约只留在 meta.snapshot）」与
 * 「所有命令（成功+错误）统一闭合注入面」两者同时成立，不必逐命令复制净化。
 */
const C1_CONTROL = /[\u007f-\u009f]/g
function escapeC1(json: string): string {
  // 替换值用回调（不是字符串）：`$` 序列不会被 String.replace 当替换语法吃掉。
  return json.replace(C1_CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function write(obj: unknown): void {
  process.stdout.write(escapeC1(JSON.stringify(obj, null, prettyOutput ? 2 : undefined)) + '\n')
}

/**
 * 把一组参数渲染进错误消息，**保证空串与空白参数不会被渲染成"什么都没有"**。
 *
 * ⚠️ **为什么需要它**（2026-10-05 补，实测）：此前各处直接写
 * `` `${argv.join('、')}` ``，于是 `qiyu api list "$UNSET"`（shell 变量未设置，
 * 展开成空串）得到一句 **`未知参数：。`** —— 冒号后面什么都没有。Agent 收到的是
 * 一个**没有指名任何东西**的用法错误：它不知道该改哪个参数，因为消息里根本没有参数。
 * 而"用法错误"的全部价值就是告诉 Agent **改哪里**（退出码 2 的语义是"改参数重来"）。
 * 空白参数（`" "`、`"\t"`）同样渲染成不可见的字符，效果相同。
 *
 * 修法：空串与**纯空白**都写成 `'…'`（空串即 `''`）—— 引号让它们不再是"什么都没有"，
 * `未知参数：''。` / `未知参数：' '。` 至少指出"你传了一个空/空白参数"这个可操作的事实。
 * 其余参数原样（报错要能直接照抄进命令行）。
 *
 * ⚠️ **空白这条是 2026-10-08 才真正兑现的**：本注释从写下那天起就写着"空白参数同样"
 * 有问题，而实现只处理了空串 —— `qiyu api list " "` 报「未知参数： 。」，
 * 参数名不可见。注释承诺了、实现没做（变异表 ㊿ 实测：只回退空串分支，
 * 空白测试立即变红）。**"其余原样"不含纯空白** —— 纯空白没有"原样"可言，它原样就是不可见。
 */
export function describeArgs(args: readonly string[]): string {
  return args.map((a) => (a.trim() === '' ? `'${a}'` : a)).join('、')
}

/**
 * 渲染「恢复命令必须指向**本次使用的库**」的完整命令（唯一实现，2026-10-30）。
 *
 * 背景（真库实测）：hint 里写「请先运行：qiyu store init」时，若本次是用 `--db`/
 * `--profile`/环境变量选了非默认库，逐字执行会作用在**默认库**上：
 *   · `db describe tickets --db <空库>` → 照 hint 跑 `qiyu store init` → 建出
 *     `~/.qiyu/duckdb/qiyu.duckdb`，原命令再跑仍报同一句（死循环，实测）；
 *   · `sync install --db <未同步库>` → 照 hint 跑 `qiyu sync run` → 同步默认库，
 *     install 仍报 `sync_not_run`。
 * 修法：点名的命令一律带**本次解析出的绝对路径** `--db <path>`。为什么用解析后的
 * 路径而不是回显用户给的 flag：选择可能来自配置文件或环境变量（没有 flag 可回显），
 * 而 `--db` 的优先级高于两者 —— 解析后的路径在任何来源下都精确复现本次目标，
 * 且是绝对路径，换工作目录也成立。
 *
 * `syncRunCommand` 还要回显**档名**（CodeRabbit 2026-10-30 major）：`--db` 只固定库文件，
 * 而 `sync run` 还从**解析出的档**读 `store.options.knowledgeRobotIds` 与
 * `profiles.<name>.robots`（robotId 注入面）。实测：同一份 config 下带 `--profile alpha`
 * 解析出 `options={"knowledgeRobotIds":[1000001]}`、robots `["2000002"]`，不带则两者皆空 ——
 * 只回显 `--db` 的 hint 会让知识库任务用错 robot 集合。`store init` 不读 options/robots
 *（只跑迁移），故 `storeInitCommand` 不回显档名。
 *
 * ⚠️ 参数值经 `shellArg` 渲染（Python `shlex.quote` 同一安全集）：路径/档名含空白或
 * shell 元字符时用单引号包裹，否则裸渲染保持可读。**为什么必须引号**：hint 是给 Agent
 * 复制执行的命令 —— 未引号的 `--db /tmp/x; touch /tmp/marker; #` 粘进 shell 会真的
 * 执行 `touch`（CodeRabbit 2026-10-30 major）。
 * ⚠️ 引号方言按平台选择（CodeRabbit 2026-10-30 第二条 major，pwsh 实测复现注入）：
 * POSIX shell 里单引号内的 `'` 转义为 `'\''`；**PowerShell 的反斜杠不是转义符**，
 * 同一串会让引号提前闭合、后面的 `; touch …` 真的执行 —— win32 改用 PowerShell 方言
 *（`''` 转义内嵌单引号）。win32 的 hint 面向 PowerShell（Windows 现代默认 shell）；
 * cmd.exe 不识别单引号、`&` 在引号外仍会切命令，**不要把 win32 的 hint 原样粘进
 * cmd.exe**。这两个边界都如实记录，不假装一种引号能通吃所有 shell。
 */
export function storeInitCommand(path: string, profileFlag?: string, backendFlag?: string): string {
  // 档名随路径一起带出（口径同 syncRunCommand）：store init 也要落
  // profiles.<name>.robots / store.options，重建出的库才是同一组数据。
  // C2-pg：含密码的连接串**不回显任何形态**（`***` 会覆盖 PGPASSWORD 且认证必失败，
  // 逐字执行 hint 是死路）——命令里用占位符，替换契约见 README「PostgreSQL 权限建议」。
  return `qiyu store init --db ${shellArg(dbArgFor(path))}`
    + (profileFlag === undefined ? '' : ` --profile ${shellArg(profileFlag)}`)
    // ⚠️ 后端同样必须回显（Codex 2026-12-01 评审 major）：`--backend sqlite` 建的库，
    // 恢复命令省略后端会在配置默认（duckdb）上建出**错误格式**的新库。只接显式来源
    // （`resolveStoreConfig().backendFlag`）—— 配置派生的后端由恢复命令重新解析同一份
    // 配置得到，钉进 hint 反而会在配置变更后失真。
    + (backendFlag === undefined ? '' : ` --backend ${shellArg(backendFlag)}`)
}

/**
 * `qiyu sync run` 恢复命令，指向本次解析出的库与档（口径见 `storeInitCommand`）。
 * `profileFlag`：本次**有显式来源**的档名（flag / QIYU_PROFILE / defaultProfile，
 * 由 `resolveStoreConfig().profileFlag` 给出）；内置 default 不传 —— 显式
 * `--profile default` 会触发「点名档必须存在」守卫，在 profiles 非空且无 default 档时
 * 反而让恢复命令失败。
 */
export function syncRunCommand(path: string, profileFlag?: string, backendFlag?: string): string {
  return `qiyu sync run --db ${shellArg(dbArgFor(path))}`
    + (profileFlag === undefined ? '' : ` --profile ${shellArg(profileFlag)}`)
    // 后端与 storeInitCommand 同一条规则：不回显显式 `--backend` 会落到配置默认后端上。
    + (backendFlag === undefined ? '' : ` --backend ${shellArg(backendFlag)}`)
}

/**
 * 不带定位的恢复命令（**仅会话读族**）：该族承诺错误文本零取值回显，hint 里不能出现
 * `--db` 路径、档名或后端取值，只能给裸命令、由调用方文案要求把本次用到的
 * --db/--profile/--backend **原样再传**——裸命令在新进程里只按它自己的 argv + 环境与
 * 配置重解析：选择来自环境/配置时天然复现，来自本次 flag 时省略会落到默认库、
 * 同步/诊断错库（Codex 2026-12-15 复审；此前「沿用本次选择」的说法是错的）。其余调用点
 * 必须继续用 `syncRunCommand`/`syncStatusCommand`（复现本次选择；
 * `tests/store-hint-selection.test.ts` 的源码漂移守卫钉的就是「裸命令 = 读错库」这类事故）。
 */
export function syncRunCommandUnlocated(): string { return 'qiyu sync run' }

/** 见 `syncRunCommandUnlocated`：不带定位的 sync status。 */
export function syncStatusCommandUnlocated(): string { return 'qiyu sync status' }

/**
 * 存储定位（与 `StoreFlags` 同键名，命令层可直接透传）。
 *
 * ⚠️ 为什么所有只读诊断 hint 都要带上它（#45 边界 ②，2026-10-30）：hint 里写
 * 「用 `qiyu db tables` 查看可用表」时，若本次是用 `--db <自定义路径>` 跑的，逐字执行
 * 会去列**默认库**的表 —— 读错库与写错库同样误导：Agent 会据此断定「表真的不存在」。
 * `db` 常是**已解析出的绝对路径**（命令层 `opened.dbPath`）；前置闭集校验阶段
 * （尚未解析）传用户原始 flag 值，语义仍是「复现本次选择」。
 */
export interface StoreLocation {
  db?: string
  /**
   * 命令参数里的 `--db` 取值：普通路径/无密码连接串与 `db` 相同；**含密码的连接串**
   * 用占位符 `<连接串>`（`db` 仍是脱敏后的展示形态）。分离两者是因为展示可以写
   * `user:***@host/db`，而命令里写 `***` 会覆盖 PGPASSWORD、认证必失败（CodeRabbit
   * 2026-12-04 major）——密码不能回显，命令就必须是占位符 + 替换契约。
   */
  dbArg?: string
  profile?: string
  /**
   * 本次**有显式来源**的后端（`resolveStoreConfig().backendFlag`，配置派生不传）——
   * 恢复/诊断命令不带上它，在「配置默认 sqlite、本次显式 --backend duckdb」时会被
   * 重新解析成 sqlite，得到错误的库格式或能力闸门拒绝（Codex 2026-12-02 复审）。
   */
  backend?: string
}

/**
 * 从**尚未解析**的 `--db`/`--profile` 原始取值构造定位（前置闭集校验阶段的用法）。
 * 两者都没给 → `undefined`（渲染不带任何 flag，等价于默认解析）。
 */
export function storeLocationFromFlags(
  flags: { db?: string; profile?: string; backend?: string },
): StoreLocation | undefined {
  if (flags.db === undefined && flags.profile === undefined && flags.backend === undefined) return undefined
  const loc: StoreLocation = {}
  if (flags.db !== undefined) {
    const red = redactConnString(flags.db)
    loc.db = red
    // 与 storeLocationOf 同口径：含密码连接串在命令里用占位符，不写 *** 假密码。
    if (red !== flags.db) loc.dbArg = DB_ARG_PLACEHOLDER
  }
  if (flags.profile !== undefined) loc.profile = flags.profile
  // 显式 --backend 同样回显（Codex 2026-12-02 第二轮）：诊断命令不带它会在「配置默认
  // sqlite、本次显式 duckdb」时解析到错误后端。此阶段配置已解析成功，取值已校验。
  if (flags.backend !== undefined) loc.backend = flags.backend
  return loc
}

/** 已解析出的库路径/档名 → 定位（命令层 `opened` 的用法）。 */
export function storeLocationOf(db: string, profile?: string, backend?: string): StoreLocation & { db: string } {
  const red = redactConnString(db)
  return {
    // C2-pg：postgres 的「db」是连接串，密码不得出现在任何回显里（含 hint）。
    db: red,
    ...(red !== db ? { dbArg: DB_ARG_PLACEHOLDER } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(backend !== undefined ? { backend } : {}),
  }
}

/** 命令里含密码连接串的占位符（替换契约见 README「PostgreSQL 权限建议」）。 */
export const DB_ARG_PLACEHOLDER = '<连接串>'

/**
 * hint 里出现 `<连接串>` 时必须附带的替换契约（2026-12-04 独立评审 P2）。
 *
 * hint 是给 Agent **逐字执行**的动作：占位符不说明，Agent 可能真的执行
 * `--db '<连接串>'` —— 不带 backend 时会在 HOME 下建出一个垃圾库，带 backend 时
 * 得到「连接串必须以 postgres://（或 mysql://）开头」的用法错误。与 `SQL_ARG_REPLACE_NOTE`
 * 同一先例：凡是 hint 里放占位符，就必须把「整段替换」说出来。
 * ⚠️ 同时覆盖 PostgreSQL 与 MySQL（Codex recheck12 P2）：`redactConnString` 对
 * `postgres(ql)://` 与 `mysql://` 一视同仁，`storeLocationOf` / `storeLocationFromFlags`
 * 两种 scheme 都会产出 `dbArg` —— 只写 "PostgreSQL 连接串" 会把 MySQL 用户指向错误
 * 的 URI 形态。
 */
export const DB_ARG_REPLACE_NOTE =
  "`'<连接串>'` 要整段替换成你真实的数据库连接串（`postgres://` 或 `mysql://` 开头，含密码，按你的 shell 规则引号化），不要逐字执行"

/**
 * 诊断文本里的占位符统一补契约（唯一实现点）：hint / 各类 warning 共用。
 *
 * 载体枚举（按实现逐处核对，新增载体时同步这里）：
 *   · 错误 `error.hint`（fail()）
 *   · 成功 `meta.warnings`、`meta.warning`、`meta.mask_warnings`（ok()，仅字符串条目）
 *   · `sync verify` 的 `data.tasks[].drift[].detail`（sync.ts 三个构造点显式调用）
 *
 * ⚠️ 不扫 `data.rows`：那里也可能出现同样的字面量（数据库内容），整份替换会篡改
 * 查询结果。`fail()` 里对 hint 的调用与 ok()/sync 的调用共用本函数，幂等。
 */
export function withDbArgContract(hint: string): string {
  if (!hint.includes(DB_ARG_PLACEHOLDER) || hint.includes(DB_ARG_REPLACE_NOTE)) return hint
  return hint + '（' + DB_ARG_REPLACE_NOTE + '）'
}

/** 「换一个 --db 重建」类 hint 里命令使用的路径占位符（当前库不能指回去）。 */
export const REBUILD_DB_ARG_PLACEHOLDER = '<新路径>'
/** 同上，服务端库（postgres / mysql）用的新库连接串占位符（口径同 `missingTableCauses`）。 */
export const REBUILD_CONN_PLACEHOLDER = '<新连接串>'

/**
 * 显式来源的 `--profile` / `--backend`（`resolveStoreConfig().profileFlag/backendFlag` 或
 * `StoreConfig` 上同名字段）—— 渲染恢复命令 hint 用；配置派生值不得传（见 `storeInitCommand`）。
 */
export interface RecoveryFlags {
  profileFlag?: string
  backendFlag?: string
}

/**
 * 「库状态停住（同名非基表对象占位等）」类修法的**唯一渲染点**（Claude recheck28 P2-1/P2-2/P3-2）：
 *   · 措辞按库的形态分岔 —— 文件后端说「先备份旧库文件 / 新的数据库文件路径」，postgres / mysql
 *     说「在服务端新建一个空库 / 新库的连接串」。此前命令层四处一律写文件型措辞
 *     （`先备份旧库文件，再把 --db 换成新的数据库文件路径`），对连接串不成立 —— 没有本地文件
 *     可备份，PG 的库还可能装着别的 schema 的业务表；
 *   · postgres 另有 `search_path` 替代方案，mysql 没有（同一裁决见 `query/errors.ts` 的
 *     `missingTableCauses`）；
 *   · 两个入口：`switchDbRebuildHint` 先给「人工处理该对象」这条首选、再给换库重建；
 *     `rebuildDbHint` 只给换库重建（通用执行期错误出口，没有首选动作可点名）；
 *   · 重建命令一律经 `storeInitCommand` / `syncRunCommand` 渲染，带本次显式来源的
 *     --profile/--backend（裸命令会落默认档/默认后端，见 tests/store-hint-selection 的
 *     「恢复命令的漂移守卫」）；
 *   · 占位符随文案给出替换契约（同 DB_ARG_REPLACE_NOTE 的先例）。
 *
 * @param path   本次解析出的库（文件路径或连接串）—— **只用于分岔措辞，不回显**；
 *               调用点拿不到时传 `undefined`，措辞退回「两种都点名」（不能说「备份旧库文件」——
 *               对连接串不成立；也不能说「在服务端建库」—— 对文件库不成立）
 * @param action 首选人工动作（「请先」后直接接的内容）
 * @param note   追加在修法后的补充句（如「不要删掉现在这个库」）
 */
export function switchDbRebuildHint(
  path: string | undefined, action: string, flags: RecoveryFlags = {}, note?: string,
): string {
  return `请先${action}，或换一个 --db 重建`
    + rebuildSteps(path, flags) + (note === undefined ? '' : '；' + note)
}

/** 同 `switchDbRebuildHint`，但没有「先人工处理」这条首选动作可点名（通用执行期错误出口）。 */
export function rebuildDbHint(
  path: string | undefined, flags: RecoveryFlags = {}, note?: string,
): string {
  return '换一个 --db 重建' + rebuildSteps(path, flags) + (note === undefined ? '' : '；' + note)
}

/**
 * postgres 独有的一条退路（`store/foreign.ts` 与他人库 hint、`query/errors.ts` 的缺表成因
 * 共用同一个字面 —— Claude recheck28 delta P3-3：此前三支各写一份、限定语只在其中一份里，
 * 同一事实在不同命令上说法不一）。**只有连接串是 postgres 时才可用**（mysql 没有 schema 层，
 * 本 CLI 也没有独立的 `--schema` 开关）。
 */
export const PG_SEARCH_PATH_ALT = '（或把连接串的 search_path 指到另一个 schema —— 本 CLI 没有独立的 --schema 开关）'

/** 「同名非基表对象占位」的首选人工动作（迁移层与命令层同一说法）。 */
export const NON_BASE_OCCUPIED_ACTION = '人工处理该对象（改名或删除）'

/** 两个入口共用的「换一个 --db 重建」后半段（按库形态分岔 + 渲染命令 + 替换契约）。 */
function rebuildSteps(path: string | undefined, flags: RecoveryFlags): string {
  const cmd = (placeholder: string): string => storeInitCommand(placeholder, flags.profileFlag, flags.backendFlag)
    + ' 建库、' + syncRunCommand(placeholder, flags.profileFlag, flags.backendFlag) + ' 重新拉取'
  // 换库与原地重建一样丢本地历史（Codex recheck27 复审 P3-3 的同一条理由）—— 各分支都说。
  const lost = '（新库里不会带过去未声明表与超出 API 回补窗口的本地历史 —— 切换前先备份原库）'
  if (path !== undefined && isSqlUri(path)) {
    const alt = isPostgresUri(path) ? PG_SEARCH_PATH_ALT : ''
    return `：在服务端新建一个空库${alt}，再把 --db 换成新库的连接串跑 `
      + cmd(REBUILD_CONN_PLACEHOLDER)
      + `（把 ${REBUILD_CONN_PLACEHOLDER} 整段替换成新连接串，不要指回原库）` + lost
  }
  if (path === undefined) {
    return '（文件后端换新文件、服务端库换新库或连接串；切换前先备份原库）：'
      + cmd(REBUILD_DB_ARG_PLACEHOLDER)
      + `（把 ${REBUILD_DB_ARG_PLACEHOLDER} 整段替换成新的 --db 取值，不要指回出问题的库）` + lost
  }
  return '：先备份旧库文件，再把 --db 换成新的数据库文件路径跑 '
    + cmd(REBUILD_DB_ARG_PLACEHOLDER)
    + `（把 ${REBUILD_DB_ARG_PLACEHOLDER} 整段替换成新的 --db 取值，不要指回出问题的库）` + lost
}

/** 命令参数用：含密码的连接串 → 占位符；其余原样。 */
function dbArgFor(path: string): string {
  return redactConnString(path) === path ? path : DB_ARG_PLACEHOLDER
}

/** `--db <p> [--profile <q>]`（带前导空格）；两者都没有时返回空串。 */
export function storeLocationFlags(loc?: StoreLocation): string {
  if (loc === undefined) return ''
  let s = ''
  const dbArg = loc.dbArg ?? loc.db
  if (dbArg !== undefined) s += ` --db ${shellArg(dbArg)}`
  if (loc.profile !== undefined) s += ` --profile ${shellArg(loc.profile)}`
  if (loc.backend !== undefined) s += ` --backend ${shellArg(loc.backend)}`
  return s
}

/** `qiyu db tables` 诊断命令，指向本次的存储定位（口径见 `StoreLocation`）。 */
export function dbTablesCommand(loc?: StoreLocation): string {
  return 'qiyu db tables' + storeLocationFlags(loc)
}

/**
 * `qiyu db describe <表>` 诊断命令，指向本次的存储定位。
 * `table` 只接受 `TABLES` 里的表名或占位符 `<表>`（代码内常量，不是用户输入）——
 * 表中列名不承载外部输入，故原样渲染；路径/档名走 `shellArg`。
 */
export function dbDescribeCommand(table: string, loc?: StoreLocation): string {
  return `qiyu db describe ${table}` + storeLocationFlags(loc)
}

/** `qiyu sync status` 诊断命令，指向本次的存储定位（sync 族同样接受三件套）。 */
export function syncStatusCommand(loc?: StoreLocation): string {
  return 'qiyu sync status' + storeLocationFlags(loc)
}

/** `qiyu query --table <表>` 诊断命令，指向本次的存储定位。 */
export function queryTableCommand(table: string, loc?: StoreLocation): string {
  return `qiyu query --table ${table}` + storeLocationFlags(loc)
}

/**
 * `query --sql` hint 里占位符的**替换契约**（三处 hint 共用这一句，避免文案漂移）。
 *
 * 为什么必须写出来（CodeRabbit 2026-10-30 major）：占位符在**引号里**，用户若只把
 * `<SQL>` 这个词换掉、引号留着，SQL 里带单引号时就会把引号提前闭合 ——
 * `--sql 'SELECT '2026-10-01''` 经 shell 解析后 CLI 收到的是 `SELECT 2026-10-01`
 *（可能照跑并给出不同结果，是静默错误而不是报错）。正确做法是**整段（含引号）**
 * 换成按当前 shell 规则引号化好的 SQL 参数。
 */
export const SQL_ARG_REPLACE_NOTE =
  "`'<SQL>'` 要整段替换成按你的 shell 规则转义好的 SQL，不要只替换引号里的词"

/**
 * `qiyu query --sql '<SQL>'` 诊断命令，指向本次的存储定位。
 *
 * ⚠️ 占位符不是装饰（CodeRabbit 2026-10-30 minor）：`--sql` 是**取值** flag，
 * 而 `commands/query.ts` 的值位守卫把「取值恰好是已知 flag」判为缺值 —— 渲染成
 * `qiyu query --sql --db <path>` 时，`--db` 会被当成 `--sql` 的值位，逐字执行报
 * 「--sql 缺少取值」并退出 2。**hint 里的命令必须真的能跑**，所以值位先给占位符，
 * 定位 flag 排在它之后。
 * 占位符**必须加引号**：SQL 含空格，`--sql SELECT 1` 在 shell 里会被拆成两个参数
 *（`1` 落成位置参数 → 未知参数退出 2）；`<`/`>` 不加引号还会变成重定向。
 * 加引号的代价是替换契约必须一起说清 —— 见 `SQL_ARG_REPLACE_NOTE`，**用到本渲染器
 * 的 hint 必须把它带上**（否则用户可能只替换引号内的词，见那里的静默错误说明）。
 */
export function querySqlCommand(loc?: StoreLocation): string {
  return "qiyu query --sql '<SQL>'" + storeLocationFlags(loc)
}

/**
 * `db tables` / `db describe` / `stats fields` 的超时 hint（2026-11-05 审查修）。
 *
 * 这三个命令的查询是**整表统计**，不接受 `--since`/`--until`/`--limit` —— `query` 那句
 * 「缩小时间范围或加过滤条件」对它们是一条走不通的路。可执行的替代只有：稍后重试，
 * 或改用 `query --sql`（它才有 `--timeout`）。渲染器指向本次的库，占位符替换契约一并带上。
 */
export function metadataTimeoutHint(loc?: StoreLocation): string {
  return '本命令的统计按整表进行，没有可调的过滤参数；可稍后重试，或改用 `'
    + querySqlCommand(loc) + '` 单独执行同类统计（该通道支持 --timeout 调整超时预算，'
    + '0 = 不限时；' + SQL_ARG_REPLACE_NOTE + '）'
}

import { redactConnString, isSqlUri, isPostgresUri } from './core/db-uri.js'
import { shellArg } from './core/shell.js'
export { shellArg }

/** 把不受信文本（调用方 body 的字段名等）中的终端控制字符抹成占位，防止 stderr 注入 ANSI/OSC 序列。 */
export { sanitizeControlChars, sanitizeMessage, stripSqlEcho } from './core/sanitize.js'
// usageFail 的出口净化要用（re-export 不建立本地绑定）。
import { sanitizeMessage } from './core/sanitize.js'
import { beginDiagnosticCapture, endDiagnosticCapture } from './core/stderr-notice.js'

export function ok(data: unknown, meta?: unknown): number {
  // ⚠️ `data` 必须**始终存在**，即便值是 undefined 也写成 null。
  // 设计稿 §9.1 的成功形态是 `{ok, data, meta}` —— 但只有 `ok`/`data` 恒在：
  // `meta` 是**条件键**（有内容才出现，见下方两个分支与 `tests/output.test.ts`
  // 「未提供 meta 时不输出该键」）。这条注释早前写的是「三个键都在」，与实现相反，
  // 还经 README 传成了对 Agent 的承诺（2026-10-26 修正）。
  // 若直接 `{ ok: true, data }`，JS 的 JSON.stringify 会把值为 undefined 的键**整个丢掉**，
  // 于是 `ok(undefined)` 产出 `{"ok":true}`，Agent 无法区分
  // "这个接口没有载荷"（robot.transfer.config 实测就是这样）与"我解析错了"。
  // 这与本计划在信封层反复强调的「`data` 键缺失是一种有意义的编码」是同一件事 ——
  // 输出层不能自己制造那种歧义。
  const withSkill = mergeSkillWarning(meta)
  const shaped = withDbArgWarnings(withSkill)
  write(shaped === undefined
    ? { ok: true, data: data ?? null }
    : { ok: true, data: data ?? null, meta: shaped })
  return EXIT.OK
}

/**
 * 成功输出的诊断文本里的占位符同样要带替换契约（2026-12-04 复审 P2）。
 *
 * 载体有三个键，**都要处理**：`meta.warnings`（数组，脏值/非基表等）、
 * `meta.warning`（单数，`resolve` 的 not_found）、`meta.mask_warnings`（数组，
 * `query` 的脱敏诊断——`mask.ts` 里拼 dbDescribe/queryTable 恢复命令）。
 * ⚠️ 只作用于这三个键的**字符串条目**：`rows` 里也可能出现同样的字面量（那是
 * 数据库内容），对整份 data 做文本替换会篡改查询结果。
 */
function withDbArgWarnings(meta: unknown): unknown {
  if (meta === null || typeof meta !== 'object') return meta
  const m = meta as Record<string, unknown>
  const single = m['warning']
  const warnings = m['warnings']
  const maskWarnings = m['mask_warnings']
  const anySingle = typeof single === 'string'
  const anyList = Array.isArray(warnings) || Array.isArray(maskWarnings)
  if (!anyList && !anySingle) return meta
  const mapList = (v: unknown): unknown =>
    Array.isArray(v) ? v.map((w) => (typeof w === 'string' ? withDbArgContract(w) : w)) : v
  return {
    ...m,
    ...(anySingle ? { warning: withDbArgContract(single as string) } : {}),
    ...(Array.isArray(warnings) ? { warnings: mapList(warnings) } : {}),
    ...(Array.isArray(maskWarnings) ? { mask_warnings: mapList(maskWarnings) } : {}),
  }
}

/**
 * 待并入下一次成功输出 `meta.warnings` 的安装态提示（Task 10，spec D2.1）。
 *
 * ⚠️ **为什么是模块级注入而不是 `ok()` 自己探测**：`output.ts` 属于 CLI 输出层，
 * 而探测在 `skill/`（叶子层）。分层红线（Task 14 用测试钉住）要求
 * `output.ts`/`core/`/`commands/` 不得 import `skill/` —— 直接在这里
 * `import { skillWarning } from './skill/detect.js'` 会让这条红线失守。所以由
 * `cli.ts`（允许 import 两边）探测后经 `setSkillWarning()` 注入一句纯文本，
 * `ok()` 只负责合并。探测本身只发生一次、且在命令启动时（缓存见 detect.ts）。
 *
 * 生命周期是**进程级**：cli.ts 在 `run()` 开头设一次，进程内所有成功输出都带上
 * 同一条提示；测试用 `setSkillWarning(undefined)` 清除。
 */
let pendingSkillWarning: string | undefined

/** 设置（或清除，传 undefined）下一次及后续成功输出要带的安装态提示。 */
export function setSkillWarning(text: string | undefined): void {
  pendingSkillWarning = text
}

/**
 * 把 `pendingSkillWarning` 合并进 `meta.warnings`。
 *
 * 不变量（brief 逐条要求，测试钉住）：
 *   · `pendingSkillWarning === undefined` → 返回**原样的** meta（不新建空 meta、
 *     不补空 warnings 数组）——大量现有断言是 `toEqual({...})`，多一个键就全红；
 *   · meta 是普通对象 → **复制**出新对象再合并（不改调用方的对象），已有
 *     `warnings` 数组则 append，否则新建；
 *   · meta 不是对象（字符串/数组/null 等）→ 原样返回，不硬塞提示；
 *   · meta 为 undefined 且有提示 → 新建 `{ warnings: [提示] }`（这是提示唯一
 *     能出现的通道，也是唯一允许新建 meta 的情形）。
 *
 * ⚠️ **元素形状跟随既有数组保持同质**（审查 I3，控制器裁定）：不同命令的
 * `meta.warnings` 形状不同——`api call` 是结构化对象数组
 * （`{ kind, field?, message }`，见 api.ts），其余命令多为字符串数组。消费者按
 * 自己的形状读：`api call` 的消费者按 `w.kind` 过滤，若往对象数组里塞一个裸字符串，
 * `w.kind` 就是 `undefined`，静默丢失（或更糟：字符串被当对象取值）。所以：
 *   ① 没有 warnings → 新建字符串数组 `[text]`；
 *   ② 有数组且**首元素是非 null 对象** → 按对象形状 append
 *      `{ kind: 'skill_drift', message: text }`（与 api.ts 同形）；
 *   ③ 其余（空数组 / 字符串数组 / 首元素是 null 等）→ append 字符串。
 * 每个命令的 warnings 数组因此保持自身同质，两类读者都不被破坏。
 */
function mergeSkillWarning(meta: unknown): unknown {
  if (pendingSkillWarning === undefined) return meta
  if (meta === undefined) return { warnings: [pendingSkillWarning] }
  // 数组也是 object，但它不是「meta 对象」——不能给它挂 warnings 键（JSON 里
  // 数组的可枚举自有属性会被序列化掉一部分，形态不可预期）。只认普通对象。
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return meta

  const existing = (meta as { warnings?: unknown }).warnings
  let warnings: unknown[]
  if (!Array.isArray(existing)) {
    warnings = [pendingSkillWarning]
  } else if (existing.length > 0 && isPlainObject(existing[0])) {
    // 既有元素是结构化对象：保持同形，新元素带 kind 便于消费者过滤。
    warnings = [...existing, { kind: 'skill_drift', message: pendingSkillWarning }]
  } else {
    warnings = [...existing, pendingSkillWarning]
  }
  return { ...(meta as Record<string, unknown>), warnings }
}

/** 非 null 的普通对象（数组不算——它是容器，不是元素形状）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 深度净化候选清单里的**字符串**（`ErrorInput.candidates` 的唯一出口）。
 *
 * 为什么必须递归而不是只净化顶层：候选是 `resolve` 命令从本地库查出的**库内数据**
 * （人名/组名由外部同步写入，不受本 CLI 控制），控制字符可能出现在任何一层字段里
 * （`groups[].name`、`realname`…）。只净化顶层等于把注入面留在第二层 —— 与本文件
 * `fail()` 头注释里「同一份规则复制到多处」是同一族。
 * 非字符串标量（数字/布尔/null）原样保留；对象按自有键递归（不触碰原型）。
 */
function sanitizeDeep(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeMessage(value)
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v))
  if (isPlainObject(value)) {
    // 键也要净化（CodeRabbit 2026-12-01）：`--custom-fields '{"a\u0007b":1}'` 这类
    // 用户给的 JSON 里，对象键同样可以携带控制字符（JSON.parse 不拒绝）。
    // 只净化值等于把注入面留在键这一层。
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [sanitizeMessage(k), sanitizeDeep(v)]))
  }
  return value
}

/**
 * 成功输出里对服务端内容做与 `fail()` 同口径净化的出口（kb 写族 `meta.snapshot` 用，
 * spec §4.4/§8）：`ok()` 不调 `sanitizeDeep`，kb 写族的成功 `meta.snapshot` 在传给
 * `ok()` 前按 `fail()` 同口径把控制字符换成 `·`（图例承诺「占位符」；快照文件保留原值）。
 * 照搬 `sanitizeDeep`（键+值递归、换行/制表符保留）而不是修改 `ok()` 的全局行为。
 * ⚠️ 2026-12-19 校准（Codex recheck22 P2）：C1 原始字节进 stdout 的注入面现在在
 * **write() 出口**统一闭合（等值转义成 `\uXXXX`，见 `escapeC1`）——本函数不再是防注入的
 * 唯一防线，而是「`·` 占位」这一有损呈现契约的实现（kb 图例与之绑定）。
 */
export function sanitizeDeepForOutput(value: unknown): unknown {
  return sanitizeDeep(value)
}

function exitCodeFor(kind: string): number {
  switch (kind) {
    case 'network': return EXIT.NETWORK
    // 用法错误（未知接口 id、--body 不是合法 JSON 等）必须与业务错误分开：
    // Agent 靠退出码决定"改参数重来"还是"别重试了"，混在一起会让它做错决定。
    case 'usage': return EXIT.USAGE
    // ⚠️ 这里**故意没有** `needs_confirmation` 分支 —— 退出码 4 不由 kind 决定，
    // 而由 `confirmRequired` 决定（见下方 `fail()`）。这样「退出码 4」与
    // 「带齐四个确认字段」永远是同一个条件，不会出现「返回 4 却没告诉 Agent
    // 确认什么」的情况。`ErrorInput.kind` 是 `string`（刻意解耦），拼错成
    // `needs_confirm` 不报编译错；靠 kind 判 4 就更容易静默出错。
    default: return EXIT.BUSINESS
  }
}

/** 捕获区内 `fail()`/`usageFail()` 记录的结构化错误（未写出的那一条）。 */
export interface CapturedFailure {
  code: string
  kind: string
  retryable: boolean
  message: string
  hint?: string
  /** 完整信封（已净化）。重放时原样写出，candidates/preview/retry_after 等不丢。 */
  payload: Record<string, unknown>
  /** usageFail 的 stderr 诊断文本（原样重放用；存储类重渲时丢弃）。 */
  stderrText?: string
}

/** 捕获区栈：undefined = 正常直写。只由 captureFailures 设置/还原。 */
let failureCapture: CapturedFailure[] | undefined
/** usageFail 与 fail() 之间的交接：stderr 文本在 fail() 里随信封一起入账。 */
let pendingUsageStderr: string | undefined

/**
 * 在**不写任何输出**的前提下执行 `fn`，把期间发生的**首条**失败留作返回值。
 *
 * 为什么需要它：会话读族的错误契约要求「名字解析/开库失败由命令层重渲为固定
 * 分类文案，不直出 `--db` 路径与驱动原文」（设计 2026-12-10 §4.2 规则 2 v4 落定），
 * 但 `resolveRef` → `openGuardedSession` 链上的失败在底层各自 `fail()` 直写，
 * 命令层拿到的只有退出码、没法改写已打印的文本。此处在**唯一错误出口**截流，
 * 调用方拿 {kind, code, retryable} 重渲；`message/hint` 只在「非存储类错误」时
 * 用于忠实重放（那类文案本来就是本 CLI 的固定模板）。
 *
 * 边界：单进程单命令流（CLI 实际形态）；嵌套时内层捕获优先、退出后恢复外层。
 * 捕获区不吞**成功**输出 —— `write()` 的成功路径不经过 fail，照常输出。
 */
export async function captureFailures<T>(fn: () => Promise<T>):
Promise<{ value: T; failure?: CapturedFailure }> {
  const prev = failureCapture
  failureCapture = []
  beginDiagnosticCapture()
  // 诊断缓冲的去向（2026-12-11 自查）：以失败收场 → 丢弃（失败会被重渲/重放，
  // 区内告警再补发就重现 N2 的「一次调用两套说法」）；无失败 → 补发（成功路径没有
  // 「路径不回显」的声明，吞掉权限告警等于让同一本地状态在两个命令下两种行为）。
  let flushDiagnostics = false
  try {
    const value = await fn()
    const failure = failureCapture[0]
    flushDiagnostics = failure === undefined
    return failure === undefined ? { value } : { value, failure }
  } finally {
    failureCapture = prev
    endDiagnosticCapture(flushDiagnostics)
  }
}

/**
 * 重放一条被捕获的失败（原信封，一字不改）。语义口径与被截获时一致：
 * usage 保持紧凑（failCompact 的契约），其余跟随当前 --pretty。
 * 退出码由 kind 重新分派 —— 捕获链（名字解析/开库）不会产生 confirm 类错误，
 * 这是它不携带 confirmRequired 的前提。
 */
export function replayCapturedFailure(f: CapturedFailure): number {
  // 与截获时同口径：usage 先补 stderr 诊断（usageFail 原本就写这一行），再写紧凑信封。
  if (f.kind === 'usage' && f.stderrText !== undefined) {
    process.stderr.write(f.stderrText.endsWith('\n') ? f.stderrText : f.stderrText + '\n')
  }
  const prev = prettyOutput
  if (f.kind === 'usage') prettyOutput = false
  try {
    write({ ok: false, error: f.payload })
    return exitCodeFor(f.kind)
  } finally {
    prettyOutput = prev
  }
}

export function fail(error: ErrorInput): number {
  // 入参驼峰、出参下划线。这一层改写是刻意的：
  // 内部改字段名不会破坏 Agent 契约，反之亦然。
  //
  // ⚠️ **净化必须在这唯一的错误出口做一次**（2026-11-02 第五轮审查，实测发现缺口）：
  // `message` 与 `hint` 里会拼进**调用方给的字节** —— `--db` 路径、表名、DuckDB 原文。
  // 此前 `usageFail` / `failFromTagged` / `emitQueryFailure` 三个出口各自净化，而
  // `fail()` 本体**没有**，于是走它直出的路径（`statGuard` 的库前置检查、
  // `storeNotInitializedHint`、`thrownToExit` 的多数分支）把 C1 控制字符原样写进 stdout。
  // 实测：`store status --db $'/tmp/x\u009b31mBAD.db'` 的 stdout 里出现原始字节
  // `c2 9b 33 31 6d`（CSI 31m，终端里能改色/清屏），而同一路径在 `db describe` 的
  // hint 里是 `·31m`（被净化过）—— **同一输入两种行为**，与本项目反复修的
  // 「同一份规则复制到多处」同族。JSON.stringify **不会**转义 `\u007F-\u009F`
  // （`\u009b` 原样输出），所以这层净化是「把不受信文本换成 `·` 占位」这一呈现契约的
  // 实现点。2026-12-19 校准（Codex recheck22 P2）：stdout 里出现原始 C1 字节的注入面
  // 另由 `write()` 的 `escapeC1` 统一闭合（等值转义，不改写值）——这一层仍然必要：
  // 错误文本承诺的是占位符，不是 `\u009b`。
  //
  // ⚠️ 净化**幂等**：上面三个出口已净化的消息再过一遍 `sanitizeMessage` 不变，
  // 所以这里加一层不会让它们变成双重占位。
  // ⚠️ 只净化**文本字段**：`retry_after` 是数字、`confirm_required` 等是布尔/闭集字面量，
  // 不经过此函数；`target` 是回显给 Agent 的目标名（可能是路径/表名），一并净化。
  const e: ErrorPayload = {
    // ⚠️ `code` 也必须净化（2026-11-07 审查实测）：它常是服务端返回的不可信字段
    // （`envelope.ts` 的 `String(o.code ?? 'unknown')`），实测服务端回
    // `code:"\u009b31mX"`（CSI）时原始 C1 控制字节原样进 stdout —— 与本函数上方
    // 「唯一防线」的思路同源，此前只漏了这一个字段。
    code: sanitizeMessage(error.code), kind: error.kind, retryable: error.retryable,
    message: sanitizeMessage(error.message),
  }
  if (error.hint) e.hint = sanitizeMessage(withDbArgContract(error.hint))
  if (error.candidates) e.candidates = sanitizeDeep(error.candidates) as unknown[]
  if (error.preview) e.preview = sanitizeDeep(error.preview)
  if (error.profile !== undefined) e.profile = sanitizeMessage(error.profile)
  if (error.snapshot !== undefined) e.snapshot = sanitizeDeep(error.snapshot)
  if (error.changes !== undefined) e.changes = sanitizeDeep(error.changes)
  if (error.snapshotHash !== undefined) e.snapshot_hash = sanitizeMessage(error.snapshotHash)
  if (error.snapshotFile !== undefined) e.snapshot_file = sanitizeMessage(error.snapshotFile)
  if (error.mayHaveApplied) e.may_have_applied = true
  if (error.resolved !== undefined) e.resolved = sanitizeDeep(error.resolved)
  if (error.retryAfter) e.retry_after = error.retryAfter
  if (error.retryStrategy) e.retry_strategy = error.retryStrategy
  if (error.fallback) e.fallback = error.fallback
  if (error.unverifiedEndpoint) {
    // ⚠️ 键名是 `unverified_endpoint`，语义是「**未**实测」—— 必须取反。
    // 2026-11-13 实测踩过：这里曾直接赋 `verified`，于是已实测接口输出 `true`、
    // 未实测输出 `false`，与成功路径（未实测才给 `true`）正好相反。
    // 错误路径显式给 true/false：已实测的接口也要说 false，Agent 才不用去猜
    // 「键不出现」是什么意思（见 `ErrorInput.unverifiedEndpoint` 的注释）。
    e.unverified_endpoint = !error.unverifiedEndpoint.verified
    e.endpoint = sanitizeMessage(error.unverifiedEndpoint.id)
  }
  // 捕获区：不写任何输出，把结构化错误留给调用方重渲（见 captureFailures 的注释）。
  if (failureCapture !== undefined && !error.confirmRequired) {
    failureCapture.push({
      code: String(e.code), kind: String(e.kind), retryable: e.retryable === true,
      message: String(e.message),
      ...(typeof e.hint === 'string' ? { hint: e.hint } : {}),
      payload: { ...e },
      ...(pendingUsageStderr !== undefined ? { stderrText: pendingUsageStderr } : {}),
    })
    pendingUsageStderr = undefined
    return exitCodeFor(error.kind)
  }
  // ⚠️ 确认字段与退出码必须由**同一个判据**决定，不能是两个独立闸门。
    // 设计稿 §9.1 要求退出码 4 **必须**携带 `confirm_required`/`confirm_arg`/`risk`/`target`
    // 且 `retryable: false`。此前 `exitCodeFor(kind)` 与 `if (error.confirmRequired)` 互相独立，
    // 于是 `fail({ kind:'needs_confirmation', retryable:false })`（忘给 confirmRequired）
    // **合法通过类型检查、返回退出码 4、输出里一个确认字段都没有** ——
    // Agent 收到「要确认」却不告诉它确认什么、怎么确认。
    // 现在以 `confirmRequired` 为唯一判据：给了它就补齐四字段 + 强制 retryable=false +
    // 返回 4；没给它就绝不会返回 4（`exitCodeFor` 仍按 kind 分派，但它刻意没有
    // `needs_confirmation` 分支 —— 退出码 4 只由 `confirmRequired` 决定，见上方该函数内注释）。
    if (error.confirmRequired) {
      e.confirm_required = true
      e.confirm_arg = '--yes'
      e.risk = 'irreversible'
      e.target = sanitizeMessage(error.target ?? '')
      // ⚠️ 硬置为 false，不接受调用方给别的值 —— 让人工确认一个不可逆操作失败后
      // 自动重试，是最坏的结果（重复执行）。设计稿把这条写成「必须」。
      e.retryable = false
      write({ ok: false, error: e })
      return EXIT.NEEDS_CONFIRM
    }
    write({ ok: false, error: e })
    return exitCodeFor(error.kind)
}

/**
 * 在**紧凑信封**下走一次 `fail()`（用法错误的唯一渲染口）。
 *
 * ⚠️ 契约（README「输出格式」/ 设计稿 §11.2）：`--pretty` 只修饰**成功输出**，
 * 用法错误（退出码 2）永远保持紧凑 —— 理由不是审美，而是「先修参数，再看格式」：
 * 一个带缩进的错误信封恰好出现在「你这条命令根本没跑起来」的时刻，Agent 判断
 * 格式是否生效时会拿它当「格式化已生效」的证据。
 *
 * ⚠️ `prettyOutput = false` 这一步**只在此一处**。此前 `usageFail` 自己写了一遍
 * （只覆盖 `kind:'usage'`），而 `query/errors.ts` 的 `emitQueryFailure` 为保住真实
 * code（`query_error` / `sandbox_blocked`）复刻了 stderr 写法却**没复刻这一句**，
 * 于是 `query --sql 'SELEC 1' --pretty` 输出缩进信封、退出码 2 —— 同一契约两个结果。
 * 复刻一处必然漏另一处，故收敛到这里。
 */
export function failCompact(error: ErrorInput): number {
  const prevPretty = prettyOutput
  prettyOutput = false
  try {
    return fail(error)
  } finally {
    // 还原：用法错误是命令的终点，但同进程内连续多次 `run()`（测试里常见）时，
    // 下一条命令不该因为上一条报了个用法错误就丢掉它的 `--pretty`。
    prettyOutput = prevPretty
  }
}

/**
 * 用法错误（退出码 2）的统一出口。
 *
 * ⚠️ **为什么必须与 `fail()` 分开、又必须也写 stdout**（2026-10-05 修，实测发现）：
 *
 * 全局约束写着「其余任何情况下 stdout 都必须是合法 JSON —— 包括所有错误输出（错误是
 * `{ok:false,error}` 形态的 JSON，**不是纯文本**）」，而「不要用 stderr 是否为空来判断
 * 成败，只认退出码与 **stdout 的 JSON**」也写在计划里。但此前**只有**未知接口 id 这一条
 * 用法错误走了 stdout JSON（因为它是 `byId()` 抛异常、被 `callOne` 的 catch 里的 `fail()`
 * 兜住），其余每一条用法错误 —— 顶层无子命令 / 未知子命令、`api` 未知子命令、
 * `api call` 缺 id、flag 写在 id 前、`--body` 重复 / 缺值 / 非法 JSON、未知参数、
 * 位置参数、`auth whoami` 多余参数 —— **一律只写 stderr 纯文本、stdout 空**。
 *
 * 后果可复现：`qiyu api call ticket.search --bogus | jq .` —— Agent 按计划教的方式读
 * stdout 的 JSON，拿到的却是**空输入**（jq 报 `parse error: Unexpected end of JSON input`），
 * 退出码 2 还落在管道里传不出去。同一条契约，"未知接口 id"满足、"未知参数"不满足 ——
 * **是同一族错误里两种行为**，正是本计划反复在修的「说明/行为与承诺不符」。
 *
 * 修法：stderr 仍写人类可读文本（`git`/`docker` 的用户习惯、且测试里多处
 * `expect(err).toContain(…)` 正钉着它），
 * 同时把**同一句话**作为 `{ok:false,error:{code:'usage',kind:'usage',...}}` 写进 stdout。
 * 这样两类读者都照顾到：人看 stderr，Agent 按契约读 stdout 的 JSON。
 */
/**
 * 「带 kind 的错误走 `fail()`，其余走 `usageFail()`」的统一出口（G1）。
 *
 * ⚠️ 为什么需要它：各命令的 catch 此前一律 `usageFail((e as Error).message)` ——
 * 于是**带 kind 的错误**（如 `config_insecure`：配置含凭证但权限过宽，退出码 1、
 * 只能由人 chmod 修）被降级成"用法错误，改参数重来"（退出码 2）。Agent 照退出码
 * 的语义去改参数，而这件事与参数无关。
 * → 有 `kind` 就如实透传（含 hint/retryable），没有才当用法错误。
 */
export function failFromTagged(e: unknown): number {
  const err = e as { code?: string; kind?: string; retryable?: boolean; message?: string; hint?: string }
  if (err.kind) {
    // ⚠️ 净化必须在出口做（与 usageFail 同一约定）：带 kind 的错误也会拼进路径/服务端原文，
    // 此前这条分支直接透传 —— 而调用方换成 failFromTagged 后，原本 usageFail 里的净化就
    // 消失了。sanitizeMessage 保留换行结构，正常文案一字不变。
    return fail({
      code: err.code ?? 'unknown', kind: err.kind, retryable: err.retryable ?? false,
      message: sanitizeMessage(err.message ?? String(e)),
      ...(err.hint !== undefined ? { hint: sanitizeMessage(err.hint) } : {}),
    })
  }
  return usageFail(sanitizeMessage(err.message ?? String(e)))
}

export function usageFail(message: string, hint?: string, unverifiedEndpoint?: { id: string; verified: boolean }): number {
  // ⚠️ stderr 是不受信文本进终端的主通道（security S4）：未知参数、未知表名、DuckDB 原文
  // 都拼进 message，未经净化就能注入 ANSI/OSC 序列。净化必须在**出口**做一次，
  // 而不是靠每个调用点自觉补 —— 实测 `db describe` / `query --table` 的未知表路径补了、
  // 而同文件的 `未知参数` / `--help` 多余参数路径没补，两种行为并存正是缺口的来源。
  const safe = sanitizeMessage(message)
  // 捕获区内不写 stderr（stderr 是 usageFail 独有的直写通道，fail() 截流管不到它）——
  // 但把文本交给 fail() 一并入账，重放时原样补写（诊断不能因为加了一层捕获就消失）。
  if (failureCapture === undefined) {
    process.stderr.write(safe.endsWith('\n') ? safe : safe + '\n')
  } else {
    pendingUsageStderr = safe
  }
  // ⚠️ 用法错误**永远是紧凑 JSON**，即使 `--pretty` 已开启 —— 契约与理由见 `failCompact`。
  return failCompact({
    code: 'usage', kind: 'usage', retryable: false,
    // message 去尾换行 —— stdout 的 JSON 里不该带控制字符；stderr 的文本保留换行便于阅读。
    message: safe.replace(/\n+$/, ''),
    ...(hint !== undefined ? { hint: sanitizeMessage(hint) } : {}),
    ...(unverifiedEndpoint !== undefined ? { unverifiedEndpoint } : {}),
  })
}
