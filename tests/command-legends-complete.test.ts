// tests/command-legends-complete.test.ts —— 「输出里的字段必须有释义」的**反向**兜底
// （2026-10-28）。
//
// 为什么单独一个文件：既有的图例测试（stats / sync / query / db / store / skill）大多是
// **单向**的 —— 图例里的键必须真实存在（防止解释一个读不到的字段）。但反方向
// 「输出里有这个字段、图例却没解释它」没人查，于是 `skill where` 的
// `cli_contract_version` 一直裸奔（2026-10-28 实测发现）。
//
// 本文件对**每条有图例的命令**跑真实输出，断言：data 里的每个字段要么被图例覆盖
// （`k` / `k.` / `k[]` 三种前缀），要么在自明清单里（如 `entity`、`links` 这类容器）。
import { describe, expect, beforeEach, afterEach, vi } from 'vitest'
import { it, captureSinks } from './helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run, versionFieldNotes } from '../src/cli.js'
import { skillCommand, whereFieldNotes } from '../src/commands/skill.js'
import { authCommand } from '../src/commands/auth.js'
import { ticketReadCommand } from '../src/commands/ticket-read.js'

vi.setConfig({ testTimeout: 30_000 })

let dir = ''
let out = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-legends-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', dir) // 隔离真实 ~
  vi.stubEnv('USERPROFILE', dir)
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const data = (): unknown => parsed().data
const notes = (): Record<string, string> =>
  (parsed().meta as Record<string, unknown>).field_notes as Record<string, string>

/** 字段 `k` 是否被图例覆盖（`k` 本身，或 `k.xxx` / `k[]` 这类子路径）。 */
function covered(k: string, keys: string[]): boolean {
  return keys.includes(k)
    || keys.some((n) => n.startsWith(`${k}.`) || n.startsWith(`${k}[]`))
}

/**
 * 断言 data 的每个字段都有释义（或明确列在自明清单里）。
 *
 * ⚠️ 根数组的已知坑（2026-12-10）：`Object.keys([...])` 取到的是下标（`"0"`），不是
 * 元素字段名 —— 直接套会拿一个永远对不上图例的键判红/判绿都是假的。根数组按**所有
 * 元素**的键集断言：只看首元素时，第二行才出现的字段（如 logs 的 operatorId）会整段
 * 逃过覆盖检查（2026-12-10 双路评审）。
 */
function assertAllCovered(where: string, selfEvident: string[] = []): void {
  const keys = Object.keys(notes())
  const d = data()
  const topKeys: string[] = Array.isArray(d)
    ? [...new Set(d.flatMap((row) => (
      row !== null && typeof row === 'object' ? Object.keys(row as Record<string, unknown>) : []
    )))]
    : (d !== null && typeof d === 'object' ? Object.keys(d as Record<string, unknown>) : [])
  for (const k of topKeys) {
    if (selfEvident.includes(k)) continue
    expect(covered(k, keys), `${where} 的字段 ${k} 没有释义（图例键：${keys.join('、')}）`).toBe(true)
  }
}

describe('每条有图例的命令：输出字段必须被图例覆盖（反向）', () => {
  it('skill where：含 cli_contract_version（此前裸奔）', async () => {
    out = ''
    expect(await skillCommand(['where'])).toBe(0)
    expect(Object.keys(notes()).sort()).toEqual(Object.keys(whereFieldNotes()).sort())
    assertAllCovered('skill where')
    // 显式钉住本轮修的那个键 —— 它曾经在输出里、却不在图例里
    expect(notes().cli_contract_version, '必须点明是 CLI 自己的契约号').toContain('本 CLI 自己的正文契约号')
    expect(notes().cli_contract_version, '必须说明与已安装那份是两个数').toContain('是两个数')
  })

  it('--version：两个键都有释义', async () => {
    out = ''
    expect(await run(['--version'])).toBe(0)
    expect(Object.keys(notes()).sort()).toEqual(Object.keys(versionFieldNotes()).sort())
    assertAllCovered('--version')
    expect(notes().skill_contract_version, '必须点明不是已安装那份的').toContain('不是已安装那份的')
    // CodeRabbit：null 的是整个 entity.installed，不是它下面的字段 —— 得先说清怎么判。
    expect(notes().skill_contract_version, '必须点明是 entity.installed 整体为 null')
      .toContain('整个 entity.installed 是 null')
  })

  it('auth whoami：四个键都有释义（profile 此前裸奔）', async () => {
    // ⚠️ 2026-10-29 实测：whoami 输出 `{configured, source, profile, robots}`，而
    // field_notes 只有三个键 —— `profile` 从引入起就没有释义。它是 Agent 判断
    // 「我写/读的是哪个档」的唯一依据，且**不保证该档存在**（env 拼错时照样回显）。
    vi.stubEnv('QIYU_APP_KEY', 'k-test')
    vi.stubEnv('QIYU_APP_SECRET', 's-test')
    out = ''
    expect(await authCommand(['whoami'])).toBe(0)
    assertAllCovered('auth whoami')
    expect(notes().profile, 'profile 必须给出完整选择顺序').toContain('QIYU_PROFILE')
    expect(notes().profile, 'profile 必须点明不保证该档存在').toContain('不保证该档在配置文件里存在')
  })

  it('auth login：四个键都有释义，且 source 的误导被点破', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test')
    vi.stubEnv('QIYU_APP_SECRET', 's-test')
    out = ''
    // ⚠️ `auth login` 只接受 `--profile`（不吃 `--db`）—— 配置文件路径由 HOME 决定，
    // 本用例已把 HOME 指向临时目录。
    expect(await authCommand(['login'])).toBe(0)
    assertAllCovered('auth login')
    // 实测：login 报 source=file，但环境变量仍在时下一次 whoami 会报 env ——
    // 「写进文件」不等于「下次从文件读」。
    expect(notes().source, 'source 必须点破「不等于下次从文件读」').toContain('不表示「下次会从文件读」')
    expect(notes().configured, 'configured 必须说明不代表有效').toContain('不代表它们有效')
    // CodeRabbit：不能把 auth whoami 当成「验证有效性」的手段 —— 它也只查存在性。
    expect(notes().configured, '必须点明 whoami 也不能验证有效性').toContain('不能验证有效性')
    expect(notes().profile, 'profile 必须给出完整选择顺序').toContain('QIYU_PROFILE')
    expect(notes().profile, 'profile 不能只说「缺省 default」').toContain('不要假定是 default')
  })

  it('api schema：data 字段必须被图例覆盖或属自明键（此前无「输出 ⊆ 图例」方向，2026-10-30 补）', async () => {
    // ⚠️ #38 挂账的 api schema 侧：此前只有「图例 ⊆ 输出」方向没人守反方向 ——
    // data 里多出没有释义的字段，Agent 拿到一个无从判断的键。
    out = ''
    expect(await run(['api', 'schema', 'ticket.search'])).toBe(0)
    // data 顶层：id/title/method/path/callable/dangerous/body_kind/has_body_schema/
    // params/response_shape（+ 条件 one_of/rate_limit）。除 id/title/method 三个自明键外
    // 都必须有释义；params 的释义挂在 params[].auto 上（容器本身不单列）。
    assertAllCovered('api schema', ['id', 'title', 'method'])
    // 显式钉住几个关键释义确实挂在输出的图例里（而不只是「存在某个键」）
    expect(notes().path, 'path 的 null 与 "/" 两种不可用形态必须被点破').toContain('入站占位符')
    expect(notes().callable, 'callable=false 的含义必须被点破').toContain('不可主动调用')
    expect(Object.keys(notes()), 'params 容器靠 params[].auto 释义').toContain('params[].auto')
  })

  // ticket 读族六命令（实时通道，fetch 打桩；list/count 用数字 id 零开库）。
  // 根数组（logs/filters）按所有元素的键**并集**断言 —— 见 assertAllCovered 的根数组判据。
  it('ticket search/list/count：data 字段都有释义', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test'); vi.stubEnv('QIYU_APP_SECRET', 's-test')
    const realFetch = globalThis.fetch
    try {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: JSON.stringify({ total: 1, tickets: [{ id: 9 }] }) }),
        { status: 200, headers: { 'content-type': 'application/json' } }))))
      out = ''
      expect(await ticketReadCommand(['search', '--since', '1d', '--until', '0d'])).toBe(0)
      assertAllCovered('ticket search')

      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: JSON.stringify({ total: 1, tickets: [{ id: 9 }] }) }),
        { status: 200, headers: { 'content-type': 'application/json' } }))))
      out = ''
      expect(await ticketReadCommand(['list', '--staff', '1001', '--filter-id', '9'])).toBe(0)
      assertAllCovered('ticket list')

      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: '7' }),
        { status: 200, headers: { 'content-type': 'application/json' } }))))
      out = ''
      expect(await ticketReadCommand(['count', '--staff', '1001', '--filter-id', '9'])).toBe(0)
      assertAllCovered('ticket count')
    } finally { vi.stubGlobal('fetch', realFetch) }
  })

  it('ticket get/logs/filters：data 字段都有释义（get 的厂商载荷整块锚 data）', async () => {
    vi.stubEnv('QIYU_APP_KEY', 'k-test'); vi.stubEnv('QIYU_APP_SECRET', 's-test')
    const realFetch = globalThis.fetch
    try {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, data: { id: 9, status: 20 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }))))
      out = ''
      expect(await ticketReadCommand(['get', '--ticket-id', '9'])).toBe(0)
      assertAllCovered('ticket get')

      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, data: [{
          // 第一行对齐真凭证抓取（private/evidence 的 03-logs.json）的 12 个真实顶层键，
          // 外加图例已解释的历史键（staffId/holderId 等来自更大样本）—— 守卫按「真实输出
          // 形态」判红，而不是按手写的旧 fixture（2026-12-10 复评 P2-1）。
          id: 1, time: 1791907200000, action: '创建', actionLang: '创建', actionType: 1,
          customerSee: false, isEditor: 0, operator: '张三', operatorCorpId: 5411798,
          worksheetMailBoo: false,
          info: [{ title: '标题', titleLang: '标题', content: '正文' }], corpName: null, staffId: 1001,
          holderId: -99, connectionId: 's1', custom: [{ value: '"x"' }],
          nodeInfoList: [{ name: 'TRIGGER_TASK' }],
        }, {
          // 第二行独有字段（operatorId 实测存在于真实日志行）：守卫只看首元素时
          // 这个字段会整段逃过覆盖检查（2026-12-10 双路评审）。
          id: 2, time: 1791907300000, action: '转交', actionType: 4, operatorId: 1001,
        }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }))))
      out = ''
      expect(await ticketReadCommand(['logs', '--ticket-id', '9'])).toBe(0)
      assertAllCovered('ticket logs')

      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
        JSON.stringify({ code: 200, message: JSON.stringify([
          { id: 123, name: '售后待处理', status: 1, crossType: 0 },
        ]) }),
        { status: 200, headers: { 'content-type': 'application/json' } }))))
      out = ''
      expect(await ticketReadCommand(['filters'])).toBe(0)
      assertAllCovered('ticket filters')
    } finally { vi.stubGlobal('fetch', realFetch) }
  })
})
