// tests/missing-table-causes.test.ts —— 「声明有而库中无」的成因与对策只许有一处实现
// （2026-10-29）。
//
// 背景：同一事实有六个出口——`db tables` 的 warning、`db describe` 的 warning、
// `query --table` 与 `stats fields` 的 hint、`store status` 与 `store init` 的 warning。前三个出口写对了（迁移未跑完 → store init
// 可补；迁移完成后表被删 → store init 不会重建，需重建库），只有 `db describe` 独立写成
// 「未同步或未建库」——**两个成因都到不了该分支**（真库实测）：
//   · 已 store init、从未同步的库：25 张声明表全在（row_count=0，无缺表警告）；
//     `sync run` 自身也先调 store.init()；
//   · 库文件不存在或零表：`openGuardedSession` 早已报 store_not_initialized。
// Agent 照旧文案会去「同步一次」——实测对删掉的表只会 Catalog Error，修不好。
//
// 本文件两层守卫：
//   ① 行为层：真 DuckDB 上删表，六个出口必须给出同一份成因与对策（且不得声称「未同步」）；
//   ② 漂移层：成因文案的字符串字面量只许出现在 `src/query/errors.ts` 的
//      MISSING_TABLE_CAUSES——谁再拷贝一份到别处，直接红。
// ⚠️ 边界（诚实记录）：①证明运行时输出，②只是**文本**判据，回答「文案是不是还只有
// 一个实现」，证明不了别处没有语义等价但措辞不同的错误断言。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from './helpers/capture.js'
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shellArg } from '../src/core/shell.js'
import { dbCommand } from '../src/commands/db.js'
import { queryCommand } from '../src/commands/query.js'
import { statsCommand } from '../src/commands/stats.js'
import { storeCommand } from '../src/commands/store.js'
import { createDuckDbStore } from '../src/store/duckdb.js'
import { missingTableCauses } from '../src/query/errors.js'
import type { Store } from '../src/store/types.js'

// DuckDB 冷启动偶发 >5s（与 tests/commands/db.test.ts 同款放宽）。
// 源码文本扫描（全仓 AST/文本扫）属仓库既定的负载敏感类，按扫描类用例统一预算
// 120s（2026-12-08 标定，见 HANDOFF「扫描类用例显式超时」）；15s 在本机 loadavg
// 170–258 下被顶穿（2026-12-14）。
vi.setConfig({ testTimeout: 120_000 })

let dir = ''
let out = ''
const dbPath = (): string => join(dir, 'q.db')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-mtc-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', dir)   // 隔离真实 ~（配置文件与默认库路径都走 HOME）
  vi.stubEnv('USERPROFILE', dir)
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const meta = (): Record<string, unknown> => JSON.parse(out).meta
const errorOf = (): Record<string, unknown> => JSON.parse(out).error

/** 建库并跑完全部迁移（25 张声明表），不写入任何行、不跑同步。 */
async function initOnly(): Promise<Store> {
  const s = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  await s.init()
  return s
}

describe('缺表成因的行为口径（真 DuckDB）', () => {
  it('「未同步」不产生缺表：只 store init 从未同步，db describe 无缺表警告、row_count=0', async () => {
    const s = await initOnly()
    await s.close()

    expect(await dbCommand(['describe', 'sessions', '--db', dbPath()])).toBe(0)
    const warnings = (meta().warnings ?? []) as string[]
    expect(warnings.join('\n')).not.toMatch(/不存在/)
    expect((JSON.parse(out).data as { row_count: number }).row_count).toBe(0)
  })

  it('表被删后，六个出口给同一份成因与对策（store status / store init 曾完全静默）', async () => {
    // 选 daily_overview：stats fields 的闭集只收报表表（sessions 会先被用法校验拒绝）
    const s = await initOnly()
    try { await s.query('DROP TABLE "daily_overview"') } finally { await s.close() }

    const texts: Array<[string, string]> = []

    // ① db tables → meta.warnings
    expect(await dbCommand(['tables', '--db', dbPath()])).toBe(0)
    texts.push(['db tables', ((meta().warnings ?? []) as string[]).join('\n')])

    // ② db describe → meta.warnings
    out = ''
    expect(await dbCommand(['describe', 'daily_overview', '--db', dbPath()])).toBe(0)
    texts.push(['db describe', ((meta().warnings ?? []) as string[]).join('\n')])

    // ③ query --table → error.hint（退出码 1：环境问题，不是用法问题）
    out = ''
    expect(await queryCommand(['--table', 'daily_overview', '--db', dbPath()])).toBe(1)
    texts.push(['query --table', String(errorOf().hint) + String(errorOf().message)])

    // ④ stats fields → error.hint
    out = ''
    expect(await statsCommand(['fields', 'daily_overview', '--db', dbPath()])).toBe(1)
    texts.push(['stats fields', String(errorOf().hint) + String(errorOf().message)])

    // ⑤⑥ store status / store init → meta.warnings
    // ⚠️ 这两个出口 2026-11-02 之前**只有一半**：它们只报「库中有而声明无」，
    // 声明表被删时零 warnings、`ok:true` —— 同一库同一时刻，`db tables` 在警告、
    // `store status` 说没事，而 README 恰恰教 Agent「数量不等时先读 warnings」。
    for (const [where, argv] of [['store status', ['status']], ['store init', ['init']]] as const) {
      out = ''
      expect(await storeCommand([...argv, '--db', dbPath()])).toBe(0)
      texts.push([where, ((meta().warnings ?? []) as string[]).join('\n')])
    }

    for (const [where, text] of texts) {
      // 六个出口必须逐字共用同一份成因与对策（拷贝漂移在这里暴露）
      expect(text, `${where} 未使用共享的 missingTableCauses`).toContain(missingTableCauses(dbPath()))
      // 错误成因不得复活：删表与「未同步」无关，Agent 不该被指去跑同步。
      // 用宽判据（只要出现「未同步」就红），防止把「未同步或未建库」改写成
      // 「可能未同步」这类同义复活。
      expect(text, `${where} 仍在声称「未同步」`).not.toMatch(/未同步/)
      // 真正的修复路径必须在场，且必须先备份（重建库是破坏性动作：未声明表与
      // 超出 API 回补窗口的本地历史删了就回不来）
      expect(text, `${where} 缺少「store init 不会重建」的对策`).toContain('store init 不会重建该表')
      expect(text, `${where} 缺少「需重建库」的修复路径`).toContain('需重建库')
      expect(text, `${where} 未要求重建前先备份`).toContain('先备份库文件')
      // 恢复命令必须指向本次的库：hint 会出现在 `--db <自定义路径>` 的输出里，
      // 只说「运行 qiyu store init」会让 Agent 初始化默认库，选中的库依然缺失
      expect(text, `${where} 的恢复命令未带本次的 --db`).toContain('--db ' + shellArg(dbPath()))
      // 缺表的表名必须点名（不能只说「有表缺失」）。⚠️ query/stats 的出口是 error.hint，
      // 表名在**同一条错误的 message** 里（`表 daily_overview 不存在`），不在 hint —— 故
      // 对 warning 出口断言 hint 文本，对 hint 出口断言整条错误（message + hint）。
      expect(text, `${where} 未点名缺失的表`).toContain('daily_overview')
    }
  })
})

describe('服务器型后端的缺表对策（纯函数口径）', () => {
  const PG = 'postgres://u:secret@127.0.0.1:5432/db'
  const MY = 'mysql://u:secret@127.0.0.1:3306/db'

  it('postgres：换库与 search_path 两种替代都给，且不回显连接串', () => {
    const text = missingTableCauses(PG)
    expect(text).toContain('需换一个库')
    expect(text).toContain('在服务端新建一个空库（或把连接串的 search_path 指到另一个 schema —— 本 CLI 没有独立的 --schema 开关），再把')
    expect(text, '换新库同样会丢本地历史，这条必须说').toContain('切换前先备份或保留原库')
    expect(text).toContain('（把 <新连接串> 整段替换成新连接串，不要指回原库）')
    expect(text).not.toContain('需重建库')
    expect(text).not.toContain('secret')
  })

  it('带档名时同句两条命令都要带 --profile（recheck28 delta P3-4：此前只有 sync run 带）', () => {
    // `storeInitCommand` 自己的注释写着「档名随路径一起带出：store init 也要落
    // profiles.<name>.robots / store.options，重建出的库才是同一组数据」——只给 sync run
    // 带档名，等于让 Agent 照 hint 建出一个**另一档**的库再同步到本次的档上。
    // ⚠️ 断言用**计数**而不是「包含」：文件分支里有两条 store init（「可补建迁移」与「删除并
    // 重新建」），只断言包含时，把其中一条的档名删掉照样绿 —— 本轮故障注入实测踩到过
    //（B1 变异：head 那条退回 undefined，`toContain` 被第二条满足）。
    const count = (s: string, sub: string): number => s.split(sub).length - 1
    const pg = missingTableCauses(PG, 'alpha', 'postgres')
    expect(count(pg, "qiyu store init --db '<新连接串>' --profile alpha --backend postgres")).toBe(1)
    expect(count(pg, "qiyu sync run --db '<新连接串>' --profile alpha --backend postgres")).toBe(1)
    const file = missingTableCauses('/tmp/qiyu-fake.duckdb', 'alpha', 'duckdb')
    // 参数按 shell 方言引号化：无需转义的路径不加引号（`shellArg` 的既有口径），
    // 这里要钉的是**两条命令都带 --profile**，不是引号形态。
    expect(count(file, 'qiyu store init --db /tmp/qiyu-fake.duckdb --profile alpha --backend duckdb'),
      '文件分支两条 store init 都要带档名').toBe(2)
    expect(count(file, 'qiyu sync run --db /tmp/qiyu-fake.duckdb --profile alpha --backend duckdb')).toBe(1)
    expect(file, '连接串形态的措辞不得落到文件库上').not.toContain('在服务端新建一个空库')
  })

  it('mysql：只给「换库」，不得提 search_path（MySQL 没有这层可选范围；CodeRabbit recheck27 复审 minor）', () => {
    const text = missingTableCauses(MY)
    expect(text).toContain('需换一个库')
    expect(text).toContain('在服务端新建一个空库，再把')
    expect(text, '换新库同样会丢本地历史，这条必须说').toContain('切换前先备份或保留原库')
    expect(text).not.toContain('search_path')
    expect(text).not.toContain('需重建库')
    expect(text).not.toContain('secret')
  })
})

describe('缺表成因的漂移守卫（源码文本）', () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
  const SRC = join(ROOT, 'src')
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n)
      return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []
    })
  /** 抹掉行首整行注释与块注释行（与 `empty-string-single-source.test.ts` 同一约定）。 */
  const stripCommentLines = (text: string): string =>
    text.split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n')

  it('成因与对策的字符串只在 src/query/errors.ts（其余出口必须 import，不得拷贝）', () => {
    const phrases = ['store init 不会重建该表', '需重建库：先备份库文件']
    const offenders: string[] = []
    for (const f of walk(SRC)) {
      const rel = relative(SRC, f)
      const code = stripCommentLines(readFileSync(f, 'utf8'))
      for (const p of phrases) {
        if (code.includes(p) && rel !== join('query', 'errors.ts')) offenders.push(`${rel} 含「${p}」`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('「未同步或未建库」这个错误成因不得再出现在任何输出字符串里（注释除外）', () => {
    // 该短语允许留在注释里（记录本次修正的来龙去脉），但一旦回到字符串字面量
    // 就会重新出现在 Agent 的输出里。
    const offenders = walk(SRC)
      .filter((f) => stripCommentLines(readFileSync(f, 'utf8')).includes('未同步或未建库'))
      .map((f) => relative(SRC, f))
    expect(offenders).toEqual([])
  })

  it('自检：守卫真能抓到拷贝（合成文本）', () => {
    // 防止 stripCommentLines / 短语失配把守卫悄悄变成永远为真
    const bogus = [
      "const hint = '若迁移已完成而表被删或损坏，store init 不会重建该表'",
      "const w = '需重建库：先备份库文件，再删除并重新 qiyu store init、重新同步'",
    ].join('\n')
    expect(stripCommentLines(bogus).includes('store init 不会重建该表')).toBe(true)
    expect(stripCommentLines(bogus).includes('需重建库：先备份库文件')).toBe(true)
    // 注释行必须被抹掉（否则本仓库自己的解释性注释会误报）
    expect(stripCommentLines('// 旧文案「未同步或未建库」').includes('未同步或未建库')).toBe(false)
    expect(stripCommentLines(' * 旧文案「未同步或未建库」').includes('未同步或未建库')).toBe(false)
  })
})
