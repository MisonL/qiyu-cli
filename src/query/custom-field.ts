// src/query/custom-field.ts —— `query --custom-field` 的结果整形（纯函数，唯一实现点）。
//
// 两条职责：
//   1. code → label 的解析：字段项的 `description` 是 `[{"text":"CODE-LABEL"}, ...]`
//      （spec D3），第一段到第一个 `-` 的前缀与 code 相等的 text 提供 label ——
//      spec 原话「按「第一个 `-` 前缀 == code」匹配；匹配不到时 label 为 null
//      （不猜、不回退成整串）」。
//   2. SQL 行（code / description 原文 / sessions）→ 按 code 合并的计数行。
//      description 参与分组是为了让 label 可从原文确定性地解析；同一个 code 在脏数据
//      里可能对应多条不同 description，合并时取**字典序最小的非 null label**，
//      与行序无关（去重后结果与后端返回顺序无关 = 确定性）。
//
// 不回个人敏感字段：这里只处理 code/label/计数，payload 不落输出（spec D3）。

export interface CustomFieldCount {
  code: string | null
  label: string | null
  sessions: number
}

/**
 * `description`（JSON 原文：字符串或已解析数组）→ label。
 * 判据：数组中第一个满足 `text.startsWith(code + '-')` 的 text，label = 去掉
 * `code + '-'` 前缀后的部分（可能是空串 —— 原样返回，不把它折成 null）。
 * code 为 null、description 不可解析、没有匹配 → null。
 */
export function labelFromDescription(code: string | null, rawDescription: unknown): string | null {
  if (code === null) return null
  if (rawDescription === null || rawDescription === undefined) return null
  let parsed: unknown = rawDescription
  if (typeof rawDescription === 'string') {
    if (rawDescription.trim() === '') return null
    try { parsed = JSON.parse(rawDescription) } catch { return null }
  }
  if (!Array.isArray(parsed)) return null
  const prefix = code + '-'
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') continue
    const text = (entry as { text?: unknown }).text
    if (typeof text === 'string' && text.startsWith(prefix)) {
      return text.slice(prefix.length)
    }
  }
  return null
}

/** 码值排序（字节序；与 locale 无关 —— 输出确定性不依赖运行环境的 ICU）。 */
function compareCode(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * SQL 行 → 按 code 合并的计数行。
 *   · sessions 非有限值按 0（COUNT 只可能给出数字/数字串；防御性归零，不编造）；
 *   · 同一 code 多个 label 候选 → 字典序最小者（见文件头）；
 *   · 排序：code 升序，code 为 null 的行排最后（与 SQL 的 NULL 排序随后端漂移解耦）。
 */
export function mergeCustomFieldRows(
  rows: ReadonlyArray<Record<string, unknown>>,
): CustomFieldCount[] {
  const byCode = new Map<string, { code: string | null; labels: Array<string | null>; sessions: number }>()
  for (const row of rows) {
    const code = row.code === null || row.code === undefined ? null : String(row.code)
    const n = Number(row.sessions)
    const sessions = Number.isFinite(n) && n > 0 ? n : 0
    const key = code === null ? '\u0000null' : code
    const cur = byCode.get(key) ?? { code, labels: [], sessions: 0 }
    cur.sessions += sessions
    cur.labels.push(labelFromDescription(code, row.description))
    byCode.set(key, cur)
  }
  const out: CustomFieldCount[] = []
  for (const { code, labels, sessions } of byCode.values()) {
    const nonNull = labels.filter((l): l is string => l !== null)
    nonNull.sort(compareCode)
    out.push({ code, label: nonNull[0] ?? null, sessions })
  }
  out.sort((a, b) => {
    if (a.code === null && b.code === null) return 0
    if (a.code === null) return 1
    if (b.code === null) return -1
    return compareCode(a.code, b.code)
  })
  return out
}
