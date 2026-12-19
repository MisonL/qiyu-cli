// src/query/session.ts —— 只读查询会话的**公共契约**（DuckDB / SQLite 两个实现共用）。
//
// 从 sandbox.ts 抽出（C2-read）：SQLite 实现（sandbox-sqlite.ts）不得 import DuckDB
// 实现（否则形成循环依赖），而命令层一直按 `../query/sandbox.js` 引用这些类型——
// sandbox.ts 保留同名 re-export，调用点不用改。
import type { BackendName } from '../store/types.js'

export interface SandboxResult {
  columns: string[]
  rows: Record<string, unknown>[]
  truncated: boolean
}

export interface SandboxRunOptions {
  params?: unknown[]
  limit?: number
  timeoutMs?: number
  /**
   * 超时时的 hint。默认是 `query` 通道的可执行建议（缩小时间范围/加过滤条件）；
   * `db tables` / `db describe` / `stats fields` 不接受任何过滤参数，由 `withTimeoutHint`
   * 注入它们自己的说法 —— 让它们共用 `query` 的文案等于给一条走不通的路（2026-11-05 审查）。
   */
  timeoutHint?: string
}

/** 超时的默认 hint（`query` 两个通道的可执行建议；其余命令经 `withTimeoutHint` 覆盖）。 */
export const DEFAULT_TIMEOUT_HINT = '请缩小时间范围或加过滤条件，把查询收窄到能在超时内完成'

/**
 * `SandboxSession.run` 允许的**最大** `limit`（四个后端一致：1–10000，越界即 usage 错）。
 *
 * 它同时是「一次读取最多能拿到多少行」—— 候选集比它还大时一次读不完，
 * 由此得出的「唯一 / 多个 / 没有」都不可靠，判定必须 fail-closed（见 `readCandidates`）。
 */
export const MAX_ROW_LIMIT = 10000

/** 候选读取的结果：读到的行 + 是否被上限截断（截断 = 候选集不完整）。 */
export interface CandidateRead<T> {
  rows: T[]
  /**
   * true = 还有更多行没读到（候选集不完整）。
   * ⚠️ 拿到 true 的调用方**不得**据此给出「唯一 / 多个 / 没有」这类结论。
   */
  truncated: boolean
}

/**
 * 候选读取的**唯一实现点**（2026-12-20，Codex recheck26 P1）。
 *
 * ⚠️ 沙箱的**缺省**上限是 1000 行（实测：1125 个对象的库只回 1000 行并置
 * `truncated: true`）。要从候选集里判断「唯一 / 多个 / 没有」时，候选集不完整
 * 就是**假结论**：Codex recheck26 在真实 PostgreSQL 实测 —— 1001 个组时，第 1001 行
 * 之后的重名组看不见，裸叶子名被当成唯一目标，`ticket transfer --group` 会把工单
 * 派给**错误的组**。
 *
 * 因此候选读取一律**显式放大到上限**，并把「被截断」标记带出来；调用方拿到
 * `truncated: true` 时必须拒绝给出唯一性结论（而不是退回去用缺省上限）。
 */
export async function readCandidates<T>(
  session: SandboxSession, sql: string, params: unknown[] = [],
): Promise<CandidateRead<T>> {
  const r = await session.run(sql, { limit: MAX_ROW_LIMIT, params })
  return { rows: r.rows as unknown as T[], truncated: r.truncated }
}

export interface SandboxSession {
  /** 会话所连后端 —— 读路径选择目录/生成式 SQL 方言的唯一依据（C2-read D9）。 */
  readonly backend: BackendName
  run(sql: string, opts?: SandboxRunOptions): Promise<SandboxResult>
  close(): Promise<void>
}

/**
 * 把同一个超时 hint 注入到会话的**每一次**查询（元数据命令没有可调过滤参数）。
 *
 * 用包装而不是在每个 `session.run` 上逐个传参：`db tables` 一次要跑十几条内部查询，
 * 漏传任何一条，那条超时就会拿到 `query` 口径的假建议 —— 也就是本包装要修的那个缺陷。
 */
export function withTimeoutHint(session: SandboxSession, hint: string): SandboxSession {
  return {
    backend: session.backend,
    run: (sql, opts) => session.run(sql, {
      ...opts, ...(opts?.timeoutHint === undefined ? { timeoutHint: hint } : {}),
    }),
    close: () => session.close(),
  }
}
