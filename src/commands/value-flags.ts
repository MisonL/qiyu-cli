// src/commands/value-flags.ts —— kb / resolve 两个新命令族共用的**值位 flag 解析器**
// （2026-11-30）。
//
// 为什么另有一个解析器，而不是复用现成的两个：
//   · `store-flags.ts` 的 `parseStoreFlags` 只认存储定位三件套（`--db/--profile/--backend`），
//     接受集写死，无法表达 `--robot-id <id>` 这类业务 flag；
//   · `sync.ts` 的 `parseSubFlags` 带它的历史语义（遇到第一个未知 token 即抛、只报一个，
//     且 `sync.ts` 一并拉进同步引擎/存储的依赖图 —— `kb` 是**零 DuckDB** 的实时命令，
//     import 它会破坏 `api call` 同款的启动成本红线）。
// → 新增这一份**唯一的**通用值位解析器，`kb` 与 `resolve` 共用；两者不再各自手写一遍
//   （同一判据两份实现必然漂移 —— 本仓库反复的教训）。既有命令的解析器**不改动**：
//   它们的文案/抛出次序被大量测试逐字钉着，为「统一」去改是给已交付行为制造回归风险。
//
// 判据与既有解析器同源（见 `parseStoreFlags` / `api.ts` 的注释）：
//   · **未知参数收集全部**再报，不静默丢弃（`--bod` 拼错必须被拦）；
//   · **值位取值**：下一个 token 以 `-` 开头 = 缺值（不把 flag 当值吞掉）；
//   · **重复的值位 flag 报错**：`Map.set` 会让第二次静默覆盖/丢弃一个值 ——
//     请求内容与调用方意图不符，正是要消灭的静默失败。布尔 flag 幂等，不报。
//   · 位置参数：新命令族都不接受（多余 token 必须点名，不能吞）。

import { describeArgs } from '../output.js'
import { judgeId } from '../core/ids.js'
import type { FlagSpec } from './spec-types.js'

/** 用法错误（退出码 2）。调用方 catch 后走 `usageFail(sanitizeControlChars(e.message))`。 */
export class ValueFlagError extends Error {}

export interface ParsedValueFlags {
  /** 值位 flag 的取值（`--robot-id 123` → `values.get('--robot-id') === '123'`）。 */
  values: Map<string, string>
  /** 出现过的布尔 flag（`--pretty` / `--help` 等）。 */
  bools: Set<string>
  /**
   * `kind: 'repeatable'` 的 flag 的全部取值，按出现顺序（`--follower a --follower b`
   * → `multi.get('--follower') === ['a','b']`）。普通 `kind: 'value'` 不在这里出现 ——
   * 重复给仍然报错（静默丢值比报错糟）。
   */
  multi: Map<string, string[]>
}

/**
 * 解析 `argv`（**不含**命令词本身，如 `kb search` 的 leaf 收到的 `['--robot-id','1']`）。
 *
 * `flags` 必须是该命令的**完整接受集**（含 `GLOBAL_FLAGS`，与 `CommandSpec.flags` 同源）。
 * 任何未知/多余 token 抛 `ValueFlagError`；调用方负责 help / `--pretty` 的次序
 * （本函数只回答「这串参数是否结构合法」，不判帮助请求）。
 */
export function parseValueFlags(
  argv: readonly string[],
  flags: readonly FlagSpec[],
  opts: { command: string },
): ParsedValueFlags {
  const known = new Map(flags.map((f) => [f.name, f]))
  const values = new Map<string, string>()
  const bools = new Set<string>()
  const multi = new Map<string, string[]>()
  const unknown: string[] = []
  const positionals: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('-')) { positionals.push(a); continue }
    const spec = known.get(a)
    if (spec === undefined) { unknown.push(a); continue }
    if (spec.kind === 'bool') { bools.add(a); continue }
    const repeatable = spec.kind === 'repeatable'
    if (!repeatable && values.has(a)) {
      throw new ValueFlagError(`${a} 只能出现一次（重复出现会静默丢掉其中一个取值）`)
    }
    const next = argv[i + 1]
    if (next === undefined) throw new ValueFlagError(`${a} 缺少取值`)
    // 取值以 `-` 开头时按缺值处理（否则 `--name --pretty` 会把 flag 静默吞成取值）。
    // 代价是「以 - 开头的名字」无法表达 —— 本 CLI 没有 `--flag=value` 写法，如实点名成因
    // 而不是只说「缺少取值」（用户明明给了取值，CodeRabbit 2026-12-01）。
    if (next.startsWith('-')) {
      throw new ValueFlagError(`${a} 缺少取值：下一个参数 ${describeArgs([next])} 以 - 开头，`
        + '会被当作参数名（本 CLI 没有 --flag=value 写法，取值不能以 - 开头）')
    }
    if (repeatable) {
      const arr = multi.get(a) ?? []
      arr.push(next)
      multi.set(a, arr)
    } else {
      values.set(a, next)
    }
    i++   // 取值已消费：它不是位置参数
  }

  if (unknown.length > 0) {
    const available = flags.map((f) => f.name).filter((n) => n !== '--help' && n !== '-h')
    throw new ValueFlagError(`未知参数：${describeArgs(unknown)}。可用：${available.join('、')}`)
  }
  if (positionals.length > 0) {
    throw new ValueFlagError(`未知参数：${describeArgs(positionals)}。qiyu ${opts.command} 不接受位置参数`)
  }
  return { values, bools, multi }
}

/**
 * 必填 flag 检查（唯一实现点）：缺了就报用法错误并点名**全部**缺失项。
 * 与 `parseValueFlags` 分开：帮助分支要在「结构合法」之后、业务参数校验之前；
 * 而 help 请求不该因为缺 `--robot-id` 而失败（`qiyu kb search --help` 是常规写法）。
 */
export function requireFlags(values: Map<string, string>, names: readonly string[]): void {
  const missing = names.filter((n) => !values.has(n))
  if (missing.length > 0) throw new ValueFlagError(`缺少必填参数：${missing.join('、')}`)
}

/**
 * 正整数 id 校验（robotId / knowledgeId / categoryId 共用）。
 *
 * 为什么自己校验而不直接 `Number()`：`Number('12abc')` 是 NaN、`Number('')` 是 0、
 * `Number(' 12 ')` 是 12 —— 直接透传会让拼错的 id 以「某个合法 id」的身份发出去。
 * 上限取 `Number.MAX_SAFE_INTEGER`：超过就丢精度，发出去的 id 与用户输入不符。
 * ⚠️ 判定本身在 `core/ids.ts` 的 `judgeId`（**唯一实现点**，配置 robots 键、
 * knowledgeRobotIds、knowledge_items.robot_id 与本文件共用同一判据）；本函数只负责
 * 按 flag 名渲染文案。
 */
export function parsePositiveInt(raw: string, flag: string): number {
  const j = judgeId(raw)
  if (j.ok) return j.value
  // ⚠️ 三个失败分支必须分开点名：0 在安全整数范围内，把它报成「超出安全整数范围」
  // 是一句与事实相反的话（Agent 会去找一个更小的数字，而它只需要 > 0）。
  if (j.problem === 'not_safe_integer') {
    throw new ValueFlagError(`${flag} 超出安全整数范围（收到 ${describeArgs([raw])}）`)
  }
  if (j.problem === 'not_positive') {
    throw new ValueFlagError(`${flag} 必须是正整数（收到 ${describeArgs([raw])}）`)
  }
  throw new ValueFlagError(`${flag} 必须是正整数 id（收到 ${describeArgs([raw])}）`)
}

/**
 * 非负整数（ticket 写族的 typeId 与读族的 `--status/--offset` 共用；0 是合法业务值）。
 * 判据与 `parsePositiveInt` 同源，只是下界放到 0 —— 同一类校验只许一个实现点，
 * 两个命令族各写一份必然漂移。
 */
export function parseNonNegativeInt(raw: string, flag: string): number {
  const j = judgeId(raw, { allowZero: true })
  if (j.ok) return j.value
  if (j.problem === 'not_safe_integer') {
    throw new ValueFlagError(`${flag} 超出安全整数范围（收到 ${describeArgs([raw])}）`)
  }
  throw new ValueFlagError(`${flag} 必须是非负整数（收到 ${describeArgs([raw])}）`)
}
