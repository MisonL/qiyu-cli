#!/usr/bin/env node
// Windows CI 的最小测试入口：只跑 win-acl 三个文件，单进程单 worker。
//
// ⚠️ 为什么不直接在 ci.yml 里写 vitest 开关：tests/docs.test.ts 有一条契约——CI 工作流
// 不得在任何位置（含注释）出现并发开关字面量，开关必须烤在命令链里。Windows job 只跑
// 这几个文件，不能复用 `npm test`（那是全量），所以把开关收进本脚本，ci.yml 只写脚本名。
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const vitestBin = join(process.cwd(), 'node_modules', 'vitest', 'vitest.mjs')
// win-acl-e2e 真的执行 PowerShell 写序脚本——没有它，26KB 脚本正文在 CI 里从未被执行。
// C2-core（2026-12-01）：SQLite 后端与闸门矩阵在 Windows 上也要绿（原生模块安装面 +
// 跨平台目录查询/锁语义）；这两个文件不含 POSIX 权限/符号链接语义，Windows 上成立。
const files = [
  'tests/core/win-acl.test.ts', 'tests/core/win-acl-write.test.ts', 'tests/core/win-acl-e2e.test.ts',
  'tests/store/sqlite.test.ts', 'tests/commands/read-path-gate.test.ts',
  // C2-read（2026-12-02）：SQLite 读路径在 Windows 上要有真实回归 —— 子进程 fork、SIGKILL
  // 超时、关键字闸门、跨后端 parity（IO 语义、路径转义、进程退出时机都是平台相关的）。
  // 「父进程被 SIGKILL 后子进程退出」与依赖 POSIX 信号的用例在文件内 skipIf(win32)。
  'tests/query/sandbox-sqlite.test.ts', 'tests/query/dialect-sqlite.test.ts',
  'tests/parity/read-path-parity.test.ts', 'tests/commands/query-sqlite.test.ts',
  'tests/store/catalog-read.test.ts',
  // 2026-12-07：撞锁判据的 Windows 形态（isLockError）与 GC 钉住回归首次进 CI ——
  // 该文件此前从不在 Windows 上跑，0.7.2 的真机首跑暴露过 isLockError 缺 Windows 模板
  // 的生产缺口。加入前已按文件头要求做真机确认：整文件 74/74 绿，逐臂变异真红
  // （RW/RO 各一次；只读持有者 e2e 与 hint 持库进程断言另行真机验证）。
  'tests/helpers/lock-holder.test.ts',
]
const r = spawnSync(process.execPath, [vitestBin, 'run', '--maxWorkers=1', '--no-file-parallelism', ...files], {
  stdio: 'inherit',
})
process.exit(r.status ?? 1)
