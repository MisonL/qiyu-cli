// tests/commands/store.test.ts
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { storeCommand } from '../../src/commands/store.js'
import { dbCommand } from '../../src/commands/db.js'
import { syncCommand } from '../../src/commands/sync.js'
import { TABLES } from '../../src/store/schema.js'
import { spawnLockHolder, lockVerdict, terminateHolder, LOCK_BUDGET_MS } from '../helpers/lock-holder.js'

// 本机首个 DuckDB 打开在外部负载下要 19–21s（既有记录）：5s 默认会随机把 init/status
// 类用例判红。与同目录 db.test.ts / stats.test.ts 的显式预算同一做法。
vi.setConfig({ testTimeout: 30_000 })

/** terminateHolder的测试侧包装：清理未确认时**保留夹具目录**——不得在可能仍开着的库
 *文件上执行删除；目录留到下一用例开始时由 beforeEach复位（CR第六十七轮 major）。 */
const terminateConfirmed = async (h: import('node:child_process').ChildProcess | undefined): Promise<void> => {
 try { await terminateHolder(h) } catch (e) { keepFixtureDir = true; throw e }
}
let dir = '', out = '', err = ''
// ⚠️清理未确认时保留目录（见 terminateConfirmed）。
let keepFixtureDir = false
const dbPath = (): string => join(dir, 'q.db')
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-cmd-'))
  out = ''; err = ''
  captureSinks((s) => { out += s }, (s) => { err += s })
  vi.stubEnv('HOME', dir)   // 隔离真实 ~
  vi.stubEnv('USERPROFILE', dir)
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); if (keepFixtureDir) { keepFixtureDir = false; return } rmSync(dir, { recursive: true, force: true }) })
const data = (): Record<string, unknown> => JSON.parse(out).data

describe('store init', () => {
  // ⚠️ 偏离声明：本用例 vitest 超时从默认 5s 提到 40s —— 偶发（实测约 1/10）rw close
  // 后文件锁释放有延迟，紧接的 ro 打开撞锁走 30s 退避；超时会让未决的 stdout 写入
  // 污染下一用例（双行 JSON 级联）。若真撞锁，status 返回 store_locked，断言仍会红，
  // 不会静默。
  it('internal 兜底端到端：status 撞执行期错误 → 1 + internal + 中文包装不裸透（验收 54，I 组 H1）', { timeout: 40000 }, async () => {
    // 用 vi.doMock 替换 openStore，把注入英文执行期错误的 store 交给 status ——
    // thrownToExit 的「无 kind」分支被端到端钉住：退出码 1、kind=internal、
    // message 是「存储操作失败（底层：…）」中文包装形态、hint 中性（不含「写入」）。
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    out = ''; err = ''
    // 动态 import 使 doMock 生效（storeCommand 内部的 openStore 从 index.js 来）
    // ⚠️ J-M2 实测裁决：doMock + 动态 import 在 vitest 2.1.9 下依赖「doMock 后动态
    // import 重新求值模块链」。首跑发现 mock 未生效（顶层静态 import 已求值模块链），
    // 按 brief 预案在 doMock 前加 vi.resetModules() 再动态 import —— 不改 store.ts 实现。
    vi.resetModules()
    vi.doMock('../../src/store/index.js', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../../src/store/index.js')>()
      const { createDuckDbStore } = await import('../../src/store/duckdb.js')
      return {
        ...orig,
        openStore: async (cfg: unknown, mode: unknown) => {
          const s = await createDuckDbStore(cfg as never, mode as never)
          // 注入英文执行期错误（无 kind —— 模拟 DuckDB 原生错误穿过 thrownToExit）
          vi.spyOn(s as unknown as { execSql: (sql: string) => Promise<unknown> }, 'execSql')
            .mockRejectedValue(new Error('Constraint Error: NOT NULL constraint failed'))
          return s
        },
      }
    })
    // 动态 import 使 doMock 生效（storeCommand 内部的 openStore 从 index.js 来）
    // ⚠️ J-M2 实测裁决：doMock + 动态 import 在 vitest 2.1.9 下依赖「doMock 后动态
    // import 重新求值模块链」。若首跑发现 mock 未生效（e.kind 是 store_not_initialized
    // 而非 internal），先在 doMock 前加 `vi.resetModules()` 再动态 import——不要去改
    // store.ts 实现（mock 未生效的表象与 internal 分支缺陷同形，改实现无解）。
    const { storeCommand: mockedCommand } = await import('../../src/commands/store.js')
    try {
      expect(await mockedCommand(['status', '--db', dbPath()])).toBe(1)
      const e = JSON.parse(out).error
      expect(e.kind).toBe('internal')
      expect(e.code).toBe('internal')
      expect(e.message).toMatch(/存储操作失败（底层：.*Constraint Error/)
      expect(e.hint).not.toMatch(/写入/)
      // ⚠️ 2026-11-07 审查：失败的命令是 `store status`，hint 却让人「用 qiyu store status
      // 检查数据库状态」—— 让 Agent 重跑刚失败的同一条命令即死循环。
      expect(e.hint, 'hint 不得指向刚失败的同一条命令').not.toMatch(/用 qiyu store status/)
      // 但必须给出可执行动作：换 --db 验证 + 备份后新路径重建
      expect(e.hint).toContain('--db')
      expect(e.hint).toContain('qiyu store init')
    } finally {
      vi.doUnmock('../../src/store/index.js')
      vi.restoreAllMocks()
    }
  })

  // Codex PR#74 第三轮 P1：基表 COUNT 失败曾被降级成 warning + 退出码 0（本轮复核引入的
  // 过度兜底）。view 已在计数前按类型排除，走到 COUNT 的都是基表 —— 数不出来是真错，
  // 按 spec §8.2「DuckDB 执行期错误 → internal / 退出码 1」如实失败。
  it('基表计数失败 → 1 + internal，不得以 0 + warning 返回不完整结果', { timeout: 40000 }, async () => {
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    out = ''; err = ''
    vi.resetModules()
    vi.doMock('../../src/store/index.js', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../../src/store/index.js')>()
      const { createDuckDbStore } = await import('../../src/store/duckdb.js')
      return {
        ...orig,
        openStore: async (cfg: unknown, mode: unknown) => {
          const s = await createDuckDbStore(cfg as never, mode as never)
          // 只让计数失败：information_schema / MAX(version) 那条 query 照常
          vi.spyOn(s, 'count').mockRejectedValue(new Error('IO Error: Could not read enough bytes from file'))
          return s
        },
      }
    })
    const { storeCommand: mockedCommand } = await import('../../src/commands/store.js')
    try {
      expect(await mockedCommand(['status', '--db', dbPath()])).toBe(1)
      expect(JSON.parse(out).error.kind).toBe('internal')
    } finally {
      vi.doUnmock('../../src/store/index.js')
      vi.restoreAllMocks()
    }
  })

  it('退出码 0、输出六字段', async () => {
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    const d = data()
    expect(d.path).toBe(dbPath())
    expect(d.backend).toBe('duckdb')
    expect(typeof d.config_path).toBe('string')
    expect(d.config_exists).toBe(false)
    expect(d.schema_version).toBe(10)
    expect(d.tables).toEqual(['daily_overview', 'knowledge_categories', 'knowledge_items',
      'knowledge_points', 'order_performance', 'robot_summary',
      'schema_version', 'sessions', 'staff', 'staff_attendance', 'staff_group_members',
      'staff_groups', 'staff_quality', 'staff_salary_detail', 'staff_satisfaction',
      'staff_workload', 'sync_gaps', 'sync_state', 'tags', 'ticket_categories', 'ticket_logs',
      'ticket_template_fields', 'ticket_templates', 'tickets', 'transfer_human'])
  })

  it('声明的表被换成同名 view → init 的 tables 不得把它当自己的表（与 status 同口径）', async () => {
    // 2026-11-14（PR #74 合并后自查）：`store.tables()` 来自 `information_schema`，把 view
    // 也算作表 —— init 的成功输出于是把一条 view 列进自己的 tables 清单（实测），而
    // `store status` 早已「只数基表、同名 view 进 warnings」。三处清单必须同口径，
    // 否则 README 的「两边数量应当一致」就是假话。
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(dbPath())
    const conn = await inst.connect()
    await conn.run('CREATE TABLE "aux_tbl" (id VARCHAR)')
    await conn.run('DROP TABLE "tags"')
    await conn.run('CREATE VIEW "tags" AS SELECT * FROM "aux_tbl"')
    conn.closeSync(); inst.closeSync()

    out = ''
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    const d = data()
    expect(d.tables as string[], '不是基表的同名对象不得进 tables').not.toContain('tags')
    const text = (JSON.parse(out).meta.warnings as string[]).join('\n')
    expect(text, '必须点名「不是基表」并包含该名字').toMatch(/不是基表/)
    expect(text).toContain('tags')
  })

  it('同名 view 只差大小写（"TAGS"）也必须被认出、不得计数（Codex PR#76）', async () => {
    // DuckDB 标识符大小写不敏感：`"TAGS"` view 会被 `"tags"` 解析到并执行（实测
    // `SELECT COUNT(*) FROM "tags"` 执行的就是它），而元数据里的名字保留 `TAGS`。
    // 精确字符串比较会漏掉它 —— 底表被删时 status 仍会落 internal、init 仍会把它列进 tables。
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(dbPath())
    const conn = await inst.connect()
    await conn.run('CREATE TABLE "aux_tbl" (id VARCHAR)')
    await conn.run('DROP TABLE "tags"')
    await conn.run('CREATE VIEW "TAGS" AS SELECT * FROM "aux_tbl"')
    await conn.run('DROP TABLE "aux_tbl"')
    conn.closeSync(); inst.closeSync()

    // status：view 本体不得被执行（底表已删 → 一执行就 Catalog Error）
    out = ''
    expect(await storeCommand(['status', '--db', dbPath()])).toBe(0)
    const s = data()
    expect((s.tables as Array<{ name: string }>).map((t) => t.name)).not.toContain('tags')
    expect((JSON.parse(out).meta.warnings as string[]).join('\n')).toContain('TAGS')

    out = ''
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    // ⚠️ 断言用**归位后的声明名**（`tags`）：`store.tables()` 已把库里的原样名归位成声明名
    // （`"TAGS"` → `tags`），init 清单里根本没有 `TAGS` 这一项，拿它断言恒真、形同虚设。
    expect(data().tables as string[], '同名 view（大小写变体）不得进 init 的 tables').not.toContain('tags')
    expect((JSON.parse(out).meta.warnings as string[]).join('\n'),
      '它必须被点名为「不是基表」并点名类型').toContain('类型 VIEW')
  })

  it('未声明的 view：两段 warnings 都点名它，括注不得说「不参与声明比对」（Claude recheck27 P3-2）', async () => {
    // 实测：`store status` 的「库中有而声明无」按名字比对、不区分类别，未声明的 view 会
    // 同时出现在非基表段。第二段的括注必须如实说明这一点 —— 写成「不参与声明比对」与
    // 同一份 warnings 里的第一段（那正是比对结果）自相矛盾。
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(dbPath())
    const conn = await inst.connect()
    await conn.run('CREATE VIEW "user_view" AS SELECT 1 AS x')
    conn.closeSync(); inst.closeSync()

    out = ''
    expect(await storeCommand(['status', '--db', dbPath()])).toBe(0)
    const warns = JSON.parse(out).meta.warnings as string[]
    const undeclared = warns.find((w) => w.startsWith('库中有而声明无')) ?? ''
    const nonBase = warns.find((w) => w.startsWith('库中另有未声明的非基表对象')) ?? ''
    expect(undeclared, '第一段（比对结果）必须列它').toContain('user_view')
    expect(nonBase, '第二段必须点名并带类型').toMatch(/user_view（类型 VIEW）/)
    expect(nonBase, '不得声称不参与声明比对').not.toContain('不参与声明比对')
    expect(nonBase, '要如实说明它与第一段是同一批').toContain('同时列在「库中有而声明无」')
  })

  it('重复 init 幂等（验收 41 + 18：schema_version 不变）', async () => {
    await storeCommand(['init', '--db', dbPath()])
    const v1 = data().schema_version
    out = ''   // ⚠️ 本用例两次 init 各写一行 JSON；不清 out 则 data() 的 JSON.parse 撞第二行
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    expect(data().schema_version).toBe(v1)
  })

  it('不创建配置文件（验收 45：文件系统事实，非字段自洽）', async () => {
    vi.stubEnv('HOME', dir)
    vi.stubEnv('USERPROFILE', dir)
    await storeCommand(['init', '--db', dbPath()])
    expect(data().config_exists).toBe(false)
    // 直接断言文件系统：配置文件不存在（若实现误创建则此处必红）
    expect(existsSync(join(dir, '.config', 'qiyu', 'config.json'))).toBe(false)
  })
})

describe('store status', () => {
  it('未初始化 → 1 + store_not_initialized + hint 含 store init', async () => {
    expect(await storeCommand(['status', '--db', dbPath()])).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint).toMatch(/store init/)
  })

  it('成功路径含六字段与 tables[{name,rows}]，且无 locked 字段', async () => {
    await storeCommand(['init', '--db', dbPath()])
    out = ''
    expect(await storeCommand(['status', '--db', dbPath()])).toBe(0)
    const d = data()
    // 六字段全断言（验收 47）
    expect(d.path).toBe(dbPath())
    expect(d.backend).toBe('duckdb')
    expect(typeof d.config_path).toBe('string')
    expect(d.config_exists).toBe(false)
    expect(d.schema_version).toBe(10)
    expect(Array.isArray(d.tables)).toBe(true)
    const t0 = (d.tables as Array<Record<string, unknown>>)[0]
    expect(t0).toHaveProperty('name')
    expect(t0).toHaveProperty('rows')
    expect('locked' in d).toBe(false)
  })

  it('--db 指向目录（非普通文件）→ 1', async () => {
    expect(await storeCommand(['status', '--db', dir])).toBe(1)
  })

  it('--db 指向 FIFO → 1，hint 说「不是普通文件」**不说**「是目录」（2026-11-01 实测修）', async () => {
    // 缺陷原文：status 的判据是 `!st.isFile()`（覆盖目录/FIFO/设备/套接字四种成因），
    // 而 hint 按「目录」一种写死 —— 对 FIFO 说出「--db 指向的是目录」是**假话**，
    // Agent 会去查「我是不是传了目录」（它没有），真正要做的只是换个路径。
    if (process.platform === 'win32') return   // mkfifo 不存在
    const fifo = join(dir, 'pipe.duckdb')
    execFileSync('mkfifo', [fifo])
    expect(await storeCommand(['status', '--db', fifo])).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint, 'FIFO 不是目录，不得说成目录').not.toContain('是目录')
    expect(e.hint).toContain('不是普通文件')
    // 对照：真正的目录仍说「目录」（两个成因分形，没有被合并成一句）
    out = ''
    expect(await storeCommand(['status', '--db', dir])).toBe(1)
    expect(JSON.parse(out).error.hint).toContain('是目录')
  })

  it('库里有未声明的表 → status 成功 + warnings 点名（不再整条命令失败，2026-11-01 实测修）', async () => {
    // 缺陷原文：status 对**全库** information_schema 的表逐个 COUNT，而 store.count()
    // 内部 assertTable 对未声明表抛 usage（退出码 2）—— 于是「库恰好有漂移」这个
    // **已知可接受**的状态（db tables 只警告不失败）让 store status 整条不可用。
    const p = dbPath()
    expect(await storeCommand(['init', '--db', p])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown> }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(p)
    const conn = await inst.connect()
    await conn.run('CREATE TABLE stray_table (a INT)')
    inst.closeSync()

    out = ''
    expect(await storeCommand(['status', '--db', p]), '有漂移不等于命令不可用').toBe(0)
    const d = JSON.parse(out)
    const names = (d.data.tables as Array<{ name: string }>).map((t) => t.name)
    // 断言**整组**而不是挑一张（Sourcery）：过滤写错成「只剩 schema_version」时，
    // 「不含 stray + 含 schema_version」两条照样绿。
    const declared = TABLES.map((t) => t.name).sort()
    expect([...names].sort(), 'tables 必须恰为声明表全集（不多不少）').toEqual(declared)
    expect((d.meta.warnings as string[]).join('\n'), '必须点名未声明表（不得静默）')
      .toContain('stray_table')
    // init 走同一条过滤（此前只有 status 有行为用例）
    out = ''
    expect(await storeCommand(['init', '--db', p])).toBe(0)
    const di = JSON.parse(out)
    expect([...(di.data.tables as string[])].sort(), 'init 的 tables 同样恰为声明表全集').toEqual(declared)
    expect((di.meta.warnings as string[]).join('\n')).toContain('stray_table')
    // 对照：干净库不产生 warnings 键（该键是条件键）
    out = ''
    expect(await storeCommand(['init', '--db', join(dir, 'clean.db')])).toBe(0)
    expect(JSON.parse(out).meta.warnings, '干净库不得带 warnings 键').toBeUndefined()
    out = ''
    expect(await storeCommand(['status', '--db', join(dir, 'clean.db')])).toBe(0)
    expect(JSON.parse(out).meta.warnings).toBeUndefined()
  })

  it('表名提取判据自身双向：字符串数组与 {name,rows} 数组都取到名字（CodeRabbit + Codex PR#81）', () => {
    const namesOf = (tables: unknown): string[] => (tables as Array<string | { name: string }>)
      .map((x) => (typeof x === 'string' ? x : x.name))
    expect(namesOf(['a', 'b'])).toEqual(['a', 'b'])
    expect(namesOf([{ name: 'tickets', rows: 0 }])).toEqual(['tickets'])
    // 反控：漏取名字时（把对象当成名字）这条会红
    expect(namesOf([{ name: 'tickets', rows: 0 }])).not.toContain('[object Object]')
  })

  it('声明表在库里被删 → init/status 都点名「声明有而库中无」+ 成因 + 不谎称能补建（历史审查 PR#4 复核）', async () => {
    // 事故事实（Sourcery PR#4-7「Missing tables pass initialization」）：库记录着最新
    // schema_version、却少一张声明表时，`init` 跳过全部迁移（只重放 version > MAX(version)
    // 的）→ 被删的表**不会**被重建；若此时再报"初始化成功、一切正常"，调用方读到的是
    // 一份缺表却自称完整的库。
    // 现在的口径不变的是**退出码**（README：库有漂移只警告、不失败 —— 与 db tables 同口径），
    // 变的是**必须如实点名**：缺哪张、为什么、以及"store init 不会重建它"。
    const p = dbPath()
    expect(await storeCommand(['init', '--db', p])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(p)
    const conn = await inst.connect()
    await conn.run('DROP TABLE "tickets"')
    conn.closeSync(); inst.closeSync()

    for (const sub of ['init', 'status'] as const) {
      out = ''
      expect(await storeCommand([sub, '--db', p]), `${sub}：漂移不失败（README 口径）`).toBe(0)
      const d = JSON.parse(out) as { data: { tables: unknown; schema_version: number }; meta: { warnings?: string[] } }
      const text = (d.meta.warnings ?? []).join('\n')
      expect(text, `${sub} 必须点名缺表（不得报干净的 ok）`).toMatch(/声明有而库中无/)
      expect(text).toContain('tickets')
      // 不许谎称"再 init 一次就好" —— 迁移已到最新版时它不会重建
      expect(text).toMatch(/store init 不会重建/)
      // 版本号仍在最新：证明"跳过迁移"确实发生了（这是缺表不会被补的机制）
      expect(d.data.schema_version, `${sub}：库版本仍是最新，故 init 不会重放迁移`).toBeGreaterThan(0)
      // 表清单不得把缺的表当成在。
      // ⚠️ 必须**先取出名字**再断言（CodeRabbit + Codex PR#81）：`init` 的 tables 是字符串
      // 数组、`status` 的是 `{name, rows}` 数组，两者都 `Array.isArray === true` ——
      // 首版按「数组就原样用」写，status 那条拿对象数组去 `not.toContain('tickets')`
      // 恒真（对象 !== 'tickets'），错返回 tickets 条目也照样绿（Codex 探针实测）。
      const namesOf = (tables: unknown): string[] => (tables as Array<string | { name: string }>)
        .map((x) => (typeof x === 'string' ? x : x.name))
      const names = namesOf(d.data.tables)
      expect(names, `${sub} 的 tables 必须真的是表名（判据自身不得空转）`).toContain('schema_version')
      expect(names).not.toContain('tickets')
    }
  })

  // 2026-11-14（历史审查 PR#4 复核）：`store status` 对全库逐表 COUNT，DuckDB 的
  // `information_schema.tables` **把 view 也算作表**。此前 store 连接没有设
  // `enable_external_access=false`（实测默认 true，只有查询沙箱设过），于是来源不明的库里
  // 一条叫 `tags` 的 view 会作为 COUNT 本体以用户权限执行（实测：读到别的表 / 可被用来
  // 探测本地文件）。现在建连即封锁外部访问，view 的 COUNT 直接失败，按缺表成因点名。
  it('库里的 view 不会被当表执行（store 连接封锁外部访问）', async () => {
    const p = dbPath()
    // 先建成一个**合法**的本 CLI 库（否则 status 会按「他人库」拒绝，测不到计数路径）。
    expect(await storeCommand(['init', '--db', p])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(p)
    const conn = await inst.connect()
    // 把声明表 `tags` 换成一条同名 view，本体去读一个**真实存在的外置 CSV**：
    // view 若被当表 COUNT，就会以用户权限执行它（封锁外部访问后这步会失败）。
    const csv = join(dir, 'probe.csv')
    writeFileSync(csv, 'x\n1\n')
    await conn.run('DROP TABLE tags')
    await conn.run(`CREATE VIEW tags AS SELECT * FROM read_csv_auto('${csv.replace(/'/g, "''")}')`)
    // ⚠️ 连接也要关（CodeRabbit PR#74 / 本文件 N 组 N1）：`inst.closeSync()` 不解连接，
    // 留下的写者会让下面的只读打开撞自己的锁。
    conn.closeSync(); inst.closeSync()

    out = ''
    const code = await storeCommand(['status', '--db', p])
    expect(code, `view 不得让整条命令失败；实际输出：${out.slice(0, 600)}`).toBe(0)
    const d = JSON.parse(out)
    const names = (d.data.tables as Array<{ name: string }>).map((t) => t.name)
    expect(names, 'view 不得被当成声明表 count 成功').not.toContain('tags')
    expect((d.meta.warnings as string[]).join('\n'), 'view 必须以缺表成因被点名，而不是静默').toContain('tags')
  })

  // CodeRabbit PR#74：`schema_version` 自己是一条 view 时，列检查（有 version 列）会放行，
  // 而 `MAX(version)` 仍会把 view 本体执行一遍 —— 一个 `CAST('x' AS INTEGER)` 就能让整条
  // status 退出 1，打穿「库有漂移只警告」的承诺。
  it('schema_version 是 view 时不求值其本体：status 仍退出 0，view 进 warnings', async () => {
    const p = dbPath()
    expect(await storeCommand(['init', '--db', p])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(p)
    const conn = await inst.connect()
    // view 本体一旦被执行就必然抛错（x 不是整数）—— 这是「有没有求值」的判据本身
    await conn.run('DROP TABLE schema_version')
    await conn.run(`CREATE VIEW schema_version AS SELECT CAST('x' AS INTEGER) AS version`)
    conn.closeSync(); inst.closeSync()

    out = ''
    const code = await storeCommand(['status', '--db', p])
    expect(code, `view 本体不得被执行；实际输出：${out.slice(0, 400)}`).toBe(0)
    expect((JSON.parse(out).meta.warnings as string[]).join('\n'),
      'view 必须被点名为「不是基表」').toContain('schema_version')
    expect(JSON.parse(out).data.schema_version, '不可求值的 schema_version 按 0 报').toBe(0)
  })

  it('status 缺表两半边：空库 → hint 含 store init；他人库 → hint 含换路径', async () => {
    // 空库（合法 DuckDB、零表）→ 「请运行：qiyu store init」
    // ⚠️ 真实 API：instance 关闭是 closeSync()（第四轮实测）
    const empty = join(dir, 'empty.db')
    const mod = (await import('@duckdb/node-api')) as unknown as { DuckDBInstance: { create: (p: string, o?: unknown) => Promise<{ connect: () => Promise<{ run: (sql: string) => Promise<unknown> }>; closeSync: () => void }> } }
    const inst = await mod.DuckDBInstance.create(empty) as { closeSync: () => void }
    inst.closeSync()
    expect(await storeCommand(['status', '--db', empty])).toBe(1)
    let e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint).toMatch(/store init/)
    // 他人库（有表、无 schema_version）→ 「请换一个 --db」（连接串没有路径可换）
    const alien = join(dir, 'alien.db')
    const inst2 = await mod.DuckDBInstance.create(alien) as { connect: () => Promise<{ run: (sql: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }
    const conn = await inst2.connect()
    await conn.run('CREATE TABLE alien (a INTEGER)')
    conn.closeSync()   // ⚠️ N 组 N1：connection 也要关，否则锁随进程存活
    inst2.closeSync()
    out = ''
    expect(await storeCommand(['status', '--db', alien])).toBe(1)
    e = JSON.parse(out).error
    expect(e.hint, '现行措辞：换一个 --db（recheck28 P2-2）').toMatch(/换一个 --db/)

    // 2026-11-14（历史审查 PR#4 复核）：有 `schema_version`、但 schema_version 缺 version 列
    // 的库此前会落 internal「备份重建」—— 假归因（它不是损坏缓存，只是别人的库）。
    // 「表名不是身份证明」当时只修了 schema_version 这一张，指向「不是本 CLI 的库」。
    const fakeSv = join(dir, 'fakesv.db')
    const inst3 = await mod.DuckDBInstance.create(fakeSv) as { connect: () => Promise<{ run: (sql: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }
    const c3 = await inst3.connect()
    await c3.run('CREATE TABLE schema_version (version_id INTEGER)')
    c3.closeSync(); inst3.closeSync()
    out = ''
    expect(await storeCommand(['status', '--db', fakeSv])).toBe(1)
    e = JSON.parse(out).error
    expect(e.kind, '缺 version 列是「不是本 CLI 的库」，不是损坏').toBe('store_not_initialized')
    expect(e.hint, '现行措辞：换一个 --db（recheck28 P2-2）').toMatch(/换一个 --db/)
  })

  it('Unicode 大小写折叠不算同名：基表 tickets 与 "ticKets" view 共存时基表照常计数（CodeRabbit PR#76 第二轮）', async () => {
    // DuckDB 只对 ASCII 字母大小写不敏感（实测：`"tickets"` 与 `"ticKets"`（U+212A）是两个对象），
    // 而 JS 的 toLowerCase() 会把 K 折叠成 k —— 用它会把这个不同名的 view 认成 tickets、
    // 把真基表也跳过（tables 少一张却只报一个「不是基表」）。
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (x: string) => Promise<{ connect: () => Promise<{ run: (s: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const inst = await mod.DuckDBInstance.create(dbPath())
    const conn = await inst.connect()
    await conn.run('CREATE TABLE "aux_tbl" (id VARCHAR)')
    await conn.run('CREATE VIEW "ticKets" AS SELECT * FROM "aux_tbl"')
    await conn.run('DROP TABLE "aux_tbl"')
    conn.closeSync(); inst.closeSync()

    out = ''
    expect(await storeCommand(['status', '--db', dbPath()])).toBe(0)
    const rows = data().tables as Array<{ name: string; rows: number }>
    expect(rows.map((t) => t.name), '真基表 tickets 不得被跳过').toContain('tickets')
    expect(rows.map((t) => t.name), 'K 那个 view 不是基表，不进 tables').not.toContain('ticKets')
    const warnings = (JSON.parse(out).meta.warnings as string[]).join('\n')
    expect(warnings, '它按自己的名字被点名为非基表').toContain('ticKets')
    expect(warnings, '不得把基表 tickets 也说成不是基表').not.toMatch(/不是基表[^\n]*：tickets(、|。)/)
  })

  it('schema_version 表名只差大小写（"SCHEMA_VERSION"）也按其列判 —— 不得误报「缺表」（Codex PR#76）', async () => {
    // 存在性、列探测、init 的指纹都要按同一规则取（Codex PR#76 第三轮：列探测此前仍按
    // 小写名过滤，实测「实际列：」为空 → 把可用的库说成他人库）。
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (p: string) => Promise<{ connect: () => Promise<{ run: (sql: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    const inst = await mod.DuckDBInstance.create(dbPath())
    const conn = await inst.connect()
    await conn.run('ALTER TABLE schema_version RENAME TO "SCHEMA_VERSION"')
    conn.closeSync(); inst.closeSync()
    // 它是完整的库（列与记录都在），四条通路都不得拒绝
    for (const argv of [['status'], ['init']] as string[][]) {
      out = ''
      expect(await storeCommand([...argv, '--db', dbPath()]), `${argv[0]} 不得把大写表名的完整库判成他人库；输出：${out.slice(0, 300)}`).toBe(0)
      // 退出码 0 还不够：清单与漂移 warning 也按同一规则比（Codex PR#76 第四轮实测：
      // 此前 schema_version 被报「声明有而库中无」、SCHEMA_VERSION 被报「库中有而声明无」，
      // 还附带「重建库」建议）
      const shown = argv[0] === 'status'
        ? (data().tables as Array<{ name: string }>).map((t) => t.name)
        : (data().tables as string[])
      expect(shown, `${argv[0]} 的 tables 必须含 schema_version`).toContain('schema_version')
      const w = (JSON.parse(out).meta?.warnings as string[] | undefined) ?? []
      expect(w.join('\n'), `${argv[0]} 不得报 schema_version 缺失/未声明`).not.toMatch(/声明有而库中无[^。]*schema_version|库中有而声明无[^。]*SCHEMA_VERSION/)
    }
    out = ''
    expect(await dbCommand(['tables', '--db', dbPath()]), `db tables 同样；输出：${out.slice(0, 300)}`).toBe(0)
    out = ''
    expect(await syncCommand(['verify', 'tickets.search', '--db', dbPath()]), `sync verify 同样；输出：${out.slice(0, 300)}`).toBe(1)
    expect(JSON.parse(out).ok, 'verify 的出口是 drift（未同步），不是库结构错误').toBe(true)
  })

  it('大小写规则不吞真缺失：有表但无 schema_version 仍报「缺表」', async () => {
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (p: string) => Promise<{ connect: () => Promise<{ run: (sql: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const p = join(dir, 'alien2.db')
    const inst = await mod.DuckDBInstance.create(p)
    const conn = await inst.connect()
    await conn.run('CREATE TABLE alien (a INTEGER)')
    conn.closeSync(); inst.closeSync()
    out = ''
    expect(await storeCommand(['status', '--db', p])).toBe(1)
    expect(JSON.parse(out).error.message).toMatch(/缺表/)
  })

  it('schema_version 表名只差大小写（"SCHEMA_VERSION"）且缺 version 列 → 按列判为他人库，不报「缺表」', async () => {
    // 存在性若按精确比较，这条表会被当成「缺表」（空库分支的 hint「请运行 store init」），
    // 而它其实是他人库 —— 判据要落到**列**上。
    const mod = (await import('@duckdb/node-api')) as unknown as {
      DuckDBInstance: { create: (p: string) => Promise<{ connect: () => Promise<{ run: (sql: string) => Promise<unknown>; closeSync: () => void }>; closeSync: () => void }> }
    }
    const p = join(dir, 'upper-sv.db')
    const inst = await mod.DuckDBInstance.create(p)
    const conn = await inst.connect()
    await conn.run('CREATE TABLE "SCHEMA_VERSION" (version_id INTEGER)')
    await conn.run('CREATE TABLE alien (a INTEGER)')
    conn.closeSync(); inst.closeSync()
    out = ''
    expect(await storeCommand(['status', '--db', p])).toBe(1)
    const e = JSON.parse(out).error
    expect(e.message, '不得报成「数据库结构不完整（缺表）」').not.toMatch(/缺表/)
    expect(e.message, '按列判：缺少 version 列').toMatch(/version 列/)
    expect(e.hint, '它是他人库 → 换一个 --db').toMatch(/换一个 --db/)
  })
})

describe('store 命令面与 help', () => {
  it('--help 走 stdout 退出码 0', async () => {
    expect(await storeCommand(['--help'])).toBe(0)
    expect(out).toMatch(/store init/)
  })

  it('--help 不得声称「CLI 不会自动创建配置文件」—— auth login 会创建它（2026-10-28 实测）', async () => {
    // 旧文案：「存储配置需手工编辑 ~/.config/qiyu/config.json（CLI 不会自动创建）」。
    // G1 起 `auth login` 就会创建这个文件（目录 0700、文件 0600，只含 credentials）——
    // 「CLI 不会创建」已是假话，Agent 会据此以为文件不可能存在、跳过排查。
    expect(await storeCommand(['--help'])).toBe(0)
    expect(out, '不能再说 CLI 不会创建配置文件').not.toMatch(/CLI 不会自动创建/)
    expect(out, '必须点明谁可能创建了它').toMatch(/auth login/)
    expect(out, '必须说明创建出来的文件不含 store 段').toMatch(/不含 store 段/)
  })

  it('未知参数优先于 help（store --bogus --help → 2）', async () => {
    expect(await storeCommand(['--bogus', '--help'])).toBe(2)
  })

  it('store init --pretty → 成功且缩进（G1 已实现）；--db --pretty 仍报缺值（值位优先）', async () => {
    // ⚠️ G1 前是「显式拒绝退出 2」；现在 --pretty 是真实的输出开关。
    // 值位守卫必须先于它：`--db --pretty` 里的 --pretty 是 --db 的（假想）取值位置。
    expect(await storeCommand(['init', '--db', dbPath(), '--pretty'])).toBe(0)
    expect(out.startsWith('{\n  "ok": true,'), 'init --pretty 必须缩进').toBe(true)
    out = ''; err = ''
    expect(await storeCommand(['init', '--db', '--pretty'])).toBe(2)
    expect(err).toMatch(/--db 缺少取值/)
  })

  it('store --help --pretty → 0', async () => {
    expect(await storeCommand(['--help', '--pretty'])).toBe(0)
  })

  it('store init --db --profile x → 2（值位遇 flag → 缺少取值）', async () => {
    expect(await storeCommand(['init', '--db', '--profile', 'x'])).toBe(2)
    expect(err).toMatch(/--db 缺少取值/)
  })

  it('store init --bogus → 2（未知参数，usageFail 双通道）', async () => {
    expect(await storeCommand(['init', '--bogus'])).toBe(2)
    expect(err.length).toBeGreaterThan(0)                    // stderr 文本通道
    expect(() => JSON.parse(out)).not.toThrow()              // stdout JSON 通道（验收 53）
    expect(JSON.parse(out).error.kind).toBe('usage')
  })

  it('store 的未知参数渲染走 describeArgs：空串参数名可见（2026-11-02 实测修）', async () => {
    // 实测缺陷：store/sync 的「未知参数」出口此前用 `join(' ')`，`store status --db x ''
    // 报「未知参数：」—— 冒号后空白，Agent 读不出自己传了什么（其余命令已用 describeArgs）。
    for (const [argv, want] of [
      [['status', '--db', dbPath(), ''], "未知参数：''"],
      [['init', '--db', dbPath(), '  '], "未知参数：'  '"],   // 空白原样留在引号里
    ] as const) {
      out = ''; err = ''
      expect(await storeCommand([...argv]), JSON.stringify(argv)).toBe(2)
      expect(err, `${JSON.stringify(argv)} 的参数名不可见`).toContain(want)
    }
    // 多参数用、分隔，而不是空格（空格会被当成参数名的一部分）
    out = ''; err = ''
    expect(await storeCommand(['status', '', '  '])).toBe(2)
    expect(err).toContain("未知参数：''、'  '")
  })

  it('配置层 usage 错误端到端 → 退出码 2（验收 8/9/11/40 的命令级链路，I 组 M1）', async () => {
    vi.stubEnv('HOME', dir)
    vi.stubEnv('USERPROFILE', dir)
    // ① 配置含未知键 → resolveStoreConfig 抛 → usageFail（验收 8）
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ bogus: 1 }))
    expect(await storeCommand(['status'])).toBe(2)
    expect(JSON.parse(out).error.kind).toBe('usage')
    // ② 畸形 JSON → 退出码 2（验收 9）
    writeFileSync(join(cfgDir, 'config.json'), '{ not json')
    out = ''
    expect(await storeCommand(['status'])).toBe(2)
    expect(err.length).toBeGreaterThan(0)
    // ③ 行为参数非正整数 → 退出码 2（验收 11）
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify(
      { profiles: { default: { store: { batchSize: 0 } } } }))
    out = ''
    expect(await storeCommand(['status'])).toBe(2)
    // ④ 未知 backend → 退出码 2（验收 40 的 config.ts 校验侧）
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify(
      { profiles: { default: { store: { backend: 'oracle' } } } }))
    out = ''
    expect(await storeCommand(['status'])).toBe(2)
    expect(JSON.parse(out).error.message).toMatch(/oracle/)
    rmSync(cfgDir, { recursive: true, force: true })
  })

  it('--db 指向非 DuckDB 文件 → 1 + store_not_initialized + 原字节未动（验收 41）', async () => {
    const p = join(dir, 'notdb.bin')
    writeFileSync(p, 'THIS IS NOT A DUCKDB FILE'.repeat(100))
    const before = readFileSync(p)
    expect(await storeCommand(['init', '--db', p])).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint).toMatch(/换 --db|不是 DuckDB/)
    // 字节级未改动断言：init 失败不得破坏用户的既有文件
    expect(readFileSync(p).equals(before)).toBe(true)
  })

  // ⚠️ 预算 180s（原 60s）：`makeCorruptDb` 每种损坏都要 spawn 一个**新 node 进程**建真库
  // （本进程建库会命中实例缓存，损坏不可见），而新进程不吃 setup-warm 的预热，各付一次
  // 原生绑定冷启动 —— 高负载实测 10–34s/次，本用例循环两种损坏即两次。60s 在负载高时
  // 会把「机器忙」报成「损坏成因归错了」。判据本身（kind/hint 逐字）不受影响。
  it('--db 指向已损坏的库（截断 / 页校验和不对）→ 1 + store_not_initialized + 「先备份再重建」hint，不进 internal 兜底', { timeout: 180_000 }, async () => {
    // 2026-11-05 审查修：两类损坏报文（`Could not read enough bytes…` / `Corrupt database
    // file: computed checksum…`）此前既不匹配权限也不匹配「非 DuckDB 文件」，落进 internal
    // 兜底 —— hint 是「请用 qiyu store status 检查数据库状态」，拿自己查自己。
    const { makeCorruptDb } = await import('../fixtures/corrupt-db.js')
    for (const kind of ['truncated', 'checksum'] as const) {
      const p = await makeCorruptDb(dir, kind)
      const before = readFileSync(p)
      out = ''
      expect(await storeCommand(['init', '--db', p]), kind).toBe(1)
      const e = JSON.parse(out).error
      expect(e.kind, kind).toBe('store_not_initialized')
      expect(e.hint, kind).toMatch(/已损坏/)
      expect(e.hint, kind).toMatch(/备份/)
      // 损坏 ≠ 非 DuckDB 文件：不得说成「换 --db 路径」了事（文件是 CLI 自己建的，数据在里面）
      expect(e.hint, kind).not.toMatch(/不是 DuckDB 数据库/)
      // init 失败不得动用户的文件（备份前先别破坏唯一一份数据）
      expect(readFileSync(p).equals(before), kind).toBe(true)
    }
  })

  it('--db 是符号链接 → init 拒绝（lstat，hint 逐字），status 跟随打开真实库', async () => {
    const real = join(dir, 'real.db')
    expect(await storeCommand(['init', '--db', real])).toBe(0)
    const link = join(dir, 'link.db')
    symlinkSync(real, link)
    out = ''; err = ''
    // init：拒绝（spec §7.1 步骤 2 —— 防误操作写穿链接）
    expect(await storeCommand(['init', '--db', link])).toBe(1)
    let e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.hint).toBe('--db 目标是符号链接，请给出真实路径')
    // status：只读跟随符号链接打开真实库（spec §7.2 无此防线）
    out = ''
    expect(await storeCommand(['status', '--db', link])).toBe(0)
    expect(data().schema_version).toBe(10)
  })

  it('父目录创建失败 → 1 + message 含路径与底层原因（验收 41，fs 注入）', async () => {
    // 父路径是一个普通文件 → mkdirSync 必失败
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'x')
    const p = join(blocker, 'sub', 'q.db')
    expect(await storeCommand(['init', '--db', p])).toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('store_not_initialized')
    expect(e.message).toMatch(/无法创建父目录/)
    expect(e.message).toContain(p)
  })

  it('写者撞锁不重试 → 立即抛 store_locked（跨进程持真锁，spec §5.2）', { timeout: LOCK_BUDGET_MS + 60_000 }, async () => {
    // ⚠️ 锁只在跨进程成立（第四轮实测：同进程双开不撞锁）——spawn 子进程持锁，
    // storeCommand 的写者（init 用 rw 模式）打开 → 立即失败、不走退避。
    // status 是 ro 会真退避 30s，不能在本测试用。
    // ⚠️ 偏离声明（探针实测，三层平台竞态，brief 测试文本未覆盖）：
    // ① @duckdb/node-api 有**进程内实例缓存** —— 测试进程打开过的库再开一律
    //    命中缓存、绕过文件锁（因此不做「先 init 建库」，holder 直接对全新路径
    //    持锁，DuckDBInstance.create 会建文件）；
    // ② 持有者先跑一条语句再打标记（语句成功即证明写事务已取得、锁已落盘；实测
    //    20/20 CONFLICT），再用独立子进程校验锁已生效（绕开进程内实例缓存）；
    // ③ 极少数情况下校验 CONFLICT 后写者仍能打开（锁落盘竞态窗口）——按轮
    //    重试：每轮换全新路径，直到「校验 CONFLICT 且 init 返回 1」，最多 5 轮。
    //    锁生效是平台保证的行为，重试只对冲竞态窗口，不改变被测语义。
    // ⚠️ 超时预算与 duckdb.test.ts 撞锁用例同因：每轮两个子进程各付一次原生绑定
    //    冷启动（本机高负载实测 10–34s）；等待统管在 helpers 的单一截止时刻上。
    const deadline = Date.now() + LOCK_BUDGET_MS
    let holder: import('node:child_process').ChildProcess | undefined
    try {
      let asserted = false
      let roundsRun = 0
      let lockConfirmed = 0   // 独立子进程看到 CONFLICT 的轮数（区分「锁没生效」与「锁生效后仍打开」）
      for (let round = 0; round < 5 && !asserted; round++) {
        roundsRun = round + 1
        // ⚠️ **预算耗尽后不再换轮**（CR 第六十一轮追问）：deadline 已过去时，新一轮夹具
        // 的就绪/close 等待全是负数预算，失败会被报成「未就绪」而不是「预算耗尽」。
        if (Date.now() >= deadline) break
        const p = join(dir, `w-${round}.db`)   // 每轮换全新路径（避开本进程实例缓存）
        if (holder) await terminateConfirmed(holder)
        holder = await spawnLockHolder({ dbPath: p, scriptDir: dir, name: `w-holder-${round}`, deadline })
        if (await lockVerdict(p, dir, deadline) !== 'CONFLICT') continue   // 锁未落盘，换轮
        lockConfirmed++
        out = ''; err = ''
        const started = Date.now()
        const rc = await storeCommand(['init', '--db', p])
        if (rc !== 1) continue   // 锁竞态窗口（CONFLICT 后仍打开），换轮重来
        const e = JSON.parse(out).error
        expect(e.kind).toBe('store_locked')
        expect(e.retryable).toBe(true)
        // ⚠️ 判据是「没走满读者那条 30s 退避」，不是某个魔法值：写者不重试。探测到的
        // open 耗时（进程内已预热）通常几十毫秒，这里只把「几乎肯定走了退避」挡出去。
        expect(Date.now() - started, '写者不得重试（撞锁应立返，30s 退避是读者那条）').toBeLessThan(30_000)
        asserted = true
      }
      expect(lockConfirmed, '5 轮里没有任何一轮的独立校验看到 CONFLICT —— 锁未生效（夹具或平台行为变了），不是竞态窗口').toBeGreaterThan(0)
      expect(asserted, `未取得「锁生效且 init 撞锁返回 1」—— 已跑 ${roundsRun} 轮（${lockConfirmed} 轮锁已确认）。锁落盘竞态超预期，不是被测代码。`).toBe(true)
    } finally {
      await terminateConfirmed(holder)
    }
  })

  it('query 不是可用子命令（消息含「未知子命令」）', async () => {
    expect(await storeCommand(['query', 'SELECT 1'])).toBe(2)
    expect(err).toMatch(/未知子命令/)
  })

  it('thrownToExit 的 usage 分流：kind=usage 的错误走 usageFail 双通道、退出码 2（M1）', async () => {
    // C1 运行时路径不触发 store 层 usage 错误（upsert 尚无命令入口），直接构造
    // kind:'usage' 的错误对象注入 thrownToExit —— 用 vi.doMock 替换 openStore 抛出。
    expect(await storeCommand(['init', '--db', dbPath()])).toBe(0)
    out = ''; err = ''
    vi.resetModules()
    vi.doMock('../../src/store/index.js', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../../src/store/index.js')>()
      const { createDuckDbStore } = await import('../../src/store/duckdb.js')
      return {
        ...orig,
        openStore: async (cfg: unknown, mode: unknown) => {
          const s = await createDuckDbStore(cfg as never, mode as never)
          // store 层 usage 错误形态（duckdb.ts 的 usage() 构造：kind='usage' + hint）
          const e = new Error('未知表：nope')
          ;(e as { kind?: string }).kind = 'usage'
          ;(e as { hint?: string }).hint = '请检查表名'
          vi.spyOn(s as unknown as { init: () => Promise<void> }, 'init').mockRejectedValue(e)
          return s
        },
      }
    })
    const { storeCommand: mockedCommand } = await import('../../src/commands/store.js')
    try {
      expect(await mockedCommand(['init', '--db', dbPath()])).toBe(2)
      // usageFail 双通道：stderr 纯文本 + stdout JSON（code/kind=usage）
      expect(err).toMatch(/未知表/)
      const e = JSON.parse(out).error
      expect(e.code).toBe('usage')
      expect(e.kind).toBe('usage')
      expect(e.hint).toBe('请检查表名')
    } finally {
      vi.doUnmock('../../src/store/index.js')
    }
  })

  it('迁移失败且回滚未能确认 → 命令出口必须保住「先核对、再决定是否重放」（CR 第四十八轮 major）', { timeout: 60000 }, async () => {
    // 探针实测（2026-11-20）：迁移抛的是 plain Error（没有 kind），`annotateUnconfirmedRollback`
    // 补了 code/hint 但没补 kind —— `thrownToExit` 走「无 kind」分支、用通用 hint 覆盖掉
    // 「核对后再重放」，store init 的操作者只看到「执行期错误，换个库验证」。
    // ⚠️ 必须用**全新路径**：已建到 LATEST_VERSION 的库没有待放迁移，`init` 直接成功。
    const freshPath = join(dir, 'migrate-fail.db')
    out = ''; err = ''
    const real = await import('@duckdb/node-api')
    const importer = async (): Promise<unknown> => ({
      ...real,
      DuckDBInstance: {
        create: async (...a: unknown[]) => {
          const inst = await (real.DuckDBInstance.create as (...x: unknown[]) => Promise<unknown>)(...a)
          const ii = inst as { connect: () => Promise<unknown>; closeSync?: () => void }
          return {
            ...(inst as object),
            closeSync: () => ii.closeSync?.(),
            connect: async () => {
              const c = await ii.connect()
              const cc = c as { runAndReadAll: (s: string, p?: unknown[]) => Promise<unknown>; extractStatements: (x: string) => unknown; closeSync?: () => void }
              return {
                ...(c as object),
                closeSync: () => cc.closeSync?.(),
                extractStatements: (sql: string) => cc.extractStatements(sql),
                runAndReadAll: async (sql: string, params?: unknown[]) => {
                  if (sql === 'ROLLBACK') throw new Error('注入：ROLLBACK 在执行前被拒绝')
                  return cc.runAndReadAll(sql, params)
                },
              }
            },
          }
        },
      },
    })
    vi.resetModules()
    vi.doMock('../../src/store/index.js', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../../src/store/index.js')>()
      const { createDuckDbStore } = await import('../../src/store/duckdb.js')
      return {
        ...orig,
        openStore: async (cfg: unknown, mode: unknown) => {
          const s = await createDuckDbStore(cfg as never, mode as never, { importer: importer as never })
          const origExec = (s as unknown as { execSql: (sql: string, p?: unknown[]) => Promise<unknown> }).execSql
          vi.spyOn(s as unknown as { execSql: (sql: string, p?: unknown[]) => Promise<unknown> }, 'execSql')
            .mockImplementation(async (sql: string, p?: unknown[]) => {
              // 迁移建表照常，版本行写不进去 → 事务回调抛 plain Error（无 kind）
              if (sql.startsWith('INSERT INTO schema_version')) throw new Error('migration failed')
              return origExec(sql, p)
            })
          return s
        },
      }
    })
    try {
      // ⚠️ 动态导入放进受保护区（Codex 第五十轮 P3）：它在 `try` 之外失败时 `doUnmock` 不会执行，
      // 模块 mock 会污染后续用例。
      const { storeCommand: mockedCommand } = await import('../../src/commands/store.js')
      expect(await mockedCommand(['init', '--db', freshPath])).toBe(1)
      const e = JSON.parse(out).error
      expect(e.kind, '无 kind 会在命令出口被换成通用文案').toBe('internal')
      // ⚠️ CLI 出口的 `code` 与 `kind` 同值（`thrownToExit` 的映射），`store_retired` 只由
      // 编排层（sync 引擎直接消费 store 错误）识别 —— 这里不重复断言 code。
      expect(e.message).toMatch(/回滚未能确认/)
      expect(e.message).toMatch(/migration failed/)
      expect(e.hint, '恢复动作必须保住「先核对数据、再决定是否重放」').toMatch(/核对/)
      expect(e.hint).toMatch(/重放/)
    } finally {
      vi.doUnmock('../../src/store/index.js')
    }
  })

  it('命令出口：退役包装保留原 kind（store_locked）→ retryable:false 且「核对后再重放」hint 原样到达（CR 第六十三轮 major）', async () => {
    // 引擎层用例只断言到 `runTask` 交回的错误为止。CR 的追问：这条错误到达命令出口
    // （`thrownToExit`，`store status` 族与 `sync run` 共用）之后，输出会不会又变回
    // 「撞锁可重试」的通用形态、把核对与重放的指引丢掉？
    // 形态出处：`duckdb.ts` 的 `annotateUnconfirmedRollback` —— 回滚未确认的撞锁失败
    // **保留原 kind**（`store_locked`）、`retryable` 置 false、`code` 打 `store_retired`、
    // hint 换成「先核对再决定是否重放」。这里按该形态构造并钉住出口渲染。
    const { thrownToExit } = await import('../../src/commands/store.js')
    const retired = Object.assign(
      new Error('Store 已退役：撞锁重试超过上限 ——（事务收尾）回滚未能确认：该事务也许仍然开着'),
      {
        kind: 'store_locked',
        retryable: false,
        code: 'store_retired',
        hint: '关闭并重建 Store 实例，先核对数据（本事务的写入是否落库）再决定是否重放；本实例上的后续语句都会被拒',
      },
    )
    expect(thrownToExit(retired), '退役 = 业务失败，不是可重试的环境故障').toBe(1)
    const e = JSON.parse(out).error
    expect(e.kind, '原 kind 透传（引擎层的重试分流靠它）').toBe('store_locked')
    expect(e.retryable, '退役实例绝不可重试 —— 重试只会撞上同一个退役错误').toBe(false)
    expect(e.hint, '恢复动作必须保住「先核对、再决定是否重放」').toMatch(/核对/)
    expect(e.hint).toMatch(/重放/)
    expect(e.hint, '不得退回普通撞锁的「稍后重试」指引').not.toMatch(/稍后重试/)
  })

  it('命令出口：带执行标记的失败经 thrownToExit 透传为 may_have_applied: true（audit4 复评 P1）', async () => {
    // `sync run` 的顶层出口就是 `thrownToExit`（`store status` 族与它共用）：引擎把带标记的
    // 危险失败交给它（如补记缺口时实例退役的包装）时，标记必须落进错误信封 —— 否则恢复者
    // 只看到「执行期失败」，会把可能已执行的写请求当普通失败重跑。
    const { thrownToExit } = await import('../../src/commands/store.js')
    const marked = Object.assign(new Error('接口 export.session 触发限流（14009）'), {
      code: '14009', kind: 'rate_limit', retryable: true, mayHaveApplied: true as const,
      hint: '先只读确认',
    })
    expect(thrownToExit(marked)).toBe(1)
    expect(JSON.parse(out).error.may_have_applied, '执行标记必须随信封到顶层').toBe(true)
    out = ''
    const plain = Object.assign(new Error('上游抖动'), { kind: 'internal', retryable: true })
    expect(thrownToExit(plain)).toBe(1)
    expect(JSON.parse(out).error).not.toHaveProperty('may_have_applied')
  })

  // —— 权限错误（errno）分流：判据必须匹配**真实到达该函数的报文形态** ——
  // ⚠️ 2026-10-31 实测修缺陷：原判据是 `/^(EACCES|EPERM|EROFS)/`，按 Node `fs` 的报文
  // 前缀写成 —— 但 store 链路**零 `node:fs`**（lstat/stat/mkdir 的 errno 分流都在命令层
  // 就地完成），到达 thrownToExit 的只有 DuckDB 原生错误：
  // `IO Error: Cannot open file "…": Permission denied`（strerror 在**句尾**、`e.code`
  // 为 undefined）。三条判据一个都匹配不上 → 真实权限错误全部落进 internal 兜底，
  // hint 把 Agent 指向「检查数据库状态」，归因是错的。下面三条钉住三种 strerror 文本。
  it('thrownToExit 的权限错误分流：三种真实 DuckDB 报文都归 store_not_initialized（不是 internal）', async () => {
    // 探针实测（本机 macOS，@duckdb/node-api 1.5.6-r.1）逐字得到的三条：
    //   chmod 000 目标文件                 → `: Permission denied`      （EACCES）
    //   chflags uchg 目标文件              → `: Operation not permitted` （EPERM）
    //   只读文件系统（EROFS，本机不可复现）→ `: Read-only file system`  （取自 DuckDB 二进制
    //                                       的 `Cannot open file "%s": %s` 模板，strerror 由 libc 提供）
    const { thrownToExit } = await import('../../src/commands/store.js')
    const cases = [
      'IO Error: Cannot open file "/tmp/x/q.db": Permission denied',
      'IO Error: Cannot open file "/tmp/x/q.db": Operation not permitted',
      'IO Error: Cannot open file "/tmp/x/q.db": Read-only file system',
    ]
    for (const m of cases) {
      out = ''; err = ''
      expect(thrownToExit(new Error(m)), m).toBe(1)
      const e = JSON.parse(out).error
      expect(e.kind, m).toBe('store_not_initialized')
      expect(e.message, m).toContain(m)
      // hint 必须**读写中性**：status/query 是只读命令，说「写权限」会把只读者引向 init
      expect(e.hint, m).toMatch(/读写权限/)
      expect(e.hint, m).not.toContain('路径写权限')   // 旧的写权限口径不得回归
    }
    // 对照：非权限的执行期错误仍然走 internal（判据没有放宽成「含 cannot open 就算权限」）
    out = ''; err = ''
    expect(thrownToExit(new Error('IO Error: Cannot open file "/tmp/x/q.db": No such file or directory'))).toBe(1)
    expect(JSON.parse(out).error.kind).toBe('internal')
    // ⚠️ 近似命中（CodeRabbit 2026-10-31 指出）：判据必须锚**句尾的真因**，不能只搜子串 ——
    // 否则「路径里含 Permission denied、真因是别的」会被误判成权限错误、给错 hint。
    out = ''; err = ''
    expect(thrownToExit(new Error('IO Error: Cannot open file "/tmp/Permission denied.db": No such file or directory'))).toBe(1)
    expect(JSON.parse(out).error.kind, '路径含该词、真因不是权限 → 仍归 internal').toBe('internal')
    // 反向：真因是权限、路径里也含该词 → 仍必须归权限（锚尾没有把真命中一起挡掉）
    out = ''; err = ''
    expect(thrownToExit(new Error('IO Error: Cannot open file "/tmp/Permission denied.db": Permission denied'))).toBe(1)
    expect(JSON.parse(out).error.kind, '路径含该词但真因确是权限 → 归权限').toBe('store_not_initialized')
  })

  it('权限错误端到端：--db 指向不可读文件 → 1 + store_not_initialized + 权限归因（非 internal）', async () => {
    // 端到端复现本轮缺陷：本用例在修前**必红**（kind 是 internal、hint 指向「检查数据库状态」）。
    if (process.platform === 'win32' || process.getuid?.() === 0) return  // root 下 chmod 不拦读取
    const p = join(dir, 'noread.db')
    writeFileSync(p, 'x'.repeat(4096))
    const { chmodSync } = await import('node:fs')
    chmodSync(p, 0o000)
    try {
      expect(await storeCommand(['status', '--db', p])).toBe(1)
      const e = JSON.parse(out).error
      expect(e.kind, '权限错误必须是 store_not_initialized，不是 internal').toBe('store_not_initialized')
      expect(e.message).toMatch(/Permission denied/)
      expect(e.hint).toMatch(/读写权限/)
    } finally { chmodSync(p, 0o600) }
  })
})

describe('store 命令 —— 未知 profile 必须拒绝（2026-10-27 实测修）', () => {
  // ⚠️ 端到端钉住「拼错的 profile 不再静默读/建默认库」：此前
  // 用户从未配置的库并返回 ok:true；`store status --profile prodd` 则读默认库。
  // 配置层已有单测（tests/store/config.test.ts），这里钉的是**命令出口**：
  // 退出码 2（usage：改参数重来）+ 绝不产生文件。
  const writeConfig = (): void => {
    const cfgDir = join(dir, '.config', 'qiyu')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
      defaultProfile: 'prod',
      profiles: { prod: { store: { path: join(dir, 'prod.duckdb') } } },
    }))
  }

  it('store init --profile prodd → 退出码 2 + usage，且不在默认路径建库', async () => {
    writeConfig()
    expect(await storeCommand(['init', '--profile', 'prodd'])).toBe(2)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('usage')
    expect(e.message).toMatch(/没有 profile "prodd"（来自 --profile；现有：prod）/)
    expect(existsSync(join(dir, '.qiyu', 'duckdb', 'qiyu.duckdb')), '不得创建用户未配置的默认库').toBe(false)
    expect(existsSync(join(dir, 'prod.duckdb')), '也不得误建别的 profile 的库').toBe(false)
  })

  it('store status --profile prodd → 退出码 2 + usage（不再静默读默认库）', async () => {
    writeConfig()
    expect(await storeCommand(['status', '--profile', 'prodd'])).toBe(2)
    const e = JSON.parse(out).error
    expect(e.kind).toBe('usage')
    expect(e.message).toMatch(/没有 profile "prodd"/)
  })
})
