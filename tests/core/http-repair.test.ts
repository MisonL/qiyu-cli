// tests/core/http-repair.test.ts
// ticket.new.detail 的 follower 定点修复（设计稿 §4.4）——修复路径 a/b/b2/b3/b4/b5/c/d/e。
// 规则：修复只动顶层 data.follower 对象内部的**裸十进制整数键**，字符串字面量与其余
// 字节零改动；重复顶层 data / 重复 data.follower / 结构门不过一律不修，回落原乙类。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { call, __resetBuckets } from '../../src/core/http.js'
import { byId } from '../../src/core/registry/index.js'
import { tryRepairDetailFollower } from '../../src/core/envelope.js'
import type { QiyuError } from '../../src/core/errors.js'

const CREDS = { appKey: 'k', appSecret: 's' }
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  __resetBuckets()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const resp = (body: string, status = 200) =>
  Promise.resolve(new Response(body, { status, headers: { 'content-type': 'application/json' } }))

const callDetail = () => call(byId('ticket.new.detail'), {}, { credentials: CREDS })

// 设计稿 §10.2 的逐字畸形报文：follower 非空时整个响应体的键未加引号（双整数键）。
// 正文里刻意放 `示例,123:说明` —— 旧整段正则会把 `,123:` 误加引号（评审 P2-4 反例）。
const MALFORMED = '{"code":200,"data":{"id":5000161,"content":"示例,123:说明",' +
  '"follower":{5000004:"Zhang San",5000001:"Some Department-Li Si"}}}'

describe('tryRepairDetailFollower —— 纯函数级', () => {
  it('只用 res.text() 语义：输入字符串、输出解析后的根对象；字符串字面量零改动', () => {
    const root = tryRepairDetailFollower(MALFORMED) as any
    expect(root).not.toBeNull()
    expect(root.data.follower).toEqual({ 5000004: 'Zhang San', 5000001: 'Some Department-Li Si' })
    expect(root.data.content).toBe('示例,123:说明')
  })

  it('顶层不是对象 / data 不是对象 / 没有 follower / follower 不是对象 → null', () => {
    expect(tryRepairDetailFollower('[]')).toBeNull()
    expect(tryRepairDetailFollower('{"code":200,"data":null}')).toBeNull()
    expect(tryRepairDetailFollower('{"code":200,"data":{"x":1}}')).toBeNull()
    expect(tryRepairDetailFollower('{"code":200,"data":{"follower":"{}"}}')).toBeNull()
  })

  it('follower 内的键位上出现非十进制形态（负数/标识符）→ 不修', () => {
    expect(tryRepairDetailFollower('{"code":200,"data":{"follower":{-1:"x"}}}')).toBeNull()
    expect(tryRepairDetailFollower('{"code":200,"data":{"follower":{abc:"x"}}}')).toBeNull()
  })
})

describe('call() 修复路径（fetch 桩）', () => {
  it('a) 双整数键夹具：修复后解析成功 + repaired:true，正文与字符串值字节不变', async () => {
    fetchMock.mockImplementation(() => resp(MALFORMED))
    const r = await callDetail()
    expect(r.repaired).toBe(true)
    const p = r.payload as any
    expect(p.follower['5000004']).toBe('Zhang San')
    expect(p.follower['5000001']).toBe('Some Department-Li Si')
    expect(p.content).toBe('示例,123:说明')
    expect(p.id).toBe(5000161)
  })

  it('b) 未登记修复属性的端点收到同一畸形报文：仍报「响应不是合法 JSON」', async () => {
    // ticket.log 是 shape A、未登记 repairUnquotedIntKeys —— 行为必须完全不变。
    fetchMock.mockImplementation(() => resp(MALFORMED))
    const err = (await call(byId('ticket.log'), { ticketId: 1 }, { credentials: CREDS })
      .catch((e) => e)) as QiyuError
    expect(err.kind).toBe('internal')
    expect(err.message).toMatch(/不是合法 JSON/)
    expect((err as any).repaired).toBeUndefined()
  })

  it('b2) 同名异位（data:null、别处畸形 follower）→ 拒修，按原乙类报错', async () => {
    fetchMock.mockImplementation(() => resp('{"code":200,"data":null,"diagnostic":{"follower":{5000004:"x"}}}'))
    const err = (await callDetail().catch((e) => e)) as QiyuError
    expect(err.kind).toBe('internal')
    expect(err.message).toMatch(/不是合法 JSON/)
  })

  it('b3) 字符串值含转义引号、正文含 ,123: → 字符串字节不变', async () => {
    const body = '{"code":200,"data":{"content":"a,123:b",' +
      '"follower":{5000004:"Zhang \\"San\\"",5000001:"Li,123:Si"}}}'
    fetchMock.mockImplementation(() => resp(body))
    const r = await callDetail()
    expect(r.repaired).toBe(true)
    const p = r.payload as any
    expect(p.follower['5000004']).toBe('Zhang "San"')
    expect(p.follower['5000001']).toBe('Li,123:Si')
    expect(p.content).toBe('a,123:b')
  })

  it('b4) result/data 共存、data.follower 畸形 → 结构门拒修（envelope 会消费 result）', async () => {
    fetchMock.mockImplementation(() => resp('{"code":200,"result":{"ok":1},"data":{"follower":{5000004:"x"}}}'))
    const err = (await callDetail().catch((e) => e)) as QiyuError
    expect(err.kind).toBe('internal')
    expect(err.message).toMatch(/不是合法 JSON/)
  })

  it('b5) 重复顶层 data 键（首个含畸形 follower）→ 拒修', async () => {
    fetchMock.mockImplementation(() => resp(
      '{"code":200,"data":{"follower":{5000001:"a"}},"data":{"follower":"x"}}',
    ))
    const err = (await callDetail().catch((e) => e)) as QiyuError
    expect(err.kind).toBe('internal')
    expect(err.message).toMatch(/不是合法 JSON/)
  })

  it('结构门：缺 code → 拒修', async () => {
    fetchMock.mockImplementation(() => resp('{"data":{"follower":{5000004:"x"}}}'))
    const err = (await callDetail().catch((e) => e)) as QiyuError
    expect(err.kind).toBe('internal')
  })

  it('c) 正常报文不带 repaired 键', async () => {
    fetchMock.mockImplementation(() => resp('{"code":200,"data":{"id":1,"follower":{}}}'))
    const r = await callDetail()
    expect('repaired' in r).toBe(false)
  })

  it('d) 非 2xx 不修：429 + 「可修复」体 → rate_limit（先修会把限流误报成成功）', async () => {
    fetchMock.mockImplementation(() => resp(MALFORMED, 429))
    const err = (await callDetail().catch((e) => e)) as QiyuError
    expect(err.kind).toBe('rate_limit')
  })

  it('e) 5xx + 畸形体 → network（可重试）', async () => {
    fetchMock.mockImplementation(() => resp(MALFORMED, 502))
    const err = (await callDetail().catch((e) => e)) as QiyuError
    expect(err.kind).toBe('network')
    expect(err.retryable).toBe(true)
  }, 15_000)
})
