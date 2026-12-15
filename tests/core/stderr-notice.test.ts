// tests/core/stderr-notice.test.ts —— 捕获区诊断缓冲的机制判据（跨平台）。
//
// 为什么单测：命令层用例（tests/commands/session.test.ts「自查第五轮」）走的是 POSIX
// 权限告警的真实接线，Windows 上配置权限走 NTFS ACL 三态、文案不同（CodeRabbit 首轮
// major），只能加平台守卫。缓冲/补发/丢弃这三个机制判据与平台无关，在这里钉住。
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  beginDiagnosticCapture, endDiagnosticCapture, stderrDiagnostic,
} from '../../src/core/stderr-notice.js'

/** 收集 stderr 写入的替身（不干扰 vitest 自己的输出通道之外的任何状态）。 */
function captureStderr(): { text: () => string; restore: () => void } {
  let acc = ''
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    acc += String(chunk)
    return true
  })
  return { text: () => acc, restore: () => spy.mockRestore() }
}

let restore: (() => void) | undefined
afterEach(() => { restore?.(); restore = undefined })

describe('stderr-notice：捕获区诊断的缓冲、补发与丢弃', () => {
  it('非捕获区：直写 stderr，且补换行', () => {
    const sink = captureStderr(); restore = sink.restore
    stderrDiagnostic('直写')
    stderrDiagnostic('已带换行\n')
    expect(sink.text()).toBe('直写\n已带换行\n')
  })

  it('捕获区内不写；end(flush=true) 按原顺序补发', () => {
    const sink = captureStderr(); restore = sink.restore
    beginDiagnosticCapture()
    try {
      stderrDiagnostic('第一条')
      stderrDiagnostic('第二条\n')
      expect(sink.text()).toBe('') // 区内不写任何输出
    } finally {
      // 断言失败也要收口：捕获区是模块级状态，遗留会污染同文件后续用例
      endDiagnosticCapture(true)
    }
    expect(sink.text()).toBe('第一条\n第二条\n')
  })

  it('捕获区内不写；end(flush=false) 丢弃，且下一次捕获从空缓冲开始', () => {
    const sink = captureStderr(); restore = sink.restore
    beginDiagnosticCapture()
    try {
      stderrDiagnostic('应被丢弃')
    } finally {
      endDiagnosticCapture(false)
    }
    expect(sink.text()).toBe('')
    beginDiagnosticCapture()
    try {
      // 只为验证上一区缓冲未泄漏到本次
      expect(sink.text()).toBe('')
    } finally {
      endDiagnosticCapture(true)
    }
    expect(sink.text()).toBe('')
  })

  it('嵌套：内层结束不补发，由最外层按自己的结局决定（flush 只看最外层）', () => {
    const sink = captureStderr(); restore = sink.restore
    beginDiagnosticCapture()
    try {
      stderrDiagnostic('外层')
      beginDiagnosticCapture()
      try {
        stderrDiagnostic('内层')
      } finally {
        endDiagnosticCapture(true) // 深度 2→1：不补发
      }
      expect(sink.text()).toBe('')
    } finally {
      endDiagnosticCapture(false) // 最外层丢弃
    }
    expect(sink.text()).toBe('')
  })

  it('嵌套且最外层 flush=false、内层 flush=true：仍按最外层丢弃', () => {
    const sink = captureStderr(); restore = sink.restore
    beginDiagnosticCapture()
    try {
      beginDiagnosticCapture()
      try {
        stderrDiagnostic('x')
      } finally {
        endDiagnosticCapture(true)
      }
    } finally {
      endDiagnosticCapture(false)
    }
    expect(sink.text()).toBe('')
  })

  it('嵌套成功：内层不提前写，最外层一次补发且保留内外层的顺序', () => {
    // 反例判据（Codex scoped 复评 P3-1）：把「深度 1 才建缓冲」改成「每层 begin 都重置」
    // 时，内层 begin 会清掉外层已缓冲的诊断——本用例断言两条都在场，该变异必红；
    // 只测「外层丢弃」的用例挡不住它（丢弃路径下看不出内容被清过）。
    const sink = captureStderr(); restore = sink.restore
    beginDiagnosticCapture()
    try {
      stderrDiagnostic('外层')
      beginDiagnosticCapture()
      try {
        stderrDiagnostic('内层')
      } finally {
        endDiagnosticCapture(true) // 深度 2→1：不写
      }
      expect(sink.text()).toBe('')
    } finally {
      endDiagnosticCapture(true) // 最外层：按缓冲顺序一次补发
    }
    expect(sink.text()).toBe('外层\n内层\n')
  })
})
