// src/commands/write-guard.ts —— 写族发送前的控制字符守卫（2026-12-16 从 ticket.ts 抽出）。
//
// 为什么写族要额外严格：`fail()` 会把 preview 里的字符串**与对象键**净化成 `·`
// （`sanitizeDeep`），而真正发送的是**原文**（未净化）—— 若放行控制字符，人类在 preview 里
// 看到的与实际发出的字节不同，「确认的内容就是发送的内容」就不成立。写进外部系统的文本
// 也不该携带 C0/C1 控制字节。
// ⚠️ 扫描必须**递归键与值**（2026-12-15 Codex 复审 P1）：只扫值的话，键含控制字符的 body
// 在 preview 里键被改写、发送时却是原字节 —— 实测 `ticket batch-modify` 键含 U+0007 即如此。
import { ValueFlagError } from './value-flags.js'

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/

const RANGE_NOTE = '（U+0000-U+001F / U+007F-U+009F 中除换行与制表符外的字符）'

/**
 * @param body 将要发送的请求体
 * @param subject 消息里的受众名词（ticket 族传「工单」，kb 族传「知识库条目」）
 */
export function assertNoControlChars(body: Record<string, unknown>, subject = '写族'): void {
  const scan = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      if (CONTROL_CHARS.test(v)) {
        throw new ValueFlagError(
          `${path} 含控制字符${RANGE_NOTE}—— `
          + `写族拒绝发送：这类字节在确认预览里会被显示为 ·，与实际发送内容不一致，且不应写进${subject}`,
        )
      }
      return
    }
    if (Array.isArray(v)) { v.forEach((x, i) => scan(x, `${path}[${i}]`)); return }
    if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (CONTROL_CHARS.test(k)) {
          throw new ValueFlagError(
            `${path} 的对象键含控制字符${RANGE_NOTE}—— `
            + `写族拒绝发送：预览会把键名里的控制字节显示为 ·，与实际发送内容不一致，且不应写进${subject}`,
          )
        }
        scan(x, `${path}.${k}`)
      }
    }
  }
  scan(body, 'body')
}
