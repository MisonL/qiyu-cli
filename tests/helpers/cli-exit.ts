// tests/helpers/cli-exit.ts —— store 层测试调用 **CLI 出口**（`thrownToExit`）的唯一入口。
//
// 为什么要有这个文件（Claude recheck28 P3-4）：`thrownToExit` 是命令出口，它经 `fail()`
// 往 **stdout 写一条 `{"ok":false,…}` 信封**。store 层的用例只想验「kind → 退出码」这一条映射，
// 在进程内裸调它，每条用例都会往真 stdout 打一封信封 —— CI 日志里混进看起来像真实错误的
// JSON，宿主按行采集时难辨来源。这里把调用包进 `startCapture()`：
//   · `cap.run()` 让这次写入落进捕获缓冲（不进真 stdout）；
//   · `cap.writes > 0` 钉住「确实写了、且被捕获接住了」—— 去掉捕获这条断言必红，
//     不至于退化成「静默通过」。
// `tests/store-precheck-single-source.test.ts` 的守卫要求 `tests/store/**` 里不得再出现
// 裸 `thrownToExit(` —— 复制一份不带捕获的写法就是下一次噪音的来源。
import { expect } from 'vitest'
import { thrownToExit } from '../../src/commands/store.js'
import { startCapture } from './capture.js'

/** 在捕获句柄里跑一次 `thrownToExit`，返回它给出的退出码。 */
export function exitCodeOf(
  err: unknown, flags: { profileFlag?: string; backendFlag?: string; dbPath?: string } = {},
): number {
  const cap = startCapture()
  const code = cap.run(() => thrownToExit(err, flags.profileFlag, flags.backendFlag, flags.dbPath))
  expect(cap.writes, '信封必须落在捕获句柄里，不得打进真 stdout').toBeGreaterThan(0)
  return code
}
