// src/query/custom-field.ts —— `query --custom-field` 的结果整形（纯函数，唯一实现点）。
//
// 两条职责：
//   1. code → label 的解析：字段项的 `description` 是 `[{"text":"CODE-LABEL"}, ...]`
//      （spec D3），第一段到第一个 `-` 的前缀与 code 相等的 text 提供 label ——
//      spec 原话「按「第一个 `-` 前缀 == code」匹配；匹配不到时 label 为 null
//      （不猜、不回退成整串）」。
//   2. SQL 行 → 计数行。SQL 已**按 code 单行聚合**（sessions = COUNT(DISTINCT
//      session_id)，descriptions = 该 code 下全部 description 原文的 JSON 数组）。
//      label 从**每一份**原文解析后取字典序最小的非 null —— 只取字典序最小的
//      那一份原文会把「最小那份解析不出 label」的 code 误报成 null（评审 F17）。
//      这里的合并仍是防御性的：万一出现同 code 多行（后端/数据漂移），sessions
//      取**最大**（每行都是 code 级 COUNT(DISTINCT)，相加会把会话重复计）、
//      descriptions 取并集、label 取字典序最小非 null（与行序无关，结果确定性 =
//      不依赖后端返回顺序）。
//
// 不回个人敏感字段：这里只处理 code/label/计数，payload 不落输出（spec D3）。

export interface CustomFieldCount {
  code: string | null
  label: string | null
  sessions: number
}

/**
 * `description`（JSON 原文：字符串或已解析值）→ label。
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
 * `descriptions` 列（JSON 数组原文：字符串或已解析数组）→ 该 code 的 label。
 * 每份原文独立解析，取字典序最小的非 null；全部解析不出 → null。
 */
export function labelFromDescriptions(code: string | null, rawDescriptions: unknown): string | null {
  if (code === null || rawDescriptions === null || rawDescriptions === undefined) return null
  let parsed: unknown = rawDescriptions
  if (typeof rawDescriptions === 'string') {
    if (rawDescriptions.trim() === '') return null
    try { parsed = JSON.parse(rawDescriptions) } catch { return null }
  }
  // 防御：后端若退化成单份原文（对象形态）而不是清单，也按一份处理。判据是
  // 「元素**全部**是字符串或数组」——单份原文是 [{text:…}] 这种对象数组，
  // 它不满足该形态，不能拆成多份去解析。
  let list: unknown[]
  if (Array.isArray(parsed) && parsed.every((e) => typeof e === 'string' || Array.isArray(e))) {
    list = parsed as unknown[]
  } else {
    list = [parsed]
  }
  const labels = list.map((d) => labelFromDescription(code, d)).filter((l): l is string => l !== null)
  labels.sort(compareCode)
  return labels[0] ?? null
}

/**
 * SQL 行 → 按 code 合并的计数行。
 *   · sessions 非有限值按 0（COUNT 只可能给出数字/数字串；防御性归零，不编造）；
 *   · 同 code 多行（防御）→ sessions 取最大（每行已是 code 级 COUNT(DISTINCT)，
 *     相加会把会话重复计），label 取字典序最小的非 null；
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
    cur.sessions = Math.max(cur.sessions, sessions)
    cur.labels.push(labelFromDescriptions(code, row.descriptions))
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
