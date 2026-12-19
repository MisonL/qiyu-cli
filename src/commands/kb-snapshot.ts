// src/commands/kb-snapshot.ts —— kb 写族的写前快照与删除内容指纹（2026-12-15 spec §4.4 / §4.6 / §5.7）。
//
// 零 DuckDB 红线：快照以 JSON 文件转存到本地（持久、可复制的副本），不 import store/sync/query。
//
// 三条契约（测试钉住）：
//   · canonicalJson：对象键按 UTF-16 code unit 升序递归排序；数组保持原序；原始值原样；
//     无空白 JSON。与 JSON 语义等价、跨进程确定性复现。
//   · snapshot_hash：sha256_hex_utf8(JSON.stringify([robotId, profileLabel, credId,
//     idsAsc.map(id => [id, canonicalJson(data)])])) —— 绑定 robotId、凭证档位标签与
//     **凭证身份** credId（credentialIdentityOf(appKey)：域分隔 sha256，不回显/不落盘 appKey
//     原文）。确认与 `--yes` 重跑之间，**appKey（凭证身份）或 profileLabel（档位标签）任一
//     变了** → 重算 hash 不符 → 退出 4 重新确认，不会把删除发到另一租户的同一 robotId；
//     只换 appSecret 不换 appKey 视为同一应用；在环境凭证与文件凭证之间切换来源时只有
//     appKey 或标签因此不同才失配（同一 appKey + 同一标签 = 同一租户 → 确认继续有效）。
//   · writeSnapshotFile：目录 0700、文件 0600、`wx` 独占创建（EEXIST 追加 -2/-3… 绝不覆盖既有
//     恢复记录）、写完 fsync 文件（POSIX 另 fsync 父目录）；任一步失败清理残留并抛错（调用方拒发）。
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { nonEmptyValue } from '../core/config.js'

/** 对象键递归排序（不直接赋值，避免 `__proto__` 这类 own key 被 setter 吞掉）。 */
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]))
  }
  return v
}

/** 规范化 JSON 文本（无空白）—— spec §4.6 的 `canonical(v)`。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

/**
 * 凭证身份摘要（删除指纹的绑定项）：域分隔 sha256(appKey)，64 位小写十六进制。
 * 不输出也不落盘 appKey 原文 —— 只用来把确认票据绑定到「哪套凭证」（换租户 = 换 appKey = 换摘要）。
 * 只取 appKey：同一 appKey 换 appSecret 视为同一应用（身份不变，不触发重新确认）。
 */
export function credentialIdentityOf(appKey: string): string {
  return createHash('sha256').update('qiyu-kb-snapshot-cred-v1:', 'utf8').update(appKey, 'utf8').digest('hex')
}

/**
 * 删除内容指纹（spec §4.6）：`sha256(JSON.stringify([robotId, profileLabel, credId,
 * idsAsc.map(id => [id, canonicalJson(data)])]))`，小写十六进制 64 位。
 * credId = credentialIdentityOf(appKey) —— 凭证身份在绑定内（Codex recheck14 P1）。
 */
export function computeSnapshotHash(
  robotId: number,
  profileLabel: string,
  credId: string,
  entries: ReadonlyArray<{ id: number; data: unknown }>,
): string {
  const sorted = [...entries].sort((a, b) => a.id - b.id)
  const input = JSON.stringify([
    robotId, profileLabel, credId, sorted.map(({ id, data }) => [id, canonicalJson(data)]),
  ])
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/** 非删除写命令快照文件名的 8 位内容哈希（内容绑定，确定性）。 */
export function snapshotContentHash8(
  endpoint: string, robotId: number, profileLabel: string, items: readonly unknown[],
): string {
  const input = JSON.stringify([endpoint, robotId, profileLabel, items.map(canonicalJson)])
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 8)
}

/** 快照目录：`QIYU_SNAPSHOT_DIR`（未设或空串时回落 `~/.qiyu/snapshots`，同 shell `${VAR:-默认}`）。 */
export function snapshotDir(): string {
  const env = nonEmptyValue(process.env.QIYU_SNAPSHOT_DIR)
  if (env !== undefined) return env
  return join(homedir(), '.qiyu', 'snapshots')
}

/** `kb-<UTC YYYYMMDDTHHMMSSmmmZ>-<hash8>[-attempt].json`。 */
export function snapshotFileName(nowMs: number, hash8: string, attempt = 1): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace('.', '')
  return `kb-${stamp}-${hash8}${attempt > 1 ? `-${attempt}` : ''}.json`
}

export interface WriteSnapshotInput {
  endpoint: string
  robotId: number
  profileLabel: string
  /** 读取到的完整 data 对象数组（原值，不净化）。 */
  items: readonly unknown[]
  /** 文件名里的 8 位哈希（delete 用 snapshot_hash 前 8 位，其余用 snapshotContentHash8）。 */
  hash8: string
  /** 注入时钟（测试用；缺省 Date.now()）。 */
  nowMs?: number
  /** 注入目录（测试用；缺省 snapshotDir()）。 */
  dir?: string
}

const MAX_NAME_ATTEMPTS = 1000

/**
 * 写前落盘：返回快照文件路径；任何失败都会抛错（调用方必须拒发写请求）。
 * 内容 `{captured_at, endpoint, robot_id, profile, items}`。
 */
export function writeSnapshotFile(opts: WriteSnapshotInput): string {
  const nowMs = opts.nowMs ?? Date.now()
  const dir = opts.dir ?? snapshotDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // mkdir 的 mode 只对新建目录生效；已存在目录若权限过宽（group/other 有任何位）就拒写，
  // 不自行 chmod（QIYU_SNAPSHOT_DIR 可能指向用户的共享目录）。POSIX 位在 Windows 上无意义，跳过。
  if (process.platform !== 'win32') {
    const st = statSync(dir)
    if (!st.isDirectory()) throw new Error(`快照目录不是目录：${dir}`)
    if ((st.mode & 0o077) !== 0) {
      throw new Error(
        `快照目录权限过宽（${(st.mode & 0o777).toString(8)}，要求 0700），拒绝写入：${dir}`
        + ' —— 请 chmod 700 该目录或改用新的 QIYU_SNAPSHOT_DIR',
      )
    }
  }
  const content = {
    captured_at: new Date(nowMs).toISOString(),
    endpoint: opts.endpoint,
    robot_id: opts.robotId,
    profile: opts.profileLabel,
    items: opts.items,
  }
  const buf = Buffer.from(JSON.stringify(content, null, 2) + '\n', 'utf8')

  let path: string | undefined
  let fd: number | undefined
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const candidate = join(dir, snapshotFileName(nowMs, opts.hash8, attempt))
    try {
      fd = openSync(candidate, 'wx', 0o600)
      path = candidate
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw e
    }
  }
  if (path === undefined || fd === undefined) {
    throw new Error(`快照文件名冲突过多：${dir} 下 ${opts.hash8} 的 ${MAX_NAME_ATTEMPTS} 个候选都已存在`)
  }

  try {
    let off = 0
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off)
    // 写完必须 fsync 文件（失败拒发）；POSIX 上再 fsync 父目录保证目录项落盘
    // （Windows 不支持目录 fsync —— 平台边界，不假装有）。
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    if (process.platform !== 'win32') {
      const dfd = openSync(dir, 'r')
      try { fsyncSync(dfd) } finally { closeSync(dfd) }
    }
    return path
  } catch (e) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* 清理路径不掩盖原始错误 */ } }
    try { unlinkSync(path) } catch { /* 残留清理失败也不掩盖原始错误 */ }
    throw e
  }
}
