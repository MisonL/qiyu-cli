// src/store/capabilities.ts —— 后端能力闸门（C2-core D8，**唯一实现点**）。
//
// 读路径命令（query / db / stats / resolve，以及 ticket 族的名字解析）依赖只读查询
// 沙箱。C2-read 交付后 duckdb 与 sqlite 都有实现；C2-pg 交付 postgres、C2-mysql 交付
// mysql（`query/sandbox.ts` 分派到 `sandbox-sqlite.ts` / `sandbox-postgres.ts` /
// `sandbox-mysql.ts`）——C2 段收口后 `BackendName` 闭集即全集，本闸门对闭集内后端恒放行；
// 保留函数本体是防线：将来若新增后端而未交付沙箱，这里仍是**触库之前**的唯一拒绝点。
//
// ⚠️ 为什么挂在 `openGuardedSession`：它是读路径的**唯一收口**（query/db/stats/
// resolve/ticket 全经它打开会话）。闸门放在那里，新增读路径时不重走这个函数就不可能读库；
// `purpose` 参数是**必填编译期约束**，逼新增入口在编译时选择口径。
//
// ⚠️ kind 复用 `usage`（退出码 2）而不新增 ERROR_KINDS：出路是「改参数重来」
// （`--backend duckdb` / 用数字 id），语义正好；新 kind 会扩散到 skill 契约面。
import type { BackendName, StoreConfig } from './types.js'

export type ReadPathPurpose = 'query' | 'db' | 'stats' | 'resolve' | 'ticket-name-resolution'

/** 有只读沙箱实现的后端（C2-read 起含 sqlite；C2-pg 起含 postgres；C2-mysql 起含 mysql）。 */
export const READ_SANDBOX_BACKENDS: ReadonlySet<BackendName> = new Set<BackendName>(['duckdb', 'sqlite', 'postgres', 'mysql'])

const PURPOSE_LABEL: Record<ReadPathPurpose, string> = {
  query: 'qiyu query（只读查询沙箱）',
  db: 'qiyu db 族（db tables / db describe）',
  stats: 'qiyu stats fields',
  resolve: 'qiyu resolve',
  'ticket-name-resolution': 'qiyu ticket 的名称解析（--staff / --assignee / --group / --follower 的名字形式）',
}

/**
 * 读路径能力闸门：后端不支持 → 抛出 `kind: usage` 的错误（点名命令族、后端与两条出路）。
 * 调用点必须在任何库操作**之前**（`openGuardedSession` 的配置解析之后、`statGuard` 之前）。
 */
export function assertReadPathBackend(cfg: StoreConfig, purpose: ReadPathPurpose): void {
  if (READ_SANDBOX_BACKENDS.has(cfg.backend)) return
  const err = new Error(
    `${PURPOSE_LABEL[purpose]} 目前只支持 duckdb / sqlite / postgres / mysql 后端，不支持 ${cfg.backend}：`
    + '该后端没有只读查询沙箱实现。')
  ;(err as { kind?: string }).kind = 'usage'
  // ⚠️ 只改 `--backend` 不够（CodeRabbit 2026-12-02）：本次很可能还带着 `--db xxx.sqlite`，
  // 换后端不换路径会让 DuckDB 去打开那个 SQLite 文件。出路必须同时点名**库路径**。
  const alt = purpose === 'ticket-name-resolution'
    ? '，或把名字参数换成数字 id（数字 id 直接使用、不查本地库）'
    : '，或改用支持该后端的 store / sync 命令'
  ;(err as { hint?: string }).hint = '改用 --backend duckdb 或 --backend sqlite，并把 --db 指向对应格式的库路径'
    + `（不能用本次的 ${cfg.backend} 文件）；不给 --db 时按配置解析存储路径${alt}`
  throw err
}
