// tests/commands/sync-zip-limits.test.ts —— 导出包下载的字节上限（Codex recheck14 P2）。
//
// 为什么需要这一条：旧实现无条件 `res.arrayBuffer()` 把整包读进内存 —— 签名 URL 指向异常大的
// 对象时进程被 OOM 杀掉，被杀的一刻本轮结果、`may_have_applied` 标记与 gap 全都不会产出，
// 写锁只能等进程退出后由 takeover 清掉。这里钉住下载侧护栏：超限必须**显式失败**并给出
// 可执行动作（缩小窗口），而不是把内存吃光。
//
// 判据分三路（缺任何一路都会漏形态）：① `content-length` 声明超限（快速失败，不开始读 body）；
// ② 流式累计超限（声明缺失或虚报时的真判据）且必须取消连接；③ 正常大小原样返回（护栏没改坏
// 正常路径 —— 只测失败不测成功，护栏就可能把正常导出也拦掉）。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { downloadZip, MAX_ZIP_DOWNLOAD_BYTES } from '../../src/commands/sync-run.js'

afterEach(() => { vi.unstubAllGlobals() })

/** 造一个分块产出的流（并记录是否被 cancel）。 */
function chunkedStream(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) { controller.close(); return }
      controller.enqueue(chunks[i]!)
      i++
    },
    cancel() { onCancel?.() },
  })
}

describe('导出包下载字节上限', () => {
  it('① content-length 声明超限 → 显式失败，不开始读 body，且取消 body 释放连接', async () => {
    // 判据用底层流的 cancel 回调：声明超限时我们从不读 body（不 attach reader），但仍必须
    // 取消它以释放连接（undici 要求 consume 或 cancel —— CodeRabbit recheck15 minor）。
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      cancel() { cancelled = true },
    })
    const resp = new Response(stream, {
      status: 200, headers: { 'content-length': String(MAX_ZIP_DOWNLOAD_BYTES + 1) },
    })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(resp)))
    await expect(downloadZip('https://qiyukf.com/export/x.zip')).rejects.toThrow(/超过上限/)
    expect(cancelled, '声明超限也要取消 body，别把连接挂着').toBe(true)
  })

  it('② 流式累计超限 → 显式失败并取消连接（不留着继续收）', async () => {
    let cancelled = false
    const chunk = new Uint8Array(1024 * 1024)
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
      chunkedStream([chunk, chunk, chunk], () => { cancelled = true }), { status: 200 }))))
    await expect(downloadZip('https://qiyukf.com/export/x.zip', 1024 * 1024))
      .rejects.toThrow(/超过上限/)
    expect(cancelled, '超限必须取消连接，否则还在后台收包').toBe(true)
  })

  it('③ 正常大小 → 字节原样返回（护栏没改坏正常路径）', async () => {
    const body = new Uint8Array([1, 2, 3, 4, 5])
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(body, { status: 200 }))))
    const got = await downloadZip('https://qiyukf.com/export/x.zip')
    expect([...got]).toEqual([1, 2, 3, 4, 5])
  })

  it('④ 响应没有 body（res.body === null）→ 走一次性读取分支，不抛', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))))
    const got = await downloadZip('https://qiyukf.com/export/x.zip')
    expect(got.length).toBe(0)
  })
})
