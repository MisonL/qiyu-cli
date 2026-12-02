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
