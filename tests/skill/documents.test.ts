import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkSkillDir } from '../../src/skill/check.js'
// 位置约定：brief 原文 import `../../src/cli.js`；与 tests/skill/check.test.ts 同一条
// worktree 裁定（R1）—— 从 `src/commands/tree.js` 取权威位置，不拉进 CLI 入口图。
import { COMMAND_TREE } from '../../src/commands/tree.js'
import { TABLES } from '../../src/store/schema.js'
import { ERROR_KINDS } from '../../src/core/errors.js'
import { REPORT_TABLES } from '../../src/query/metric-catalog.js'
import { SYNC_TASKS } from '../../src/sync/registry.js'
import { allEndpoints } from '../../src/core/registry/index.js'
import { SKILL_CONTRACT_VERSION } from '../../src/core/edition.js'

// 仓库测试统一用 `fileURLToPath(import.meta.url)` 定位源码（ESM 下没有 `__dirname`），
// brief 里的 `__dirname` 在 vitest ESM 中不可用，这里换成等价写法。
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'skill', 'qiyu')

describe('skill 文档', () => {
  it('零违规（含位置参数取值域，终审 I1）', () => {
    const r = checkSkillDir(dir, {
      tree: COMMAND_TREE,
      tableNames: TABLES.map((t) => t.name),
      errorKinds: ERROR_KINDS,
      domains: {
        tables: TABLES.map((t) => t.name),
        'report-tables': REPORT_TABLES,
        'task-ids': SYNC_TASKS.map((t) => t.id),
        'endpoint-ids': allEndpoints().map((e) => e.id),
        'callable-endpoint-ids': allEndpoints().filter((e) => e.callable).map((e) => e.id),
        open: [],
      },
    })
    expect(r.violations).toEqual([])
  })
  it('SKILL.md 的 frontmatter 有字符串 name 与 description', () => {
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8')
    expect(text).toMatch(/^---\n/)
    expect(text).toMatch(/^name:\s*qiyu$/m)
    expect(text).toMatch(/^description:\s*\S+/m)
  })
  it('SKILL.md 小于 1 MB', () => {
    expect(statSync(join(dir, 'SKILL.md')).size).toBeLessThan(1024 * 1024)
  })
  it('SKILL.md 不以参考文件作为内容主体（拆分生效）', () => {
    const skills = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'SKILL.md')
    expect(skills.length).toBeGreaterThanOrEqual(4)
  })
  it('不推荐 --pretty', () => {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) {
      expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(/`qiyu[^`]*--pretty/)
    }
  })
  // 回归钉（CodeRabbit CLI minor）：`store_not_initialized` 有多种成因，只有「库不存在 /
  // 迁移未跑完」能靠 store init 解决；「他人库 / 路径不是 DuckDB 文件 / 依赖未安装」跑
  // store init 会再次失败 —— 无条件指它会把 Agent 送进 store init → sync run 死循环
  // （sync-run.ts storeInitFail 保底层 hint 的同一裁定，架构审查 F1）。
  it('errors.md 的 store_not_initialized 按 hint 行动，不无条件推荐 store init', () => {
    const text = readFileSync(join(dir, 'errors.md'), 'utf8')
    const row = text.split('\n').find((l) => l.includes('`kind: store_not_initialized`')) ?? ''
    expect(row, '找不到 store_not_initialized 行').not.toBe('')
    expect(row).toContain('按 `hint` 行动')
    expect(row).not.toMatch(/先跑 `qiyu store init`/)
  })

  // 回归钉（2026-11-01，PR #54）：`window_misaligned` 的正文此前写「结束边界**不得晚于**
  // 今天零点」—— `不得晚于` 是 ≤，把等号划进了安全区，而 `endTime = 今天 0:00` 恰是
  // 实测**不稳定**的那条边界（同一取值有时 200 有时被拒，设计稿 §6.2）。
  // 正确口径是**严格早于**。这轮错误在设计稿与 `src/core/errors.ts` 的 hint 里都已修正
  // 并各有一条守卫（`tests/docs.test.ts:726`、`tests/core/errors.test.ts`），
  // **但 skill 正文（Agent 真正读的那份）没有跟着改** —— 第二事实源漏改。
  // 形态归属：「文档与 Agent 可见的 hint 说两套话本身就是契约不诚实」（判据五）。
  it('errors.md 的 window_misaligned 说「早于」而不是「不得晚于」（边界值实测不稳定）', () => {
    const text = readFileSync(join(dir, 'errors.md'), 'utf8')
    const row = text.split('\n').find((l) => l.includes('`kind: window_misaligned`')) ?? ''
    expect(row, '找不到 window_misaligned 行').not.toBe('')
    expect(row, '必须写明「早于今天 00:00」').toContain('早于')
    expect(row, '不得再写「不得晚于」（把等号当安全上界）').not.toMatch(/不得晚于/)
    // 与实现 hint 的关键词对拍（不逐字：正文是摘要，但「早于」这个判据必须同源）
    expect(row).toContain('今天 00:00')
  })

  // —— 契约号与正文结构绑定（2026-10-26 审查 Sourcery）——
  // 问题：`--version` 的测试从 `SKILL_CONTRACT_VERSION` 推导期望值，于是若有人改了
  // 正文却忘了递增契约号，测试照样绿 —— 而 spec D6 的整条纪律就是「正文结构性改变
  // 必须递增」。把期望值写死成字面量 `2` 只是换个地方抄常量：下次正当递增要改测试，
  // 且「改了正文忘了递增」这个失败模式依然抓不到。
  // 本组用**正文里真实存在的结构标记**当锚，把「标记条数」与「契约号」锁在一起：
  // 递增号却没补标记 → 红；补了标记却没递增号 → 红；标记指向的段落被删 → 红。
  // 诚实边界：「这次改动算不算结构性」仍是 D6 要求的人为判断，测试只能保证**一旦
  // 判定为结构性，两条记录（号与标记）必须同时动**，不能替人做这个判断。
  describe('契约号与正文结构一致（spec D6）', () => {
    // 每条 = 一次**结构性**变更引入的正文标记（新增/改写协议段落）。
    // 追加时同步递增 SKILL_CONTRACT_VERSION，并在 edition.ts 变更记录里写一行。
    const STRUCTURAL_MARKERS: Array<{ since: number; name: string; file: string; pattern: RegExp }> = [
      {
        since: 2,
        name: 'skill where 报出已安装正文的契约号与 compatible',
        file: 'SKILL.md',
        pattern: /`data\.entity\.installed\.compatible`/,
      },
      {
        since: 3,
        name: '只读语义层：路由表指向 kb / resolve，且歧义信号已启用',
        file: 'SKILL.md',
        pattern: /`qiyu resolve --name <名字>`/,
      },
      {
        since: 4,
        name: '工单写族：路由表指向 ticket，含 preview 与只读复核纪律',
        file: 'SKILL.md',
        pattern: /`qiyu ticket create --help`/,
      },
      {
        since: 5,
        name: 'C2-core：SQLite 后端可用，且读路径仅 duckdb',
        file: 'errors.md',
        pattern: /DuckDB 与 SQLite 的读者都会挡住写者的提交/,
      },
      {
        since: 6,
        name: 'locked 章的「是否正在同步」按后端分写（SQLite 读者不被挡）',
        file: 'protocols.md',
        pattern: /sqlite 后端上读者不被写者挡住，`true` 也可能就是正在/,
      },
      {
        since: 7,
        name: 'C2-pg：postgres 后端的 locked / store_locked 语义（咨询锁，读者不被挡）',
        file: 'protocols.md',
        pattern: /postgres 后端上读者同样不被写者挡住/,
      },
      {
        since: 8,
        name: '月报取数：sync coverage / --month / query --custom-field 三入口',
        file: 'protocols.md',
        pattern: /## 6\. 按月取数（月报）与覆盖自检/,
      },
      {
        since: 9,
        name: 'C2-mysql：mysql 后端的 locked / store_not_initialized 语义（GET_LOCK，读者不被挡）',
        file: 'protocols.md',
        pattern: /mysql 后端同理由连接级 `GET_LOCK` 命名锁/,
      },
      {
        since: 10,
        name: '工单读族：路由表指向 ticket 读命令，写后复核沿用写命令的凭证上下文',
        file: 'SKILL.md',
        pattern: /`qiyu ticket search`/,
      },
      {
        since: 11,
        name: '会话读族：路由表指向 session 组，默认 PII 脱敏口径与工单→会话直达纪律',
        file: 'SKILL.md',
        pattern: /`qiyu session get <session-id>`/,
      },
      {
        since: 12,
        name: '知识库写命令族与语义读：路由表指向 kb 写族（--yes 门禁 + preview/snapshot/changes）与读四命令',
        file: 'SKILL.md',
        pattern: /知识库写操作优先用 `qiyu kb add`/,
      },
      {
        since: 13,
        name: 'may_have_applied：errors.md 的 network 行与重试总则按它分流，kb/ticket 写族各加一条纪律',
        file: 'errors.md',
        pattern: /`may_have_applied: true` 时「重试」这个词不安全/,
      },
      // audit4 P2：契约 13 的正文载体不止 errors.md —— SKILL.md 的 kb 写族与 ticket 写族
      // 各有一条执行标记纪律。只登记 errors.md 一条时，删掉 SKILL.md 里任一条纪律仍全绿，
      // 「结构标记与契约号绑定」对这两段正文失去判别力。每个载体各登记一条（同 since）。
      {
        since: 13,
        name: 'may_have_applied：SKILL.md 知识库写族纪律（服务端处理中失败、先只读确认再决定是否重发）',
        file: 'SKILL.md',
        pattern: /服务端处理中失败，可能已执行；发送前被本地令牌桶挡下的 `local_rate_limit` 不带/,
      },
      {
        since: 13,
        name: 'may_have_applied：SKILL.md 工单写族纪律（按 error.endpoint 用只读命令确认后再决定是否重发）',
        file: 'SKILL.md',
        pattern: /先按 `error\.endpoint` 用只读命令确认状态/,
      },
      {
        since: 14,
        name: 'may_have_applied 载体扩到 store_locked：sync run 次生 Store 失败替换带标记主失败时信封仍带它（kind 取次生失败归类）',
        file: 'errors.md',
        pattern: /上抛的信封带 `may_have_applied: true`——它的 `kind` 取\*\*顶掉它的那个\*\* Store 失败的归类/,
      },
      {
        since: 14,
        name: 'may_have_applied 载体枚举改为四者（加 kind: store_locked）',
        file: 'errors.md',
        pattern: /与 `kind: store_locked` 行——四者都可能带这个标记/,
      },
      {
        since: 15,
        name: 'kb delete 指纹绑定凭证身份：SKILL.md ③ 改为「appKey 或档位标签任一变化 → hash 不符退出 4」（机制拦截；来源切换本身不构成失配）',
        file: 'SKILL.md',
        pattern: /指纹绑定 robotId、档位标签与\*\*凭证身份\*\*（本次实际发送所用 appKey 的 sha256 摘要/,
      },
      {
        since: 15,
        name: 'kb delete 指纹绑定凭证身份：errors.md needs_confirmation 行同步（凭证身份/档位变化退 4）',
        file: 'errors.md',
        pattern: /内容或\*\*凭证身份\/档位\*\*变化会再退出 4 给出新 hash、需重新确认/,
      },
      // recheck15（CR minor + Codex P2 两路一致）：绑定的承诺必须带限定 —— 换来源只在
      // appKey 或档位标签因此变化时才失配；同一 appKey + 同一标签（同一租户）确认继续
      // 有效。只锚无条件句会让「来源切换必然失配」的过宽文案通过守卫。
      {
        since: 15,
        name: 'kb delete 指纹绑定凭证身份的限定语义：SKILL.md（换来源只在 appKey/标签变化时失配）',
        file: 'SKILL.md',
        pattern: /只有 appKey 或标签因此不同才失配（同一 appKey \+ 同一标签 = 同一租户 → 确认继续有效）/,
      },
      {
        since: 15,
        name: 'kb delete 指纹绑定凭证身份的限定语义：errors.md（换来源但 appKey 与标签相同 = 同租户 → 确认继续有效）',
        file: 'errors.md',
        pattern: /在环境凭证与文件凭证之间换来源但两边 appKey 与标签相同（同一租户）则确认继续有效/,
      },
      {
        since: 16,
        name: '机器人编号的形态约束：setup.md（必须是可精确表示的正整数，越界会被舍入成另一个机器人）',
        file: 'setup.md',
        pattern: /超出可精确表示的整数范围/,
      },
    ]

    it('每个契约版本（2..当前）至少有一条结构标记，且不出现越界版本号', () => {
      // audit4 P2：契约 13 起一个版本可以有**多条**载体标记（errors.md + SKILL.md 的
      // kb/ticket 写族），所以判据从「标记条数 == 契约号 - 1」改为「覆盖的版本集合 ==
      // 2..契约号」。增了契约号要补该版本的标记；补了标记却没递增号 → 越界 max > 契约号 → 红。
      const versions = new Set(STRUCTURAL_MARKERS.map((m) => m.since))
      expect(
        Math.max(...versions),
        '正文结构标记与 SKILL_CONTRACT_VERSION 脱节：加了协议段落要递增契约号，'
        + '增了契约号要在 STRUCTURAL_MARKERS 里补一条对应标记',
      ).toBe(SKILL_CONTRACT_VERSION)
      for (let v = 2; v <= SKILL_CONTRACT_VERSION; v++) {
        expect(versions.has(v), `契约版本 ${v} 缺少结构标记（每个版本至少要有一条）`).toBe(true)
      }
    })

    it.each(STRUCTURAL_MARKERS)('契约 ≥ $since 的标记「$name」确实在正文里', ({ file, pattern }) => {
      // 标记本身也必须真实存在 —— 否则有人删掉协议段落、标记表没动，前一条仍绿。
      expect(readFileSync(join(dir, file), 'utf8'), `${file} 里找不到该结构标记`).toMatch(pattern)
    })
  })
})
