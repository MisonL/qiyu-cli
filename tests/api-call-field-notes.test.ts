// tests/api-call-field-notes.test.ts —— `api call` 的 meta 图例（2026-10-28）。
//
// 为什么单独一条：`api call` 的 `data` 是**上游载荷**（按信封形状取 data/result/staffInfo），
// 与其余命令的 `data`（CLI 自己的契约）不是一回事。`not_found` 只覆盖**结构性为空**，
// 是 Agent 最容易误读成「有数据」的地方。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from './helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apiCommand } from '../src/commands/api.js'
import { callFieldNotes, repairedWarningText } from '../src/commands/api-notes.js'

vi.setConfig({ testTimeout: 30_000 })

let dir = ''
let out = ''
let err = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-apinotes-'))
  out = ''
  err = ''
  captureSinks((s) => { out += s }, (x) => { err += x })
  vi.stubEnv('HOME', dir) // 隔离真实 ~
  vi.stubEnv('USERPROFILE', dir) // Windows 的 os.homedir() 读它
  vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test')
  vi.stubEnv('QIYU_APP_SECRET', 's-test')
})
afterEach(() => {
  vi.restoreAllMocks()
  // 与 tests/commands/api.test.ts 同款：stubBody 装的 fetch 是**全局**替身，
  // restoreAllMocks 不管它 —— 不显式清掉会漏给同 worker 的后续用例。
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const envelope = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const meta = (): Record<string, unknown> => envelope().meta as Record<string, unknown>
const notes = (): Record<string, string> => meta().field_notes as Record<string, string>

/** 按上游信封形状打桩：`data` 形状（ticket.search）与 `result` 形状（tag.all）不同。 */
function stubBody(body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
    JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))))
}

/**
 * 图例键里只有这些是条件键（可能不出现）。
 *
 * `unverified_endpoint` 按接口而非按响应决定：只有注册表 `verified:false` 的接口
 * 才输出。它「确实会出现」由 `tests/commands/api.test.ts` 的正向用例钉住
 * （`ticket.finish` 未实测 → 必须出现），这里只登记它为条件键。
 */
const CONDITIONAL = ['warnings', 'not_found', 'warning', 'repaired', 'note', 'unverified_endpoint']

describe('api call 的图例与真实输出', () => {
  it('成功响应：非条件键都在输出里，meta 的每个键都有释义（双向）', async () => {
    stubBody({ code: 200, message: JSON.stringify({ total: 1, tickets: [{ id: 1 }] }) })
    expect(await apiCommand(['call', 'ticket.search']), out.slice(0, 400)).toBe(0)
    const legend = Object.keys(callFieldNotes())
    // 正向：非条件键必须真实存在（data 在信封顶层，其余在 meta）
    expect(Object.keys(envelope()), 'data 必须在信封顶层').toContain('data')
    expect(meta().endpoint).toBe('ticket.search')
    for (const k of legend) {
      if (CONDITIONAL.includes(k)) continue
      const present = k === 'data' ? 'data' in envelope() : k in meta()
      expect(present, `图例键 ${k} 不在输出里`).toBe(true)
    }
    // 反向：meta 的每个键（field_notes 自身除外）都要有释义
    for (const k of Object.keys(meta())) {
      if (k === 'field_notes') continue
      expect(legend, `meta.${k} 没有释义`).toContain(k)
    }
  })

  it('ticket.search 有注册表 note：note 出现，图例解释它是静态说明', async () => {
    stubBody({ code: 200, message: JSON.stringify({ total: 0, tickets: [] }) })
    expect(await apiCommand(['call', 'ticket.search']), out.slice(0, 400)).toBe(0)
    expect(meta().note, 'ticket.search 的 note 必须透出').toBeTruthy()
    expect(notes().note, 'note 的释义必须点明是静态说明').toContain('静态说明')
  })

  it('结构上为空 → not_found + warning；图例点明业务为空不会置位', async () => {
    // tag.all 是 result 形状（信封 B）；空 result 判 notFound。
    stubBody({ code: 200, result: {} })
    expect(await apiCommand(['call', 'tag.all']), out.slice(0, 400)).toBe(0)
    expect(meta().not_found).toBe(true)
    expect(meta().warning).toBeTruthy()
    expect(notes().not_found, '必须点明业务为空不置位').toContain('没有 not_found 不等于有数据')
    expect(notes().not_found, '判据必须说清作用在解包后的 payload 上').toContain('判据作用在解包后的 payload 上')
    expect(notes().not_found).toContain('业务为空')
  })

  it('--no-validate：warnings 不出现，图例仍解释它', async () => {
    stubBody({ code: 200, message: JSON.stringify({ total: 0, tickets: [] }) })
    expect(await apiCommand(['call', 'ticket.search', '--no-validate']), out.slice(0, 400)).toBe(0)
    expect(meta().warnings).toBeUndefined()
    // ⚠️ 旧断言要求图例写「--no-validate 时恒不出现」—— 那是**假承诺**（2026-11-02 审查实测）：
    // skill 安装态提示经 `ok()` 的 mergeSkillWarning 并进**任何**成功输出的 meta.warnings，
    // `--no-validate` 也不例外（实测 `meta.warnings = ["skill 未安装到 …"]`，元素是裸字符串）。
    // 现在图例如实说「只保证不产生软告警」，并点明元素形状不统一。
    expect(notes().warnings, '--no-validate 的省略必须**收窄**到软告警，不能承诺整键不出现')
      .toContain('--no-validate 只保证不产生 ①')
    expect(notes().warnings, '必须点破元素形状不统一（消费者按 w.kind 会拿到 undefined）')
      .toContain('裸字符串')
    expect(notes().warnings, '必须点破 field 不是每个元素都有（non_json_body 没有它）')
      .toContain('non_json_body')
  })

  it('data 的释义必须点明是上游载荷、不要按其他命令的形状推断', () => {
    expect(callFieldNotes().data).toContain('不要按其他命令 data 的形状推断')
  })

  it('data 不得承诺「原样透传」或指路 api schema 查响应字段（2026-11-07 审查：两条都与实现相反）', () => {
    const d = callFieldNotes().data
    // 实测：形状 M 的载荷过 trim()，形状 C 先经 repairUnquotedIntKeys 修复 —— 不是原样。
    expect(d, '旧承诺「原样透传、不改写不脱敏」与 trim/修复相反，不得复活').not.toContain('原样透传')
    expect(d, '必须点明 trim 改写').toContain('trim')
    // 实测：api schema 只有请求侧 params 与 response_shape，没有任何响应字段表。
    expect(d, 'api schema 没有响应字段表，不能让人去那里查字段含义').not.toMatch(/字段含义用 `qiyu api schema/)
    expect(d, '必须如实说没有响应字段表').toContain('没有响应字段表')
  })

  it('图例不带 `**`、正文不含分隔符 `；`', () => {
    for (const [k, v] of Object.entries(callFieldNotes())) {
      expect(v, `${k} 含 **`).not.toContain('**')
      expect(v, `${k} 含分隔符 ；`).not.toContain('；')
    }
  })

  it('修复报文（ticket.new.detail 畸形 follower）：repaired 与 warning 在场、not_found 缺席、释义同时在场', async () => {
    // 设计稿 §7 f：修复成功是条件键 repaired 的唯一出现路径。CONDITIONAL 不加
    // repaired、或 warning 释义不跟着改，这条会红 —— 两个动作必须同批。
    const malformed = '{"code":200,"data":{"id":1,"content":"示例,123:说明",' +
      '"follower":{5000004:"Zhang San",5000001:"Some Department-Li Si"}}}'
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(malformed, { status: 200 }))))
    expect(await apiCommand(['call', 'ticket.new.detail', '--body', '{"ticketId":1}']), out.slice(0, 400)).toBe(0)
    expect(meta().repaired).toBe(true)
    // warning 与 ticket get 同一文案构造点（repairedWarningText）
    expect(meta().warning).toBe(repairedWarningText())
    expect(meta().not_found).toBeUndefined()
    // 双向图例：repaired 与 warning 的释义都在 field_notes 里
    expect(notes().repaired).toBeTruthy()
    expect(notes().warning).toMatch(/not_found 或 repaired/)
    // 载荷透出且正文字节不变（字符串感知定点修复的核心承诺）
    const data = envelope().data as Record<string, any>
    expect(data.content).toBe('示例,123:说明')
    expect(data.follower['5000004']).toBe('Zhang San')
  })
})
