// tests/helpers/capture.test.ts
//
// 守卫 `tests/helpers/capture.ts` 本身。⚠️ 每条用例都**自包含**——不依赖"上一条先跑过"，
// 这样 `vitest -t '某条'` 单独选一条也能跑（CodeRabbit 2026-11-13 minor）。
//
// 两个事故形态：
// ① 上一条用例发出、尚未 resolve 的异步调用在它结束后才执行，写入落进**下一条**
//    的缓冲（实测 `out="FRESHTAIL"`、`writes=2`）。关键在于延迟回调**在运行时才查**
//    `process.stdout.write`（CodeRabbit major），只保存旧引用测不出来。
// ② 用户的 `afterEach(restoreAllMocks)` 摘掉 spy 后，助手若不重装，写入直接绕过缓冲。
import { describe, it, expect, vi } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startCapture, captureInstalled } from './capture.js'
import ts from 'typescript'
import { calleeChain, callChain, collectCalls, lineOf, objectPropsWithUnknown, parseTs, staticKey, unwrap } from './source-scan.js'

// ⚠️ 文件结束时 `process.stdout.write` 必须已恢复（Codex 2026-11-13 P2：vitest 2.1.9
// 默认 `restoreMocks:false`，不恢复的话同 worker 的**下一个测试文件**会把写入记进
// 本文件最后一个捕获）。恢复由 `capture.ts` 顶层注册的 `afterAll` 负责。
//
// ⚠️ 不能用 `afterAll` 里的断言来钉它：实测 vitest 2.1.9 只打印这类断言错误、
// **退出码仍是 0（用例算通过）**，等于假守卫。改为在**最后一条用例**里测：
// 调一次 `vi.restoreAllMocks()`（模拟文件结束），再断言助手的判据认为「已恢复」——
// 删掉 capture.ts 的 afterAll 不影响这条，所以它测的是**判据本身**是否正确；
// 真正的跨文件行为见 capture.ts 注释里的实测。

const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('tests/helpers/capture.ts', () => {
  it('本条写入原样入账（正向，最小形态）', async () => {
    const cap = startCapture()
    await cap.run(async () => {
      process.stdout.write('{"a":1}')
      expect(cap.out).toBe('{"a":1}')
      expect(cap.writes).toBe(1)
    })
  })

  it('另一条用例的尾巴记回它自己，不进本条（事故形态 ①）', async () => {
    // 用例 A：发一条 60ms 后才落地、且**运行时才查 write** 的尾巴。
    const a = startCapture()
    let tail: Promise<void> = Promise.resolve()
    await a.run(async () => {
      tail = new Promise<void>((resolve) => {
        setTimeout(() => { process.stdout.write('TAIL'); resolve() }, 60)
      })
      await tick(1) // A 结束时尾巴尚未落地
    })
    // 用例 B：等尾巴落地，看它记到谁头上。
    const b = startCapture()
    await b.run(async () => {
      process.stdout.write('FRESH')
      await tail
      await tick(20)
      expect(b.out, '本条缓冲里绝不能出现 A 的尾巴').toBe('FRESH')
      expect(b.writes).toBe(1)
      expect(a.out, 'A 的尾巴必须落回 A 自己的捕获').toBe('TAIL')
    })
  })

  it('中间隔着别的用例也不串（尾巴按发起者归账，不按「上一条」）', async () => {
    const a = startCapture()
    let tail: Promise<void> = Promise.resolve()
    await a.run(async () => {
      tail = new Promise<void>((resolve) => { setTimeout(() => { process.stdout.write('T2'); resolve() }, 60) })
      await tick(1)
    })
    const middle = startCapture()
    await middle.run(async () => {
      process.stdout.write('M')
      await tick(120) // 尾巴在中间用例期间落地
      expect(middle.out, '中间用例不得收到别的用例的尾巴').toBe('M')
    })
    expect(a.out).toBe('T2')
  })

  it('用户调过 restoreAllMocks 之后仍能捕获（事故形态 ②）', () => {
    startCapture()
    vi.restoreAllMocks()
    const cap = startCapture()
    cap.run(() => process.stdout.write('X'))
    expect(cap.out, '恢复后若不重装 spy，写入会绕过缓冲').toBe('X')
  })

  it('恢复之后 `captureInstalled()` 必须为 false（判据本身）', () => {
    startCapture()
    expect(captureInstalled()).toBe(true)
    vi.restoreAllMocks()
    expect(captureInstalled(), '恢复后必须认为已卸载').toBe(false)
  })

  it('回调式写入必须被回调掉（Node stream 契约；否则等待它的用例只能超时）', async () => {
    const cap = startCapture()
    await cap.run(async () => {
      await new Promise<void>((resolve) => { process.stdout.write('X', () => resolve()) })
      // Node 运行时支持三参数形态，但 @types/node 的 stdout 重载没列出它 ——
      // 按 unknown 调用以覆盖这条运行路径。
      await new Promise<void>((resolve) => { (process.stdout.write as unknown as (c: string, e: string, cb: () => void) => boolean)('Y', 'utf8', resolve) })
      await new Promise<void>((resolve) => { process.stderr.write('E', () => resolve()) })
      expect(cap.out).toBe('XY')
      expect(cap.err).toBe('E')
    })
  })

  it('本条自己的 stderr 照常入账', async () => {
    const cap = startCapture()
    await cap.run(async () => {
      process.stderr.write('NEW-ERR')
      expect(cap.err).toBe('NEW-ERR')
    })
  })

  // ⚠️ **跨文件**这条没有守卫 —— 不是没查，是查了、**结构上不可达**（CodeRabbit 2026-11-14
  // major 要求核查）。实测证据（2026-11-14）：
  //   ① 每个测试文件一个独立环境：文件 A 写在 `globalThis` 上的东西，文件 B 里读不到；
  //      同一个 helper 模块在两个文件里各加载一次（函数对象身份不同）。
  //   ② 执行顺序可以强制（临时 config + 升序 sequencer 已验证 A → B），但即便顺序对了，
  //      B 也拿不到 A 留下的那个 Promise —— 因为 `globalThis` 不共享。
  //   ③ 文件 A 结束时它的定时器随环境销毁，不会在 B 里触发。
  // 所以「上一条用例的尾巴漏进下一个文件」在这个配置下没有到达路径，写一条跨文件守卫只能是
  // 假绿（我写过一个，先是通过，后来把「B 必须拿到 A 的尾巴」这一条钉上后立刻红 —— 那正是
  // ②的证据）。真正的跨用例隔离见上面几条守卫（同文件内、尾巴真的落地）。
  // 若将来有人改 vitest 配置成单环境（`isolate: false`），这条边界要重新评估。
})


/**
 * 注册函数基名。`suite` 是 `describe` 的别名（CodeRabbit PR#81 第七轮）；
 * `itBound` 是 `db.test.ts` 里「注册用例并把库路径绑进异步上下文」的包装（Codex PR#81
 * 第十轮）—— 它把选项原样转给捕获助手的 `it`，所以选项位上的并发开关同样生效。
 */
const REGISTRARS = new Set(['it', 'test', 'describe', 'suite', 'itBound'])
/** 套件级 `sequential: false` 同样让用例并行（Vitest 2.1.9，Codex PR#81 第十轮）。 */
const SUITES = new Set(['describe', 'suite'])
/**
 * 调度原语名（定时器 / 微任务）—— 只放**裸调用**（`f(…)` 或宿主.原语）能命中的名字。
 * ⚠️ `nextTick` 与 `Promise.resolve().then` 的 `.then` 同属微任务（Node 实测顺序：
 * sync → nextTick → Promise.then → queueMicrotask），延迟写入同样落在下一条用例里
 * （Codex PR#81 第二十轮 P2，`FRESHTAIL` 探针复现）。
 * ⚠️ `.then/.catch/.finally` **不在这里**：它们只在**方法链末段**才成立，由判定处单列
 * （放进来只是死条目 —— 裸调用 `then(…)` 不是真实写法，CodeRabbit PR#81 第二十二轮 minor）。
 */
const HOOK_FORBIDDEN = new Set(['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'nextTick'])
/** 调度原语的宿主：`globalThis.setTimeout(…)` / `global.setTimeout(…)` 同样是调度。 */
const GLOBAL_HOSTS = new Set(['globalThis', 'global', 'window', 'self'])
/**
 * 写入 API 的**方法名**（静态尾段的判据，也是 `writesThroughCallee` 里链名判据的唯一出处 ——
 * 链名与尾段两条判据都从这里取名字，新增一个写入 API 只改这里）。
 * ⚠️ `setPrototypeOf` 也算写入（Codex 第五十轮 P2）：Vitest 的套件读的是合并后对象的
 * `options.concurrent`，原型链上的开关同样生效（见下面 `__proto__` 那段），而
 * `Object.setPrototypeOf(opts, { concurrent: true })` 把整个原型换掉 —— 名单里没有它时
 * 对象仍被当成 `{}`，静默放行。`Reflect.setPrototypeOf` 同一判据。
 */
const WRITE_TAILS = new Set(['assign', 'set', 'defineProperty', 'defineProperties', 'setPrototypeOf',
  // 删除属性同样让静态选项值失效（Codex 第五轮 P2）：删掉 `sequential: true` 后套件按并发跑
  'deleteProperty'])
/**
 * 调用方式方法名（`.call` / `.apply` / `.bind`）。`writesThroughCallee` 的静态尾段沿它们往里找
 * 真正的链尾：`(w ?? Reflect).set.call(…)` 的尾段先是 `call`，剥一层才是 `set`。
 */
const METHOD_TAILS = new Set(['call', 'apply', 'bind'])
/** 写入 API 的宿主对象。与 `WRITE_TAILS` 一起构成本文件唯一的写入 API 名单。 */
const WRITE_OBJECTS: ReadonlySet<string> = new Set(['Object', 'Reflect'])
/** hook 名。大小写不敏感（`beforeEach` / `beforeeach` 都按同一规则，Codex PR#81 第十轮）。 */
const HOOK_HOOKS = new Set(['beforeeach', 'aftereach', 'beforeall', 'afterall'])

/** 迁移形态（用了 `captureSinks(`）的语法树判据。字符串 / 注释里的提及不算。 */
function isMigratedFile(sf: ts.SourceFile): boolean {
  // ⚠️ 命名导入的别名运行时是同一个函数：`import { captureSinks as installSinks }` 之后调的是
  // `installSinks`。只认字面名会把这种文件整份漏掉（并发与 hook 两路共用本判据）。
  // 边界（如实记录）：跨模块 re-export、命名空间导入（`cap.captureSinks(…)`）与反射不追。
  const names = new Set(['captureSinks'])
  // ⚠️ **命名空间导入**同样算迁移形态（CR 第五十二轮 major #11）：`import * as cap from './capture.js'`
  // 之后 `cap.captureSinks(…)` 是同一个函数 —— 只认命名导入会把整份文件判成非迁移，
  // 并发与 hook 两路细判全部跳过。这里记下命名空间名，调用链的首段命中它且第二段是
  // `captureSinks` 即算。
  const namespaces = new Set<string>()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st)) continue
    const bindings = st.importClause?.namedBindings
    if (bindings === undefined) continue
    if (ts.isNamespaceImport(bindings)) { namespaces.add(bindings.name.text); continue }
    if (!ts.isNamedImports(bindings)) continue
    for (const el of bindings.elements) {
      if (el.propertyName?.text === 'captureSinks') names.add(el.name.text)
    }
  }
  // ⚠️ **本文件的本地别名**（CR 第六十六轮 major）：`const install = captureSinks` 之后只调
  // `install(…)` 也是迁移形态。只认导入名会把整份文件判成非迁移，并发与 hook 两路细判全部
  // 跳过。沿**已知名字的初始化器**追到不动点（含 `ns.captureSinks`），深度有界；重赋值 /
  // 看不懂的形态不追 —— 边界与导入别名一致（只影响覆盖面，不新增误报）。
  for (let round = 0; round < 8; round++) {
    let grew = false
    const visitAlias = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined
        && !names.has(n.name.text)) {
        const init = unwrap(n.initializer)
        const viaIdent = ts.isIdentifier(init) && names.has(init.text)
        const viaNs = ts.isPropertyAccessExpression(init) && ts.isIdentifier(init.expression)
          && namespaces.has(init.expression.text) && init.name.text === 'captureSinks'
        if (viaIdent || viaNs) { names.add(n.name.text); grew = true }
      }
      ts.forEachChild(n, visitAlias)
    }
    visitAlias(sf)
    if (!grew) break
  }
  return collectCalls(sf).some((c) => {
    const chain = callChain(c)?.chain
    if (chain === undefined || chain.length === 0) return false
    if (names.has(chain[0]!)) return true
    return chain.length >= 2 && namespaces.has(chain[0]!) && chain[1] === 'captureSinks'
  })
}

/**
 * 本文件里 `名` 绑到的**函数字面量 / 函数声明**（具名执行体：`function body() {}`、
 * `const body = () => {}`、`const body = function () {}`）。找不到或另有赋值 → undefined。
 * ⚠️ 为什么要它（Codex PR#81 第二十五轮 P2，探针复现）：`it('x', body)` 里 `body` 是**执行体**，
 * 旧判据把它当「解析不出的选项对象」报违规 —— 合法用例过不了门禁（误报）。
 */
function functionBinding(sf: ts.SourceFile, name: string): boolean {
  // 先剥别名（`const wrap = opts` 让「opts 被写过」同样作废初始值），再查写入
  if (isMutated(sf, name)) return false
  let found = false
  let conflicting = false
  // ⚠️ **不限顶层**（Codex PR#81 第二十九轮 P2）：`describe(…, () => { const body = () => {} })`
  // 里声明的执行体同样合法。代价如实记录：不同作用域的同名声明会被并到一起（只会更保守）。
  const visit = (n: ts.Node): void => {
    // ⚠️ 命中**不能 `return`**：那样就再也不下潜这个节点的子节点，内层作用域里的同名声明
    // 全被截断 —— 「不限顶层」只好在函数体内部这一层生效。这条属于**实现不变量**，
    // 当前自检**无法用变异区分**（2026-11-18 实测：只走顶层 / 命中即 return 两种变异，
    // 自检输出完全相同，详见本文件「判据本身不许退化」用例里 M 样本的注释）。
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) found = true
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer !== undefined) {
      const init = unwrap(n.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) found = true
      else conflicting = true
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found && !conflicting
}

/**
 * 名字 `name` 在文件里**有没有被写过**（任何一处写入都让静态求值不可信）。
 * 判据按「写入的**目标**」写，不按写法：`x = …`、`x.p = …`、`x['p'] = …`、`x.p++`、
 * `Object.assign(x, …)` / `Reflect.set(x, …)` / `Object.defineProperty(x, …)` 的目标里出现
 * `name` 都算（Codex PR#81 第二十五轮 P2，探针复现：`Object.assign(opts, …)` 与
 * `opts['concurrent'] = …` 旧判据都不认，守卫把已被改成并发的选项当成串行放行）。
 */
/**
 * 「name 有没有被写过」的结果缓存（CR 第六十四轮 major）：判据本身是对整份文件的一次遍历，
 * 而 `staticBindingInitializer` 会为每个循环源 / 别名解析各查一次 —— 多个互不相关的 for-of
 * 循环时，每次解析都重跑全文件扫描（含嵌套的 isMutated）。文件内容在单次守卫运行内不变，
 * 按 (文件, 名字) 缓存结果即可；重入由 `staticBindingInitializer` 的同名守卫先挡住，不会缓存半成品。
 */
const mutatedCache = new WeakMap<ts.SourceFile, Map<string, boolean>>()
let isMutatedDepth = 0
function isMutated(sf: ts.SourceFile, name: string): boolean {
  let cache = mutatedCache.get(sf)
  if (cache === undefined) { cache = new Map(); mutatedCache.set(sf, cache) }
  const cached = cache.get(name)
  if (cached !== undefined) return cached
  isMutatedDepth++
  try {
    const result = isMutatedUnchecked(sf, name)
    // ⚠️ **只缓存最外层求值**（CR 第六十五轮 major）：嵌套调用（外层解析循环源时顺带解析
    // 另一个名字）在**外层别名状态仍在扩张**的窗口里扫全文，看不全「经外层循环别名写穿」的
    // 形态；把这种半途结果缓存下来，后续独立求值会拿到过时的 false。嵌套结果只服务当次外层
    // 计算，不落缓存。
    if (isMutatedDepth === 1) cache.set(name, result)
    return result
  } finally {
    isMutatedDepth--
  }
}
function isMutatedUnchecked(sf: ts.SourceFile, name: string): boolean {
  // ⚠️ **别名也算目标**：`const t2 = opts; Object.assign(t2, {…})` 改的仍是 opts
  // （Codex PR#81 第二十五轮 P2 的同族形态，探针复现过旧判据放行）。先收集以 name 初始化的
  // 别名（可传递），再按「目标里出现 name 或任一别名」判。
  // ⚠️ 作用域**不限于顶层**：别名常写在 `describe(…, () => { const a = o; … })` 里（同轮 P2）。
  // 代价如实记录：不同作用域里的同名局部变量会被并成一个名字 —— 这只会让判据更保守（多报
  // 「看不清」），不会把真写入漏掉。
  const aliases = new Set<string>([name])
  // ⚠️ **收集前的快照**（CR 第六十五轮 major）：别名收集会把 `for (item of [opts])` 的 item
  // 也收进集合 —— 写入判据若按收集后的集合看，只读循环的 item 会被当成「被登记对象本身」。
  const aliasesBefore = new Set(aliases)
  /**
   * 初始化表达式里哪些标识符可能是**同一个对象**（别名候选）。与 `refersToAlias` 共用同一条
   * 值选择语义（?? / || / && / 三元 收全部操作数，逗号只收最右），只是这里收标识符名。
   * ⚠️ 唯一的实现点是 `refersToAlias` 本身 —— 这里借它判「是不是别名」，不另抄一份运算符表。
   */
  const aliasSources = (init: ts.Expression): string[] => {
    const found: string[] = []
    const walk = (e: ts.Expression): void => {
      const u = unwrap(e)
      // ⚠️ 数组 / 对象字面量里承载别名的元素（`const [a] = [opts]`）—— 必须先于
      // `refersToAlias` 的闸门处理：字面量本身不是「引用」（复制表达式），但它**装着的**
      // 元素可能是别名（CR 第四十五轮 major）。
      if (ts.isArrayLiteralExpression(u)) {
        for (const el of u.elements) {
          // ⚠️ **展开字面量只复制外层容器、元素身份不变**（CR 第五十四轮 major #6）：
          // `[...[opts]]` 的第 0 个元素就是 opts（`const [a] = [...[opts]]` 之后 a === opts）。
          // 展开**标识符**（`[...opts]`）则是复制数组 —— 元素是 opts 的元素，不是 opts 本身。
          if (ts.isSpreadElement(el)) {
            const inner = unwrap(el.expression)
            if (ts.isArrayLiteralExpression(inner)) for (const e2 of inner.elements) walk(e2 as ts.Expression)
            continue
          }
          if (!ts.isOmittedExpression(el)) walk(el as ts.Expression)
        }
        return
      }
      if (ts.isObjectLiteralExpression(u)) {
        for (const p2 of u.properties) {
          if (ts.isPropertyAssignment(p2)) walk(p2.initializer)
          else if (ts.isShorthandPropertyAssignment(p2)) walk(p2.name)
          // 同一身份规则：`{...{ a: opts }}` 的 a 仍是 opts；`{...opts}` 是复制
          else if (ts.isSpreadAssignment(p2)) {
            const inner = unwrap(p2.expression)
            if (ts.isObjectLiteralExpression(inner)) {
              for (const q of inner.properties) {
                if (ts.isPropertyAssignment(q)) walk(q.initializer)
                else if (ts.isShorthandPropertyAssignment(q)) walk(q.name)
              }
            }
          }
        }
        return
      }
      // ⚠️ **值选择表达式先分叉**（Codex 第五轮 P2）：`flag ? [opts] : [{}]` 的分支仍是容器
      // 表达式，先用 `refersToAlias` 闸门会被整体判成「不是引用」而停住。
      if (ts.isConditionalExpression(u)) { walk(u.whenTrue); walk(u.whenFalse); return }
      if (ts.isBinaryExpression(u)) {
        const k = u.operatorToken.kind
        if (k === ts.SyntaxKind.CommaToken) { walk(u.right); return }
        if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken
          || k === ts.SyntaxKind.AmpersandAmpersandToken) { walk(u.left); walk(u.right); return }
      }
      if (!refersToAlias(e)) return
      if (ts.isIdentifier(u)) { found.push(u.text); return }
      // ⚠️ **经容器属性读出的值可能是同一对象**（CR 第五十七轮 major）：`const box = { opts };
      // const alias = box.opts` 里 alias === opts（box 的初始化已把 opts 收进别名集）。静态上
      // 求不出「那个属性装的是不是 opts 本身」，按基座身份保守收（多报只会让判据更严）。
      if (ts.isPropertyAccessExpression(u) || ts.isElementAccessExpression(u)) {
        // 沿**完整属性链**找根（Codex 第七轮 P2）：`box.nested.opts` 的基座是属性访问，
        // 只看一层会漏掉 `box` 这个已登记别名。
        const rootAlias = (x: ts.Expression): string | undefined => {
          const b = unwrap(x)
          if (ts.isIdentifier(b)) return aliases.has(b.text) ? b.text : undefined
          if (ts.isPropertyAccessExpression(b) || ts.isElementAccessExpression(b)) return rootAlias(b.expression)
          return undefined
        }
        const root = rootAlias(u.expression)
        if (root !== undefined) found.push(root)
        return
      }
      if (ts.isBinaryExpression(u)) {
        const k = u.operatorToken.kind
        if (k === ts.SyntaxKind.CommaToken) { walk(u.right); return }
        if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken
          || k === ts.SyntaxKind.AmpersandAmpersandToken) { walk(u.left); walk(u.right) }
        return
      }
      if (ts.isConditionalExpression(u)) { walk(u.whenTrue); walk(u.whenFalse) }
    }
    walk(init)
    return found
  }
  /** 表达式是不是「围绕 name 或其别名之一的引用」：`x` / `x.p` / `x['p']` / `(x as T)`。
   *  ⚠️ **值选择表达式**会从多个操作数里挑一个交出去：`a ?? b` / `a || b` / `a && b` /
   *  `a ? b : c` 的任一操作数都可能是结果 —— 任一是别名就收（只多报、不漏报）；
   *  逗号表达式交出**最右**操作数，只看它。**复制表达式**（`{ ...x }`、`[...x]`）不是引用。 */
  const refersToAlias = (e: ts.Expression): boolean => {
    const u = unwrap(e)
    if (ts.isIdentifier(u)) return aliases.has(u.text)
    if (ts.isPropertyAccessExpression(u)) return refersToAlias(u.expression)
    if (ts.isElementAccessExpression(u)) return refersToAlias(u.expression)
    if (ts.isBinaryExpression(u)) {
      const k = u.operatorToken.kind
      // 逗号表达式交出**最右**操作数：`Object.assign((0, opts), {…})` 写的是 opts（Node 实测
      // `opts.concurrent` 变 true）；`(o, other)` 写的是别的对象。
      if (k === ts.SyntaxKind.CommaToken) return refersToAlias(u.right)
      // `??` / `||` / `&&`：两个操作数都可能是结果（`opts ?? {}` 在 opts 非空时就是 opts）
      if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken
        || k === ts.SyntaxKind.AmpersandAmpersandToken) {
        return refersToAlias(u.left) || refersToAlias(u.right)
      }
      return false
    }
    // 三元：任一分支都可能是结果
    if (ts.isConditionalExpression(u)) return refersToAlias(u.whenTrue) || refersToAlias(u.whenFalse)
    return false
  }
  /** 绑定模式里各 BindingElement 的**默认值**表达式（`const [a = opts]` 的 `opts`）。 */
  const collectDefaults = (b: ts.BindingName): ts.Expression[] => {
    if (ts.isIdentifier(b)) return []
    const out: ts.Expression[] = []
    for (const el of b.elements) {
      if (ts.isOmittedExpression(el)) continue
      if (el.initializer !== undefined) out.push(el.initializer)
      out.push(...collectDefaults(el.name))
    }
    return out
  }
  // 别名收集（在 `refersToAlias` / `aliasSources` 定义之后跑 —— 它们按名字引用）
  for (let changed = true; changed;) {
    changed = false
    const collect = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
        const init = unwrap(n.initializer)
        if (aliasSources(init).some((s) => aliases.has(s)) && !aliases.has(n.name.text)) {
          aliases.add(n.name.text)
          changed = true
        }
      }
      // ⚠️ **解构别名**（CR 第四十五轮 major）：`const [alias] = [opts]` / `const { a } = { a: opts }`
      // 也建立了别名，随后 `alias.concurrent = true` 写穿 opts。旧收集只看 `Identifier` 的声明，
      // 绑定模式整个跳过 —— 写穿被当成无关变量。
      if (ts.isVariableDeclaration(n) && n.initializer !== undefined && !ts.isIdentifier(n.name)) {
        // 初始化里引用了 opts/别名之一，或有**绑定元素的默认值**引用它（`const [a = opts] = []`，
        // CR 第五十一轮 major）→ 保守地把所有绑定名收进别名集。默认值只在元素缺失时生效，
        // 但它同样可能把别名交出去 —— 收进来只让判据更保守。
        const bindsAlias = aliasSources(unwrap(n.initializer)).some((s2) => aliases.has(s2))
          || collectDefaults(n.name).some((d) => aliasSources(unwrap(d)).some((s2) => aliases.has(s2)))
        if (bindsAlias) {
          const bind = (b: ts.Node): void => {
            if (ts.isBindingElement(b) && ts.isIdentifier(b.name) && !aliases.has(b.name.text)) {
              aliases.add(b.name.text)
              changed = true
            }
            ts.forEachChild(b, bind)
          }
          bind(n.name)
        }
      }
      /**
       * 赋值目标收集（**唯一实现点**，普通赋值与 for-of 目标共用）：标识符 → 收进别名集；
       * 属性 / 下标 → 沿根收集（`box.opts = opts` 之后 `box.…` 的写入都按「可能是 opts」处理）；
       * 数组 / 对象字面量模式 → 递归；解构默认值 `a = d` 只收左侧。
       */
      const collectTarget = (e: ts.Expression): void => {
        const u = unwrap(e)
        if (ts.isIdentifier(u)) {
          if (!aliases.has(u.text)) { aliases.add(u.text); changed = true }
          return
        }
        // ⚠️ **转存进容器的属性**（CR 第六十二轮 major）：属性路径本身不能进别名集，但把
        // **根标识符**（`box`）收进来后，任何经 `box.…` 的写入都按「可能是 opts」处理 ——
        // 只多报（更保守），不会漏掉真写入。
        if (ts.isPropertyAccessExpression(u) || ts.isElementAccessExpression(u)) {
          collectTarget(u.expression)
          return
        }
        if (ts.isArrayLiteralExpression(u)) {
          for (const el of u.elements) {
            if (ts.isSpreadElement(el)) collectTarget(el.expression)
            else if (!ts.isOmittedExpression(el)) collectTarget(el as ts.Expression)
          }
          return
        }
        if (ts.isObjectLiteralExpression(u)) {
          for (const p2 of u.properties) {
            if (ts.isPropertyAssignment(p2)) collectTarget(p2.initializer)
            else if (ts.isShorthandPropertyAssignment(p2)) collectTarget(p2.name)
            else if (ts.isSpreadAssignment(p2)) collectTarget(p2.expression)
          }
          return
        }
        // 解构默认值 `[a = fallback] = …`：绑定名在等号左侧
        if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.EqualsToken) collectTarget(u.left)
      }
      // ⚠️ **for...of 的元素也是别名来源**（Codex 第五轮 P2）：`for (const item of [opts])`
      // 里 item 就是 opts（数组字面量的元素身份不变）。⚠️ 迭代对象也可以是**本文件里唯一静态
      // 绑定的名字**（`const list = [opts]; for (const item of list)`，CR 第六十三轮 major）
      // —— 只认循环位置的数组字面量时整条漏掉，随后 `item.concurrent = true` 被当成无关
      // 变量、按旧值放行。⚠️ 目标也可以是**既有变量**（`for (item of [opts])`，CR 第六十四轮
      // major）：每轮把元素赋给 item，同样建立别名。遍历**数组本身**（`of opts`）时元素身份
      // 未知 —— 保守不认（记录边界：那只多报不了，只会漏掉「元素恰好是 opts」的形态）。
      if (ts.isForOfStatement(n) && n.initializer !== undefined) {
        let src = unwrap(n.expression)
        if (ts.isIdentifier(src)) {
          const init = declarationInitializer(sf, src.text)
          if (init !== undefined) src = unwrap(init)
        }
        if (ts.isArrayLiteralExpression(src)
          && aliasSources(src).some((s2) => aliases.has(s2))) {
          if (ts.isVariableDeclarationList(n.initializer)) {
            const bindLoop = (b: ts.Node): void => {
              if (ts.isBindingElement(b) && ts.isIdentifier(b.name) && !aliases.has(b.name.text)) {
                aliases.add(b.name.text)
                changed = true
              }
              ts.forEachChild(b, bindLoop)
            }
            for (const d of n.initializer.declarations) {
              if (ts.isIdentifier(d.name)) {
                if (!aliases.has(d.name.text)) { aliases.add(d.name.text); changed = true }
              } else bindLoop(d.name)
            }
          } else {
            collectTarget(n.initializer as ts.Expression)
          }
        }
      }
      // ⚠️ 别名不止经**声明初始化**建立：`let a; a = opts; a.concurrent = true` 同样写穿 opts      // ⚠️ 别名不止经**声明初始化**建立：`let a; a = opts; a.concurrent = true` 同样写穿 opts
      // （CodeRabbit PR#81 第二十六轮 minor，序列可复现）。只跟声明初始值时这个序列完全逃过
      // 写入判据 —— `a` 从未进入别名集，就被当成无关变量。与「建立别名不算写入」同一个口径：
      // 这句赋值本身不计为写入，只把 `a` 收进别名集。
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const init = unwrap(n.right)
        if (aliasSources(init).some((s) => aliases.has(s))) {
          // ⚠️ **左侧可以是解构模式**（CR 第五十轮 major，探针可复现）：`let a; [a] = [opts]` /
          // `({ x: a } = { x: opts })` 之后 `a.concurrent = true` 写穿的仍是 opts。旧判据只认
          // 左侧是 Identifier 的赋值 —— 数组 / 对象字面量形态整个跳过，`a` 从不进入别名集。
          // 目标收集按**赋值目标**遍历：标识符 / 展开 / 嵌套模式 / 默认值（`a = d` 的左侧才是目标）。
          collectTarget(n.left)
        }
      }
      ts.forEachChild(n, collect)
    }
    collect(sf)
  }
  const calleeValue = (expression: ts.Expression): ts.Expression => {
    let value = unwrap(expression)
    while (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      value = unwrap(value.right)
    }
    return value
  }
  const tailOf = (expression: ts.Expression): string | undefined => {
    const value = calleeValue(expression)
    if (ts.isPropertyAccessExpression(value)) return value.name.text
    if (ts.isElementAccessExpression(value)) return staticKey(value.argumentExpression)
    return undefined
  }
  const hostOf = (expression: ts.Expression): ts.Expression | undefined => {
    const value = calleeValue(expression)
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) return value.expression
    return undefined
  }
  const callForm = (call: ts.CallExpression): string | undefined => {
    const callee = calleeValue(call.expression)
    return tailOf(ts.isCallExpression(callee) ? callee.expression : callee)
  }
  const tailThroughInvocation = (expression: ts.Expression): string | undefined => {
    let current: ts.Expression | undefined = expression
    while (current !== undefined) {
      const value = calleeValue(current)
      if (ts.isCallExpression(value)) {
        current = value.expression
        continue
      }
      const tail = tailOf(value)
      if (tail === undefined || !METHOD_TAILS.has(tail)) return tail
      current = hostOf(value)
    }
    return undefined
  }
  const applyArgs = (expression: ts.Expression | undefined): readonly ts.Expression[] | undefined => {
    if (expression === undefined) return undefined
    const array = unwrap(expression)
    if (!ts.isArrayLiteralExpression(array)
      || array.elements.some((element) => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) return undefined
    return array.elements as readonly ts.Expression[]
  }
  /**
   * 写入调用在**运行时**实际收哪些实参（含预绑定实参）：纯实参序列，目标总是第一个。
   * 求不出序列（`.apply` 的数组看不清）→ undefined，调用方保守按「写过」。
   */
  const pureArgs = (c: ts.CallExpression): readonly ts.Expression[] | undefined => {
    const callee = calleeValue(c.expression)
    const form = callForm(c)
    // ⚠️ **`bind` 那一层自己不是写入**（Codex PR#81 第三十二轮 P2；自检 Q34/Q35）：`const f = Object.assign.bind(null, o)`
    // 只造了绑定函数、`o` 一点没变 —— 返回**空序列**（目标 undefined → 不算写；实参里的展开也不影响）。
    // ⚠️ 「`bind` 结果被立即调用」（`Object.assign.bind(null, o)(x)`）的 callee 就是那个 `bind` 调用，
    // `callForm` 剥一层后也读成 `bind` —— 按 callee 是不是调用分开：是 → 预绑定实参 + 本次实参；
    // 不是（属性 / 下标，即 `bind` 层本身）→ 空序列（被取 `.call` 时走下面的分支）。
    if (form === 'bind') {
      if (!ts.isCallExpression(callee)) return []
      // ⚠️ 预绑定实参**与本调用实参**里的展开都不可知（CR 第三十四轮 minor：只查前者时
      // `Object.assign.bind(null)(...[opts, {…}])` 会把 SpreadElement 当目标、判不出而放行）
      if (callee.arguments.some((a) => ts.isSpreadElement(a))) return undefined
      if (c.arguments.some((a) => ts.isSpreadElement(a))) return undefined
      // ⚠️ **`call` / `apply` 本身被 bind**（`Object.assign.call.bind(Object.assign, null, o)({…})`，
      // CR/Codex PR#81 第三十四轮，Node 实测真写到 o）：bind 实参 0 是被绑定函数的 thisArg（即 `.call`
      // 的宿主），实参 1 是内层 `.call` 的 thisArg —— 内层 `.call` / `.apply` 的序列要把这两个都去掉，
      // 再往后接本次调用实参。读法是 `callee.expression`（`.bind` 属性访问）的基座尾段。
      const args = [...callee.arguments.slice(1), ...c.arguments]
      const host = hostOf(callee.expression)
      const boundForm = host === undefined ? undefined : tailOf(host)
      if (boundForm === 'call') return args.slice(1)
      if (boundForm === 'apply') return applyArgs(args[1])
      return args
    }
    // ⚠️ `call` / `apply` 分支**任何判断之前**先看展开（CodeRabbit PR#81 第三十二轮 minor）：
    // 实参里的 `SpreadElement` 会让整条序列不可知（展开能影响它的全部元素）。
    if (form === 'call' || form === 'apply') {
      if (c.arguments.some((a) => ts.isSpreadElement(a))) return undefined
      // 基座是 bind 的调用 → 先放它预绑定的实参（bind 的实参 0 是 thisArg，跳过）；
      // 基座是写入 API 本身（`Object.assign.call(…)` / `Reflect.set.apply(…)`）→ 没有预绑定；
      // 基座是**别的调用**（`x()(…)` / 绑定结果被调用 `Object.assign.bind(null, o)(…)`）→ 看不出
      // 预绑定了什么，整条序列不可知；其余普通表达式（`(w ?? Reflect).set` / 绑定函数变量 `f.call(…)`）
      // → 没有（`f.call` 的预绑定静态看不见 —— 已如实记为边界，见 `writesThroughCallee` 注释）。
      const host = hostOf(callee)
      if (host === undefined) return undefined
      const bu = unwrap(host)
      let base: readonly ts.Expression[] = []
      if (ts.isCallExpression(bu)) {
        if (callForm(bu) !== 'bind') return undefined
        if (bu.arguments.some((a) => ts.isSpreadElement(a))) return undefined
        base = bu.arguments.slice(1)
      }
      if (form === 'call') return [...base, ...c.arguments.slice(1)]
      const args = applyArgs(c.arguments[1])
      return args === undefined ? undefined : [...base, ...args]
    }
    // 普通调用（`Object.assign(o, x)` / 绑定函数变量 `f(x)`）：实参里的展开同样不可知。
    if (c.arguments.some((a) => ts.isSpreadElement(a))) return undefined
    return c.arguments
  }
  /**
   * 这次调用是不是**写入 API**，且目标围绕 name / 别名：**静态尾段**沿调用 / `.bind` / `.call` / `.apply`
   * 剥到真正的被调方法名（`(w ?? Reflect).set.call(…)` 剥到 `set`），是写入方法名才继续取目标。
   * ⚠️ 名字链（`calleeChain`）**不参与**：2026-11-18 实测它在测试环境里不可靠 —— 同一份源码在
   * `let` 绑定的函数里链完整、在 function 声明 / 块作用域里 `Object.assign.call(…)` 的 `assign`
   * 读不到（普通 node 进程的小函数里同样复现），链变成 `['Object','call']`。用它做否定判断会把
   * 真写入判成没写；「无 `let` 时绕过链」的改法在现行环境下无法被变异杀死（等价覆盖，如实记录），
   * 不留死代码，只留尾段这一条。
   * 边界（如实记录）：尾段是变量（`const k='set'; o[k](x)`）、`.apply` 的实参数组是变量、反射拼名字，
   * 仍看不见；`a.b.c(…)` 里的 `c` 恰好是 `assign` / `set` 时会把别的方法当成写入（多报不出错）；
   * **绑定函数变量**（`const f = Object.assign.bind(null, o); f(x)` / `f.call(null, x)`）的预绑定实参
   * 静态不追 —— 只有 `f` 本身时按「callee 不是写入 API」放过（Q33，测试钉住的是这条边界本身）。
   */
  const writesThroughCallee = (call: ts.CallExpression): boolean => {
    // 入口先按**静态尾段**认写入方法（`assign` / `set` …），再由 `pureArgs` 还原这次调用**运行时**真正
    // 收到的实参：`bind` 层本身 → 空序列（只创建，不是写入）；`bind` 结果被调用 / `.call` / `.apply` /
    // 普通调用 → 各自的实参序列；`.apply` 的数组看不清 → `undefined` → 按写过。猜不出就按写过。
    // ⚠️ 开发中试过的错误写法，勿回退：① `callForm(call) === 'bind'` 在入口直接放行 —— 「`bind` 结果被
    // 调用」的 callee 也是 `bind`，被一起放行了（Q18 变红）；② 按 `call.parent` 或节点身份
    // （`unwrap(x) === call`）判「只创建」—— 在 vitest 转换产物里都不可靠，判据静默失效。
    if (!WRITE_TAILS.has(tailThroughInvocation(call.expression) ?? '')) return false
    const seq = pureArgs(call)
    if (seq === undefined) return true
    const target = seq[0]
    return target !== undefined && refersToAlias(target)
  }

  let hit = false
  const visit = (n: ts.Node): void => {
    if (hit) return
    // ⚠️ `别的名 = 别名` 只是**建立别名**，不是写入（CodeRabbit PR#81 第二十六轮的赋值式别名）——
    // 左边不是别名本身时跳过。左边的属性写入（`a.p = …`）仍由 `refersToAlias` 判。
    // 判据是「右边是不是围绕别名的引用」—— 左边是**外来名**（刚被收进别名集的 `aliasQ8`），
    // 不能要求它已经在别名集里：`refersToAlias(n.left)` 对单纯 `aliasQ8` 恒假，那样 `hit`
    // 根本不会被置位，这段保护形同虚设（第一版就这么写的，样本 `oQ8` 直接判红才发现）。
    // ⚠️ 但**左边是原名自己**的赋值仍是写入：`opts = opts.next!` 让 `opts` 指向另一个对象
    // （CodeRabbit PR#81 第二十七轮 minor）—— 初始值 `{ concurrent: false }` 不再代表登记时的值。
    const leftIsBareNewName = ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      // 判据是「左边的**绑定**是不是被重定向」：`name` 自己（原名）被赋值 → 写入；别的标识符
      // 赋值 → 只是建立别名。不能用「左边不在别名集里」判 —— 收集循环先跑，建立别名的左边
      // 早已在集里（样本 `oQ8` 因此判红）。
      && ts.isIdentifier(n.left) && n.left.text !== name && refersToAlias(n.right)
    // ⚠️ **解构赋值的目标**同样是写入（CodeRabbit PR#81 第二十八轮 minor）：`[opts] = [x]` /
    // `({ a: opts } = x)` 的左边是数组 / 对象字面量，`refersToAlias(n.left)` 只看根节点恒假。
    // 判据：赋值左边是解构模式时，逐个看它的**目标元素**（数组元素 / 属性值）是否为别名。
    const destructuresAlias = (e: ts.Node): boolean => {
      // 叶子：标识符（或经括号 / 断言包装）—— 直接按别名引用判
      if (!ts.isArrayLiteralExpression(e) && !ts.isObjectLiteralExpression(e)) {
        return ts.isExpression(e) && refersToAlias(e)
      }
      if (ts.isArrayLiteralExpression(e)) {
        return e.elements.some((x) => !ts.isOmittedExpression(x)
          && (ts.isSpreadElement(x) ? refersToAlias(x.expression) : destructuresAlias(x) || refersToAlias(x as ts.Expression)))
      }
      if (ts.isObjectLiteralExpression(e)) {
        return e.properties.some((p) => (ts.isPropertyAssignment(p) && destructuresAlias(p.initializer))
          || (ts.isShorthandPropertyAssignment(p) && aliases.has(p.name.text))
          || (ts.isSpreadAssignment(p) && refersToAlias(p.expression)))
      }
      return false
    }
    if (ts.isBinaryExpression(n) && ASSIGN_OPS.has(n.operatorToken.kind as ts.SyntaxKind)
      && (refersToAlias(n.left) || destructuresAlias(unwrap(n.left)))
      && !leftIsBareNewName) hit = true
    // ⚠️ **for-of / for-in 的右侧赋值目标同样是写入**（CodeRabbit PR#81 第三十一轮 minor，序列可复现）：
    // `for (opts.concurrent of [true]) {}` 每一轮都给 `opts.concurrent` 赋值，却没有赋值表达式 ——
    // 旧判据只看 BinaryExpression / 自增 / delete / 写入 API 调用，整段循环都看不见。
    // 循环头声明（`for (const x of …)`）不是给别名赋值；其余形态逐层看目标。
    if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
      const init = n.initializer
      if (ts.isVariableDeclarationList(init)) {
        // `for (const { concurrent } of …)` 会重新绑定局部名，但不是写 opts —— 不算
      } else if (ts.isIdentifier(init)) {
        // ⚠️ **裸标识符目标按「原本是否就是被登记对象/别名」判**（CR 第六十四/六十五轮）：
        //   · `for (item of [opts])` —— item 只是新变量，opts 一个字节没变（别名收集也会把
        //     item 收进集合，所以不能按「现在是不是别名」判，要看**收集前**的快照）；
        //   · `for (opts of [{…}])` —— 被登记的那个绑定本身被改写，登记读到的是新值，是真写入。
        if (aliasesBefore.has(init.text)) hit = true
      } else if (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
        // `for (opts.concurrent of [true])` 每一轮都给 opts 的**属性**赋值 → 是真写入
        if (refersToAlias(init)) hit = true
      } else if (destructuresAlias(init)) hit = true
    }
    // ⚠️ **建立别名本身不是写入**（Codex PR#81 第二十五轮 P2 的误报）：`const a = opts` 不改变
    // opts 的任何值 —— 只有别名**之后**再写它的属性才算。首版把这一句当成写入，`const alias = o`
    // 就让合法的串行选项被判成「看不清」。
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
      && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
      && refersToAlias(n.operand)) hit = true
    if (ts.isDeleteExpression(n) && refersToAlias(n.expression)) hit = true
    // ⚠️ 写入 API 的调用（`Object.assign(opts, …)` 一族）—— 判据在 `writesThroughCallee`。
    // 这一行曾被调试代码整行替换掉，暴露出自检样本 `O3c` 是**唯一**钉住它的用例（当时只有它变红）。
    if (ts.isCallExpression(n) && writesThroughCallee(n)) hit = true
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return hit
}

/**
 * 本文件里 `名` 绑到的**求值后不变**的常量初始化表达式（布尔字面量 / 字面量对象）；
 * 找不到、绑到别的东西或**写过**它 → undefined。
 * ⚠️ 判据是"被写过就作废"，与写法无关 —— 见 `isMutated`。
 */
/**
 * ⚠️ **重入守卫**（CR 第六十三轮 major）：`isMutated` 的别名收集会为「循环遍历的名字」解析
 * 初始化器 —— 而本函数末尾又调 `isMutated(sf, name)`，同一个名字递归回来会无限下潜
 * （`const list = [opts]` + `for (const item of list)` 实测 RangeError: Maximum call stack
 * size exceeded）。重入时静态求值不可信 → undefined（保守侧：只多报「看不清」，不会放行）。
 */
const resolvingNames = new WeakMap<ts.SourceFile, Set<string>>()
/**
 * `staticBindingInitializer` 的结果缓存（CR 第六十六轮 major：性能）：多个互不相关的
 * for-of 源会让每个源各自重跑「全文件唯一声明 + 写入判据」的整份扫描，文件大时是
 * 排列级的重复工作。只缓存**最外层**求值（`resolveDepth === 1` 且不在 `isMutated` 扫描
 * 过程中，`isMutatedDepth === 0`）—— 嵌套在别名扩张窗口里的半途结果不落缓存，与
 * `isMutated` 的深度判据同一理由。AST 在单次守卫运行内不变，缓存安全。
 */
const initCache = new WeakMap<ts.SourceFile, Map<string, ts.Expression | undefined>>()
let resolveDepth = 0
function staticBindingInitializer(sf: ts.SourceFile, name: string): ts.Expression | undefined {
  let active = resolvingNames.get(sf)
  if (active?.has(name)) return undefined
  let cache = initCache.get(sf)
  if (cache === undefined) { cache = new Map(); initCache.set(sf, cache) }
  if (cache.has(name)) return cache.get(name)
  if (active === undefined) { active = new Set<string>(); resolvingNames.set(sf, active) }
  active.add(name)
  resolveDepth++
  const outermost = resolveDepth === 1 && isMutatedDepth === 0
  try {
    const out = staticBindingInitializerUnchecked(sf, name)
    if (outermost) cache.set(name, out)
    return out
  } finally {
    resolveDepth--
    active.delete(name)
  }
}
function declarationInitializer(sf: ts.SourceFile, name: string): ts.Expression | undefined {
  let found: ts.Expression | undefined
  let shadowed = false
  // ⚠️ 同名声明必须**全文件唯一**（Codex PR#81 第二十五轮 P2「按初始化位置求值」，探针复现：
  // 顶层 `const enabled = true` 被 `describe(…, () => { const enabled = false })` 内部遮蔽时，
  // 旧判据在作用域内仍取顶层的 `true` —— 把实际串行的用例报成并发；反过来也能把并发放行）。
  // 判据取保守侧：只要文件里还有**任何**同名声明（参数 / 解构 / import / 嵌套 const / 函数声明），
  // 静态求值一律作废 —— 不试图判断「这次使用落在哪个作用域」，那需要真实的父链与位置信息，
  // 「看不出来就不放行」比「猜一个作用域」安全。代价如实记录：不同作用域里无关的同名局部变量
  // 也会让顶层常量失效（多报「看不清」），不会漏。
  let declarations = 0
  const countName = (id: ts.Identifier | undefined): number => (id !== undefined && id.text === name ? 1 : 0)
  const countDecl = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) {
      // ⚠️ **解构模式**里的同名绑定也算声明（CodeRabbit PR#81 第二十八轮 minor：
      // `const { enabled } = { enabled: true }` 的 `enabled` 是 BindingElement 的名字，
      // 只看 `VariableDeclaration.name` 是标识符的情况会漏，内层遮蔽因此看不见）。
      const nm = (n as ts.VariableDeclaration | ts.ParameterDeclaration).name
      const countBinding = (b: ts.BindingName): number => ts.isIdentifier(b) ? countName(b)
        : b.elements.reduce((acc: number, e) => acc + (ts.isOmittedExpression(e) ? 0 : countBinding(e.name)), 0)
      declarations += nm === undefined ? 0 : countBinding(nm)
    } else if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isEnumDeclaration(n)
      || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) {
      declarations += countName(n.name)
    } else if (ts.isImportSpecifier(n)) declarations += countName(n.name)
    else if (ts.isImportClause(n) || ts.isNamespaceImport(n) || ts.isImportEqualsDeclaration(n)) {
      declarations += countName(n.name)
    } else if (ts.isModuleDeclaration(n) && ts.isIdentifier(n.name)) declarations += countName(n.name)
    ts.forEachChild(n, countDecl)
  }
  countDecl(sf)
  if (declarations !== 1) return undefined
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name)) {
        if (d.name.text !== name || d.initializer === undefined) continue
        found = unwrap(d.initializer)
      } else {
        // 解构里出现同名绑定 → 值不受我们控制
        const names = d.name as ts.BindingName
        const hit = (b: ts.BindingName): boolean => ts.isIdentifier(b) ? b.text === name
          : b.elements.some((e) => !ts.isOmittedExpression(e) && hit(e.name))
        if (hit(names)) shadowed = true
      }
    }
  }
  if (found === undefined || shadowed) return undefined
 return found
}
/**
 * `staticBindingInitializer`的**非递归前段**：只做「全文件唯一声明 +初始值 +被写入 →不给」里的
 *前三项，不调用 `isMutated`。给 `isMutated`自己的循环源解析用（CR第六十七轮 major）：
 * `isMutated → staticBindingInitializer → isMutated`的互相递归在多个互不相关的 for-of源上
 *是排列级的（12个独立循环就能把同步守卫卡死）。`isMutated`只要看到源表达式**长什么样**，
 *不需要它当前有没有被改写 ——被改写时用旧字面量只会多收别名（更保守、不会漏），边界如实记录。
 */
function staticBindingInitializerUnchecked(sf: ts.SourceFile, name: string): ts.Expression | undefined {
 const found = declarationInitializer(sf, name)
 if (found === undefined) return undefined
 return isMutated(sf, name) ? undefined : found
}

/**
 * 选项的开关值求值（**唯一实现点**）：`true` / `false` 字面量，或本文件里**求值后不变**的常量
 * （`const enabled = true`；被写过就不算）；求不出 → undefined。
 *
 * ⚠️ **为什么只留这一个纯取值函数、把比较留给调用点**（2026-11-17 实测，定位花了很久）：
 * 早先有调用方把「取值 + 三态」包成本函数内的局部闭包（`const flag = v => …`，返回 `'on' | 'no'`
 * 字符串或内联三元），结果同一个值在 `if` 里被静默判错 —— `const seq = seqB === false ? …` 之后
 * `seq === 'on'` 恒为假、整条分支永不进入，而单独调用同一个闭包却返回正确值。改成本函数的
 * 布尔返回值后调用点一次就对。**改这里时：保持返回布尔或 undefined，不要在中间引入字符串
 * 三态/局部闭包**，并跑 `套件计算键 + 括号` / `布尔常量为真 → 并发` 两条自检。
 */
function boolLiteralValue(sf: ts.SourceFile, e: ts.Expression): boolean | undefined {
  const u = unwrap(e)
  if (ts.isIdentifier(u)) {
    const init = staticBindingInitializer(sf, u.text)
    return init === undefined ? undefined : boolLiteralValue(sf, init)
  }
  if (u.kind === ts.SyntaxKind.TrueKeyword) return true
  if (u.kind === ts.SyntaxKind.FalseKeyword) return false
  return undefined
}

/**
 * 本文件顶层 `const 名 = <对象字面量>` 的初始化表达式；找不到、或该名字**另有赋值**时返回 undefined。
 * 只认顶层 const（选项对象按书写惯例出现在模块顶层）；解构 / 二次赋值 / 外部导入一律视为解析不出。
 */
function constObjectInitializer(sf: ts.SourceFile, name: string): ts.ObjectLiteralExpression | undefined {
  const init = staticBindingInitializer(sf, name)
  return init !== undefined && ts.isObjectLiteralExpression(init) ? init : undefined
}

/** 赋值运算符：`=` 与全部复合赋值（`||=` / `&&=` / `??=` 等）都是写入。 */
const ASSIGN_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken, ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
])

/**
 * 本文件里 `undefined` 这个标识符**是否被任何声明遮蔽**（变量 / 参数 / 解构）。
 * ⚠️ 按文件缓存（Codex PR#81 第二十七轮 P2）：整棵树遍历只做一次。原先这段遍历写在
 * `concurrentViolations` 的**每个登记调用**循环里 —— `api.test.ts` 约 12082 个节点 × 114 次登记
 * ≈ 137 万次访问，仓扫用例因此耗时 20–24s，且同步遍历不受 Vitest 超时约束。
 * 缓存键是 `SourceFile` 对象本身（WeakMap，不阻 GC；同一文件重复调用只算一次）。
 */
const UNDEFINED_SHADOWED = new WeakMap<ts.SourceFile, boolean>()
function isUndefinedShadowed(sf: ts.SourceFile): boolean {
  const cached = UNDEFINED_SHADOWED.get(sf)
  if (cached !== undefined) return cached
  let shadowed = false
  const scan = (n: ts.Node): void => {
    if (shadowed) return
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n))
      && ts.isIdentifier((n as ts.VariableDeclaration).name)
      && ((n as ts.VariableDeclaration).name as ts.Identifier).text === 'undefined') { shadowed = true; return }
    // ⚠️ **导入也能遮蔽**（Codex PR#81 第二十八轮 P2）：`import { opts as undefined } from './x'`
    // 是合法 TS，此时 `undefined` 就是那个导入对象 —— `it('x', undefined, fn)` 的"选项"其实是它。
    if (ts.isImportSpecifier(n) && n.name.text === 'undefined') { shadowed = true; return }
    if ((ts.isImportClause(n) || ts.isNamespaceImport(n) || ts.isImportEqualsDeclaration(n))
      && n.name !== undefined && n.name.text === 'undefined') { shadowed = true; return }
    ts.forEachChild(n, scan)
  }
  scan(sf)
  UNDEFINED_SHADOWED.set(sf, shadowed)
  return shadowed
}

/**
 * `concurrentViolations` 里「看不清就不放行」的四类文案的共同片段（自检把它们归为 unknown）。
 * 判据新增一种"看不见"的成因时要同步加在这里 —— 否则自检会把它错归成 `opt`（判成并发）。
 */
const COULD_NOT_SEE = ['无法静态解析', '无法静态求值', '来自访问器', '未知来源的键', '无法静态展开', '原型链带开关'] as const

/**
 * 迁移形态文件的并发仓扫（**唯一实现点**：白名单豁免、粗筛、细判都在这里）。
 * 输入是「文件清单」而不是目录 —— 自检可以直接喂合成样本，不需要往仓库里写临时文件。
 * ⚠️ 这里**不再有粗筛**（CodeRabbit PR#81 第二十六轮 minor）：早先按「文件里出现没出现
 * `concurrent` / `sequential` 字样」整份跳过，于是 `import { opts } from './x'; it('x', opts, fn)`
 * 这种文件（选项来自导入、文件里没有任何开关字样）被整份跳过，细判根本不会问它 —— 而 opts
 * 完全可能是并发的。粗筛当初要挡的误报只剩一类：**转发 helper 内部**的 `it(name, ...rest)`
 * （db.test.ts 的 `itBound`），那一类现在由细判自己静默放行（见 `concurrentViolations` 的展开
 * 实参分支），判据仍只有一个实现点。
 */
function scanEntries(entries: Array<{ rel: string; sf: ts.SourceFile }>,
  exempt: Record<string, { concurrentNames: readonly string[] }>): string[] {
  const hits: string[] = []
  for (const { rel, sf } of entries) {
    if (!isMigratedFile(sf)) continue
    const allowed = new Set(exempt[rel]?.concurrentNames ?? [])
    /**
     * 只有**测试登记**（`it` / `test`）的 `.concurrent` 修饰链才可被按名豁免（CR 第五十一轮 major）：
     * `describe.concurrent('同名标题')` 是套件级并发、选项形式的 `{ concurrent: true }` 是另一种
     * 登记形态 —— 都不是清单里那条「`it.concurrent` 的体留下尾巴」的证据。旧实现只按用例名匹配，
     * 换成套件 / 选项形态顶掉同名用例就能整条豁免，文件里的用例照样并发跑。
     */
    const exemptableForm = (why: string): boolean => {
      const prefix = '.concurrent 修饰链：'
      if (!why.startsWith(prefix)) return false
      const segs = why.slice(prefix.length).split('.')
      const base = segs[0]!
      // 只认**单条**测试登记（`it.concurrent`）；参数化（`.each` / `.for`）按同一标题展开成多条
      // 用例，不是清单里那一条证据（CR 第五十二轮 major #10）。套件级同样不可豁免。
      return REGISTRARS.has(base) && !SUITES.has(base) && segs.length === 2 && segs[1] === 'concurrent'
    }
    for (const v of concurrentViolations(sf)) {
      // 豁免只按**用例名**精确匹配一条测试登记的 `.concurrent`；其它形态与没有静态用例名的违规永不豁免
      if (v.testName !== undefined && allowed.has(v.testName) && exemptableForm(v.why)) continue
      hits.push(`${rel}:${v.line}（${v.why}）`)
    }
  }
  return hits
}

/** 文件里 `.concurrent` 登记的全部用例名（静态求不出的给占位符，供白名单过期检查逐条比对）。 */
function concurrentTestNames(sf: ts.SourceFile): string[] {
  return concurrentViolations(sf)
    .filter((v) => v.why.startsWith('.concurrent'))
    .map((v) => v.testName ?? '<静态求不出用例名>')
}

/**
 * 白名单**过期检查**（唯一实现点）：每条的 `concurrentNames` 必须与文件里 `.concurrent`
 * 登记的用例名**逐个对上**（顺序无关）—— 文件名还在、但那条用例被删 / 改名 / 新增了
 * 另一条并发用例，都算清单过期。用与 `scanEntries` 相同的违规来源，不另写扫描。
 */
function staleExemptions(entries: Array<{ rel: string; sf: ts.SourceFile }>,
  exempt: Record<string, { concurrentNames: readonly string[] }>): string[] {
  const out: string[] = []
  for (const [rel, entry] of Object.entries(exempt)) {
    const found = entries.find((e) => e.rel === rel)
    if (found === undefined) { out.push(`${rel}：不再是被扫描的迁移形态文件`); continue }
    const actual = concurrentTestNames(found.sf)
    const wanted = [...entry.concurrentNames]
    if ([...actual].sort().join('\u0000') !== wanted.sort().join('\u0000')) {
      out.push(`${rel}：豁免清单 [${wanted.join('、')}] 与实际 .concurrent 用例 [${actual.join('、')}] 不一致`)
    }
  }
  return out
}

/**
 * 并发判据（**唯一实现点**：仓库扫描与自检都调它）：返回违规说明 + 行号。
 * `.concurrent` 修饰链的违规另带 `testName`（静态能求出的注册用例名）—— 白名单按它精确豁免。
 *
 * ① `.concurrent` 修饰链：`it.concurrent(…)` / `describe.shuffle.concurrent(…)` /
 *    `suite.concurrent(…)` —— 名字链里任一段是 `concurrent`。
 * ② 选项对象 `{ concurrent: true }`：注册调用的**对象字面量实参**（含链式登记
 *    `it.each(表)('名', {…}, 体)` 的外层调用）里有该键且值为 `true`；字符串键
 *    （`'concurrent'`）与计算键（`['concurrent']`）同属。
 * 表格式实参与执行体里的同名属性是数据，不判（Vitest 不读它们；AST 天然区分）。
 */
function concurrentViolations(sf: ts.SourceFile): Array<{ line: number; why: string; testName?: string }> {
  const out: Array<{ line: number; why: string; testName?: string }> = []
  /**
   * 去重键是**外层登记调用节点**，不是行号（CR 第四十四轮 major）：`it.concurrent.each(表)(名, 体)`
   * 的两层调用落在同一处、应只报一次；而**同一行里的两条独立登记**（`it.concurrent('J', …);
   * it('N', { concurrent: true }, …)`）是两件事，按行去重会吞掉第二条 —— 若第一条恰好被白名单
   * 豁免，第二条既不报违规、也不进过期检查（后者只数 `.concurrent` 那条）。
   */
  const seen = new Set<ts.Node>()
  /**
   * 命名导入别名 → 注册函数基名（CR 第四十五轮 major）：`import { it as check } from 'vitest'`
   * 之后 `check('x', { concurrent: true }, fn)` 是**真登记**，而旧判据只看链首名字是否为
   * `it`/`test`/… → 整条被当成无关调用。只认**从 vitest 导入**的名字（本地同名函数不是登记），
   * 且只映射到注册表里的基名（`import { expect as e }` 之类不影响）。
   */
  const registrarAlias = new Map<string, string>()
 /**
 * ⚠️ **本地别名同样保留修饰链**（CR第六十七轮 major）：`const check = it.concurrent`之后
 * `check(名,体)`在运行时就是 `it.concurrent` ——只认注册器本身的修饰链时整条被当成无关
 *调用，并发登记从守卫眼前消失。只记**静态可证明是注册器 + concurrent修饰**的别名；
 *值走普通别名表会把修饰链抹掉（那才是错的方向）。
 */
 const concurrentLocals = new Map<string, string>()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || st.importClause?.namedBindings === undefined) continue
    const from = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : ''
    if (from !== 'vitest') continue
    const nb = st.importClause.namedBindings
    if (!ts.isNamedImports(nb)) continue
    for (const el of nb.elements) {
      const imported = (el.propertyName ?? el.name).text
      if (!REGISTRARS.has(imported)) continue
      registrarAlias.set(el.name.text, imported)
    }
  }
  /**
   * vitest 的**命名空间导入**（CR 第五十三轮 major #5）：`import * as vt from 'vitest'` 之后
   * `vt.it.concurrent(…)` / `vt.describe('x', {concurrent:true}, …)` 都是真登记。链首是这些名字时
   * 先剥掉那一段，与命名导入别名同一处归一。只认从 `vitest` 导入的命名空间。
   */
  const vitestNamespaces = new Set<string>()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || st.importClause?.namedBindings === undefined) continue
    const from = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : ''
    if (from !== 'vitest') continue
    const nb = st.importClause.namedBindings
    if (ts.isNamespaceImport(nb)) vitestNamespaces.add(nb.name.text)
  }
  /**
   * ⚠️ **本地别名同样是登记**（CR 第六十四轮 major）：`const check = it; check(名, {…}, 体)`
   * 在运行时就是 `it`。只认导入别名时整条被当成无关调用，选项里的并发开关被静默放行。
   * 与作用域判据同一口径：只认**顶层唯一**的 `const X = <注册器名>`，传递闭包展开。
   * 边界：若 `it` 本身被本地同名函数遮蔽，这里仍按注册器处理 —— 更保守（只会多报）。
   */
  for (let changed = true; changed;) {
    changed = false
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || registrarAlias.has(d.name.text) || concurrentLocals.has(d.name.text) || d.initializer === undefined) continue
        const init = unwrap(d.initializer)
        if (ts.isIdentifier(init)) {
         //传递：`const c2 = check`（check是 it.concurrent的别名）同样是并发登记。
         const viaConc = concurrentLocals.get(init.text)
         if (viaConc !== undefined) { concurrentLocals.set(d.name.text, viaConc); changed = true; continue }
         const base = registrarAlias.get(init.text) ?? (REGISTRARS.has(init.text) ? init.text : undefined)
         if (base !== undefined) { registrarAlias.set(d.name.text, base); changed = true }
         continue
        }
        if (!ts.isPropertyAccessExpression(init)) continue
        //值链（只收标识符段）：`it.concurrent` / `vt.it.concurrent` / `check.concurrent`。
        const segs: string[] = []
        let e: ts.Expression = init
        while (ts.isPropertyAccessExpression(e)) { segs.unshift(e.name.text); e = unwrap(e.expression) }
        if (!ts.isIdentifier(e)) continue
        segs.unshift(e.text)
        if (segs.length <2) continue
        const rest = vitestNamespaces.has(segs[0]!) ? segs.slice(1) : segs
        if (rest.length <2 || rest[rest.length -1]!.toLowerCase() !== 'concurrent') continue
        const concBase = registrarAlias.get(rest[0]!) ?? (REGISTRARS.has(rest[0]!) ? rest[0]! : undefined)
        if (concBase !== undefined) { concurrentLocals.set(d.name.text, concBase); changed = true }
      }
    }
  }
  /** 链首名字 → 注册函数基名（原名或经 vitest 命名导入的别名）。 */
  const registrarBase = (name: string): string => registrarAlias.get(name) ?? name
  /**
   * `.concurrent` 在哪一层调用上，注册实参就未必在同一层：`it.concurrent(名, 体)` 在自身，
   * 而链式登记 `it.concurrent.each(表)(名, 体)` 的用例名在外层调用的实参 0 —— 沿「被调用的
   * 表达式」往上爬到最外层，取它的实参 0。静态字符串才算名字（求不出就不豁免）。
   */
  const registeredName = (call: ts.CallExpression): string | undefined => {
    let e: ts.Node = call
    for (;;) {
      const p = e.parent
      if (p === undefined) break
      if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
        || ts.isSatisfiesExpression(p) || ts.isTypeAssertionExpression(p)) { e = p; continue }
      if (ts.isCallExpression(p) && p.expression === e) { e = p; continue }
      break
    }
    const top = e as ts.CallExpression
    if (!ts.isCallExpression(top)) return undefined
    const first = top.arguments[0]
    return first === undefined ? undefined : staticKey(first)
  }
  /**
   * 链式登记的最外层调用（与 `registeredName` 同一条爬升规则）：去重按它的**节点身份**。
   * 表格层 `it.each([...])` 与登记层 `it.each([...])(名, 体)` 共享最外层节点，因此只报一次；
   * 同一行里的另一条登记是另一个最外层节点，照常报。
   */
  const outermostRegistration = (call: ts.CallExpression): ts.Node => {
    let e: ts.Node = call
    for (;;) {
      const p = e.parent
      if (p === undefined) break
      if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
        || ts.isSatisfiesExpression(p) || ts.isTypeAssertionExpression(p)) { e = p; continue }
      if (ts.isCallExpression(p) && p.expression === e) { e = p; continue }
      break
    }
    return e
  }
  /**
   * `name` 在**使用点**是否是最近的参数绑定（CR 第六十六轮 major）：`function run(body) {
   * it('x', body) }` 里 body 的运行时值是调用方给的（可能是 `{concurrent:true}`），整份
   * 文件里的同名函数声明 / 常量只是**另一个**绑定 —— 把它当执行体就会跳过选项判据。
   * 最近的参数绑定说话：判「不是可确认的执行体」，交给未知分支响亮报告。
   */
  const boundAsParameter = (at: ts.Node, name: string): boolean => {
    let n: ts.Node | undefined = at.parent
    while (n !== undefined) {
      if (ts.isFunctionLike(n)
        && (n as ts.SignatureDeclaration).parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)) return true
      n = n.parent
    }
    return false
  }
  const isFn = (e: ts.Expression, at: ts.Node): boolean => {
    const u = unwrap(e)
    return ts.isArrowFunction(u) || ts.isFunctionExpression(u)
      || (ts.isIdentifier(u) && !boundAsParameter(at, u.text) && functionBinding(sf, u.text))
  }
  /** 选项对象的形状，或"求不出"的成因（报违规时的文案要用）。 */
  type Resolved =
    | { kind: 'obj'; node: ts.ObjectLiteralExpression }
    | { kind: 'ident'; node: ts.Identifier }
    | { kind: 'dynamic'; text: string }
  const resolveOptions = (a: ts.Expression): Resolved => {
    const u = unwrap(a)
    if (ts.isObjectLiteralExpression(u)) return { kind: 'obj', node: u }
    if (ts.isIdentifier(u)) {
      // ⚠️ 选项位可以是**标识符**（`const options = { concurrent: true }; it('x', options, fn)`）：
      // Vitest 2.1.9 照常按它登记并发（CodeRabbit PR#81 第二十四轮 minor，探针确认）。
      // 先在本文件里静态解析 `const 名 = <对象字面量>`；解析不出（外部导入 / 被写过）就
      // **不许放行** —— 与未知展开同一个判据。
      const init = constObjectInitializer(sf, u.text)
      return init === undefined ? { kind: 'ident', node: u } : { kind: 'obj', node: init }
    }
    // 调用返回值 / 条件表达式 / 变量引用 … 静态求不出 —— 同样**不许放行**
    // （Codex PR#81 第二十五轮 P2，探针复现：`it('x', getOptions(), fn)` 与三元表达式旧判据直接跳过）。
    return { kind: 'dynamic', text: a.getText(sf) }
  }
  for (const call of collectCalls(sf)) {
    const c = callChain(call)
    if (c === undefined) continue
    // 命名空间前缀先剥掉：`vt.it.concurrent` 的链按 `it.concurrent` 判（报文也按归一后的链）
    const chain = c.chain.length >= 2 && vitestNamespaces.has(c.chain[0]!) ? c.chain.slice(1) : c.chain
    const base = registrarBase(chain[0]!)
    // 链式登记的两层调用（表格层 / 登记层）落在同一行，同一处违规只报一次
    if (seen.has(outermostRegistration(call))) continue
    // ⚠️ **经本地别名登记的并发链**（CR第六十七轮 major）：`const check = it.concurrent;
    // check(名,体)` / `check.each(表)(名,体)`都是并发登记，链首已不是注册器名。
    const concBase = concurrentLocals.get(chain[0]!)
    if (concBase !== undefined) {
     out.push({ line: lineOf(sf, call), why: `.concurrent 修饰链：${chain.join('.')}`, testName: registeredName(call) })
     seen.add(outermostRegistration(call))
     continue
    }
    if (REGISTRARS.has(base)) {
      const isAlias = chain.includes('concurrent')
        || chain.some((seg) => seg.toLowerCase() === 'concurrent')
      if (isAlias) {
        out.push({ line: lineOf(sf, call), why: `.concurrent 修饰链：${chain.join('.')}`, testName: registeredName(call) })
        seen.add(outermostRegistration(call))
        continue
      }
      // ⚠️ 只有**选项位**才判：`it.skipIf(x)` / `it.each(cases)` 的实参是条件与表格，
      // 不是选项（2026-11-17 实测：不加这一层，auth.test 的 `posixOnly`、config-insecure 的
      // `cases` 全被误报）。选项位**两种重载**都合法（`@vitest/runner` 的 `parseArguments`）：
      // `it(名, 选项, 体)` 与 `it(名, 体, 选项)` —— 按「谁是函数」区分，而不是固定第 2 个
      // （Codex PR#81 第二十四轮 P2：只认第 2 个时 `it('x', () => {}, { concurrent: true })`
      // 漏判，`it('x', body)` 的具名执行体又被误报为未知选项）。
      // ⚠️ 标识符**不是**自证：`optI1` 既可能是 `const optI1 = {…}`（选项）也可能是具名执行体
      // （`it('x', body)`）。判据：能解析成本文件顶层对象字面量 / 函数字面量的 → 按各自语义；
      // 否则按位置 —— `parseArguments` 只在**第 2 个**实参是函数时把第 3 个当选项，否则第 2 个
      // 就是选项。
      // ⚠️ **登记调用本身也可以经 `.call` / `.apply`**（Codex PR#81 第二十五轮 P2，探针复现：
      // `it.call(null, 名, 选项, 体)` / `it.apply(null, [名, 选项, 体])` 是有效登记，Vitest 照常
      // 按选项登记并发）：先把实参还原成登记形态再定位选项与执行体。
      let args: readonly ts.Expression[] = call.arguments
      // ⚠️ **实参经展开**（`it('x', ...[{ concurrent: true }, fn] as const)`）：先做一层静态展开，
      // 展开后的实参表再交给下面的 call/apply 归一化 —— 反过来（先用原始 `call.arguments` 剥
      // thisArg）会把展开结果整个丢掉：`it.call(...[null, 名, {…}, 体] as const)` 的选项在展开里，
      // 归一化读原始实参只能得到一个 SpreadElement。
      // 展开规则：
      //   · 字面量数组 / `as const` 元组 / 本文件里静态绑定的标识符（经 `staticBindingInitializer`）→ 递归展开；
      //   · **rest 参数名**（`...rest`）→ 转发边界：它是列表的结尾，rest 之前的显式实参位置固定、
      //     照常判；rest 之后还有显式实参 → 位置不可静态确定；
      //   · 其余（变量、函数调用、`[...rest]` 后再接东西）→ 整条实参表按「看不清」报，不许静默放行。
      /**
       * 名字是不是**当前调用所在作用域里**的 rest 参数（CR 第四十七轮 major）：
       * 旧实现收「文件里任意函数声明过 `...rest`」，于是模块级 `const rest = [{ concurrent: true }, fn]`
       * 配一个无关函数里的 `...rest` 就能让整条登记被当成转发边界放行。判据：从调用节点往上走，
       * 遇到函数 → 它的参数里有同名 rest 才算；到文件顶层都没有 → 不是 rest。
       */
      const isRestParamInScope = (name: string): boolean => {
        // ⚠️ **更近的局部绑定会遮蔽外层的 rest 参数**（Codex 第五十轮 P2）：
        // `function f(...args) { { const args = [{ concurrent: true }, fn]; it('x', ...args) } }`
        // 里展开的是**那个数组**，不是转发边界。旧实现沿着祖先链一路找到外层 `...args` 就放行。
        // 判据：从调用往上走，**先**撞到同名绑定的那一层说了算 —— 同名参数（非 rest）或
        // 所在块里的同名声明都算遮蔽；一路走到顶层都没撞到同名绑定，才算外层的 rest 参数。
        let n: ts.Node | undefined = call.parent
        while (n !== undefined) {
          if (ts.isFunctionLike(n)) {
            // ⚠️ **绑定模式参数同样遮蔽**（CR 第五十一轮 major）：`function inner({ args })` 里的
            // `args` 是内层参数（解构出来的值），展开的是它而不是外层的 `...args` —— 只认
            // Identifier 参数名时整条跳过，判据继续上溯并当成转发边界放行。
            const binds = (b: ts.BindingName): boolean => ts.isIdentifier(b)
              ? b.text === name
              : b.elements.some((e) => !ts.isOmittedExpression(e) && binds(e.name))
            const same = (n as ts.SignatureDeclaration).parameters.filter((p) => binds(p.name))
            // 同名参数存在：rest 就是边界，普通参数就不是（也不许再往上看外层同名 rest）
            if (same.length > 0) return same.some((p) => p.dotDotDotToken !== undefined)
          }
          // 块级 / 文件级语句表里同名声明（只收 `const` / `let` / `var` / 函数 / 类；
          // 解构（`const { args } = …`）同样遮蔽，但那份保守侧已在 `staticBindingInitializer` 里，
          // 这里只判标识符名字 —— 漏掉解构只会让判据更保守，不会放行）
          const declares = (st: ts.Statement): boolean => {
            // ⚠️ 语句层看到的是 `VariableStatement`，声明本身在 `declarationList` 里 —— 只看
            // `VariableDeclaration` 会漏掉全部 `const` / `let` / `var`（第一版就漏了，样本仍绿）。
            if (ts.isVariableStatement(st)) {
              // ⚠️ **绑定模式里的同名绑定同样遮蔽**（CR 第五十轮 major）：
              // `const { args } = { args: [...] }` / `const [args] = [...]` 声明的 `args`
              // 就是接下来展开的那个值；只认 Identifier 名字时整条跳过，判据继续上溯到外层
              // `...args` 并当成转发边界放行 —— 真正登记的并发选项因此被静默丢掉。
              const binds = (b: ts.BindingName): boolean => ts.isIdentifier(b)
                ? b.text === name
                : b.elements.some((e) => !ts.isOmittedExpression(e) && binds(e.name))
              return st.declarationList.declarations.some((d) => d.name !== undefined && binds(d.name))
            }
            if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st))
              && st.name !== undefined && st.name.text === name) return true
            return false
          }
          if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isModuleBlock(n)) {
            // 只看这一层的**直接**声明（嵌套块的声明由它自己那层判）。
            // ⚠️ `switch` 的 `case` 块没有 `statements`（只有 `clauses`）—— 不把 CaseBlock 收进
            // 上一条判断，否则 `(n as ts.Block).statements` 是 undefined、`.some` 直接抛。
            if ((n as ts.Block | ts.SourceFile | ts.ModuleBlock).statements.some(declares)) return false
          }
          // ⚠️ **`switch` 的 `case` / `default` 子句同样是一层作用域**（CR 第六十三轮 major）：
          // CaseBlock 只有 `clauses`，只查 Block 时整层被跳过 —— `case 1: const args = [...]`
          // 的声明看不见，判据一路溯到外层同名 `...args` 并当成转发边界放行。
          if (ts.isCaseBlock(n) && n.clauses.some((cl) => cl.statements.some(declares))) return false
          // ⚠️ **循环初始化里的声明同样遮蔽**（CR 第六十一轮 major）：`for (const args of …)` /
          // `for (let args = …)` 的 `args` 是循环变量（每次迭代换个值），不是转发边界；
          // 只查函数参数与块级语句表时整条循环初始化被跳过，一路找到外层同名 rest 就放行。
          // （`for (x of …)` 的左侧也可以是已有标识符 —— 那同样是绑定/赋值目标，按遮蔽处理。）
          if (ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isForStatement(n)) {
            const bindsLoop = (b: ts.BindingName): boolean => ts.isIdentifier(b)
              ? b.text === name
              : b.elements.some((e) => !ts.isOmittedExpression(e) && bindsLoop(e.name))
            const init = n.initializer
            const declared = init !== undefined && (ts.isVariableDeclarationList(init)
              ? init.declarations.some((d) => bindsLoop(d.name))
              : ts.isIdentifier(init) && init.text === name)
            if (declared) return false
          }
          // ⚠️ catch 的**解构绑定**同样遮蔽（Codex 第五轮 P2）：`catch ({ args })` 里的 args 是
          // catch 绑定的值，展开的是它而不是外层的 `...args`。
          if (ts.isCatchClause(n) && n.variableDeclaration !== undefined) {
            const binds2 = (b: ts.BindingName): boolean => ts.isIdentifier(b)
              ? b.text === name
              : b.elements.some((e) => !ts.isOmittedExpression(e) && binds2(e.name))
            if (binds2(n.variableDeclaration.name)) return false
          }
          n = n.parent
        }
        return false
      }
      /** 列表的静态展开；`openTail` 表示结尾是 rest 展开（后面还可能再有实参）。求不出 → undefined。 */
      const expandList = (list: readonly ts.Expression[]): { args: ts.Expression[]; openTail: boolean } | undefined => {
        const flat: ts.Expression[] = []
        let openTail = false
        for (const el of list) {
          // rest 展开之后再出现的任何元素（显式实参或又一次展开）位置都不可静态确定
          if (openTail || ts.isOmittedExpression(el)) return undefined
          if (!ts.isSpreadElement(el)) { flat.push(el); continue }
          const src = unwrap(el.expression)
          if (ts.isIdentifier(src) && isRestParamInScope(src.text)) { openTail = true; continue }
          const arr = ts.isIdentifier(src)
            ? (() => { const init = staticBindingInitializer(sf, src.text); return init === undefined ? undefined : unwrap(init) })()
            : src
          if (arr === undefined || !ts.isArrayLiteralExpression(arr)) return undefined
          const inner = expandList(arr.elements)
          if (inner === undefined) return undefined
          flat.push(...inner.args)
          openTail = inner.openTail
        }
        return { args: flat, openTail }
      }
      const expanded = expandList(call.arguments)
      if (expanded === undefined) {
        out.push({ line: lineOf(sf, call), why: `实参里有无法静态展开的 spread，选项位置不可静态确定` })
        seen.add(outermostRegistration(call))
        continue
      }
      args = expanded.args
      const lastSeg = chain[chain.length - 1]
      if (chain.length > 1 && (lastSeg === 'call' || lastSeg === 'apply')) {
        // ⚠️ `Function.prototype.apply(thisArg, argsArray)` 的**第一个实参是 thisArg** —— 之前这里
        // 把 `call.arguments[0]`（thisArg，实测是 `null`）当成实参数组，`it.apply(null, [...])`
        // 直接被判成「实参数组无法静态解析」（Codex PR#81 第二十五轮 P2 的修复本身没生效，
        // 直到有自检样本才暴露）。数组是**第二个**实参。
        // ⚠️ 本段读的是**展开之后**的 `args`（见上）—— 用原始实参会丢掉 `it.call(...[…])` 的展开。
        const arg0 = args[0]
        if (lastSeg === 'call') args = args.slice(1)
        else {
          const target = args[1] === undefined ? undefined : unwrap(args[1])
          if (target !== undefined && ts.isArrayLiteralExpression(target)) {
            // 数组里的展开与实参表的展开同一规则（rest 结尾 = 边界，rest 之后还有元素 = 看不清）
            const inner = expandList(target.elements)
            if (inner === undefined) {
              out.push({ line: lineOf(sf, call), why: `.apply 的实参数组含无法静态展开的 spread 或空位，无法确定选项位置` })
              seen.add(outermostRegistration(call))
              continue
            }
            args = inner.args
          } else {
            out.push({ line: lineOf(sf, call), why: `.apply 的实参数组是表达式 ${arg0 === undefined ? '（缺省）' : call.getText(sf)}，无法静态解析` })
            seen.add(outermostRegistration(call))
            continue
          }
        }
      }
      // ⚠️ **数字实参是超时、不是选项**（CodeRabbit PR#81 第二十五轮 minor，探针复现：
      // `it('slow', async () => {}, 40_000)` 被报成「选项位是表达式 40_000 无法静态求值」，
      // 只要文件里别处出现一个 `concurrent` 就让合法用例变红）。依据 `@vitest/runner` 2.1.9 的
      // `parseArguments`：`number` → `{ timeout: n }`；对象 → 选项；函数 → 执行体。
      const isNumericLiteral = (u: ts.Expression): boolean =>
        u.kind === ts.SyntaxKind.NumericLiteral
        || (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.MinusToken
          && u.operand.kind === ts.SyntaxKind.NumericLiteral)
      // ⚠️ 本文件里能静态解析成数字的**常量**也是超时（Codex PR#81 第二十七轮 P2，Vitest 照常登记
      // 串行）：`const TEST_TIMEOUT = 40000; it('x', fn, TEST_TIMEOUT)` 原先被当成「选项位是标识符
      // TEST_TIMEOUT，无法静态解析」，合法用例被判红。解析复用 `staticBindingInitializer`
      // （被写过 / 同名重复声明 → 解析不出 → 仍按原规则报「看不清」，保守侧不变）。
      const isNumberArg = (e: ts.Expression): boolean => {
        const u = unwrap(e)
        if (isNumericLiteral(u)) return true
        if (!ts.isIdentifier(u)) return false
        const init = staticBindingInitializer(sf, u.text)
        return init !== undefined && isNumericLiteral(unwrap(init))
      }
      // ⚠️ `undefined` 是**显式的空选项**（CodeRabbit PR#81 第二十六轮 minor，探针核对
      // `@vitest/runner` 2.1.9 的 `parseArguments`：该实参不落入 object/number 分支 → `options`
      // 保持 `{}`，执行体仍是那个函数）。因此它与数字超时一样**不占**选项位：
      // `it('x', undefined, fn)` 是合法的串行登记，不该被报「选项位是表达式 undefined 无法静态求值」。
      // 边界：标识符 `undefined` 只在文件里**没有同名声明**时才算它（`function f(undefined) {…}`
      // 能让它变成别的值）。`void 0` 的值恒为 `undefined`（与操作数无关），一并认。
      const undefinedShadowed = isUndefinedShadowed(sf)
      const isUndefinedArg = (e: ts.Expression): boolean => {
        const u = unwrap(e)
        if (u.kind === ts.SyntaxKind.UndefinedKeyword) return true
        // `void 0` 恒为 undefined（VoidExpression 的值就是 undefined，与操作数无关）
        if (ts.isVoidExpression(u)) return true
        return ts.isIdentifier(u) && u.text === 'undefined' && !undefinedShadowed
      }
      // ⚠️ **转发 helper**：`it(name, ...rest)`（db.test.ts 的 `itBound` 内部形态）的选项位
      // 由**调用方**决定，静态看不见。原粗筛就是为挡它的误报而存在，副作用是把「选项来自导入」
      // 的文件整份跳过（第二十六轮 minor）。现在只在这一处静默放行，并把边界如实记在这里：
      // helper 的调用方若真的传了 `concurrent: true`，本守卫看不出来 —— 那是跨函数数据流，
      // 超出这份单文件静态判据，需 reviewer 看 helper 的调用点。
      // ⚠️ 上面的 `expandList` 已把 rest 展开从 `args` 里摘掉（`openTail`）；rest **之前**的显式
      // 实参位置固定，照常往下判 —— `it('x', { concurrent: true }, ...rest)` 的显式并发不能被放行。
      // ⚠️ 曾在这里加过一个 `fnInArray`（「数组字面量里含函数就算执行体位」）—— 它从未生效：
      // 变异删掉后全部自检仍绿（死代码）。`.apply` 的实参数组由上面的分支整体还原成 `args`，
      // 执行体本来就落在 `rest` 里、由 `isFn` / `thirdResolvesToObject` 认，不需要这层。
      const scanArgs = args
      // ⚠️ 超时实参**按原始位置**识别之后才剔除（Codex PR#81 第二十九轮 P2）：`it('slow', handler, 40_000)`
      // 里执行体来自导入、静态求不出 `isFn` —— 先剔除数字才不会把 `handler` 当成选项。
      const rest = scanArgs.slice(1).filter((e) => !isNumberArg(unwrap(e)) && !isUndefinedArg(e))
      // ⚠️ **第三实参是对象时它就是选项**（Codex PR#81 第二十七轮 P2，`parseArguments` 2.1.9：
      // `typeof optionsOrTest === 'object'` 分支先判，`it(名, 执行体, {…})` 的选项取第三位）。
      // 原先按 `isFn(rest[0])` 定位，执行体来自 import（`isFn` 为假）时把 handler 当成选项，
      // 合法串行用例被报「选项对象是标识符 handler，无法静态解析」。
      // 只认**对象字面量**：标识符 / 调用的第三实参仍需静态求值，落到下面 `resolveOptions` 处理。
      // ⚠️ 第三实参是**能静态解析成对象**的常量时同样是选项（CodeRabbit PR#81 第二十八轮 minor，
      // `const opts = {…}; it('x', handler, opts)` —— `parseArguments` 看的是**运行时类型**）。
      const thirdResolvesToObject = rest.length >= 2
        && (ts.isObjectLiteralExpression(unwrap(rest[1]!))
          || (ts.isIdentifier(unwrap(rest[1]!)) && constObjectInitializer(sf, (unwrap(rest[1]!) as ts.Identifier).text) !== undefined))
      // ⚠️ `it(名, 执行体, 超时)`（Codex PR#81 第二十九轮 P2）：原始**最后一个实参是数字**时，
      // 前面的那个实参就是执行体 —— 它即使来自导入（`isFn` 求不出）也**不是**选项。
      const lastIsNumber = args.length >= 3 && isNumberArg(unwrap(args[args.length - 1]!))
      const optionArgs = thirdResolvesToObject
        ? [rest[1]!]
        : lastIsNumber && rest.length === 1 ? []
          : rest.length > 0 && isFn(rest[0]!, call) ? rest.slice(1) : rest.slice(0, 1)
      for (const a of optionArgs) {
        const r = resolveOptions(a)
        if (r.kind !== 'obj') {
          out.push({
            line: lineOf(sf, call),
            why: r.kind === 'ident'
              ? `选项对象是标识符 ${r.node.text}，无法静态解析`
              : `选项位是表达式 ${r.text}，无法静态求值`,
          })
          seen.add(outermostRegistration(call))
          continue
        }
        const u = r.node
        const { props, mayHaveUnknown, accessorKeys, proto } = objectPropsWithUnknown(u)
        // ⚠️ **非计算 `__proto__: v` 设的是原型**，Vitest 2.1.9 的套件在合并选项**之前**直接读
        // `options.concurrent` / `options.sequential`（`createSuiteCollector`：
        // `isConcurrentSpecified = options.concurrent || this.concurrent || options.sequential === false`，
        // `isSequentialSpecified = options.sequential || this.sequential || options.concurrent === false`，
        // 最后 `options.concurrent = isConcurrent && !isSequential`），原型链上的开关因此生效
        // （探针实测：`describe('d', { __proto__: { concurrent: true } }, () => {})` 里的用例是并发的）。
        // `it` 的选项经 `Object.assign` 复制自有键后读属性，原型不影响 —— 只判套件。
        // 判定按**运行时那几行**的三态语义：C / S 为合并后读到的值（自有键含访问器盖过原型），
        // 三态 = true / false / 求不出。由那几行化简：C === false 或 S === true → 串行；
        // C === true 或 S === false → 并发；否则按「看不清」报（不许放行）。
        if (SUITES.has(base) && (proto.unresolved || proto.own.has('concurrent') || proto.own.has('sequential'))) {
          const tri = (key: string): boolean | undefined => {
            const own = props.get(key)
            if (own !== undefined) return boolLiteralValue(sf, own)
            // 原型来源求不出 → 它可能带任何键；accessorKeys 里的自有访问器 → 值运行时才知道
            if (proto.unresolved || accessorKeys.has(key)) return undefined
            const protoExpr = proto.own.get(key)
            return protoExpr === undefined ? undefined : boolLiteralValue(sf, protoExpr)
          }
          const C = tri('concurrent')
          const S = tri('sequential')
          if (C === false || S === true) {
            // 确定串行（含 `concurrent: false` 与 `sequential: true` 的任意组合）。
            // ⚠️ **必须在这里收口**（Codex 第七轮 P2）：合并后已确定串行时，后面按自有属性
            // 判 `{ __proto__: { sequential: true }, concurrent: true }` 会把合法的串行套件
            // 报成并发（Vitest 实测该组合串行）。原实现想「再走一遍自有键判据」，与合并语义打架。
            // ⚠️ **但未知自有键可能覆盖继承来的声明**（CR 第五十九轮 major）：`{ __proto__:
            // { sequential: true }, ...opts }` 而 opts 里有 `sequential: false` 时 Vitest 实际
            // 按并发跑 —— 继承来的真值不能当成确定串行。
            if (mayHaveUnknown) {
              out.push({ line: lineOf(sf, call), why: '套件选项的原型链带开关，但存在可能覆盖它的未知自有键，无法静态确定' })
              seen.add(outermostRegistration(call))
              continue
            }
            seen.add(outermostRegistration(call))
            continue
          } else if (C === true || S === false) {
            out.push({ line: lineOf(sf, call), why: '选项对象 concurrent 为真（原型链）' })
            seen.add(outermostRegistration(call))
            continue
          } else {
            out.push({ line: lineOf(sf, call), why: '套件选项的原型链带开关，无法静态确定' })
            seen.add(outermostRegistration(call))
            continue
          }
        }
        // ⚠️ 选项值同样要静态求：`{ concurrent: enabled }`（`const enabled = true`）与
        // `{ concurrent: 1 > 0 }` 在 Vitest 里都是真值 → 并发（Codex PR#81 第二十五轮 P2，
        // 探针复现：旧判据只认字面量 `true`，标识符/表达式被当成"没开"）。
        // 三态：`'on'` 为真、`'no'` 为假、`'unknown'` 静态求不出（**不许放行**）。
        // ⚠️ 不用布尔 + undefined 两态：那会把「求不出」和「为假」混成一个判据 ——
        // `{ concurrent: cond }` 会被当成串行放行。
        // ⚠️ **三态求值保持内联**：2026-11-17 实测，把它封装成本函数内的箭头函数再调用时，
        // 调用方拿到的是错值（`'no'` 一路），`if (seq === 'on')` 两者都不成立 —— 分支静默
        // 失效；同一个箭头函数单独调用却返回正确值（差异只在调用点形状，根因未查明）。
        // 内联后分支恢复。换实现时请保持内联，并跑 `套件计算键 + 括号` 那条自检。
        // 三态求值：`true` 为真、`false` 为假、`undefined` 求不出（**不许放行**）。
        // ⚠️ 必须把「求不出」和「为假」分开 —— 两态会把 `{ concurrent: cond }` 当串行放行。
        const concVal = props.get('concurrent')
        // ⚠️ **套件上同时写 `concurrent: true` 与 `sequential: true` 时 Vitest 解析为串行**
        // （Codex 第五十轮 P2；`createSuite` 的两段：`isConcurrent && !isSequential`）。
        // 旧判据先报 concurrent:true，把合法串行套件判红 —— 冲突时让 sequential 先说话。
        const seqOverridesConcurrent = SUITES.has(base) && props.get('sequential') !== undefined
          && boolLiteralValue(sf, props.get('sequential')!) === true && !accessorKeys.has('sequential')
        if (!seqOverridesConcurrent && props.get('concurrent') !== undefined
          && boolLiteralValue(sf, props.get('concurrent')!) === true) {
          out.push({ line: lineOf(sf, call), why: '选项对象 concurrent 为真' })
          seen.add(outermostRegistration(call))
          continue
        }
        if (props.get('concurrent') !== undefined && boolLiteralValue(sf, props.get('concurrent')!) === undefined) {
          out.push({ line: lineOf(sf, call), why: `选项对象的 concurrent 值 ${concVal!.getText(sf)} 无法静态求值` })
          seen.add(outermostRegistration(call))
          continue
        }
        // `describe`/`suite` 上的 `sequential: false` 与 `concurrent: true` 等价
        // ⚠️ 但**显式 `concurrent: false` 压过它**（Codex 第五轮 P2，runner 源码与探针实测：
        // `isSequentialSpecified` 含 `options.concurrent === false` → `isConcurrent && !isSequential`
        // 为假）。旧判据见 sequential:false 就报并发 —— 合法串行套件被判红。
        const concExplicitFalse = SUITES.has(base) && !accessorKeys.has('concurrent')
          && props.get('concurrent') !== undefined
          && boolLiteralValue(sf, props.get('concurrent')!) === false
        const seqVal = SUITES.has(base) && !concExplicitFalse ? props.get('sequential') : undefined
        // 访问器声明的键：值是读的时候才求得的，`props.get` 是 undefined —— 不能当成「没写」
        const seqGet = accessorKeys.has('sequential')
        if (!concExplicitFalse && !seqGet && seqVal !== undefined && boolLiteralValue(sf, seqVal) === false) {
          out.push({ line: lineOf(sf, call), why: '套件选项 sequential 为假' })
          seen.add(outermostRegistration(call))
          continue
        }
        if (!concExplicitFalse && SUITES.has(base)
          && (seqGet || (seqVal !== undefined && boolLiteralValue(sf, seqVal) === undefined))) {
          out.push({ line: lineOf(sf, call), why: `套件选项的 sequential 值 ${seqVal === undefined ? '访问器' : seqVal.getText(sf)} 无法静态求值` })
          seen.add(outermostRegistration(call))
          continue
        }
        // ⚠️ 未知来源的键（`{ ...opts }` / `{ [key]: … }`）让「没声明并发」变得**看不出来** ——
        // 只看 `props.get` 会把「可能开了并发」当成「确定没开」（CodeRabbit PR#81 第二十三轮）。
        // 判据是静态守卫：**看不见就不许放行**，除非同一个对象里显式声明了串行（`concurrent: false`）。
        // getter 的 `concurrent` 值是**读的时候才知道**（`{ get concurrent() { return true } }`）——
        // Vitest 会读它并登记并发，`props.get` 拿到 `undefined` —— 上面的三态求值拿到 `undefined`
        // 会把它当 `'off'`，所以这里单独拦（Codex PR#81 第二十四轮 P2）。
        if (accessorKeys.has('concurrent')) {
          out.push({ line: lineOf(sf, call), why: '选项对象的 concurrent 来自访问器，值在运行时才知道' })
          seen.add(outermostRegistration(call))
          continue
        }
        const concW = props.get('concurrent')
        const explicitOff = concW !== undefined && boolLiteralValue(sf, concW) === false
        // 显式串行：套件上写 `sequential: true` 就是「串行」的明确声明（`false` 反而是并发，
        // 前面已报）。Codex PR#81 第二十五轮 P2：这里曾比较 `false`，于是
        // `{ ...opts, sequential: true }` 的收口永远不生效。
        const suiteExplicitSeq = seqVal !== undefined && boolLiteralValue(sf, seqVal) === true
        if (mayHaveUnknown && !explicitOff && !suiteExplicitSeq) {
          out.push({ line: lineOf(sf, call), why: '选项对象含未知来源的键（展开 / 动态键），无法确认未开启并发' })
          seen.add(outermostRegistration(call))
        }
      }
    }
  }
  return out
}

/**
 * hook 里排调度的判据（**唯一实现点**）：hook 调用的实参子树里任何**对调度原语名**的
 * 调用都算。字符串 / 正则 / 注释里的同名文本在 AST 里不是调用，天然不算；模板插值
 * （`${f(setTimeout(…))}`）与嵌套模板里的真调用算。
 * 边界（如实记录）：反射（`globalThis['set' + 'Timeout'](…)`）与 hook 转调的 helper
 * 内部排调度，静态看不出来 —— 后者要靠 reviewer 看 helper 的语义。
 */
function hookSchedulingViolations(sf: ts.SourceFile): Array<{ line: number; why: string }> {
  const out: Array<{ line: number; why: string }> = []
  // hook 登记本身也可以是 `beforeEach.call(null, …)` / `.apply(…)`（Codex PR#81 第二十四轮 P2）：
  // 剥掉末段 `call`/`apply` 后再认 hook 名，否则整棵回调都不被扫描。
  /** `bind` 形态是否**真的被调用**：调用节点的被调方是 `X.bind(...)` 的结果（`Call(Call(Prop(X,'bind'),…),…)`）。 */
  const bindResultInvoked = (call: ts.CallExpression): boolean => {
    // ⚠️ `.bind(...).call(...)` / `.apply(...)`：绑定**结果**经 call/apply 被调用，同样是登记
    // （Codex PR#81 第三十二轮 P2，Node 实测照常登记）。先剥本调用的 call/apply 层，回到调用
    // `X.bind(...)` 的那一层再判。
    const form = (() => {
      const u = unwrap(call.expression)
      return ts.isPropertyAccessExpression(u) ? u.name.text
        : ts.isElementAccessExpression(u) ? staticKey(u.argumentExpression) : undefined
    })()
    if ((form === 'call' || form === 'apply') && call.arguments.length >= 1) {
      // 被调方是 `X.bind(...)`（绑定的结果），本调用的实参 0 是 thisArg —— 只剥调用方式那一层，
      // 再判 `X` 确实是 `….bind` 的调用。
      const target = unwrap((unwrap(call.expression) as ts.PropertyAccessExpression).expression)
      return ts.isCallExpression(target)
        && (ts.isPropertyAccessExpression(unwrap(target.expression)) || ts.isElementAccessExpression(unwrap(target.expression)))
        && (ts.isPropertyAccessExpression(unwrap(target.expression))
          ? (unwrap(target.expression) as ts.PropertyAccessExpression).name.text === 'bind'
          : staticKey((unwrap(target.expression) as ts.ElementAccessExpression).argumentExpression) === 'bind')
    }
    // 括号 / 断言包装不影响语义：`((p ?? Promise.resolve()).then.bind(p))(w)` 的 bind 结果
    // 外面套了一层括号再被调用（Codex PR#81 第三十轮 P2，Node 实测 `w` 照样在 hook 之后跑）
    const raw = unwrap(call.expression)
    return ts.isCallExpression(raw)
      && (ts.isPropertyAccessExpression(unwrap(raw.expression)) || ts.isElementAccessExpression(unwrap(raw.expression)))
      && (ts.isPropertyAccessExpression(unwrap(raw.expression))
        ? (unwrap(raw.expression) as ts.PropertyAccessExpression).name.text === 'bind'
        : staticKey((unwrap(raw.expression) as ts.ElementAccessExpression).argumentExpression) === 'bind')
  }
  /**
   * vitest 命名导入别名 → 原名（CR 第四十七轮 major）：`import { beforeEach as setup } from 'vitest'`
   * 之后 `setup(() => { setTimeout(w, 80) })` 是**真 hook**，旧判据按字面名字认不出。
   * 只认从 `vitest` 导入的（本地同名函数不算），且只映射 hook 名（其它导入不影响）。
   */
  const hookAlias = new Map<string, string>()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || st.importClause?.namedBindings === undefined) continue
    const from = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : ''
    if (from !== 'vitest') continue
    const nb = st.importClause.namedBindings
    if (!ts.isNamedImports(nb)) continue
    for (const el of nb.elements) {
      const imported = (el.propertyName ?? el.name).text
      if (HOOK_HOOKS.has(imported.toLowerCase())) hookAlias.set(el.name.text, imported)
    }
  }
  /** 全部 timer 模块的命名空间导入名（可同时导入 `node:timers` 与 `node:timers/promises` ——
   *  只记最后一个会让经第一个发起的调度整个漏掉，CR 第五十一轮 major）。 */
  const schedulerNamespaces = new Set<string>()
  /** vitest 的命名空间导入名（`import * as vt from 'vitest'` → `vt.beforeEach(…)` 是真 hook，
   *  CR 第五十一轮 major）。 */
  const vitestNamespaces = new Set<string>()
  /**
   * 调度原语经**模块导入**改名（CR 第五十轮 major）：`import { setTimeout as later } from 'node:timers'`
   * 运行时就是同一个函数；旧判据只还原 `vitest` 的 hook 别名，timer 模块的别名整个漏掉（被测文件
   * 一改名就从守卫底下溜走）。与 `hookAlias` 同一收集手法：只认能从这四个模块写法导入的名字
   * （`timers` / `node:timers` / `timers/promises` / `node:timers/promises`）；别的模块的同名导出
   * 不是调度原语，不在本判据内（自检留了反例）。
   */
  const schedulerAlias = new Map<string, string>()
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || st.importClause === undefined) continue
    const from = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : ''
    // 四个可导入调度原语的模块写法（`node:timers/promises` 的 `setTimeout` 返回 Promise，
    // 但**按字面名调用本来就会被本判据报** —— 改名形态必须同口径，否则改名即绕过）
    if (!/^(node:)?timers(\/promises)?$/.test(from)) continue
    // 默认导入拿到的是同一组函数（`import tmr from 'node:timers'`，CR 第五十四轮 major #11）
    if (st.importClause.name !== undefined) schedulerNamespaces.add(st.importClause.name.text)
    if (st.importClause.namedBindings === undefined) continue
    const nb = st.importClause.namedBindings
    if (ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        const imported = (el.propertyName ?? el.name).text
        if (HOOK_FORBIDDEN.has(imported)) schedulerAlias.set(el.name.text, imported)
      }
    } else if (ts.isNamespaceImport(nb)) {
      // 命名空间导入 `import * as tmr from 'node:timers'`：`tmr.setTimeout(…)` 是调度，但基座名
      // 是 `tmr`、不是 `globalThis` —— 记下来，判据匹配时剥掉这一段基座（见下方 `unhost`）。
      schedulerNamespaces.add(nb.name.text)
    }
  }
  // vitest 的命名空间导入：与 `hookAlias` 同一收集手法，只认从 `vitest` 导入的
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || st.importClause?.namedBindings === undefined) continue
    const from = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : ''
    if (from !== 'vitest') continue
    const nb = st.importClause.namedBindings
    if (ts.isNamespaceImport(nb)) vitestNamespaces.add(nb.name.text)
  }
  const isHookName = (chain: string[] | undefined, call?: ts.CallExpression): boolean => {
    if (chain === undefined) return false
    let c = chain
    // `import * as vt from 'vitest'; vt.beforeEach(…)` 同样是 hook 登记（CR 第五十一轮 major）：
    // 链首是 vitest 命名空间导入时剥掉那一段。只认从 `vitest` 导入的名字。
    if (c.length >= 2 && vitestNamespaces.has(c[0]!)) c = c.slice(1)
    // 链首名字若是 vitest hook 的命名导入别名，先还原成原名再判
    if (c.length > 0 && hookAlias.has(c[0]!)) c = [hookAlias.get(c[0]!)!, ...c.slice(1)]
    // `beforeEach.call(null, fn)` / `.apply(...)`：调用方式，末段剥掉
    if (c.length > 1 && (c[c.length - 1] === 'call' || c[c.length - 1] === 'apply')) c = c.slice(0, -1)
    // `beforeEach.bind(null)(fn)`（Codex PR#81 第二十七轮 P2，Node 实测照常登记 hook）：
    // `bind` 后面还有一层调用，`callChain` 穿透它得到 `beforeEach.bind` —— 同样剥掉末段。
    // ⚠️ `callChain` **不区分**「绑定后被调用」与「只创建绑定函数」（`const r = beforeEach.bind(…)`），
    // 后者不登记（Codex PR#81 第二十九轮 P2）—— 因此剥 `bind` 只在**该调用节点的被调方是 `bind`
    // 且它的父是调用**时才算（`isHookName` 的 `call` 参数 = 当前调用节点；不传即不认 bind 形态）。
    if (c.length > 1 && c[c.length - 1] === 'bind') {
      // 只有「绑定的结果又被调用」才算登记
      if (call === undefined || !bindResultInvoked(call)) return false
      c = c.slice(0, -1)
    }
    return c.length === 1 && HOOK_HOOKS.has(c[0]!.toLowerCase())
  }
  /**
   * 这个调用**本身**是否被 directly `await`（含 `return await`、`x = await …`、括号 / 断言包装）。
   * ⚠️ **不穿透外层调用**：`await ignore(x.then(w))` 只等 `ignore` 返回的那个值 —— 它若把实参
   * 原样返回才顺便等到 `w`，否则 `w` 照样落在 hook 之后（Codex PR#81 第二十五轮 P2，探针
   * 复现：旧判据跨过调用实参去找 `await`，把这种写法放行了）。
   */
  /**
   * `n` 是否**真的被 hook 等到**。
   * ⚠️ 判据分两问（CodeRabbit PR#81 第二十七轮 minor，此前只问第一问）：
   *   ① 从 `n` 往上，到**所在的那个函数**为止，途中遇到 `await` 了吗？
   *   ② 那个函数**是不是 hook 的直接回调**？——`beforeEach(() => { void (async () => { await x.then(w) })() })`
   *      里 `x.then(w)` 确实紧挨着 await，但 await 属于内层 IIFE，hook 既不返回也不 await 它，
   *      `w` 照样落在 hook 之后。旧判据只看「最近父节点是不是 await」，这种形态被漏掉。
   * 边界（沿用既有口径）：`await ignore(x.then(w))` 只等 `ignore` 的返回值，**不穿透调用实参** ——
   * 途中遇到「e 是某个调用的实参」即判 false。
   */
  /**
   * 已解析出的**命名回调**节点（Codex 第七轮 P2）：`async function setup() { await
   * Promise.resolve().then(w) }` 里 inner 的 await 属于 setup，而 setup 的父节点是源文件、
   * 不是 hook 调用 —— 只认「语法上直接是 hook 实参」会把已等待的链误报成调度。
   */
  const namedHookCallbacks = new WeakSet<ts.Node>()
  const isHookCallback = (fn: ts.Node): boolean => {
    if (namedHookCallbacks.has(fn)) return true
    let e: ts.Node = fn
    for (;;) {
      const p = e.parent
      if (p === undefined) return false
      if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
        || ts.isSatisfiesExpression(p) || ts.isTypeAssertionExpression(p)) { e = p; continue }
      // 传调用节点：`beforeEach.bind(null)(fn)` 的链末段是 `bind`，`isHookName` 要靠它确认
      // 绑定的结果**被调用**才认作登记（Codex PR#81 第三十轮 P2，缺了它合法写法一律被报未等待）
      return ts.isCallExpression(p) && p.arguments.includes(e as ts.Expression) && isHookName(callChain(p)?.chain, p)
    }
  }
  const isAwaited = (n: ts.Node): boolean => {
    let e: ts.Node = n
    let sawAwait = false
    for (;;) {
      const p = e.parent
      if (p === undefined) return false
      if (ts.isAwaitExpression(p) && p.expression === e) { sawAwait = true; e = p; continue }
      if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
        || ts.isSatisfiesExpression(p) || ts.isTypeAssertionExpression(p)) { e = p; continue }
      // 被调形态（`f()()` / 标签模板）穿过去；作为**实参**时不穿（见上方边界）
      if (ts.isCallExpression(p)) {
        if (p.expression === e) { e = p; continue }
        return false
      }
      if (ts.isTaggedTemplateExpression(p) && p.tag === e) { e = p; continue }
      if (ts.isFunctionLike(p) || ts.isClassLike(p)) return sawAwait && isHookCallback(p)
      // `const r = await x` / `r = await x`（Codex PR#81 第二十八轮 P2，Node 实测就是直接等待）：
      // 从 await 往上还会遇到 VariableDeclaration / 赋值表达式 —— 它们同样在 hook 自己的函数里，
      // 继续走（否则「把结果存进变量」的合法写法被误报）。
      if (ts.isVariableDeclaration(p) || ts.isVariableDeclarationList(p)
        || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === e)) {
        e = p
        continue
      }
      // 语句层（`await x` 的父是表达式语句、再上是块 / case 子句）继续往函数边界走。
      // ⚠️ `ts.isStatement(Block)` 是 **false**（`Block` 的 SyntaxKind 不在 FirstStatement…
      // LastStatement 区间里，尽管类型上它属于 Statement）—— 只写 `isStatement` 的话，
      // `afterAll(async () => { await … })` 会在 Block 处提前 return false，真实文件误报。
      if (ts.isStatement(p) || ts.isBlock(p) || ts.isCaseBlock(p) || ts.isCaseOrDefaultClause(p)) { e = p; continue }
      return false
    }
  }
  /**
   * 同文件里**唯一**的同名函数声明 / 常量函数（Codex 第五轮 P2）：`beforeEach(setup)` 的
   * 登记子树只有标识符，setup 体内的调度原语看不见。只在定义唯一时下钻 —— 同名多处
   * （遮蔽/重名）无法静态断言是哪一份，保持「看不见就不报」的保守口径（边界如实记录）。
   */
  /**
   * 文件内被**重新赋值**过的名字（CR 第五十七轮 major）：`let setup = () => {}; setup = () => {
   * setTimeout(...) }; beforeEach(setup)` —— 只走原始空箭头会把尾巴漏掉。命中即报告
   * 「无法静态确认其调度」（不静默放过，也不猜是哪一份）。
   */
  const reassignedNames = new Set<string>()
  {
    const collectAssign = (n: ts.Node): void => {
      // ⚠️ 解构赋值同样重绑定（Codex 第七轮 P2）：`[setup] = [() => …]` / `({ f: setup } = …)`
      // 的左侧不是 Identifier，只认标识符会漏掉。循环赋值（CR 第六十二轮）也用它。
      const collectAssignTarget = (e: ts.Expression): void => {
            const u = unwrap(e)
            if (ts.isIdentifier(u)) { reassignedNames.add(u.text); return }
            if (ts.isArrayLiteralExpression(u)) {
              for (const el of u.elements) {
                if (ts.isSpreadElement(el)) collectAssignTarget(el.expression)
                else if (!ts.isOmittedExpression(el)) collectAssignTarget(el as ts.Expression)
              }
              return
            }
            if (ts.isObjectLiteralExpression(u)) {
              for (const p2 of u.properties) {
                if (ts.isPropertyAssignment(p2)) collectAssignTarget(p2.initializer)
                else if (ts.isShorthandPropertyAssignment(p2)) collectAssignTarget(p2.name)
                else if (ts.isSpreadAssignment(p2)) collectAssignTarget(p2.expression)
              }
              return
            }
            if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.EqualsToken) collectAssignTarget(u.left)
      }
      if (ts.isBinaryExpression(n)) {
        const k = n.operatorToken.kind
        if (k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment) collectAssignTarget(n.left)
      }
      // ⚠️ **for...of / for...in 的左侧也是赋值目标**（CR 第六十二轮 major）：
      // `for (setup of [() => setTimeout(...)]) {}` 每轮都换掉回调，不是声明、也不是 `=` 左侧。
      // 只认普通赋值时守卫照旧下钻初始的空回调，真正的调度回调被漏掉。
      // `for (const x of …)` 是声明（每次迭代新绑定），不算重新赋值 —— 只有`let` 的既有名字被
      // 直接写成目标（或解构目标）才算。
      if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && n.initializer !== undefined
        && !ts.isVariableDeclarationList(n.initializer)) {
        collectAssignTarget(n.initializer as ts.Expression)
      }
      ts.forEachChild(n, collectAssign)
    }
    collectAssign(sf)
  }
  /**
   * 从登记调用往上找**最近的同名绑定**（CR 第六十四轮 major）：兄弟套件各声明一次同名回调时，
   * 整份文件查重看到两处声明、两个都不扫 —— 其中一处排了调度就整条漏掉。判据：最近作用域说了算
   * （函数声明 / const 箭头函数 / 函数表达式）；最近的同名绑定不是函数 → 无法静态确认，
   * 返回 null（不再退回整份文件查重，那会把别的作用域的函数当成这个回调）。
   */
  const functionInScope = (name: string, from: ts.Node, depth = 0, seen?: Set<string>): ts.FunctionLikeDeclaration | null | undefined => {
    const trail = seen ?? new Set<string>()
    // ⚠️ **回调的本地别名**（CR 第六十五轮 major）：`const init = setup; beforeEach(init)` 登记的
    // 是同一个回调。沿**不可变的本地初始化器**跟到函数字面量；重赋值 / 环 / 超过深度 →
    // 无法静态确认（null），不退回整份文件查重。
    if (depth > 8 || trail.has(name)) return null
    trail.add(name)
    const followAlias = (init: ts.Expression, at: ts.Node): ts.FunctionLikeDeclaration | null | undefined => {
      const u = unwrap(init)
      if (!ts.isIdentifier(u)) return null
      if (reassignedNames.has(u.text)) return null
      return functionInScope(u.text, at, depth + 1, trail)
    }
    let n: ts.Node | undefined = from.parent
    while (n !== undefined) {
      if (ts.isFunctionLike(n)) {
        const binds = (n as ts.SignatureDeclaration).parameters
          .some((p) => ts.isIdentifier(p.name) && p.name.text === name)
        if (binds) return null
      }
      const stmts: readonly ts.Statement[] | undefined = ts.isBlock(n) || ts.isSourceFile(n) || ts.isModuleBlock(n)
        ? (n as ts.Block | ts.SourceFile | ts.ModuleBlock).statements
        : ts.isCaseBlock(n) ? n.clauses.flatMap((cl) => [...cl.statements]) : undefined
      if (stmts !== undefined) {
        // ⚠️ **同层重复声明按运行时语义取最后一个**：`function setup(){}; function setup(){}`
        // 在 JS 里最后一次声明生效（hoisting 覆盖）。取第一个会扫到已被覆盖的那份 ——
        // 既漏掉真正会执行的回调，也把「同名多处」样本（期望不报）变成误报。
        let sawName = false
        let lastFn: ts.FunctionLikeDeclaration | undefined
        for (const st of stmts) {
          if (ts.isFunctionDeclaration(st) && st.name?.text === name) { sawName = true; lastFn = st }
          if (ts.isVariableStatement(st)) {
            for (const d of st.declarationList.declarations) {
              if (!ts.isIdentifier(d.name) || d.name.text !== name) continue
              sawName = true
              const init = d.initializer === undefined ? undefined : unwrap(d.initializer)
              if (init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) lastFn = init
              else if (init !== undefined && ts.isIdentifier(init)) {
                const aliased = followAlias(d.initializer!, d)
                lastFn = aliased === undefined || aliased === null ? undefined : aliased
              } else lastFn = undefined
            }
          }
        }
        if (lastFn !== undefined) return lastFn
        if (sawName) return null
      }
      n = n.parent
    }
    return undefined
  }
  const sameFileFunction = (name: string): ts.FunctionLikeDeclaration | undefined => {
    const hits: ts.FunctionLikeDeclaration[] = []
    const visit = (n: ts.Node): void => {
      // ⚠️ **嵌套在别的函数体里的声明同样要找到**（CR 第五十九轮 major）：`describe('g', register)`
      // 里 register 自己声明并登记 setup —— 命中即收，未命中要继续往下走，不能停在 register 这层。
      if (ts.isFunctionDeclaration(n) && n.name?.text === name) { hits.push(n); return }
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name
        && n.initializer !== undefined) {
        const init = unwrap(n.initializer)
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) { hits.push(init); return }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
    return hits.length === 1 ? hits[0] : undefined
  }
  const outSeen = new Set<string>()
  for (const call of collectCalls(sf)) {
    if (!isHookName(callChain(call)?.chain, call)) continue
    // 命名的回调（标识符实参）在同文件里能唯一解析时，把它的函数体一起扫。
    const roots: ts.Node[] = [call]
    // ⚠️ **还原 call/apply 与静态展开后的实参**（Codex 第七轮 P2）：`beforeEach.apply(null,
    // [setup])` 与 `beforeEach(...[setup])` 的命名回调不在 `call.arguments` 的字面位置上。
    /**
     * `.apply`的实参数组求不出时的节点（由 IIFE外的报告循环统一交出；不当成「没有实参」）。
     */
    const applyUnresolved: ts.Node[] = []
    const hookArgs: ts.Expression[] = (() => {
      const chain = callChain(call)?.chain ?? []
      const expand = (list: readonly ts.Expression[]): ts.Expression[] => {
        const acc: ts.Expression[] = []
        for (const el of list) {
          const u = unwrap(el)
          if (ts.isSpreadElement(u)) {
            const inner = unwrap(u.expression)
            if (ts.isArrayLiteralExpression(inner)) acc.push(...expand(inner.elements))
            // ⚠️ **常量元组的展开**（CR 第六十六轮 major）：`const hooks = [setup] as const;
            // beforeEach(...hooks)` 把同一批回调摊给 hook。`...hooks` 的操作数只有
            // 标识符 —— 旧实现直接丢弃，setup 体内的调度原语从守卫眼前消失。先追
            // `staticBindingInitializer` 拿到这个不可变数组，再逐元素展开（与循环别名
            // 同一来源）。解析不出来（别名 / 重赋值 / 参数）就把它原样交给回调循环，
            // 由「绑定无法确认 → 响亮报告」兜住，不静默吞掉。
            else if (ts.isIdentifier(inner)) {
              const init = staticBindingInitializer(sf, inner.text)
              if (init !== undefined && ts.isArrayLiteralExpression(init)) acc.push(...expand(init.elements))
              else acc.push(u as ts.Expression)
            } else acc.push(u as ts.Expression)
            continue
          }
          if (!ts.isOmittedExpression(u)) acc.push(u as ts.Expression)
        }
        return acc
      }
      /** bind 的预绑定实参：apply 形态里它是**数组**（apply 的实参列表），要摊平。 */
      const flatArray = (list: readonly ts.Expression[]): ts.Expression[] => list.flatMap((arg) => {
        const u = unwrap(arg)
        return ts.isArrayLiteralExpression(u)
          ? flatArray(u.elements as readonly ts.Expression[]) : [u]
      })
      const tailName = (e: ts.Expression): string | undefined => {
        const u = unwrap(e)
        return ts.isPropertyAccessExpression(u) ? u.name.text
          : ts.isElementAccessExpression(u) ? staticKey(u.argumentExpression) : undefined
      }
      /** 一层调用自身的实参：`.call` 去掉 thisArg、`.apply` 取第二实参的数组。 */
      const fromCall = (c: ts.CallExpression, name: string | undefined): ts.Expression[] => {
       if (name === 'apply') {
        const raw = c.arguments[1] as ts.Expression | undefined
        if (raw === undefined) return []
        const arr = unwrap(raw)
        if (ts.isArrayLiteralExpression(arr)) return expand(arr.elements)
        // ⚠️ **命名元组同样是实参**（CR第六十七轮 major）：`const args = [setup] as const;
        // beforeEach.apply(null, args)`里 Vitest收到的就是 setup ——旧实现只看数组字面量，
        //标识符形态直接返回空列表，setup体内的调度原语从守卫眼前消失。
        if (ts.isIdentifier(arr)) {
        const init = staticBindingInitializer(sf, arr.text)
        if (init !== undefined && ts.isArrayLiteralExpression(init)) return expand(init.elements)
        }
        applyUnresolved.push(arr)
        return []
       }
       return expand(name === 'call' ? c.arguments.slice(1) : c.arguments)
      }
      // ⚠️ **逐层向被调方回溯**（CR 第六十一轮 major）：链里可能叠了 bind 与 call/apply
      // （`beforeEach.call(null, setup)`、`beforeEach.bind(null, setup)()`、
      // `beforeEach.bind(null, [setup]).apply(null)`）—— 每一层的 thisArg 都不是回调，
      // 而 bind 的预绑定实参是回调。旧实现只认「链尾恰是 call/apply」或「被调方恰是 bind 调用」
      // 的两种离散形态，叠起来就整条漏掉。
      let current: ts.CallExpression = call
      let acc = fromCall(current, chain[chain.length - 1] === 'bind'
        ? undefined : chain[chain.length - 1])
      for (;;) {
        // 先剥 `….call` / `….apply` 这层属性访问，才到「调用 bind 结果」的 CallExpression。
        let base: ts.Expression = unwrap(current.expression)
        if (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) {
          base = unwrap(base.expression)
        }
        if (!ts.isCallExpression(base)) break
        const innerName = tailName(base.expression)
        if (innerName === 'bind') {
          acc = [...flatArray(base.arguments.slice(1)), ...acc]
          break
        }
        if (innerName === undefined || (innerName !== 'call' && innerName !== 'apply')) break
        acc = [...fromCall(base, innerName), ...acc]
        current = base
      }
      return acc
    })()
    for (const node of applyUnresolved) {
     const reason = 'hook的 .apply实参数组无法静态解析为常量元组，无法证明其中没有回调'
     const key = `${lineOf(sf, node)}:${reason}`
     if (!outSeen.has(key)) { outSeen.add(key); out.push({ line: lineOf(sf, node), why: reason }) }
    }
    for (const arg of hookArgs) {
      const u = unwrap(arg)
      // ⚠️ **展开不出来就要报告**（CR 第六十六轮 major）：可能是参数 / 重赋值 / 非字面量
      // 数组 —— 里面也许就藏着带调度原语的回调，不能当「没有实参」放行。
      if (ts.isSpreadElement(u)) {
        const reason = 'hook 实参里的展开无法静态解析为常量元组，无法证明其中没有回调'
        const key = `${lineOf(sf, u)}:${reason}`
        if (!outSeen.has(key)) { outSeen.add(key); out.push({ line: lineOf(sf, u), why: reason }) }
        continue
      }
      if (!ts.isIdentifier(u)) continue
      if (reassignedNames.has(u.text)) {
        const reason = `hook 回调 ${u.text} 在文件内被重新赋值，无法静态确认其调度`
        const key = `${lineOf(sf, u)}:${reason}`
        if (!outSeen.has(key)) { outSeen.add(key); out.push({ line: lineOf(sf, u), why: reason }) }
        continue
      }
      // ⚠️ **就地作用域优先**（CR 第六十四轮 major）：同名回调在兄弟套件里各声明一次时，
      // 整份文件查重会放弃；先按「最近的同名绑定」解析，找不到才退回整份文件唯一解析。
      const scopedFn = functionInScope(u.text, call)
      // ⚠️ **「绑定存在但解析不出」不得静默跳过**（Codex 第十三轮 P2）：别名链里出现被
      // 重新赋值的变量 / 参数 / 非函数初始化时，functionInScope 返回 null —— 旧实现把它当
      // 「没有回调」放行，而实际登记的可能是带定时器的回调（`let setup = …; setup = () => {
      // setTimeout(…) }; const init = setup; beforeEach(init)`）。看不见就响亮报告，不猜。
      if (scopedFn === null) {
        const reason = `hook 回调 ${u.text} 的绑定无法静态确认（重赋值后的别名 / 参数 / 非函数初始化），无法证明其调度`
        const key = `${lineOf(sf, u)}:${reason}`
        if (!outSeen.has(key)) { outSeen.add(key); out.push({ line: lineOf(sf, u), why: reason }) }
        continue
      }
      const fn = scopedFn ?? sameFileFunction(u.text)
      if (fn !== undefined) { namedHookCallbacks.add(fn); roots.push(fn) }
    }
    for (const root of roots) for (const inner of collectCalls(root)) {
      // ⚠️ 用 `callChain` 而不是 `calleeChain`：`Promise.resolve().then(…)` 的被调对象基座是
      // **调用**，`calleeChain` 对它返回 undefined（Codex PR#81 第二十轮 P2，探针复现）。
      const innerName = callChain(inner)?.chain
      if (innerName === undefined) {
        // 基座求不出名字（`(pending ?? Promise.resolve()).finally(w)` 的 `??` 表达式）时，
        // 名字链整条丢失 —— 但**末段的回调方法**静态可见（Codex PR#81 第二十四轮 P2）。
        const segOf = (c: ts.Expression): string | undefined => {
          const u = unwrap(c)
          return ts.isPropertyAccessExpression(u) ? u.name.text
            : ts.isElementAccessExpression(u) ? staticKey(u.argumentExpression)
              : undefined
        }
        let callee = unwrap(inner.expression)
        let lastSeg = segOf(callee)
        // ⚠️ 未知基座分支要**沿调用链往下剥**（Codex PR#81 第二十五/二十八/三十轮，CR 第四十五轮）：
        //   · `.call` / `.apply` 是调用方式（`(p ?? P()).then.call(pending, w)`）；
        //   · `.bind` 造出的绑定函数**又被调用**同样是调度（`…then.bind(p)(w)`、`…then.bind(p).call(null, w)`）。
        // 旧实现按 if/else 只剥**一层**，`…bind(p).call(null, w)` 剥掉 `call` 后停在一个 CallExpression
        // 上、既看不见 `bind` 也看不见 `then` —— 整条被静默放行。现在循环剥到不再是这两种形态，
        // 并记下**是否真的出现过 bind**（没被调用的 `x.then.bind(p)` 单独出现只是造了个绑定函数）。
        let sawBind = false
        let strippedInvocation = false
        for (;;) {
          if (lastSeg === 'bind') {
            // `.bind` 直接在末段：绑定函数**本节点**的父节点再调用它才算调度（下面统一判）。
            sawBind = true
            callee = unwrap((callee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression)
            lastSeg = segOf(callee)
            continue
          }
          if (lastSeg !== undefined && (lastSeg === 'call' || lastSeg === 'apply')) {
            strippedInvocation = true
            callee = unwrap((callee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression)
            lastSeg = segOf(callee)
            continue
          }
          // `callee` 本身是调用结果：`…then.bind` 被调用 → 看见 bind；继续往被调方走。
          if (ts.isCallExpression(callee)) {
            const innerCallee = unwrap(callee.expression)
            const seg = segOf(innerCallee)
            if (seg === 'bind') sawBind = true
            if (seg !== undefined && (seg === 'bind' || seg === 'call' || seg === 'apply')) {
              callee = unwrap((innerCallee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression)
              lastSeg = segOf(callee)
              continue
            }
            lastSeg = seg
            break
          }
          break
        }
        if (sawBind && !strippedInvocation) {
          // 绑定函数的**结果**必须又被调用：本节点是 `…bind(p)` 那次调用，父节点再调用它才算。
          let e: ts.Node = inner
          while (e.parent !== undefined
            && (ts.isParenthesizedExpression(e.parent) || ts.isAsExpression(e.parent) || ts.isNonNullExpression(e.parent)
              || ts.isSatisfiesExpression(e.parent) || ts.isTypeAssertionExpression(e.parent))) e = e.parent
          const invoked = e.parent !== undefined && ts.isCallExpression(e.parent) && e.parent.expression === e
          if (!invoked) continue
        }
        // ⚠️ **被 await 的不算**：`await (pendingTail ?? …).catch(…)` 的尾巴当场收口，
        // 不会落进下一条用例（实测：db.test.ts 的 afterAll 清理正是这种写法，误报过）。
        // ⚠️ 但「被 await」必须**真的挂在 hook 上**：`beforeEach(() => { void (async () => { await x.then(w) })() })`
        // 里 hook 既不返回也不 await 那个 IIFE，`w` 照样落在 hook 之后（CodeRabbit PR#81 第二十七轮
        // minor）。判据：从 `inner` 往上找 `await` 时**遇到函数边界就停**（IIFE 的 `async () =>`
        // 是一道边界）—— `isAwaited` 现在就是这样实现的（遇到非包装父节点即返回 false）。
        if (lastSeg !== undefined && ['then', 'catch', 'finally'].includes(lastSeg) && !isAwaited(inner)) {
          out.push({ line: lineOf(sf, inner), why: `hook 体里出现「?.${lastSeg}(」` })
        }
        continue
      }
      // ⚠️ `.call(…)` / `.apply(…)` 只是调用方式，被调函数不变（Codex PR#81 第二十二轮 P2：
      // `setTimeout.call(null, cb, 1)`、`globalThis.setTimeout.apply(null, […])` 的链末段多出
      // `call`/`apply`，探针确认 hook 尾巴照样串到下一条用例）。先把末段剥掉再匹配原语。
      const last = innerName[innerName.length - 1]
      if (innerName.length > 1 && (last === 'call' || last === 'apply')) {
        innerName.pop()
        // ⚠️ 再剥一层 `bind`：`setTimeout.bind(null).call(null, w, 80)` 的链是
        // `setTimeout.bind.call` —— 绑定结果经 call/apply 被调用同样是调度（Codex PR#81 第三十二轮 P2，
        // 探针复现）。只剥紧挨着的 `bind`（`X.call` 之类的普通调法不受影响）。
        if (innerName.length > 1 && innerName[innerName.length - 1] === 'bind'
          && ts.isCallExpression(unwrap((unwrap(inner.expression) as ts.PropertyAccessExpression).expression))) {
          innerName.pop()
        }
      }
      // `setTimeout.bind(null)(w, 80)`（Codex PR#81 第二十七轮 P2，Node 实测真的排了调度）：
      // `callChain` 穿透 `bind` 那一层调用后得到 `setTimeout.bind` —— 末段剥掉才是原语名。
      // ⚠️ 只对**被调用的**绑定值剥：`f.bind(null)(…)` 的外层调用的被调方是 `f.bind(null)`
      // 这个 CallExpression；内层 `f.bind(null)` 自己也被收集到（链相同），它不是调度 ——
      // 不去重会把同一处报两次。判据：当前调用节点的被调方是不是**另一个调用**。
      if (innerName.length > 1 && innerName[innerName.length - 1] === 'bind'
        && ts.isCallExpression(unwrap(inner.expression))) innerName.pop()
      // 调度原语的**模块导入别名**还原成原名（CR 第五十轮 major）：链首是命名导入别名时换回
      // 原语名；命名空间导入（`import * as tmr from 'node:timers'`）时剥掉基座那一段。
      // ⚠️ 命名空间导入的还原必须在**剥 call/apply/bind** 之后做：`tmr.setTimeout.call(null, …)`
      // 剥完是 `tmr.setTimeout`，按「首段是命名空间」剥掉基座才剩 `setTimeout` —— 放在剥之前
      // 只会看到 `tmr.setTimeout.call`、判据落空（CR 第五十轮 sample 形态）。
      const resolved = innerName.length > 0 && schedulerAlias.has(innerName[0]!)
        ? [schedulerAlias.get(innerName[0]!)!, ...innerName.slice(1)]
        : innerName
      // `setTimeout(…)` 与 `globalThis.setTimeout(…)` 都是调度；反射（`globalThis['set'+'Timeout']`）
      // 与转调 helper 内部排调度仍看不出来（见上方边界注释）。
      const unhost = resolved.length >= 2 && schedulerNamespaces.has(resolved[0]!) ? resolved.slice(1) : resolved
      const bare = unhost.length === 2 && GLOBAL_HOSTS.has(unhost[0]!)
        ? [unhost[1]!]
        : unhost
      const thenLike = bare.length >= 2 && ['then', 'catch', 'finally'].includes(bare[bare.length - 1]!)
      const forbidden = bare.length === 1 && HOOK_FORBIDDEN.has(bare[0]!)
        // `process.nextTick(…)`：宿主是 `process`，原语是 `nextTick`
        || (bare.length === 2 && bare[0] === 'process' && bare[1] === 'nextTick')
        // `.then/.catch/.finally(…)`：**不限于**基座是 `Promise`（CodeRabbit PR#81 第二十二轮 minor）：
        // `slowOp().then(w)`、`somePromise.finally(w)` 同样排微任务；只认 `Promise` 基座时它们全漏。
        || thenLike
      if (!forbidden) continue
      // ⚠️ **两条链形态同一策略**（CR 第五十四轮 major #8）：未知基座分支早就豁免「被 hook 直接
      // await 的 then/catch/finally」（当场收口、尾巴不会落进下一条用例），已知名字链此前照报 ——
      // 同一个写法在两个分支两种结论。这里对齐：只对微任务链形态生效，setTimeout 等原语不在内。
      if (thenLike && isAwaited(inner)) continue
      const reason = `hook 体里出现「${unhost.join('.')}(」`
      // 同一命名回调被多个 hook 登记时只报一次（行号 + 说明去重）。
      const key = `${lineOf(sf, inner)}:${reason}`
      if (!outSeen.has(key)) { outSeen.add(key); out.push({ line: lineOf(sf, inner), why: reason }) }
    }
  }
  return out
}

/**
 * 静态守卫：迁移形态（`captureSinks`）的两个**结构性**边界不得被"顺手"踩到。
 *
 * 两条都是 Sourcery 在 PR#72 提的，机制上无法在助手里兜住（见下面各自的说明），
 * 所以改成**禁止那种写法落地** —— 与本仓库既有的静态漂移守卫同一手法。
 *
 * ⚠️ 判据建在 **TypeScript 语法树**上（2026-11-16，PR#81 第九轮后的收敛决定）：
 * 前七轮用「抹注释 → 抹字面量 → 按字符配括号」的手写扫描，每轮修完下一轮又从邻角
 * 冒出新的文本形态（字符串里的 `)`、正则、嵌套模板、插值里的注释、`async (): X =>`
 * 执行体……）。AST 对这些给的是精确答案，判据也变成可陈述的语言层属性。
 * 剩余边界只有反射（`globalThis['set' + 'Timeout']`）与跨模块转调 —— 写在 `HOOK_FORBIDDEN`
 * 的注释里。
 */
// ⚠️ 本 describe 的守卫是「扫全仓库 + TS AST 解析」的 CPU 密集同步工作：2026-12-08 实测
// 高负载（loadavg 27–50）下单次全树解析 23.6–68.3s，5s 全局预算会稳定假红（vitest 4 与 2
// 同价，纯负载因素）。给这类用例显式 120s 预算 —— 有限但超预算的慢扫描仍判红；同步无限
// 循环无法被进程内定时器中断（硬上限需子进程 watchdog），死循环的防线是全局「禁止无界循环」。
describe('静态守卫：captureSinks 的两条边界不得被踩（Sourcery PR#72）', () => {
  const SRC_TESTS = fileURLToPath(new URL('../', import.meta.url))
  const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

  it('迁移形态判据认本地别名（`const install = captureSinks`）（CR 第六十六轮 major）', () => {
    // 只认导入名时，整份文件被判成「非迁移」，并发与 hook 两路细判全部跳过。
    expect(isMigratedFile(parseTs("import { captureSinks } from './capture.js'\nconst install = captureSinks\ninstall()")),
      '命名导入的本地别名').toBe(true)
    expect(isMigratedFile(parseTs("import * as cap from './capture.js'\nconst install = cap.captureSinks\ninstall()")),
      '命名空间导入的本地别名').toBe(true)
    expect(isMigratedFile(parseTs("const install = captureSinks\n// install() 只在注释里")),
      '只被提及、没有被调用').toBe(false)
  })

  /** 递归取测试文件（跳过 fixtures）。 */
  function testFiles(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== 'fixtures') testFiles(p, out); continue }
      if (e.name.endsWith('.test.ts')) out.push(p)
    }
    return out
  }

  /**
   * 每个测试文件解析一次（两条守卫与白名单检查共用）。
   * ⚠️ `readdirSync` 与 `readFileSync` 之间有竞态（CodeRabbit PR#81 第十四轮）：仓库里确有
   * 测试在 `tests/` 下**临时**写 `.test.ts` 再删掉（`setup-warm.test.ts` 的子 vitest 用例，
   * 名字带 `process.pid`），并行跑时它可能在两次调用之间消失 —— 读到 `ENOENT` 不是"守卫
   * 发现了问题"，直接跳过这个文件（文件都已经没了，不存在要守的东西）。
   */
  const parsed = new Map<string, ts.SourceFile>()
  function parsedOf(f: string): ts.SourceFile | undefined {
    const hit = parsed.get(f)
    if (hit !== undefined) return hit
    let text: string
    try {
      text = readFileSync(f, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    const sf = parseTs(text, relative(SRC_TESTS, f))
    parsed.set(f, sf)
    return sf
  }

  /**
   * ⚠️ **`sequence.concurrent` 不得被仓库配置启用**（CR 第六十四轮 major）：captureSinks 的写入
   * 归属依赖「同一时刻只有一条用例在写模块级变量」；全局并发序列会让**普通** `it(...)` 也并发，
   * 而登记里没有任何标志可被静态扫描看见 —— 那是机制层无法覆盖的配置面。这里钉住仓内
   * （配置文件 / package 脚本 / 分片器）不启用它。已声明边界：调用方在命令行额外加
   * `--sequence.concurrent` 仍会绕开本守卫（静态扫描不可见），使用该旗标时禁止依赖 captureSinks。
   */
  it('仓库配置与脚本不得启用 sequence.concurrent（全局并发下 captureSinks 的写入无法归属）', { timeout: 120_000 },
    () => {
      // ⚠️ **按值判，不按拼写判**（CR 第六十五轮 major）：`--sequence.concurrent=false` 是显式
      // 关闭；带引号的键名（`{ 'sequence': { 'concurrent': true } }`）一样能启用。
      // 配置面：sequence 下的 concurrent 为 true/1（键名可带引号、可点号或对象形式）。
      /**
       * ⚠️ **`sequence`经本地常量绑定的形态**（CR第六十七轮 major）：
       * `const sequence = { concurrent: true }; export default defineConfig({ test: { sequence } })`
       *启用的就是同一个 runner选项，而纯文本正则只看得到字面量。这里按 AST解析
       * `sequence`属性：值是对象字面量或本文件唯一常量 →按 `concurrent`的求值判；
       *求不出（参数 / import /非对象）→ `unresolved`（调用方按违规处理，不能默认串行）。
       */
      const configEnables = (txt: string): boolean | 'unresolved' => {
       const sf = parseTs(txt)
       let out: boolean | 'unresolved' = false
       const checkSeq = (obj: ts.ObjectLiteralExpression): void => {
       for (const p of obj.properties) {
       const name = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) ? p.name.getText(sf) : undefined
       if (name === undefined || name.replace(/^['"]|['"]$/g, '') !== 'sequence') continue
       const valueExpr = ts.isPropertyAssignment(p) ? p.initializer
        : ts.isShorthandPropertyAssignment(p) ? p.name : undefined
        if (valueExpr === undefined) continue
        let v: ts.Expression = unwrap(valueExpr)
       if (ts.isIdentifier(v)) {
       const init = staticBindingInitializer(sf, v.text)
       if (init === undefined) { out = 'unresolved'; continue }
       v = unwrap(init)
       }
       if (!ts.isObjectLiteralExpression(v)) { out = 'unresolved'; continue }
       for (const q of v.properties) {
       const kname = ts.isPropertyAssignment(q) || ts.isShorthandPropertyAssignment(q) ? q.name.getText(sf).replace(/^['"]|['"]$/g, '') : undefined
       if (kname !== 'concurrent') continue
       const on = ts.isPropertyAssignment(q) ? boolLiteralValue(sf, q.initializer) : undefined
       if (on === true) out = true
       }
       }
       }
       const walk = (n: ts.Node): void => {
       if (ts.isObjectLiteralExpression(n)) checkSeq(n)
       ts.forEachChild(n, walk)
       }
       walk(sf)
       return out
      }
      const enables = (txt: string): boolean => {
        const key = `['"]?concurrent['"]?`
        // ⚠️ **每一处旗标都要看**（CR 第六十六轮 major）：一段文本里可能先有 `=false`、
        // 后面再有一处启用（同一条 shell 串起多个脚本）。`.exec` 只看第一处会漏掉后者。
        for (const flag of txt.matchAll(/--sequence\.concurrent(?:=([^\s"']+))?/g)) {
          const v = flag[1]
          if (v === undefined || /^(true|1)$/i.test(v)) return true
        }
        const seqObj = /['"]?sequence['"]?\s*[:.]\s*\{[^}]*?['"]?concurrent['"]?\s*:\s*(true|1)\b/.test(txt)
        const seqDot = new RegExp(`['"]?sequence['"]?\\s*[.:]\\s*${key}\\s*[:=]\\s*(true|1)\\b`).test(txt)
        return seqObj || seqDot
      }
      // 双向自检：三种真实启用形态必红；无关文本放过（只测正则本身，不拿真配置做变异 ——
      // 改 config 再跑测试会让本次运行真的变成并发，触发历史上的内存事故）。
      expect(enables('export default { test: { sequence: { concurrent: true } } }'), '配置对象形态').toBe(true)
      expect(enables('vitest run --sequence.concurrent'), 'CLI 旗标形态').toBe(true)
      // ⚠️ **按值判，不按拼写判**（CR 第六十五轮 major）：`=false` 是显式关闭；带引号的键名
      // 一样能启用。
      expect(enables('vitest run --sequence.concurrent=false'), 'CLI 显式关闭').toBe(false)
      expect(enables('a --sequence.concurrent=false && b --sequence.concurrent'),
        '先关闭后启用：第二处旗标不得被第一处遮住').toBe(true)
      expect(enables("{ 'sequence': { 'concurrent': true } }"), '引号包裹的配置键').toBe(true)
      expect(enables("{ 'sequence': { 'concurrent': false } }"), '引号包裹的显式关闭').toBe(false)
      expect(enables('sequence.concurrent: true'), '点号形态').toBe(true)
      expect(enables('export default { test: { maxWorkers: 1 } }'), '无关配置').toBe(false)
 expect(configEnables(`const sequence = { concurrent: true }\nexport default defineConfig({ test: { sequence } })`),
 '常量绑定的 sequence（简写属性）').toBe(true)
 expect(configEnables(`const sequence = { concurrent: true }\nexport default defineConfig({ test: { sequence: sequence } })`),
 '常量绑定的 sequence（显式属性）').toBe(true)
 expect(configEnables(`const sequence = { concurrent: false }\nexport default defineConfig({ test: { sequence } })`),
 '常量绑定的显式关闭').toBe(false)
 expect(configEnables(`export default defineConfig({ test: { sequence: seq } })`),
 '求不出的 sequence绑定必须报告').toBe('unresolved')
 expect(configEnables(`export default defineConfig({ test: { maxWorkers:1 } })`),
 'AST判据：无关配置').toBe(false)
      const files = ['vitest.config.ts', 'vitest.config.mts', 'vitest.workspace.ts',
        'package.json', 'scripts/test-shards.mjs', 'scripts/test-shards.test.ts']
      const offenders: string[] = []
      for (const rel of files) {
        const txt = (() => {
          try { return readFileSync(join(REPO_ROOT, rel), 'utf8') } catch { return undefined }
        })()
        if (txt === undefined) continue
        if (rel.endsWith('.ts') || rel.endsWith('.mts')) {
         const r = configEnables(txt)
         if (r === true) offenders.push(rel)
         if (r === 'unresolved') offenders.push(rel + '（sequence绑定无法静态求值）')
         }
         else if (enables(txt)) offenders.push(rel)
      }
      expect(offenders, 'captureSinks 的归属前提是全局串行；要并发请改用 startCapture() 句柄形态').toEqual([])
    })

  /** 迁移形态文件的相对路径清单（白名单键的归一化与 Windows 分隔符一致）。 */
  function migratedFiles(): Array<{ rel: string; sf: ts.SourceFile }> {
    const out: Array<{ rel: string; sf: ts.SourceFile }> = []
    for (const f of testFiles(SRC_TESTS)) {
      const sf = parsedOf(f)
      if (sf === undefined) continue
      if (!isMigratedFile(sf)) continue
      out.push({ rel: relative(SRC_TESTS, f).split(sep).join('/'), sf })
    }
    return out
  }

  /**
   * `.concurrent` 的**豁免清单**：键是文件，值只列出被豁免的**用例名**（静态字符串标题），
   * 不是整份文件。文件里出现别的 `.concurrent` 登记仍会报 —— 豁免的粒度必须和
   * 「专门证明并发行为」的那一条证据一样窄。空清单才是常态；任何条目都要自带理由。
   */
  interface ConcurrentExempt { reason: string; concurrentNames: readonly string[] }
  const CONCURRENT_EXEMPT: Record<string, ConcurrentExempt> = {
    'helpers/capture-sinks.test.ts': {
      reason: '它用**不与其他用例重叠**的 concurrent 体（J）来证明「concurrent 体的尾巴不会漏进下一条」，'
        + 'K 会 `await` J 的尾巴后再断言 —— 语义上就是本守卫要保护的那条不变量，禁掉它等于删掉证据',
      concurrentNames: ['J：it.concurrent 的体留下 60ms 尾巴'],
    },
  }

  it('用了 captureSinks 的文件不得用 it.concurrent / test.concurrent（并发下无法归属写入）', { timeout: 120_000 },
    () => {
      // 为什么不能靠机制兜：迁移形态的 sink 写的是**模块级变量**，两条并发用例本就在往同一个
      // 变量里写，任何归属都分不开（capture.ts 的 `writerIsCurrent` 注释）；改成"按用例身份
      // 取自己的 sink"更糟 —— A 的尾巴会追加进 B 正在写的那个 `out`（实测过，守卫 B/I/K/M 红）。
      // 要并发隔离只能用**句柄形态**（`startCapture()` + `cap.run()`），但那条路径也要求
      // 每次写入都落在 `cap.run` 里，未包住的写入按模块级 `fallback` 归属 —— 并发下同样串。
      // 结论：本助手服务的文件一律不用 `.concurrent`（白名单见 `CONCURRENT_EXEMPT`）。
      //
      // 判据（AST，覆盖全部已知形态）：
      //   ① `.concurrent` 修饰链：`it.concurrent(…)` / `describe.shuffle.concurrent(…)` /
      //      `suite.concurrent(…)` —— 名字链里任一段是 `concurrent`；
      //   ② 选项对象 `{ concurrent: true }`：注册调用的**对象字面量实参**（含链式登记
      //      `it.each(表)('名', {…}, 体)` 的外层调用）里有该键且值为 `true`；
      //   ③ 字符串键 / 计算键（`{ 'concurrent': true }`）同属 ②。
      // 表格式实参（`it.each([[…]])`）与执行体里的同名属性是数据，不判（Vitest 不读它们）。
      const entries = migratedFiles()
      const hits = scanEntries(entries, CONCURRENT_EXEMPT)
      // ⚠️ 仓扫的合成端（CodeRabbit PR#81 第二十五/二十六轮）：
      //   ① 只开 `sequential` 的文件也要被看见（粗筛曾经只认 `concurrent` 而整份跳过）；
      //   ② **选项来自导入**、文件里没有任何开关字样的文件不得被跳过（粗筛删除后由细判判）；
      //   ③ **转发 helper** 的 `it(name, ...rest)` 静默放行（已声明边界，不再靠整份跳过实现）。
      expect(scanEntries(
        [{ rel: 'synthetic.ts', sf: parseTs(`capture${'Sinks(() => {})'}\ndescribe('g', { se${'quential: false }, () => {})'}`) }],
        {},
      ), '套件 sequential:false 必须命中').toHaveLength(1)
      expect(scanEntries(
        [{ rel: 'synthetic2.ts', sf: parseTs(`capture${'Sinks(() => {})'}\nit('x', { se${'quential: true }, () => {})'}`) }],
        {},
      ), '顺带出现 sequential 的串行文件不得报违规').toEqual([])
      expect(scanEntries(
        [{ rel: 'synthetic3.ts', sf: parseTs(`import { opts } from './x'\ncapture${'Sinks(() => {})'}\nit('x', opts, () => {})`) }],
        {},
      ), '导入的选项必须经过细判（不许被整份跳过）').toHaveLength(1)
      //   ④ 转发 helper 拆成两端：**定义体**（`it(name, ...rest)`）静默 —— 选项由调用方决定，
      //      单文件判据看不见，如实记为边界；**调用点**照常按字面选项判（`itBound` 在登记名单里）。
      expect(scanEntries(
        [{ rel: 'synthetic4.ts', sf: parseTs('capture' + 'Sinks(() => {})\n'
          + "const itBound = (name: string, ...rest: unknown[]) => it(name, ...rest)\n"
          + "itBound('x', () => {})") }],
        {},
      ), '转发 helper 定义体的展开实参静默放行（已声明边界）').toEqual([])
      expect(scanEntries(
        [{ rel: 'synthetic5.ts', sf: parseTs('capture' + 'Sinks(() => {})\n'
          + "const itBound = (name: string, ...rest: unknown[]) => it(name, ...rest)\n"
          + "itBound('x', { con" + "current: true }, () => {})") }],
        {},
      ), '转发 helper 的调用点仍按字面选项判').toHaveLength(1)
      // 细判的合成端（不经粗筛也能咬住）
      expect(concurrentViolations(parseTs(`describe('g', { se${'quential: false }, () => {})'}`)).length,
        '细判必须认套件 sequential:false').toBe(1)
      expect(hits, '这些文件同时用了 captureSinks 与 .concurrent —— 并发下写入无法归属，'
        + '要么改用句柄形态并把写入全部放进 cap.run()，要么去掉 .concurrent').toEqual([])
      // ⚠️ 白名单不得变成"永久豁免"：条目必须仍是真的豁免对象（文件存在、确实用了
      // `.concurrent`，且**登记的用例名与豁免清单逐一对得上**——多一个或少一个都算清单过期：
      // 少一个说明文件里新增了没被登记的并发用例，将来它被静默放行；多一个说明证据已删）。
      for (const rel of Object.keys(CONCURRENT_EXEMPT)) {
        expect(rel, 'CONCURRENT_EXEMPT 的键必须是 / 分隔（与上面的归一化一致）').not.toContain('\\')
        const p = join(SRC_TESTS, rel)
        expect(existsSync(p), `CONCURRENT_EXEMPT 里的 ${rel} 不存在（清单过期）`).toBe(true)
        const sfExempt = parsedOf(p)
        expect(sfExempt, `CONCURRENT_EXEMPT 里的 ${rel} 读不到`).toBeDefined()
        expect(concurrentTestNames(sfExempt!).length, `${rel} 的豁免必须仍对应一条真实并发用例`).toBeGreaterThan(0)
      }
      // ⚠️ **成员资格同样要查**（Codex 第五十轮 P2）：旧调用把豁免文件自己包成 entries 传入，
      // `found === undefined` 那条「不再是被扫描的迁移形态文件」永远走不到 —— 文件停用
      // `captureSinks` 后豁免会一直成立。这里传**真实扫描结果**，两条判据一起生效。
      expect(staleExemptions(migratedFiles(), CONCURRENT_EXEMPT),
        '豁免清单过期：文件 / 用例名 / 迁移形态任一与实际不符，请同步 CONCURRENT_EXEMPT').toEqual([])
    })

  it('用了 captureSinks 的文件，四类 hook 体里不得出现调度原语（含 beforeAll / 嵌套 afterAll）', { timeout: 120_000 },
    () => {
      // 规则：hook 体里**一律**不得出现调度原语（定时器 / 微任务）—— 它们不在用例的异步
      // 世代里（`alsGen` 上下文只在用例体），排的延迟写入落地时按「无上下文 = 当前世代」
      // 被接收，落进此时在跑的用例。需要延迟就写成模块级 helper，在 hook 里 `await helper()`。
      //
      // ⚠️ 为什么"一律禁"而不是"放过已 await 的"（PR#81 五轮审查的收敛结论）：要静态判断
      // 「这次调度会不会被 vitest 等到」，得同时看懂 await 的对象、promise 由谁敲定、
      // 有无提前 resolve、`.then` 链是否被交出去……CR 与 Codex 五轮里报出 15 种形态，
      // 每轮修完下一轮又从邻角冒出来 —— **静态近似堵不完**。规则化后判据可判定、零误报。
      //
      // 判据（AST）：hook 调用的实参子树里，任何**对调度原语名**的 CallExpression 都算。
      // 字符串里的同名文本（`const s = 'setTimeout('`）不算 —— 那是字面量；
      // 插值 / 注释里的真调用算（`${f(setTimeout(…))}` 确实排了一次调度）。
      // 边界（如实记录）：反射（`globalThis['set' + 'Timeout'](…)`）与 hook 转调的 helper
      // 内部排调度，静态看不出来 —— 后者要靠 reviewer 看 helper 的语义。
      const hits: string[] = []
      for (const { rel, sf } of migratedFiles()) {
        for (const v of hookSchedulingViolations(sf)) hits.push(`${rel}:${v.line} ${v.why}`)
      }
      expect(hits, '这些 hook 里直接排了调度（定时器 / 微任务）—— 它们不在用例的异步世代里，'
        + '延迟写入会落进之后正在跑的用例。把延迟逻辑写成模块级 helper，在 hook 里 `await helper()`').toEqual([])
    })

  it('判据本身不许退化：两条规则的双向自检（含各轮审查报出的全部形态）', () => {
    // ⚠️ 样本一律**拼**出来：本文件也在扫描范围内，字面量会让守卫扫到自己。
    const bt = (...parts: string[]): string => parts.join('')
    const ST = bt('set', 'Timeout')
    const H = bt('before', 'Each')

    // ⚠️ 下面两个辅助**直接调生产判据**（`hookSchedulingViolations` / `concurrentViolations`）
    // —— 不能在本测试里再抄一份。第一版就是抄的：把生产判据改坏（例如 hook 不再下潜实参）
    // 时自检仍然全绿，因为它测的是自己那份副本（2026-11-16 变异实测抓到的）。
    const hookHits = (src: string): string[] =>
      hookSchedulingViolations(parseTs(src)).map((v) => v.why.replace(/^hook 体里出现「/, '').replace(/」$/, ''))
    const concHits = (src: string): string[] => {
        const out: string[] = []
      for (const v of concurrentViolations(parseTs(src))) {
        if (v.why.startsWith('.concurrent')) out.push(`alias:${v.why.replace('.concurrent 修饰链：', '')}`)
        // 「求不出」一律归 unknown —— 判据按**为什么看不见**分了几种文案（无法静态解析 /
        // 无法静态求值 / 来自访问器 / 未知来源的键），自检只关心「不许放行」
        else if (COULD_NOT_SEE.some((s) => v.why.includes(s))) out.push('unknown')
        // 兜底必须带触发条件：任何既不是 `.concurrent`、也不含「看不清」文案的说明都是**新形态**，
        // 不能默认算成 `opt`（那样求值崩掉 / 文案改了都会静默变成「放行」）。
        else if (v.why.startsWith('选项对象 concurrent 为真') || v.why === '套件选项 sequential 为假') out.push('opt')
        else out.push(`未归类：${v.why}`)

      }
      return out
    }

    // —— hook 规则：四类 hook × 四种调度原语都必须命中 ——
    for (const hook of ['before', 'after']) {
      for (const kind of ['Each', 'All']) {
        expect(hookHits(`${bt(hook, kind)}(() => { ${ST}(w, 80) })`), `${hook}${kind}`)
          .toEqual([`${ST}(`])
      }
    }
    expect(hookHits(`${H}(() => setInterval(w, 80))`)).toEqual(['setInterval('])
    expect(hookHits(`${H}(() => queueMicrotask(w))`)).toEqual(['queueMicrotask('])
    expect(hookHits(`${H}(() => setImmediate(w))`)).toEqual(['setImmediate('])
    // 微任务的另两种写法（Codex PR#81 第二十轮 P2，探针复现 FRESHTAIL 串扰）
    expect(hookHits(`${H}(() => process.nextTick(() => { w() }))`), 'nextTick 是微任务').toEqual(['process.nextTick('])
    expect(hookHits(`${H}(() => { Promise.resolve().then(() => { w() }) })`), 'Promise.then 是微任务')
      .toEqual(['Promise.resolve.then('])
    expect(hookHits(`${H}(() => { Promise.resolve().finally(() => { w() }) })`), 'finally 同样是微任务')
      .toEqual(['Promise.resolve.finally('])
    expect(hookHits(`${H}(() => { Promise.reject(e).catch(() => { w() }) })`), 'catch 同样是微任务')
      .toEqual(['Promise.reject.catch('])
    expect(hookHits(`${H}(() => { new Promise((r) => r()).then(() => { w() }) })`), 'new Promise().then')
      .toEqual(['Promise.then('])
    // 不限于 `Promise` 基座（CodeRabbit PR#81 第二十二轮 minor）：任何链末段的 then/catch/finally
    expect(hookHits(`${H}(() => { slowOp().then(w) })`), '任意 Promise 链的 then').toEqual(['slowOp.then('])
    expect(hookHits(`${H}(() => { somePromise.finally(w) })`), '任意链的 finally').toEqual(['somePromise.finally('])
    // ⚠️ **同一策略覆盖两条链形态**（CR 第五十四轮 major #8）：未知基座分支早就把「被 hook
    // 直接 await 的 then/catch/finally」豁免，已知名字链却照报 —— `await pending.then(w)`
    // 是当场收口的合法写法，两种链不能给相反结论。
    expect(hookHits(`${H}(async () => { await pending.then(w) })`), '已知名字链被 await → 不收尾才算违规')
      .toEqual([])
    expect(hookHits(`${H}(async () => { await pending.catch(w); })`), '已知名字链 await catch').toEqual([])
    expect(hookHits(`${H}(() => { pending.then(w) })`), '未 await 的已知名字链照报').toEqual(['pending.then('])
    expect(hookHits(`${H}(() => { x.catch(w) })`), '任意链的 catch').toEqual(['x.catch('])
    // ⚠️ **命名回调按登记所在作用域解析**（CR 第六十四轮 major）：两个兄弟套件各声明一次
    // 同名 `setup` 时，整份文件查重看到两处声明、两个都不扫 —— 其中一处排了调度就整条漏掉。
    expect(hookHits(`describe('SD1', () => {\n  const setupA = () => { ${ST}(w, 80) }\n  beforeEach(setupA)\n})\ndescribe('SD2', () => {\n  const setupA = () => { console.log('ok') }\n  beforeEach(setupA)\n})`),
      '兄弟套件里同名回调按各自的作用域解析').toEqual([`${ST}(`])
    // ⚠️ **回调的本地别名**（CR 第六十五轮 major）：`const init = setup; beforeEach(init)` 登记的
    // 是同一个回调 —— 只看标识符的初始化器是函数时，别名整条漏扫。
    expect(hookHits(`const setupS = () => { ${ST}(w, 80) }\nconst initS = setupS\n${H}(initS)`),
      '本地别名的回调照常下钻').toEqual([`${ST}(`])
    // 反例：名字里只是恰好含 then 前缀的不是
    expect(hookHits(`${H}(() => { thenable(w) })`), 'thenable 不是 .then').toEqual([])
    // hook 登记本身经 `.call`（Codex PR#81 第二十四轮 P2）
    expect(hookHits(`${H}.call(null, () => { ${ST}(w, 50) })`), 'hook 经 .call 登记').toEqual([`${ST}(`])
    // 基座求不出名字时仍按末段回调方法判（`(pending ?? Promise.resolve()).finally(w)`）
    expect(hookHits(`${H}(() => { (pending ?? Promise.resolve()).finally(w) })`), '?? 基座的 finally')
      .toEqual(['?.finally('])
    // `.call` / `.apply` 只是调用方式，被调函数不变（Codex PR#81 第二十二轮 P2）
    // 报的是**剥掉 call/apply 之后**的名字（被调函数才是判据的主体）
    expect(hookHits(`${H}(() => { ${ST}.call(null, cb, 1) })`), 'setTimeout.call').toEqual([`${ST}(`])
    expect(hookHits(`${H}(() => { globalThis.${ST}.apply(null, [cb, 1]) })`), 'globalThis.setTimeout.apply')
      .toEqual([`globalThis.${ST}(`])
    // `await` 只算**直接**等待：`await ignore(x.then(w))` 等的是 ignore 的返回值，不是 w
    // （Codex PR#81 第二十五轮 P2，探针复现：旧判据跨过调用实参去找 await，把这种写法放行了）
    expect(hookHits(`${H}(async () => { await ignore((pending ?? Promise.resolve()).then(w)) })`),
      '跨一层调用的实参不算被等待').toEqual(['?.then('])
    // 未知基座分支同样先剥 call/apply（Codex PR#81 第二十五轮 P2）：末段是 `call` 时也要认出 `then`
    expect(hookHits(`${H}(() => { (pending ?? Promise.resolve()).then.call(pending, w) })`),
      '未知基座 + .call').toEqual(['?.then('])
    expect(hookHits(`${H}(() => { (pending ?? Promise.resolve())['catch'].apply(pending, [w]) })`),
      '未知基座 + 下标 + .apply').toEqual(['?.catch('])
    // 反例：普通 Promise 用法与无关的 .then 不是 hook 体里的延迟写入
    expect(hookHits(`${H}(async () => { await Promise.resolve() })`), 'await 不排异步尾巴').toEqual([])
    // 正控：helper 调用 / 字符串里的同名文本 / 别处的同名调用都不算（逐条对应审查报出的形态）
    expect(hookHits(`${H}(async () => { await delay(80) })`), 'await helper 应放过').toEqual([])
    expect(hookHits(`${H}(() => { const sample = "${ST}(" })`), '字符串里的调用名是数据').toEqual([])
    expect(hookHits(`${H}(() => { const re = /${ST}\\(/ })`), '正则里的调用名是数据').toEqual([])
    // 非空断言包装（Codex PR#81 第十二轮）：`setTimeout!(…)` 编译后照常调度
    expect(hookHits(`${H}(() => { ${ST}! (w, 80) })`)).toEqual([`${ST}(`])
    // 全局对象上的调度同样是调度（Codex PR#81 第十轮）
    expect(hookHits(`${H}(() => { globalThis.${ST}(w, 80) })`)).toEqual([`globalThis.${ST}(`])
    expect(hookHits(`${H}(() => { global.${ST}(w, 80) })`)).toEqual([`global.${ST}(`])
    // 字面量下标访问与点号同义（Codex PR#81 第十七轮 P2，探针复现漏检）：`globalThis['setTimeout'](…)`
    // 是**合法写法**、不是反射边界（反射是 `globalThis['set' + 'Timeout']`）。不认下标时
    // `calleeChain` 返回 undefined，这条 hook 直接放行 —— 等于把守卫绕过去。
    expect(hookHits(`${H}(() => { globalThis[${JSON.stringify(ST)}](w, 80) })`), '下标访问的全局调度')
      .toEqual([`globalThis.${ST}(`])
    expect(hookHits(`${H}(() => { window[${JSON.stringify(ST)}](w, 80) })`), 'window 下标访问').toEqual([`window.${ST}(`])
    // 逗号表达式取最右操作数（Codex PR#81 第十八轮 P2）：`(0, setTimeout)(…)` 就是 setTimeout，
    // 下行到 ES5 的模块引用也都是这个形态 —— 不穿透时 `calleeChain` 返回 undefined、守卫放行。
    expect(hookHits(`${H}(() => { (0, ${ST})(w, 1) })`), '逗号表达式里的调度').toEqual([`${ST}(`])
    // `.bind()` 后的立即调用（Codex PR#81 第二十七轮 P2，Node 实测两种形态都真的排了调度）
    expect(hookHits(`${H}.bind(null)(() => { ${ST}(w, 80) })`), 'hook 登记本身经 bind 后调用')
      .toEqual([`${ST}(`])
    expect(hookHits(`${H}(() => { ${ST}.bind(null)(w, 80) })`), 'hook 体内的调度原语经 bind 后调用')
      .toEqual([`${ST}(`])
    // 反例：只**创建**绑定函数、不调用 —— 不登记 hook、不排调度（Codex PR#81 第二十九轮 P2）
    expect(hookHits(`const registerZJ = ${H}.bind(null, () => { ${ST}(w, 80) })`), '只创建绑定函数不算 hook').toEqual([])
    // 未知基座 + `.bind()()`（Codex PR#81 第二十八轮 P2）：`(pending ?? P()).then.bind(p)(w)`
    expect(hookHits(`${H}(() => { (pending ?? Promise.resolve()).then.bind(pending)(w) })`),
      '未知基座的 then 经 bind 后调用').toEqual(['?.then('])
    // bind 的结果**外面套括号**再调用同样是调度（Codex PR#81 第三十轮 P2，Node 实测 `w` 照样在 hook 之后跑）
    expect(hookHits(`${H}(() => { ((pending ?? Promise.resolve()).then.bind(pending))(w) })`),
      '括号包住的 bind 结果被调用').toEqual(['?.then('])
    // `beforeEach.bind(null)(async () => { await ….then(w) })`：hook 自己 await 整条链 → 不算未等待。
    // ⚠️ `isHookName` 必须拿到**调用节点**才能确认 bind 的结果被调用（Codex PR#81 第三十轮 P2，
    // 旧实现不传，合法的绑定 hook 一律被判「未等待」）
    expect(hookHits(`${H}.bind(null)(async () => { await (pending ?? Promise.resolve()).then(w) })`),
      '绑定的 hook 自己 await 整条链').toEqual([])
    // ⚠️ **bind 结果再经 `.call` / `.apply` 调用**（CR 第四十五轮 major）：
    // `(p ?? Promise.resolve()).then.bind(p).call(null, w)` 同样在 hook 返回后跑 `w`。
    expect(hookHits(`${H}(() => { (pending ?? Promise.resolve()).then.bind(pending).call(null, w) })`),
      '未知基座 then 经 bind 再经 call').toEqual(['?.then('])
    // 反例：只创建绑定函数、不调用（后面没有调用）不是调度
    expect(hookHits(`${H}(() => { const bZ = (pending ?? Promise.resolve()).then.bind(pending) })`),
      '只创建绑定函数').toEqual([])
    // 反例：绑定的 hook **只创建不调用** → 不是 hook，里面什么都不判
    expect(hookHits(`const hookZC = ${H}.bind(null, () => { ${ST}(w, 80) })`), '绑定但不调用的 hook 不扫描').toEqual([])
    // hook 体内的调度原语经 bind 后再经 call/apply 调用（Codex PR#81 第三十二轮 P2，探针复现）
    // ⚠️ 断言只钉「该形态被报出、报一次」—— 可执行性即判据；具体链文案（`setTimeout(` / `setTimeout.bind(`）
    // 取决于 `callChain` 穿透的层数，不在这里钉住
    expect(hookHits(`${H}(() => { ${ST}.bind(null).call(null, w, 80) })`), '调度原语 bind 后经 call 调用')
      .toHaveLength(1)
    expect(hookHits(`${H}(() => { ${ST}.bind(null).apply(null, [w, 80]) })`), '调度原语 bind 后经 apply 调用')
      .toHaveLength(1)
    // 绑定的 hook 经 `.call` / `.apply` 执行同样是登记（Codex PR#81 第三十二轮 P2，Node 实测照常登记）
    expect(hookHits(`${H}.bind(null, () => { ${ST}(w, 80) }).call(null)`), '绑定的 hook 经 call 执行')
      .toEqual([`${ST}(`])
    expect(hookHits(`${H}.bind(null, () => { ${ST}(w, 80) }).apply(null, [])`), '绑定的 hook 经 apply 执行')
      .toEqual([`${ST}(`])
    // 直接 await 后**存进变量**同样算等到（Codex PR#81 第二十八轮 P2）
    expect(hookHits(`${H}(async () => { const r = await (pending ?? Promise.resolve()).catch(w); void r })`),
      'await 结果存入变量仍算等到').toEqual([])
    expect(hookHits(`${H}(async () => { let r; r = await (pending ?? Promise.resolve()).catch(w); void r })`),
      'await 结果声明后赋值仍算等到').toEqual([])
    // 脱离的 IIFE 里的 `await` **不**豁免 hook 调度（CodeRabbit PR#81 第二十七轮 minor）：
    // hook 既不返回也不 await 那个 IIFE，`w` 仍落在 hook 之后
    expect(hookHits(`${H}(() => { void (async () => { await (pending ?? Promise.resolve()).then(w) })() })`),
      'IIFE 内部的 await 不算 hook 等到了').toEqual(['?.then('])
    // 正例：hook 直接 await 整条链 → 当场收口（db.test 的 afterAll 清理写法）
    expect(hookHits(`${H}(async () => { await (pending ?? Promise.resolve()).catch(w) })`),
      'hook 自己 await 整条链').toEqual([])
    // 反例：动态键仍是已声明的反射边界（`['set' + 'Timeout']` 求不出静态名）
    expect(hookHits(`${H}(() => { globalThis[${JSON.stringify('set')} + ${JSON.stringify('Timeout')}](w, 1) })`),
      '反射拼接不在静态判据内（已声明的边界）').toEqual([])
    expect(hookHits(`${H}(() => { /* ${ST}(1) */ })`), '注释里的调用名是数据').toEqual([])
    expect(hookHits(`${bt('function', ' f() { ', ST, '(w, 1) } ', H, '(() => { f() })')}`),
      'hook 之外的同名调用不归本 hook').toEqual([])
    // 真调度在字符串拼接 / 插值 / 嵌套模板里同样算（不是字面量，是代码）
    expect(hookHits(`${H}(() => { const t = \`\${${ST}(w, 1)}\` })`), '模板插值里的调用是真调度').toEqual([`${ST}(`])
    const btick = String.fromCharCode(96)
    expect(hookHits(`${H}(() => { const t = \`\${${btick}b\${${'set'}${'Interval'}(w, 1)}\`}\` })`),
      '嵌套模板插值里的调用是真调度').toEqual(['setInterval('])

    // —— 并发规则：别名 / 选项对象 / 字符串键 / 链式登记 ——
    expect(concHits(`${bt('it.', 'concurrent("x", () => {})')}`)).toEqual(['alias:it.concurrent'])
    expect(concHits(`${bt('describe.', 'shuffle.concurrent("g", () => {})')}`)).toEqual(['alias:describe.shuffle.concurrent'])
    expect(concHits(`${bt('suite.', 'concurrent("s", () => {})')}`), 'suite 是 describe 的别名').toEqual(['alias:suite.concurrent'])
    // 基座是调用、尾巴是修饰名（Codex PR#81 第十二轮）：`it.skipIf(false).concurrent(…)`
    expect(concHits(`${bt('it.skipIf(false).', 'concurrent("q", () => {})')}`), '条件基座 + concurrent')
      .toEqual(['alias:it.skipIf.concurrent'])
    // 字面量下标访问与点号同义（Codex PR#81 第十七轮 P2，探针复现漏检）：不认下标时
    // `callChain` 返回 undefined，`.concurrent` 与选项位同时漏判 —— 守卫被"合法写法"绕过。
    expect(concHits(`${bt('it[', JSON.stringify('concurrent'), ']("x", () => {})')}`), '下标访问的并发修饰')
      .toEqual(['alias:it.concurrent'])
    // vitest 的**命名空间导入**同样是登记（CR 第五十三轮 major #5）：`import * as vt from 'vitest'`
    // 之后 `vt.it.concurrent(…)` / `vt.describe('x', { concurrent: true }, …)` 都是真登记。
    const nsIt = `import * as vt60 from 'vitest'\n`
    expect(concHits(`${nsIt}${bt('vt60.it.', 'concurrent("NS", () => {})')}`), '命名空间导入的并发修饰')
      .toEqual(['alias:it.concurrent'])
    expect(concHits(`${nsIt}${bt("vt60.describe('NS2', { con", 'current: true }, () => {})')}`), '命名空间导入的选项并发')
      .toEqual(['opt'])
    // 反例：别的模块的命名空间同名成员不是登记
    expect(concHits(`${bt('import * as vt61 from ', JSON.stringify('./my-helpers'))}\n${bt('vt61.it.', 'concurrent("NS3", () => {})')}`),
      '非 vitest 命名空间不算登记').toEqual([])
    expect(concHits(`${bt('it[', JSON.stringify('skipIf'), '](false).concurrent(' , '"q2", () => {})')}`),
      '下标基座 + 点号修饰').toEqual(['alias:it.skipIf.concurrent'])
    // 叠加修饰（CodeRabbit PR#81 第十三轮）：条件基座 + concurrent + each。
    // ⚠️ 必须**两层以上**穿透才咬人：`it.skipIf(false).concurrent(…)` 只穿一层也成立，
    // 用单层样本时「只穿一层」的变异会存活（变异实测）。
    expect(concHits(`${bt('it.skipIf(false).concurrent.each([1])', '("case", () => {})')}`), '叠加修饰')
      .toEqual(['alias:it.skipIf.concurrent.each'])
    expect(concHits(`${bt('it.runIf(a).concurrent.skip.each([1, 2])', '("case2", () => {})')}`), '三层叠加')
      .toEqual(['alias:it.runIf.concurrent.skip.each'])
    // ⚠️ 真正依赖**递归穿透**的是「链上没有 concurrent、并发只写在选项位」的外层调用：
    // 内层调用（表格层）自己不含 concurrent，不会被单独判中；只穿一层时外层链为 undefined。
    expect(concHits(`${bt('it.skipIf(false).each([1])', '("case3", { con', 'current: true }, () => {})')}`),
      '条件基座 + each + 选项位并发').toEqual(['opt'])
    // ⚠️ 去重键必须是**外层登记调用**，不是行号（CR 第四十四轮 major）：同一行里出现两条
    // 独立登记时，按行去重会把第二条整个吞掉 —— 若第一条恰好是白名单里的豁免项，第二条
    // 并发用例既不报违规、也不进白名单过期检查（它只数 `.concurrent` 那一条）。
    expect(concHits(`${bt("it.concurrent('J', () => {}); it('N', { con", 'current: true }, () => {})')}`),
      '同一行的两条独立登记都要报').toHaveLength(2)
    expect(concHits(`${bt("it('A', { con", 'current: true }, () => {})')}`)).toEqual(['opt'])
    expect(concHits(`${bt("it('B', { con", 'current: false }, () => {})')}`)).toEqual([])
    expect(concHits(`${bt("it('C', { 'con", "current': true }, () => {})")}`), '字符串键同属选项（Codex 第九轮）').toEqual(['opt'])
    // 计算键被括号 / 断言包装（Codex PR#81 第十二轮）：仍是静态字面量键
    expect(concHits(`${bt("it('C3', { [('con", "current')]: true }, () => {})")}`), '计算键 + 括号').toEqual(['opt'])
    expect(concHits(`${bt("it('C4', { ['con", "current' as const]: true }, () => {})")}`), '计算键 + 断言').toEqual(['opt'])
    expect(concHits(`${bt("describe('G3', { [('se", "quential')]: false }, () => {})")}`), '套件计算键 + 括号').toEqual(['opt'])
    // 计算键是**逗号表达式**（CR 第五十轮 major）：`[('con', 'current')]` 求值是 `'current'`，
    // 选项对象里没有 concurrent 键 → 确定是串行，不是「看不清」。旧判据剥完括号仍停在
    // BinaryExpression 上、报 unknown —— 保守方向没错，但这个形态**能**静态求出。
    expect(concHits(`${bt("it('C5', { [('con', 'current')]: true }, () => {})")}`), '逗号表达式键取最右').toEqual([])
    expect(concHits(`${bt("it('C6', { [('x', 'con", "current')]: true }, () => {})")}`), '逗号表达式键取最右（命中并发）').toEqual(['opt'])
    // 接入键（`it[(0, 'concurrent')]`）同样要按逗号表达式取最右（CR 第五十一轮 major）：
    // 声明侧（选项对象的计算键）与本处必须同一条解析，否则「合法写法」绕过整条链扫描。
    expect(concHits(`${bt('it[(0, ', JSON.stringify('concurrent'), ')]("C7", () => {})')}`), '逗号表达式接入键').toEqual(['alias:it.concurrent'])
    // 括号 / 断言包装不改变语义（Codex PR#81 第十轮）
    expect(concHits(`${bt("it('C2', { con", 'current: (true) }, () => {})')}`), '括号包装').toEqual(['opt'])
    // `sequential: false` 在套件上等价并发；`it` 上的同名键不算（不是套件选项）
    expect(concHits(`${bt("describe('G', { se", 'quential: false }, () => {})')}`), '套件 sequential:false').toEqual(['opt'])
    expect(concHits(`${bt("it('G2', { se", 'quential: false }, () => {})')}`)).toEqual([])
    // itBound 是 db.test.ts 的包装登记函数（Codex PR#81 第十轮）
    expect(concHits(`${bt("itBound('H', { con", 'current: true }, () => {})')}`), 'itBound 的选项原样转给 it').toEqual(['opt'])
    expect(concHits(`${bt("it('D', { [", "'concurrent']: true }, () => {})")}`), '计算键同属选项').toEqual(['opt'])
    expect(concHits(`${bt("it.each([1, 2])('x', { con", 'current: true }, () => {})')}`), '链式登记的选项在外层调用上').toEqual(['opt'])
    // 反例：执行体里的属性 / 表格里的属性 / 无关对象都不是选项
    // 标签模板形态的 each（Codex PR#81 第十轮）：it.each<反引号>a|b<反引号>(名, 选项, 体)
    // 标签模板形态的 each（Codex PR#81 第十轮）：标签模板 + 选项对象
    const tagSrc = bt('it.each', String.fromCharCode(96), 'a|b', String.fromCharCode(96), "('x', { con", 'current: true }, () => {})')
    expect(concHits(tagSrc), '标签模板的 each 登记').toEqual(['opt'])
    // 静态对象展开按属性顺序合并（Codex PR#81 第十八轮 P2，探针证实 Vitest 按合并后的值判并发）
    expect(concHits(`${bt("it('S1', { ...{ con", 'current: true } }, () => {})')}`), '静态展开的选项').toEqual(['opt'])
    expect(concHits(`${bt("describe('S2', { ...{ se", 'quential: false } }, () => {})')}`), '静态展开的套件选项').toEqual(['opt'])
    // 后写覆盖前写：`{ ...{ concurrent: true }, concurrent: false }` 实际是串行
    expect(concHits(`${bt("it('S3', { ...{ con", 'current: true }, con', 'current: false }, () => {})')}`),
      '展开后再写 false → 不是并发').toEqual([])
    // 展开源是变量（静态求不出）：**看不见就不许放行**（CodeRabbit PR#81 第二十三轮 minor）
    expect(concHits(`${bt("const o = { con", 'current: true }\nit(\'S4\', { ...o }, () => {})')}`),
      '变量展开无法确认未开并发 → 报违规').toEqual(['unknown'])
    // ⚠️ 未知展开**可能覆盖任何键** —— 它之前的已知值全部作废（Codex PR#81 第二十轮 P2 的**误报**：
    // `{ concurrent: true, ...opts }` 在 opts 含 `concurrent: false` 时实际串行，判成并发是错的）
    expect(concHits(`${bt("it('S5', { con", 'current: true, ...opts }, () => {})')}`),
      '未知展开之后的旧值不可信 → 报 unknown 而不是判成并发').toEqual(['unknown'])
    // 但同一个对象里**显式**声明串行（展开之后）就确定不并发
    expect(concHits(`${bt("it('S5b', { ...opts, con", 'current: false }, () => {})')}`),
      '显式 concurrent:false 收口').toEqual([])
    // 但未知展开**之后**的显式赋值重新确定值
    expect(concHits(`${bt("it('S6', { con", 'current: true, ...opts, con', 'current: true }, () => {})')}`),
      '未知展开之后的显式并发仍然可判').toEqual(['opt'])
    // 嵌套展开里的未知键同样可能覆盖**外层**的旧值（CodeRabbit PR#81 第二十一轮 minor）
    expect(concHits(`${bt("it('S8', { con", 'current: true, ...{ ...opts } }, () => {})')}`),
      '嵌套展开的未知键向外传播').toEqual(['unknown'])
    // 访问器的**静态计算键**同样只覆盖它自己那个键（Codex PR#81 第二十一轮 P2 的两侧）
    expect(concHits(`${bt("it('S9', { ...{ con", "current: true }, get ['con", "current']() { return false } }, () => {})")}`),
      // 展开给了 `concurrent: true`，但后面的 getter **后写覆盖**它、值运行时才知 → 未知
      '计算键访问器覆盖展开里的并发 → 未知').toEqual(['unknown'])
    expect(concHits(`${bt("it('S10', { con", "current: true, ...{ get ['timeout']() { return 1000 } } }, () => {})")}`),
      '别的键的访问器不得清掉并发').toEqual(['opt'])
    // 选项位是标识符（CodeRabbit PR#81 第二十四轮 minor）：能解析的按值判，解析不出的不许放行
    expect(concHits(`const optI1 = ${JSON.stringify({ concurrent: true })}\nit('I1', optI1, () => {})`),
      '顶层 const 的选项对象按值判').toEqual(['opt'])
    expect(concHits(`const optI2 = ${JSON.stringify({ concurrent: false })}\nit('I2', optI2, () => {})`),
      '顶层 const 的选项对象显式串行').toEqual([])
    expect(concHits(`const optI3 = { con${'current: true }'}\nit('I3', optI3, () => {})`),
      '顶层 const 的选项对象里写并发').toEqual(['opt'])
    expect(concHits(`import { optI4 } from './x'\nit('I4', optI4, () => {})`),
      '外部导入的选项对象无法解析').toEqual(['unknown'])
    expect(concHits(`it.skipIf(posixOnly)('I5', async () => {})`), 'skipIf 的条件不是选项').toEqual([])
    expect(concHits(`it.each(cases)('I6', async () => {})`), 'each 的表格不是选项').toEqual([])
    // 两种重载（Codex PR#81 第二十四轮 P2）
    expect(concHits(`it('O1', () => {}, ${JSON.stringify({ concurrent: true })})`), '执行体在前、选项在后').toEqual(['opt'])
    // 同一片段里声明 + 使用（解析只在本文件内，跨样本不共享）
    expect(concHits(`const optO2 = ${JSON.stringify({ concurrent: false })}\nit('O2', () => {}, optO2)`),
      '执行体在前、串行选项在后').toEqual([])
    // 写入使 const 初始值失效（同一文件里 optI2 未被写入 → 上一条仍按初始化值判）。
    // ⚠️ 判据按「写入的**目标**」写、不按写法（Codex PR#81 第二十五轮 P2 探针复现：
    // `Object.assign(opts, …)` 与 `opts['concurrent'] = …` 旧判据都不认，守卫把已被改成并发的
    // 选项当成串行**放行** —— 每一行都必须各自咬住一种写法，见同轮变异验证）。
    const W = JSON.stringify({ concurrent: false })
    expect(concHits(`const optW = ${W}\noptW.concurrent = true\nit('O3', optW, () => {})`),
      '属性写入后初始值不可信').toEqual(['unknown'])
    expect(concHits(`const optW2 = ${W}\noptW2['concurrent'] = true\nit('O3b', optW2, () => {})`),
      '下标写入与点号同义').toEqual(['unknown'])
    expect(concHits(`const optW3 = ${W}\nObject.assign(optW3, { concurrent: true })\nit('O3c', optW3, () => {})`),
      'Object.assign 的目标是第一个实参').toEqual(['unknown'])
    expect(concHits(`const optW4 = ${W}\nReflect.set(optW4, 'concurrent', true)\nit('O3d', optW4, () => {})`),
      'Reflect.set 的目标是第一个实参').toEqual(['unknown'])
    expect(concHits(`const optW5 = ${W}\nconst alias5 = optW5\nObject.assign(alias5, { concurrent: true })\nit('O3e', optW5, () => {})`),
      '别名写入打的是同一个对象').toEqual(['unknown'])
    expect(concHits(`const optW6 = ${W}\noptW6.concurrent ||= true\nit('O3f', optW6, () => {})`),
      '复合赋值也是写入').toEqual(['unknown'])
    // 反例：写入的是**别的**对象 / 只是读，初始值仍可信
    expect(concHits(`const optW7 = ${W}\nconst other7 = { concurrent: false }\nObject.assign(other7, { concurrent: true })\nit('O3g', optW7, () => {})`),
      '别的对象被写不影响本对象').toEqual([])
    expect(concHits(`const optW8 = ${W}\nconsole.log(optW8.concurrent)\nit('O3h', optW8, () => {})`),
      '只读不写').toEqual([])
    // 选项值同样要静态求值（Codex PR#81 第二十五轮 P2）：标识符常量按值判，别的表达式不许放行
    expect(concHits(`const enabled = true\nit('V1', { concurrent: enabled }, () => {})`),
      '布尔常量为真 → 并发').toEqual(['opt'])
    expect(concHits(`const disabled = false\nit('V2', { concurrent: disabled }, () => {})`),
      '布尔常量为假 → 串行').toEqual([])
    expect(concHits(`let mutable = true\nmutable = false\nit('V3', { concurrent: mutable }, () => {})`),
      '被写过的常量不可信').toEqual(['unknown'])
    expect(concHits(`it('V4', { concurrent: 1 > 0 }, () => {})`), '非字面量表达式无法静态求值').toEqual(['unknown'])
    // describe/suite 的 sequential 与 concurrent 同理
    expect(concHits(`const seqOff = false\ndescribe('V5', { sequential: seqOff }, () => {})`),
      'sequential 取常量假 → 等价并发').toEqual(['opt'])
    expect(concHits(`describe('V6', { get sequential() { return false } }, () => {})`),
      'sequential 来自访问器 → 值运行时才知道').toEqual(['unknown'])
    // 选项位不是对象字面量 / 常量：调用返回值、条件表达式都不许放行（Codex PR#81 第二十五轮 P2）
    expect(concHits(`const getOptions = () => ({ concurrent: true })\nit('V7', getOptions(), () => {})`),
      '调用返回值无法静态求值').toEqual(['unknown'])
    expect(concHits(`it('V8', condition ? { concurrent: true } : { concurrent: false }, () => {})`),
      '条件表达式两个分支都要看').toEqual(['unknown'])
    // 登记调用经 .call / .apply（Codex PR#81 第二十五轮 P2）：实参要按登记形态还原
    expect(concHits(`it.call(null, 'C1', { concurrent: true }, () => {})`), '.call 的登记实参').toEqual(['opt'])
    expect(concHits(`it.apply(null, ['C2', { concurrent: true }, () => {}])`), '.apply 的实参数组').toEqual(['opt'])
    expect(concHits(`it.call(null, 'C3', () => {})`), '.call 的合法串行登记').toEqual([])
    // 具名执行体：`function body() {}` / `const body = () => {}` 是执行体，不是选项（误报回归）
    expect(concHits(`function bodyFn() {}\nit('N1', bodyFn)`), '函数声明作执行体').toEqual([])
    expect(concHits(`const bodyAr = () => {}\nit('N2', bodyAr)`), '箭头常量作执行体').toEqual([])
    // 执行体在前时第 3 个才是选项：`bodyAr2` 在那里是**选项位**、求不出的标识符 → 不许放行
    expect(concHits(`const bodyAr2 = () => {}\nit('N3', () => {}, bodyAr2)`), '求不出的选项位').toEqual(['unknown'])
    expect(concHits(`const bodyAr3 = () => {}\nconst opt3 = { concurrent: false }\nit('N4', bodyAr3, opt3)`),
      '具名执行体 + 常量选项').toEqual([])
    // —— 第二十五轮 CR/Codex 的新形态 ——
    // 数字实参是**超时**不是选项（`@vitest/runner` 的 `parseArguments`：number → `{ timeout }`）
    expect(concHits(`it('T1', async () => {}, 40_000)\nconst oth = { con${'current: false }'}`),
      '数字超时不算选项（文件里别处有 concurrent 才走细判）').toEqual([])
    // ⚠️ 旧样本写成 4 个实参（`it(名, 选项, 执行体, 40000)`）—— Vitest 2.1.9 的登记函数签名是
    // `(name, optionsOrFn, optionsOrTest)`，第 4 个实参被**静默忽略**，样本自称的「超时与选项共存」
    // 并不成立（CR 第四十九轮 major 的追问；它同时声称两处样本有多余引号，实测模板求值后 0 解析诊断）。
    // 改成受支持的形态：选项在**第 3 位**、超时是选项里的 `timeout` 键。
    expect(concHits(`it('T2', () => {}, { con${'current: true, timeout: 40_000 }'})`), '选项在第 3 位（含 timeout 键）').toEqual(['opt'])
    // 写入 API 的名字链 / 调用方式都要还原（Codex 第二十五轮 P2）
    // ⚠️ **样本里被赋值的必须是对象字面量本身、不是 JSON 文本**：`JSON.stringify({concurrent:false})`
    // 的产物键带引号（`{"concurrent":false}`），后面的 `{ concurrent: true }` 是**不带引号**的键；
    // Vitest 里两者既然都能合并，判据也按「两种键写法同义」处理。首版样本用 JSON 文本 + 无引号键，
    // 判据在「无引号值没被认出来」时仍报 unknown，用例**假绿**（实测：把 concurrent 求值直接改成
    // 返回 false 也照样通过）。样本因此改用同一种键写法，并先钉住「两种键写法都认」。
    const Zq = '{ con' + 'current: false }'
    expect(concHits(`const oB = ${Zq}\nit('B0', { con${'current: true }'}, () => {})`), '无引号键同样按选项求值').toEqual(['opt'])
    expect(concHits(`const oQ1 = ${Zq}\nObject[${JSON.stringify('assign')}](oQ1, { con${'current: true }'})\nit('Q1', oQ1, () => {})`),
      '下标形式的 Object.assign').toEqual(['unknown'])
    // 反例（Q2b）：守卫只认写入 API 的**方法名**（`set`），`Reflect.set.call(…, otherQ2b, …)` 的目标是
    // `otherQ2b`，不能算写到 `oQ2b`。
    // ⚠️ 不要换成三段链 `Object.assign.call`：三段属性链在测试环境里可能读不出中间段（见
    // `writesThroughCallee` 的注释），那样对象会被判「无法静态解析」，反例就测不到「目标位置」了。
    expect(concHits(`const oQ2 = ${Zq}\nReflect.set.call(null, oQ2, ${JSON.stringify('concurrent')}, true)\nit('Q2', oQ2, () => {})`),
      '.call 的目标是第二个实参（thisArg 之后）').toEqual(['unknown'])
    // 反例：`.call` 写到**别的对象**上（`Reflect.set.call(null, otherQ2b, …)` 的 thisArg 是 null、
    // 目标是 `otherQ2b`）—— 目标位置取错（把 thisArg 当目标）时会误报违规，这条因此咬住位置。
    expect(concHits(`const oQ2b = ${Zq}\nconst otherQ2b = {}\nReflect.set.call(null, otherQ2b, ${JSON.stringify('concurrent')}, true)\nit('Q2b', oQ2b, () => {})`),
      '.call 写给别的对象不算写入（咬住位置）').toEqual([])
    // `.bind` 预绑定实参 + `.call`：`Object.assign.bind(null, o).call(null, x)` 真写到 **o**
    // （bind 的实参 1 起是预绑定实参）。两条一起钉住「预绑定实参要接上」与「目标位置不能被实参顶掉」。
    expect(concHits(`const oQ25 = ${Zq}\nObject.assign.bind(null, oQ25).call(null, { con${'current: true }'})\nit('Q25', oQ25, () => {})`),
      'bind 预绑定实参 + .call 的目标是预绑定的那个').toEqual(['unknown'])
    expect(concHits(`const oQ26 = ${Zq}\nconst otherQ26 = {}\nObject.assign.bind(null, otherQ26).call(null, { con${'current: true }'})\nit('Q26', oQ26, () => {})`),
      'bind 预绑定别的对象 → .call 的实参不是目标').toEqual([])
    // `.call` 的基座是**别的调用**（不是 `bind`）：看不出预绑定了什么 → 整条序列不可知、按写过。
    // 变异实测：把这一档改回「按本次实参判」后没有用例变红，才补了这条样本（Codex PR#81 第三十二轮）。
    expect(concHits(`const oQ26b = ${Zq};\nObject.assign({}, oQ26b).call(null, { con${'current: true }'})\nit('Q26b', oQ26b, () => {})`),
      '.call 的基座是普通调用 → 看不清').toEqual(['unknown'])
    // `.bind` 结果被调用时**调用实参**里的展开同样不可知（CR 第三十四轮 minor）
    expect(concHits(`const oQ37 = ${Zq};\nObject.assign.bind(null)(...[oQ37, { con${'current: true }'}])\nit('Q37', oQ37, () => {})`),
      '.bind 结果被调用，实参经展开').toEqual(['unknown'])
    // 脱离接收者的 `.call` 在运行时会抛错，静态守卫仍需安全扫描，按方法名保守判定。
    expect(concHits(`const oQ38 = ${Zq};\n(0, Object.assign.call)(null, oQ38, { con${'current: true }'})\nit('Q38', oQ38, () => {})`),
      '逗号表达式里的方法尾段不能让守卫崩溃').toEqual(['unknown'])
    expect(concHits(`const oQ39 = ${Zq};\nObject.assign.call.bind(Object.assign, null, oQ39)({ con${'current: true }'})\nit('Q39', oQ39, () => {})`),
      'call 本身被 bind（预绑定 thisArg 与目标）').toEqual(['unknown'])
    expect(concHits(`const oQ40 = ${Zq};\nObject.assign.bind(null).call(null, oQ40, { con${'current: true }'})\nit('Q40', oQ40, () => {})`),
      'bind(null) 后 .call 的第二个实参是目标').toEqual(['unknown'])
    // 反例钉住**目标位置**（Node 实测）：`Object.assign.call.bind(Object.assign, o, other)(…)` 写的是 `other`，
    // 选项对象只作内层 `.call` 的 thisArg —— bind 实参 2 是目标、实参 1 才是内层 thisArg。
    expect(concHits(`const oQ41 = ${Zq};\nconst otherQ41 = {}\nObject.assign.call.bind(Object.assign, oQ41, otherQ41)({ con${'current: true }'})\nit('Q41', oQ41, () => {})`),
      'call 被 bind、写的是实参 2 → 不算写入（咬住位置）').toEqual([])
    // 钉住**实参位置**：`Object.assign.apply.bind(Object.assign, null, [o, …])()` 真写到 o（Node 实测）；
    // 若把 bind 实参 2 当 thisArg 丢掉、或去读本次调用的实参当数组，这条就查不到目标。
    expect(concHits(`const oQ43 = ${Zq};\nObject.assign.apply.bind(Object.assign, null, [oQ43, { con${'current: true }'}])({ x: 1 })\nit('Q43', oQ43, () => {})`),
      'apply 被 bind、预绑定的实参数组里是目标').toEqual(['unknown'])
    expect(concHits(`const oQ42 = ${Zq};\nconst otherQ42 = {}\nObject.assign.apply.bind(Object.assign, null, [otherQ42, { con${'current: true }'}])({ x: 1 })\nit('Q42', oQ42, () => {})`),
      'apply 被 bind、预绑定的实参数组里是别的对象 → 不算写入').toEqual([])

    // 实参经**静态可展开的元组**（CR 第三十六轮 major）：`it('x', ...[{ concurrent: true }, fn] as const)`
    // 真是并发登记；展开里是别的对象 / 无法静态展开时按各自语义处理。
    expect(concHits(`const oQ46 = ${Zq};\nconst tupQ46 = [{ con${'current: true }'}, () => {}] as const\n(it as any)('Q46', ...tupQ46)\nit('Q46', oQ46, () => {})`),
      '展开元组里的选项对象').toEqual(['opt'])
    expect(concHits(`const oQ47 = ${Zq};\nconst tupQ47 = [{ se${'quential: true }'}, () => {}] as const\n(it as any)('Q47', ...tupQ47)\nit('Q47', oQ47, () => {})`),
      '展开元组里是串行选项 → 不算并发').toEqual([])
    expect(concHits(`const oQ48 = ${Zq};\nconst restQ48 = () => [{ con${'current: true }'}]\nit('Q48', ...restQ48())\nit('Q48', oQ48, () => {})`),
      '展开来自函数调用 → 看不清').toEqual(['unknown'])

    // 写入目标是**逗号表达式**时取最右操作数（CR 第三十五轮 minor）：`(0, o)` 写的就是 o；
    // `(o, other)` 写的是别的对象 —— 两侧各一条，咬住「取哪一侧」。
    expect(concHits(`const oQ44 = ${Zq};\nObject.assign((0, oQ44), { con${'current: true }'})\nit('Q44', oQ44, () => {})`),
      '写入目标是逗号表达式的最右操作数').toEqual(['unknown'])
    expect(concHits(`const oQ45 = ${Zq};\nconst otherQ45 = {}\nObject.assign((oQ45, otherQ45), { con${'current: true }'})\nit('Q45', oQ45, () => {})`),
      '逗号表达式最右是别的对象 → 不算写入').toEqual([])
    // 展开的实参：`Object.assign(...[o, {…}])` 的展开元素里含目标 —— 目标位置看不出来，按写过（unknown）。
    // 展开的实参里有没有目标都看不出来（展开数组是变量 / 字面量同理）—— 一律按写过。
    expect(concHits(`const oQ28 = ${Zq}\nconst argsQ28 = [oQ28, { con${'current: true }'}] as const\nObject.assign(...argsQ28)\nit('Q28', oQ28, () => {})`),
      '展开数组里的目标（经变量）').toEqual(['unknown'])
    // `.call` 分支同样要看展开（CodeRabbit PR#81 第三十二轮 minor）：`Object.assign.call(null, ...[o, {…}])`
    expect(concHits(`const oQ32 = ${Zq}\nObject.assign.call(null, ...[oQ32, { con${'current: true }'}])\nit('Q32', oQ32, () => {})`),
      '.call 的实参经展开').toEqual(['unknown'])
    // 被调用的 `.bind`（预绑定实参）里的展开同样不可知（只创建不调用的 bind 见下方样本，不算写入）
    expect(concHits(bt('const oQ33 = ', Zq, ';', '\nconst fQ33 = Object.assign.bind(null, oQ33, { con', 'current: true })', '\nfQ33()', "\nit('Q33', oQ33, () => {})").replace('Zq', Zq)),
      '绑定函数变量被调用：预绑定实参静态看不见，按边界放过').toEqual([])

    // 只创建、**不调用**的 `bind` 不是写入（Codex PR#81 第三十二轮 P2）；展开形态同样不算
    expect(concHits(`const oQ34 = ${Zq}\nconst fQ34 = Object.assign.bind(null, oQ34, { con${'current: true }'})
it('Q34', oQ34, () => {})`),
      '只创建绑定函数不算写入').toEqual([])
    expect(concHits(`const oQ35 = ${Zq}\nconst fQ35 = Object.assign.bind(null, ...[oQ35, { con${'current: true }'}])\nit('Q35', oQ35, () => {})`),
      '只创建绑定函数（展开实参）同样不算写入').toEqual([])
    // 执行体放在 `.apply` 的实参数组里：`it.apply(null, [名, {…}, 体])` 的执行体不得被当成选项
    expect(concHits(`it.apply(null, ['Q36', { con${'current: true }'}, () => {}])`),
      '.apply 实参数组里的执行体').toEqual(['opt'])
    // 循环赋值目标：`for (oQ30.concurrent of [true])` 改写选项；反例是写到别的对象
    expect(concHits(`const oQ30 = ${Zq}\nfor (oQ30.concurrent of [true]) {}\nit('Q30', oQ30, () => {})`),
      'for-of 右侧给选项赋值').toEqual(['unknown'])
    expect(concHits(`const oQ31 = ${Zq}\nconst otherQ31 = {}\nfor (otherQ31.concurrent of [true]) {}\nit('Q31', oQ31, () => {})`),
      'for-of 写给别的对象不算写入').toEqual([])
    expect(concHits(`const oQ29 = ${Zq}\nconst otherQ29 = {}\nObject.assign(...[otherQ29, { con${'current: true }'}])\nit('Q29', oQ29, () => {})`),
      '展开数组里的目标不是它 —— 保守同样按写过').toEqual(['unknown'])
    // 两种取法在首轮变异里都通过（`null` 永远不是别名 —— 等价变异，不是真覆盖）。
    expect(concHits(`const oQ3 = ${Zq}\nObject.assign.apply({}, [oQ3, { con${'current: true }'}])\nit('Q3', oQ3, () => {})`),
      'Object.assign.apply 的数组是第二个实参').toEqual(['unknown'])
    // 反例：`.apply` 写给**别的**对象 —— 目标位置取错（指向 thisArg）时会保守报违规，这行因此
    // 咬得住实参位置的变异（Codex 第二十五轮 P2）
    expect(concHits(`const oQ6 = ${Zq}\nconst otherQ6 = { x: 1 }\nObject.assign.apply(null, [otherQ6, { con${'current: true }'}])\nit('Q6', oQ6, () => {})`),
      'apply 写给别的对象不算写入').toEqual([])
    // 建立别名本身**不是**写入（Codex 第二十五轮 P2 的误报）
    expect(concHits(`const oQ4 = ${Zq}\nconst aliasQ4 = oQ4\nit('Q4', oQ4, () => {})`),
      '只建别名不改值').toEqual([])
    // 别名经**赋值**建立（CodeRabbit PR#81 第二十六轮 minor，序列可复现）
    expect(concHits(`const oQ7 = ${Zq}\nlet aliasQ7\naliasQ7 = oQ7\naliasQ7.concurrent = true\nit('Q7', oQ7, () => {})`),
      '赋值建立的别名同样写穿原对象').toEqual(['unknown'])
    expect(concHits(`const oQ8 = ${Zq}\nlet aliasQ8\naliasQ8 = oQ8\nit('Q8', oQ8, () => {})`),
      '只赋值建立别名、不改值 → 仍可信').toEqual([])
    // 重赋值**原名自己**同样是写入（CodeRabbit PR#81 第二十七轮 minor）：`opts = opts.next!` 之后
    // 登记拿到的是另一个对象，静态保留的 `concurrent: false` 已经过时
    expect(concHits(bt('const oQ10 = { con', 'current: false, next: { con', "current: true } }\noQ10 = oQ10.next!\nit('Q10', oQ10, () => {})")),
      '原绑定被重赋值 → 初始值作废').toEqual(['unknown'])
    // 解构赋值写穿别名（CodeRabbit PR#81 第二十八轮 minor）
    expect(concHits(bt('let optQD = ', 'Zq', '\n;[optQD] = [{ con', 'current: true }]\nit(\'QD\', optQD, () => {})').replace('Zq', Zq)),
      '数组解构赋值是写入').toEqual(['unknown'])
    expect(concHits(bt('let optQE = ', 'Zq', '\n;({ a: optQE } = { a: { con', 'current: true } })\nit(\'QE\', optQE, () => {})').replace('Zq', Zq)),
      '对象解构赋值是写入').toEqual(['unknown'])
    // 名字链求不出 ≠ 没写入（Codex PR#81 第二十七轮 P2，Node 实测 `(w ?? Reflect).set(…)` 真的写）
    expect(concHits(`${bt('const oQ11 = ', 'Zq', ';')}\n(flagQ11 ?? Reflect).set(oQ11, ${JSON.stringify('concurrent')}, true)\nit('Q11', oQ11, () => {})`.replace('Zq', Zq)),
      '名字链求不出时按静态尾段 + 目标实参判').toEqual(['unknown'])
    // `import { opts as undefined }` 让 `undefined` 不再是全局值（Codex PR#81 第二十八轮 P2）
    expect(concHits(bt('import { opts as undefined } from \'./opts\'\nit(\'QU3\', undefined, () => {})')),
      '被导入遮蔽的 undefined 不是空选项').toEqual(['unknown'])
    // 对象**方法**的键（Codex PR#81 第二十八轮 P2）：`{ [key]() {} }` 的值是函数（真值），Vitest 照常并发
    expect(concHits(bt('const keyQM: string = ', JSON.stringify('concurrent'), '\nit(\'QM\', { [keyQM]() {} }, () => {})')),
      '未知计算键方法 → 看不清').toEqual(['unknown'])
    expect(concHits(bt('const keyQN: string = ', JSON.stringify('concurrent'), '\nit(\'QN\', { se', 'quential: true, [keyQN]() {} }, () => {})')),
      '未知计算键方法同样作废旧值').toEqual(['unknown'])
    // ⚠️ 样本必须用 `;` **终止**常量声明（Codex PR#81 第三十轮 P2）：下一行以 `(` 开头时，
    // TypeScript 把它解析成「对对象字面量的调用」（ASI 不插分号），initializer 成了 CallExpression
    // —— 这些样本原先判绿的**真实原因**是初始值解析不出，而不是写入判据命中，变异杀不死。
    // 下标形式的 bind / 未知基座的 bind / 全局宿主前缀（Codex PR#81 第二十九轮 P2，Node 实测均写入）

    expect(concHits(bt('const oQ18 = ', Zq, ';', '\nObject[', JSON.stringify('assign'), "][", JSON.stringify('bind'), '](null)(oQ18, { con', 'current: true })', "\nit('Q18', oQ18, () => {})")),
      '下标形式的 Object.assign.bind').toEqual(['unknown'])
    expect(concHits(bt('const oQ19 = ', 'Zq', ';', '\n(writerQ19 ?? Reflect).set.bind(null)(oQ19, ', JSON.stringify('concurrent'), ', true)', "\nit('Q19', oQ19, () => {})").replace('Zq', Zq)),
      '未知基座 + bind').toEqual(['unknown'])
    expect(concHits(bt('const oQ20 = ', 'Zq', ';', '\nglobalThis.Object.assign(oQ20, { con', 'current: true })', "\nit('Q20', oQ20, () => {})").replace('Zq', Zq)),
      'globalThis 前缀归一化').toEqual(['unknown'])
    expect(concHits(bt('const oQ21 = ', 'Zq', ';', '\nglobalThis.Object.assign(otherQ21, { con', 'current: true })', "\nit('Q21', oQ21, () => {})").replace('Zq', Zq)),
      'globalThis 前缀下写别的对象不影响本对象').toEqual([])
    // `.bind` 的预绑定实参（CodeRabbit PR#81 第二十九轮 minor，Node 实测写入）
    expect(concHits(bt('const oQ17 = ', 'Zq', ';', '\nObject.assign.bind(null, oQ17)({ con', 'current: true })', "\nit('Q17', oQ17, () => {})").replace('Zq', Zq)),
      'bind 预绑定的实参排在调用实参之前').toEqual(['unknown'])
    // 已知基座 + `.bind(null)(…)` 立即调用（Codex PR#81 第二十八轮 P2，Node 实测写入）
    expect(concHits(bt('const oQ16 = ', 'Zq', ';', '\nObject.assign.bind(null)(oQ16, { con', 'current: true })', "\nit('Q16', oQ16, () => {})").replace('Zq', Zq)),
      'Object.assign.bind(null)(…) 是写入').toEqual(['unknown'])
    // `.bind` 预绑定 + `.call` / `.apply`：目标仍是预绑定的那个（Codex PR#81 第三十轮 P2）
    expect(concHits(bt('const oQ22 = ', 'Zq', ';', "\nObject.assign.bind(null, oQ22).call(null, { con", 'current: true })', "\nit('Q22', oQ22, () => {})").replace('Zq', Zq)),
      'bind 预绑定 + call').toEqual(['unknown'])
    expect(concHits(bt('const oQ23 = ', 'Zq', ';', "\nObject.assign.bind(null, oQ23).apply(null, [{ con", 'current: true }])', "\nit('Q23', oQ23, () => {})").replace('Zq', Zq)),
      'bind 预绑定 + apply').toEqual(['unknown'])
    // 名字链求不出 + 经 `.call`（CodeRabbit PR#81 第二十八轮 minor，Node 实测真的写）
    expect(concHits(`${bt('const oQ14 = ', 'Zq', ';')}\n(flagQ14 ?? Reflect).set.call(null, oQ14, ${JSON.stringify('concurrent')}, true)\nit('Q14', oQ14, () => {})`.replace('Zq', Zq)),
      '未知基座 + .call 的目标是实参 1').toEqual(['unknown'])
    expect(concHits(`${bt('const oQ15 = ', 'Zq', ';')}\n(flagQ15 ?? Reflect).set.apply(oQ15, [oQ15, ${JSON.stringify('concurrent')}, true])\nit('Q15', oQ15, () => {})`.replace('Zq', Zq)),
      '未知基座 + .apply 的数组是第二个实参').toEqual(['unknown'])
    // ⚠️ 位置对照组（CodeRabbit PR#81 第二十九轮 major）：目标只在**实参数组**里、thisArg 是别的对象
    // → 仍是写入；反过来 thisArg 是 oQ15b、数组里是别的对象 → 不是写入。两组一起钉住位置。
    expect(concHits(`${bt('const oQ15b = ', 'Zq', ';')}\nconst otherQ15b = {}\n(flagQ15b ?? Reflect).set.apply(otherQ15b, [oQ15b, ${JSON.stringify('concurrent')}, true])\nit('Q15b', oQ15b, () => {})`.replace('Zq', Zq)),
      '目标在实参数组里（thisArg 是别的对象）').toEqual(['unknown'])
    expect(concHits(`${bt('const oQ15c = ', 'Zq', ';')}\nconst otherQ15c = {}\n(flagQ15c ?? Reflect).set.apply(oQ15c, [otherQ15c, ${JSON.stringify('concurrent')}, true])\nit('Q15c', oQ15c, () => {})`.replace('Zq', Zq)),
      '目标只在 thisArg 里 → 不是对它的写入').toEqual([])
    // 反例：尾段不是写入 API，或目标是别的对象 → 不得作废
    expect(concHits(`${bt('const oQ12 = ', 'Zq', ';')}\nconst loggerQ12 = { info: (x: unknown) => x }\n(writerQ12 ?? loggerQ12).info(oQ12)\nit('Q12', oQ12, () => {})`.replace('Zq', Zq)),
      '求不出名字的无关调用').toEqual([])
    expect(concHits(`${bt('const oQ13 = ', 'Zq', ';')}\nconst otherQ13 = {}\n(writerQ13 ?? Reflect).set(otherQ13, ${JSON.stringify('concurrent')}, true)\nit('Q13', oQ13, () => {})`.replace('Zq', Zq)),
      '求不出名字但目标不是本对象').toEqual([])
    // 无关调用不得让初始值作废（CodeRabbit PR#81 第二十六轮 minor：`.apply` 的保守分支
    // 原先在 `isWriteApi` 判断之前就 `return true`）
    expect(concHits(`const oQ9 = ${Zq}\nconst noopQ9 = (a: unknown) => a\nnoopQ9.apply(null, argsQ9)\nit('Q9', oQ9, () => {})`),
      '无关的 .apply 不影响选项初始值').toEqual([])
    // 第三实参是能静态解析成对象的常量（CodeRabbit PR#81 第二十八轮 minor）
    expect(concHits(bt('import { handlerZF } from \'./x\'\nconst optsZF = { con', "current: false }\nit('ZF', handlerZF, optsZF)")),
      '执行体来自导入、第三位是常量对象').toEqual([])
    expect(concHits(bt('import { handlerZG } from \'./x\'\nconst optsZG = { con', "current: true }\nit('ZG', handlerZG, optsZG)")),
      '第三位常量对象里的显式并发仍要判').toEqual(['opt'])
    // 执行体来自导入、第三实参是显式对象（Codex PR#81 第二十七轮 P2，Vitest 按 parseArguments
    // 「第三实参是对象优先」登记）：不得把 handler 当选项报红
    expect(concHits(bt('import { handlerZD } from \'./x\'\nit(\'ZD\', handlerZD, { con', 'current: false })')),
      '执行体来自导入、选项在第三位').toEqual([])
    expect(concHits(bt('import { handlerZE } from \'./x\'\nit(\'ZE\', handlerZE, { con', 'current: true })')),
      '执行体来自导入、第三位显式并发仍要判').toEqual(['opt'])
    // 执行体来自导入 + 第三实参是数字超时（Codex PR#81 第二十九轮 P2）
    expect(concHits(bt('import { handlerZH } from \'./x\'\nit(\'ZH\', handlerZH, 40_000)\nconst othZH = { con', 'current: false }')),
      '导入执行体 + 数字超时').toEqual([])
    // describe 回调里声明的具名执行体（同轮 P2）
    // ⚠️ 必须是 `it(名, {…}, 执行体)` 形态：判断「首个剩余实参是不是执行体」正是这条行为的
    // 唯一入口。曾写成 `it('ZK', bodyZK)`（选项缺省），那样 `rest[0]` 不论能不能解析成函数，
    // 都会被当成选项去判、又从没 concurrent 键 → 恒不违规，变异杀不死（2026-11-17 实测）。
    // 两实参形态 `it(名, 执行体)` 是 `functionBinding` 的**唯一**入口（三实参形态由
    // `thirdResolvesToObject` 先接走）。选项对象形态 `it(名, {…}, 体)` 另验。
    expect(concHits(bt('const regZK = () => { const bodyZK = () => {}; it(\'ZK\', bodyZK) }\nvoid regZK\nconst othZK = { con', 'current: false }')),
      'IIFE/函数体里声明的执行体').toEqual([])
    expect(concHits(bt('const regZL = () => { const bodyZL = () => {}; it(\'ZL\', { con', 'current: true }, bodyZL) }\nvoid regZL\nconst othZL = { con', 'current: false }')),
      '函数体里声明的执行体 + 第三位并发选项').toEqual(['opt'])
    // 「options-first」两实参形态：`it(名, 选项)` 是合法登记（只请求选项、无执行体）。内层声明的
    // 选项对象**解不开**（`staticBindingInitializer` 只认唯一同名声明、且按设计更保守）→ 必须
    // 落 unknown、不许放行 —— 否则就是把「可能开了并发」当成「没开」
    // ⚠️ 本条**不举证**「具名执行体不限顶层作用域」那条实现：实测 `functionBinding` 返回 false
    // 时 `optZM` 照样落进选项判据并给出 unknown（不放行），把 `visit(sf)` 改成只走顶层语句、
    // 或把命中改成立即 return，本文件输出都**完全相同**（2026-11-18 逐个变异核对）。
    // 它保留的是「内层声明的选项对象不许被放行」这条行为；实现里那两处注释的变异可杀性
    // 如实记为**未覆盖**，不在这里凑数。
    expect(concHits(bt('const regZM = () => { const optZM = { timed', 'out: 1 }; it(\'ZM\', optZM) }\nvoid regZM')),
      '函数体里声明、解不开的选项对象').toEqual(['unknown'])
    // 数字**常量**也是超时（Codex PR#81 第二十七轮 P2，Vitest 实测照常登记串行）
    expect(concHits(bt('const TEST_TIMEOUT = 40000\nit(\'ZT\', () => {}, TEST_TIMEOUT)\nconst othZT = { con', 'current: false }')),
      '数字常量超时不算选项').toEqual([])
    // 展开实参**不能**抹掉它之前的显式选项（CodeRabbit PR#81 第二十七轮 minor）：
    // `it('x', { concurrent: true }, ...([fn] as const))` 展开后按 `it(名, 选项, 体)` 登记，仍并发
    expect(concHits(bt("it('QV', { con", 'current: true }, ...([() => {}] as const))')),
      '展开之前的显式选项照常判').toEqual(['opt'])
    // `it('x', undefined, fn)` 是合法的空选项重载（同轮 minor，探针核对 parseArguments）
    expect(concHits(`it('QU', undefined, () => {})`), 'undefined 选项位是空选项').toEqual([])
    expect(concHits(`it('QU2', void 0, () => {})`), 'void 0 同样空选项').toEqual([])
    // 局部别名写穿同一个对象（Codex 第二十五轮 P2）
    // ⚠️ 中间必须隔一层：别名与写入若相邻成 `const a = o; Object.assign(a, …)`，`a` 会自己出现在
    // `o` 的别名集里（它是 `const a = o` 的**被声明名**）——「只收顶层别名」的变异照样通过（等价变异）。
    // 隔一层 `describe` 回调之后，`a` 只在作用域内部被声明，顶层扫描看不见它。
    expect(concHits(`const oQ5 = ${Zq}\ndescribe('g', () => { const aliasQ5 = oQ5\n  describe('h', () => { Object.assign(aliasQ5, { con${'current: true }'}) }) })\nit('Q5', oQ5, () => {})`),
      '作用域内的别名').toEqual(['unknown'])
    // ⚠️ 原型分支里的**未知展开**必须传播（CR 第四十五轮 major）：`__proto__: { ...inherited }`
    // 的继承键静态看不见（inherited 可能带 concurrent），旧实现丢掉了内层的 mayHaveUnknown。
    expect(concHits(`const inheritedQ45 = { con${'current: true }'}\ndescribe('P45', { __proto__: { ...inheritedQ45 } }, () => {})`),
      '原型分支里的未知展开 → 看不清').toEqual(['unknown'])
    // 反例：已知自有键盖过继承值，照常判（不能被上面的传播误伤）
    expect(concHits(`const inh45 = { con${'current: true }'}\ndescribe('P46', { __proto__: { ...inh45 }, con${'current: false }'}, () => {})`),
      '自有键盖过原型').toEqual([])
    // ⚠️ 命名导入别名（`import { it as check }`）同样是登记（CR 第四十五轮 major）
    expect(concHits(`import { it as check45 } from ${JSON.stringify('vitest')}\ncheck45('X45', { con${'current: true }'}, () => {})`),
      'vitest 命名导入别名').toEqual(['opt'])
    // 反例：非 vitest 来源的同名函数不是登记
    expect(concHits(`function localIt(n, o, f) { return [n, o, f] }\nlocalIt('Y45', { con${'current: true }'}, () => {})`),
      '本地同名函数不是登记').toEqual([])
    // ⚠️ 解构别名（`const [alias] = [opts]`）同样写穿（CR 第四十五轮 major）
    expect(concHits(`const oD45 = ${Zq}\nconst [alias45] = [oD45]\nalias45['concurrent'] = true\nit('D45', oD45, () => {})`),
      '数组解构别名写穿').toEqual(['unknown'])
    // ⚠️ hook 的**命名导入别名**同样是 hook（CR 第四十七轮 major）
    expect(hookHits(`import { before${'Each as setup47 } from '}${JSON.stringify('vitest')}\nsetup47(() => { ${ST}(w, 80) })`),
      'vitest hook 命名导入别名').toEqual([`${ST}(`])
    // 反例：本地同名函数不是 hook
    expect(hookHits(`function setup47b(fn) { return fn }\nsetup47b(() => { ${ST}(w, 80) })`),
      '本地同名函数不是 hook').toEqual([])
    // ⚠️ rest 参数必须**在作用域里**（CR 第四十七轮 major）：模块级元组 + 无关函数里的 `...rest`
    // 不能让登记被当成转发边界放行
    // ⚠️ 结论是 `unknown` 而不是 `opt`：同名绑定出现两次（模块级元组 + 无关函数的 rest 参数），
    // `staticBindingInitializer` 按保守侧作废旧值 —— 关键是**不得放行**（旧实现把整条登记当成
    // 转发边界、返回空列表）。
    expect(concHits(`const args47 = [{ con${'current: true }' }, () => {}]\nfunction unrelated47(...args47) { return args47 }\nit('R47', ...args47)`),
      'rest 边界必须按作用域解析（看不清就不放行）').toEqual(['unknown'])
    // 真正的转发 helper（本函数的 rest 参数）仍按边界放行
    expect(concHits(`function fwd47(name, ...rest47) { return it(name, ...rest47) }\nfwd47('R48', () => {})`),
      '本函数的 rest 参数是真边界').toEqual([])
    // 套件上显式 `sequential: true` 是串行收口（Codex 第二十五轮 P2）
    expect(concHits(`describe('Q9', { ...optsQ, se${'quential: true }, () => {})'}`),
      'sequential:true 收口未知展开').toEqual([])
    // —— 第五十轮 Codex 报出的三处守卫缺口（每条都是「判据看不见 → 静默放行」）——
    // ① `Object.setPrototypeOf(opts, { concurrent: true })` 换掉原型：Vitest 的套件读的是
    //    合并后对象的 `options.concurrent`（原型链上的值同样生效，见上方 `__proto__` 那段），
    //    而写入 API 名单里没有 `setPrototypeOf` → 对象仍被当成 `{}`、静默放行。
    expect(concHits(`const oP50 = {}\nObject.setPrototypeOf(oP50, { con${'current: true }'})\ndescribe('P50', oP50, () => {})`),
      'setPrototypeOf 换原型同样是写入').toEqual(['unknown'])
    expect(concHits(`const oR50 = {}\nReflect.setPrototypeOf(oR50, { con${'current: true }'})\ndescribe('R50', oR50, () => {})`),
      'Reflect.setPrototypeOf 同属写入 API').toEqual(['unknown'])
    // ② 块作用域里声明了与**外层 rest 参数同名**的局部绑定：展开的不再是 rest 边界，
    //    而是那个数组 —— 旧判据沿祖先链找到外层 `...args` 就当转发边界放行。
    expect(concHits(`function sh50(...args50) {\n  {\n    const args50 = [{ con${'current: true }'}, () => {}]\n    it('S50', ...args50)\n  }\n}`),
      '被局部遮蔽的 rest 名不是转发边界').toEqual(['unknown'])
    // 只在**更近的函数签名**里遮蔽：外层 `...args51`、内层普通参数 `args51` —— 展开的是内层
    // 那个普通参数（一个真数组，不是转发边界），不许顺着祖先链认成外层的 rest。
    expect(concHits(`function outer51(...args51) {\n  function inner51(args51: unknown[]) {\n    it('S51', ...args51)\n  }\n}`),
      '更近的同名普通参数遮蔽外层 rest').toEqual(['unknown'])
    // ③ 套件同时写 `concurrent: true` 与 `sequential: true`：Vitest 的
    //    `isConcurrentSpecified / isSequentialSpecified` 两段化简后 `options.concurrent = isConcurrent && !isSequential`
    //    → **串行**。旧判据先看 concurrent、直接报违规（合法串行套件被判红）。
    expect(concHits(`describe('T50', { con${'current: true, sequential: true }'}, () => {})`),
      'sequential:true 压过 concurrent:true（Vitest 解析为串行）').toEqual([])
    // ④ 别名经**解构赋值**建立（CR 第五十轮 major）：`let a; [a] = [opts]` 之后写 `a.concurrent`
    //    写穿的是 opts。旧收集只认「声明初始化」与「左侧是 Identifier」的赋值 —— 左侧是数组 /
    //    对象字面量的解构赋值整个跳过，`a` 从未进入别名集，守卫把被改成并发的选项当串行放行。
    expect(concHits(`const oD50 = { con${'current: false }'}\nlet aD50\n;[aD50] = [oD50]\naD50.concurrent = true\nit('D50', oD50, () => {})`),
      '数组解构赋值同样建立别名').toEqual(['unknown'])
    expect(concHits(`const oD51 = { con${'current: false }'}\nlet aD51\n;({ x: aD51 } = { x: oD51 })\naD51.concurrent = true\nit('D51', oD51, () => {})`),
      '对象解构赋值同样建立别名').toEqual(['unknown'])
    // ⑤ 调度原语经**模块导入**改名（CR 第五十轮 major）：`import { setTimeout as later } from 'node:timers'`
    //    运行时就是同一个函数；旧判据只把 `vitest` 的 hook 导入还原成原名，timer 模块的别名整个漏掉。
    expect(hookHits(bt("import { ", ST, " as later52 } from 'node:timers'\n", H, '(() => { later52(w, 80) })')),
      'timer 模块的命名导入别名同样是调度').toEqual([`${ST}(`])
    expect(hookHits(bt("import * as tmr53 from 'node:timers'\n", H, '(() => { tmr53.', ST, '(w, 80) })')),
      'timer 模块的命名空间导入同样是调度').toEqual([`${ST}(`])
    expect(hookHits(bt("import * as tmr55 from 'node:timers'\n", H, '(() => { tmr55.', ST, '.call(null, w, 80) })')),
      '命名空间导入 + .call 同样是调度').toEqual([`${ST}(`])
    // 反例：别的模块的同名导出不归本判据（名字只是恰好叫 setTimeout）
    expect(hookHits(bt("import { ", ST, " as later54 } from './my-helpers'\n", H, '(() => { later54(w, 80) })')),
      '非 timer 模块的同名导入不算调度').toEqual([])
    // 默认导入 timer 模块（CR 第五十四轮 major #11）：`import tmr63 from 'node:timers'` 拿到的是
    // 同一组函数（默认导出即命名空间）。
    expect(hookHits(bt("import tmr63 from 'node:timers'\n", H, '(() => { tmr63.', ST, '(w, 80) })')),
      '默认导入的 timer 模块同样是调度').toEqual([`${ST}(`])
    // ⑰ **命名的 hook 回调**（Codex 第五轮 P2）：`beforeEach(setup)` 的登记子树只有标识符，
    //    setup 体内的调度原语要下钻到同文件里唯一的函数定义才看得见。
    expect(hookHits(bt('function setupH83() { ', ST, '(w, 80) }\n', H, '(setupH83)')),
      '同文件唯一函数声明作为 hook 回调也要下钻').toEqual([`${ST}(`])
    expect(hookHits(bt('const setupH84 = () => { ', ST, '(w, 80) }\n', H, '(setupH84)')),
      '常量箭头函数作为 hook 回调同样下钻').toEqual([`${ST}(`])
    // 反例：同文件里定义了、但没交给 hook —— 不报
    expect(hookHits(bt('function notSetupH85() { ', ST, '(w, 80) }\n', H, '(() => {})')),
      '没被登记的函数不扫').toEqual([])
    // ⑲ 命名回调里被 hook 真正 await 的链不算调度（Codex 第七轮 P2）：只认语法实参会误报。
    expect(hookHits(bt('async function setupH89() { await Promise.resolve().then(() => { w() }) }\n', H, '(setupH89)')),
      '命名回调里的 await 已收口').toEqual([])
    // ⑳ apply 的数组实参与静态展开都要还原（Codex 第七轮 P2）
    expect(hookHits(bt('function setupH90() { ', ST, '(w, 80) }\n', H, '.apply(null, [setupH90])')),
      'apply 数组实参里的命名回调').toEqual([`${ST}(`])
    expect(hookHits(bt('function setupH91() { ', ST, '(w, 80) }\n', H, '(...[setupH91])')),
      '静态展开里的命名回调').toEqual([`${ST}(`])
    // ⑱ **登记前被重新赋值**（CR 第五十七轮 major）：`let setup = () => {}` 之后换成调度回调 ——
    //    只走原始空箭头会把尾巴漏掉。无法静态确认时响亮报告（不是静默放过）。
    {
      const hits = hookHits(bt('let setupH87 = () => {}\nsetupH87 = () => { ', ST, '(w, 80) }\n', H, '(setupH87)'))
      expect(hits.length, '被重新赋值的回调必须报告一次').toBe(1)
      expect(hits[0], '点名「重新赋值」').toMatch(/重新赋值/)
    }
    // ㉒ **bind 预绑定的回调被调用**（CR 第五十九轮 major）：`beforeEach.bind(null, setup)()`
    expect(hookHits(bt('function setupH94() { ', ST, '(w, 80) }\n', H, '.bind(null, setupH94)()')),
      'bind 预绑定的命名回调').toEqual([`${ST}(`])
    // ㉕ **.call / .apply 触发 hook 时的预绑定回调**（CR 第六十一轮 major）：
    // `beforeEach.bind(null, setup).call(null)` 与 `beforeEach.bind(null, [setup]).apply(null)` ——
    // 外层调用是 call/apply，实参为空，setup 藏在**被调方**的 bind 实参里。旧归一化只看最外层
    // `.apply` 的第二实参（空），命名回调一个都找不到。
    expect(hookHits(bt('function setupH95() { ', ST, '(w, 80) }\n', H, '.bind(null, setupH95).call(null)')),
      'bind 预绑定 + .call 的命名回调').toEqual([`${ST}(`])
    expect(hookHits(bt('function setupH96() { ', ST, '(w, 80) }\n', H, '.bind(null, [setupH96]).apply(null)')),
      'bind 预绑定 + .apply 的命名回调').toEqual([`${ST}(`])
    // ㉓ **套件体内声明的命名回调**（CR 第五十九轮 major）：`describe('g', register)` 里的
    //    register 自己声明并登记 setup —— 查找不能停在 register 这一层。
    expect(hookHits(bt('describe(\'g80\', register80)\nfunction register80() {\n  function setup80() { ', ST, '(w, 80) }\n  ', H, '(setup80)\n}')),
      '套件体内声明的命名回调').toEqual([`${ST}(`])
    // ㉑ 解构赋值同样算重绑定（Codex 第七轮 P2）
    {
      const hits = hookHits(bt('let setupH92 = () => {}\n;[setupH92] = [() => { ', ST, '(w, 80) }]\n', H, '(setupH92)'))
      expect(hits.length, '解构赋值后的回调必须报告').toBe(1)
      expect(hits[0]).toMatch(/重新赋值/)
    }
    {
      const hits = hookHits(bt('let setupH93 = () => {}\n;({ f: setupH93 } = { f: () => { ', ST, '(w, 80) } })\n', H, '(setupH93)'))
      expect(hits.length, '对象解构赋值后的回调必须报告').toBe(1)
      expect(hits[0]).toMatch(/重新赋值/)
    }
    // ㉘ **循环赋值同样算重绑定**（CR 第六十二轮 major）：`for (setup of …)` / `for (setup in …)`
    // 的左侧不是赋值表达式，旧收集只认 `=` / 解构赋值 —— 回调在登记前已被换掉却照旧下钻。
    {
      const hits = hookHits(bt('let setupH97 = () => {}\nfor (setupH97 of [() => { ', ST, '(w, 80) }]) {}\n', H, '(setupH97)'))
      expect(hits.length, 'for-of 赋值目标必须报告').toBe(1)
      expect(hits[0]).toMatch(/重新赋值/)
    }
    {
      const hits = hookHits(bt('let setupH98 = () => {}\nfor (setupH98 in { a: 1 }) { ', ST, '(w, 80) }\n', H, '(setupH98)'))
      expect(hits.length, 'for-in 赋值目标必须报告').toBe(1)
      expect(hits[0]).toMatch(/重新赋值/)
    }
    // ㉖ **别名链指向被重赋值的回调**（Codex 第十三轮 P2）：`let setup = () => {}; setup = () =>
    // { setTimeout(…) }; const init = setup; beforeEach(init)` —— functionInScope 沿别名遇到
    // 重赋值只能返回 null（不知道最终指向哪份），旧实现把它当「没有回调」静默放行。
    {
      const hits = hookHits(bt('let setupH99 = () => {}\nsetupH99 = () => { ', ST, '(w, 80) }\nconst initH99 = setupH99\n', H, '(initH99)'))
      expect(hits.length, '重赋值来源的别名必须报告').toBe(1)
      expect(hits[0]).toMatch(/无法静态确认/)
    }
    // ㉗ **参数形式的回调**：`function register(handler) { beforeEach(handler) }` 里登记的
    // 实参运行时才知道 —— 同样必须报告「无法静态确认」，不得默认无调度。
    {
      const hits = hookHits(bt('function regH99(handlerH99) { ', H, '(handlerH99) }'))
      expect(hits.length, '参数形式的回调必须报告未知').toBe(1)
      expect(hits[0]).toMatch(/无法静态确认/)
    }
    // ㉙ **常量元组的展开**（CR 第六十六轮 major）：`const hooks = [setup] as const;
    // beforeEach(...hooks)` 登记的仍是 setup；展开操作数只有标识符，旧实现整个丢弃。
    expect(hookHits(bt('function setupT99() { ', ST, '(w, 80) }\nconst hooksT99 = [setupT99] as const\n', H, '(...hooksT99)')),
      '常量元组展开的命名回调').toEqual([`${ST}(`])
    // 解析不出的展开（参数 / 非字面量）→ 响亮报告，不得当成「没有实参」。
    {
      const hits = hookHits(bt('declare const argsT99: unknown[]\n', H, '(...argsT99)'))
      expect(hits.length, '无法解析的展开必须报告').toBe(1)
      expect(hits[0]).toMatch(/展开无法静态解析/)
    }
 // ⚠️ **命名元组的 .apply**（CR第六十七轮 major）：`const args = [setup] as const;
 // beforeEach.apply(null, args)`登记的仍是 setup；旧实现只认数组字面量，整条变成空实参。
 expect(hookHits(bt('function setupA99() { ', ST, '(w,80) }\nconst argsA99 = [setupA99] as const\n', H, '.apply(null, argsA99)')),
 '命名元组的 apply').toEqual([`${ST}(`])
 {
 const hits = hookHits(bt('declare const argsB99: unknown[]\n', H, '.apply(null, argsB99)'))
 expect(hits.length, '无法解析的 apply元组必须报告').toBe(1)
 expect(hits[0]).toMatch(/apply.*无法静态解析/)
 }
    // ㉚ **使用点的参数绑定遮蔽同名函数**（CR 第六十六轮 major）：`const body = () => {}`
    // 在外层，但 `it('x', body)` 的 body 是**最近的参数** —— 运行时值可能是 `{concurrent:true}`，
    // 把它当执行体会整个跳过选项判据。判据按使用点解析，最近的参数绑定说了算。
    expect(concHits(bt('const bodyT99 = () => {}\nfunction runT99(bodyT99) { it(\'xT99\', bodyT99) }')),
      '参数绑定遮蔽外层函数 → 未知选项').toEqual(['unknown'])
    // 正向：没有参数遮蔽时，具名执行体照旧不误报。
    expect(concHits(bt('const bodyT98 = () => {}\nit(\'xT98\', bodyT98)')),
      '具名执行体（无遮蔽）不误报').toEqual([])
    // ㉛ **多个互不相关的常量数组**（CR 第六十六轮 major：性能 + 正确性）：每个 for-of 源都会
    // 触发一次静态解析；多个源不得互相拖累，也不得因此漏掉 hook 体里的调度原语。
    expect(hookHits(bt('const arrA99 = [() => {}]\nconst arrB99 = [() => {}]\n'
      + 'for (const itemA99 of arrA99) {}\nfor (const itemB99 of arrB99) {}\n',
    H, '(() => { ', ST, '(w, 80) })')), '多个互不相关的循环源').toEqual([`${ST}(`])
 // ⚠️ **多个互不相关的循环源不得互相拖累**（CR第六十七轮 major：性能 +正确性）：
 //解析选项对象时每个循环源都会触发一次静态求值 ——本用例同时是性能回归（整条自检
 //保持在百毫秒级；若缓存退化成排列级扫描，这里会先拖慢整份仓库检查）。
 expect(concHits([
 ...Array.from({ length:12 }, (_, i) => `const arr${i} = [{ concurrent: false }]`),
 ...Array.from({ length:12 }, (_, i) => `for (const x${i} of arr${i}) { void x${i} }`),
 "const optsL99 = { concurrent: true }",
 "it('LOOP99', optsL99, () => {})",
 ].join('\n')), '多个互不相关的循环源').toEqual(['opt'])
    // 未被重新赋值的 let 仍可解析（不因噎废食）
    expect(hookHits(bt('let setupH88 = () => { ', ST, '(w, 80) }\n', H, '(setupH88)')),
      '未重新赋值的 let 照常下钻').toEqual([`${ST}(`])
    // 边界如实记录：同名多处时无法静态断言是哪一份，保持「看不见就不报」
    expect(hookHits(bt('function setupH86() { ', ST, '(w, 80) }\nfunction setupH86() {}\n', H, '(setupH86)')),
      '同名多处无法静态断言 → 保守不报（已记录边界）').toEqual([])
    // ⑥ 解构**声明**与 rest 参数同名同样遮蔽（CR 第五十轮 major）：`const [args] = [[…]]`
    //    展开的是那个数组，不是转发边界 —— 旧 `declares` 只认 Identifier 名字，绑定模式漏掉。
    expect(concHits(`function sh52(...args52) {\n  {\n    const [args52] = [[{ con${'current: true }'}, () => {}]]\n    it('S52', ...args52)\n  }\n}`),
      '解构声明遮蔽外层 rest 名').toEqual(['unknown'])
    expect(concHits(`function sh53(...args53) {\n  {\n    const { args53 } = { args53: [{ con${'current: true }'}, () => {}] }\n    it('S53', ...args53)\n  }\n}`),
      '对象解构声明同样遮蔽').toEqual(['unknown'])
    // ㉔ **循环绑定的变量同样遮蔽外层 rest 名**（CR 第六十一轮 major）：`for (const args of …)`
    // 的 `args` 是循环变量（数组元素），不是转发边界；旧判据只查函数参数与块语句，循环初始化
    // 里的声明整个看不见，一路溯到外层同名 rest 参数就当边界放行。
    expect(concHits(`function sh54(...args54) {\n  for (const args54 of [[{ con${'current: true }'}, () => {}]]) {\n    it('S54', ...args54)\n  }\n}`),
      'for-of 循环变量遮蔽外层 rest').toEqual(['unknown'])
    expect(concHits(`function sh55(...args55) {\n  for (const args55 in { a: 1 }) {\n    it('S55', ...args55)\n  }\n}`),
      'for-in 循环变量同样遮蔽').toEqual(['unknown'])
    expect(concHits(`function sh56(...args56) {\n  for (let args56 = 0; args56 < 1; args56++) {\n    it('S56', ...args56)\n  }\n}`),
      'for 初始化里的声明同样遮蔽').toEqual(['unknown'])
    // ㉕ **`case` 子句里的同名声明同样遮蔽**（CR 第六十三轮 major）：`switch` 的 CaseBlock
    // 没有 `statements`（只有 `clauses`），作用域 walk 整层跳过 —— `case 1: const args = [...]`
    // 里展开的是那个数组，旧判据一路溯到外层同名 rest 参数就当转发边界放行。
    expect(concHits(`function sh57(...args57) {\n  switch (k57) {\n    case 1:\n      const args57 = [{ con${'current: true }'}, () => {}]\n      it('S57', ...args57)\n      break\n  }\n}`),
      'case 子句里同名声明遮蔽外层 rest').toEqual(['unknown'])
    expect(concHits(`function sh58(...args58) {\n  switch (k58) {\n    default:\n      const args58 = [{ con${'current: true }'}, () => {}]\n      it('S58', ...args58)\n  }\n}`),
      'default 子句里同名声明同样遮蔽').toEqual(['unknown'])
    // 反例：case 里的声明与 rest 不同名 → 仍按边界放行
    expect(concHits(`function fwd57(name, ...rest57) {\n  switch (k57) { case 1: { const other57 = 1; it(name, ...rest57) } }\n}`),
      'case 无关声明不放宽').toEqual([])
    // 反例：循环没有占用那个名字时，真正的 rest 转发仍按边界放行
    expect(concHits(`function fwd54(name, ...rest54) {\n  for (const i54 of [1]) { it(name, ...rest54) }\n}`),
      '循环变量不相干时 rest 仍是边界').toEqual([])
    // ㉖ **自有 `['__proto__']` 计算键**（CR 第六十二轮 major）：`{ ['__proto__']: … }` 是**普通自有
    // 数据属性**，字面量里它不换原型；但 runner 合并选项若走 `Object.assign`，目标对象的
    // `__proto__` setter 会把那个对象挂成原型 —— `options.concurrent` 从原型链读得到。
    // 静态推导既不能当「串行」也不能当「并发」，按「看不清」报。
    expect(concHits(`describe('P62', { ['__proto__']: { con${'current: true }'} }, () => {})`),
      '计算键 __proto__ 只是自有数据属性，不换原型').toEqual([])
    // ㉗ **选项对象经属性赋值写入**（CR 第六十二轮 major）：`const o = {}; o.concurrent = true`
    // 之后登记的选项值已经变了 —— 只认字面量初始化会把空对象当串行放行。
    expect(concHits(`const oA62 = {}\noA62.concurrent = true\nit('A62', oA62, () => {})`),
      '属性赋值写入选项对象').toEqual(['unknown'])
    expect(concHits(`const oB62 = { con${'current: false }'}\noB62['concurrent'] = true\nit('B62', oB62, () => {})`),
      '下标赋值同样写入').toEqual(['unknown'])
    expect(concHits(`const oC62 = { con${'current: false }'}\nconst boxC62 = {}\nboxC62.opts = oC62\nboxC62.opts.concurrent = true\nit('C62', oC62, () => {})`),
      '经容器属性转存后再写穿同一个对象').toEqual(['unknown'])
    // ⑫ **条件表达式的分支里也要收别名**（Codex 第五轮 P2）：`const [a] = flag ? [opts] : [{}]`
    // 在 flag 为真时 a === opts。旧收集先用 refersToAlias 判整个条件表达式（字面量不是引用）
    // 就停了，分支里的 opts 整个漏掉。
    expect(concHits(`const flag70 = true\nconst o70 = { con${'current: false }'}\nconst [a70] = flag70 ? [o70] : [{}]\na70.concurrent = true\nit('S70', o70, () => {})`),
      '条件表达式分支里的别名').toEqual(['unknown'])
    // ⑬ **删除属性也算写入**（Codex 第五轮 P2）：`Reflect.deleteProperty(opts, 'sequential')`
    // 之后套件按 concurrent:true 跑；写入名单没有 deleteProperty 时旧值被继续相信（报串行）。
    expect(concHits(`const o71 = { con${'current: true, sequential: true }'}\nReflect.deleteProperty(o71, 'sequential')\ndescribe('D71', o71, () => {})`),
      'Reflect.deleteProperty 使静态选项失效').toEqual(['unknown'])
    // ⑭ **catch 的解构绑定同样遮蔽**（Codex 第五轮 P2）：同 identifier-only 漏判
    expect(concHits(`function f72(...args72) {\n  try { throw 1 } catch ({ args72 }) {\n    it('S72', ...args72)\n  }\n}`),
      'catch 解构绑定遮蔽外层 rest').toEqual(['unknown'])
    // ⑮ **concurrent:false 压过 sequential:false**（Codex 第五轮 P2，runner 源码实测该组合串行）：
    // `isSequentialSpecified` 含 `options.concurrent === false` → 最终并发为假。
    expect(concHits(`describe('D73', { con${'current: false, sequential: false }, () => {})'}`),
      '显式 concurrent:false 是串行').toEqual([])
    expect(concHits(`describe('D74', { se${'quential: false }, () => {})'}`), '单独 sequential:false 仍是并发').toEqual(['opt'])
    // ⑪ **数组展开会复制外层数组、但元素身份不变**（CR 第五十四轮 major #6）：
    //    `const [a] = [...[opts]]` 里的 a 就是 opts。旧收集遇到 SpreadElement 直接停，
    //    随后 `a.concurrent = true` 写穿 opts 却被当成无关变量。
    expect(concHits(`const oS60 = { con${'current: false }'}\nconst [aS60] = [...[oS60]]\naS60.concurrent = true\nit('S60', oS60, () => {})`),
      '数组展开里的对象字面量仍是别名').toEqual(['unknown'])
    // 反例：展开的是**标识符**（`[...opts]`）→ 复制数组、元素不是 opts 本身
    expect(concHits(`const oS61 = { con${'current: false }'}\nconst [aS61] = [...oS61]\naS61.concurrent = true\nit('S61', oS61, () => {})`),
      '展开标识符是复制，不是别名').toEqual([])
    // ⑯ **for...of 的元素别名**（Codex 第五轮 P2）：`for (const item of [opts])` 里 item 就是
    //    opts —— 元素身份不变，随后 `item.concurrent = true` 写穿 opts。
    expect(concHits(`const oF60 = { con${'current: false }'}\nfor (const itemF60 of [oF60]) { itemF60.concurrent = true }\nit('F60', oF60, () => {})`),
      'for...of 字面量元素里的别名').toEqual(['unknown'])
    // 反例：循环只读 → 不改变选项，仍按原值判
    expect(concHits(`const oF61 = { con${'current: false }'}\nfor (const itemF61 of [oF61]) { console.log(itemF61) }\nit('F61', oF61, () => {})`),
      '只读循环不建立写穿').toEqual([])
    // ⚠️ **迭代对象是名前绑定的数组**（CR 第六十三轮 major）：`const list = [opts]; for (const
    // item of list)` 的元素仍是 opts。只认循环位置的数组字面量时 `item` 不进别名集，
    // 随后的 `item.concurrent = true` 写穿被当成无关变量、按旧值放行。
    expect(concHits(`const oF62 = { con${'current: false }'}\nconst listF62 = [oF62]\nfor (const itemF62 of listF62) { itemF62.concurrent = true }\nit('F62', oF62, () => {})`),
      '遍历名前绑定的数组同样带出元素别名').toEqual(['unknown'])
    // 反例：遍历绑定的数组但不写 → 仍按原值判
    expect(concHits(`const oF63 = { con${'current: false }'}\nconst listF63 = [oF63]\nfor (const itemF63 of listF63) { console.log(itemF63) }\nit('F63', oF63, () => {})`),
      '只读遍历绑定的数组不放宽').toEqual([])
    // ⚠️ **既有变量做 for-of 目标**（CR 第六十四轮 major）：`for (item of [opts])` 每轮把
    // 元素赋给 item —— 收集器只跟声明目标时，随后的 `item.concurrent = true` 被当成无关变量。
    expect(concHits(`const oF64 = { con${'current: false }'}\nlet itemF64\nfor (itemF64 of [oF64]) { itemF64.concurrent = true }\nit('F64', oF64, () => {})`),
      '既有变量的 for-of 目标同样带出元素别名').toEqual(['unknown'])
    expect(concHits(`const oF65 = { con${'current: false }'}\nlet itemF65\nfor (itemF65 of [oF65]) { console.log(itemF65) }\nit('F65', oF65, () => {})`),
      '只读遍历既有目标不放宽').toEqual([])
    // ⚠️ **循环重赋的就是被登记的那个绑定**（CR 第六十五轮 major）：`for (opts of [...])` 之后
    // 再登记，Vitest 读到的是循环写入的新值 —— 裸标识符「只算重绑定」在这里恰恰**改变了值**。
    expect(concHits(`let oR66 = { con${'current: false }'}\nfor (oR66 of [{ con${'current: true }'}]) {}\nit('R66', oR66, () => {})`),
      '循环重赋原绑定 → 登记读到新值').toEqual(['unknown'])
    // ⑲ **完整属性链**（Codex 第七轮 P2）：`box.nested.opts` 的基座是属性访问，只追一层会漏。
    expect(concHits(`const oP72 = { con${'current: false }'}\nconst boxP72 = { nested: { opts: oP72 } }\nconst aliasP72 = boxP72.nested.opts\naliasP72.concurrent = true\nit('P72', oP72, () => {})`),
      '两层容器属性链仍指向同一对象').toEqual(['unknown'])
    // ㉔ **未知自有键可能覆盖原型上的串行声明**（CR 第五十九轮 major）：`{ __proto__: { sequential:
    // true }, ...opts }` 而 opts 里有 `sequential: false` —— Vitest 实际按并发跑；继承来的真值
    // 不能当成确定串行。
    expect(concHits(`const optsP73 = { se${'quential: false }'}\ndescribe('X73', { __proto__: { se${'quential: true }'}, ...optsP73 }, () => {})`),
      '未知自有键可能覆盖继承串行 → 不得放行').toEqual(['unknown'])
    // ⑳ **原型已确定串行时不再按自有并发判**（Codex 第七轮 P2）：Vitest 实测该组合串行。
    expect(concHits(`describe('X77', { __proto__: { se${'quential: true }'}, concurrent: true }, () => {})`),
      '合并后已确定串行 → 不得再报自有 concurrent').toEqual([])
    // ⑰ **经容器属性读出的对象还是同一个身份**（CR 第五十七轮 major）：`const box = { opts:
    //    oP70 }; const alias = box.opts` 里 alias === oP70。
    expect(concHits(`const oP70 = { con${'current: false }'}\nconst boxP70 = { opts: oP70 }\nconst aliasP70 = boxP70.opts\naliasP70.concurrent = true\nit('P70', oP70, () => {})`),
      '经容器属性读出的对象仍是别名').toEqual(['unknown'])
    // 反例：容器本身不是选项别名 → 属性读出不建立联系
    expect(concHits(`const oP71 = { con${'current: false }'}\nconst boxP71 = { other: 1 }\nconst aliasP71 = boxP71.other\naliasP71.concurrent = true\nit('P71', oP71, () => {})`),
      '无关容器的属性不是别名').toEqual([])
    // 边界如实记录：遍历的是**数组本身**（`of oF62`），元素身份未知 —— 保守不认
    expect(concHits(`const oF62 = { con${'current: false }'}\nfor (const itemF62 of oF62) { itemF62.concurrent = true }\nit('F62', oF62, () => {})`),
      '遍历数组本身时元素身份未知 → 保守不报（已记录边界）').toEqual([])
    // ⑦ 别名来自**解构默认值**（CR 第五十一轮 major）：`const [a = opts] = []` 的默认值
    //    把 a 绑到 opts；初始化 `[]` 本身不含别名，旧收集整个跳过，随后写 `a.concurrent`
    //    写穿 opts 却被当成无关变量。
    expect(concHits(`const oG50 = { con${'current: false }'}\nconst [aG50 = oG50] = []\naG50.concurrent = true\nit('G50', oG50, () => {})`),
      '解构默认值同样建立别名').toEqual(['unknown'])
    // 反例：默认值引用的是**别的**对象 → 不建立指向 opts 的别名（初始化也没引用 opts）
    expect(concHits(`const oG51 = { con${'current: false }'}\nconst otherG51 = {}\nconst [aG51 = otherG51] = []\naG51.concurrent = true\nit('G51', oG51, () => {})`),
      '默认值不引用 opts → 不算别名').toEqual([])
    // ⑧ **多个** timer 命名空间导入都要认（CR 第五十一轮 major）：旧实现只记最后一个，
    //    经第一个命名空间发起的调度整个漏掉。
    expect(concHits(`function unused() {}`), '占位（保持样本间互不影响）').toEqual([])
    expect(hookHits(bt("import * as t1_56 from 'node:timers'\nimport * as t2_56 from 'node:timers/promises'\n", H, '(() => { t1_56.', ST, '(w, 80) })')),
      '两个 timer 命名空间都保留').toEqual([`${ST}(`])
    // ⑨ vitest 的**命名空间导入**同样是 hook 登记（CR 第五十一轮 major）：
    //    `import * as vt from 'vitest'; vt.beforeEach(…)`。
    expect(hookHits(bt("import * as vt57 from 'vitest'\nvt57.", H, '(() => { ', ST, '(w, 80) })')),
      'vitest 命名空间导入的 hook').toEqual([`${ST}(`])
    // 反例：别的模块的命名空间同名成员不是 hook
    expect(hookHits(bt("import * as other58 from './my-helpers'\nother58.", H, '(() => { ', ST, '(w, 80) })')),
      '非 vitest 命名空间的同名成员不算 hook').toEqual([])
    // ⑩ 更近的**解构参数**同样遮蔽外层 rest（CR 第五十一轮 major）：`function inner({ args })`
    //    里的 args 是内层参数，展开的是它，不是外层的 `...args`。
    expect(concHits(`function outer54(...args54) {\n  function inner54({ args54 }: { args54: unknown[] }) {\n    it('S54', ...args54)\n  }\n}`),
      '解构参数遮蔽外层 rest').toEqual(['unknown'])
    // 访问器被后写的数据属性覆盖 → 值确定（Codex 第二十五轮 P2）
    const g = bt('get con', 'current() { return true }')
    expect(concHits(bt("it('QA', { ...{ ", g, ' }, con', 'current: false }, () => {})')),
      '后写属性覆盖访问器').toEqual([])
    // 局部遮蔽顶层常量（Codex 第二十五轮 P2「按初始化位置求值」，探针复现）：同名局部声明让静态值作废
    expect(concHits(bt('const enabledZa = true\nit(\'Za1\', { con', 'current: enabledZa }, () => {})')), '布尔常量为真 → 并发').toEqual(['opt'])
    expect(concHits(bt('const enabledZb = false\ndescribe(\'zb\', () => { const enabledZb = true })\nit(\'Zb1\', { con', 'current: enabledZb }, () => {})')),
      '局部遮蔽 → 顶层值不可见').toEqual(['unknown'])
    expect(concHits(bt('const enabledZf = false\ndescribe(\'zf\', () => { const { enabledZf } = { enabledZf: true } })\nit(\'Zf1\', { con', 'current: enabledZf }, () => {})')),
      '解构里的同名绑定同样遮蔽').toEqual(['unknown'])
    expect(concHits(bt('const enabledZc = false\nfunction setup(enabledZc) { return enabledZc }\nit(\'Zc1\', { con', 'current: enabledZc }, () => {})')),
      '参数同名同样遮蔽').toEqual(['unknown'])
    expect(concHits(bt('const enabledZd = true\nit(\'Zd1\', { con', 'current: enabledZd }, () => {})')), '无遮蔽时按常量求值').toEqual(['opt'])
    // 后写的**展开**覆盖同名访问器（CodeRabbit PR#81 第二十六轮 minor）：
    // `{ ...{ get concurrent() {…} }, ...{ concurrent: false } }` 实际按串行登记
    const g2 = bt('get con', 'current() { return true }')
    expect(concHits(bt("it('QB', { ...{ ", g2, ' }, ...{ con', 'current: false } }, () => {})')),
      '后写展开覆盖访问器 → 值确定').toEqual([])
    // getter 的 concurrent：值在运行时才知道
    expect(concHits(`it('O4', { get con${'current() { return true }'}, })`), 'getter 并发值未知').toEqual(['unknown'])
    // 未知**计算键访问器**同样可能覆盖任何键
    expect(concHits(`${bt("it('S13', { con", 'current: true, get [key]() { return false } }, () => {})')}`),
      '未知计算键访问器使旧值不可信').toEqual(['unknown'])
    // 未知**计算键**同样可能覆盖任何键（CodeRabbit PR#81 第二十二轮 minor）
    expect(concHits(`${bt("it('S11', { con", 'current: true, [key]: false }, () => {})')}`),
      '未知计算键使旧值不可信').toEqual(['unknown'])
    // 但未知计算键**之后**的显式赋值重新确定值
    expect(concHits(`${bt("it('S12', { [key]: false, con", 'current: true }, () => {})')}`),
      '未知计算键之后的显式并发仍可判').toEqual(['opt'])
    // 访问器覆盖同名值：`{ concurrent: true, get concurrent() { return false } }` 实际串行
    expect(concHits(`${bt("it('S7', { con", 'current: true, get con', 'current() { return false } }, () => {})')}`),
      '同名访问器覆盖显式并发 → 值未知').toEqual(['unknown'])
    expect(concHits(`${bt("it('E', () => { const p = { con", 'current: true } })')}`), '执行体里的是数据').toEqual([])
    expect(concHits(`${bt("it('F', async (): Promise<void> => { const p = { con", 'current: true } })')}`),
      '带返回类型的 async 执行体（Codex 第九轮）').toEqual([])
    expect(concHits(`${bt("it('G', function () { const p = { con", 'current: true } })')}`),
      'function 执行体（Codex 第九轮）').toEqual([])
    expect(concHits(`${bt("it.each([{ con", "current: true }])('x', () => {})")}`), '表格里的是数据').toEqual([])
    expect(concHits(`${bt("const payload = { con", "current: true }\nit('x', () => {})")}`), '无关对象').toEqual([])
    expect(concHits(`const s = ${JSON.stringify(bt('it.', 'concurrent'))}\nit('y', () => {})`), '字符串里的别名是数据').toEqual([])
    // 迁移形态判据（AST）：`captureSinks(` 调用才算，字符串 / 注释里提到它不算
    const isMigrated = (src: string): boolean => isMigratedFile(parseTs(src))
    expect(isMigrated(bt('capture', 'Sinks((a) => {}, (b) => {})'))).toBe(true)
    expect(isMigrated('const cap = startCapture()')).toBe(false)
    expect(isMigrated(`// ${bt('capture', 'Sinks(')} 只是注释\nconst a = 1`)).toBe(false)
    expect(isMigrated(`const s = ${JSON.stringify(bt('capture', 'Sinks('))}`)).toBe(false)
    // ⚠️ **命名导入的别名**运行时是同一个函数：`import { captureSinks as installSinks }` 之后
    // 调的是 `installSinks`。同一迁移判据供**并发**与 **hook** 两路使用，两路都要看见它。
    const aliasImport = bt('import { capture', 'Sinks as installSinks } from ', JSON.stringify('./capture.js'),
      '\ninstallSinks(() => {})')
    expect(isMigrated(aliasImport), '导入别名同样是迁移形态').toBe(true)
    expect(scanEntries([{ rel: 'alias-import.ts', sf: parseTs(
      `${aliasImport}\nit('A1', { con${'current: true }'}, () => {})`) }], {}),
    '别名导入的文件仍要进入并发细判').toHaveLength(1)
    const aliasHookSf = parseTs(`${aliasImport}\n${H}(() => { ${ST}(w, 1) })`)
    expect(isMigratedFile(aliasHookSf), 'hook 路用的是同一个迁移判据').toBe(true)
    expect(hookSchedulingViolations(aliasHookSf), '别名导入的文件仍要进入 hook 细判').toHaveLength(1)
    expect(isMigrated(bt('const installSinks = (f: () => void) => f\ninstallSinks(() => {})')),
      '没从 capture 助手导入的同名局部函数不算迁移').toBe(false)
    // ⚠️ **命名空间导入同样是迁移形态**（CR 第五十二轮 major #11）：`import * as cap from './capture.js'`
    // 之后 `cap.captureSinks(…)` 是同一个函数。旧判据只看命名导入，整份文件被当成非迁移 ——
    // 并发与 hook 两路细判全跳过。
    const nsImport = bt('import * as capNS59 from ', JSON.stringify('./capture.js'),
      '\ncapNS59.capture', 'Sinks(() => {})')
    expect(isMigrated(nsImport), '命名空间导入同样是迁移形态').toBe(true)
    const nsSf = parseTs(`${nsImport}\nit('NS1', { con${'current: true }'}, () => {})`)
    expect(scanEntries([{ rel: 'ns-import.ts', sf: nsSf }], {}), '命名空间导入的文件仍要进入并发细判').toHaveLength(1)
    expect(hookSchedulingViolations(parseTs(`${nsImport}\n${H}(() => { ${ST}(w, 1) })`)),
      '命名空间导入的文件仍要进入 hook 细判').toHaveLength(1)

    // —— 白名单精确到登记：只豁免清单里的那条用例名，同一文件里再来一条仍要报 ——
    const J_TITLE = 'J：it.concurrent 的体留下 60ms 尾巴'
    const exemptOne = { 'synthetic-exempt.ts': { reason: '自检样本', concurrentNames: [J_TITLE] } }
    const concReg = (name: string): string => bt('it.con', 'current(', JSON.stringify(name), ', () => {})')
    const migratedSrc = (body: string): string => `capture${'Sinks(() => {})'}\n${body}`
    expect(scanEntries([{ rel: 'synthetic-exempt.ts', sf: parseTs(migratedSrc(concReg(J_TITLE))) }], exemptOne),
      '登记在册的那条被豁免').toEqual([])
    expect(scanEntries([{ rel: 'synthetic-exempt.ts', sf: parseTs(migratedSrc(
      `${concReg(J_TITLE)}\n${concReg('K：同文件新增的并发用例')}`)) }], exemptOne),
    '同文件里的第二条 concurrent 必须仍报').toHaveLength(1)
    expect(staleExemptions([{ rel: 'synthetic-exempt.ts', sf: parseTs(migratedSrc(concReg('K：改名后的用例'))) }],
      exemptOne), '登记过期必须被发现').toHaveLength(1)
    // ⚠️ **豁免只覆盖「测试登记」的 `.concurrent` 那一条形态**（CR 第五十一轮 major）：
    // 用 `describe.concurrent`（套件）或选项形式顶掉同名用例时，旧实现按标题把整条登记一并
    // 豁免 —— 文件里多条用例仍会并发跑。豁免的语义是「这条证据」，不是「这个名字」。
    expect(scanEntries([{ rel: 'synthetic-exempt.ts', sf: parseTs(migratedSrc(
      bt('describe.con', 'current(', JSON.stringify(J_TITLE), ', () => {})'))) }], exemptOne),
      '套件级 concurrent 不得被同名用例豁免').toHaveLength(1)
    expect(scanEntries([{ rel: 'synthetic-exempt.ts', sf: parseTs(migratedSrc(
      bt("it(", JSON.stringify(J_TITLE), ', { con', 'current: true }, () => {})'))) }], exemptOne),
      '选项形式的并发不得被同名用例豁免').toHaveLength(1)
    // 参数化登记（`it.concurrent.each(表)`）按同一标题展开成多条用例，不是清单里那一条证据
    expect(scanEntries([{ rel: 'synthetic-exempt.ts', sf: parseTs(migratedSrc(
      bt('it.con', 'current.each([1])(' , JSON.stringify(J_TITLE), ', () => {})'))) }], exemptOne),
      '参数化并发登记不得被同名豁免').toHaveLength(1)
    expect(staleExemptions([{ rel: 'synthetic-exempt.ts', sf: parseTs(migratedSrc(concReg(J_TITLE))) }], exemptOne),
      '登记仍在时不得报过期').toEqual([])
    // 成员资格：文件形态对、但**不在扫描结果里**（不再迁移 / 不存在）同样是过期
    expect(staleExemptions([], exemptOne), '豁免文件不在扫描集里 → 过期').toHaveLength(1)
    // 反例：文件在扫描集里但已不用 captureSinks（不是迁移形态）→ 由调用方先过滤，这里不重复判；
    // 经过 migratedFiles 的真实调用点（仓扫用例）同时覆盖这一档。

    // —— 4/5：rest 展开与 call/apply 归一化 ——
    // rest 展开是**转发边界**，但边界只覆盖展开本身：rest **之前**的显式实参位置固定，照常判；
    // rest **之后**还有显式实参时展开长度未知，选项位置不可静态确定。
    expect(concHits(bt("function regRP1(...rest: [() => void]) { it('RP1', { con", 'current: true }, ...rest) }\nvoid regRP1')),
      'rest 之前的显式选项必须判').toEqual(['opt'])
    expect(concHits(bt("function regRP2(name: string, ...rest: [() => void]) { it(name, ...rest) }\nvoid regRP2")),
      '纯转发 rest 仍放行（已声明边界）').toEqual([])
    expect(concHits(bt("function regRP3(...rest: [() => void]) { it('RP3', ...rest, { con", 'current: true }) }\nvoid regRP3')),
      'rest 之后的显式实参位置不可静态确定').toEqual(['unknown'])
    // call / apply 与展开交叉：先按调用方式归一化、再处理 spread，两个方向都不能少
    expect(concHits(bt("function regRP4(...rest: [() => void]) { it.call(null, 'RP4', { con", 'current: true }, ...rest) }\nvoid regRP4')),
      'call：rest 之前的显式选项').toEqual(['opt'])
    expect(concHits(bt("function regRP5(name: string, ...rest: [() => void]) { it.call(null, name, ...rest) }\nvoid regRP5")),
      'call：纯转发 rest').toEqual([])
    expect(concHits(bt("function regRP6(...rest: [() => void]) { it.apply(null, ['RP6', { con", 'current: true }, ...rest]) }\nvoid regRP6')),
      'apply：数组里 rest 之前的显式选项').toEqual(['opt'])
    expect(concHits(bt("function regRP7(name: string, ...rest: [() => void]) { it.apply(null, [name, ...rest]) }\nvoid regRP7")),
      'apply：数组里的纯转发 rest').toEqual([])
    // `.call` / `.apply` 的实参整体经展开：先展开再剥 thisArg，否则展开结果被原始实参覆盖。
    // ⚠️ 本行样本必须整段写在一个字符串里 —— 从 `[` 处切开后前半段自带未闭合的 `[`，
    // 拼回来才是合法源码（切点只能落在成对的括号之间，否则样本本身语法错误）。
    expect(concHits(bt("it.call(...[null, 'RP8', { con", 'current: true }, () => {}] as const)')),
      '.call 的实参整体经展开').toEqual(['opt'])
    expect(concHits(bt("it.call(...[null, 'RP9', () => {}] as const)")), '.call 展开的合法串行登记').toEqual([])
    // ⚠️ **注册器的本地别名**（CR 第六十四轮 major）：`const check = it; check(…)` 是真登记，
    // 只认导入别名时整条被当成无关调用、选项里的并发开关被静默放行。
    expect(concHits(`const check = it\ncheck('AL1', { con${'current: true }'}, () => {})`),
      '测试注册器的本地别名同样是登记').toEqual(['opt'])
    expect(concHits(`const check = helper\ncheck('AL2', { con${'current: true }'}, () => {})`),
      '绑定到非测试函数的名字不是登记').toEqual([])
    expect(concHits(bt("it.apply(...[null, ['RP10', { con", 'current: true }, () => {}]] as const)')),
      '.apply 的两个实参整体经展开').toEqual(['opt'])
 // ⚠️ **本地别名保留 `.concurrent`修饰链**（CR第六十七轮 major）：
 // `const check = it.concurrent; check(…)`运行时就是并发登记。
 expect(concHits(`const check = it.con${'current'}\ncheck('AL3', () => {})`),
 '并发登记器的本地别名').toEqual(['alias:check'])
 expect(concHits(`const check = it.con${'current'}\ncheck.each([[1]])('AL4', () => {})`),
 '并发别名上的参数化登记').toEqual(['alias:check.each'])
 expect(concHits(`const check = it.con${'current'}\nconst c2 = check\nc2('AL5', () => {})`),
 '并发别名的传递闭包').toEqual(['alias:c2'])
 expect(concHits(`import * as vt from 'vitest'\nconst check = vt.it.con${'current'}\ncheck('AL6', () => {})`),
 '命名空间导入后的并发别名').toEqual(['alias:check'])
 expect(concHits(`const check = helper.con${'current'}\ncheck('AL7', () => {})`),
 '非 vitest的 .concurrent不是登记').toEqual([])
 expect(concHits(`const check = it\ncheck('AL8', { con${'current: false }'}, () => {})`),
 '无修饰的别名照旧按选项判（这里是显式串行）').toEqual([])

    // —— 3：非计算键 `__proto__` 设的是原型，不是自有键。Vitest 2.1.9 的套件在合并选项
    // **之前**直接读 options.concurrent / options.sequential，原型链上的开关因此生效（探针实测：
    // `{ __proto__: { concurrent: true } }` 的套件子用例真并发）。原型是字面量时静态能确定值，
    // 照常判并发 / 判串行；只有来源求不出才按「看不清」报。计算键 `['__proto__']` 是普通自有键。
    const proto = (name: string, opts: string): string[] => concHits(`describe('${name}', ${opts}, () => {})`)
    expect(proto('PT1', '{ __proto__: { con' + 'current: true } }'), '字面量原型上的并发开关可静态确定').toEqual(['opt'])
    expect(proto('PT2', "{ '__proto__': { se" + 'quential: false } }'), '字符串键同样是原型开关').toEqual(['opt'])
    // ⚠️ **再改判（CR 第六十三轮 major，真 runner 探针修正第六十二轮结论）**：计算键
    // `['__proto__']` 是字面量的**自有数据属性**，2.1.9 里它不会让套件或用例并发 —— 套件标志
    // 在合并**之前**从原对象读（`@vitest/runner/dist/index.js:551-552`），合并后
    // `concurrent`/`sequential` 又被规范成自有布尔（`:558-559`、测试收尾 `:451-452`）压过原型
    // 继承。探针（vitest 2.1.9，`--maxWorkers=1 --no-file-parallelism`，并发峰值）：describe
    // 计算键 → 子用例串行（peak 1）；带选项套件里 it 计算键 → 串行；顶层 it 计算键 → 串行；
    // 对照 describe 非计算 `__proto__` → 子用例并发（peak 2）。计算键按普通自有键放过。
    expect(proto('PT3', "{ ['__proto__']: { con" + 'current: true } }'), '计算键只是自有数据属性，不改原型').toEqual([])
    expect(proto('PT4', '{ __proto__: null }'), '原型设成 null 没有继承来的键').toEqual([])
    expect(proto('PT5', '{ __proto__: { timed' + 'out: 1 } }'), '原型上没有开关相关的键').toEqual([])
    expect(concHits(`import { protoOptsPT6 } from './x'\ndescribe('PT6', { __proto__: protoOptsPT6 }, () => {})`),
      '原型来源求不出 → 看不清').toEqual(['unknown'])
    expect(proto('PT7', '{ __proto__: { con' + 'current: true }, concurrent: false }'), '自己的 concurrent:false 盖过原型').toEqual([])
    expect(proto('PT8', '{ __proto__: { se' + 'quential: true } }'), '原型上的 sequential:true 是显式串行').toEqual([])
    expect(concHits(`it('PT9', { __proto__: { con` + 'current: true } }, () => {})'), 'it 的选项合并不看原型').toEqual([])
    expect(proto('PT10', '{ __proto__: { __proto__: { con' + 'current: true } } }'), '原型链上的开关同样生效').toEqual(['opt'])

    // —— 6：别名的**值选择**语义 —— `a ?? b` / `a || b` / `a && b` / 三元 的任一操作数
    // 都可能是结果；逗号表达式只交出最右操作数。静态收下所有可能的别名（只多报不漏报），
    // 但**复制对象**（`{ ...opts }`）不是别名：写副本不改变原对象。
    expect(concHits(`${bt('const oRP11 = ', Zq)}\nconst aliasRP11 = oRP11 ?? {}\naliasRP11.concurrent = true\nit('RP11', oRP11, () => {})`),
      '?? 的左侧可能是同一个对象').toEqual(['unknown'])
    expect(concHits(`${bt('const oRP12 = ', Zq)}\nconst aliasRP12 = oRP12 || {}\naliasRP12.concurrent = true\nit('RP12', oRP12, () => {})`),
      '|| 的左侧可能是同一个对象').toEqual(['unknown'])
    expect(concHits(`${bt('const oRP13 = ', Zq)}\nconst aliasRP13 = oRP13 && {}\naliasRP13.concurrent = true\nit('RP13', oRP13, () => {})`),
      '&& 的左侧可能是同一个对象').toEqual(['unknown'])
    expect(concHits(`${bt('const oRP14 = ', Zq)}\nconst aliasRP14 = cond ? oRP14 : {}\naliasRP14.concurrent = true\nit('RP14', oRP14, () => {})`),
      '三元任一分支都可能是同一个对象').toEqual(['unknown'])
    expect(concHits(`${bt('const oRP15 = ', Zq)}\nconst aliasRP15 = (0, oRP15)\naliasRP15.concurrent = true\nit('RP15', oRP15, () => {})`),
      '逗号表达式交出最右操作数').toEqual(['unknown'])
    expect(concHits(`${bt('const oRP16 = ', Zq)}\nconst copyRP16 = { ...oRP16 }\ncopyRP16.concurrent = true\nit('RP16', oRP16, () => {})`),
      '复制对象不是别名（合法样本）').toEqual([])
    expect(concHits(`${bt('const oRP17 = ', Zq)}\nlet aliasRP17\naliasRP17 = oRP17 ?? {}\nvoid aliasRP17\nit('RP17', oRP17, () => {})`),
      '赋值建立别名本身不是写入').toEqual([])
    expect(concHits(`${bt('const oRP18 = ', Zq)}\nconst aliasRP18 = (cond ? {} : oRP18)\naliasRP18.concurrent = true\nit('RP18', oRP18, () => {})`),
      '三元另一分支里的别名').toEqual(['unknown'])
    expect(parseTs).toBeTypeOf('function')
  })
})
