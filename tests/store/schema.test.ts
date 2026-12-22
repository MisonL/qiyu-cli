// tests/store/schema.test.ts
import { describe, it, expect } from 'vitest'
import { TABLES, MIGRATIONS, LATEST_VERSION, ddlFor, tableByName } from '../../src/store/schema.js'
import type { StoreRecovery, TablePresence } from '../../src/store/object-kinds.js'

describe('TABLES —— 表定义', () => {
  it('恰好二十五张表：v1 四张 + v3 批次六张维度表 + v5 批次九张报表表 + v6 批次两张工单表 + v7 sessions + v8 批次三张知识库表', () => {
    expect(TABLES.map((t) => t.name).sort()).toEqual([
      'daily_overview', 'knowledge_categories', 'knowledge_items', 'knowledge_points',
      'order_performance', 'robot_summary',
      'schema_version', 'sessions', 'staff', 'staff_attendance', 'staff_group_members',
      'staff_groups', 'staff_quality', 'staff_salary_detail', 'staff_satisfaction',
      'staff_workload', 'sync_gaps', 'sync_state', 'tags',
      'ticket_categories', 'ticket_logs', 'ticket_template_fields', 'ticket_templates',
      'tickets', 'transfer_human'])
  })

  it('tags 列恰为 id/name/color，全 NOT NULL，id 为 VARCHAR 主键', () => {
    const t = tableByName('tags')!
    expect(t.columns.map((c) => c.name)).toEqual(['id', 'name', 'color'])
    expect(t.columns.every((c) => c.nullable === false)).toBe(true)
    expect(t.columns.find((c) => c.name === 'id')!.type).toBe('VARCHAR')
    expect(t.primaryKey).toEqual(['id'])
  })

  it('sync_state 十一列（D-T3 last_synced_at、D-T4 限频两列、G2 resolved_range 两列）', () => {
    const t = tableByName('sync_state')!
    expect(t.columns.map((c) => c.name)).toEqual(
      ['dataset', 'watermark', 'range_status', 'last_error', 'locked_by', 'locked_at', 'last_synced_at',
        'next_allowed_at', 'last_rate_limited_at', 'resolved_range_start', 'resolved_range_end'])
    expect(t.primaryKey).toEqual(['dataset'])
  })

  it('sync_gaps 主键为 (dataset, range_start, reason)：一窗可有多条互不覆盖的提示', () => {
    // v10：同一窗可能既缺行（row_missing_key）又缺 fixture（export_fixture_unreported），
    // 旧主键 (dataset, range_start) 会让后写的一条覆盖前一条。
    expect(tableByName('sync_gaps')!.primaryKey).toEqual(['dataset', 'range_start', 'reason'])
  })

  it('全部 ID 列为 VARCHAR（无 BIGINT）', () => {
    for (const t of TABLES) {
      for (const c of t.columns) {
        expect(['VARCHAR', 'INTEGER']).toContain(c.type)
        if (c.name === 'id' || c.name.endsWith('_id') || c.name === 'dataset') {
          expect(c.type, `${t.name}.${c.name}`).toBe('VARCHAR')
        }
      }
    }
  })

  it('每列都有 sensitive 键且为 boolean（C1 全 false；true 分支待 E/D）', () => {
    for (const t of TABLES) {
      for (const c of t.columns) {
        expect(typeof (c.sensitive ?? false), `${t.name}.${c.name}`).toBe('boolean')
      }
    }
  })

  it('payload 列在 PII 表上标 sensitive（D 高-1/F 中-2 + 修复批 3：它是 PII 的完整副本，漏标 = 整列绕过脱敏）', () => {
    // ticket_logs 在修复批 3 加入：`ticket.log` 行携带 ccList/toMailList（邮箱清单）、
    // operatorId 与日志正文（设计稿 §10.3/§10.4 实测字段）——与 tickets/sessions 的 payload 同类。
    for (const name of ['sessions', 'tickets', 'ticket_logs']) {
      const c = tableByName(name)!.columns.find((x) => x.name === 'payload')!
      expect(c.sensitive, `${name}.payload`).toBe(true)
    }
    // 无 PII 的表不误标（知识库域与会话/工单 PII 清单零交集）
    expect(tableByName('knowledge_items')!.columns.find((c) => c.name === 'payload')!.sensitive)
      .toBe(false)
    expect(tableByName('daily_overview')!.columns.find((c) => c.name === 'payload')!.sensitive)
      .toBe(false)
  })

  it('schema_version.version 是 INTEGER（迁移序号，非 ID 列）', () => {
    // 逐键断言而非整体 toEqual：E 给 ColumnDef 追加了可选元数据键（unit/note/observed_enum），
    // 整体相等会把「新增可选元数据」误判成列定义变更；语义（名/型/非空/非敏感）逐项保留。
    // ⚠️ `grain` 是 **TableDef** 的键（不是 ColumnDef）—— 底下这条只有列定义，不含 grain。
    const c = tableByName('schema_version')!.columns[0]
    expect(c.name).toBe('version')
    expect(c.type).toBe('INTEGER')
    expect(c.nullable).toBe(false)
    expect(c.sensitive).toBe(false)
  })
})

// —— E 前置：元数据扩展（设计稿 §四）—— 以下断言只读 TS 侧元数据，不碰 DDL/迁移。
describe('TABLES —— E 元数据扩展', () => {
  it('每张表都有 grain 声明（E 的 db tables 出口）', () => {
    for (const t of TABLES) expect(t.grain, t.name).toBeTruthy()
  })
  it('timeColumn 只出现在有业务时间列的表上，且 kind 合法', () => {
    const withTime = TABLES.filter((t) => t.timeColumn).map((t) => t.name).sort()
    expect(withTime).toEqual(['daily_overview', 'order_performance', 'robot_summary', 'sessions',
      'staff_attendance', 'staff_quality', 'staff_salary_detail', 'staff_satisfaction',
      'staff_workload', 'transfer_human'])
    for (const t of TABLES) {
      if (t.timeColumn) expect(['iso-day', 'iso-instant', 'epoch-ms']).toContain(t.timeColumn.kind)
    }
    expect(tableByName('sessions')!.timeColumn).toEqual({ name: 'startTime', kind: 'epoch-ms' })
    expect(tableByName('staff_attendance')!.timeColumn).toEqual({ name: 'hour_ts', kind: 'iso-instant' })
    expect(tableByName('daily_overview')!.timeColumn).toEqual({ name: 'stat_date', kind: 'iso-day' })
  })
  // ⚠️ 不变量：timeColumn.name 必须是本表 columns 里的一列。
  // `db describe` / `db tables` 缺时间列时靠「少列」warning 点名（db.ts 的注释依赖这一点）；
  // 若声明的时间列根本不在 columns 里，列集核对不会报少列 —— 命令会**静默**把
  // time_range 置 null 而没有任何提示，Agent 会以为「这张表没有时间数据」。
  it('timeColumn.name 必须出现在本表 columns 中（否则缺列降级会静默）', () => {
    for (const t of TABLES) {
      if (t.timeColumn === undefined) continue
      expect(t.columns.map((c) => c.name), `${t.name}.timeColumn.name=${t.timeColumn.name}`)
        .toContain(t.timeColumn.name)
    }
  })
  it('observed_enum 只出现在有实测出处的列上（不是按名称泛化）', () => {
    expect(tableByName('sessions')!.columns.find((c) => c.name === 'session_type')!.observed_enum)
      .toEqual(['robot', 'internal', 'human'])
    expect(tableByName('sync_state')!.columns.find((c) => c.name === 'range_status')!.observed_enum)
      .toEqual(['pending', 'complete'])
    expect(tableByName('knowledge_items')!.columns.find((c) => c.name === 'type')!.observed_enum)
      .toEqual([1, 10])
    // staff.role / staff.status（设计稿 §6.2 实测 330 行）：列是 VARCHAR，故枚举按字符串给。
    // ⚠️ 除这两处外，无出处的列必须不带 observed_enum（不是按名称泛化）。
    expect(tableByName('staff')!.columns.find((c) => c.name === 'role')!.observed_enum)
      .toEqual(['0', '1', '2', '-2'])
    expect(tableByName('staff')!.columns.find((c) => c.name === 'status')!.observed_enum)
      .toEqual(['1', '2', '3'])
    expect(tableByName('staff')!.columns.find((c) => c.name === 'roleId')!.observed_enum)
      .toBeUndefined()
    expect(tableByName('sessions')!.columns.find((c) => c.name === 'userPhone')!.observed_enum)
      .toBeUndefined()
  })
  it('扩展字段不进 DDL（ddlFor 只读 name/type/nullable）', () => {
    const sql = ddlFor(tableByName('sessions')!)
    expect(sql).not.toMatch(/grain|observed_enum|note|unit|timeColumn/)
  })
})

describe('ddlFor —— 生成建表语句', () => {
  it('含主键与 NOT NULL', () => {
    const sql = ddlFor(tableByName('tags')!)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS "tags"/)
    expect(sql).toMatch(/"id" VARCHAR NOT NULL/)
    expect(sql).toMatch(/PRIMARY KEY \("id"\)/)
  })

  it('复合主键正确渲染', () => {
    expect(ddlFor(tableByName('sync_gaps')!))
      .toMatch(/PRIMARY KEY \("dataset", "range_start", "reason"\)/)
  })
})

/**
 * 迁移正文的假执行器：只把**迁移发出的语句**记进 sink。
 * `exists` 模拟「库里的对象现状」（迁移自恢复用，Codex recheck23 P2-3）；
 * `presence` 直接给形态（'other'/'conflict' 等，Codex recheck24 P2），优先于 `exists`。
 * 默认两张表都不存在 → 走「正常重建」路径。
 */
const execRec = (
  sink: string[],
  opts: {
    exists?: (table: string) => boolean; presence?: (table: string) => TablePresence
    recovery?: StoreRecovery
  } = {},
) => Object.assign(
  async (sql: string) => { sink.push(sql) },
  {
    // DuckDB 方言的等价 SQL —— 本文件只断言迁移正文的语义序列。
    ddl: async (t: { name: string; columns: Array<{ name: string; type: string; nullable: boolean }>; primaryKey: string[] }) => {
      const cols = t.columns.map((c) => `"${c.name}" ${c.type}${c.nullable ? '' : ' NOT NULL'}`).join(', ')
      sink.push(`CREATE TABLE IF NOT EXISTS "${t.name}" (${cols}, PRIMARY KEY (${t.primaryKey.map((k) => `"${k}"`).join(', ')}))`)
    },
    addColumnIfMissing: async (table: string, column: string, type: string) => {
      sink.push(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" ${type}`)
    },
    // 探测不是迁移语句，不进 sink（否则「第一条语句是什么」的断言会被探针挤掉）。
    tablePresence: async (table: string): Promise<TablePresence> =>
      opts.presence?.(table) ?? { kind: (opts.exists?.(table) ?? false) ? 'table' : 'absent' },
    ...(opts.recovery === undefined ? { recovery: { path: '/tmp/qiyu-fake.duckdb' } } : { recovery: opts.recovery }),
  },
)

/** 取迁移停手抛出的错误（不停手就失败）：断言 kind/hint 的用例用它。 */
const stopError = async (
  p: Promise<unknown>,
): Promise<Error & { kind?: string; hint?: string }> =>
  p.then(() => { throw new Error('迁移必须停手抛错') }, (e: unknown) => e as Error & { kind?: string; hint?: string })

describe('MIGRATIONS —— 迁移', () => {
  it('版本号从 1 起严格递增、LATEST_VERSION 为最大值', () => {
    const vs = MIGRATIONS.map((m) => m.version).sort((a, b) => a - b)
    expect(vs[0]).toBe(1)
    // v3 空档预留给数据表 DDL（T6），跳号是有意的 —— 故只断言严格递增而非连续。
    for (let i = 1; i < vs.length; i++) expect(vs[i]).toBeGreaterThan(vs[i - 1])
    expect(LATEST_VERSION).toBe(vs[vs.length - 1])
  })

  it('v1 迁移只建 v1 四张（v3 批次维度表不进 v1）', async () => {
    const ran: string[] = []
    const m1 = MIGRATIONS.find((m) => m.version === 1)!
    await m1.up(execRec(ran))
    expect(ran.length).toBe(4)
    for (const name of ['schema_version', 'sync_state', 'sync_gaps', 'tags']) {
      expect(ran.some((s) => s.includes(`"${name}"`)), `v1 缺 ${name}`).toBe(true)
    }
    expect(ran.some((s) => s.includes('"staff"'))).toBe(false)
  })

  it('v3 迁移建出六张维度表（tags 已在 v1、不在 v3）', async () => {
    const ran: string[] = []
    const m3 = MIGRATIONS.find((m) => m.version === 3)!
    await m3.up(execRec(ran))
    expect(ran.length).toBe(6)
    for (const name of ['staff', 'staff_groups', 'staff_group_members',
      'ticket_categories', 'ticket_templates', 'ticket_template_fields']) {
      expect(ran.some((s) => s.includes(`"${name}"`)), `v3 缺 ${name}`).toBe(true)
    }
  })

  it('v9 迁移给 sync_state 补 resolved_range 两列（函数式 ALTER、幂等形态）', async () => {
    const ran: string[] = []
    const m9 = MIGRATIONS.find((m) => m.version === 9)!
    await m9.up(execRec(ran))
    expect(ran.length).toBe(2)
    expect(ran[0]).toMatch(/ALTER TABLE "sync_state" ADD COLUMN IF NOT EXISTS "resolved_range_start" VARCHAR/)
    expect(ran[1]).toMatch(/ALTER TABLE "sync_state" ADD COLUMN IF NOT EXISTS "resolved_range_end" VARCHAR/)
  })

  it('v10 重建 sync_gaps：主键加 reason、历史 NULL reason 补成 unknown、按序 copy→drop→rename', async () => {
    const ran: string[] = []
    const m10 = MIGRATIONS.find((m) => m.version === 10)!
    await m10.up(execRec(ran, { exists: (t) => t === 'sync_gaps' }))
    expect(ran[0]).toMatch(/CREATE TABLE IF NOT EXISTS "sync_gaps_v10"[\s\S]*"reason" VARCHAR NOT NULL/)
    expect(ran[1]).toMatch(/COALESCE\("reason", 'unknown'\)/)
    expect(ran[2]).toMatch(/DROP TABLE "sync_gaps"/)
    expect(ran[3]).toMatch(/ALTER TABLE "sync_gaps_v10" RENAME TO "sync_gaps"/)
    expect(ran.length, '正常路径只有这四条语句').toBe(4)
  })

  it('v10 自恢复：旧表还在 + 残留临时表 → 先丢弃残留再重建（Codex recheck23 P2-3）', async () => {
    // 中断点在「拷数据」之后、「删旧表」之前：旧表数据完好，临时表是残留副本。
    // 残留必须**丢弃**（否则重建会往里灌第二份数据 / 列集不符直接失败）。
    const ran: string[] = []
    const m10 = MIGRATIONS.find((m) => m.version === 10)!
    await m10.up(execRec(ran, { exists: () => true }))
    expect(ran[0], '第一条必须先丢残留').toMatch(/DROP TABLE "sync_gaps_v10"/)
    expect(ran[1]).toMatch(/CREATE TABLE IF NOT EXISTS "sync_gaps_v10"/)
    expect(ran[2]).toMatch(/COALESCE\("reason", 'unknown'\)/)
    expect(ran[3]).toMatch(/DROP TABLE "sync_gaps"/)
    expect(ran[4]).toMatch(/ALTER TABLE "sync_gaps_v10" RENAME TO "sync_gaps"/)
    expect(ran.length).toBe(5)
  })

  it('v10 自恢复：旧表已删、只剩临时表 → 只改名收尾，绝不重建（Codex recheck23 P2-3）', async () => {
    // 中断点在「删旧表」之后、「改名」之前：数据**只在**临时表里。此时若按正常路径重建，
    // 拷贝语句会因旧表不存在而失败（数据也拷不出来）—— 必须改名收尾。
    const ran: string[] = []
    const m10 = MIGRATIONS.find((m) => m.version === 10)!
    await m10.up(execRec(ran, { exists: (t) => t === 'sync_gaps_v10' }))
    expect(ran.length, '只有改名一条语句').toBe(1)
    expect(ran[0]).toMatch(/ALTER TABLE "sync_gaps_v10" RENAME TO "sync_gaps"/)
    expect(ran.some((s) => /INSERT INTO/.test(s)), '不得重跑拷贝（旧表已经没了）').toBe(false)
    expect(ran.some((s) => /DROP TABLE "sync_gaps"/.test(s)), '不得再删旧表（已经没有旧表）').toBe(false)
  })

  it('v10 自恢复：同名但不是基表（view 占位）→ 停手点名，一条 DDL 都不发（Codex recheck24 P2）', async () => {
    // 旧实现把同名 view 数成「表在」：随后对它发 DROP/RENAME 只会得到「对象类型不对」的
    // 困惑报错。现在必须在任何 DDL 之前停手，点名对象与类型；修法进 hint —— 且必须挂
    // kind（Claude recheck28 P2-1：此前是裸 Error，落 thrownToExit 的 internal 兜底 +
    // 文件型 hint，与 errors.md 承诺的 store_not_initialized 成因相反）。
    const ran: string[] = []
    const m10 = MIGRATIONS.find((m) => m.version === 10)!
    const err = await stopError(m10.up(execRec(ran, {
      presence: (t) => t === 'sync_gaps_v10'
        ? { kind: 'other', name: 'sync_gaps_v10', type: 'VIEW' }
        : { kind: 'table', name: 'sync_gaps', type: 'BASE TABLE' },
      recovery: { path: 'postgres://qiyu-fake@127.0.0.1:1/qiyu', profileFlag: 'alpha', backendFlag: 'postgres' },
    })))
    expect(err.message).toMatch(/同名但不是基表的对象 sync_gaps_v10（实际是 sync_gaps_v10，类型 VIEW）/)
    expect(err.kind, 'kind 必须是库状态类（不是 internal 兜底）').toBe('store_not_initialized')
    expect(err.hint).toContain('这属于库状态问题，迁移已停手。请先人工处理这个对象（改名或删除）')
    // 连接串库：措辞必须是「服务端建空库 + 新连接串」（说「备份旧库文件」是让它去备份
    // 一个不存在的东西，Claude recheck28 P2-2 的同族缺陷）；命令必须带本次显式旗标（P3-2）。
    expect(err.hint).toContain('或换一个 --db 重建：在服务端新建一个空库'
      + '（或把连接串的 search_path 指到另一个 schema —— 本 CLI 没有独立的 --schema 开关），'
      + '再把 --db 换成新库的连接串跑')
    expect(err.hint).toContain(
      "qiyu store init --db '<新连接串>' --profile alpha --backend postgres 建库、"
      + "qiyu sync run --db '<新连接串>' --profile alpha --backend postgres 重新拉取")
    expect(err.hint).toContain('把 <新连接串> 整段替换成新连接串，不要指回原库')
    expect(err.hint, '连接串库里不得出现文件型措辞').not.toContain('库文件')
    expect(ran, '停手前不得发出任何 DDL').toEqual([])
  })

  it('v10 自恢复：大小写变体（精确名命不中）→ 停手点名实际拼写（Codex recheck24 P2）', async () => {
    const ran: string[] = []
    const m10 = MIGRATIONS.find((m) => m.version === 10)!
    const err = await stopError(m10.up(execRec(ran, {
      presence: (t) => t === 'sync_gaps'
        ? { kind: 'conflict', name: 'SYNC_GAPS', type: 'BASE TABLE' }
        : { kind: 'absent' },
    })))
    expect(err.message).toMatch(/sync_gaps 实际拼作 SYNC_GAPS/)
    expect(err.kind).toBe('store_not_initialized')
    expect(err.hint).toContain('请先人工改名对齐（把 SYNC_GAPS 改成 sync_gaps）')
    // 文件库：保留「先备份旧库文件 → 新的数据库文件路径」这条（对它成立）；
    // 无显式旗标（假执行器不传）→ 命令不带 --profile/--backend
    expect(err.hint).toContain('或换一个 --db 重建：先备份旧库文件，再把 --db 换成新的数据库文件路径跑')
    expect(err.hint).toContain("qiyu store init --db '<新路径>' 建库、qiyu sync run --db '<新路径>' 重新拉取")
    expect(err.hint).toContain('把 <新路径> 整段替换成新的 --db 取值，不要指回出问题的库')
    expect(err.hint).not.toContain('--profile')
    expect(err.hint).not.toContain('在服务端新建一个空库')
    expect(ran).toEqual([])
  })

  it('v10 自恢复：旧表与临时表都不在 → 停手点名（不建空临时表、不静默产出空表）', async () => {
    // 旧实现：先 CREATE 临时表、再撞「表不存在」。MySQL 的 DDL 隐式提交 → 临时表留在库里 →
    // 下一次 init 把它改名成正式表 → **空表冒充有数据**（且版本推进到 10，静默）。
    const ran: string[] = []
    const m10 = MIGRATIONS.find((m) => m.version === 10)!
    const err = await stopError(m10.up(execRec(ran, { presence: () => ({ kind: 'absent' }) })))
    expect(err.message).toMatch(/既没有 sync_gaps 也没有 sync_gaps_v10/)
    expect(err.kind).toBe('store_not_initialized')
    expect(err.hint).toContain('请先人工补齐 sync_gaps（从备份里恢复旧表最省事）')
    expect(err.hint).toContain('不要删掉现在这个库')
    expect(err.hint, '文件库不提 search_path（对它没有意义）').not.toContain('search_path')
    expect(ran, '停手前不得发出任何 DDL（不得留下空临时表）').toEqual([])
  })

  it('v10 停手的 hint 按库的形态分岔：连接串库给「服务端建空库 + search_path」而不是备份文件（Claude recheck28 P2-2 同族）', async () => {
    const ran: string[] = []
    const m10 = MIGRATIONS.find((m) => m.version === 10)!
    const err = await stopError(m10.up(execRec(ran, {
      presence: () => ({ kind: 'absent' }),
      recovery: { path: 'postgres://qiyu-fake@127.0.0.1:1/qiyu', backendFlag: 'postgres' },
    })))
    expect(err.kind).toBe('store_not_initialized')
    expect(err.hint).toContain('在服务端新建一个空库（或把连接串的 search_path 指到另一个 schema')
    expect(err.hint).toContain("qiyu store init --db '<新连接串>' --backend postgres 建库")
    expect(err.hint).toContain('不要删掉现在这个库')
    expect(err.hint, '连接串库不得拿到文件型措辞').not.toContain('库文件')
    expect(ran).toEqual([])
  })
})
