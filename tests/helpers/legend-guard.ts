// tests/helpers/legend-guard.ts —— 图例守卫的**唯一**判据实现点。
//
// 为什么抽出来：complete / reverse 两个既有守卫文件与 session 族的三向守卫要用**同一套**
// 叶子路径与覆盖判据。复制一份就会分叉——同一个输出在一边判绿、在另一边判红，
// 而两边都自称「图例已核验」（2026-12-10 会话实时读族 §4.6）。
//
// 三个方向共用这里的函数，各自只写断言包装：
//   · complete：输出的顶层键有释义（tests/command-legends-complete.test.ts）
//   · reverse：输出的每个叶子（含元素层）有释义（tests/command-legends-reverse.test.ts）
//   · shape：图例的每条释义在夹具里有承载（tests/command-legends-session.test.ts）
import { expect } from 'vitest'

/**
 * 收集 data 的**叶子路径**（不含 field_notes —— 它自身不是被解释的字段）。
 *
 * 数组按**全部元素**取叶子并集（`x[]`）：只看首元素时，第二行才出现的字段会整段逃过
 * 检查——本函数此前就是只取 `value[0]`（2026-12-10 会话族 §4.6 要求改造）。
 * 空数组不贡献叶子（没有可解释的元素字段）。元素全是标量的数组（如 query 的 `columns`）
 * 按**该键本身**记一个叶子 —— 里面每个字符串不是「字段」。
 *
 * `opaque` 是「里面的键是数据不是契约」的容器（如 query 的 `rows` 是查询结果行，
 * 列名随表而变）：停在那里记一个叶子，不再往下拆。
 */
export function leaves(value: unknown, prefix = '', opaque: string[] = []): string[] {
  if (opaque.includes(prefix)) return [prefix]
  if (Array.isArray(value)) {
    const objects = value.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x))
    if (objects.length === 0) {
      if (value.length === 0) return []
      return prefix === '' ? [] : [prefix] // 标量元素数组：该键本身即叶子
    }
    // 根数组（api list / sync tasks 的 data 是数组）不加 `[]` 前缀：行字段名即图例键。
    const inner = prefix === '' ? '' : `${prefix}[]`
    return [...new Set(objects.flatMap((el) => leaves(el, inner, opaque)))]
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .flatMap(([k, v]) => leaves(v, prefix === '' ? k : `${prefix}.${k}`, opaque))
  }
  return [prefix]
}

/** 图例键的**段**（`.` 与 `[]` 都是分隔；`[]` 先剥掉，`<字段>` 保留为一段）。 */
export function segments(path: string): string[] {
  return path.replace(/\[\]/g, '').split('.').filter((s) => s !== '')
}

const WILDCARDS = ['<字段>', '<name>', '*']
const segMatches = (seg: string, other: string): boolean =>
  seg === other || WILDCARDS.includes(seg)

/**
 * 叶子 `leaf` 是否被图例解释。
 *
 * 「段前缀」匹配：图例键 `tables` 覆盖 `tables[].rows`；`declared.<字段>.unit` 覆盖
 * `declared.assignedRatio.unit`（`<字段>` / `<name>` / `*` 通配**恰好一段**；`[]` 剥掉）。
 *
 * ⚠️ 但段前缀单独用会太松：只要有一条容器粗说明（如 `tasks[].gaps`），它就会盖住漏掉的
 * 元素键（`tasks[].gaps[].detail`）—— 正是「元素层删一个键还有别的键顶着」的假护栏形态。
 * 所以加一条**枚举判据**：一旦某容器下**已经有任一子键释义**（如 `tasks[].gaps[].reason`），
 * 这个容器就被视为「已开始枚举」—— 它的**每一个**子字段都必须有自己的释义，容器粗说明不再兜底。
 *
 * 两条合起来：没开始枚举的容器（如 store status 的 `tables` 只有一条粗说明）可以一段话解释
 * 一整块；一旦开始逐个解释，就必须解释完（db tables 的 `tables[].rows` 存在 → `tables[].name`
 * 也得有）。
 */
export function covered(leaf: string, legendKeys: string[]): boolean {
  const ls = segments(leaf)
  const isPrefix = (k: string): boolean => {
    const ns = segments(k)
    return ns.length <= ls.length && ns.every((seg, i) => segMatches(seg, ls[i]!))
  }
  // 「某容器已开始枚举」= 存在一条图例键恰好比它深一段（在该容器下直接解释了子字段）。
  const enumeratedAt = (prefix: string[]): boolean => legendKeys.some((k) => {
    const ns = segments(k)
    return ns.length === prefix.length + 1 && prefix.every((seg, i) => segMatches(ns[i]!, seg))
  })
  // 某容器**自己**有释义（粗说明或逐字段入口都算）—— 它对子树是显式的覆盖边界。
  const hasOwnEntry = (segs: string[]): boolean => legendKeys.some((k) => {
    const ns = segments(k)
    return ns.length === segs.length && ns.every((seg, i) => segMatches(seg, segs[i]!))
  })
  const parent = ls.slice(0, -1)
  if (parent.length === 0 || enumeratedAt(parent)) {
    // 根或已开始枚举的父容器：叶子必须自己有释义（段前缀到达叶子这一层）。
    return legendKeys.some((k) => isPrefix(k) && segments(k).length >= ls.length)
  }
  if (hasOwnEntry(parent)) {
    // 父容器自己有释义（如 `entity.installed` 一段话解释整棵子树）→ 粗说明合法。
    return legendKeys.some(isPrefix)
  }
  // 父容器自己没释义，但某个更上层容器已经开始枚举（如 `tasks[].gaps` 已逐项解释
  // reason/range，而新出现的 `context` 子树整段没提）→ 这是**漏枚举**，不许用更上层的
  // 粗说明兜底（2026-12-10 评审：`tasks[].gaps[].context.secret` 曾被判绿）。
  // 只查到 parent 的**真祖先**为止；根不算（根永远是「有图例键」的形态）。
  const ancestorEnumerated = Array.from(
    { length: parent.length - 1 }, (_, i) => parent.slice(0, i + 1),
  ).some(enumeratedAt)
  if (ancestorEnumerated) return false
  // 整条祖先链都没开始枚举 → 容器粗说明即可。
  return legendKeys.some(isPrefix)
}

/**
 * 图例键 `key` 是否在**夹具**里有承载（第三向 shape：图例→夹具）。
 *
 * 判据与 `covered` 相反方向：只要存在一个叶子，其段序列以 `key` 的段序列为前缀
 * （通配段匹配一段），就算有承载。`key` 比叶子浅也算 —— 容器粗说明解释整块。
 * 反过来（图例写了 `sessionInfo.remarks`、夹具里只有 `sessionInfo`）判红：
 * 图例解释了一个响应里根本不存在的键。
 *
 * `containers` 是夹具里**真实存在的节点路径**（含空数组、含被 `leaves` 略过的空容器）：
 * `queue` 取证前只能喂 `staffInfo: []`，`leaves` 对空数组不贡献叶子，但图例解释
 * `staffInfo` 是对的 —— 不把它算作承载，守卫就会把「载荷键集尚未取证」误判成图例漂移。
 */
export function anchored(key: string, leafPaths: string[], containers: string[] = []): boolean {
  const ks = segments(key)
  const hit = (path: string): boolean => {
    const ls = segments(path)
    return ks.length <= ls.length && ks.every((seg, i) => segMatches(seg, ls[i]!))
  }
  return leafPaths.some(hit) || containers.some(hit)
}

/**
 * 夹具里真实存在的**节点路径**（对象键与数组本身，逐层；不含数组的元素字段）。
 * 只为给 shape 向补上「空容器也是一个存在的键」这一事实。
 */
export function containers(value: unknown, prefix = '', acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    if (prefix !== '') acc.push(prefix)
    for (const el of value) containers(el, prefix, acc)
    return acc
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix === '' ? k : `${prefix}.${k}`
      acc.push(path)
      containers(v, path, acc)
    }
  }
  return [...new Set(acc)]
}

/**
 * 全命令共享、在 README 里集中说明的 meta 键 —— 不进各命令的 field_notes。
 *
 * `warnings` 是所有命令共用的提示通道（README「输出契约」段的 `meta.warnings` 一处说明），
 * 每个命令的 field_notes 再各写一份就是抄 18 遍。`notice` 同理（`db tables` / `db describe`
 * 恒带的 PII 提示，README 一处说明）。允许它们缺席，但**必须**显式列在这里，
 * 而不是靠「图例里没有就跳过」—— 那会让这条反向判据对 meta 全失效。
 */
export const GLOBAL_META_KEYS = ['warnings', 'notice']

/** 第三向断言：图例的每条释义都要在夹具（data 叶子 / 容器节点 + meta 键）里有承载。 */
export function assertLegendAnchored(
  where: string, legendKeys: string[], leafPaths: string[], metaKeys: string[],
  containerPaths: string[] = [],
): void {
  for (const key of legendKeys) {
    const top = segments(key)[0]!
    if (metaKeys.includes(top)) continue // meta 键（applied/resolved/…）不在 data 树里
    // `data` 锚的是载荷根本身（工单读族同款约定：整块对象以 data 为锚解释）。
    // 调用方只在退出码 0 的路径上跑，根必然存在——但**根为空数组时容器路径集是空的**，
    // 不放过这一条就会把「载荷键集尚未取证」误判成图例漂移（session queue 即此形）。
    if (key === 'data') continue
    expect(anchored(key, leafPaths, containerPaths),
      `${where} 的图例键 ${key} 在输出里没有承载（图例漂移或夹具漏键）`).toBe(true)
  }
}

/** 反向/完整向共用的「每个输出叶子都有释义」断言。 */
export function assertLeavesCovered(
  where: string, legendKeys: string[], leafPaths: string[], metaKeys: string[],
  selfEvident: string[] = [], opaque: string[] = [],
): void {
  for (const leaf of leafPaths) {
    if (selfEvident.includes(leaf)) continue
    expect(covered(leaf, legendKeys),
      `${where} 的字段 ${leaf} 没有释义（图例键：${legendKeys.join('、')}）`).toBe(true)
  }
  for (const k of metaKeys) {
    if (k === 'field_notes' || GLOBAL_META_KEYS.includes(k)) continue
    if (selfEvident.includes(k)) continue
    expect(covered(k, legendKeys),
      `${where} 的 meta.${k} 没有释义（图例键：${legendKeys.join('、')}）`).toBe(true)
  }
}
