// tests/query/custom-field.test.ts —— `query --custom-field`（月报的问题类型分布）。
//
// 三层：
//   1. 纯函数（label 解析 / 行合并）—— 前缀匹配、脏 description、确定性排序；
//   2. DuckDB 端到端（真实沙箱查询路径）：展开 payload.customFiled → 聚合 → label；
//      时间过滤走 --month；坏 JSON 行不炸整条查询；字段名不精确相等 → 0 行 + warning；
//   3. SQLite 端到端（同一条命令、另一后端）：两参数 json_each 的实测定型不回退。
// 全部合成数据（字段名/选项值都是测试造的字面量）；不触网。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from '../helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { queryCommand } from '../../src/commands/query.js'
import { storeCommand } from '../../src/commands/store.js'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { labelFromDescription, labelFromDescriptions, mergeCustomFieldRows } from '../../src/query/custom-field.js'
import type { Store } from '../../src/store/types.js'

vi.setConfig({ testTimeout: 30_000 })
const NODE_OK = Number(process.versions.node.split('.')[0]) >= 22

let home = ''
let out = ''
let err = ''
const duckPath = (): string => join(home, 'q.duckdb')
const sqlitePath = (): string => join(home, 'q.sqlite')

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'qiyu-customfield-'))
  out = ''; err = ''
  captureSinks((s) => { out += s }, (s) => { err += s })
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', ''); vi.stubEnv('QIYU_APP_SECRET', '')
  vi.stubEnv('QIYU_DB_PATH', ''); vi.stubEnv('QIYU_STORE_BACKEND', '')
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('测试禁止触网：fetch 被调用') }))
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

const data = (): Record<string, unknown> => JSON.parse(out).data as Record<string, unknown>
const meta = (): Record<string, unknown> => JSON.parse(out).meta as Record<string, unknown>
const errorOf = (): Record<string, unknown> => JSON.parse(out).error as Record<string, unknown>

// —— 纯函数 ——

describe('labelFromDescription', () => {
  it('取第一个前缀命中的 text 的后缀（不是"第一个元素"）', () => {
    const raw = JSON.stringify([{ text: 'C2-beta' }, { text: 'C1-alpha' }, { text: 'C1-gamma' }])
    expect(labelFromDescription('C1', raw)).toBe('alpha')
  })

  it('来源可以是字符串或已解析数组；未命中/不可解析/非数组 → null（不回退成整串）', () => {
    expect(labelFromDescription('C1', [{ text: 'C1-alpha' }])).toBe('alpha')
    expect(labelFromDescription('C1', JSON.stringify([{ text: 'C10-x' }]))).toBeNull()  // 前缀必须整段相等
    expect(labelFromDescription('C1', JSON.stringify([{ text: 'C1' }]))).toBeNull()    // 没有 `-` 分隔
    expect(labelFromDescription('C1', '{not json')).toBeNull()
    expect(labelFromDescription('C1', JSON.stringify({ text: 'C1-alpha' }))).toBeNull() // 对象不是数组
    expect(labelFromDescription(null, JSON.stringify([{ text: 'C1-alpha' }]))).toBeNull()
    expect(labelFromDescription('C1', null)).toBeNull()
  })

  it('后缀可以是空串（`C1-`）：原样返回，不折成 null', () => {
    expect(labelFromDescription('C1', JSON.stringify([{ text: 'C1-' }]))).toBe('')
  })
})

describe('labelFromDescriptions（多份 description 原文 → 单一 label）', () => {
  it('逐份解析、取字典序最小的非 null —— 字典序最小的那份解析不出时不得折成 null', () => {
    const raw = JSON.stringify(['[]', JSON.stringify([{ text: 'C2-beta' }])])
    expect(labelFromDescriptions('C2', raw)).toBe('beta')
    // 无匹配的排在前面也不影响
    expect(labelFromDescriptions('C2', JSON.stringify([JSON.stringify([{ text: 'X-x' }]), JSON.stringify([{ text: 'C2-alpha' }])]))).toBe('alpha')
    // 已解析形态与单份原文（防御）都接受
    expect(labelFromDescriptions('C1', [JSON.stringify([{ text: 'C1-a' }])])).toBe('a')
    expect(labelFromDescriptions('C1', JSON.stringify([{ text: 'C1-a' }]))).toBe('a')
    expect(labelFromDescriptions('C1', JSON.stringify([]))).toBeNull()
    expect(labelFromDescriptions(null, JSON.stringify(['[]']))).toBeNull()
  })
})

describe('mergeCustomFieldRows', () => {
  it('同 code 多行（防御漂移）→ sessions 取最大（每行已是 code 级 COUNT(DISTINCT)，相加会重复计）', () => {
    const rows = mergeCustomFieldRows([
      { code: 'C1', descriptions: JSON.stringify([JSON.stringify([{ text: 'C1-zeta' }])]), sessions: '2' },
      { code: 'C1', descriptions: JSON.stringify([JSON.stringify([{ text: 'C1-alpha' }])]), sessions: 3 },
      { code: 'C1', descriptions: JSON.stringify(['[]']), sessions: 1 },
    ])
    expect(rows).toEqual([{ code: 'C1', label: 'alpha', sessions: 3 }])
  })

  it('code 升序、null 排最后；非有限会话数按 0', () => {
    const rows = mergeCustomFieldRows([
      { code: null, descriptions: null, sessions: 1 },
      { code: 'B', descriptions: null, sessions: '2' },
      { code: 'A', descriptions: null, sessions: 1 },
      { code: 'C', descriptions: null, sessions: 'x' },
    ])
    expect(rows.map((r) => r.code)).toEqual(['A', 'B', 'C', null])
    expect(rows[2]?.sessions).toBe(0)
  })
})

// —— DuckDB 端到端 ——

/** 会话行（payload 里带 customFiled；startTime 是 epoch 毫秒串）。 */
const sessionRow = (id: string, startMs: number, payload: unknown): Record<string, unknown> => ({
  session_id: id, payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  staffId: '1000001', startTime: String(startMs), endTime: null, session_type: 'human',
  categoryDetail: null, userPhone: null, userName: null, userEmail: null, userAddress: null,
  fromIp: null, userIpCity: null, userCrmInfo: null, synchronized_at: null,
})

const OCT1 = Date.parse('2026-10-01T00:00:00+08:00')
const NOV1 = Date.parse('2026-11-01T00:00:00+08:00')

async function seedDuck(): Promise<void> {
  const s: Store = await createDuckDbStore(
    { backend: 'duckdb', path: duckPath(), readOnlyRetryMs: 30000, batchSize: 1000 }, 'rw')
  try {
    await s.init()
    await s.upsert('sessions', [
      // C1：三条描述原文不同（其中一条 description 有两项）——SQL 按原文分组，JS 合并
      sessionRow('s1', OCT1, { customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }, { text: 'C2-beta' }] }] }),
      sessionRow('s2', OCT1 + 1000, { customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }] }] }),
      sessionRow('s3', OCT1 + 2000, { customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }] }, { name: 'other', value: 'X', description: [{ text: 'X-x' }] }] }),
      // C2：description 为空 → label null
      sessionRow('s4', OCT1 + 3000, { customFiled: [{ name: 'category', value: 'C2', description: [] }] }),
      // 没有 value 键 → code null（原样成组，排最后）
      sessionRow('s5', OCT1 + 4000, { customFiled: [{ name: 'category', description: [{ text: 'C9-ignored' }] }] }),
      // 11 月的会话：--month 2026-10 必须排除它
      sessionRow('s6', NOV1, { customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }] }] }),
      // 坏 JSON 行：不能炸掉整月统计
      sessionRow('s7', OCT1 + 5000, '{not json'),
      // 没有 customFiled 键
      sessionRow('s8', OCT1 + 6000, { id: 's8' }),
      // 同一会话里同 name+同 code、description 原文不同：按 code 聚合只能计一次
      sessionRow('s9', OCT1 + 7000, { customFiled: [
        { name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }] },
        { name: 'category', value: 'C1', description: [{ text: 'C1-zeta' }] },
      ] }),
      // 对象形态的 customFiled（不是数组）：三后端都应忽略
      sessionRow('s10', OCT1 + 8000, { customFiled: { entry: { name: 'category', value: 'C9', description: [{ text: 'C9-x' }] } } }),
      // 字段名含引号与 `--`：参数化绑定应按字面匹配
      sessionRow('s11', OCT1 + 9000, { customFiled: [{ name: "weird'mark --", value: 'W1', description: [{ text: 'W1-w' }] }] }),
      // 同 code 的两个选中项、description 原文一份为空一份可解析：label 必须取可解析那份
      sessionRow('s12', OCT1 + 10000, { customFiled: [
        { name: 'category', value: 'C3', description: [] },
        { name: 'category', value: 'C3', description: [{ text: 'C3-gamma' }] },
      ] }),
      // JSON 字符串元素（内容像个对象）：三后端都应忽略（评审 F16）
      sessionRow('s13', OCT1 + 11000, { customFiled: [
        JSON.stringify({ name: 'category', value: 'C8', description: [{ text: 'C8-x' }] }),
      ] }),
      // 时间值脏（无 customFiled，不影响计数）：时间过滤排除它，并触发脏值诊断 warning（F6）
      { ...sessionRow('s14', 0, { id: 's14' }), startTime: 'not-a-date' },
    ])
  } finally {
    await s.close()
  }
}

async function q(...args: string[]): Promise<number> {
  out = ''; err = ''
  return queryCommand([...args, '--db', duckPath()])
}

describe('query --custom-field（DuckDB 端到端）', () => {
  it('整月聚合：code/label/sessions 三列，label 由 description 前缀解析', async () => {
    await seedDuck()
    expect(await q('--custom-field', 'category', '--month', '2026-10')).toBe(0)
    expect(data()['columns']).toEqual(['code', 'label', 'sessions'])
    // C1 = s1,s2,s3,s9（s9 同会话两条 C1 不同 description 只计一次）；C2 = s4；
    // 没有 value 的项单独成组（s5）；对象形态 customFiled（s10）被忽略。
    expect(data()['rows']).toEqual([
      { code: 'C1', label: 'alpha', sessions: 4 },
      { code: 'C2', label: null, sessions: 1 },
      { code: 'C3', label: 'gamma', sessions: 1 },   // F17：label 取可解析那份，不取字典序最小的空原文
      // C8（JSON 字符串元素）不出现：F16 的三后端一致忽略
      { code: null, label: null, sessions: 1 },
    ])
    expect(meta()['field']).toBe('category')
    expect(meta()['rows']).toBe(4)
    expect(meta()['truncated']).toBe(false)
    // query 族的闭区间右端：本月最后一刻（次月 1 日 0 点的会话不计入）
    expect(meta()['resolved_range']).toEqual(['2026-10-01T00:00:00+08:00', '2026-10-31T23:59:59.999+08:00'])
  })

  it('不给时间过滤 → 全表聚合（含 11 月那条），resolved_range 为 null', async () => {
    await seedDuck()
    expect(await q('--custom-field', 'category')).toBe(0)
    expect(meta()['resolved_range']).toBeNull()
    const rows = data()['rows'] as Array<{ code: string | null; sessions: number }>
    expect(rows.find((r) => r.code === 'C1')?.sessions).toBe(5)  // 含 11 月的 s6
  })

  it('字段名不精确相等 → 0 行 + 可操作 warning（不是静默空结果）', async () => {
    await seedDuck()
    expect(await q('--custom-field', 'Category', '--month', '2026-10')).toBe(0)
    expect(data()['rows']).toEqual([])
    const warnings = meta()['warnings'] as string[]
    expect(warnings.join('\n')).toContain('字段名')
    expect(warnings.join('\n')).toContain('大小写敏感')
  })

  it('--sql / --table 三选一互斥；--group-by / --no-mask / 空字段名 → usage', async () => {
    await seedDuck()
    expect(await q('--custom-field', 'category', '--sql', 'SELECT 1')).toBe(2)
    expect(out).toContain('--sql 与 --custom-field 互斥')
    expect(await q('--custom-field', 'category', '--table', 'sessions')).toBe(2)
    expect(out).toContain('--table 与 --custom-field 互斥')
    expect(await q('--custom-field', 'category', '--group-by', 'session_type')).toBe(2)
    expect(out).toContain('--group-by 只适用于 --table')
    expect(await q('--custom-field', 'category', '--no-mask')).toBe(2)
    expect(out).toContain('--no-mask 不适用于 --custom-field')
    expect(await q('--custom-field', '  ')).toBe(2)
    expect(out).toContain('不能是空串或纯空白')
  })

  it('字段名是参数值而不是 SQL 文本：特殊字符名可精确匹配，近邻名 0 行', async () => {
    await seedDuck()
    // 名字本身含引号与 `--`：参数化绑定按字面匹配到 seed 里那条
    expect(await q('--custom-field', "weird'mark --", '--month', '2026-10')).toBe(0)
    expect(data()['rows']).toEqual([{ code: 'W1', label: 'w', sessions: 1 }])
    // 近邻名（少一个字符）→ 0 行：证明匹配的是字面值而不是前缀/模糊
    out = ''
    expect(await q('--custom-field', "weird'mark -", '--month', '2026-10')).toBe(0)
    expect(data()['rows']).toEqual([])
    // 注入形态仍是参数值，不改变查询语义
    out = ''
    expect(await q('--custom-field', "category' OR 1=1 --", '--month', '2026-10')).toBe(0)
    expect(data()['rows']).toEqual([])
  })

  it('时间列有脏值时发诊断 warning（与 --table 同判据、同降级策略；评审 F6）', async () => {
    await seedDuck()
    expect(await q('--custom-field', 'category', '--month', '2026-10')).toBe(0)
    const w = (meta()['warnings'] as string[]).join(String.fromCharCode(10))
    expect(w).toContain('不符合约定形态')
    // 无时间过滤时不发该警告（脏值行照常返回，没有被丢弃）
    out = ''
    expect(await q('--custom-field', 'category')).toBe(0)
    expect((meta()['warnings'] as string[]).join(String.fromCharCode(10))).not.toContain('不符合约定形态')
  })

  it('截断警告只建议本模式接受的收窄参数（不提 --group-by —— 用了即 usage）', async () => {
    await seedDuck()
    expect(await q('--custom-field', 'category', '--limit', '1')).toBe(0)
    expect(meta()['truncated']).toBe(true)
    const w = (meta()['warnings'] as string[]).join('\n')
    expect(w).toContain('--since/--until/--month')
    expect(w).toContain('db describe sessions')
    // 回归钉子：原复用 --table 通道的文案，建议「过滤条件（…--group-by）收窄」——
    // 该模式对 --group-by 明文拒绝，照做即 usage。否定式披露（不支持）允许出现。
    expect(w).not.toContain('过滤条件（--since/--until/--group-by）')
    expect(w).toContain('该模式不支持 --group-by')
  })
})

// —— SQLite 端到端 ——

describe.skipIf(!NODE_OK)('query --custom-field（SQLite 端到端）', () => {
  it('同一命令在 SQLite 上给出一致的聚合（两参数 json_each 路径）', async () => {
    expect(await storeCommand(['init', '--backend', 'sqlite', '--db', sqlitePath()])).toBe(0)
    const Database = (await import('better-sqlite3')).default
    const db = new Database(sqlitePath())
    const ins = db.prepare('INSERT INTO "sessions" ("session_id","payload","startTime","session_type") VALUES (?,?,?,?)')
    // s1 内同 name+code 两条不同 description：按 code 聚合只计一次（会话数 2，不是 3）
    ins.run('s1', JSON.stringify({ customFiled: [
      { name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }, { text: 'C2-beta' }] },
      { name: 'category', value: 'C1', description: [{ text: 'C1-zeta' }] },
    ] }), String(OCT1), 'human')
    ins.run('s2', JSON.stringify({ customFiled: [{ name: 'category', value: 'C1', description: [{ text: 'C1-alpha' }] }] }), String(OCT1 + 1000), 'human')
    ins.run('s3', JSON.stringify({ customFiled: [{ name: 'category', value: 'C2', description: [] }] }), String(OCT1 + 2000), 'human')
    ins.run('s4', '{not json', String(OCT1 + 3000), 'human')
    // 对象形态：两参数 json_each 会展开对象的值 —— WHERE 的数组守卫必须挡住它
    ins.run('s5', JSON.stringify({ customFiled: { entry: { name: 'category', value: 'C9', description: [{ text: 'C9-x' }] } } }), String(OCT1 + 4000), 'human')
    // JSON 字符串元素：json_valid 为真、内容像对象 —— WHERE 的 j.type='object' 守卫挡住它（评审 F16）
    ins.run('s6', JSON.stringify({ customFiled: [JSON.stringify({ name: 'category', value: 'C7', description: [{ text: 'C7-x' }] })] }), String(OCT1 + 5000), 'human')
    db.close()
    out = ''
    expect(await queryCommand(['--custom-field', 'category', '--month', '2026-10',
      '--backend', 'sqlite', '--db', sqlitePath()])).toBe(0)
    expect(data()['columns']).toEqual(['code', 'label', 'sessions'])
    expect(data()['rows']).toEqual([
      { code: 'C1', label: 'alpha', sessions: 2 },
      { code: 'C2', label: null, sessions: 1 },
      // C7（JSON 字符串元素）不出现：与 DuckDB/PG 一致
    ])
  })
})
