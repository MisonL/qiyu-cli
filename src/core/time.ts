// src/core/time.ts
// Asia/Shanghai 自然日对齐与时间参数解析（**唯一定义点**）。
// G2/§6.2 联动：`--since/--until` 的日期按上海零点解析、报表日期列按上海天对齐、
// attendance/performance 的 endTime 上限是「昨天 00:00」——三处必须同源，否则
// 「同一业务日」在不同层得到不同的毫秒值（A 中-2 的键分裂根因）。
// E 起 `query/` 与 `sync/` 共用本模块（query 不得 import sync，故下沉 core）。
// Asia/Shanghai 无夏令时（恒 +08:00）：自然日对齐用固定偏移、不依赖 Intl；
// `shanghaiToday` 例外用 Intl 取上海日期键。
/** 上海固定偏移（毫秒）。 */
export const SHANGHAI_OFFSET_MS = 8 * 3_600_000
/** 一天的毫秒数。 */
export const DAY_MS = 86_400_000
/**
 * ECMAScript Date 可表示的最大绝对毫秒（±8.64e15，约 ±27.5 万年）。
 * 超出后 `toISOString()` 抛 `RangeError: Invalid time value` —— 一条微秒级脏值
 * （`1792467000000000000`）就能让 `db tables` 整条命令 internal 失败（正确性审查 F4）。
 */
export const MAX_DATE_MS = 8.64e15
/**
 * 能安全渲染成 `+08:00` ISO 的最大绝对毫秒（= `MAX_DATE_MS − 8h`，F 维度审查 gap 2）。
 *
 * ⚠️ 为什么不是 `MAX_DATE_MS`：`shanghaiIso` 先把 `ms` 加上上海偏移再 `toISOString()`，
 * 于是 `(MAX_DATE_MS − 8h, MAX_DATE_MS]` 这段**守卫放行、实际抛** `RangeError`——
 * 一条脏值就把整条命令打成 internal（与 F4 同一失败模式，只是精确落在边界上）。
 * 判据必须落在**偏移之后**的量上：`|ms| <= MAX_SHANGHAI_SAFE_MS` 才是「能回显」。
 *
 * 三处共用同一常量（不各写一个字面量）：
 *   · `shanghaiIso` / `msToShanghaiIso` 的越界守卫；
 *   · `commands/db.ts` 的 `shapeSqlOf` 与 `query/table-query.ts` 的 `shapeClause`
 *     生成的 epoch-ms 形状谓词上界 —— 「形状合格」必须与「能回显」是同一集合，
 *     否则 SQL 会把恰好会抛的值放进候选集（gap 2 的放大器）。
 *
 * 负侧按同一阈值对称收紧（`Math.abs`）：`(-MAX_DATE_MS, -(MAX_DATE_MS−8h)]` 这段
 * 偏移后其实仍可表示，但那是公元 −271821 年附近、且 epoch-ms 形状谓词的下界
 * （`> 1e11`）已排除全部负值 —— 回显原值不丢任何真实信息，换单一阈值更好核。
 */
export const MAX_SHANGHAI_SAFE_MS = MAX_DATE_MS - SHANGHAI_OFFSET_MS

/**
 * 毫秒 → 所属上海自然日 00:00 的 epoch 毫秒。
 * ⚠️ 纯算术、不抛；但 `ms` 落在负侧极端带
 * （`[-MAX_DATE_MS, -MAX_DATE_MS + (DAY_MS − 8h))`，约 16 小时宽）时，向下取整会把
 * 结果推到 `Date` 可表示范围之外（实测 `shanghaiDayStart(-8.64e15) === -8640000028800000`，
 * 而 `new Date(-8640000028800000).toISOString()` 抛 `RangeError`）。
 * 需要 ISO 形态的调用方必须走 `shanghaiDayIso`（它在造型前挡住越界）。
 */
export function shanghaiDayStart(ms: number): number {
  return Math.floor((ms + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS
}

/**
 * 毫秒 → 上海「昨天 00:00」的 epoch 毫秒。
 * attendance/performance 的 `endTime` 必须早于今天 00:00（`14501 endTime is invalid`），
 * 且实测「今天 0:00」这条边界不稳定（同一取值时而 200 时而 14501，设计稿 §6.2）——
 * 统一退到昨天 0:00 留整日余量：当天数据不做（次日自动补上），绝不贴着边界。
 */
export function shanghaiYesterdayStart(nowMs: number): number {
  return shanghaiDayStart(nowMs) - DAY_MS
}

/** 天对齐值 → ISO 字符串（与 deleteRangeInsert 的范围值同形——报表日期列的唯一形态）。 */
export function shanghaiDayIso(ms: number): string {
  const dayStart = shanghaiDayStart(ms)
  // ⚠️ gap 2 的负侧：`shanghaiDayStart` 的向下取整会把极端负值推到 `Date` 范围外
  // （见该函数的注释），`toISOString()` 随即抛 `RangeError` —— 一条脏值炸整条命令。
  // 越界按本模块既有约定**原样回显**（保住可解释），绝不抛。
  if (!Number.isFinite(dayStart) || Math.abs(dayStart) > MAX_DATE_MS) return String(ms)
  return new Date(dayStart).toISOString()
}

const SHANGHAI_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})

/** 毫秒 → 上海时区的 ISO 回显（resolved_range/watermark 的输出形态，spec §九.3）。 */
export function shanghaiIso(ms: number): string {
  // ⚠️ 越界值原样回显（正确性审查 F4）：`toISOString()` 对 |ms| > 8.64e15 抛 RangeError，
  // 而调用点可能拿到库里的脏值（微秒误写）或用户给的超大 `--since 999999999d`。
  // 抛异常会让整条命令 internal 失败；回显原始数字至少保住「可解释」。
  //
  // ⚠️ gap 2：判据必须落在**偏移之后**的量上。本函数先把 `ms` 加上上海偏移（+8h）
  // 再 `toISOString()`，所以 `|ms| <= MAX_DATE_MS` 仍不够 —— `(MAX_DATE_MS−8h, MAX_DATE_MS]`
  // 这段守卫放行、实际抛 RangeError。故用 `MAX_SHANGHAI_SAFE_MS`（= MAX_DATE_MS − 8h）。
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_SHANGHAI_SAFE_MS) return String(ms)
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  // 整秒时省略毫秒段（spec 示例形态 "2026-09-14T00:00:00+08:00"）；带毫秒保留
  const iso = shifted.toISOString()
  const msPart = shifted.getUTCMilliseconds()
  return (msPart === 0 ? iso.replace('.000Z', 'Z') : iso).replace('Z', '+08:00')
}

/**
 * 时间值 → 上海 ISO（**全命令层统一的时间回显口径**，E 中-2/C-11）。
 * 入参可能是引擎产出的 epoch 毫秒（number 或数字字符串），也可能是 ISO 8601
 * 字符串（`iso-day`/`iso-instant` 列的 MIN/MAX 形态）——两者都统一为 +08:00 ISO；
 * 无法解析为时间的字符串原样回显（非时间值不吞掉）。
 * ⚠️ ISO 分支只接受带时区的 ISO 8601 字符串；日期-only（`YYYY-MM-DD`）会被
 * `Date.parse` 按 UTC 解析、再偏 8 小时——调用方不得喂日期-only 值。
 * gap 的 range 此前直接输出毫秒字符串，与 resolved_range 的 +08:00 ISO 形态不一致，
 * Agent 得按字段各写一套解析——本函数是两侧的同一落点。
 */
export function msToShanghaiIso(v: string | number): string {
  const numeric = typeof v === 'number' ? v : Number(v)
  const n = Number.isFinite(numeric) ? numeric : Date.parse(String(v))
  // 越界值不抛 RangeError（正确性审查 F4）：库里一条微秒级脏值不应炸掉整条 db tables。
  // ⚠️ gap 2：上界与 `shanghaiIso` 同源（`MAX_SHANGHAI_SAFE_MS`）——两者都要保证
  // 「偏移之后仍可表示」，差一个 8h 就会让脏值在下游抛 RangeError。
  if (!Number.isFinite(n) || Math.abs(n) > MAX_SHANGHAI_SAFE_MS) return String(v)
  return String(v).trim() !== '' ? shanghaiIso(n) : String(v)
}

/** 上海自然日 00:00 → epoch 毫秒（YYYY-MM-DD）。 */
function shanghaiMidnightUtc(y: number, m: number, d: number): number {
  return Date.UTC(y, m - 1, d) - SHANGHAI_OFFSET_MS
}

/** 上海时区的「今天」日期键（YYYY-MM-DD）。 */
function shanghaiToday(clock: () => number): string {
  return SHANGHAI_DAY.format(new Date(clock()))
}

/**
 * 毫秒 → 上海自然日键（YYYY-MM-DD，如 `2026-10-01`）。
 *
 * 用途：`sync coverage` 按天分桶的集合成员（期望日期 vs 实际覆盖日期）。
 * 越界 / 非有限值**原样回显** `String(ms)`（同 `shanghaiIso` 的约定，不抛 ——
 * 库里一条脏值不应炸掉整条命令；分桶调用方会先用同一阈值把这类值排除）。
 */
export function shanghaiDayKey(ms: number): string {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return String(ms)
  return SHANGHAI_DAY.format(new Date(ms))
}

/**
 * `YYYY-MM-DD` → 上海该日 00:00 的 epoch 毫秒；无法解析 → null。
 * `parseTimeArg` 与 `parseTimePoint` 共用（同一解码规则只许一个实现点）。
 *
 * ⚠️ 回验（正确性 P1 / edge F4）：`Date.UTC` 会把越界的月/日**静默进位**
 * （2026-02-30 → 2026-03-02、2026-13-45 → 2027-02-14），也会把 0–99 年映射到
 * 1900+（0000-01-01 → 1900-01-01）。旧实现直接返回进位结果、退出码 0 且无警告：
 * Agent 拿到一条与输入对不上的区间，甚至把「输入了不存在的日期」误读成「同步缺口」。
 * 回验不一致即视为无法解析（红线 3「未知 ≠ 猜」），由调用方走 usage。
 */
function shanghaiDateInstant(arg: string): number | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(arg)
  if (!date) return null
  const y = Number(date[1])
  const m = Number(date[2])
  const d = Number(date[3])
  const ms = shanghaiMidnightUtc(y, m, d)
  const back = new Date(ms + SHANGHAI_OFFSET_MS)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() + 1 !== m || back.getUTCDate() !== d) {
    return null
  }
  return ms
}

/**
 * 完整 ISO 8601 → epoch 毫秒；无时区后缀按 Asia/Shanghai 解释；无法解析 → null。
 * `parseTimeArg` 与 `parseTimePoint` 共用（同一解码规则只许一个实现点）。
 */
function isoInstant(arg: string): number | null {
  // ⚠️ 无时区后缀的 ISO 必须显式按 Asia/Shanghai 解释（edge F5）：`Date.parse` 对
  // 无偏移量的 ISO 使用**进程时区**，在 CI（常为 UTC）上同一输入会偏 8 小时，
  // 而本 CLI 的全部时间语义是 Asia/Shanghai（spec §三），且偏了没有任何警告。
  //
  // ⚠️ 且只接受**两种 ISO 形态**（CodeRabbit 终审 minor）：`Date.parse` 的遗留解析器
  // 还接受 `2026/09/15`、`Sep 15 2026` 这类非 ISO 写法，并按进程时区解释 ——
  // 同一个 F5 缺陷的另一扇门。契约（README / --help）只承诺 ISO 8601，故其余一律拒绝。
  const tzless = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(arg)
  const zoned = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(arg)
  if (!tzless && !zoned) return null
  // ⚠️ 带时刻的 ISO 同样要回验日历日（正确性审查 F7）：`Date.parse('2026-02-30T00:00:00')`
  // 静默进位成 3/2，退出码 0 —— 与纯日期分支已修的那类缺陷是同一扇门的另一半。
  // 回验的是**日期字段**（年/月/日）；时刻字段（24:00、60 秒）由下面的 Number 范围校验兜。
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(arg)
  if (ymd) {
    const y = Number(ymd[1]); const m = Number(ymd[2]); const d = Number(ymd[3])
    const probe = new Date(Date.UTC(y, m - 1, d))
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() + 1 !== m || probe.getUTCDate() !== d) {
      return null
    }
  }
  const full = Date.parse(tzless ? `${arg.replace(' ', 'T')}+08:00` : arg.replace(' ', 'T'))
  // ⚠️ gap 2：上界与 `shanghaiIso` 同源（偏移后的量）—— 本函数接受的值必须
  // 恰好是「能回显成 +08:00 ISO」的值，否则 resolved_range 会退化成裸数字。
  if (Number.isNaN(full) || Math.abs(full) > MAX_SHANGHAI_SAFE_MS) return null
  return full
}

/**
 * 时间参数解析（spec §九.3：相对时间与日期按 Asia/Shanghai 解析，回显 resolved_range）：
 *   · Nd（如 30d）→ 相对时长：end=clock 当前、start=end−N 天（纯时长与时区无关，
 *     按上海自然日切分由引擎窗口逻辑吸收）；
 *   · yesterday → 上海昨天的 00:00（单日窗）；
 *   · YYYY-MM-DD → 上海当天 00:00；
 *   · 其余（完整 ISO 8601）→ Date.parse，NaN 视为用法错误。
 */
export function parseTimeArg(arg: string, clock: () => number,
  label: string): { start: number; end: number } | number | null {
  void label
  const dur = /^(\d+)d$/.exec(arg)
  if (dur) {
    const end = clock()
    // ⚠️ 带相对时长的 `--since` 也要挡住溢出（正确性审查 F4）：
    // `999999999d` 的 `end − N×DAY_MS` 远出 Date 范围，后续 `shanghaiIso` 会抛 RangeError。
    // 与 ISO 分支同一上界，回到「未知 ≠ 猜」（usage）而不是崩到 internal。
    // ⚠️ gap 2：上界是 `MAX_SHANGHAI_SAFE_MS`（偏移后的量），与 `shanghaiIso` 同源——
    // 本函数接受的范围必须恰好是「能回显成 +08:00 ISO」的范围，否则 resolved_range
    // 会退化成裸数字。
    const start = end - Number(dur[1]) * DAY_MS
    if (!Number.isFinite(start) || Math.abs(start) > MAX_SHANGHAI_SAFE_MS) return null
    return { start, end }
  }
  if (arg === 'yesterday') {
    // 上海昨天 00:00 ~ 今天 00:00 的单日窗
    const today = shanghaiToday(clock)
    const [ty, tm, td] = today.split('-').map(Number) as [number, number, number]
    const todayStart = shanghaiMidnightUtc(ty, tm, td)
    return { start: todayStart - DAY_MS, end: todayStart }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) return shanghaiDateInstant(arg)
  return isoInstant(arg)   // 解析失败 → 调用方 usage
}

/**
 * 读族单点时间解析（设计稿 §4.1）：与 `parseTimeArg` 并列、共用同一组解码规则
 * （`shanghaiDateInstant` / `isoInstant`，日期回验与溢出上界同源），但恒返回
 * **单个毫秒时刻**——`parseTimeArg` 对 `Nd`/`yesterday` 返回**区间**、对日期/ISO
 * 返回时刻，两种形状混进 flag 解析正是 v1 的缺陷（评审 P2-1）。
 *
 *   · `Nd`（如 7d）        → now − N 天（时刻）
 *   · `yesterday`          → 上海昨日 00:00
 *   · `YYYY-MM-DD`         → 上海该日 00:00
 *   · 完整 ISO 8601        → 该时刻（无时区后缀按 Asia/Shanghai）
 *
 * 无法解析 → null（与 `parseTimeArg` 同一拒绝集合），由调用方走 usage。
 * `1970-01-01T00:00:00Z` **合法**解析为 0 —— 「两端有限且 >0」是命令层的时间轴
 * 校验（epoch 端点会让服务端按零宽/缺省处理，设计稿 §4.1），不在本函数拒。
 */
export function parseTimePoint(raw: string, clock: () => number): number | null {
  const dur = /^(\d+)d$/.exec(raw)
  if (dur) {
    const t = clock() - Number(dur[1]) * DAY_MS
    if (!Number.isFinite(t) || Math.abs(t) > MAX_SHANGHAI_SAFE_MS) return null
    return t
  }
  if (raw === 'yesterday') return shanghaiYesterdayStart(clock())
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return shanghaiDateInstant(raw)
  return isoInstant(raw)
}
