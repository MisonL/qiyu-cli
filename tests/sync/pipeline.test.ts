// tests/sync/pipeline.test.ts
// D-T10：会话导出四步流水线（create→poll→download→unzip→parse）+ sessions 表任务。
// Review Focus 4 钉死：JSONL 末尾 `startTime=...,endTime=...` 尾行标记跳过、空行跳过。
// 实测事实（设计稿 §7.5）：窗口 ≤6 天、overlapDays=1、水位 endTime（导出按 endTime 过滤）；
// 解压密码 = appKey 前 12 字符（ZipCrypto）；去重按 session.id（绝不能按导出任务 key）；
// enrich 派生 session_type（staffId 数字判别：< -1 robot / == -1 internal / > 0 human）+
// categoryDetail 归一化（导出 " / " 带空格 → 无空格）；PII 列 sensitive: true。
// 真库夹具照 tests/store/duckdb.test.ts；http mock 照 tests/core/http.test.ts。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, strToU8 } from 'fflate'
import { createDuckDbStore } from '../../src/store/duckdb.js'
import { runTask } from '../../src/sync/engine.js'
import { RateGate } from '../../src/sync/rate-gate.js'
import { parseJsonl, parseExportFixture, unzipPasswordZip, runExportPipeline, type PipelineCtx } from '../../src/sync/tasks/pipeline.js'
import { __setSleep as __setPaceSleep } from '../../src/sync/tasks/pace.js'
import { SESSIONS_TASKS, taskById as sessionsById, assertFixtureGranularity } from '../../src/sync/tasks/sessions.js'
import { __resetBuckets } from '../../src/core/http.js'
import { tableByName } from '../../src/store/schema.js'
import type { RunCtx, SyncTask } from '../../src/sync/types.js'
import type { Store, StoreConfig } from '../../src/store/types.js'

vi.setConfig({ testTimeout: 15_000 })

const DAY = 86_400_000
const APP_KEY = 'testkey123456'   // 前 12 字符 = 'testkey12345'（解压密码）

let dir = ''
let cfg: StoreConfig
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qiyu-pipeline-'))
  cfg = { backend: 'duckdb', path: join(dir, 'q.db'), readOnlyRetryMs: 30000, batchSize: 1000 }
  __resetBuckets()
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

async function fresh(): Promise<Store> {
  const s = await createDuckDbStore(cfg, 'rw')
  await s.init()
  return s
}

function ctx(store: Store, over: Partial<RunCtx> = {}): RunCtx {
  return {
    store,
    credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
    gate: new RateGate(store, () => 0),
    clock: () => 1_700_000_000_000,
    rangeOverride: over.rangeOverride ?? { start: 0, end: DAY },
    ...over,
  }
}

// —— 测试内合成加密 zip（ZipCrypto，与实现侧解密同算法的逆）——
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (c >>> 1) ^ 0xEDB88320 : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()
function crc32(buf: Uint8Array): number {
  let c = 0xFFFFFFFF
  for (const b of buf) c = (c >>> 8) ^ CRC_TABLE[(c ^ b) & 0xFF]
  return (c ^ 0xFFFFFFFF) >>> 0
}

/** 单条目的 ZipCrypto 加密数据（加密头 12 字节 + deflate 密文），密码即密钥种子。
 * checkByte 缺省 = CRC 高字节（非 bit3 写法）；bit3 时按 PKWARE 约定传修改时间高字节。
 * truncateCompBytes：把 deflate 密文截断到指定字节数 —— 造「压缩流中途缺尾」的坏归档
 * （解压器会先吐出一部分输出，再报流结构错）。CD 的 csize 随之变短，其余字段不动。 */
function encryptEntry(content: string, password: string,
  checkByte?: number, truncateCompBytes?: number): { enc: Uint8Array; crc: number; rawLen: number } {
  const raw = strToU8(content)
  const full = deflateSync(raw, { level: 6 })
  const comp = truncateCompBytes === undefined ? full : full.subarray(0, truncateCompBytes)
  // ZipCrypto 密钥初始化与更新（PKWARE APPNOTE）—— 密钥按条目重置（标准行为）
  const keys = [0x12345678, 0x23456789, 0x34567890]
  const upd = (b: number): void => {
    keys[0] = ((keys[0] >>> 8) ^ CRC_TABLE[(keys[0] ^ b) & 0xFF]) >>> 0
    keys[1] = (keys[1] + (keys[0] & 0xFF)) >>> 0
    keys[1] = (Math.imul(keys[1], 134775813) + 1) >>> 0
    keys[2] = ((keys[2] >>> 8) ^ CRC_TABLE[(keys[2] ^ (keys[1] >>> 24)) & 0xFF]) >>> 0
  }
  for (const ch of strToU8(password)) upd(ch)
  const crc = crc32(raw)
  // 加密头 12 字节：11 随机 + 1 校验字节 —— ZipCrypto 对整个明文流
  //（含这 12 字节头）连续加密，密钥状态跨头/体连续
  const hdr = new Uint8Array(12)
  for (let i = 0; i < 11; i++) hdr[i] = (i * 37 + 11) & 0xFF
  hdr[11] = checkByte ?? ((crc >>> 24) & 0xFF)
  const enc = new Uint8Array(hdr.length + comp.length)
  const stream = (K: number[]): number => {
    const k = ((K[2] | 2) & 0xFFFF) >>> 0
    return (Math.imul(k, k ^ 1) >>> 8) & 0xFF
  }
  for (let i = 0; i < hdr.length; i++) {
    enc[i] = hdr[i] ^ stream(keys)
    upd(hdr[i])
  }
  for (let i = 0; i < comp.length; i++) {
    enc[hdr.length + i] = comp[i] ^ stream(keys)
    upd(comp[i])
  }
  return { enc, crc, rawLen: raw.length }
}

const le = (v: number, bytes: number): Uint8Array => {
  const a = new Uint8Array(bytes)
  for (let i = 0; i < bytes; i++) a[i] = (v >>> (8 * i)) & 0xFF
  return a
}

/** 多文件 ZipCrypto 加密 zip（deflate 方法）—— 测试合成专用。
 * entries 顺序即容器内条目顺序（message.txt 在前的用例靠它构造）。
 * bit3=true 时本地头 crc/csize 置 0、置数据描述符标志位，真实 crc 只写在 central directory；
 * 且按 PKWARE/Info-ZIP 约定把**加密头校验字节写成 DOS 修改时间高字节**（modTime=0x3A20
 * → 0x3A）——写入方在 bit3 下无法预先知道 CRC（修复批 4 #6）。数据区后补一个 12 字节
 * 数据描述符（可选记录，真实写入器会写；条目定位不得依赖它）。 */
function makeEncryptedZip(entries: Array<{ name: string; content: string; truncateCompBytes?: number }>, password: string,
  bit3 = false): Uint8Array {
  const MOD_TIME = 0x3A20   // 合成 DOS 修改时间：高字节 0x3A（≠ 任何真实 CRC 高字节的概率极高）
  const bodies: Uint8Array[] = []
  const cds: Uint8Array[] = []
  let offset = 0
  for (const { name, content, truncateCompBytes } of entries) {
    const { enc, crc, rawLen } = encryptEntry(content, password,
      bit3 ? ((MOD_TIME >>> 8) & 0xFF) : undefined, truncateCompBytes)
    const nameBytes = strToU8(name)
    const lfh = new Uint8Array(30 + nameBytes.length)
    lfh.set([0x50, 0x4B, 0x03, 0x04])
    lfh.set(le(20, 2), 4)        // version
    lfh.set(le(bit3 ? 0x0009 : 0x0001, 2), 6)   // flags: bit0 加密（+bit3 数据描述符）
    lfh.set(le(8, 2), 8)         // method deflate
    lfh.set(le(0, 2), 10); lfh.set(le(0, 2), 12)   // time/date（非 bit3 时为 0）
    if (bit3) lfh.set(le(MOD_TIME, 2), 10)         // bit3：加密头校验字节来源
    lfh.set(le(bit3 ? 0 : crc, 4), 14)          // bit3 时本地头 crc=0（真实值在中央目录）
    lfh.set(le(bit3 ? 0 : enc.length, 4), 18)   // bit3 时本地头 csize=0
    lfh.set(le(bit3 ? 0 : rawLen, 4), 22)       // bit3 时本地头 usize=0
    lfh.set(le(nameBytes.length, 2), 26)
    lfh.set(le(0, 2), 28)
    lfh.set(nameBytes, 30)
    // 数据描述符（bit3）：[可选签名][crc][csize][usize]，紧跟在数据之后
    const dd = bit3 ? new Uint8Array(16) : new Uint8Array(0)
    if (bit3) {
      dd.set(le(0x08074b50, 4), 0)
      dd.set(le(crc, 4), 4); dd.set(le(enc.length, 4), 8); dd.set(le(rawLen, 4), 12)
    }
    const body = new Uint8Array(lfh.length + enc.length + dd.length)
    body.set(lfh); body.set(enc, lfh.length); body.set(dd, lfh.length + enc.length)
    const cd = new Uint8Array(46 + nameBytes.length)
    cd.set([0x50, 0x4B, 0x01, 0x02])
    cd.set(le(20, 2), 4); cd.set(le(20, 2), 6)
    cd.set(le(0x0001, 2), 8)
    cd.set(le(8, 2), 10)
    if (bit3) cd.set(le(MOD_TIME, 2), 12)
    cd.set(le(crc, 4), 16)
    cd.set(le(enc.length, 4), 20)
    cd.set(le(rawLen, 4), 24)
    cd.set(le(nameBytes.length, 2), 28)
    cd.set(le(0, 2), 30); cd.set(le(0, 2), 32); cd.set(le(0, 2), 34)
    cd.set(le(0, 2), 36); cd.set(le(0, 4), 38)
    cd.set(le(offset, 4), 42)   // local header offset
    cd.set(nameBytes, 46)
    bodies.push(body); cds.push(cd)
    offset += body.length
  }
  const body = new Uint8Array(bodies.reduce((n, b) => n + b.length, 0))
  let o = 0
  for (const b of bodies) { body.set(b, o); o += b.length }
  const cdAll = new Uint8Array(cds.reduce((n, c) => n + c.length, 0))
  o = 0
  for (const c of cds) { cdAll.set(c, o); o += c.length }
  const eocd = new Uint8Array(22)
  eocd.set([0x50, 0x4B, 0x05, 0x06])
  eocd.set(le(0, 2), 8)            // 盘号
  eocd.set(le(entries.length, 2), 10)   // central directory 条目数
  eocd.set(le(cdAll.length, 4), 12)     // central directory 大小
  eocd.set(le(body.length, 4), 16)      // central directory 偏移 = local body 之后
  const out = new Uint8Array(body.length + cdAll.length + eocd.length)
  out.set(body); out.set(cdAll, body.length); out.set(eocd, body.length + cdAll.length)
  return out
}

const SESSION_ROW = {
  id: 15503545983, staffId: 1000002, startTime: 1698800000000, endTime: 1698800600000,
  categoryDetail: '售前 / 退换货 / 物流 / 催单', userName: '测试甲', userPhone: '', userEmail: '',
  userAddress: '', fromIp: '', userIpCity: '', userCrmInfo: '', staffName: '测试甲',
}
const TAIL_LINE = `startTime=${SESSION_ROW.startTime},endTime=${SESSION_ROW.endTime}`

/** 尾部标记行 = 导出自己的窗口声明（C-8）：端到端用例必须让它声明**请求的那个窗口**，
 * 否则任务层的窗口核对会（正确地）判形态漂移。 */
const tailFor = (w: { start: number; end: number }): string => `startTime=${w.start},endTime=${w.end}`

describe('parseJsonl（Review Focus 4 钉死）', () => {
  it('2 合法行 + 尾行标记 + 空行 → rows=2、tailSkipped=true、fixture 带出尾行原文（C-8）', () => {
    const text = [
      JSON.stringify({ id: 1, staffId: 1000002 }),
      '',
      JSON.stringify({ id: 2, staffId: -1000002 }),
      TAIL_LINE,
      '',
    ].join('\n')
    const r = parseJsonl(text)
    expect(r.rows).toEqual([
      { id: 1, staffId: 1000002 },
      { id: 2, staffId: -1000002 },
    ])
    expect(r.tailSkipped).toBe(true)
    // C-8：原文不再是丢弃物 —— 它是导出自己的窗口声明，由任务层与请求窗口核对
    expect(r.fixture).toBe(TAIL_LINE)
    expect(parseExportFixture(r.fixture!)).toEqual({
      start: SESSION_ROW.startTime, end: SESSION_ROW.endTime,
    })
  })

  it('无尾行（纯合法行）→ tailSkipped=false、fixture 缺省；非 JSON 且非尾行 → 显式失败', () => {
    const ok = parseJsonl(JSON.stringify({ id: 1 }))
    expect(ok.tailSkipped).toBe(false)
    expect(ok.fixture).toBeUndefined()
    expect(() => parseJsonl('not json at all')).toThrow()
    // 形似但不是该形态（超宽数字 / 多字段）→ 不算尾标记，按形态漂移显式失败
    expect(() => parseJsonl(`startTime=${'9'.repeat(20)},endTime=1`)).toThrow(/第 1 行/)
    expect(() => parseJsonl('startTime=1,endTime=2,total=3')).toThrow(/第 1 行/)
  })

  it('F 中-1：解析失败的错误消息只带行号/长度，绝不回显行原文（PII 红线）', () => {
    const pii = JSON.stringify({ id: 1, userPhone: '13800001111', userName: '张三', fromIp: '1.2.3.4' })
    let msg = ''
    try {
      parseJsonl(`${JSON.stringify({ id: 0 })}\n{broken ${pii}`)
    } catch (e) { msg = (e as Error).message }
    expect(msg).toMatch(/第 2 行/)
    expect(msg).toMatch(/不回显/)
    // 行内容（PII 片段）绝不能出现在错误消息里
    expect(msg).not.toContain('13800001111')
    expect(msg).not.toContain('张三')
    expect(msg).not.toContain('1.2.3.4')
    expect(msg).not.toContain(pii)
  })

  it('Codex recheck22 P2：标记后追加 JSON 行 → 形态漂移显式失败（不回显行原文）', () => {
    // 旧实现：标记后照常收行、fixture 取最后一个 → 「末尾再放一个覆盖请求窗口的标记」
    // 即可让声明窗口之外的行进入落库。现在标记必须是最后一个非空行。
    const pii = JSON.stringify({ id: 2, userPhone: '13900002222' })
    const text = `${JSON.stringify({ id: 1 })}\n${TAIL_LINE}\n${pii}\n`
    let msg = ''
    try {
      parseJsonl(text)
    } catch (e) { msg = (e as Error).message }
    expect(msg).toMatch(/第 2 行是尾部标记行/)
    expect(msg).toMatch(/其后第 3 行仍有内容/)
    expect(msg).toMatch(/形态漂移/)
    // PII 红线：错误消息不带行原文，只带行号与长度
    expect(msg).not.toContain('13900002222')
    expect(msg).not.toContain(pii)
    expect(msg).toMatch(new RegExp(`该行长度 ${pii.length} 字节`))
    // 对照：同一内容去掉标记后的 JSON 行是合法输入（证明红是标记位置造成的）
    expect(parseJsonl(`${JSON.stringify({ id: 1 })}\n${pii}`).rows).toHaveLength(2)
  })

  it('Codex recheck22 P2：重复标记行 → 显式失败（不静默采用最后一个）', () => {
    // 旧实现 fixture 被后一个标记覆盖：包内结构异常信号静默丢失。
    const second = 'startTime=100,endTime=200'
    let msg = ''
    try {
      parseJsonl(`${JSON.stringify({ id: 1 })}\n${TAIL_LINE}\n${second}\n`)
    } catch (e) { msg = (e as Error).message }
    expect(msg).toMatch(/第 2 行与第 3 行都是尾部标记行/)
    expect(msg).toMatch(/形态漂移/)
    // 标记行本身无 PII（两个整数时间戳），不要求「不回显」；但必须点出「只应有一行」
    expect(msg).toMatch(/只应有一行/)
    // 反向：单个标记 + 末尾空行仍是合法输入（真实导出形态）
    const ok = parseJsonl(`${JSON.stringify({ id: 1 })}\n${TAIL_LINE}\n\n`)
    expect(ok.fixture).toBe(TAIL_LINE)
    expect(ok.rows).toEqual([{ id: 1 }])
  })
})

/** 定位中央目录第一个条目的「解压后大小」字段（CD 偏移 24）与其本地头对应字段（偏移 22）。
 * 与实现的定位路径一致：EOCD（从尾往前找签名）→ CD 起始偏移（EOCD 偏移 16）。 */
function uncompressedSizeOffsets(zip: Uint8Array): { cd: number; local: number } {
  const u32 = (o: number): number => (zip[o] | (zip[o + 1] << 8) | (zip[o + 2] << 16) | (zip[o + 3] << 24)) >>> 0
  let eocd = -1
  for (let i = zip.length - 22; i >= 0; i--) { if (u32(i) === 0x06054b50) { eocd = i; break } }
  if (eocd < 0) throw new Error('夹具坏了：找不到 EOCD')
  const cdStart = u32(eocd + 16)
  if (u32(cdStart) !== 0x02014b50) throw new Error('夹具坏了：CD 记录签名不符')
  return { cd: cdStart + 24, local: u32(cdStart + 42) + 22 }
}

/** 造假夹具：把归档自报的「解压后大小」改成 declaredBytes（其余字节一个不动）。
 * 用于验证护栏看的是实际解出的字节，而不是写入方自报的元数据。 */
function underreportUncompressedSize(zip: Uint8Array, declaredBytes: number): Uint8Array {
  const out = zip.slice()
  const at = uncompressedSizeOffsets(zip)
  for (const o of [at.cd, at.local]) {
    for (let k = 0; k < 4; k++) out[o + k] = (declaredBytes >>> (8 * k)) & 0xFF
  }
  return out
}

const readU32 = (z: Uint8Array, o: number): number =>
  (z[o] | (z[o + 1] << 8) | (z[o + 2] << 16) | (z[o + 3] << 24)) >>> 0

describe('zip 解压（密码 = appKey 前 12 字符）', () => {
  it('合成加密 zip → 解出 session.txt → parse（12 字符密码往返）', async () => {
    const zip = makeEncryptedZip([{ name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n${TAIL_LINE}\n` }], APP_KEY.slice(0, 12))
    const text = await unzipPasswordZip(zip, APP_KEY)
    const r = parseJsonl(text)
    expect(r.rows).toEqual([SESSION_ROW])
    expect(r.tailSkipped).toBe(true)
  })

  it('错密码 → 显式失败（不静默给乱码）', async () => {
    const zip = makeEncryptedZip([{ name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n` }], APP_KEY.slice(0, 12))
    await expect(unzipPasswordZip(zip, 'wrong-password')).rejects.toThrow()
  })

  it('两条件目（message.txt 在前）→ 按名匹配只解出 session.txt（fix 中-3 钉死）', async () => {
    const zip = makeEncryptedZip([
      { name: 'message.txt', content: 'not the file you want' },
      { name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n` },
    ], APP_KEY.slice(0, 12))
    const text = await unzipPasswordZip(zip, APP_KEY)
    const r = parseJsonl(text)
    expect(r.rows).toEqual([SESSION_ROW])
  })

  it('zip 内没有 session.txt → 显式抛错（不静默取第一个条目）', async () => {
    const zip = makeEncryptedZip([{ name: 'message.txt', content: 'x' }], APP_KEY.slice(0, 12))
    await expect(unzipPasswordZip(zip, APP_KEY)).rejects.toThrow(/session.txt/)
  })

  it('D 中-1：bit3 数据描述符（本地头 crc=0）→ 真密码仍可解（crc 从中央目录取）', async () => {
    const zip = makeEncryptedZip(
      [{ name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n` }],
      APP_KEY.slice(0, 12), true)
    const text = await unzipPasswordZip(zip, APP_KEY)
    const r = parseJsonl(text)
    expect(r.rows).toEqual([SESSION_ROW])
  })

  it('D 中-1：bit3 数据描述符 + 错密码 → 显式失败（绝不静默吐乱码）', async () => {
    const zip = makeEncryptedZip(
      [{ name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n` }],
      APP_KEY.slice(0, 12), true)
    await expect(unzipPasswordZip(zip, 'wrong-password-xx')).rejects.toThrow(/密码错误/)
  })

  it('修复批 4 #5：两条目 + bit3（session.txt 在后）→ 以中央目录定位仍能取到', async () => {
    // 旧实现的本地头步进遇 bit3 会落在数据描述符上（签名不符）→ 循环退出 →
    // session.txt 永远找不到（旧的 bit3 用例只有单条目，掩盖了这条路径）。
    const zip = makeEncryptedZip([
      { name: 'message.txt', content: '先去的那条消息文件' },
      { name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n${TAIL_LINE}\n` },
    ], APP_KEY.slice(0, 12), true)
    const text = await unzipPasswordZip(zip, APP_KEY)
    const r = parseJsonl(text)
    expect(r.rows).toEqual([SESSION_ROW])
    expect(r.fixture).toBe(TAIL_LINE)
  })

  it('修复批 4 #6：bit3 且加密头写的是修改时间高字节 → 合法包可解（CRC 由解压结果全量校验）', async () => {
    // PKWARE/Info-ZIP 约定：bit3 时写入方无法预知 CRC → 第 12 字节写 DOS 修改时间高字节。
    // 旧实现恒与 CRC 高字节比较 → 把合法包判成「密码错误」。
    const zip = makeEncryptedZip(
      [{ name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n` }],
      APP_KEY.slice(0, 12), true)
    const text = await unzipPasswordZip(zip, APP_KEY)
    expect(parseJsonl(text).rows).toEqual([SESSION_ROW])
    // 错密码仍显式失败（校验字节是时间字节时同样拦得住）
    await expect(unzipPasswordZip(zip, 'wrong-password-xx')).rejects.toThrow(/密码错误/)
  })

  it('解压结果超上限 → 显式失败（zip 炸弹不许顶爆内存；Codex recheck14 P2）', async () => {
    // 高压缩比归档：1 MiB 重复字符 deflate 后只有几 KB —— 旧实现 inflateRaw 无上限累积，
    // 真实 zip 炸弹可以放大到数百倍直至 OOM（被杀 → 本轮结果与标记一起丢）。
    const big = 'A'.repeat(1024 * 1024)
    const zip = makeEncryptedZip([{ name: 'session.txt', content: big }], APP_KEY.slice(0, 12))
    // 上限 4 KiB ≪ 解压结果 1 MiB → 必须显式失败并给出缩小窗口的恢复动作
    await expect(unzipPasswordZip(zip, APP_KEY, 4 * 1024)).rejects.toThrow(/解压结果超过上限/)
    // 对照：同一包在上限充足时正常解出（护栏只拦超限，不误伤正常包）
    const text = await unzipPasswordZip(zip, APP_KEY, 2 * 1024 * 1024)
    expect(text.length).toBe(1024 * 1024)
  })

  it('上限按实际解出的字节判定，不信归档自报的大小（低报 size 元数据的 zip；CodeRabbit recheck17 major）', async () => {
    // CodeRabbit 问：会不会拿 zip 元数据里声明的「解压后大小」当判据 —— 那样写入方把
    // usize 谎报成 10 字节就能绕过护栏。实现只累加 inflate 实际吐出的字节，CD/本地头的
    // 大小字段完全不读（centralDirectoryEntry 只取 crc/csize/localOffset）。
    const big = 'A'.repeat(1024 * 1024)
    const zip = makeEncryptedZip([{ name: 'session.txt', content: big }], APP_KEY.slice(0, 12))
    const patched = underreportUncompressedSize(zip, 10)
    // 自检：补丁必须真的落在两个大小字段上（落偏了本用例就退化成「普通超限」的空测试）
    const at = uncompressedSizeOffsets(patched)
    expect(readU32(patched, at.cd)).toBe(10)
    expect(readU32(patched, at.local)).toBe(10)
    // 对照：谎报大小的归档本身完好 —— 上限充足时照常解出全量（失败只可能来自护栏）
    expect((await unzipPasswordZip(patched, APP_KEY, 2 * 1024 * 1024)).length).toBe(1024 * 1024)
    // 上限 4 KiB ≪ 实际解出 1 MiB → 仍须显式失败（信自报大小就会放行）
    await expect(unzipPasswordZip(patched, APP_KEY, 4 * 1024)).rejects.toThrow(/解压结果超过上限/)
  })

  it('截断的坏归档：有上限时先报上限错（证明在解压过程中就停了），无上限时才报流错（CodeRabbit recheck18 major）', async () => {
    // recheck18 指出上一条用例只看「报出的已解出量」—— 若实现先整包解出、再报第一个
    // 越界块，断言仍会通过，zip 炸弹的内存风险还在。本用例用**截断的 deflate 流**
    // 造出「解压器吐出部分输出后必报流结构错」的坏归档：
    //   · 有上限 → 必须在流错之前撞上限并停手（报「解压结果超过上限」）；
    //   · 无上限 → 必须报流结构错（证明归档确实是坏流，上面的上限错不是夹具损坏误报）。
    // 「先整包解出再判」的实现会先撞流错 → 有上限那半边红。
    const big = 'A'.repeat(16 * 1024 * 1024)
    // 压缩后约 16 KiB；截掉一半，解压器先吐约 8 MiB 再报流错（实测 Node 24 / fflate）
    const zip = makeEncryptedZip(
      [{ name: 'session.txt', content: big, truncateCompBytes: 8 * 1024 }], APP_KEY.slice(0, 12))
    const capped = await unzipPasswordZip(zip, APP_KEY, 4 * 1024).then(
      () => '意外解出', (e: unknown) => e)
    expect(String(capped), '有上限：先撞上限、在坏流报错之前就停手').toMatch(/解压结果超过上限/)
    const uncapped = unzipPasswordZip(zip, APP_KEY)
    // 自检必须**先断言拒绝**：若将来实现把坏流当正常结束，否定断言会让夹具失效假绿。
    await expect(uncapped, '无上限：坏归档必须被拒绝（不许静默吐出部分内容）').rejects.toThrow()
    const uncappedErr = await uncapped.then(
      () => '意外解出', (e: unknown) => e)
    expect(String(uncappedErr), '无上限：拒绝的成因必须是流错/CRC，而不是上限护栏').not.toMatch(/解压结果超过上限/)
  })

  it('护栏在 inflate 过程中封顶，不是全解出来以后再判（CodeRabbit recheck17 major）', async () => {
    // 判据挪到读循环之后（先分配完整输出再比较）时这一步会解出整包 16 MiB —— 那正是
    // zip 炸弹顶爆内存的形态。唯一的外部可观测点是错误里报出的「已解出」字节数：
    // 必须远小于全量。阈值取全量的 1/4（4 MiB）—— zlib 的输出块远小于此，
    // 断言不依赖具体分块大小；而「先全解出再判」的实现报出的是 16.0 MiB，必红。
    const big = 'A'.repeat(16 * 1024 * 1024)
    const zip = makeEncryptedZip([{ name: 'session.txt', content: big }], APP_KEY.slice(0, 12))
    const err = await unzipPasswordZip(zip, APP_KEY, 4 * 1024).then(
      () => '意外解出（未超限？）', (e: unknown) => String(e))
    expect(err).toMatch(/解压结果超过上限/)
    const m = /已解出\s+([\d.]+)\s*MiB/.exec(err)
    expect(m, `错误里应有「已解出 N MiB」的计量：${err}`).not.toBeNull()
    const reportedMiB = Number(m?.[1])
    expect(reportedMiB, `已解出量应贴近 4 KiB 上限而非全量 16 MiB：${err}`).toBeLessThan(4)
  })
})

describe('runExportPipeline —— 四步流水线 mock', () => {
  // 流水线 ctx：RunCtx 基础上追加油水线注入面（fetchZip/poll 节奏）
  function pipeCtx(store: Store, over: Partial<RunCtx> & Partial<PipelineCtx> = {}): PipelineCtx {
    return { credentials: ctx(store).credentials, ...over } as PipelineCtx
  }

  it('create 返回 key → check 先 14403 后成功链接 → fetchZip 返回合成 zip → 行落库（session.id 主键 upsert）', async () => {
    // 尾标记声明请求窗口 [0, DAY]（C-8）：流水线把它带出为 fixture，不再 void 丢弃
    const W = { start: 0, end: DAY }
    const zip = makeEncryptedZip([{ name: 'session.txt', content: `${JSON.stringify(SESSION_ROW)}\n${tailFor(W)}\n` }], APP_KEY.slice(0, 12))
    const fetchMock = vi.fn()
      // 1. create：{code:200, message:"<任务key>"}（形状 A，key 在 message）
      .mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({
        code: 200, message: 'task-key-0001',
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
      // 2. check：先 14403 Wait...（信封 A）
      .mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({
        code: 14403, message: 'Wait...',
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
      // 3. check：完成 → 下载链接在 message
      .mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({
        code: 200, message: 'https://qiyukf.com/export/download/abc.zip',
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const r = await runExportPipeline({ start: 0, end: DAY }, pipeCtx(store, {
        credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
        fetchZip: async () => zip,
        pollIntervalMs: 0,
      }))
      expect(fetchMock.mock.calls.length).toBe(3)
      expect(r.sessions).toEqual([SESSION_ROW])
      // C-8 新出口：尾标记原文随流水线返回（不再在 pipeline 内被丢弃）
      expect(r.fixture).toBe(tailFor(W))
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('D 中-2：窗口无效（start==end / start>end / 非有限数）→ usage、零请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const base = pipeCtx(store, {
        credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
        fetchZip: async () => new Uint8Array(),
        pollIntervalMs: 0,
      })
      await expect(runExportPipeline({ start: DAY, end: DAY }, base)).rejects.toMatchObject({ kind: 'usage' })
      await expect(runExportPipeline({ start: DAY, end: 0 }, base)).rejects.toMatchObject({ kind: 'usage' })
      await expect(runExportPipeline({ start: Number.NaN, end: DAY }, base)).rejects.toMatchObject({ kind: 'usage' })
      expect(fetchMock.mock.calls.length, '本地参数问题绝不发请求').toBe(0)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('D 中-2：create 载荷无可用 message（形态漂移）→ 显式失败', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      code: 200, message: 'OK',   // 无 data、message 是 'OK'（占位）→ 归一化层即判失败
    }), { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      const store = await fresh()
      await expect(runExportPipeline({ start: 0, end: DAY }, pipeCtx(store, {
        credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
        fetchZip: async () => new Uint8Array(),
        pollIntervalMs: 0,
      }))).rejects.toThrow(/占位符|message 载荷/)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('D 中-2：导出 zip 未加密（bit0 缺失）→ 显式失败（注册表假设失效可见）', async () => {
    // 明文 zip：本地头无 bit0（直接 deflateSync，不加密）。带合法 EOCD + 中央目录，
    // 让失败落在「未加密」这条守卫上（与修复批 4 #5 的定位改造一致：先定位条目、
    // 再读 flags；只有没有 central directory 的畸形 zip 才报缺 EOCD）。
    const content = `${JSON.stringify(SESSION_ROW)}\n`
    const comp = deflateSync(strToU8(content), { level: 6 })
    const nameBytes = strToU8('session.txt')
    const lfh = new Uint8Array(30 + nameBytes.length)
    lfh.set([0x50, 0x4B, 0x03, 0x04])
    lfh.set(le(20, 2), 4)
    lfh.set(le(0, 2), 6)            // flags = 0：未加密
    lfh.set(le(8, 2), 8)
    lfh.set(le(crc32(strToU8(content)), 4), 14)
    lfh.set(le(comp.length, 4), 18)
    lfh.set(le(strToU8(content).length, 4), 22)
    lfh.set(le(nameBytes.length, 2), 26)
    lfh.set(nameBytes, 30)
    const body = new Uint8Array(lfh.length + comp.length)
    body.set(lfh); body.set(comp, lfh.length)
    // 中央目录：cd 的 flags 字段必须与本地头一致（0）——bit3=false 的条目
    const cd = new Uint8Array(46 + nameBytes.length)
    cd.set([0x50, 0x4B, 0x01, 0x02])
    cd.set(le(20, 2), 4); cd.set(le(20, 2), 6)
    cd.set(le(0x0001, 2), 8)
    cd.set(le(8, 2), 10)
    cd.set(le(crc32(strToU8(content)), 4), 16)
    cd.set(le(comp.length, 4), 20)
    cd.set(le(strToU8(content).length, 4), 24)
    cd.set(le(nameBytes.length, 2), 28)
    cd.set(le(0, 4), 42)
    cd.set(nameBytes, 46)
    const eocd = new Uint8Array(22)
    eocd.set([0x50, 0x4B, 0x05, 0x06])
    eocd.set(le(1, 2), 10)
    eocd.set(le(cd.length, 4), 12)
    eocd.set(le(body.length, 4), 16)
    const zip = new Uint8Array(body.length + cd.length + eocd.length)
    zip.set(body); zip.set(cd, body.length); zip.set(eocd, body.length + cd.length)
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({
        code: 200, message: 'task-key-0009',
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
      .mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({
        code: 200, message: 'https://qiyukf.com/export/plain.zip',
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      await expect(runExportPipeline({ start: 0, end: DAY }, pipeCtx(store, {
        credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
        fetchZip: async () => zip,
        pollIntervalMs: 0,
      }))).rejects.toThrow(/未加密/)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('poll 有界：持续 14403 超过预算 → 显式失败（不无限等待）', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({
        code: 200, message: 'task-key-0002',
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
      .mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
        code: 14403, message: 'Wait...',
      }), { status: 200, headers: { 'content-type': 'application/json' } }))))
    try {
      const store = await fresh()
      await expect(runExportPipeline({ start: 0, end: DAY }, pipeCtx(store, {
        credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
        fetchZip: async () => new Uint8Array(),
        pollIntervalMs: 0, maxPolls: 3,
      }))).rejects.toThrow(/14403|轮询/)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // audit4 P1（端到端请求计数回归）：`export.session` 是 sync 域唯一 dangerous=true 的端点。
  // create 请求被服务端处理后返回限频/14500 时，错误带 `mayHaveApplied: true` —— 任务层
  // `callPaced` 与引擎层 `isTransient` 都必须据此终止自动重放，否则一次用户确认会变成
  // 两次导出任务创建（服务端已建任务、响应被限频/系统繁忙截断是最容易触发的形态）。
  it('audit4 P1：create 返回业务限频 14009（危险接口、已发出后）→ 整条流水线只发一次请求且保留执行标记', async () => {
    const waits: number[] = []
    __setPaceSleep(async (ms) => { waits.push(ms) })
    const fetchMock = vi.fn()
      .mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
        code: 14009, message: 'server said no',   // 中性 message：不走「措辞命中限频」的旁路，钉死 14009 码路径
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const err = await runExportPipeline({ start: 0, end: DAY }, pipeCtx(store, {
        credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
        fetchZip: async () => new Uint8Array(),
        pollIntervalMs: 0,
      })).then(() => null, (e) => e)
      expect(err).toMatchObject({ code: '14009', kind: 'rate_limit', mayHaveApplied: true })
      expect(fetchMock, '一次副作用就是一次请求：任务层 callPaced 不得重放').toHaveBeenCalledTimes(1)
      expect(waits, '不等待 —— 等待只为重放服务').toEqual([])
      await store.close()
    } finally {
      vi.unstubAllGlobals()
      __setPaceSleep(async () => {})
    }
  })

  it('audit4 P1：create 返回 14500（internal、已发出后）→ 同样只发一次且保留执行标记', async () => {
    const waits: number[] = []
    __setPaceSleep(async (ms) => { waits.push(ms) })
    const fetchMock = vi.fn()
      .mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
        code: 14500, message: '系统繁忙',
      }), { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const err = await runExportPipeline({ start: 0, end: DAY }, pipeCtx(store, {
        credentials: { appKey: APP_KEY, appSecret: 'test-secret' },
        fetchZip: async () => new Uint8Array(),
        pollIntervalMs: 0,
      })).then(() => null, (e) => e)
      expect(err).toMatchObject({ code: '14500', kind: 'internal', mayHaveApplied: true })
      expect(fetchMock, '任务层不重放；引擎层的整窗重放由 isTransient 判据挡（engine.test.ts）')
        .toHaveBeenCalledTimes(1)
      expect(waits).toEqual([])
      await store.close()
    } finally {
      vi.unstubAllGlobals()
      __setPaceSleep(async () => {})
    }
  })
})

describe('SESSIONS_TASKS 任务声明', () => {
  it('1 任务：sessions.export，windowed、maxWindowDays=6、overlapDays=1、水位 endTime、upsertRows', () => {
    expect(SESSIONS_TASKS.map((t) => t.id)).toEqual(['sessions.export'])
    const t = sessionsById('sessions.export')!
    expect(t.kind).toBe('windowed')
    expect(t.table).toBe('sessions')
    expect(t.maxWindowDays).toBe(6)      // 实测 143.5h 通过 / 144.0h 报 14004
    expect(t.overlapDays).toBe(1)        // 相邻窗口必须重叠（跨窗长会话会漏）
    expect(t.watermark).toEqual({ field: 'endTime', initial: null })   // 导出按 endTime 过滤
    expect(t.write).toEqual({ kind: 'upsertRows' })
    expect(t.primaryKey).toEqual(['session_id'])
  })

  it('enrich：staffId=-1000002 → robot；-1 → internal；1000002 → human（数字判别，staffId 是 VARCHAR 落库）', async () => {
    const t = sessionsById('sessions.export')!
    const mk = (id: number, staffId: number) => ({
      session_id: String(id), staffId: String(staffId),
    }) as Record<string, unknown>
    const e = t.enrich!
    expect(e(mk(1, -1000002))).toMatchObject({ session_id: '1', session_type: 'robot' })
    expect(e(mk(2, -1))).toMatchObject({ session_id: '2', session_type: 'internal' })
    expect(e(mk(3, 1000002))).toMatchObject({ session_id: '3', session_type: 'human' })
  })

  it('enrich（C 中-6/C 低-7）：staffId=0 不静默判 human（未知形态落 null）；空串/缺 id 行丢弃', () => {
    const t = sessionsById('sessions.export')!
    const e = t.enrich!
    // staffId=0 是实测样本中从未出现的形态：静默归 human 会伪造「人工接待」的事实
    expect(e({ session_id: '4', staffId: '0' })).toMatchObject({ session_type: null })
    expect(e({ session_id: '5', staffId: 0 })).toMatchObject({ session_type: null })
    // 空串/缺 id 行：丢弃且不计入 fetched（返回 null）
    expect(e({ session_id: '', staffId: '1000002' })).toBeNull()
    expect(e({ staffId: '1000002' })).toBeNull()
    // ⚠️ 别名一边为空串、另一边有值时必须取有值的那一边 —— fetch 的丢弃判据与 enrich 的
    // 投影共用同一个 sessionKeyOf（此前两处各写一份 `a ?? b` 且次序相反：fetch 用
    // `session_id ?? id`、投影用 `id ?? session_id`，`{id:'', session_id:'x'}` 会在
    // fetch 判「有键」、在 enrich 判「缺键」→ written < expected → 整窗回滚）。
    expect(e({ id: '', session_id: '6', staffId: '1000002' })).toMatchObject({ session_id: '6' })
    expect(e({ id: 7, session_id: '', staffId: '1000002' })).toMatchObject({ session_id: '7' })
  })

  it('enrich：categoryDetail "a / b / c / d" → "a/b/c/d"（归一化），且同输入同输出（确定性）', async () => {
    const t = sessionsById('sessions.export')!
    const row = { session_id: '9', staffId: '1000002', categoryDetail: 'a / b / c / d' }
    expect(t.enrich!(row)).toMatchObject({ categoryDetail: 'a/b/c/d' })
    expect(t.enrich!(row)).toEqual(t.enrich!(row))
  })
})

describe('schema v7 迁移 —— sessions 表', () => {
  it('sessions 表在 TABLES：PII 七列 sensitive: true（information_schema 不可见则经元数据断言）', () => {
    const t = tableByName('sessions')!
    expect(t.primaryKey).toEqual(['session_id'])
    for (const name of ['userPhone', 'userName', 'userEmail', 'userAddress', 'fromIp',
      'userIpCity', 'userCrmInfo']) {
      expect(t.columns.find((c) => c.name === name)?.sensitive, `${name}`).toBe(true)
    }
    // 非敏感列不误标（契约诚实性：sensitive 不得按名称模式泛化）
    expect(t.columns.find((c) => c.name === 'staffId')?.sensitive).toBe(false)
  })

  it('session_type 派生列不进主键、确定性派生（红线 1 推论）', () => {
    const t = tableByName('sessions')!
    expect(t.columns.some((c) => c.name === 'session_type')).toBe(true)
    expect(t.primaryKey).not.toContain('session_type')
  })
})

describe('sessions 任务全链路（重叠去重按 session.id）', () => {
  /** 合成导出 zip：rows + 尾标记行（声明 `declared` 窗口 —— 正常形态是它与请求窗口一致）。 */
  function mkZip(rows: unknown[], declared: { start: number; end: number }): Uint8Array {
    const lines = rows.map((r) => JSON.stringify(r))
    return makeEncryptedZip([{ name: 'session.txt', content: `${lines.join('\n')}\n${tailFor(declared)}\n` }], APP_KEY.slice(0, 12))
  }
  /** 从已 stub 的全局 fetch 里读**最近一次 create 的请求窗口**（多窗/多次 runTask 下
   * create 不是第 1 次调用：check 的 body 是 {key}，按形状挑 {start,end} 的最后一个）。 */
  function requestedWindow(): { start: number; end: number } {
    const calls = (globalThis.fetch as unknown as {
      mock: { calls: [string, { body?: string }][] }
    }).mock.calls
    for (let i = calls.length - 1; i >= 0; i--) {
      const raw = calls[i]![1]?.body
      if (typeof raw !== 'string') continue
      try {
        const b = JSON.parse(raw) as Record<string, unknown>
        if (typeof b.start === 'number' && typeof b.end === 'number') {
          return { start: b.start, end: b.end }
        }
      } catch { /* 非 JSON body 跳过 */ }
    }
    throw new Error('测试 harness：fetch mock 里找不到 create 请求体')
  }
  /** 包装任务 fetch：fetchZip 按**本窗实际请求窗口**合成 zip（正常形态：尾标记声明 = 请求窗口）。
   * ⚠️ 不能拿引擎窗 `w` 声明：引擎 Range 是半开 [start, end)，导出请求是闭区间
   * [start, end−1]（2026-11-08 实测：跨度恰 144.0h 被服务端 14004 拒绝）—— 声明用 w 会让
   * 每个正常窗都比实际请求宽 1ms，被判成 export_window_mismatch 假 gap。这里从 create
   * 请求体读真实请求，不重复实现「半开→闭区间」规则。 */
  function withZip(t: SyncTask, rows: unknown[]): SyncTask {
    const orig = t.fetch
    return { ...t, fetch: async (w, c) => orig(w, { ...c,
      fetchZip: async () => mkZip(rows, requestedWindow()), pollIntervalMs: 0 } as never) }
  }
  function mocksFor(): ReturnType<typeof vi.fn> {
    // 按调用序循环供给 create → check（多窗口流水线各自走一遍同一序列；zip 由 fetchZip 注入）
    let i = 0
    return vi.fn(() => {
      const msg = i++ % 2 === 0 ? 'task-key-x' : 'https://qiyukf.com/export/x.zip'
      return Promise.resolve(new Response(JSON.stringify({ code: 200, message: msg }),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    })
  }

  it('两窗口含同 session.id → 落库行数 1（upsert 幂等吸收重叠；去重按 session.id 不按任务 key）', async () => {
    const row = { ...SESSION_ROW }
    const fetchMock = mocksFor()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const t = withZip(sessionsById('sessions.export')!, [row])
      const ctx1 = ctx(store, { rangeOverride: { start: 0, end: 6 * DAY } })
      const r1 = await runTask(t, ctx1)
      const r2 = await runTask(t, { ...ctx1, rangeOverride: { start: 5 * DAY, end: 11 * DAY } })
      expect(r1.status).toBe('complete')
      expect(r2.status).toBe('complete')
      // 正常形态（尾标记声明 = 请求窗口）不产生任何缺口（C-8：核对通过 = 无 gap）
      expect(r1.gaps).toEqual([])
      expect(r2.gaps).toEqual([])
      expect(await store.count('sessions')).toBe(1)   // 同 id 两窗口重叠 → 1 行
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('导出请求是闭区间 [start, end−1]：跨度必须**严格小于** maxWindowDays×86400000（恰 144.0h 实测 14004）', async () => {
    // 2026-11-08 真实凭证实测：create 跨度恰 518400000ms（6×86400000 = 144.0h）→
    // `14004 Timestamp interval limit`，518399999ms（143.9999h）通过。此前引擎的半开窗
    // 被原样当请求发出去，`sync run sessions.export` 每个 6 天窗都 fetch_failed、一行不落。
    // 本用例钉住：create 请求体的跨度严格小于窗口上限，且声明窗口 = 实际请求时不产生假 gap。
    const fetchMock = mocksFor()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const t = withZip(sessionsById('sessions.export')!, [SESSION_ROW])
      const r = await runTask(t, ctx(store, { rangeOverride: { start: 0, end: 6 * DAY } }))
      expect(r.status).toBe('complete')
      const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)
      expect(body).toEqual({ start: 0, end: 6 * DAY - 1 })
      expect(body.end - body.start).toBeLessThan(6 * DAY)   // 恰等于 6 天即 14004
      expect(r.gaps).toEqual([])                            // 声明 = 实际请求 → 无 gap
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('缺 id 的行在 fetch 侧丢弃并记 row_missing_key：整窗不回滚、apiCount 不含它', async () => {
    // 旧行为：缺 id 行留到 enrich 才丢，而 apiCount 已按丢弃前取好 → written < expected
    // → 整窗 count_mismatch 回滚（连正常行一起丢），gap 只说「应写 N 实际 M」不点名成因。
    const fetchMock = mocksFor()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const good = { ...SESSION_ROW }
      const bad = { ...SESSION_ROW, id: '', session_id: '' }   // 缺 id（空串）
      const t = withZip(sessionsById('sessions.export')!, [good, bad])
      const r = await runTask(t, ctx(store, { rangeOverride: { start: 0, end: 6 * DAY } }))
      expect(r.status).toBe('complete')
      expect(r.rows).toMatchObject({ fetched: 1, written: 1 })
      expect(await store.count('sessions')).toBe(1)
      const gap = r.gaps.find((g) => g.reason === 'row_missing_key')
      expect(gap, '丢弃必须留痕').toBeDefined()
      expect(gap!.detail).toMatch(/1 行缺 id/)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('键取第一个非空候选：{id:7, session_id:""} 必须落库为 7，不得在 fetch 侧被误丢', async () => {
    // ⚠️ 只测 enrich 会漏（CodeRabbit PR #67 抓到）：fetch 的丢弃判据与 sessionRow 的投影
    // 各写一份 `a ?? b` 时次序写反 —— `{id:7, session_id:''}` 在 fetch 判「缺键」被丢、
    // 水位照常推进，而 enrich 单测（直接喂行）根本看不到这条路径。走 runTask 全链路。
    const fetchMock = mocksFor()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const row = { ...SESSION_ROW, id: 7, session_id: '' }
      const t = withZip(sessionsById('sessions.export')!, [row])
      const r = await runTask(t, ctx(store, { rangeOverride: { start: 0, end: 6 * DAY } }))
      expect(r.status).toBe('complete')
      expect(r.rows).toMatchObject({ fetched: 1, written: 1 })
      const q = await store.query('SELECT session_id FROM sessions')
      expect(q.rows.map((x) => String(x.session_id))).toEqual(['7'])
      expect(r.gaps.find((g) => g.reason === 'row_missing_key'),
        '有键的行不得被记成缺键').toBeUndefined()
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('流水线行落库：session.id → session_id VARCHAR 主键、派生 session_type 落库', async () => {
    const fetchMock = mocksFor()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const store = await fresh()
      const t = withZip(sessionsById('sessions.export')!, [SESSION_ROW])
      const r = await runTask(t, ctx(store, {
        rangeOverride: { start: 0, end: 6 * DAY },
      }))
      expect(r.status).toBe('complete')
      expect(r.rows.written).toBe(1)
      const rows = await store.query('SELECT session_id, session_type, staffId FROM sessions')
      expect(rows.rows).toEqual([{
        session_id: '15503545983', session_type: 'human', staffId: '1000002',
      }])
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('C-8：尾部标记行（导出窗口声明）与请求窗口核对', () => {
  function mkZipWith(content: string): Uint8Array {
    return makeEncryptedZip([{ name: 'session.txt', content }], APP_KEY.slice(0, 12))
  }
  /** create/check/zip 三段 mock（zip 由注入的 fetchZip 供给，不走全局 fetch）。 */
  function stubCreateCheck(): ReturnType<typeof vi.fn> {
    let i = 0
    const m = vi.fn(() => {
      const msg = i++ % 2 === 0 ? 'task-key-c8' : 'https://qiyukf.com/export/c8.zip'
      return Promise.resolve(new Response(JSON.stringify({ code: 200, message: msg }),
        { status: 200, headers: { 'content-type': 'application/json' } }))
    })
    vi.stubGlobal('fetch', m)
    return m
  }
  function withContent(t: SyncTask, content: string): SyncTask {
    const orig = t.fetch
    return { ...t, fetch: async (w, c) => orig(w, { ...c,
      fetchZip: async () => mkZipWith(content), pollIntervalMs: 0 } as never) }
  }

  it('① 非空会话 + 尾标记声明的窗口不覆盖请求 → 显式抛错（含「格式漂移」与 fixture）、窗口失败、水位不推', async () => {
    // 导出声明的是一段与请求无交集的历史窗口 —— 行数再多也不可信，宁可失败
    const W = { start: 0, end: 6 * DAY }
    const stale = 'startTime=1700000000000,endTime=1700086400000'
    stubCreateCheck()
    try {
      const store = await fresh()
      const t = withContent(sessionsById('sessions.export')!,
        `${JSON.stringify(SESSION_ROW)}\n${stale}\n`)
      const r = await runTask(t, ctx(store, { rangeOverride: W }))
      expect(r.status).toBe('partial')
      // 1 天区间 + overlapDays=1 切出 2 个区间，末窗完全落在回看重叠区里 —— 但**覆盖它的
      // 那一窗失败了**，所以它不算 contained（数据根本没有拉到），按 skipped 计
      //（Codex 2026-11-10 第三轮 P2：`failed:1, contained:1` 与空表自相矛盾）
      expect(r.windows).toEqual({ total: 2, succeeded: 0, failed: 1, skipped: 1 })
      expect(r.gaps.length).toBe(1)
      expect(r.gaps[0]!.reason).toBe('fetch_failed')
      // failDetail 中文包装 + 消息含「格式漂移」与 fixture 原文（原文在 detail 里可见）
      expect(r.gaps[0]!.detail).toMatch(/格式漂移/)
      expect(r.gaps[0]!.detail).toContain(stale)
      // 可疑数据绝不落库（水位与数据同事务：本窗失败 → 什么都没写）
      expect(await store.count('sessions')).toBe(0)
      const gaps = await store.query('SELECT reason, detail FROM sync_gaps')
      expect(gaps.rows.length).toBe(1)
      expect(String(gaps.rows[0]!.detail)).toMatch(/格式漂移/)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('② 空会话 + 无尾标记 → gap 落 sync_gaps（reason=export_fixture_unreported，中文说明可见）；危险端点不走假空重试（只 create 一次）', async () => {
    // 空窗且导出流没有窗口声明：可能是真空、也可能被截断 —— 不判失败，但绝不静默
    const m = stubCreateCheck()
    try {
      const store = await fresh()
      const t = withContent(sessionsById('sessions.export')!, '')
      const r = await runTask(t, ctx(store, { rangeOverride: { start: 0, end: DAY } }))
      expect(r.status).toBe('complete')          // gapHint 不把窗口打成失败（提示 ≠ 失败）
      expect(r.windows).toEqual({ total: 1, succeeded: 1, failed: 0, skipped: 0 })
      // audit4 复评 P1：sessions.export 的 fetch 每次都会发起危险的 export.session create ——
      // 假空重试对空窗再跑一遍 fetch 会建出两个服务端导出任务。危险端点任务不做假空重试：
      // create+check 各一次（此前是 ×2）。
      expect(m.mock.calls.length).toBe(2)        // create+check × 1（危险端点跳过假空重试）
      expect(r.gaps.length).toBe(1)
      expect(r.gaps[0]!.reason).toBe('export_fixture_unreported')
      expect(r.gaps[0]!.detail).toMatch(/未上报尾部标记行/)
      expect(r.gaps[0]!.detail).toMatch(/空窗可能确实是空/)
      const gaps = await store.query('SELECT dataset, reason, detail FROM sync_gaps')
      expect(gaps.rows.length).toBe(1)
      expect(gaps.rows[0]!.dataset).toBe('sessions.export')
      expect(String(gaps.rows[0]!.detail)).toMatch(/未上报尾部标记行/)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('③ 尾标记声明的窗口宽于请求 → gap（export_window_mismatch）+ 引擎把 fixture 原文拼进 detail', async () => {
    const W = { start: DAY, end: 2 * DAY }
    const wider = `startTime=${DAY - 1},endTime=${2 * DAY + 1}`
    stubCreateCheck()
    try {
      const store = await fresh()
      const t = withContent(sessionsById('sessions.export')!,
        `${JSON.stringify(SESSION_ROW)}\n${wider}\n`)
      const r = await runTask(t, ctx(store, { rangeOverride: W }))
      // 数据仍落库（重叠由 session_id 幂等吸收），但「窗口被改宽」可见
      expect(r.status).toBe('complete')
      expect(await store.count('sessions')).toBe(1)
      expect(r.gaps.length).toBe(1)
      expect(r.gaps[0]!.reason).toBe('export_window_mismatch')
      expect(r.gaps[0]!.detail).toMatch(/宽于请求窗口/)
      // 引擎侧 fixture 拼接（gapHintDetail）：原文在 detail 尾部可见
      expect(r.gaps[0]!.detail).toContain(`（fixture：${wider}）`)
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('缺 fixture + 缺 id 行同窗 → 两条 gap 并存（压成一条会让按 reason 分派的消费方漏一类）', async () => {
    // ⚠️ CodeRabbit PR #67：此前的实现让 row_missing_key「让位」于 fixture 缺失，
    // 于是有丢行的窗口永远看不到 export_fixture_unreported（窗口覆盖未核对）。
    // 两类提示互不覆盖，必须各自成条。
    stubCreateCheck()
    try {
      const store = await fresh()
      const bad = { ...SESSION_ROW, id: '', session_id: '' }
      // 只写数据行、不写尾标记 → fixture 缺失；同时 bad 行缺 id → row_missing_key
      const t = withContent(sessionsById('sessions.export')!, `${JSON.stringify(SESSION_ROW)}\n${JSON.stringify(bad)}\n`)
      const r = await runTask(t, ctx(store, { rangeOverride: { start: 0, end: DAY } }))
      expect(r.status).toBe('complete')
      expect(r.rows).toMatchObject({ fetched: 1, written: 1 })
      const reasons = r.gaps.map((g) => g.reason).sort()
      expect(reasons).toEqual(['export_fixture_unreported', 'row_missing_key'])
      // 两条都真的落进 sync_gaps（消费方查库同样要看到两类）
      const rows = await store.query('SELECT reason FROM sync_gaps ORDER BY reason')
      expect(rows.rows.map((x) => String(x.reason)))
        .toEqual(['export_fixture_unreported', 'row_missing_key'])
      await store.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('fixture 检测面的粒度断言（C-8）：maxWindowDays ≤6 通过；≥7 或缺失 → 载入期失败并写明理由', () => {
    const t = sessionsById('sessions.export')!
    expect(() => assertFixtureGranularity(t)).not.toThrow()      // 声明的 6 天
    expect(t.maxWindowDays).toBe(6)
    expect(() => assertFixtureGranularity({ ...t, maxWindowDays: 7 }))
      .toThrow(/fixture 检测面已失效/)
    expect(() => assertFixtureGranularity({ ...t, maxWindowDays: 30 }))
      .toThrow(/143\.5h 通过 \/ 144\.0h 报 14004/)
    expect(() => assertFixtureGranularity({ ...t, maxWindowDays: undefined }))
      .toThrow(/fixture 检测面已失效/)
  })
})
