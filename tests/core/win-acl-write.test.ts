// tests/core/win-acl-write.test.ts —— Windows 凭证写序（0.2.4）
//
// 本文件钉的是**通道与协议契约**：
// - 脚本源码纯 ASCII（PowerShell 5 按 ANSI 解码无 BOM UTF-8，中文会吞行——真机实测）；
// - secret 只经 stdin 传入：脚本、env、命令行参数里都不得出现；
// - 脚本经 gzip 压缩进 -EncodedCommand，**不落盘**（%TEMP% 可被替换的脚本能诱导 Node 发 secret）；
// - stdout 只认**最后一行**（PowerShell progress/CLIXML 噪声在前，真机实测）；
// - checkpoint 必须先走完才允许 READY；一切失败收敛到稳定字符串。
// macOS 上跑不起 powershell.exe，子进程一律注入替身。

import { gunzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  buildDefaultEnv, buildWritePayload, defaultTmpPath, renderWriteScript, commandText, parseWriteOutput,
  runWriteInteractive, CP_PREFIX, READY_LINE, RESULT_PREFIX, judgeCheckpoint, writeConfigFileWin32,
  WinWriteError, powershellPath, describeWriteRejection, WRITE_PROBLEMS, STAGES,
  type SpawnLike, type WriteScriptResult,
  type Stage, type WritePlan,
} from '../../src/core/win-acl-write.js'

const CONFIG = 'C:\\Users\\tester\\AppData\\Local\\qiyu\\config.json'
const PARENT = 'C:\\Users\\tester\\AppData\\Local\\qiyu'
const TMP = 'C:\\Users\\tester\\AppData\\Local\\qiyu\\.config.json.tmp-4321-1'
const USER_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001'

/** 高熵哨兵：任何一处出现都判泄漏（不会被误伤成普通子串）。 */
const SECRET = 'SENTINEL-SECRET-7f3a9c2e-DO-NOT-LEAK'
const CONFIG_JSON = JSON.stringify({ appId: 'app-1', appSecret: SECRET })

const plan = (over: Partial<WritePlan> = {}): WritePlan => ({
  configPath: CONFIG,
  parentDir: PARENT,
  tmpPath: TMP,
  ...over,
})

const FAILED: WriteScriptResult = { ok: false, stage: 'probe', problem: 'script-failed' }
// 复用档真实的第一条 checkpoint：phase=parent、created=false（READY 允许在这之后）。
const REUSE_CP = CP_PREFIX + JSON.stringify({ stage: 'probe', phase: 'parent', selfSid: USER_SID, created: false, groups: ['S-1-1-0;15'], restricted: [] })

/** 交互协议的子进程替身：记录写进 stdin 的内容、可按需发 stdout 行与事件。 */
class FakeChild {
  writes: string[] = []
  private out: ((c: Buffer | string) => void)[] = []
  private exit: ((code: unknown) => void)[] = []
  private close: ((code: unknown) => void)[] = []
  private error: ((e: unknown) => void)[] = []
  stdin = { write: (c: string) => { this.writes.push(c); return true }, end: () => {} }
  stdout = { on: (_e: 'data', cb: (c: Buffer | string) => void) => { this.out.push(cb) } }
  private errOut: ((c: Buffer | string) => void)[] = []
  stderr = { on: (_e: 'data', cb: (c: Buffer | string) => void) => { this.errOut.push(cb) } }
  on = (e: 'exit' | 'close' | 'error', cb: (arg: unknown) => void) => {
    if (e === 'exit') this.exit.push(cb)
    else if (e === 'close') this.close.push(cb)
    else this.error.push(cb)
  }
  kill = () => {}
  emitLine(s: string): void { for (const cb of this.out) cb(s + '\r\n') }
  emitStderr(s: string): void { for (const cb of this.errOut) cb(s) }
  emitClose(code = 0): void { for (const cb of this.close) cb(code) }
  emitExit(code: number): void { for (const cb of this.exit) cb(code) }
  emitError(e: unknown): void { for (const cb of this.error) cb(e) }
}



describe('renderWriteScript：纯 ASCII 骨架', () => {
  it('输出全部落在 ASCII 范围（/^[\\x00-\\x7F]*$/）', () => {
    const script = renderWriteScript(plan())
    expect(script.length).toBeGreaterThan(0)
    expect(script).toMatch(/^[\x00-\x7F]*$/)
  })

  it('路径与 secret 都不进脚本：路径经 env 传，secret 经 stdin', () => {
    const script = renderWriteScript(plan())
    expect(script).not.toContain(CONFIG)
    expect(script).not.toContain(PARENT)
  })

  it('注释里按顺序写出将来各阶段（probe → … → done）', () => {
    const script = renderWriteScript(plan())
    const stages: Stage[] = [
      'probe', 'create-tmp', 'verify-tmp', 'write-secret', 'close', 'check-reparse', 'replace', 'verify-target', 'done',
    ]
    let at = -1
    for (const s of stages) {
      const next = script.indexOf(s, at + 1)
      expect(next, `stage ${s} 应按次序出现在脚本注释里`).toBeGreaterThan(at)
      at = next
    }
  })

  it('脚本覆盖 ⓪–⑥ 机制与交互协议标记', () => {
    const script = renderWriteScript(plan())
    // 不借助 .NET 的写文件 API（内容只经我方句柄写）
    expect(script).not.toMatch(/WriteAllText|WriteAllBytes|Out-File|Set-Content/)
    expect(script).toMatch(/ConvertTo-Json -Compress/)
    expect(script).toMatch(/CreateRestricted/)
    expect(script).toMatch(/already-exists/)
    expect(script).toMatch(/0x13019f/)
    expect(script).toMatch(/TargetIsReparse/)
    expect(script).toMatch(/MoveFileExW\(\$tmp, \$file, \[uint32\]1\)/)
    expect(script).toMatch(/verify-target/)
    // ⓪：目录句柄、相对打开、按句柄取 ACL
    expect(script).toMatch(/OpenDir/)
    expect(script).toMatch(/OpenChildDir/)
    expect(script).toMatch(/AclJson/)
    // 协议：checkpoint 在写 secret 之前，READY 才读载荷
    expect(script).toMatch(/Emit \("QIYU-CP "/)
    expect(script).toMatch(/Emit "QIYU-READY"/)
    expect(script.indexOf('Emit "QIYU-READY"')).toBeLessThan(script.indexOf('Emit ("QIYU-RESULT "'))
  })

  it('%TEMP% 守卫排在 Add-Type 之前：判不了或对不可信主体可写 → 固定结果 + exit 0', () => {
    const script = renderWriteScript(plan())
    const guard = script.indexOf('$qgOk')
    expect(guard).toBeGreaterThan(0)
    // Add-Type 会把 C# 编译产物落到 %TEMP%；守卫必须在它之前，否则替换已经发生。
    expect(guard).toBeLessThan(script.indexOf('Add-Type -TypeDefinition'))
    expect(script).toContain('0x500D0116')
    const line = script.split(/\r?\n/).find((l) => l.includes('temp-insecure'))
    expect(line).toBeDefined()
    // 结果行是固定字面量（不经变量拼接，避免任何外部字节进入协议）。
    expect(line).toContain('QIYU-RESULT {"ok":false,"stage":"probe","problem":"temp-insecure"}')
    expect(line).toContain('exit 0')
    // 判不了也不放行：访问器异常落进 catch → $qgOk=$false。
    expect(script).toContain('} catch { $qgOk = $false }')
    expect(script).toContain('[System.IO.Path]::GetTempPath()')
    // null DACL（空 ACE 列表）不是「没人可写」：没有 D: 段 / NO_ACCESS_CONTROL 一律不放行。
    expect(script).toContain('NO_ACCESS_CONTROL')
    // 属主不受信 → 隐含 WRITE_DAC，判据必须拒绝（不能只看 ACE）。
    expect(script).toContain('-not ($qgTrust -contains $qgOwner)')
    // 仅继承给子项的写 ACE 同样致命（Add-Type 产物是子对象）——不允许跳过 INHERIT_ONLY。
    expect(script).not.toContain('PropagationFlags')
    // OWNER RIGHTS / CREATOR OWNER 对子对象解析为我们自己，按受信处理。
    expect(script).toContain("'S-1-3-4'")
    expect(script).toContain("'S-1-3-0'")
    // 不调用 Get-Acl/Set-Acl（模块在部分宿主加载不了，见 win-env.ts 的注释）。
    expect(script).not.toMatch(/Get-Acl\s+-/)
    expect(script).not.toMatch(/Set-Acl\s+-/)
    expect(script).toContain('GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])')
  })

  it('replace 失败按 GetLastError=5 区分成 replace-denied（权限）与 replace-failed（其他）', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('GetLastWin32Error() -eq 5')
    expect(script).toContain('"replace-denied"')
    expect(WRITE_PROBLEMS.has('replace-denied')).toBe(true)
    const d = describeWriteRejection('replace-denied')
    // 错误 5 不止 ACL 一种成因：只读属性同样让换名被拒。文案必须两种成因都点名，
    // 不能把「拒绝访问」直接说成「缺 DELETE」（CodeRabbit 2026-12-01）。
    expect(d?.what).toContain('删除权限')
    expect(d?.what).toContain('只读')
    expect(d?.fix).toContain('icacls')
  })

  it('脚本里每个成因/阶段字面量都在 WRITE_PROBLEMS ∪ STAGES（漏一个就被收敛成 script-failed）', () => {
    const script = renderWriteScript(plan())
    // 机械抽取全部「小写连字符」字符串字面量：成因既有直接赋值，也有动态分支
    // （`problem = if (...) {..} else { "unexpected-reply" }`）——只匹配 `problem = "..."`
    // 会漏掉后者（Codex 复查 P3 的 oracle 缺口）。阶段名也是小写连字符，按 STAGES 放行。
    const literals = new Set<string>([...script.matchAll(/"([a-z]+(?:-[a-z]+)+)"/g)].map((m) => m[1]))
    // 下限：解析没取到东西时空集合恒真。
    expect(literals.size).toBeGreaterThan(30)
    // 这三码分别是：曾漏集合（P2 两码）与动态分支形态（P3）。
    expect(literals.has('restricted-unparsable')).toBe(true)
    expect(literals.has('parent-is-reparse')).toBe(true)
    expect(literals.has('unexpected-reply')).toBe(true)
    const stages = new Set<string>(STAGES)
    for (const lit of literals) expect(WRITE_PROBLEMS.has(lit) || stages.has(lit), lit).toBe(true)
  })
})

describe('buildDefaultEnv / defaultTmpPath：路径经 env 传，secret 不进 env', () => {
  it('tmp 与目标同目录、名字沿用既有约定（换名必须同卷）', () => {
    const tmp = defaultTmpPath(CONFIG, 1234)
    expect(tmp.startsWith(PARENT + '\\')).toBe(true)
    expect(tmp).toMatch(/\.config\.json\.tmp-\d+-1234$/)
  })
  it('只放两个路径变量', () => {
    const env = buildDefaultEnv(CONFIG, PARENT, TMP)
    expect(env).toEqual({ QIYU_ACL_FILE: CONFIG, QIYU_ACL_PARENT: PARENT, QIYU_ACL_TMP: TMP })
  })
})

describe('buildWritePayload：整份配置是唯一载荷、不改内容', () => {
  it('config 逐字节等于入参', () => {
    const p = buildWritePayload(CONFIG_JSON)
    expect(p.config).toBe(CONFIG_JSON)
  })

  it('config 不是 JSON 字符串（不二次序列化）', () => {
    const p = buildWritePayload('{"a": 1}\n')
    expect(p.config).toBe('{"a": 1}\n')
    expect(p.config).not.toBe(JSON.stringify('{"a": 1}\n'))
  })

  it('载荷形状封闭：只有 config 一个字段（不留没人读的 secret 槽位）', () => {
    expect(buildWritePayload('plain')).toEqual({ config: 'plain' })
  })
})

describe('runWriteInteractive：命令行与环境里都没有 secret', () => {
  it('argv 只有固定开关 + 压缩脚本；env 只有白名单 + 路径键', async () => {
    const child = new FakeChild()
    const calls: { cmd: string; argv: string[]; opts: Record<string, unknown> }[] = []
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }),
      spawnImpl: (cmd, argv, opts) => { calls.push({ cmd, argv, opts }); return child },
      timeoutMs: 5000,
    })
    child.emitLine(REUSE_CP)
    child.emitLine(READY_LINE)
    child.emitLine(RESULT_PREFIX + '{"ok":true,"stage":"done"}')
    await expect(p).resolves.toEqual({ ok: true, stage: 'done' })
    const [call] = calls
    expect(call!.cmd).toBe(powershellPath())
    expect(call!.argv.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'])
    expect(call!.argv.join('\u0000')).not.toContain(SECRET)
    expect(call!.argv.join('\u0000')).not.toContain('-File')
    const env = call!.opts.env as Record<string, string>
    expect(env).toMatchObject({ QIYU_ACL_FILE: CONFIG, QIYU_ACL_PARENT: PARENT, QIYU_ACL_TMP: TMP })
    expect(JSON.stringify(env)).not.toContain(SECRET)
    expect(env.QIYU_APP_SECRET).toBeUndefined()
  })

  it('process.env 里的凭证变量不得进子进程 env（auth login 的 secret 来源之一）', async () => {
    const saved = process.env.QIYU_APP_SECRET
    process.env.QIYU_APP_SECRET = SECRET
    try {
      const child = new FakeChild()
      const calls: Record<string, unknown>[] = []
      const p = runWriteInteractive({
        script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
        config: CONFIG_JSON, onCheckpoint: () => ({ go: true }),
        spawnImpl: (_c, _a, opts) => { calls.push(opts); return child },
        timeoutMs: 5000,
      })
      child.emitLine(REUSE_CP)
      child.emitLine(READY_LINE)
      child.emitLine(RESULT_PREFIX + '{"ok":true,"stage":"done"}')
      await p
      const env = calls[0]!.env as Record<string, string>
      expect(env.QIYU_APP_SECRET).toBeUndefined()
      expect(JSON.stringify(env)).not.toContain(SECRET)
    } finally {
      if (saved === undefined) delete process.env.QIYU_APP_SECRET
      else process.env.QIYU_APP_SECRET = saved
    }
  })

  it('脚本经 gzip 压缩进 -Command 文本、能逐字节还原、不落盘', () => {
    const script = renderWriteScript(plan())
    const text = commandText(script)
    // 纯 ASCII；spawn 的 Windows 引号规则只涉及双引号，这里不许出现
    expect(text).toMatch(/^[\x00-\x7F]*$/)
    expect(text).not.toContain('"')
    expect(text).toContain('Invoke-Expression $s')
    const b64 = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(text)![1]!
    expect(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8')).toBe(script)
    // 必须落在 Windows 32767 字符命令行上限内（脚本再长也要留余量）
    expect(text.length).toBeLessThan(30_000)
  })
})

describe('parseWriteOutput：单行结果的纯解析（最后一行）', () => {
  const okJson = '{"ok":true,"stage":"done","path":"C:\\\\x\\\\config.json","sddlReadback":"D:P(A;;0x13019f;;;S-1-5-21-1)"}'
  const okResult: WriteScriptResult = { ok: true, stage: 'done', path: 'C:\\x\\config.json', sddlReadback: 'D:P(A;;0x13019f;;;S-1-5-21-1)' }
  const cases: [string, string, WriteScriptResult | null][] = [
    ['stdout 空', '', null],
    ['stdout 非 JSON', 'not json at all', null],
    ['stdout 是 JSON 但不是对象', '"done"', null],
    ['stdout JSON 缺 ok/stage', '{"ok":true}', null],
    ['stdout ok 不是布尔', '{"ok":"yes","stage":"done"}', null],
    ['stdout stage 不在 Stage 集合', '{"ok":true,"stage":"nope"}', null],
    ['ok:false 但缺 problem', '{"ok":false,"stage":"probe"}', null],
    ['ok:false 且 stage 是 done（自相矛盾的另一面）', '{"ok":false,"stage":"done","problem":"x"}', null],
    ['ok:false 的 problem 不在封闭集合', '{"ok":false,"stage":"probe","problem":"Access denied to C:\\\\Users"}', null],
    ['ok:true 带 problem（自相矛盾）', '{"ok":true,"stage":"done","problem":"x"}', null],
    ['path/sddlReadback 类型不对', '{"ok":true,"stage":"done","path":42}', null],
    ['tmpLeft 非布尔', '{"ok":false,"stage":"replace","problem":"replace-failed","tmpLeft":"yes"}', null],
    ['selfSid 形状不是 SID（会被渲染进 hint）', '{"ok":false,"stage":"probe","problem":"parent-writable","selfSid":"S-1\'); rm -rf /"}', null],
    ['前面有 progress/CLIXML 噪声、JSON 在最后一行', ['#< CLIXML', '<Objs/>', 'noise {"ok":false,"stage":"probe"}', okJson].join('\r\n'), okResult],
    ['最后一行后有空白/换行', okJson + '\r\n\r\n', okResult],
    ['噪声在前、失败 JSON 在最后', ['some progress', '{"ok":false,"stage":"create-tmp","problem":"already-exists"}'].join('\n'),
      { ok: false, stage: 'create-tmp', problem: 'already-exists' }],
    ['最后一行是噪声、JSON 在中间', [okJson, 'trailing garbage'].join('\n'), null],
  ]
  it.each(cases)('%s', (_label, stdout, expected) => {
    expect(parseWriteOutput(stdout)).toEqual(expected)
  })

  it('未知字段不透传（结果形状封闭）；tmpLeft 复制', () => {
    expect(parseWriteOutput('{"ok":true,"stage":"done","secret":"leak?"}')).toEqual({ ok: true, stage: 'done' })
    expect(parseWriteOutput('QIYU-RESULT ' + JSON.stringify({ ok: false, stage: 'replace', problem: 'replace-failed', tmpLeft: true })))
      .toMatchObject({ ok: false, stage: 'replace', problem: 'replace-failed', tmpLeft: true })
  })
})

describe('runWriteInteractive：secret 只在 READY 之后进入子进程', () => {


  it('happy path：CP→GO、READY→载荷、RESULT→结果；载荷前没有 secret', async () => {
    const child = new FakeChild()
    const spawnArgs: { cmd: string; argv: string[]; opts: Record<string, unknown> }[] = []
    const spawnImpl: SpawnLike = (cmd, argv, opts) => { spawnArgs.push({ cmd, argv, opts }); return child }
    const decide = vi.fn(() => ({ go: true as const }))
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: decide, spawnImpl, timeoutMs: 5000,
    })

    child.emitLine('noise line')
    child.emitLine(REUSE_CP)
    expect(child.writes).toEqual(['GO\n'])
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ stage: 'probe', phase: 'parent', selfSid: USER_SID }))

    child.emitLine(READY_LINE)
    expect(child.writes[1]).toBe(JSON.stringify({ config: CONFIG_JSON }) + '\n')
    // 载荷里有 secret，但它只在第 2 次写入时出现；argv/env 都没有
    expect(spawnArgs[0]!.argv.join('\u0000')).not.toContain(SECRET)
    expect(JSON.stringify(spawnArgs[0]!.opts.env)).not.toContain(SECRET)

    child.emitLine(RESULT_PREFIX + '{"ok":true,"stage":"done"}')
    await expect(p).resolves.toEqual({ ok: true, stage: 'done' })
  })

  it('stderr 默认丢弃（不阻塞、不进结果）；onStderr 观察缝只收观察者', async () => {
    // 默认路径：没有 onStderr 时 stderr 数据照样被消费（否则 64KB 管道写满会阻塞子进程）。
    const child1 = new FakeChild()
    const p1 = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child1, timeoutMs: 5000,
    })
    child1.emitStderr('WARNING: something\n')
    child1.emitLine(REUSE_CP)
    child1.emitLine(READY_LINE)
    child1.emitLine(RESULT_PREFIX + '{"ok":true,"stage":"done"}')
    await expect(p1).resolves.toEqual({ ok: true, stage: 'done' })

    // 观察缝：测试拿得到原文，且观察者抛错不影响协议。
    const child2 = new FakeChild()
    const seen: string[] = []
    const p2 = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child2, timeoutMs: 5000,
      onStderr: (t) => { seen.push(t); throw new Error('observer bug') },
    })
    child2.emitStderr('first\n')
    child2.emitStderr('second\n')
    child2.emitLine(REUSE_CP)
    child2.emitLine(READY_LINE)
    child2.emitLine(RESULT_PREFIX + '{"ok":true,"stage":"done"}')
    await expect(p2).resolves.toEqual({ ok: true, stage: 'done' })
    expect(seen).toEqual(['first\n', 'second\n'])
  })

  it('STOP 后即使脚本打印 READY 也不得发送载荷', async () => {
    const child = new FakeChild()
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON,
      onCheckpoint: () => ({ go: false, problem: 'parent-writable' }),
      spawnImpl: () => child, timeoutMs: 5000,
    })
    child.emitLine(REUSE_CP)
    expect(child.writes).toEqual(['STOP parent-writable\n'])
    child.emitLine(READY_LINE)
    expect(child.writes).toEqual(['STOP parent-writable\n'])
    await expect(p).resolves.toEqual({ ok: false, stage: 'probe', problem: 'parent-writable' })
  })

  it('超时 / 无结果退出 / 结果行畸形 → script-failed', async () => {
    const mk = (): FakeChild => new FakeChild()
    const runWith = (timeoutMs: number, drive: (c: FakeChild) => void): Promise<WriteScriptResult> => {
      const c = mk()
      const p = runWriteInteractive({
        script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
        config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => c, timeoutMs,
      })
      drive(c)
      return p
    }
    await expect(runWith(30, () => {})).resolves.toEqual(FAILED)
    await expect(runWith(5000, (c) => c.emitClose(1))).resolves.toEqual(FAILED)
    await expect(runWith(5000, (c) => c.emitLine(RESULT_PREFIX + 'not json'))).resolves.toEqual(FAILED)
  })

  it('checkpoint 出现在载荷之后 → 协议被破坏；载荷已发出，结果未知而不是「未写入」', async () => {
    const child = new FakeChild()
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child, timeoutMs: 5000,
    })
    child.emitLine(REUSE_CP)
    child.emitLine(READY_LINE)
    child.emitLine(REUSE_CP)
    await expect(p).resolves.toMatchObject({ ok: false, outcomeUnknown: true })
  })

  it('没走完 checkpoint 就 READY → 不发载荷（脚本不能跳过判定要 secret）', async () => {
    const child = new FakeChild()
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child, timeoutMs: 5000,
    })
    child.emitLine(READY_LINE)
    expect(child.writes).toEqual([])
    await expect(p).resolves.toEqual(FAILED)
  })

  it('parent(created=true) 之后没有 created 相位就 READY → 不发载荷', async () => {
    const child = new FakeChild()
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child, timeoutMs: 5000,
    })
    child.emitLine(CP_PREFIX + JSON.stringify({ stage: 'probe', phase: 'parent', selfSid: USER_SID, created: true, groups: ['S-1-1-0;15'], restricted: [] }))
    child.emitLine(READY_LINE)
    expect(child.writes).toEqual(['GO\n'])
    await expect(p).resolves.toEqual(FAILED)
  })

  it('checkpoint 形状/次序不合法 → 不发载荷', async () => {
    const cases: unknown[] = [
      {}, // 缺 phase
      { stage: 'probe', phase: 'middle', selfSid: USER_SID, created: false, groups: [], restricted: [] }, // 非法相位
      { stage: 'probe', phase: 'parent', selfSid: 'tester', created: false, groups: [], restricted: [] }, // selfSid 形状
      { stage: 'probe', phase: 'parent', selfSid: USER_SID, created: 'yes', groups: [], restricted: [] }, // created 非布尔
      { stage: 'probe', phase: 'parent', selfSid: USER_SID, created: false, groups: 'x' }, // groups 非数组
      { stage: 'verify-target', phase: 'parent', selfSid: USER_SID, created: false, groups: [], restricted: [] }, // stage 不是 probe
    ]
    for (const cp of cases) {
      const child = new FakeChild()
      const p = runWriteInteractive({
        script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
        config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child, timeoutMs: 5000,
      })
      child.emitLine(CP_PREFIX + JSON.stringify(cp))
      expect(child.writes, JSON.stringify(cp)).toEqual([])
      await expect(p, JSON.stringify(cp)).resolves.toEqual(FAILED)
    }
  })

  it('相位重复 / created 夹在中间 → 协议破坏', async () => {
    const run = (lines: string[]) => {
      const child = new FakeChild()
      const p = runWriteInteractive({
        script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
        config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child, timeoutMs: 5000,
      })
      for (const l of lines) child.emitLine(l)
      return p
    }
    const cp = (phase: string, created: boolean) => CP_PREFIX + JSON.stringify({
      stage: 'probe', phase, selfSid: USER_SID, created, groups: ['S-1-1-0;15'], restricted: [],
    })
    await expect(run([cp('parent', false), cp('parent', false)])).resolves.toEqual(FAILED)
    await expect(run([cp('created', true)])).resolves.toEqual(FAILED) // created 前必须有 parent
  })

  it('没发载荷就报 done（或 write-secret 之后的结果）→ 协议破坏，不采信', async () => {
    const run = (result: unknown) => {
      const child = new FakeChild()
      const p = runWriteInteractive({
        script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
        config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => child, timeoutMs: 5000,
      })
      child.emitLine(RESULT_PREFIX + JSON.stringify(result))
      return p
    }
    await expect(run({ ok: true, stage: 'done' })).resolves.toEqual(FAILED)
    await expect(run({ ok: false, stage: 'verify-target', problem: 'target-sddl-mismatch' })).resolves.toEqual(FAILED)
    // 载荷之前的阶段仍然采信（脚本在判定前后就能失败）
    await expect(run({ ok: false, stage: 'create-tmp', problem: 'already-exists' }))
      .resolves.toEqual({ ok: false, stage: 'create-tmp', problem: 'already-exists' })
  })

  it('结果 problem 只认封闭集合：任意文本（如外部报文）不得经结果行回传给上层', async () => {
    const pass = (stdout: string): WriteScriptResult | null => parseWriteOutput(`QIYU-RESULT ${stdout}`)
    // 英文散文 / 路径 / 伪造的分隔符：都不是合法码 → script-failed
    expect(pass(JSON.stringify({ ok: false, stage: 'probe', problem: 'Access denied to C:\\Users' }))).toBeNull()
    // ok:true 带 problem 是自相矛盾的结果行
    expect(pass(JSON.stringify({ ok: true, stage: 'done', problem: 'x' }))).toBeNull()
    // selfSid 形状不是 SID → 不采信（它会被渲染进 hint）
    expect(pass(JSON.stringify({ ok: false, stage: 'probe', problem: 'parent-writable', selfSid: "S-1'); rm -rf /" }))).toBeNull()
    // 合法码照常通过
    expect(pass(JSON.stringify({ ok: false, stage: 'probe', problem: 'parent-open-failed', selfSid: USER_SID })))
      .toMatchObject({ ok: false, problem: 'parent-open-failed', selfSid: USER_SID })
  })
})

// ── Task 6：判定与 win32 写入入口 ──────────────────────────────────────────
describe('judgeCheckpoint / writeConfigFileWin32', () => {
  const DIR_FA = 0x1f01ff
  const aclJson = (over: Record<string, unknown> = {}): string => JSON.stringify({
    sddl: 'D:PAI',
    daclProtected: true,
    ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: DIR_FA, inheritOnly: false }],
    ...over,
  })
  const parentAcl = (): string => JSON.stringify({
    sddl: 'D:AI',
    daclProtected: false,
    ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: DIR_FA, inheritOnly: false }],
  })

  it('复用档全绿 → GO；宽松父目录 → parent-writable', () => {
    expect(judgeCheckpoint({ stage: 'probe', phase: 'parent', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: false, identityMatch: true, reparse: false, qiyu: aclJson(), parent: parentAcl() }))
      .toEqual({ go: true })
    const looseParent = JSON.stringify({
      sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
      aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: 'S-1-1-0', mask: 0x2, inheritOnly: false }],
    })
    expect(judgeCheckpoint({ stage: 'probe', phase: 'parent', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: false, identityMatch: true, reparse: false, qiyu: aclJson(), parent: looseParent }))
      .toEqual({ go: false, problem: 'parent-writable' })
  })

  it('身份不符 / 重解析点 / 目录配方不合规 → 各自 STOP', () => {
    expect(judgeCheckpoint({ stage: 'probe', phase: 'created', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: true, identityMatch: false, reparse: false, qiyu: aclJson(), parent: parentAcl() }))
      .toEqual({ go: false, problem: 'dir-identity-mismatch' })
    expect(judgeCheckpoint({ stage: 'probe', phase: 'created', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: true, identityMatch: true, reparse: true, qiyu: aclJson(), parent: parentAcl() }))
      .toEqual({ go: false, problem: 'dir-is-reparse' })
    expect(judgeCheckpoint({ stage: 'probe', phase: 'created', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: true, identityMatch: true, reparse: false, qiyu: aclJson({ daclProtected: false }), parent: parentAcl() }))
      .toEqual({ go: false, problem: 'dacl-inherited' })
  })

  it('首次登录：parent 阶段 created=true 时不要求身份（目录尚不存在）', () => {
    expect(judgeCheckpoint({ stage: 'probe', phase: 'parent', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: true, parent: parentAcl() }))
      .toEqual({ go: true })
  })

  it('writeConfigFileWin32：done 才成功；其余 stage 抛 WinWriteError（不返回部分成功）', async () => {
    const okRun = vi.fn(async () => ({ ok: true, stage: 'done' as const }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: okRun as never })).resolves.toBeUndefined()
    const failRun = vi.fn(async () => ({ ok: false, stage: 'verify-tmp' as const, problem: 'sddl-mismatch' }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: failRun as never })).rejects.toMatchObject({
      name: 'WinWriteError', stage: 'verify-tmp', problem: 'sddl-mismatch',
    })
    const partialRun = vi.fn(async () => ({ ok: true, stage: 'write-secret' as const }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: partialRun as never })).rejects.toMatchObject({ stage: 'write-secret' })
  })
})

// ── 2026-11-28 真机：全新账户没有 ~/.config ────────────────────────────────
describe('⓪ 缺失的上级目录（~/.config）', () => {
  it('先尝试打开，缺失时用目录配方创建再重新绑定（顺序钉住）', () => {
    const script = renderWriteScript(plan())
    // 按整行定位：'OpenDir($up' 是 'OpenDir($up2' 的前缀，子串搜索会锚到错误的行
    const openAt = script.indexOf('$ph = [QiyuWrite]::OpenDir($up, [ref]$err)')
    const createAt = script.indexOf('CreateDir($up')
    const reopenAt = script.indexOf('$ph = [QiyuWrite]::OpenDir($up, [ref]$err)', openAt + 1)
    expect(openAt).toBeGreaterThan(-1)
    expect(createAt).toBeGreaterThan(openAt)
    expect(reopenAt).toBeGreaterThan(createAt)
    // 只对「不存在」两码走创建，其它错误照旧 parent-open-failed
    expect(script).toMatch(/\$err -ne 2 -and \$err -ne 3\) \{ \$result\.problem = "parent-open-failed"/)
    expect(script).toContain('parent-create-failed')
  })

  it('WinWriteError 携带 selfSid，供 hint 渲染 icacls', async () => {
    const run = vi.fn(async () => ({ ok: false, stage: 'probe' as const, problem: 'parent-writable', selfSid: USER_SID }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: run as never })).rejects.toMatchObject({
      selfSid: USER_SID,
    })
  })
})

// ── 真机首登回归（2026-11-28）：CP2 只带新建目录材料 ────────────────────────
describe('judgeCheckpoint：created 阶段不需要 parent', () => {
  const good = (): Record<string, unknown> => {
    const FA = 0x1f01ff
    return {
      stage: 'probe', phase: 'created', selfSid: USER_SID,
      groups: ['S-1-1-0;15'], restricted: [], created: true,
      identityMatch: true, reparse: false,
      qiyu: JSON.stringify({
        sddl: 'D:PAI', daclProtected: true, ownerSid: USER_SID,
        aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: FA, inheritOnly: false }],
      }),
    }
  }
  it('缺 parent 也放行（父目录已在 CP1 判过）', () => {
    expect(judgeCheckpoint(good() as never)).toEqual({ go: true })
  })
  it('新建目录配方不合规仍 STOP', () => {
    const cp = good()
    cp.qiyu = JSON.stringify({ sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID, aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false }] })
    expect(judgeCheckpoint(cp as never)).toEqual({ go: false, problem: 'dacl-inherited' })
  })
})


describe('Codex 65 写序修复', () => {
  it('文件配方含 DELETE（0x13019f，规格 §2.4a）；不再出现无 DELETE 的 0x12019f', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('0x13019f')
    expect(script).toContain('$fileDacl = "D:P(A;;0x13019f;;;" + $sid + ")"')
    expect(script).not.toContain('0x12019f')
  })

  it('配方按结构化比较（属主相等 + DACL 文本相等），不做整串 Contains', () => {
    const script = renderWriteScript(plan())
    // 整串 Contains 会放过「多一条名单外 ACE」；字符串裁剪 O:/D: 也挡不住组段。
    expect(script).not.toContain('.Contains($fileDacl)')
    expect(script).not.toMatch(/StartsWith\("O:/)
    expect(script).toContain('RecipeProblem($h, $fileSddl)')
    expect(script).toContain('RecipeProblem($fh, $fileSddl)')
    // AI 标志只在 DACL 文本的规范化里剔除（保留其余控制位与 ACE 列表）
    expect(script).toContain('Replace("AI", "")')
  })

  it('注释行不得直接跟在续行符之后（反引号会吞注释，续行后语句被消除）', () => {
    const lines = renderWriteScript(plan()).split('\r\n')
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trimStart().startsWith('#')) {
        expect(lines[i - 1].trimEnd().endsWith('`'), `第 ${i} 行的注释被上一层续行吞掉：${lines[i]}`).toBe(false)
      }
    }

  })

  it('只删本次创建的 tmp：already-exists 时同名文件不是我们的', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('$createdTmp = $false')
    expect(script).toContain('$createdTmp = $true')
    expect(script).toContain('if ($createdTmp -and $result.stage -cne "done")')
  })

  it('失败收尾会尝试删除含 secret 的 tmp 并报告残留', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('[System.IO.File]::Delete($tmp)')
    expect(script).toContain('$result.tmpLeft = if ($del) { [System.IO.File]::Exists($tmp) } else { $true }')
    // 删除前必须按 qiyu 句柄相对打开、比对身份：祖先被换时绝对路径会指向别人的同名文件
    const delAt = script.indexOf('[System.IO.File]::Delete($tmp)')
    const bindAt = script.lastIndexOf('OpenChildFile($qi, (Split-Path -Leaf $tmp)', delAt)
    expect(bindAt).toBeGreaterThan(-1)
    expect(bindAt).toBeLessThan(delAt)
  })

  it('关键操作顺序：绑定父目录 → 受限创建 → 同一句柄写入 → 关闭 → 换名', () => {
    const script = renderWriteScript(plan())
    const order = ['$ph = [QiyuWrite]::OpenDir($up', 'CreateRestricted($tmp', 'WriteAll($h', 'CloseHandle($h)', 'MoveFileExW($tmp, $file']
    const idx = order.map((op) => script.indexOf(op))
    for (let i = 0; i < idx.length; i++) {
      expect(idx[i], `${order[i]} 应在脚本里`).toBeGreaterThan(-1)
      if (i > 0) expect(idx[i], `${order[i]} 应在 ${order[i - 1]} 之后`).toBeGreaterThan(idx[i - 1])
    }
  })

  it('wroteTarget 只在 verify-target 阶段为真；tmpLeft 透传给上层', async () => {
    const run = vi.fn(async () => ({ ok: false, stage: 'verify-target' as const, problem: 'target-sddl-mismatch', selfSid: USER_SID }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: run as never })).rejects.toMatchObject({
      stage: 'verify-target', wroteTarget: true,
    })
    const run2 = vi.fn(async () => ({ ok: false, stage: 'replace' as const, problem: 'replace-failed', tmpLeft: true }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: run2 as never })).rejects.toMatchObject({
      wroteTarget: false, tmpLeft: true,
    })
  })
})


describe('Codex 复查：tmpLeft 必须经结果解析器', () => {
  it('结果行里的 tmpLeft 被复制，而不是在 coerceResult 丢弃', () => {
    const out = parseWriteOutput('QIYU-RESULT ' + JSON.stringify({ ok: false, stage: 'replace', problem: 'replace-failed', tmpLeft: true }))
    expect(out).toMatchObject({ ok: false, stage: 'replace', problem: 'replace-failed', tmpLeft: true })
  })
  it('tmpLeft 非布尔 → 结果形状不合法（解析失败）', () => {
    const out = parseWriteOutput('QIYU-RESULT ' + JSON.stringify({ ok: false, stage: 'replace', problem: 'replace-failed', tmpLeft: 'yes' }))
    expect(out).toBeNull()
  })
})


describe('CodeRabbit 17：写序安全面修复', () => {
  it('文件与目录 SD 都显式写属主（提权令牌默认属主可能是 Administrators）', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('$dirDacl = "D:P(A;;FA;;;" + $sid + ")"')
    expect(script).toContain('$fileSddl = "O:" + $sid + $fileDacl')
    expect(script).toContain('$dirSddl = "O:" + $sid + $dirDacl')
  })

  it('身份读不到/重解析点判不了 → 在发 CP 之前就停，不能把两个空串当相等', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('identity-failed')
    expect(script).toContain('reparse-check-failed')
    expect(script).toMatch(/\$idRel -eq "" -or \$idQ -eq ""/)
  })

  it('换入后按句柄复核身份与 ACL（Get-Acl 路径读不再作为终判）', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('OpenFile($file')
    expect(script).toContain('target-identity-mismatch')
    expect(script).toContain('RecipeProblem($fh, $fileSddl)')
    expect(script).not.toContain('(Get-Acl -LiteralPath $file)')
  })

  it('换入成功后不再把 tmp 名字当自己的（$createdTmp 复位）', () => {
    const script = renderWriteScript(plan())
    const moveAt = script.indexOf('MoveFileExW($tmp, $file')
    const resetAt = script.indexOf('$createdTmp = $false', moveAt)
    expect(resetAt).toBeGreaterThan(moveAt)
  })

  it('脚本对意料之外的回复只报固定码，不回显回复内容（secret 不得进错误文本）', () => {
    // 脚本侧固定码：回声路径已被固定码取代（三条 ReadCtl 判定分支都只给 unexpected-reply）
    const script = renderWriteScript(plan())
    const fixed = script.split('"unexpected-reply"').length - 1
    expect(fixed).toBe(3)
    expect(script).toContain('$reply.Substring(5)')
    // 且不把 $reply 本身写进结果（只取其 STOP 后缀或固定码）
    expect(script).not.toMatch(/\$result\.problem = \$r(e|el|eply)/)
  })

  it('载荷发出后子进程关闭 stdin 出错 → 结果未知（不能说未写入）', async () => {
    const c = new FakeChildForUnknown()
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => c as never, timeoutMs: 100,
    })
    c.emitLine(REUSE_CP)
    c.emitLine('QIYU-READY')
    c.emitStdinError()
    await expect(p).resolves.toMatchObject({ ok: false, outcomeUnknown: true, stage: 'write-secret' })
  })

  it('载荷发出后进程 close → 结果未知；载荷发出前 close 仍是 script-failed', async () => {
    const mk = () => new FakeChildForUnknown()
    const run = (drive: (c: FakeChildForUnknown) => void) => {
      const c = mk()
      const p = runWriteInteractive({
        script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
        config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => c as never, timeoutMs: 5000,
      })
      drive(c)
      return p
    }
    await expect(run((c) => { c.emitLine(REUSE_CP); c.emitLine('QIYU-READY'); c.emitClose(1) }))
      .resolves.toMatchObject({ outcomeUnknown: true })
    const pre = await run((c) => c.emitClose(1))
    expect(pre).toMatchObject({ ok: false, stage: 'probe' })
    expect(pre.outcomeUnknown).toBeUndefined()
  })
})

class FakeChildForUnknown {
  writes: string[] = []
  private out: ((c: Buffer | string) => void)[] = []
  private closeCbs: ((code: unknown) => void)[] = []
  private errCbs: ((e: unknown) => void)[] = []
  private stdinErr: ((e: unknown) => void)[] = []
  stdin = { write: (c: string) => { this.writes.push(c); return true }, end: () => {}, on: (_e: 'error', cb: (e: unknown) => void) => { this.stdinErr.push(cb) } }
  stdout = { on: (_e: 'data', cb: (c: Buffer | string) => void) => { this.out.push(cb) } }
  stderr = { on: () => {} }
  on = (e: 'exit' | 'close' | 'error', cb: (arg: unknown) => void) => {
    if (e === 'close') this.closeCbs.push(cb)
    else if (e === 'error') this.errCbs.push(cb)
  }
  kill = () => {}
  emitLine(s: string): void { for (const cb of this.out) cb(s + '\r\n') }
  emitClose(code = 0): void { for (const cb of this.closeCbs) cb(code) }
  emitStdinError(): void { for (const cb of this.stdinErr) cb(new Error('EPIPE')) }
}


describe('PowerShell 保留变量守卫（真机 script-error 事故 2026-11-28）', () => {
  it('脚本不得给 $home/$input/$args/$error/$host/$pwd 等自动变量赋值', () => {
    const script = renderWriteScript(plan())
    // 事故形态：`$home = Split-Path ...` → SessionStateUnauthorizedAccessException（$HOME 只读），
    // 被 catch 统一收敛成 script-error，看不出成因。
    for (const name of ['home', 'input', 'args', 'error', 'host', 'pwd', 'profile', 'pshome']) {
      expect(script, name).not.toMatch(new RegExp('\\$' + name + '\\s*=', 'i'))
    }
  })
})


describe('Codex CR17 复查：祖先语境 / 结果未知 / 目标被替换', () => {
  const goodParent = (): string => JSON.stringify({
    sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false }],
  })
  const nullDacl = (): string => JSON.stringify({ sddl: 'O:' + USER_SID, daclProtected: false, ownerSid: USER_SID, aces: [] })

  it('HOME 的 null DACL → ancestor-dacl-missing（不是未加前缀的 dacl-missing）', () => {
    expect(judgeCheckpoint({
      stage: 'probe', phase: 'parent', selfSid: USER_SID,
      groups: ['S-1-1-0;15'], restricted: [], created: true, home: nullDacl(), parent: goodParent(),
    })).toEqual({ go: false, problem: 'ancestor-dacl-missing' })
  })

  it('父目录的 null DACL → parent-dacl-missing', () => {
    expect(judgeCheckpoint({
      stage: 'probe', phase: 'parent', selfSid: USER_SID,
      groups: ['S-1-1-0;15'], restricted: [], created: true, parent: nullDacl(),
    })).toEqual({ go: false, problem: 'parent-dacl-missing' })
  })

  it('脚本：自建 .config 前 HOME 读空即停；建后比身份/重解析点', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('ancestor-unparsable')
    expect(script).toContain('ancestor-identity-mismatch')
    expect(script).toContain('ancestor-is-reparse')
    expect(script).toContain('OpenFile')
    expect(script).toContain('0x200000') // FILE_FLAG_OPEN_REPARSE_POINT
  })

  it('载荷已发出后收到畸形结果 → 结果未知（不是 script-failed）', async () => {
    const c = new FakeChildForUnknown()
    const p = runWriteInteractive({
      script: renderWriteScript(plan()), configPath: CONFIG, parentDir: PARENT, tmpPath: TMP,
      config: CONFIG_JSON, onCheckpoint: () => ({ go: true }), spawnImpl: () => c as never, timeoutMs: 5000,
    })
    c.emitLine(REUSE_CP)
    c.emitLine('QIYU-READY')
    c.emitLine('QIYU-RESULT {broken')
    await expect(p).resolves.toMatchObject({ outcomeUnknown: true })
  })

  it('wroteTarget 只对「身份通过、ACL 不符」成立；身份不符说明目标被替换', async () => {
    const mk = (problem: string) => vi.fn(async () => ({ ok: false, stage: 'verify-target' as const, problem }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: mk('target-sddl-mismatch') as never }))
      .rejects.toMatchObject({ wroteTarget: true })
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: mk('target-identity-mismatch') as never }))
      .rejects.toMatchObject({ wroteTarget: false })
  })
})


describe('Codex 第三轮复查：祖先 checkpoint 与会话组', () => {
  const USERS = 'S-1-5-32-545'
  const goodParent = (): string => JSON.stringify({
    sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false }],
  })
  const goodHome = (): string => JSON.stringify({
    sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false }],
  })
  const dirWithUsersDeny = (): string => JSON.stringify({
    sddl: 'D:P', daclProtected: true, ownerSid: USER_SID,
    aces: [
      { type: 'Deny', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USERS, mask: 0x10000, inheritOnly: false },
      { type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false },
    ],
  })

  it('脚本在建 .config 之前先发 phase=ancestor 的 checkpoint（STOP 不留目录）', () => {
    const script = renderWriteScript(plan())
    const cpAncestor = script.indexOf('phase = "ancestor"')
    const createConfig = script.indexOf('CreateDir($up')
    expect(cpAncestor).toBeGreaterThan(-1)
    expect(createConfig).toBeGreaterThan(cpAncestor)
    expect(script).toContain('GroupList()')
  })

  it('ancestor 阶段：HOME 写面不合格 → ancestor-writable', () => {
    const loose = JSON.stringify({
      sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
      aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: 'S-1-1-0', mask: 0x2, inheritOnly: false }],
    })
    expect(judgeCheckpoint({ stage: 'probe', phase: 'ancestor', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: false, home: loose }))
      .toEqual({ go: false, problem: 'ancestor-writable' })
  })

  it('checkpoint 的令牌组参与目录判据：deny Users 拿掉 DELETE → dir-recipe-mismatch', () => {
    const cp = {
      stage: 'probe', phase: 'created', selfSid: USER_SID,
      created: true,
      identityMatch: true, reparse: false, qiyu: dirWithUsersDeny(),
      groups: [`${USERS};15`], restricted: [],
    }
    expect(judgeCheckpoint(cp as never)).toEqual({ go: false, problem: 'dir-recipe-mismatch' })
    // 空组不再等价「没有组」：判定不了（组 deny 会被静默放行）
    const noGroups = { ...cp, groups: [], restricted: [] }
    expect(judgeCheckpoint(noGroups as never)).toEqual({ go: false, problem: 'groups-unparsable' })
  })

  it('组列表形状不对 → groups-unparsable（不能当「没有组」放行）', () => {
    expect(judgeCheckpoint({
      stage: 'probe', phase: 'ancestor', selfSid: USER_SID, created: false, home: goodHome(),
      groups: ['not-a-pair'], restricted: [] as never,
    })).toEqual({ go: false, problem: 'groups-unparsable' })
  })

  it('目标打不开属于结果未知：wroteTarget 为 false', async () => {
    const run = vi.fn(async () => ({ ok: false, stage: 'verify-target' as const, problem: 'target-open-failed' }))
    await expect(writeConfigFileWin32(CONFIG, CONFIG_JSON, { run: run as never }))
      .rejects.toMatchObject({ wroteTarget: false })
  })

  it('可复用的材料齐全时 ancestor 阶段放行', () => {
    expect(judgeCheckpoint({ stage: 'probe', phase: 'ancestor', selfSid: USER_SID, groups: ['S-1-1-0;15'], restricted: [], created: false, home: goodHome() }))
      .toEqual({ go: true })
  })
})


describe('Codex 第四轮：组列表形状必须严格', () => {
  const goodHome = (): string => JSON.stringify({
    sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false }],
  })
  const base = (groups: unknown) => ({
    stage: 'probe', phase: 'ancestor', selfSid: USER_SID, created: false, home: goodHome(), groups, restricted: [],
  })
  it.each([
    ['缺组字段', undefined],
    ['空数组', []],
    ['缺属性值', ['S-1-1-0;']],
    ['多字段', ['S-1-1-0;15;extra']],
    ['属性超 32 位', ['S-1-1-0;4294967296']],
    ['属性为负数', ['S-1-1-0;-1']],
  ])('%s → groups-unparsable', (_label, groups) => {
    expect(judgeCheckpoint(base(groups) as never)).toEqual({ go: false, problem: 'groups-unparsable' })
  })
})


describe('Codex 第五轮：SID 形状', () => {
  const goodHome = (): string => JSON.stringify({
    sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false }],
  })
  it('组 SID 不是合法 SID → groups-unparsable', () => {
    expect(judgeCheckpoint({
      stage: 'probe', phase: 'ancestor', selfSid: USER_SID, created: false, home: goodHome(),
      groups: ['not-a-sid;15'], restricted: [],
    })).toEqual({ go: false, problem: 'groups-unparsable' })
  })
  it('selfSid 形状不对 → selfsid-unparsable', () => {
    expect(judgeCheckpoint({
      stage: 'probe', phase: 'ancestor', selfSid: 'tester', created: false, home: goodHome(),
      groups: ['S-1-1-0;15'], restricted: [],
    })).toEqual({ go: false, problem: 'selfsid-unparsable' })
  })
})


describe('CR 第三轮：tmp 绑定与逐字节比较', () => {
  it('受限创建后用 qiyu 句柄相对打开比 tmp 身份（祖先被换时能识别）', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('tmp-identity-mismatch')
    const createAt = script.indexOf('CreateRestricted($tmp')
    const relAt = script.indexOf('OpenChildFile($qi, (Split-Path -Leaf $tmp)')
    expect(relAt).toBeGreaterThan(createAt)
  })

  it('写后读回比较原始字节（Base64）+ -cne：UTF-8 文本往返会吞掉「字节不同、文本相同」', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('ReadAllBytes($h)')
    expect(script).toContain('[Convert]::ToBase64String($back)')
    expect(script).toContain(') -cne ([Convert]::ToBase64String($bytes))')
    expect(script).not.toContain('[QiyuWrite]::ReadAll($h)')
  })
})

describe('Codex 复查：写序拒绝的文案与修法（同一事实不两种说法）', () => {
  // 「权限不足」是 ACL/权限成因，不是「修错对象」——豁免要显式登记（见下条断言）。
  const PERMISSION_CAUSE_PROBLEMS = new Set<string>(['replace-denied'])

  // 不变式：封闭集合里的**每一个**成因都必须有文案与修法。此前只挑了 22 个逐个列，
  // 新增一个码（如 temp-insecure、target-owner-mismatch）就会静默落到「盘符可用」兜底。
  it.each([...WRITE_PROBLEMS])('%s 有成因文案与可执行修法（不再落到「盘符可用」兜底）', (p) => {
    const r = describeWriteRejection(p)
    expect(r).toBeDefined()
    expect(r!.what.length).toBeGreaterThan(4)
    expect(r!.fix.length).toBeGreaterThan(4)
    // 修法不得是「重建 DACL」——这些成因不是 ACL 不合规，给 icacls 是修错对象。
    // 唯一的例外是**权限成因**（目标文件缺少 DELETE）：那种成因的正确修法就是补权限，
    // 给 icacls 不是修错对象。豁免名单是显式的，新增权限类成因要同时改这里和下一条断言。
    if (!PERMISSION_CAUSE_PROBLEMS.has(p)) {
      expect(r!.fix).not.toContain('SetAccessRuleProtection')
      expect(r!.fix).not.toContain('icacls')
    }
  })

  it('权限成因豁免名单恰好是 replace-denied（新增必须被这条挡住）', () => {
    expect([...PERMISSION_CAUSE_PROBLEMS].sort()).toEqual(['replace-denied'])
    expect(WRITE_PROBLEMS.has('replace-denied')).toBe(true)
  })

  it('不是写序拒绝的成因 → undefined（调用方走 ACL 文案或兜底）', () => {
    expect(describeWriteRejection('parent-writable')).toBeUndefined()
    expect(describeWriteRejection('untrusted-allow')).toBeUndefined()
  })

  // checkpoint 判定（judgeCheckpoint）返回的成因不走结果行，但同样由 auth 经
  // describeWriteRejection 渲染——这里逐个钉住（judgeCheckpoint 的返回点是字面量，
  // 没有可导出的封闭集合；新增返回码时同步加进本表）。
  it.each([
    'dir-is-reparse', 'dir-identity-mismatch', 'groups-unparsable', 'missing-selfsid',
    'selfsid-unparsable', 'restricted-token', 'restricted-unparsable',
    // 由 Node 侧合成、同样会进 auth 文案的码（见 writeConfigFileWin32 的 `problem ?? 'not-done'`）。
    'not-done',
  ])('checkpoint 判定码 %s 也有文案', (p) => {
    expect(describeWriteRejection(p)).toBeDefined()
  })
})

describe('Codex 复查：受限令牌与读面同口径', () => {
  const goodHome = (): string => JSON.stringify({
    sddl: 'D:AI', daclProtected: false, ownerSid: USER_SID,
    aces: [{ type: 'Allow', cls: 'System.Security.AccessControl.FileSystemAccessRule', sid: USER_SID, mask: 0x1f01ff, inheritOnly: false }],
  })
  const base = (over: Record<string, unknown> = {}) => ({
    stage: 'probe', phase: 'ancestor', selfSid: USER_SID, created: false, home: goodHome(),
    groups: ['S-1-1-0;15'], restricted: [], ...over,
  })
  it('restricting SID 非空 → restricted-token（与读面一致，不按组冒充完整令牌）', () => {
    expect(judgeCheckpoint(base({ restricted: ['S-1-16-12288'] }) as never)).toEqual({ go: false, problem: 'restricted-token' })
  })
  it('checkpoint 没带 restricted 字段 → restricted-unparsable（缺失不等于「已确认为空」）', () => {
    const cp = base() as Record<string, unknown>
    delete cp.restricted
    expect(judgeCheckpoint(cp as never)).toEqual({ go: false, problem: 'restricted-unparsable' })
  })
  it('脚本采集受限列表并在三个 checkpoint 里都带上；查询失败判不了（不当作空）', () => {
    const script = renderWriteScript(plan())
    expect(script).toContain('[QiyuWrite]::RestrictedList([ref]$restrictedOk)')
    expect(script).toContain('if (-not $restrictedOk) { $result.problem = "restricted-unparsable"')
    expect(script.split('restricted = $usrRestricted').length - 1).toBe(3)
  })

  it('finally 先按身份清理 tmp，再统一关闭句柄（清理需要 $qi 还开着）', () => {
    const script = renderWriteScript(plan())
    const cleanupAt = script.indexOf('if ($createdTmp -and $result.stage -cne "done")')
    const sweepAt = script.indexOf('foreach ($hh in @($fh, $relC, $relD, $qi')
    expect(cleanupAt).toBeGreaterThan(-1)
    expect(sweepAt).toBeGreaterThan(cleanupAt)
  })

  it('建 .config 之前重读 HOME 的 ACL；父目录重解析点在创建任何子项之前被拒', () => {
    const script = renderWriteScript(plan())
    const homeCheck = script.indexOf('$result.problem = "ancestor-acl-changed"')
    const mkdir = script.indexOf('CreateDir($up')
    expect(homeCheck).toBeGreaterThan(-1)
    expect(homeCheck).toBeLessThan(mkdir)
    const reparseCheck = script.indexOf('$result.problem = "parent-is-reparse"')
    const parentAclAt = script.indexOf('$parentAcl = [QiyuWrite]::AclJson($ph)')
    expect(reparseCheck).toBeGreaterThan(-1)
    expect(reparseCheck).toBeLessThan(parentAclAt)
  })
})
