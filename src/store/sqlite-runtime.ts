// src/store/sqlite-runtime.ts —— better-sqlite3 的运行时预检与依赖错误文案（唯一实现点）。
//
// 写路径（store/sqlite.ts）与读路径（query/sandbox-sqlite.ts）共用：
//   · Node < 22 的预检必须**先于** import —— 13.x 的 engines 是 Node ≥22，
//     在 Node 20 上 npm 会跳过这个 optionalDependency，只靠 import 失败兜底会把用户
//     引向「npm install」而安装本身必然失败（2026-12-02 CodeRabbit 实测修）。
//   · 依赖缺失 / 原生绑定不匹配的错误形状与 hint 必须逐字一致：同一个 `--backend sqlite`
//     在 `store init` 与 `query` 上给出两种说法，Agent 会以为这是两个问题。
//
// 读路径的驱动加载发生在**子进程**里，父进程无法捕获 import 异常；父进程在 fork 前调用
// `assertSqliteNodeVersion()`，子进程的 open-failed 由父进程用 `sqliteDepError()` 渲染
// —— 两条路径共享同一份文案。
import { isModuleNotFound } from './retry.js'
import { storeInitCommand } from '../output.js'

/** better-sqlite3 的版本（安装 hint 与 README 同源）。 */
export const SQLITE_DRIVER_SPEC = 'better-sqlite3@13.2.0'
/** SQLite 后端的最低 Node 版本（驱动 engines）。 */
export const SQLITE_MIN_NODE_MAJOR = 22

/**
 * Node 版本预检。低于下限抛 `kind: store_not_initialized`（与写路径同一句）。
 * `nodeMajor` 可注入（单测无法真的降级 Node）。
 */
export function assertSqliteNodeVersion(nodeMajor?: number): void {
  const major = nodeMajor ?? Number(process.versions.node.split('.')[0])
  if (major >= SQLITE_MIN_NODE_MAJOR) return
  throw Object.assign(
    new Error(`SQLite 后端要求 Node >= ${SQLITE_MIN_NODE_MAJOR}（当前 ${process.version}）：`
      + `${SQLITE_DRIVER_SPEC} 不提供该版本的运行时支持`),
    {
      kind: 'store_not_initialized',
      hint: `请升级 Node 到 >= ${SQLITE_MIN_NODE_MAJOR} 后重试；升级前请继续使用 duckdb 后端`
        + '（--backend duckdb，或去掉显式的 sqlite 配置）',
    },
  )
}

/** 库文件打不开 / 不是 SQLite 库 → store_not_initialized（写路径探针与读路径打开共用）。 */
export function sqliteNotInitialized(msg: string, path: string, hint?: string): Error {
  const err = new Error(`${msg}：${path}`)
  ;(err as { kind?: string }).kind = 'store_not_initialized'
  ;(err as { hint?: string }).hint = hint ?? ('确认 --db 指向 SQLite 数据库文件；新库请先运行 '
    + storeInitCommand(path, undefined, 'sqlite'))
  return err
}

/**
 * 依赖缺失 / 原生绑定不匹配 → store_not_initialized（文案与 DuckDB 的 depError 同结构）。
 * 写路径的 import 失败与读路径子进程的启动失败都经这里。
 */
export function sqliteDepError(e: unknown): Error {
  const mn = isModuleNotFound(e)
  const msg = e instanceof Error ? e.message : String(e)
  const bindingProblem = /bindings|NODE_MODULE_VERSION|Could not locate/i.test(msg)
  const err = new Error(`无法加载 SQLite 依赖：${msg.slice(0, 400)}`)
  ;(err as { kind?: string }).kind = 'store_not_initialized'
  ;(err as { hint?: string }).hint = bindingProblem
    ? `SQLite 后端需要 Node.js ≥${SQLITE_MIN_NODE_MAJOR}（${SQLITE_DRIVER_SPEC} 的 engines 要求）；`
      + `当前 Node ${process.version} 上原生绑定不可用 —— 改用 duckdb 后端，或升级 Node 后重装：npm install ${SQLITE_DRIVER_SPEC}`
    : mn?.missing.startsWith('better-sqlite3')
      ? `未安装 SQLite 依赖。请在 qiyu-cli 的安装环境中运行：npm install ${SQLITE_DRIVER_SPEC}`
      : `无法加载 ${SQLITE_DRIVER_SPEC}（原生模块）。请在 qiyu-cli 的安装环境中运行：npm install ${SQLITE_DRIVER_SPEC}`
  return err
}
