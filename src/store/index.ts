// src/store/index.ts
import { createDuckDbStore } from './duckdb.js'
import { createSqliteStore } from './sqlite.js'
import { createPostgresStore } from './postgres.js'
import type { BackendName, Store, StoreConfig, StoreMode } from './types.js'

/**
 * 后端注册表（spec §4.2.4）—— 惰性映射，使 openStore 不必静态 import 具体实现，
 * 这是 optionalDependency 惰性加载的落点。
 * C2-core（2026-12-01）：新增 'sqlite'（better-sqlite3）；C2-pg / C2-mysql 后续段再注册。
 */
export const BACKENDS: Record<BackendName, (cfg: StoreConfig, mode: StoreMode) => Promise<Store>> = {
  duckdb: (cfg, mode) => createDuckDbStore(cfg, mode),
  sqlite: (cfg, mode) => createSqliteStore(cfg, mode),
  postgres: (cfg, mode) => createPostgresStore(cfg, mode),
}

export async function openStore(cfg: StoreConfig, mode: StoreMode): Promise<Store> {
  const make = BACKENDS[cfg.backend]
  if (!make) {
    const e = new Error(`未知后端：${cfg.backend}。合法取值：duckdb、sqlite、postgres`)
    ;(e as { kind?: string }).kind = 'usage'
    throw e
  }
  return make(cfg, mode)
}
