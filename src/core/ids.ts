// src/core/ids.ts —— 十进制 id（robotId 等）的**唯一**判定点（Codex recheck23 P2-2）。
//
// 为什么要有这个模块：同一个判据（「这串十进制是不是一个能精确表示成正安全整数的 id」）
// 此前散在四处各写一份 —— 配置 robots 键（`/^\d+$/`）、knowledgeRobotIds
// （`Number.isInteger && > 0`）、knowledge_items.robot_id → `Number(rid)`、flag 的
// `parsePositiveInt`。前三份都会把超出安全整数的 id **静默改写成另一个 id**
// （`Number('9007199254740993') === 9007199254740992`）：
//   · 配置键 `9007199254740993` 被接受 → `auth whoami` 回显 9007199254740992
//     （给 Agent 的确认值本身就是假的）；
//   · knowledgeRobotIds 里的 9007199254740992 过得了 `Number.isInteger` → 请求发到
//     **另一个**机器人，拿回空分类树或错分类树；
//   · knowledge_items.robot_id 是 VARCHAR 列，任意 20 位十进制串都会被 `Number()`
//     舍入后照发。
// 判据与成因措辞都只在这里定义；调用方只负责补自己的上下文（哪个文件 / 哪一列 / 哪个 flag）。

/** id 不合格的成因。四种必须分开点名：成因不同，修法也不同（改写法 / 换 id / 去掉 0 / 改载体）。 */
export type IdProblem = 'not_decimal' | 'not_safe_integer' | 'not_positive' | 'not_number'

export type IdJudgement =
  | { ok: true; value: number }
  | { ok: false; problem: IdProblem }

/**
 * 判定 raw 是不是「能精确表示成（正）安全整数」的十进制 id。
 *
 * raw 的常见载体：
 *   · string —— 配置键、DB 的 VARCHAR 列、flag 取值（十进制**书写**本身是原文，
 *     精度在这一层还能看清）；
 *   · number —— 已经过 JSON.parse 的数组元素（精度在解析时就已确定，这里只判界）；
 *   · 其它形态（null / 对象 / 布尔）一律 not_decimal。
 *
 * `allowZero` 给「0 是合法业务值」的调用方（ticket 读族的 status/offset 等），
 * 与 `parseNonNegativeInt` 同口径。
 * `requireNumber` 给「载体本身就是 JSON 数字」的调用方（配置里的
 * `knowledgeRobotIds` 是数字数组）：写成字符串 `"1000009"` 不是同一个形态，
 * 那一层要求元素就是数字（字符串载体只属于**天生文本**的来源：配置键、DB VARCHAR 列）。
 */
export function judgeId(raw: unknown, opts: { allowZero?: boolean; requireNumber?: boolean } = {}): IdJudgement {
  let value: number
  if (typeof raw === 'number') {
    // 数值载体已无「写法」可言：非整数（1.5）归 not_decimal（它不是整数 id）。
    if (!Number.isInteger(raw)) return { ok: false, problem: 'not_decimal' }
    value = raw
  } else if (typeof raw === 'string') {
    // requireNumber：载体必须就是 JSON 数字 —— 「写成字符串」是另一种形态，另点成因。
    if (opts.requireNumber === true) return { ok: false, problem: 'not_number' }
    if (!/^\d+$/.test(raw)) return { ok: false, problem: 'not_decimal' }
    value = Number(raw)
    // ⚠️ 判的是**舍入后的值**还能不能精确表示：'9007199254740993' → 9007199254740992
    // 虽然是整数，但 `Number.isSafeInteger` 为 false —— 拒绝，而不是发舍入后的目标。
  } else {
    // null / 对象 / 布尔等一切其它形态：不是十进制 id（来源是 JSON 数组元素时可能遇到）。
    return { ok: false, problem: 'not_decimal' }
  }
  if (!Number.isSafeInteger(value)) return { ok: false, problem: 'not_safe_integer' }
  if (value < (opts.allowZero === true ? 0 : 1)) return { ok: false, problem: 'not_positive' }
  return { ok: true, value }
}

/**
 * 成因的统一措辞（配置 / 命令 / 同步任务共用；调用方只在前面补主谓与来源）。
 * ⚠️ 三种成因的措辞必须彼此不同 —— 把「0」说成「超出安全整数范围」是一句与事实
 * 相反的话（Agent 会去找一个更小的数字，而它只需要 > 0）。
 */
export function idProblemText(problem: IdProblem): string {
  switch (problem) {
    case 'not_decimal':
      return '必须是十进制整数 id'
    case 'not_safe_integer':
      return '超出可精确表示的整数范围（大于 2^53−1，转成数字会被舍入成别的 id）'
    case 'not_positive':
      return '必须是正整数 id（id 从 1 起）'
    case 'not_number':
      return '必须是数字（写成字符串不算）'
  }
}
