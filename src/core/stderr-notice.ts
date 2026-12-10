// src/core/stderr-notice.ts —— 「非错误信封的 stderr 诊断」的唯一出口。
//
// 为什么要有它：会话读族的失败捕获区（output.ts 的 captureFailures）承诺区内**不写
// 任何输出**，但存储/查询链上有两处 stderr 直写不走 fail()——store/config.ts 的权限
// 告警与 query/errors.ts 的 usage 诊断——实测会出现「stdout 说路径不回显、stderr 正
// 在打印绝对路径」的同调用两套说法（2026-12-10 scoped 复评 N2）。诊断一律经这里发，
// 捕获区激活时静默（由重渲后的固定文案承接可执行建议）。
//
// 放 core/ 是为了让 store/ 与 query/ 都能引用而不破坏分层（store 不得 import 上层命令
// 与 output；这个模块零依赖）。

let captureDepth = 0

/** output.ts 的 captureFailures 进出时调用；引用计数容忍将来的嵌套。 */
export function beginDiagnosticCapture(): void { captureDepth++ }
export function endDiagnosticCapture(): void { captureDepth = Math.max(0, captureDepth - 1) }

/** 非错误信封的 stderr 诊断（进度、告警）。捕获区内静默。 */
export function stderrDiagnostic(text: string): void {
  if (captureDepth > 0) return
  process.stderr.write(text.endsWith('\n') ? text : text + '\n')
}
