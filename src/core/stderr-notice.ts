// src/core/stderr-notice.ts —— 「非错误信封的 stderr 诊断」的唯一出口。
//
// 为什么要有它：会话读族的失败捕获区（output.ts 的 captureFailures）承诺区内**不写
// 任何输出**，但存储/查询链上有两处 stderr 直写不走 fail()——store/config.ts 的权限
// 告警与 query/errors.ts 的 usage 诊断——实测会出现「stdout 说路径不回显、stderr 正
// 在打印绝对路径」的同调用两套说法（2026-12-10 scoped 复评 N2）。诊断一律经这里发，
// 捕获区激活时只缓冲不写。
//
// 缓冲的去向由结束方式决定（2026-12-11 自查）：
//   · 捕获区以失败收场 → 丢弃。失败会被重渲为固定文案（可执行建议由文案承接），或按
//     原信封重放（usage 自带 stderr 诊断；ambiguous 只有信封）——区内再补一条只会重现
//     N2 的「同一次调用两套说法」。
//   · 捕获区以**成功**收场 → 补发。成功路径没有任何「路径不回显」的声明，若也丢弃，
//     同一本地状态（如 644 配置）在 `resolve --name` 下会警告、在 `session queue` 下
//     静默丢失——安全告警被吞，属于「同一契约两条出口」。
//
// 放 core/ 是为了让 store/ 与 query/ 都能引用而不破坏分层（store 不得 import 上层命令
// 与 output；这个模块零依赖）。

let captureDepth = 0
/** 捕获区激活期间缓冲的诊断；depth 归零时按调用方指示补发或丢弃。 */
let buffered: string[] | undefined

/** output.ts 的 captureFailures 进出时调用；引用计数容忍将来的嵌套。 */
export function beginDiagnosticCapture(): void {
  captureDepth++
  if (captureDepth === 1) buffered = []
}

/**
 * 结束一层捕获。`flush` 只在最外层生效：true = 把这期间缓冲的诊断补写到 stderr；
 * false = 丢弃（失败路径的既定口径）。
 */
export function endDiagnosticCapture(flush: boolean): void {
  captureDepth = Math.max(0, captureDepth - 1)
  if (captureDepth > 0) return
  const pending = buffered ?? []
  buffered = undefined
  if (!flush) return
  for (const text of pending) {
    process.stderr.write(text.endsWith('\n') ? text : text + '\n')
  }
}

/** 非错误信封的 stderr 诊断（进度、告警）。捕获区内只缓冲，不写。 */
export function stderrDiagnostic(text: string): void {
  if (captureDepth > 0) {
    buffered?.push(text)
    return
  }
  process.stderr.write(text.endsWith('\n') ? text : text + '\n')
}
