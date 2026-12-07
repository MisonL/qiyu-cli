// src/store/retry.ts
// ⚠️ 曲线是**固定间隔**（实测 2.6s/13 次成功 ≈ 200ms 间隔，spec §5.2）——
// 不是指数：指数曲线在剩余预算不足时会大幅越过 maxMs。

/**
 * 锁冲突的识别：**模板**匹配，不是子串搜索。
 *
 * 真实报文（跨进程真持锁，@duckdb/node-api 1.5.6-r.1）。**三种平台形态**（都逐字实测）：
 *   · macOS：`IO Error: Could not set lock on file "<路径>": Conflicting lock is held in
 *     /Users/x/.nvm/…/bin/node (PID 83991) by user x. See also https://…`
 *   · Linux：`… Conflicting lock is held in /opt/hostedtoolcache/node/24.22.1/x64/bin/node
 *     (PID 4894). See also https://…` —— **没有 ` by user ` 那段**。
 *   · Windows（2026-12-07 真机 QDM@Windows + node 24.22.1 抓取）：Windows 没有 fcntl
 *     记录锁 —— DuckDB 以 share_mode=0（WRITE_LOCK）打开主库文件，第二个进程在
 *     CreateFileW 就失败（**本地化** strerror，中文系统：`另一个程序正在使用此文件，
 *     进程无法访问。`），DuckDB 用 Restart Manager 查到持有者后追加固定英文段：
 *     `IO Error: Cannot open file "<路径>": <本地化 strerror>\n\nFile is already open in
 *     <exe> (PID n)`。判据锚句首模板 + 英文持有者段，**不锚本地化 strerror**。
 * 首版判据锚了三段（含 ` by user `），那是**只在本机探针过**的产物：CI 立刻在
 * Node 20.12/22/24 上全红（同一个用例在我这里是绿的）。教训与「采样源按平台核对」同族 ——
 * 探针跑在哪个平台，判据就只对那个平台成立。现只锚跨平台实测都有的骨架。
 * ⚠️ Windows 的边界如实记录：若 Restart Manager 查不到持有者（返回空），报文只剩
 * `Cannot open file "...": <本地化 strerror>`，与权限/路径类失败**无法区分** —— 该形态
 * 保持不识别（宁可少退避，不把「文件不存在」说成锁）。
 *
 * ⚠️⚠️ **不能**只搜 `Conflicting lock` 子串（2026-11-01 实测，形态「报文里嵌了用户给的
 * 路径」）：DuckDB 的**其它**报文同样把库路径原文嵌进去 ——
 * `IO Error: The file "/tmp/Conflicting lock/q.db" exists, but it is not a valid
 *  DuckDB database file!`（路径里恰好含这两个词）。子串判于是把**非 DuckDB 文件**
 * 判成撞锁：`db tables` / `store status` 会**白白退避 30 秒**再报「数据库被写进程占用」，
 * `retryable: true` 还把 Agent 引向「稍后重试」—— 而真相是那个路径根本不是数据库文件，
 * 重试一万次也一样。实测：`db tables --db '/tmp/qreview/Conflicting lock/q.db'` 耗时
 * 30.1s、`kind: store_locked`；同一份内容放在不含该词的路径上 0.4s 就给出正确的
 * `store_not_initialized`。
 *
 * 判据锚 DuckDB 自己的**模板骨架**：句首 `IO Error: Could not set lock on file "<路径>": `
 * 与紧随的 `Conflicting lock is held in `。两段都不在路径里，第二种报文命中不了
 *（`not a valid DuckDB database file` 那句句首是 `The file `）。Windows 形态同法：
 * 句首 `IO Error: Cannot open file "<路径>": ` + 后面的 `File is already open in `
 *（后者只由 DuckDB 的持有者探测产生，不在路径里、也不是本地化文本）。
 * ⚠️ 边界如实记录：路径由用户给出且会被原文嵌入，理论上可以构造一个路径让这句看起来
 * 也像别的报文；但那要求整条报文**以** `IO Error: Could not set lock on file "` 开头
 *（Windows 形态则是 `": ` 之后再出现 `File is already open in ` 段），
 * 而只有锁报文会这样开头 —— 放宽的代价（上面那 30 秒假锁 + 假 retryable）则是实测发生的。
 *
 * 与 spec §5.2 原文「message 含 `Conflicting lock`」的偏离是**有意**的：那句话写于
 * 判据只有一处消费点、且假设报文只可能是锁报文的时候。
 */
export function isLockError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  return /^IO Error: Could not set lock on file "[\s\S]*": Conflicting lock is held in /i.test(msg)
    || /^IO Error: Cannot open file "[\s\S]*": [\s\S]*File is already open in /i.test(msg)
}

const POSIX_HOLDER_MARK = 'Conflicting lock is held in '
const WIN_HOLDER_MARK = 'File is already open in '

/**
 * 从锁报文里**解析出持库进程**（写者撞锁的 hint 用；与 `isLockError` 同一份模板知识的
 * 单一实现点）。2026-12-07：写者 hint 曾写死「可用 lsof 该库文件查看持库进程」——Windows
 * 没有 lsof，而 0.7.2 起 Windows 撞锁也走这条出口，hint 成了死路。锁报文**本身**就带
 * 持有者信息：
 *   · POSIX：`Conflicting lock is held in <exe> (PID n)[ by user x]` → `<exe> (PID n)`；
 *   · Windows：`File is already open in` 之后**逐行**列出 `<exe> (PID n)`（Restart
 *     Manager 可列多个）→ 只收完整的记录行，标记之后的其他文字（说明、URL 等）不算持有者。
 * 解析按模板收紧（Codex / CodeRabbit 评审，2026-12-07）：
 *   · 路径由用户给出且被原文嵌入报文，路径里可以出现看起来像持有者段的文本；形态由
 *     报文**模板开头**判断（与 `isLockError` 同源：`Could not set lock…` → POSIX、
 *     `Cannot open file…` → Windows），**不能**看「哪个标记存在」——Windows 路径里可以
 *     出现 POSIX 标记文本（反之亦然），跨标记伪装会让路径片段被当成持有者。真实段再按
 *     lastIndexOf 锚定最后一个标记（模板把标记追加在路径与 strerror 之后），路径里的
 *     伪标记被压住（双向测试钉住）。Windows 的锚定再加一层：marker 必须位于**行首**
 *     （真实 marker 是独立行/行首；数据库路径在第 1 行内，持有者 exe 路径在其记录行内，
 *     行中出现的标记文本都不算）；
 *   · POSIX 记录的 PID 取同一行**最后**一个 `(PID n)`（贪婪）——exe 路径里可以含
 *     `(PID 7)` 这类文本，非贪婪会截在路径片段上；
 *   · 多持有者逐条规范化后按**记录边界**聚合（`、` 连接）：单条超 200 字符从左侧截断、
 *     保住末尾的 `(PID n)`；聚合总长（**含**「另有 N 个未显示」提示语）超 400 字符时
 *     继续丢弃靠后的整条记录——最终文本 ≤ 400 字符，且每条展示出来的记录都带完整 PID，
 *     永不把 PID 截成半截（两条上限都是注入面上限；400 是含提示语的总量）。
 * 解析不出返回 `null` —— 调用方给平台兜底文案（POSIX 用 lsof；Windows 用资源监视器），
 * 不硬编进程信息。
 * ⚠️ 边界如实记录：
 *   · 兜底文案覆盖的是「报文带标记、但标记后没有完整 `<exe> (PID n)` 记录」这一窄情形；
 *     Restart Manager 查不到持有者时，报文里**没有** `File is already open in` 标记
 *     （只剩本地化 strerror），`isLockError` 即不命中（fail-closed，与权限/路径失败
 *     不可区分，原样透出）——那条真实形态不会走到本函数，也不会得到资源监视器文案。
 *   · 用户路径理论上仍可构造出「以句尾形态收束」的伪持有者段（与 `isLockError` 同源
 *     边界）；模板开头选形态 + 行首/末标记锚定 + 完整性过滤把注入面压到很小。
 */
export function lockHolderInfo(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e)
  const records = holderRecords(msg)
  return records.length === 0 ? null : joinBounded(records, 200, 400)
}

/** 提取**完整**的持有者记录；形态按报文模板开头判定，零匹配返回空数组。 */
function holderRecords(msg: string): string[] {
  // 形态必须由模板开头决定（与 isLockError 同源的判据）：Windows 路径里可以出现 POSIX
  // 标记文本（反之亦然），按「哪个标记存在」选分支会把路径片段当成持有者（Codex 复评 P2）。
  if (/^IO Error: Could not set lock on file "/i.test(msg)) {
    const at = msg.lastIndexOf(POSIX_HOLDER_MARK)
    if (at < 0) return []
    // 持有者段只在第一行；PID 取行内**最后**一个 `(PID n)`（exe 路径里可含 `(PID 7)`），
    // ` by user x` 的尾部用户段不要
    const m = /^\s*([^\n]+\(PID \d+\))/.exec(msg.slice(at + POSIX_HOLDER_MARK.length))
    return m === null ? [] : [m[1]!.trim()]
  }
  if (/^IO Error: Cannot open file "/i.test(msg)) {
    // marker 必须位于**行首**（CodeRabbit minor）：持有者 exe 路径里可以含 marker 文本，
    // 整串 lastIndexOf 会从路径中间开始解析、丢掉前面的持有者。真实 marker 是独立行/
    // 行首；数据库路径（第 1 行内）与持有者记录行内的 marker 文本都不在行首。
    //（进入本分支的前提是报文以 `IO Error: Cannot open file "` 开头，故行首 marker
    //  必带前导 \n，无需再判报文自身的开头。）
    const nl = msg.lastIndexOf(`\n${WIN_HOLDER_MARK}`)
    if (nl < 0) return []
    const at = nl + 1
    const out: string[] = []
    for (const line of msg.slice(at + WIN_HOLDER_MARK.length).split('\n')) {
      const m = /^(.+?\(PID \d+\))$/.exec(line.trim())
      if (m !== null) out.push(m[1]!)
    }
    return out
  }
  return []
}

/**
 * 逐条规范化（超 `perRecord` 保尾部 PID）后按记录边界聚合：
 * 聚合总长（**含**省略提示语）超 `total` 时丢弃靠后的**整条**记录并计数——每条展示出来的
 * 记录都带完整 `(PID n)`，与位置无关；最终文本 ≤ `total`。
 */
function joinBounded(records: readonly string[], perRecord: number, total: number): string {
  const SEP = '、'
  const notice = (n: number): string => (n > 0 ? `、另有 ${n} 个未显示` : '')
  const norm = records.map((r) => (r.length <= perRecord ? r : `…${r.slice(-(perRecord - 1))}`))
  const kept: string[] = [norm[0]!]
  let used = norm[0]!.length
  for (const r of norm.slice(1)) {
    const add = SEP.length + r.length
    if (used + add > total) break
    kept.push(r)
    used += add
  }
  // 提示语也计入预算（CodeRabbit minor）：贪心结果 + 提示语可能超总量，继续弹整条记录
  // 直到含提示语 ≤ total（弹到只剩首条时必 ≤ 200 + ~25 < total）
  while (kept.length > 1 && used + notice(records.length - kept.length).length > total) {
    used -= SEP.length + kept.pop()!.length
  }
  const dropped = records.length - kept.length
  return kept.join(SEP) + notice(dropped)
}

/**
 * 识别「模块找不到」并取出缺失的 specifier（spec §5.1 的二分规则）。
 *
 * ⚠️ **两种错误码都要认**（2026-10-31 实测修）：此前只认 `ERR_MODULE_NOT_FOUND`，
 * 而那只可能在 **ESM 解析**阶段出现 —— 能命中它的 specifier 恒是 `@duckdb/node-api`
 * 本身（整个包不装时）。**平台 binding 缺失**是另一条路径：`@duckdb/node-bindings`
 * 用的是 **CJS `require`**（`duckdb.js` 里 `require('@duckdb/node-bindings-<平台>/duckdb.node')`），
 * 抛出的 `e.code` 是 **`MODULE_NOT_FOUND`**（无 `ERR_` 前缀）。实测（删掉平台包后真跑）：
 *   · `code = "MODULE_NOT_FOUND"`
 *   · `msg  = "Cannot find module '@duckdb/node-bindings-darwin-x64/duckdb.node'"`
 * 只认 ESM 码时这条一路返回 null → `depError` 的二分退化成单一分支，**「当前平台无预编译包」
 * 那句 hint 在生产上从未被执行过**，Agent 拿到的是「未安装 DuckDB 依赖，请 npm install
 * @duckdb/node-api」—— 而 `@duckdb/node-api` **本来就装着**（缺的是它的平台子包），
 * 照 hint 重装修不好。这正是该分支存在的唯一理由（optionalDependency 在不支持的平台漏装）。
 *
 * 报文两种形态都覆盖：ESM 是 `Cannot find package '…'`、CJS 是 `Cannot find module '…'`
 * （注意 binding 那条的 specifier 带 `/duckdb.node` 后缀，`startsWith('@duckdb/node-bindings')`
 * 仍然成立）。
 */
export function isModuleNotFound(e: unknown): { missing: string } | null {
  const err = e as { code?: string; message?: string }
  if (err?.code !== 'ERR_MODULE_NOT_FOUND' && err?.code !== 'MODULE_NOT_FOUND') return null
  const m = /Cannot find (?:package|module) '([^']+)'/.exec(err.message ?? '')
  return { missing: m?.[1] ?? '' }
}

/**
 * 「打开库文件失败」的成因分类（2026-10-31 单一实现点）。
 *
 * 三处会打开库文件、并按「打开失败」做成因分流：`commands/store.ts` 的 `thrownToExit`、
 * `query/sandbox.ts` 的 `openSandbox`、`commands/sync-run.ts` 的 `storeInitFail`。
 * 分到 `store/retry.ts`（query 白名单里
 * `store/retry.ts` 是纯函数、可 import），让同一份「打开失败」的解码规则只存在一处
 * —— 此前三处各写各的判据，同一输入在不同命令族上给出矛盾的 hint：
 * `chmod 000` 的文件，`store status` 说「请检查读写权限」、`query` 却说
 * 「请确认数据库文件存在且由本 CLI 创建（store init …）」。
 *
 * ⚠️ **报文形态（探针 + 二进制模板确认）**：到达这里的都是 **DuckDB 原生错误**，
 * 不是 Node `fs` 的 errno（`e.code` 为 `undefined`、strerror 在句尾）：
 *   · 非 DuckDB 文件：`IO Error: The file "…" exists, but it is not a valid DuckDB database file!`
 *   · 权限不足：      `IO Error: Cannot open file "…": Permission denied`
 *                     （`Operation not permitted` = EPERM / `Read-only file system` = EROFS）
 *   · 文件已损坏：    `IO Error: Could not read enough bytes from file "…": attempted to read
 *                     74432 bytes from location 200000`（被截断 —— 元数据块在文件尾部）
 *                     `IO Error: Corrupt database file: computed checksum 5381 does not
 *                     match stored checksum 0 in block at location 8192`（页校验和不对）
 *                     —— 两条都是 2026-11-05 在本机真跑出来的原文（rw/ro 两种打开方式相同）。
 * 判据**锚句尾的真因**（`:` + 原因 + 结尾），不能子串搜索 —— 路径里可能恰好含这些词
 * （`/tmp/Permission denied.db` 报 `No such file or directory` 会被子串判误命中）。
 * 损坏的两条锚**句首**：路径由用户给出且被原文嵌入，句首的 `IO Error: ` 骨架只有 DuckDB
 * 自己的报错会有，路径再花哨也伪装不出来。
 */
export type OpenFailure =
  | { cause: 'not_duckdb' }
  | { cause: 'permission' }
  | { cause: 'corrupt' }

/**
 * 「不是 DuckDB 数据库文件」的 hint（单一文案，store/query 共用）。
 * ⚠️ C2-core：文件可能是 SQLite 库（`--backend sqlite` 建的）—— 只说「换 --db」会让
 * 后端选错的用户丢掉本来可用的库。把正确出路点名（Codex 2026-12-01 评审 minor）。
 */
export const NOT_DUCKDB_HINT = '该路径已存在且不是 DuckDB 数据库，请换 --db 路径（若该文件是 SQLite 库，请加 --backend sqlite）'

/**
 * 「权限不足」的 hint（单一文案，store/query 共用）。
 * ⚠️ 保持**读写中性**：`status`/`query` 是只读命令，说「写权限」会把只读者引向 `store init`。
 */
export const PERMISSION_HINT = '请检查路径与所在目录的读写权限（磁盘只读也会导致无法打开）'

/**
 * 「文件已损坏」的 hint（单一文案，store/query/sync 共用）。
 *
 * ⚠️ 2026-11-05 审查修：此前「截断 / 页校验和不对」两类报文既不匹配权限、也不匹配
 * 「非 DuckDB 文件」，落进各命令自己的兜底 —— `store status` 说「数据库执行期错误，
 * 请用 store status 检查」（拿自己查自己），`query` 说「请确认文件存在且由本 CLI 创建
 * （store init）」—— 而对已损坏的文件原地跑 `store init` 打开同样失败，是条死路。
 * hint 必须先给备份（文件里是用户已同步的数据），再给可执行的恢复路径（新路径重建）。
 */
export const CORRUPT_HINT = '该文件已损坏（写入中断、磁盘写满、复制不完整都会造成），原地跑 store init 修不好，查询也会失败。请先备份该文件留档，再用 --db 指向一个新路径跑 store init 重建 —— 本地库只是缓存，之后带同一个 --db <新路径> 跑 qiyu sync run 重新拉取（不带 --db 的 sync run 仍会读到这个损坏的文件）'

const OPEN_FAILURE_HINTS: Record<OpenFailure['cause'], string> = {
  not_duckdb: NOT_DUCKDB_HINT,
  permission: PERMISSION_HINT,
  corrupt: CORRUPT_HINT,
}

/** 成因 → hint 的唯一映射点（`Record` 保证新增成因时编译期就漏不掉）。 */
export function openFailureHint(f: OpenFailure): string {
  return OPEN_FAILURE_HINTS[f.cause]
}

export function classifyOpenFailure(e: unknown): OpenFailure | null {
  const msg = e instanceof Error ? e.message : String(e)
  if (/is not a valid DuckDB database file!?$/.test(msg)) return { cause: 'not_duckdb' }
  // Windows 本地化 strerror（2026-12-07 真机实测：文件拒读 ACL / 只读属性 attrib +R /
  // 目录拒读三个变体同形）—— `IO Error: Cannot open file "<路径>": 拒绝访问。`。
  // Windows 的 std::system_category 消息随系统语言本地化且不含数字错误码，只能并列锚定
  // 已知语言形态（zh-CN「拒绝访问。」、en-US `Access is denied.`）；未收录的语言仍落
  // 通用兜底（与加判据前一致，不劣化）。两处负例钉在测试里：RM 查不到持有者的共享冲突
  // 报文中/英文短语都不同（「另一个程序正在使用此文件…」/ `The process cannot access…`），
  // 不会被误归为权限；带持有者段的撞锁报文以 `(PID n)` 收尾，同样不命中。
  if (/:\s*(Permission denied|Operation not permitted|Read-only file system|Access is denied\.?|拒绝访问。?)\s*$/.test(msg)) {
    return { cause: 'permission' }
  }
  if (/^IO Error: Could not read enough bytes from file "/.test(msg)) return { cause: 'corrupt' }
  if (/^IO Error: Corrupt database file:/.test(msg)) return { cause: 'corrupt' }
  return null
}

export interface RetryOpts<T> {
  tryOpen: () => Promise<T>
  isRetryable: (e: unknown) => boolean
  maxMs: number
  intervalMs?: number
  /**
   * 单次尝试的上限（毫秒）。⚠️ 2026-11-14（历史审查 PR#4 复核）：截止时间此前只在
   * `tryOpen()` **抛错后**才比较，打开调用一直不返回（网络盘 / 卡住的锁等待）时等待
   * 没有上界，`store status` 会无限挂着。不传则沿用旧的「不设单次上限」语义
   * （既有调用方与测试不受影响）。
   */
  attemptMs?: number
  /**
   * 超时后被放弃的那次尝试**最终成功**时回调 —— 调用方据此关掉连接/实例（防泄漏）。
   * 回调抛错/返回 rejected promise 都会被吞掉（`retry.ts` 统一兜）：清理失败不该拖垮
   * 已经给出结论的重试，也不该变成 unhandled rejection 把进程带走。
   */
  onAbandoned?: (v: T) => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 单次尝试超时：`isRetryable` 之外由 `retryWithBackoff` 自行按可重试处理。 */
class AttemptTimeout extends Error {
  constructor(ms: number) { super(`打开超过 ${ms}ms 未返回`) }
}

function withAttemptTimeout<T>(p: Promise<T>, ms: number | undefined): Promise<T> {
  if (ms === undefined) return p
  let timer: ReturnType<typeof setTimeout> | undefined
  // ⚠️ **不要 unref**（CodeRabbit PR#74 第二轮 major，实测确认）：
  // 计时器在 `finally` 里就被 `clearTimeout`，活不过这次尝试，unref 省不下任何东西；
  // 而一旦尝试本身不持有任何活跃 handle（`new Promise(() => {})`、某些原生卡住形态），
  // unref 的计时器会让 Node **直接退出**（实测：探针脚本 0.1s 退出、超时回调从未执行）——
  // CLI 于是静默 exit 0、一个字都不吐，比「一直挂着」更难诊断。
  // ⚠️ 残余边界（如实记录）：被放弃的原生调用若仍持有活跃句柄，进程可能在打出
  // `store_locked` 之后**仍不立刻退出** —— CLI 刻意不用 `process.exit`（会截断 stdout，
  // 见 `src/cli.ts` 入口注释），所以这里换到的是「结论一定给出」，不是「进程一定立刻结束」。
  // 为什么不用「拿到结论后宽限几秒再硬退出」补这一刀（CodeRabbit PR#74 第七轮提过）：
  // 那需要在入口调 `process.exit`，与 `tests/cli.test.ts` 的架构不变量直接冲突，而那条
  // 不变量来自**实测事故**（管道输出 392846 字节只写出 131072，退出码仍 0、JSON 断在中间）。
  // 「大输出被静默截断」比「错误已报出但进程多活一会儿」更贵：前者让 Agent 拿到坏 JSON
  // 且以为成功，后者只是慢。所以这里保留残余边界，不引入退出兜底。
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AttemptTimeout(ms)), ms)
  })
  return Promise.race([p, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
}

/** 有界重试：可重试错误按固定间隔重试至 maxMs，超限抛最后一个错误。 */
export async function retryWithBackoff<T>(opts: RetryOpts<T>): Promise<T> {
  // 被放弃、还没交回清理的尝试（超时时刻 → 那次尝试的 promise）。清理时机见 `settle`。
  const pendingAbandoned: { at: number; p: Promise<T> }[] = []
  return settle(runLoop(opts, pendingAbandoned), pendingAbandoned, opts.onAbandoned)
}

async function runLoop<T>(opts: RetryOpts<T>, pendingAbandoned: { at: number; p: Promise<T> }[]): Promise<T> {
  const intervalMs = opts.intervalMs ?? 200
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? (() => Date.now())
  const start = now()
  const onAbandoned = opts.onAbandoned
  // 上一次失败的「预算耗尽时该抛什么」。⚠️ 循环顶部还要再查一次（Codex PR#74 第三轮 P2）：
  // `sleep` 可能比 `intervalMs` 长得多（进程被挂起、注入的 sleeper 把时钟推过头），
  // 这时预算其实已经用光，但旧的判据只在**失败之后**比 —— 会再发起一次新的 `tryOpen`，
  // 等于在 `readOnlyRetryMs` 到期后还去打开数据库（真实副作用：抢锁、起原生线程）。
  let exhausted: { err: unknown } | undefined
  for (;;) {
    if (exhausted !== undefined && now() - start >= opts.maxMs) throw exhausted.err
    let attempt: Promise<T>
    try {
      attempt = opts.tryOpen()
    } catch (e) {
      // 同步抛出也按普通失败处理（此前会直接冒泡、绕过预算判断）
      attempt = Promise.reject(e)
    }
    // 这个 promise 之前超时过一次、现在又被当作新尝试（`tryOpen` 复用）→ 仍算放弃，
    // 记下最早的超时时刻并把它从待清理表里取出来，等这一次的结果落定后再判。
    const againAt = pendingAbandoned.find((x) => x.p === attempt)?.at
    if (againAt !== undefined) {
      pendingAbandoned.splice(pendingAbandoned.findIndex((x) => x.p === attempt), 1)
    }
    // 单次尝试的上限还要被**剩余总预算**夹住（CodeRabbit PR#74）：否则 30s 预算里
    // 前面撞锁花掉 29s 后，下一次尝试仍能再跑满 30s —— 实际等待近 60s。
    // `Math.max(1, …)` 只是兜住「剩余预算已 ≤0」的病态输入（1ms 的一次尝试仍是有界的）；
    // 「预算已耗尽却还发起新尝试」由循环顶部的 `exhausted` 判据挡住，不靠这个下限。
    const remainingMs = opts.maxMs - (now() - start)
    const attemptCap = opts.attemptMs === undefined ? undefined
      : Math.max(1, Math.min(opts.attemptMs, remainingMs))
    try {
      return await withAttemptTimeout(attempt, attemptCap)
    } catch (e) {
      const timedOut = e instanceof AttemptTimeout
      if (timedOut && onAbandoned !== undefined) {
        // 只**登记**，此刻不注册清理（见 `settle` 的注释）：它可能被下一次尝试复用并成为结果。
        pendingAbandoned.push({ at: againAt ?? now(), p: attempt })
      }
      if (!timedOut && !opts.isRetryable(e)) throw e
      // 超时且没有更具体的成因时，给调用方一个可识别的锁语义（与既有 store_locked 包装同源）
      // 用自有字段而不是标准的 `cause`（那应该是 Error，写成字符串会误导诊断）
      const budgetSpent = timedOut
        // 报文用**实际生效的**那一档上限（`attemptCap` 可能被剩余预算夹小），
        // 不是配置里的 `attemptMs` —— 否则日志说「等了 30000ms」而实际只等了 400ms。
        ? Object.assign(new Error(`打开超时（本次尝试 ${attemptCap ?? opts.attemptMs}ms 内未返回，等待 ${opts.maxMs}ms 后放弃）`),
          { timedOut: true })
        : e
      exhausted = { err: budgetSpent }
      if (now() - start + intervalMs > opts.maxMs) throw budgetSpent
      await sleep(intervalMs)
    }
  }
}

/**
 * 重试循环的收尾：把**没被返回**的放弃尝试交回清理。
 *
 * 为什么不直接写在循环体的 `finally` 里：`return` 的 `finally` 会在值交给调用方之前跑 ——
 * 只要把「本次返回的那个 promise」也一并清理，调用方拿到的就是关掉的连接。这里改成
 * 「循环只负责登记放弃者，收尾统一处理」，并用 `pending` 里已经剔除「已复用的那个」来保证
 * 不会误关；三条出口（成功返回 / 不可重试抛错 / 预算耗尽抛错）由同一个 `finally` 覆盖。
 */
async function settle<T>(loop: Promise<T>, pending: { at: number; p: Promise<T> }[],
  onAbandoned: ((v: T) => void) | undefined): Promise<T> {
  try {
    return await loop
  } finally {
    if (onAbandoned !== undefined) {
      for (const x of pending) {
        const done = x.p.then((v) => onAbandoned(v), () => {})
        done.catch(() => { /* 清理失败不掩盖原错误，也不拖垮进程 */ })
      }
    }
  }
}
