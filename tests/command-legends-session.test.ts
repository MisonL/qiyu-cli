// tests/command-legends-session.test.ts —— 会话实时读族（7 命令）的图例三向守卫（v4 §4.6）。
//
// 三个方向各拦一种漂移，缺一向就有一类错误能静默上线：
//   · complete/reverse（输出→图例）：响应里出现一个没释义的键，Agent 无从判断它是不是 PII；
//   · shape（图例→夹具）：图例解释了一个响应里根本不存在的键，或改了键名而图例没跟着改。
// 反向守卫此前**只取数组首元素**，本族夹具刻意多元素、异形行，配 legend-guard.ts 的并集判据
// 才能逐行判（2026-12-10 评审核对后改造）。
//
// ⚠️ 夹具是**图例守卫夹具**（键集对齐图例，值合成），与 session.test.ts 的**脱敏单元夹具**
// 是两个用途：那边的键集要触发打码规则，这边的键集要跟图例双向对齐。改图例必须同时看两边。
// 全程 fetch 打桩 + 哨兵凭证，不打真实七鱼服务。
import { describe, expect, vi, beforeEach, afterEach } from 'vitest'
import { it, captureSinks } from './helpers/capture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionCommand } from '../src/commands/session.js'
import {
  anchored, assertLeavesCovered, assertLegendAnchored,
  containers, covered, leaves,
} from './helpers/legend-guard.js'
import { seedStaffGroupsDb } from './helpers/store-fixtures.js'
import { __resetBuckets } from '../src/core/http.js'

vi.setConfig({ testTimeout: 20_000 })

let home = ''
let out = ''
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'qiyu-sedlegend-'))
  out = ''
  captureSinks((s) => { out += s }, () => {})
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('QIYU_PROFILE', '')
  vi.stubEnv('QIYU_APP_KEY', 'k-test')
  vi.stubEnv('QIYU_APP_SECRET', 's-test')
  vi.stubEnv('QIYU_DB_PATH', '')
  __resetBuckets()
})
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const parsed = (): Record<string, unknown> => JSON.parse(out) as Record<string, unknown>
const data = (): unknown => parsed().data
const meta = (): Record<string, unknown> => (parsed().meta ?? {}) as Record<string, unknown>
const notes = (): Record<string, string> => (meta().field_notes ?? {}) as Record<string, string>

/** 信封级 meta 键：契约在 README「输出契约」一处说明，不属各命令的字段释义。 */
const ENVELOPE_META = ['endpoint', 'masked']

/** 跑一条命令并把三向判据套在本次输出上。 */
async function guard(label: string, argv: string[], fetchRaw: unknown,
                     opts: { selfEvident?: string[] } = {}): Promise<void> {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
    JSON.stringify(fetchRaw), { status: 200, headers: { 'content-type': 'application/json' } }))))
  out = ''
  expect(await sessionCommand(argv)).toBe(0)
  const keys = Object.keys(notes())
  const ls = leaves(data())
  assertLeavesCovered(label, keys, ls, Object.keys(meta()),
    [...(opts.selfEvident ?? []), ...ENVELOPE_META])
  assertLegendAnchored(label, keys, ls, Object.keys(meta()), containers(data()))
}

describe('session get：图例与载荷双向对齐', () => {
  // 键集取自 private 证据的键名清单（结构脱敏，值合成）；每条释义都要有承载。
  const payload = {
    code: 200,
    data: {
      customFiled: [{ name: '来源渠道', value: '13800008000' }],
      userCrmInfo: '{"level":"gold"}',
      createTime: '2026-12-10 11:48:45', endTime: 1796800000000,
      id: 13800008000, relatedId: -1, humanTransferSessionId: -1, userId: 999999,
      userPhone: '13800008000', userEmail: 'a@b.com', fromIp: '10.1.2.3',
      userName: '张三', userAddress: '某省某市', userIpCity: '某市',
      landPage: 'https://x.example/p?tel=13800008000', fromPage: 'https://x.example/',
      fromTitle: '来源页标题', description: '描述自由文本', searchKey: '检索词',
      evaluationRemark: '评价备注', transferRemarks: '转接备注', foreignId: 'ext-1',
      agentSensitiveWords: ['敏感词A'], customerSensitiveWords: ['敏感词B'],
      status: 4, staffName: '客服甲',
    },
  }
  it('三向对齐', async () => { await guard('session get', ['get', '13800008000'], payload) })

  it('必备点破逐条在场', async () => {
    await guard('session get', ['get', '13800008000'], payload)
    const n = notes()
    expect(n.customFiled, '必须点破厂商原文拼写不是 customFields').toContain('不是 customFields')
    expect(n.userCrmInfo, '必须点破是 JSON 字符串、不可当可信结构').toContain('JSON 字符串')
    expect(n.createTime, 'createTime 必须写明是字符串').toContain('字符串')
    expect(n.endTime, 'endTime 必须写明是数值形态、不承诺单位').toContain('数值形态')
    expect(n.userPhone, '专用电话字段必须说明非标准形态整值遮盖').toContain('整值遮盖')
    expect(n.masked_columns, '空数组不得被读成「响应无 PII」').toContain('不代表响应无 PII')
    expect(n.mask_warnings, '未登记键机制必须解释到「该键未脱敏」').toContain('未脱敏')
    expect(n.applied, '打码后的 session_id 必须声明不能反推完整输入').toContain('不能据此反推')
  })

  it('connectionId 不进 field_notes（它是入参事实，不是本响应的字段）', async () => {
    await guard('session get', ['get', '13800008000'], payload)
    expect(Object.keys(notes()), '响应 97 键样本里没有 connectionId，图例不得解释它')
      .not.toContain('connectionId')
    out = ''
    expect(await sessionCommand(['get', '--help'])).toBe(0)
    expect(out, '入参等价关系要在 --help 里说').toContain('connectionId')
    expect(out).toContain('export.session.one') // 分档：只有这一条有直接证据
  })
})

describe('session messages / template / live / categories / evaluation：图例与载荷双向对齐', () => {
  const rows = [
    { sessionId: 13800008000, userName: '张三', msg: '正文甲', mType: 200, time: 1796800000000,
      staffName: '客服甲', matchKnowledgeId: 0, isRichMedia: 0 },
    { sessionId: 13800008000, userName: '李四', msg: '正文乙', mType: 2, time: 1796800001000,
      staffName: '客服乙', matchKnowledgeId: 0, isRichMedia: 0 },
  ]
  it('messages 多元素夹具逐行判；time/msg 的形态承诺在场', async () => {
    await guard('session messages', ['messages', '13800008000'], { code: 200, data: rows })
    const n = notes()
    expect(n.msg, '必须点破正文默认不脱敏且可能携带 PII').toContain('可能携带客户 PII')
    expect(n.time, '数值形态必须写、单位必须不承诺').toContain('不承诺单位')
    expect(n.masked_columns, '行级路径形态要给例子').toContain('[].sessionId')
  })

  const template = {
    code: 200,
    message: JSON.stringify({
      templates: [{ id: 11, name: '默认模板', isDefault: 1, assignFields: [] }],
      selectedTemplateId: 11,
      historyFieldValues: [
        { fieldId: 1, fieldName: '备注', assignType: 0, fieldValue: '历史值甲 13800008000' },
        { fieldId: 2, fieldName: '渠道', assignType: 0, fieldValue: '历史值乙' },
      ],
      sessionInfo: { resolvedStatus: 1, category: null, remarks: '会话备注' },
    }),
  }
  it('template 的嵌套路径按真实键名释义（裸写 remarks 会指不到）', async () => {
    await guard('session template', ['template', '13800008000'], template)
    const n = notes()
    expect(Object.keys(n), '释义键必须是输出里真实存在的路径')
      .toContain('sessionInfo.remarks')
    expect(Object.keys(n)).toContain('historyFieldValues[].fieldValue')
    expect(n['sessionInfo.category'], 'category 可为 null 要写进释义').toContain('null')
  })

  it('live：-1 的双侧语义（请求=全部、响应=无数据）在场', async () => {
    await guard('session live', ['live'], {
      code: 200,
      message: JSON.stringify({
        sessionCount: 3, queueCount: -1, averageWaitingTime: -1, type: 1,
        averageFirstResponseTime: 12, evaluatePercent: -1,
      }),
    })
    expect(JSON.stringify(notes()), '响应侧 -1 必须解释为无数据').toContain('无数据')
    expect(JSON.stringify(notes()), '请求侧 -1 必须解释为全部').toContain('全部')
  })

  it('categories：children 叶子为 null（不是空数组）必须点破', async () => {
    await guard('session categories', ['categories'], {
      code: 200,
      message: JSON.stringify([
        { id: 1, name: '根甲', children: [{ id: 11, name: '子甲', children: null }] },
        { id: 2, name: '根乙', children: null },
      ]),
    })
    expect(notes().children, '必须写明叶子是 null 而非空数组').toContain('null')
  })

  it('evaluation：未知渠道静默返回 WEB 配置的告诫在场', async () => {
    await guard('session evaluation', ['evaluation'], {
      code: 200,
      data: {
        list: [
          { commentRequired: 0, name: '满意', tagList: ['a'], tagRequired: 0, value: 1 },
          { commentRequired: 1, name: '不满意', tagList: [], tagRequired: 1, value: 2 },
        ],
        messageInvite: '邀请话术', note: '说明', title: '满意度', type: 1,
      },
    })
    expect(JSON.stringify(notes())).toContain('不做枚举校验')
    expect(JSON.stringify(notes())).toContain('只表请求值')
  })
})

describe('queue：非空行键集未取证，守卫只验空载荷路径', () => {
  // 走**组名**路径：数字 id 不产生归属披露，图例的 `warning` 就没有承载，
  // 守卫会漏检「图例声明了某条 warning 却没人真的见到它」。
  it('staffInfo:[] 时图例仍对齐，且行键未取证被如实声明', async () => {
    const db = join(home, 'g.duckdb')
    await seedStaffGroupsDb(db, [{ id: 777, name: '守卫组' }])
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      JSON.stringify({ code: 200, staffInfo: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } }))))
    out = ''
    expect(await sessionCommand(['queue', '守卫组', '--db', db])).toBe(0)
    const keys = Object.keys(notes())
    const ls = leaves(data())
    assertLeavesCovered('session queue', keys, ls, Object.keys(meta()), ENVELOPE_META)
    assertLegendAnchored('session queue', keys, ls, Object.keys(meta()), containers(data()))
    const n = notes()
    expect(n.data, '空 staffInfo 是正常态、不是查无此物').toContain('正常态')
    expect(n.data, '必须点破 data 就是 staffInfo 数组本身').toContain('不是 data.staffInfo')
    expect(n.mask_warnings, '行键集未取证必须写在这里，不能假装已覆盖').toContain('未取证')
    expect(meta().warning, '本用例必须真的见到归属披露（否则 warning 无承载）')
      .toContain('快照归属无法确认')
  })
})

describe('守卫自身的判据：漏检形态必须判红', () => {
  // 这三条直接打**判据函数**（不是打命令），因为要证的是「判据不是空转」：
  // 每条都配一个只有它能拦住的反例 + 一个对照正例，正例不过就说明判据恒红、同样无效。
  it('异形行（第二行独有键）必须进叶子集，且不被首行图例覆盖', () => {
    const ls = leaves([{ sessionId: 1 }, { sessionId: 2, newVendorField: 'x' }])
    expect(ls).toContain('newVendorField') // 改造前只取首元素 → 这个键整段逃过检查
    expect(covered('newVendorField', ['sessionId'])).toBe(false)
    expect(covered('newVendorField', ['sessionId', 'newVendorField'])).toBe(true)
  })

  it('图例写了夹具里不存在的键 → anchored 判否（shape 向不是空转）', () => {
    const d = { sessionCount: 3, queueCount: -1 }
    expect(anchored('sessionCount', leaves(d), containers(d))).toBe(true)
    expect(anchored('ghostKey', leaves(d), containers(d))).toBe(false)
  })

  it('裸写 remarks 而真实路径是 sessionInfo.remarks → shape 向判否', () => {
    const d = { sessionInfo: { remarks: 'x' } }
    expect(anchored('remarks', leaves(d), containers(d))).toBe(false)
    expect(anchored('sessionInfo.remarks', leaves(d), containers(d))).toBe(true)
  })
})
