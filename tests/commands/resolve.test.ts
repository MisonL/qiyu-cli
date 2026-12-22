// tests/commands/resolve.test.ts —— 2026-11-30 只读语义层：`resolve --name <名字>`。
//
// 形态沿 tests/commands/stats.test.ts：mkdtemp + stubEnv('HOME') + 真 DuckDB 临时库 +
// spy stdout/stderr。夹具全合成（人名/组名都是占位值），不含任何真实企业数据。
//
// 核心判据（设计稿 §9.4）：**歧义必须返回 kind: ambiguous + candidates，绝不静默取第一个**。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCommand } from '../../src/commands/resolve.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import type { Store } from '../../src/store/types.js'

// DuckDB 冷启动偶发 >5s（与 stats.test.ts 同款放宽）。
vi.setConfig({ testTimeout: 15_000 })

let dir = ''
let out = ''
let err = ''
const dbPath = (): string => join(dir, 'q.db')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-resolve-'))
  out = ''; err = ''
  captureSinks((s) => { out += s }, (s) => { err += s })
  vi.stubEnv('HOME', dir)
  vi.stubEnv('USERPROFILE', dir)
  vi.stubEnv('QIYU_PROFILE', '')
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const data = (): Record<string, unknown> => parsed().data as Record<string, unknown>
const meta = (): Record<string, unknown> => (parsed().meta ?? {}) as Record<string, unknown>
const errorOf = (): Record<string, unknown> => parsed().error as Record<string, unknown>

async function fresh(): Promise<Store> {
  const s = await createDuckDbStore(
    { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  await s.init()
  return s
}

/**
 * 夹具（形状与 §9.4 实测分布同构，人名全为占位值）：
 *   · u001 张三 —— username 唯一；realname 与 3002 撞名（46 组冲突的形态）
 *   · 3002 李四 —— 同 realname 张三
 *   · 3003 王五 —— nickname 与 3004 撞名
 *   · 3004 赵六 —— 同 nickname 小五
 *   · 4001/4002/4003 —— 层级组：4001 与 4002 的**裸叶子**都叫 售后（跨父撞名），
 *     4003 的裸叶子 `专项` 全库唯一（裸叶子名可解析的形态）
 */
/** staff 行的完整列集（upsert 要求列齐全，缺列直接 usage 报错）。 */
function staffRow(r: { id: string; username: string | null; realname: string | null;
  nickname: string | null; role: string | null; status: string | null; groupInfo: string | null }) {
  return {
    id: r.id, username: r.username, realname: r.realname, nickname: r.nickname,
    role: r.role, roleId: null, status: r.status,
    createtime: null, updateTime: null, email: null, phone: null, workNumber: null,
    maxServiceCount: null, skillScoreChat: null, skillScoreIpcc: null,
    groupInfo: r.groupInfo, synchronized_at: '2026-11-30T00:00:00.000Z',
  }
}

async function seed(): Promise<void> {
  const s = await fresh()
  try {
    const staff = [
      { id: '1001', username: 'u001', realname: '张三', nickname: '小三', role: '0', status: '1',
        groupInfo: JSON.stringify([{ groupId: 4001, groupName: '客服中心/售后' }]) },
      { id: '3002', username: 'u002', realname: '张三', nickname: '阿二', role: '0', status: '2', groupInfo: '' },
      { id: '3003', username: 'u003', realname: '王五', nickname: '小五', role: '1', status: '1', groupInfo: null },
      { id: '3004', username: 'u004', realname: '赵六', nickname: '小五', role: '0', status: '3', groupInfo: null },
    ].map(staffRow)
    await s.upsert('staff', staff)
    await s.upsert('staff_groups', [
      { id: '4001', name: '客服中心/售后', synchronized_at: '2026-11-30T00:00:00.000Z' },
      { id: '4002', name: '区域/华东/售后', synchronized_at: '2026-11-30T00:00:00.000Z' },
      { id: '4003', name: '区域/华东/专项', synchronized_at: '2026-11-30T00:00:00.000Z' },
    ])
    await s.upsert('staff_group_members', [
      { group_id: '4001', staff_id: '1001', synchronized_at: '2026-11-30T00:00:00.000Z' },
      { group_id: '4001', staff_id: '3003', synchronized_at: '2026-11-30T00:00:00.000Z' },
    ])
  } finally {
    await s.close()
  }
}

const DB = (): string[] => ['--db', dbPath()]

describe('resolve —— 客服', () => {
  it('username 唯一命中 → 成功信封带 target', async () => {
    await seed()
    expect(await resolveCommand(['--name', 'u001', ...DB()])).toBe(0)
    const t = data().target as Record<string, unknown>
    expect(t.entity).toBe('staff')
    expect(t.id).toBe('1001')
    expect(t.username).toBe('u001')
    expect(data().matched_by).toEqual(['username'])
    expect(meta().not_found).toBeUndefined()
  })

  it('展示名重名（auto 落到 realname）→ kind: ambiguous + candidates 完整对象，**不**挑第一个', async () => {
    await seed()
    expect(await resolveCommand(['--name', '张三', ...DB()])).toBe(1)
    const e = errorOf()
    expect(e.kind).toBe('ambiguous')
    expect(e.retryable).toBe(false)
    const cands = e.candidates as Array<Record<string, unknown>>
    expect(cands).toHaveLength(2)
    // 每个候选都是**完整对象**：人类选定后 id 直接可用。
    for (const c of cands) {
      expect(c.entity).toBe('staff')
      expect(typeof c.id).toBe('string')
      expect(c).toHaveProperty('username')
      expect(c).toHaveProperty('groups')
    }
    expect(cands.map((c) => c.id).sort()).toEqual(['1001', '3002'])
    // ⚠️ 逆向钉：错误信封里根本没有 `data` 键 —— 不能既报歧义又给一个「选定值」。
    expect(parsed()).not.toHaveProperty('data')
  })

  it('username 优先于展示名：同名时 username 一命即止，不再落到 realname', async () => {
    await seed()
    // 另建一个 realname 恰为 'u001' 的人：按 §9.4 的口径 username 命中即停，不应歧义。
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.upsert('staff', [staffRow({ id: '5001', username: 'u009', realname: 'u001', nickname: null,
      role: '0', status: '1', groupInfo: null })])
    await s.close()
    expect(await resolveCommand(['--name', 'u001', ...DB()])).toBe(0)
    expect((data().target as Record<string, unknown>).id).toBe('1001')
  })

  it('--by nickname 撞名 → ambiguous（两个候选都在）', async () => {
    await seed()
    expect(await resolveCommand(['--name', '小五', '--by', 'nickname', ...DB()])).toBe(1)
    expect((errorOf().candidates as unknown[])).toHaveLength(2)
  })

  it('--by 显式只查客服：不因同名组而报歧义；auto 下同名组与客服一起计数', async () => {
    await seed()
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.upsert('staff_groups', [{ id: '4999', name: 'u001', synchronized_at: '2026-11-30T00:00:00.000Z' }])
    await s.close()
    expect(await resolveCommand(['--name', 'u001', '--by', 'username', ...DB()])).toBe(0)
    out = ''
    expect(await resolveCommand(['--name', 'u001', ...DB()])).toBe(1)
    expect((errorOf().candidates as Array<Record<string, unknown>>).map((c) => c.entity).sort())
      .toEqual(['group', 'staff'])
  })

  it('0 命中 → 成功信封 + not_found（查询结果不是错误），不是 kind: ambiguous', async () => {
    await seed()
    expect(await resolveCommand(['--name', '不存在的人', ...DB()])).toBe(0)
    expect(data().target).toBeNull()
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toContain('精确')
  })

  it('groupInfo 畸形 JSON → groups 为空数组 + warnings（不整条命令失败）', async () => {
    await seed()
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.upsert('staff', [staffRow({ id: '6001', username: 'u006', realname: '钱七', nickname: null,
      role: '0', status: '1', groupInfo: '{not json' })])
    await s.close()
    expect(await resolveCommand(['--name', 'u006', ...DB()])).toBe(0)
    expect((data().target as Record<string, unknown>).groups).toEqual([])
    expect((meta().warnings as string[]).join('')).toContain('groupInfo')
  })
})

describe('resolve —— 客服组', () => {
  it('完整路径唯一命中 → 组 id + 成员表', async () => {
    await seed()
    expect(await resolveCommand(['--name', '客服中心/售后', ...DB()])).toBe(0)
    const t = data().target as Record<string, unknown>
    expect(t.entity).toBe('group')
    expect(t.id).toBe('4001')
    expect(t.member_count).toBe(2)
    expect((t.members as Array<Record<string, unknown>>).map((m) => m.id).sort()).toEqual(['1001', '3003'])
    expect(data().matched_by).toEqual(['name'])
  })

  it('一个组名恰为裸名、另一个以 /裸名 结尾 → 两个候选都在（精确命中不提前返回）', async () => {
    // CodeRabbit 2026-12-01 的 major 提问：精确匹配若提前返回，会漏掉同名的嵌套组。
    await seed()
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.upsert('staff_groups', [{ id: '4004', name: '售后', synchronized_at: '2026-11-30T00:00:00.000Z' }])
    await s.close()
    expect(await resolveCommand(['--name', '售后', ...DB()])).toBe(1)
    const cands = errorOf().candidates as Array<Record<string, unknown>>
    expect(cands.map((c) => c.name).sort())
      .toEqual(['区域/华东/售后', '客服中心/售后', '售后'].sort())
  })

  it('裸叶子名跨父节点撞名 → ambiguous，候选是**完整路径**', async () => {
    await seed()
    expect(await resolveCommand(['--name', '售后', ...DB()])).toBe(1)
    const e = errorOf()
    expect(e.kind).toBe('ambiguous')
    const cands = e.candidates as Array<Record<string, unknown>>
    expect(cands.map((c) => c.name).sort()).toEqual(['区域/华东/售后', '客服中心/售后'])
    expect(cands.every((c) => c.entity === 'group')).toBe(true)
  })

  it('裸叶子名唯一命中 → 接受，matched_by 标 name-leaf', async () => {
    await seed()
    expect(await resolveCommand(['--name', '专项', ...DB()])).toBe(0)
    expect((data().target as Record<string, unknown>).id).toBe('4003')
    expect(data().matched_by).toEqual(['name-leaf'])
  })

  it('中间段名（华东 在 区域/华东/售后 里）不是叶子 → not_found，不误报命中', async () => {
    await seed()
    expect(await resolveCommand(['--name', '华东', ...DB()])).toBe(0)
    expect(data().target).toBeNull()
    expect(meta().not_found).toBe(true)
  })

  it('完整路径查询不做裸叶子扩展：客服中心/售后 不会因末段同名命中 区域/华东/售后', async () => {
    await seed()
    expect(await resolveCommand(['--name', '客服中心/售后', ...DB()])).toBe(0)
    expect((data().target as Record<string, unknown>).id).toBe('4001')
  })

  it('组无成员 → member_count 0 + warnings 说明两种成因', async () => {
    await seed()
    expect(await resolveCommand(['--name', '区域/华东/售后', ...DB()])).toBe(0)
    expect((data().target as Record<string, unknown>).member_count).toBe(0)
    expect((meta().warnings as string[]).join('')).toContain('staff_group_members')
  })

  it('成员行在 staff 里找不到对应客服 → LEFT JOIN 仍列出（字段为 null）+ 点名 staff 侧成因（Codex recheck27 P2-4）', async () => {
    await seed()
    const s = await createDuckDbStore(
      { backend: 'duckdb', path: dbPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
    await s.upsert('staff_group_members', [
      { group_id: '4003', staff_id: '9999', synchronized_at: '2026-11-30T00:00:00.000Z' },
    ])
    await s.close()
    expect(await resolveCommand(['--name', '专项', ...DB()])).toBe(0)
    const t = data().target as Record<string, unknown>
    expect(t.member_count, '成员行仍被计数（INNER JOIN 会静默丢成 0）').toBe(1)
    const ms = t.members as Array<Record<string, unknown>>
    expect(ms.length).toBe(1)
    expect(ms[0]!.id).toBeNull()
    const w = (meta().warnings as string[]).join('\n')
    expect(w, '必须点名 staff 侧对不上，而不是说「该组当前没有成员记录」').toContain('staff 表里找不到')
    expect(w).not.toContain('该组当前没有成员记录')
  })

  it('组名里的 % 不是通配符（逐字后缀比较，不做 LIKE 模式匹配）', async () => {
    await seed()
    expect(await resolveCommand(['--name', '%', ...DB()])).toBe(0)
    expect(meta().not_found).toBe(true)
  })
})

describe('resolve —— 用法与存储边界', () => {
  it('缺 --name → 退出码 2 且点名它', async () => {
    await seed()
    expect(await resolveCommand([...DB()])).toBe(2)
    expect(err).toContain('--name')
  })

  it('--by 闭集外 → 退出码 2', async () => {
    await seed()
    expect(await resolveCommand(['--name', 'u001', '--by', 'id', ...DB()])).toBe(2)
    expect(err).toContain('--by')
  })

  it('空 --name → 退出码 2（不把空串当名字去库里查）', async () => {
    await seed()
    expect(await resolveCommand(['--name', '', ...DB()])).toBe(2)
  })

  it('库不存在 / 未初始化 → store_not_initialized（不经 usage 降级）', async () => {
    // 不建库，直接指向一个不存在的路径。
    const code = await resolveCommand(['--name', 'u001', '--db', join(dir, 'nope.db')])
    expect(code).toBe(1)
    expect(errorOf().kind).toBe('store_not_initialized')
  })

  it('staff 被同名 view 取代 → 不执行 view、报同名对象不是基表', async () => {
    const s = await fresh()
    try {
      await s.query('CREATE TABLE "aux_staff" (id VARCHAR)')
      await s.query('DROP TABLE "staff"')
      await s.query('CREATE VIEW "staff" AS SELECT * FROM "aux_staff"')
    } finally {
      await s.close()
    }
    expect(await resolveCommand(['--name', 'u001', ...DB()])).toBe(1)
    expect(errorOf().kind).toBe('store_not_initialized')
    expect(String(errorOf().message)).toContain('不是基表')
    // Claude recheck28 P2-2：这里的修法必须与迁移层同源 —— 先给人工处理该对象，再给
    // 经渲染器带出的重建命令；此前这条只写「重建并重新同步（见 qiyu store init / sync run
    // 帮助）」，是一句没有可执行命令的散文。
    const h = String(errorOf().hint)
    expect(h).toContain('请先人工处理该对象（改名或删除）')
    expect(h).toContain("qiyu store init --db '<新路径>'")
    expect(h).toContain("qiyu sync run --db '<新路径>'")
    expect(h).toContain('把 <新路径> 整段替换成新的 --db 取值')
  })

  it('图例覆盖解析目标的每个叶子（客服与组两条形态都真跑）', async () => {
    await seed()
    await resolveCommand(['--name', 'u001', ...DB()])
    const staffNotes = meta().field_notes as Record<string, string>
    for (const k of ['target', 'target.entity', 'target.id', 'target.username', 'target.realname',
      'target.nickname', 'target.role', 'target.status', 'target.groups', 'target.groups[].id', 'target.groups[].name',
      'query', 'query.name', 'query.by', 'matched_by', 'not_found']) {
      expect(staffNotes[k], `客服图例缺 ${k}`).toBeTruthy()
    }
    out = ''
    await resolveCommand(['--name', '客服中心/售后', ...DB()])
    const groupNotes = meta().field_notes as Record<string, string>
    for (const k of ['target.name', 'target.member_count', 'target.members', 'target.members[].id',
      'target.members[].username', 'target.members[].realname', 'target.members[].nickname',
      'target.members[].status']) {
      expect(groupNotes[k], `组图例缺 ${k}`).toBeTruthy()
    }
  })
})

describe('resolve —— 成功输出的终端注入面（Codex recheck22 P2）', () => {
  it('库内用户名带 C1 → stdout 无原始 C1 字节，且值原样可读回', async () => {
    // 实测复现（Codex）：库里 username = 'u\u009b31m' 时，resolve 成功输出把原始字节
    // c2 9b 33 31 6d 写进 stdout（U+009B = CSI，终端可改色/清屏）；而同一数据走歧义
    // 错误路径却被 fail() 净化成 ·31m —— 同一命令两种行为。
    // 修法在唯一 JSON 出口等值转义（不改写数据值），故解析回来的字符串必须仍是原值。
    await seed()
    const evil = 'u\u009b31m'
    const s = await fresh()
    try {
      await s.upsert('staff', [staffRow({ id: '7001', username: evil, realname: '赵\u009d六',
        nickname: null, role: '0', status: '1', groupInfo: null })])
    } finally { await s.close() }

    expect(await resolveCommand(['--name', evil, ...DB()])).toBe(0)
    expect(out, 'stdout 里出现了原始 C1 控制字节').not.toMatch(/[\u0080-\u009F]/)
    const t = data().target as Record<string, unknown>
    expect(t.username, '值必须原样（等值转义，不改写数据）').toBe(evil)
    expect(t.realname).toBe('赵\u009d六')
    // 回显的入参同样是外部字节
    expect((data().query as Record<string, unknown>).name).toBe(evil)
  })

  it('0 命中时的 warning（含回显的入参）也不带原始 C1 字节', async () => {
    await seed()
    const evil = '不存在\u009b31m'
    expect(await resolveCommand(['--name', evil, ...DB()])).toBe(0)
    expect(out, 'stdout 里出现了原始 C1 控制字节').not.toMatch(/[\u0080-\u009F]/)
    expect(meta().not_found).toBe(true)
    expect(String(meta().warning)).toContain('精确')
  })
})
