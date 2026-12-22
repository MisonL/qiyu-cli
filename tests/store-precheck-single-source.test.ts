// tests/store-precheck-single-source.test.ts —— 只读命令的「库前置检查」只许有一处实现
// （2026-10-31，PR #54）。
//
// 背景（起因 × 九个命令逐条对照的 E2E 矩阵实测）：这套检查此前在 `commands/db.ts`、
// `commands/sync.ts`、`commands/store.ts` 里各写了一份，复制出来的已经漂移 ——
// 其中一处是**事实错误**：
//   · `store status --db <FIFO>` / `--db /dev/null` 说「--db 指向的是**目录**而非数据库
//     文件」，而那个路径根本不是目录（`mkfifo`、字符设备实测）；判据是 `!isFile()`
//     （覆盖目录 / FIFO / 设备 / 套接字四种成因），文案却按「目录」一种写死。
//     Agent 会去查「我是不是传了目录」（它没有），而真正要做的只是换个路径。
//   · 同一成因在其余八个命令上是「指向的不是普通文件」—— **同一输入两种说法**。
//   · 「缺 schema_version」同理：`store status` 说「请运行：qiyu store init」，
//     其余命令说「空库（无任何表）。请先运行：…」。
// 形态归属：「同一份解码规则复制到多处 → 同一输入两个结论」。
// 同族前科：`nonEmptyValue` 空串判据（`tests/empty-string-single-source.test.ts`）、
// profile 名解析（PR #41）、打开失败成因（`tests/open-failure-single-source.test.ts`）。
//
// 本文件两层守卫：
//   ① 行为层（真 fs 造前置状态）：同一成因在**所有**读命令上给出逐字相同的说法，
//      且非普通文件的说法与 `stat` 的真实结果一致（目录 ≠ FIFO）；
//   ② 漂移层（源码文本）：前置检查的文案不得再散在别处，附双向自检。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from './helpers/capture.js'
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shellArg } from '../src/core/shell.js'
import { notCliCreatedHint } from '../src/store/foreign.js'
import { runFieldNotes, statusFieldNotes } from '../src/commands/sync-notes.js'
import { dbCommand } from '../src/commands/db.js'
import { createDuckDbStore } from '../src/store/duckdb.js'
import type { Store } from '../src/store/types.js'

import { queryCommand } from '../src/commands/query.js'
import { catalogRows, CATALOG_ROW_LIMIT } from '../src/commands/store-precheck.js'
import { statsCommand } from '../src/commands/stats.js'
import { storeCommand } from '../src/commands/store.js'
import { syncCommand } from '../src/commands/sync.js'
import { DIRECTORY_DB_HINT, NON_REGULAR_DB_HINT, statGuard } from '../src/commands/store-precheck.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')

// DuckDB 冷启动偶发 >5s（与 tests/store-hint-selection.test.ts 同款放宽）：
// 本文件每个用例要连开多个真库，机器高负载下实测单例 >6s。
// ⚠️ 2026-12-20 全量分片实测：负载 130–250 时「全仓扫文案」那条单独就要 ~59s（独立跑 25s）
// —— 30s 会在负载高的机器上假红，放宽到 90s。
vi.setConfig({ testTimeout: 90_000 })

let dir = ''
let out = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-precheck-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', dir)
  vi.stubEnv('USERPROFILE', dir)
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const errorOf = (): Record<string, unknown> => JSON.parse(out).error

/**
 * 所有**到达**库前置检查的只读命令（按 `--db` 参数化同一 argv 形态）。
 * ⚠️ 边界如实记录：`sync verify` 不在此列 —— 它先解析凭证，无凭证时直接 `auth_missing`
 * 返回，**根本到不了**库前置检查（`src/commands/sync.ts` 的调用次序），所以它不是本
 * 规则的消费者；`sync run` 是写命令，走 `storeInitFail` 的兜底，也不在此列。
 */
const READERS: Array<[string, (db: string) => Promise<number>]> = [
  ['store status', (db) => storeCommand(['status', '--db', db])],
  ['db tables', (db) => dbCommand(['tables', '--db', db])],
  ['db describe', (db) => dbCommand(['describe', 'tickets', '--db', db])],
  ['query', (db) => queryCommand(['--sql', 'SELECT 1', '--db', db])],
  ['stats fields', (db) => statsCommand(['fields', 'daily_overview', '--db', db])],
  ['sync status', (db) => syncCommand(['status', '--db', db])],
  ['sync install', (db) => syncCommand(['install', '--schedule', '0 3 * * *', '--db', db])],
]

/** 以指定 `--db` 逐个跑一遍所有读命令，断言全部退出码 1，返回 name → hint。 */
async function hintsFor(dbPath: string): Promise<Record<string, string>> {
  const got: Record<string, string> = {}
  for (const [name, run] of READERS) {
    out = ''
    expect(await run(dbPath), `${name} 应当以退出码 1 失败（前置检查拒绝）`).toBe(1)
    got[name] = String(errorOf().hint)
  }
  return got
}

describe('只读前置检查：同一成因在所有命令上给出同一说法（真 fs）', () => {
  it('目录：所有读命令都说「指向的是目录」（不是笼统的「不是普通文件」）', async () => {
    const got = await hintsFor(dir)
    const uniq = [...new Set(Object.values(got))]
    expect(uniq, '同一成因必须只有一种说法:\n' + JSON.stringify(got, null, 2)).toEqual([DIRECTORY_DB_HINT])
  })

  it('FIFO：所有读命令都说「不是普通文件」，**不得**说「是目录」（那是假话）', async () => {
    if (process.platform === 'win32') return   // mkfifo 不存在
    const fifo = join(dir, 'pipe.duckdb')
    execFileSync('mkfifo', [fifo])
    const got = await hintsFor(fifo)
    const uniq = [...new Set(Object.values(got))]
    expect(uniq, '同一成因必须只有一种说法:\n' + JSON.stringify(got, null, 2)).toEqual([NON_REGULAR_DB_HINT])
    // ⚠️ 这条是本轮修的那个缺陷本身：FIFO **不是目录**，说「是目录」会把 Agent
    // 引向「我是不是传了目录」（它没有），而真正要做的只是换个路径。
    for (const [name, hint] of Object.entries(got)) {
      expect(hint, `${name} 对 FIFO 说了「是目录」`).not.toContain('是目录')
    }
  })

  it('字符设备：同上（/dev/null 是最容易被误传的「文件」）', async () => {
    if (process.platform === 'win32') return
    const got = await hintsFor('/dev/null')
    const uniq = [...new Set(Object.values(got))]
    expect(uniq).toEqual([NON_REGULAR_DB_HINT])
  })

  it('权限不足（父目录 000）：所有读命令同一说法，且指向权限而非「未初始化」', async () => {
    if (process.platform === 'win32') return
    if (process.getuid?.() === 0) return   // root 下 chmod 不拦
    const locked = join(dir, 'locked')
    mkdirSync(locked)
    writeFileSync(join(locked, 'q.duckdb'), 'x')
    execFileSync('chmod', ['000', locked])
    try {
      const got = await hintsFor(join(locked, 'q.duckdb'))
      const uniq = [...new Set(Object.values(got))]
      expect(uniq.length, JSON.stringify(got, null, 2)).toBe(1)
      expect(uniq[0]).toContain('权限')
      // 权限问题不得被说成「未初始化」——那会把 Agent 引向 store init（对权限必然再失败）
      expect(uniq[0], '权限成因不得引导向 store init').not.toContain('store init')
    } finally { execFileSync('chmod', ['755', locked]) }
  })

  it('缺库：所有读命令同一说法，且恢复命令带本次 --db（不是裸命令）', async () => {
    const missing = join(dir, 'nope.duckdb')
    const got = await hintsFor(missing)
    const uniq = [...new Set(Object.values(got))]
    expect(uniq.length, JSON.stringify(got, null, 2)).toBe(1)
    expect(uniq[0]).toContain('store init --db ' + shellArg(missing))
  })

  it('断链符号链接：不得说成「不存在 → 先 store init」（init 拒绝符号链接，形成死循环）', async () => {
    if (process.platform === 'win32') return
    // 2026-11-09 审计实测：statSync 跟随断链抛 ENOENT，旧实现与「路径真不存在」同分支，
    // hint 指向 store init；而 store init 用 lstat 拒绝符号链接 —— 两条 hint 互相矛盾。
    const dangling = join(dir, 'dangling.duckdb')
    execFileSync('ln', ['-s', join(dir, 'nope.duckdb'), dangling])
    const got = await hintsFor(dangling)
    const uniq = [...new Set(Object.values(got))]
    expect(uniq.length, JSON.stringify(got, null, 2)).toBe(1)
    expect(uniq[0]).toMatch(/符号链接/)
    // 不得把用户指回一条必然再失败的命令（「先运行 store init」那种说法）
    expect(uniq[0], '断链的 hint 不得引导先运行 store init').not.toMatch(/请先运行\s*：?\s*qiyu store init/)
  })

  it('ELOOP / ENOTDIR / ENAMETOOLONG：hint 必须按 errno 归因，不得一律说成「权限」', () => {
    if (process.platform === 'win32') return
    // 三个真前置状态（2026-11-07 审查实测的逐字报文见 statFailureHint 的注释）
    const loop = join(dir, 'loop.duckdb')
    execFileSync('ln', ['-s', 'loop.duckdb', loop])
    const notDir = join(dir, 'plain.txt', 'child.duckdb')
    writeFileSync(join(dir, 'plain.txt'), 'x')
    const tooLong = join(dir, 'a'.repeat(300))
    const cases: Array<[string, string, RegExp]> = [
      ['ELOOP', loop, /符号链接成环/],
      ['ENOTDIR', notDir, /不是目录/],
      ['ENAMETOOLONG', tooLong, /路径过长/],
    ]
    for (const [label, path, expected] of cases) {
      out = ''
      expect(statGuard(path), `${label} 应当被前置检查拒绝`).toBe(1)
      const hint = String(errorOf().hint)
      expect(hint, `${label} 的 hint 没点名真正成因：${hint}`).toMatch(expected)
      expect(hint, `${label} 不是权限问题，却说成权限：${hint}`).not.toContain('权限')
    }
  })
})

describe('库结构校验（缺 schema_version）：同一成因同一说法', () => {
  /** 造一个合法 DuckDB 文件（零表）；foreign=true 时建一张别家的表。 */
  async function makeDb(path: string, foreign: boolean): Promise<void> {
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (p: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown> }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(path)
    if (foreign) { const c = await inst.connect(); await c.run('CREATE TABLE someone_else (a INT)') }
    inst.closeSync()
  }

  it('空库（零表）：「空库（无任何表）。请先运行：qiyu store init --db …」——store status 不再说成裸「请运行」', async () => {
    const p = join(dir, 'empty.duckdb')
    await makeDb(p, false)
    const got = await hintsFor(p)
    const uniq = [...new Set(Object.values(got))]
    expect(uniq.length, JSON.stringify(got, null, 2)).toBe(1)
    expect(uniq[0]).toContain('空库（无任何表）')
    expect(uniq[0]).toContain('store init --db ' + shellArg(p))
  })

  it('他人库（有表无 schema_version）：「不是本 CLI 创建的，请换一个 --db…」且**不**引导向 store init', async () => {
    const p = join(dir, 'foreign.duckdb')
    await makeDb(p, true)
    const got = await hintsFor(p)
    const uniq = [...new Set(Object.values(got))]
    expect(uniq.length, JSON.stringify(got, null, 2)).toBe(1)
    expect(uniq[0]).toBe('目标数据库不是本 CLI 创建的，请换一个 --db，指向新的数据库文件路径（旧文件留着排查，不要指回它）')
    // 文件库的措辞必须说文件（且不提「服务端建库」）
    expect(uniq[0]).toContain('请换一个 --db，指向新的数据库文件路径')
    expect(uniq[0]).not.toContain('在服务端新建一个空库')
    // store init 对他人库会再次拒绝（duckdb.ts 的他人库防线）→ 引导过去是死循环
    for (const [name, hint] of Object.entries(got)) {
      expect(hint, `${name} 把他人库引导向 store init`).not.toContain('store init')
      expect(hint, `${name} 把他人库说成需要备份的坏缓存`).not.toContain('备份')
    }
  })

  it('notCliCreatedHint 按库的形态分岔（Claude recheck28 P2-2）：连接串不说「路径」、postgres 才有 search_path', () => {
    // 旧写法一律是「请换 --db 路径」：那里的 --db 是连接串，没有路径可换。
    const pg = notCliCreatedHint('postgres://qiyu-fake@127.0.0.1:1/db')
    // 措辞三支已收口到 output.ts 的 PG_SEARCH_PATH_ALT（recheck28 delta P3-3）—— 这里按
    // **渲染结果**断言，不再各抄一份短句：`--schema 开关不存在` 这条限定语现在三处都在。
    expect(pg).toContain('在服务端新建一个空库（或把连接串的 search_path 指到另一个 schema —— 本 CLI 没有独立的 --schema 开关），再把 --db 换成新库的连接串')
    expect(pg).not.toContain('路径')
    const my = notCliCreatedHint('mysql://qiyu-fake@127.0.0.1:1/db')
    expect(my).toContain('在服务端新建一个空库，再把 --db 换成新库的连接串')
    expect(my).not.toContain('search_path')
    expect(notCliCreatedHint(undefined)).toContain('文件后端换新文件、postgres / mysql 换新库或连接串')
  })

  it('同名不同形的 schema_version（他人工具建的表，缺 version 列）：同样判「不是本 CLI 创建的」', async () => {
    // 2026-11-07 审查实测：旧判据只认表名 —— 这种库放行后 `store status` 在
    // `MAX(version)` 上抛 Binder Error，落 internal「备份重建」，把「不是本 CLI 的库」
    // 说成损坏缓存（还可能让用户去重建别人的库）。
    const p = join(dir, 'foreign-shape.duckdb')
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (q: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown> }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(p)
    const c = await inst.connect()
    await c.run('CREATE TABLE schema_version (version_id INTEGER, applied_at TIMESTAMP)')
    inst.closeSync()
    const got = await hintsFor(p)
    const uniq = [...new Set(Object.values(got))]
    expect(uniq.length, JSON.stringify(got, null, 2)).toBe(1)
    expect(uniq[0]).toContain('不是本 CLI 创建的')
    for (const [name, hint] of Object.entries(got)) {
      expect(hint, `${name} 把同名不同形的他人库说成损坏缓存`).not.toContain('备份')
      expect(hint, `${name} 把它引导向 store init`).not.toContain('store init')
    }
  })

  it('列名大小写变体（"VERSION"/"Version"）是真 schema_version，不得判成他人库（Codex 第十三轮 P2）', async () => {
    // 真机实测（2026-11-09）：`CREATE TABLE schema_version ("VERSION" INTEGER, applied_at
    // TIMESTAMP)` 在 information_schema 里反射为 `VERSION`，而 `SELECT MAX(version)` 照样
    // 解析成功（DuckDB 标识符大小写不敏感）—— 精确小写比较会挡住全部读命令。
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (q: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown> }>; closeSync: () => void }> }
    }
    for (const [file, ddl] of [
      ['upper.duckdb', 'CREATE TABLE schema_version ("VERSION" INTEGER, applied_at TIMESTAMP)'],
      ['camel.duckdb', 'CREATE TABLE schema_version ("Version" INTEGER, applied_at TIMESTAMP)'],
    ] as const) {
      const p = join(dir, file)
      const inst = await mod.DuckDBInstance.create(p)
      const c = await inst.connect()
      await c.run(ddl)
      inst.closeSync()
      // 全部读命令都不得被这条判据拒绝（输出说的是数据/后续错误，而不是「不是本 CLI 创建的」）
      for (const [name, run] of READERS) {
        out = ''
        // 前置检查放行后，命令会继续往下走：空壳库必然在后续 SQL 上出错（命令层归错并退非 0，
        // 个别路径直接抛）—— 这里只关心「说的不是他人库」，其余异常一律吞掉。
        try { await run(p) } catch { /* 放行后的后续失败与本判据无关 */ }
        expect(out, `${name} 把 ${ddl} 判成了他人库：${out.slice(0, 200)}`).not.toContain('不是本 CLI 创建的')
      }
    }
  })

  it('反例：带空格/换名的列仍判他人库（只有大小写变体不可区分，真机实测）', async () => {
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (q: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown> }>; closeSync: () => void }> }
    }
    for (const [file, ddl] of [
      ['space.duckdb', 'CREATE TABLE schema_version (" version" INTEGER, applied_at TIMESTAMP)'],
      ['trail.duckdb', 'CREATE TABLE schema_version ("version " INTEGER, applied_at TIMESTAMP)'],
    ] as const) {
      const p = join(dir, file)
      const inst = await mod.DuckDBInstance.create(p)
      const c = await inst.connect()
      await c.run(ddl)
      inst.closeSync()
      const got = await hintsFor(p)
      for (const [name, hint] of Object.entries(got)) {
        expect(hint, `${name} 对 ${ddl} 必须判他人库`).toContain('不是本 CLI 创建的')
      }
    }
  })
})

describe('单一实现点（漂移守卫）', () => {
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n)
      return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []
    })
  const stripCommentLines = (text: string): string =>
    text.split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n')

  /** 唯一实现点（相对 ROOT）。 */
  const SINGLE_SOURCE = join('src', 'commands', 'store-precheck.ts')
  /** 另两处文案产地（Claude recheck28 P2-2：占名修法与他人库 hint 各有自己的收口点）。 */
  const OUTPUT_SOURCE = 'output.ts'
  const FOREIGN_SOURCE = join('store', 'foreign.ts')

  /**
   * 前置检查的**文案判据**指纹 —— 这些字符串必须只有一处产地。
   * ⚠️ 指纹钉在**面向 Agent 的文案**上（不是函数名）：复制判据的人不会复制函数名，
   * 他会复制那段字符串。
   * 第三项 = 该文案的产地（相对 src/；省略时是 store-precheck.ts）。
   */
  const FINGERPRINTS: Array<[string, RegExp, string?]> = [
    ['缺库 message', /数据库文件不存在：/],
    ['权限 hint', /请检查路径权限（只读命令不需要写权限）/],
    ['目录 hint', /--db 指向的是目录而非数据库文件/],
    ['非普通文件 hint', /--db 指向的不是普通文件/],
    ['结构不完整 message', /数据库结构不完整（缺表）：/],
    // ⚠️ 这条指纹必须**同时**覆盖两种历史写法：正确的「空库（无任何表）。请先运行：」与
    // `store status` 漂移出去的裸「请运行：」（少了成因说明）。只钉前者的话，
    // 把裸写法写回去会让守卫保持绿 —— 那正是本轮修的那个漂移。
    ['store init 恢复命令 hint', /请(?:先)?运行：' \+ storeInitCommand\(/],
    // 占名/库状态停手的修法措辞（此前在四个命令出口各写一份、且一律是只对文件后端成立的
    // 措辞）：只允许出现在 output.ts 的 `rebuildSteps` 里。两个 alternative 都要钉 ——
    // 新写法的唯一产地在 output.ts，旧写法（「先备份旧库文件」）在任何命令文件里出现都是回归。
    ['换库重建 hint 措辞', /换一个 --db 重建|先备份旧库文件/, OUTPUT_SOURCE],
    // 他人库 hint 的措辞：只允许出现在 store/foreign.ts 的 `notCliCreatedHint` 里
    // （第二 alternative 是被订正的旧写法「请换 --db 路径」，对连接串不成立）。
    ['他人库 hint 措辞',
      /目标数据库不是本 CLI 创建的，请换一个 --db|目标数据库不是本 CLI 创建的，请换 --db 路径/, FOREIGN_SOURCE],
    // 占名的首选动作（recheck28 delta P3-2：`object-kinds.ts` 一度把同一句话又写了一遍 ——
    // 两份出处就能各改各的，而注释还宣称「迁移层与命令层同一说法」）。
    ['占名首选动作', /人工处理该对象（改名或删除）/, OUTPUT_SOURCE],
    // postgres 的 search_path 退路（recheck28 delta P3-3：曾有三份措辞不一的副本，
    // 「本 CLI 没有独立的 --schema 开关」这条只对用户有价值的限定只在其中一份里）。
    ['PG search_path 退路', /search_path 指(?:到|向)另一个 schema/, OUTPUT_SOURCE],
  ]
  const DEFAULT_HOME = join('commands', 'store-precheck.ts')

  function scanText(
    text: string, list: Array<[string, RegExp, string?]> = FINGERPRINTS,
  ): Array<{ line: number; why: string; snippet: string }> {
    const lines = stripCommentLines(text).split('\n')
    const hits: Array<{ line: number; why: string; snippet: string }> = []
    for (let i = 0; i < lines.length; i++) {
      const why = list.find(([, re]) => re.test(lines[i]!))?.[0]
      if (why !== undefined) hits.push({ line: i + 1, why, snippet: lines[i]!.trim().slice(0, 120) })
    }
    return hits
  }

  it('除各自的产地文件外，全仓不得再出现这些文案判据', () => {
    // 产地按指纹逐条判（Claude recheck28 P2-2）：前置检查在 store-precheck.ts，
    // 换库重建的措辞在 output.ts 的 `switchDbRebuildHint`，他人库 hint 在
    // store/foreign.ts 的 `notCliCreatedHint`。同一份判据复制到多处，会让同一成因
    // 在不同命令上给出互相矛盾、乃至事实错误的说法。
    const hits = walk(SRC).flatMap((f) => {
      const rel = relative(ROOT, f)
      const applicable = FINGERPRINTS.filter(([, , home]) => rel !== join('src', home ?? DEFAULT_HOME))
      return scanText(readFileSync(f, 'utf8'), applicable).map((h) => ({ file: rel, ...h }))
    })
    const rendered = hits.map((h) => `${h.file}:${h.line}  [${h.why}]  ${h.snippet}`)
    expect(
      rendered,
      '这些地方在复制已经收口的文案 —— 请改用共享实现（src/commands/store-precheck.ts 的'
      + ' statGuard() / schemaVersionMissing()、src/output.ts 的 switchDbRebuildHint()、'
      + ' src/store/foreign.ts 的 notCliCreatedHint()）:\n' + rendered.join('\n'),
    ).toEqual([])
  })

  it('唯一实现点确实在场（防「扫描器扫了个空」——文件被改名/搬走后这条仍须红）', () => {
    for (const [why, re, home] of FINGERPRINTS) {
      const file = join(ROOT, 'src', home ?? DEFAULT_HOME)
      const code = stripCommentLines(readFileSync(file, 'utf8'))
      expect(code, `${file} 缺文案判据「${why}」（扫描器等于没守任何东西）`).toMatch(re)
    }
    const text = readFileSync(join(ROOT, SINGLE_SOURCE), 'utf8')
    expect(text).toMatch(/export function statGuard/)
    expect(text).toMatch(/export function schemaVersionMissing/)
    expect(readFileSync(join(ROOT, 'src', OUTPUT_SOURCE), 'utf8')).toMatch(/export function switchDbRebuildHint/)
    expect(readFileSync(join(ROOT, 'src', FOREIGN_SOURCE), 'utf8')).toMatch(/export function notCliCreatedHint/)
  })

  it('扫描器自身有牙：三个文件里各自那段真实拷贝必须被抓到，合法写法必须放过', () => {
    // ⚠️ 没有这一条，上面的断言可能是「扫了个空」—— 正则退化成永不命中会恒绿。
    const cases: Array<[string, string, number]> = [
      // 事故原文：三份拷贝各自的指纹（逐字取自 2026-10-31 收敛前的源码）
      ['旧 db.ts 权限 hint', "      hint: '请检查路径权限（只读命令不需要写权限）',", 1],
      ['旧 db.ts 非普通文件 hint', "      hint: '--db 指向的不是普通文件，请给出 .duckdb 数据库文件路径',", 1],
      ['旧 store.ts 目录 hint', "      hint: '--db 指向的是目录而非数据库文件，请给出 .duckdb 数据库文件路径' })", 1],
      ['旧 store.ts 空库 hint', "        hint: names.length > 0 ? '目标数据库不是本 CLI 创建的，请换 --db 路径' : '请运行：' + storeInitCommand(config.path) })", 1],
      ['旧缺库 message', "        message: `数据库文件不存在：${path}`,", 1],
      // 合法：调用共享实现
      ['合法 调用 statGuard', "  const guarded = statGuard(resolved.path)", 0],
      // 合法：调用共享实现（6 参形态与当前签名一致 —— recheck27 复评 P3-B 前这里还是
      // 2 参旧样本，虽只是字符串常量、不影响扫描器，但与现实脱节）
      ['合法 用 schemaVersionMissing', "    const missing = schemaVersionMissing(config.path, names, versionColumns, profileFlag, backendFlag, exact)", 0],
      ['合法 取用共享文案常量', "      message: `不是普通文件：${config.path}`, hint: nonRegularFileHint(true) })", 0],
      // 合法：`store init` 自己那条**权限** hint 是另一条规则（父目录无执行权限/链接循环）
      ['合法 init 权限 hint', "          hint: '请检查路径权限（父目录无执行权限/链接循环/路径过长都会导致无法访问）' })", 0],
      // 合法：与前置检查无关的其它「不存在」文案
      ['合法 其它不存在', "    message: `表 ${t} 不存在：${name}`,", 0],
      // recheck28 P2-2 的两条事故文本：占名修法在四个命令出口各写一份（且一律文件型措辞）、
      // 他人库 hint 的「请换 --db 路径」对 postgres / mysql 连接串不成立。
      ['旧 db.ts 占名 hint', "        + '先备份旧库文件，再把 --db 换成新的数据库文件路径跑 '", 1],
      ['旧 他人库 hint 措辞', "export const NOT_CLI_CREATED_HINT = '目标数据库不是本 CLI 创建的，请换 --db 路径'", 1],
      // 合法：改走共享渲染 / 共享函数
      ['合法 走 switchDbRebuildHint', "        + switchDbRebuildHint(opened.dbPath, NON_BASE_OCCUPIED_ACTION, opened)", 0],
      ['合法 走 notCliCreatedHint', "        hint: notCliCreatedHint(path),", 0],
      // recheck28 delta P3-2/P3-3 的两条事故文本：动作字面在迁移层又写一遍、search_path 括注
      // 在别人文件里各写一份（措辞还不一致）。合法写法是引用常量，所以计数必须是 0。
      ['旧 object-kinds 写死动作', "    '人工处理该对象（改名或删除）', recovery)", 1],
      ['旧 foreign 自己写 search_path', "    const alt = isPostgresUri(path) ? '（或把连接串的 search_path 指向另一个 schema）' : ''", 1],
      ['合法 引用常量', "    NON_BASE_OCCUPIED_ACTION, recovery)", 0],
      ['合法 引用 search_path 常量', "    const alt = isPostgresUri(path) ? PG_SEARCH_PATH_ALT : ''", 0],
    ]
    for (const [label, text, want] of cases) {
      expect(scanText(text).length, `${label}：${text}`).toBe(want)
    }
    // 注释里的反例不得算违规（各文件大量引用旧写法做说明）
    expect(scanText("// 旧写法：'请检查路径权限（只读命令不需要写权限）'\nconst a = 1").length,
      '注释里的反例被当成了实现').toBe(0)
  })

  it('判据只按 `stat` 的实际结果分形：`nonRegularFileHint` 是两条文案的唯一选择点', async () => {
    // 结构断言：目录与非目录必须落到**不同**文案上。合并成一条即本轮修的缺陷复发
    // （FIFO 会说「是目录」）。
    expect(DIRECTORY_DB_HINT).not.toBe(NON_REGULAR_DB_HINT)
    const src = readFileSync(join(ROOT, SINGLE_SOURCE), 'utf8')
    expect(src, '`nonRegularFileHint` 必须真的按 isDirectory 分形')
      .toMatch(/return isDirectory \? DIRECTORY_DB_HINT : NON_REGULAR_DB_HINT/)
  })

  it('store 层测试不得在进程内裸调 CLI 出口 `thrownToExit`（Claude recheck28 P3-4）', () => {
    // `thrownToExit` 经 `fail()` 往 **stdout** 写 `{"ok":false,…}` 信封。store 层用例只验
    // kind→退出码，裸调它 = 每条用例往 CI 日志打一封看起来像真实错误的 JSON。
    // 唯一入口是 `tests/helpers/cli-exit.ts` 的 `exitCodeOf`（内部带捕获 + writes 断言）。
    const BARE_CLI_EXIT = /\bthrownToExit\(/
    const helper = join(ROOT, 'tests', 'helpers', 'cli-exit.ts')
    const offenders = walk(join(ROOT, 'tests', 'store'))
      .filter((f) => BARE_CLI_EXIT.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
    expect(offenders, '这些地方在进程内裸调 CLI 出口，信封会打进真 stdout').toEqual([])
    // 扫描判据自带最小反例：去掉捕获的写法必须命中，走 helper 的写法必须放过
    // （否则「恒绿的守卫」等于没守 —— 本轮 P2-2 的同一条教训）。
    expect(BARE_CLI_EXIT.test('expect(thrownToExit(err)).toBe(1)'),
      '裸调形态没被抓到').toBe(true)
    expect(BARE_CLI_EXIT.test('expect(exitCodeOf(err)).toBe(1)'),
      'helper 形态被误判').toBe(false)
    // helper 本身必须真的带捕获（否则上面的清单只是把噪音挪进一个文件）
    const helperSrc = readFileSync(helper, 'utf8')
    expect(helperSrc, 'exitCodeOf 少了捕获句柄').toMatch(/startCapture\(\)/)
    expect(helperSrc, 'exitCodeOf 少了 writes 断言').toMatch(/cap\.writes/)
  })

  it('sync 图例不再逐字引用某一种重建措辞（recheck28 delta P2-1）', () => {
    // `3841b28` 让 `write_failed` 的 detail 按库形态分岔，但描述 detail 的那份图例还写着
    // 「备份旧库 → 换新路径 store init → sync run」—— 对 postgres / mysql 那句永远不会出现，
    // Agent 会去 detail 里找一句不存在的话，还被引导去「备份」一个没有本地文件的库。
    const KEY = 'tasks[].gaps[].detail'
    const run = runFieldNotes()[KEY] ?? ''
    const status = statusFieldNotes()[KEY] ?? ''
    expect(run, 'sync run 的图例缺该键').not.toBe('')
    const MARK = '⚠️ `write_failed`'
    expect(run.slice(run.indexOf(MARK)), '两份图例又开始各写一份').toBe(status.slice(status.indexOf(MARK)))
    for (const [name, note] of [['sync run', run], ['sync status', status]] as const) {
      expect(note, `${name} 的图例写死了文件型那句`).not.toMatch(/备份旧库 ?→ ?换新路径/)
      expect(note, `${name} 的图例没把动作指回 detail`).toContain('完整重建命令')
    }
    // README 的 gaps 图例与字段说明同样不得逐字引用一种措辞
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
    expect(readme, 'README 引用了 detail 不会产出的一句').not.toMatch(/备份旧库 ?→ ?换新路径/)
    expect(readme, 'README 仍把重建说成只有文件形态').not.toMatch(/需换新路径重建库再 `sync run`/)
    // recheck28 delta2 P3-3：图例用「」引用的短语必须是 detail 的真实子串 —— 旧句
    // 「库里的同名对象不是基表（view 等）」在 detail 里找不到，Agent 会去搜一句不存在的话。
    const PHRASE = '在库里不是基表（view 等，写入被库拒绝）'
    expect(run).toContain(PHRASE)
    expect(readme).toContain(PHRASE)
    const engineSrc = readFileSync(join(ROOT, 'src', 'sync', 'engine.ts'), 'utf8')
    expect(engineSrc, 'detail 的产出源已改措辞，图例引用必须同步').toContain(PHRASE)
  })
})


// CodeRabbit + Codex PR#78：`OBJECT_KINDS_SQL` 是全目录扫描，`SandboxSession.run` 缺省只回
// 1000 行（实测 1125 个对象的库 → 1000 行 + truncated: true），排在截断之后的表会被误报成
// 「缺表」。沙箱路径的目录读取一律走 `catalogRows()`：显式放大上限 + 截断即拒。
describe('catalogRows（沙箱路径的目录读取唯一入口）', () => {
  it('显式传最大上限（缺省 1000 行会截断全目录扫描）', async () => {
    const run = vi.fn(async () => ({ rows: [], truncated: false }))
    await catalogRows({ run }, 'SELECT 1')
    expect(run).toHaveBeenCalledWith('SELECT 1', { limit: CATALOG_ROW_LIMIT, params: [] })
  })

  it('截断 → 抛 internal，不把截断页当完整目录（会把存在的表说成缺失）', async () => {
    const run = async () => ({ rows: [{ table_name: 'a' }], truncated: true })
    await expect(catalogRows({ run }, 'SELECT 1')).rejects.toMatchObject({ kind: 'internal' })
  })

  it('未截断 → 返回行', async () => {
    const run = async () => ({ rows: [{ table_name: 'a' }], truncated: false })
    expect(await catalogRows({ run }, 'SELECT 1')).toEqual([{ table_name: 'a' }])
  })
})

// CodeRabbit + Codex PR#78 第二轮：`catalogRows` 只收编了四条命令里的目录读取，但经
// `openGuardedSession` 的那一次**存在性预检**（`db.ts` 读全库表名交给 `schemaVersionMissing`）
// 仍是裸 `session.run()` 缺省 1000 行 —— `query` / `stats` / `db` 全部经它。真库的
// `information_schema.tables` **按创建顺序**返回（探针实测、SQL 无 `ORDER BY`）：先建 1100 张
// 无关表、再建 `schema_version`，它就排在第 1001 行之后，正常库会被说成
// 「数据库结构不完整（缺表）」（对已有数据的库是错误建议）。
// 用真库造（不替身任何模块）：先建本 CLI 的声明表（含 `schema_version`），再把目录撑到
// `CATALOG_ROW_LIMIT` 之上，跑三条经 `openGuardedSession` 的读命令。
const GUARD_READERS: Array<[string, (db: string) => Promise<number>]> = [
  ['db tables', (db) => dbCommand(['tables', '--db', db])],
  ['query', (db) => queryCommand(['--sql', 'SELECT 1', '--db', db])],
  ['stats fields', (db) => statsCommand(['fields', 'daily_overview', '--db', db])],
]
describe('openGuardedSession 的存在性预检同样走 catalogRows（截断不得说成缺表）', () => {
  /**
   * ⚠️ 探针实测（2026-11-15）：DuckDB 的 `information_schema.tables` 在本机**不按建表顺序**
   * 返回 —— `schema_version` 与 `tickets` 这类名字按字典序夹在中间，先建它们后建 1100 张
   * `zz_*` 时 `schema_version` 仍在首页。所以「把它挤出首页」在本机造不出来；它能挡住的是
   * 「截断页被当成完整目录」：1100 张无关表被挤出后，`db tables` 的「库中有而声明无」清单
   * 会少报（那是 `actual` 那条读，与存在性预检同一条 SQL）。本用例钉的是**截断即拒**：
   * 目录一旦超过上限，读命令给 internal 并点名截断，而不是在截断页上做判定。
   */
  const buildBigStore = async (path: string): Promise<void> => {
    // 先走**正规初始化**（`init()` 跑完全部迁移、`schema_version` 有真实记录），保证夹具
    // 在任何库结构校验下都是合法库；再把无关表拉到 `CATALOG_ROW_LIMIT` **之上**。
    // ⚠️ 不能用「只跑 DDL」的夹具：那样既没迁移记录也没 `init()` 的副作用，用例红了分不清
    // 是截断还是「初始化元数据缺失」（CodeRabbit PR#78 第三轮 major）。
    const s: Store = await createDuckDbStore(
      { backend: 'duckdb', path, readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    try {
      await s.init()
      for (let i = 0; i < CATALOG_ROW_LIMIT + 100; i++) {
        await s.query(`CREATE TABLE "zz_unrelated_${String(i).padStart(5, '0')}" (id INTEGER)`)
      }
    } finally {
      await s.close()
    }
  }

  // ⚠️ 显式放宽到 120s（2026-11-16 实测）：本用例要真造 CATALOG_ROW_LIMIT+100 张表，
  // 本机负载 800+ 时 30s 默认超时必爆。造大夹具的固有代价，不是回归。
  it('目录超过上限 → 三条命令都报 internal 且点名截断（不在截断页上判定）',
    { timeout: 120_000 }, async () => {
    const db = join(dir, 'big.duckdb')
    await buildBigStore(db)
    // 夹具自证（CodeRabbit PR#78 第三轮 major）：库已正规初始化（`init()` 跑完迁移），
    // 所以下面三条失败只能是**截断**。前置断言：同一个库上 `db tables` 报 `internal` + 「截断」。
    out = ''
    expect(await dbCommand(['tables', '--db', db]), '夹具未走到截断分支:\n' + out).toBe(1)
    expect(String(errorOf().message)).toContain('截断')
    for (const [name, run] of GUARD_READERS) {
      out = ''
      expect(await run(db), `${name} 应在截断时 fail-closed（而不是按截断页判定）`).toBe(1)
      const err = errorOf()
      expect(err.kind, `${name}：\n${out}`).toBe('internal')
      expect(String(err.message)).toContain('截断')
      expect(String(err.message), `${name} 不得把正常库说成缺表`).not.toContain('缺表')
    }
  })

})
