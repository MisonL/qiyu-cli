// src/query/sandbox-error.ts —— 只读沙箱错误的统一形状（DuckDB / SQLite 两个实现共用）。
//
// 所有抛出的错误都带 `kind`（+ 可选 `code`/`hint`/`retryable`/`cause`），命令层
// `query/errors.ts` 的 `emitQueryFailure` 是唯一渲染出口；`cause` 挂原生原文，
// 供表/列候选补算（裁决 R9）。
import type { ErrorKind } from '../core/errors.js'

export type SandboxError = Error & {
  kind: ErrorKind
  code?: string
  hint?: string
  retryable?: boolean
  cause?: unknown
}

export function sandboxError(
  kind: ErrorKind,
  message: string,
  extra: { code?: string; hint?: string; retryable?: boolean; cause?: unknown } = {},
): SandboxError {
  const e = new Error(message) as SandboxError
  e.kind = kind
  if (extra.code !== undefined) e.code = extra.code
  if (extra.hint !== undefined) e.hint = extra.hint
  if (extra.retryable !== undefined) e.retryable = extra.retryable
  if (extra.cause !== undefined) e.cause = extra.cause
  return e
}
