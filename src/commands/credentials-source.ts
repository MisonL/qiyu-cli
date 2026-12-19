// src/commands/credentials-source.ts
//
// 凭证来源合流（G1 第三批）：环境变量 > 配置文件（`auth login` 写入的那份）。
// api / sync / sync-run 三处调用点共用 —— 此前各自手写
// `resolveCredentials({}, { appKey: process.env.QIYU_APP_KEY, … })`，G1 起配置文件
// 成为第二来源，三处若各写一遍「缺哪项才读文件」，任何一处漏改就会出现
// 「api 认配置、sync 只认环境变量」的分叉，而 Agent 无法从报错里看出这种差异。
//
// ⚠️ **缺哪一项才读配置文件**（不是无条件读）：两个都齐时读文件只会多一个
// 失败通道（权限拒绝/畸形 JSON 会挡下一次本来完全正常的调用），而它提供的
// 值一个也用不上。「env 完整时不读文件」是钉死在测试里的契约。
// ⚠️ 权限拒绝（`config_insecure`）**必须**原样透出 —— 那是一个安全问题，
// 不能因为 env 恰好齐备就替用户瞒下它。读文件的前提（env 缺项）意味着
// 这条只会在「真的要用的文件」上触发。

import { resolveCredentials, unsetHint } from '../core/credentials.js'
import type { Credentials } from '../core/credentials.js'
import { fileCredentials, isWhitespaceOnly, nonEmptyValue, type LoadedConfig } from '../core/config.js'

export interface CredEnv { appKey?: string; appSecret?: string }

/**
 * 当前进程的凭证环境变量（架构审查 M-3 的同款收口：调用方应传
 * `currentCredentialEnv()`，需要注入的测试自己传对象 —— 缺省 env 是静默忽略，
 * 加第 3 个变量时漏改任何一处，那条命令就会静默丢一个凭证来源）。
 */
export function currentCredentialEnv(): CredEnv {
  return { appKey: process.env.QIYU_APP_KEY, appSecret: process.env.QIYU_APP_SECRET }
}

/** `fail()` 的信封形态（不 import output.ts —— 保持本模块零输出副作用，便于纯测）。 */
export interface ErrorEnvelope {
  code: string; kind: string; retryable: boolean; message: string; hint?: string
}

export type CredOutcome = { ok: true; creds: Credentials } | { ok: false; error: ErrorEnvelope }

/**
 * 凭证 + **本次实际选中的档位标签**（同一次解析产出）。
 *
 * `profileLabel` 只在凭证真的从配置文件选档时给出；环境凭证齐备（不读文件）时为
 * `undefined` —— 此时没有任何档位参与，调用方要自己给一个诚实的审计标签，
 * 不得假装它对应配置里的某一档。
 *
 * ⚠️ kb 写族的快照 `profile` 字段与删除指纹 `snapshot_hash` 的绑定必须走
 * `resolveCredentialsWithLabel`，不能先拿凭证、再另读一次配置算标签：两次读之间
 * `defaultProfile` 被改动，就会出现「凭证来自 A 档、标签记成 B 档」的错档快照
 * （CodeRabbit 2026-12-17）。合流次序的唯一实现在 `resolveCredentialsWithLabel`
 * 内部，`resolveCredentialsUsingFile` 是它的去标签视图。
 */
export type CredResolution =
  | { ok: true; creds: Credentials; profileLabel?: string }
  | { ok: false; error: ErrorEnvelope }

/** env 里该字段是否有**非空**值（空串视为未设置 —— 判据的唯一实现在 core/config.ts）。 */
const has = (v: string | undefined): boolean => nonEmptyValue(v) !== undefined

/** 环境凭证里**纯空白**的变量名（唯一实现点 —— 空白检查先于冲突检查的判据共用它）。 */
const blankEnvNames = (env: CredEnv): string[] => [
  ...(isWhitespaceOnly(env.appKey) ? ['QIYU_APP_KEY'] : []),
  ...(isWhitespaceOnly(env.appSecret) ? ['QIYU_APP_SECRET'] : []),
]

/**
 * 档位信号与**环境凭证**的冲突检查（**唯一实现点**，读族 `ticket search/get/logs/list/filters/count`、
 * 写族 10 条、`name-resolve` 与凭证合流共用）：返回 undefined = 放行；否则是用法错误
 * （退出码 2）的 message/hint。
 *
 * **两个载体，同一种冲突**（环境凭证恒覆盖文件凭证 → 档位选的凭证不生效）：
 *   ① `--profile <档>`（命令行，显式）—— 旧有行为。
 *   ② `QIYU_PROFILE=<档>`（环境态）—— 2026-12-17 审计补上。此前只挡 ①：
 *      `QIYU_PROFILE` 走的是**同一个**冲突（凭证来自环境变量，那一档的凭证不生效），
 *      而且它**还继续生效于**别处 —— 本地库路径（`resolveStoreConfig` 用
 *      `env.QIYU_PROFILE`）与写族的档位标签（`auditProfileLabel` 的纯参数回落）。
 *      于是「库按 A 档、凭证按环境变量」的组合静默成立，两个信号可能指向不同租户。
 *      与其让每个载体各写一遍守卫，不如在这里一次判完（同一判据只许一个实现点）。
 *
 * 三条拒绝（都在网络与读文件**之前**）：
 *   ① `--profile ''`（含纯空白）—— `resolveCredentialsUsingFile` 把空串当「未设置」，
 *      会**静默回落** QIYU_PROFILE/defaultProfile；纯空白则会被当作档名去查（查不到
 *      后报「缺凭证」），归因不到真正的成因。判据是 `trim() === ''`，与 store 侧
 *      `resolveStoreConfig` 的守卫（`flags.profile.trim() === ''`）**同一口径** ——
 *      同一取值不许两处给出两种解读。
 *   ② 环境凭证（QIYU_APP_KEY/QIYU_APP_SECRET 任一非空）+ `--profile` ——
 *      两个信号可能指向不同租户，本命令拒绝猜测，要求二选一。
 *   ③ 环境凭证 + `QIYU_PROFILE` —— 同 ②，且 QIYU_PROFILE 还残留着对库路径/标签的作用。
 *      注意判据是**任一非空**而不是「齐备」：只设了 appKey 的环境同样是
 *      「环境凭证上下文」，此时再给档位信号，凭证来源将是一半环境一半文件 ——
 *      比任何一种单一来源都更难解释。
 *
 * ⚠️ 已知边界（2026-12-10 评审）：本函数只读环境变量；真正的配置文件读取发生在
 * 调用链更下游 —— `openGuardedSession`（库解析，`resolveStoreConfig`）与
 * `resolveCredentialsWithLabel`（凭证解析，`fileCredentials`）各读一次 config.json。
 * 两次读之间外部进程改写该文件时，库与凭证可能来自不同修订（毫秒级窗口）。本命令
 * 不承诺单文件快照一致性 —— 需要绝对一致的场景请在无并发写入时运行。
 */
export function profileFlagProblem(
  profile: string | undefined,
  env: CredEnv = currentCredentialEnv(),
  envProfile: string | undefined = process.env.QIYU_PROFILE,
): { message: string; hint?: string } | undefined {
  // ⚠️ 归因让位（2026-12-18 双路评审）：纯空白的环境值不是有效凭证 —— 前置调用点
  // （先于合流跑本函数的 9 处）拿空白值建立「环境凭证上下文」再谈档位冲突，会把矛头
  // 指向档位信号，而真正给坏值的是那个空白变量。让位：返回 undefined 放行，由合流层
  // （resolveCredentialsWithLabel）的空白检查报 auth_missing 并点名变量 —— 判据顺序
  // 与合流层同源（共用 blankEnvNames）。`--profile ''` 的拒绝不受影响：那是 flag
  // 本身的错，与环境值无关。
  const blank = blankEnvNames(env)
  const envNames = [
    ...(has(env.appKey) ? ['QIYU_APP_KEY'] : []),
    ...(has(env.appSecret) ? ['QIYU_APP_SECRET'] : []),
  ]
  if (profile === undefined) {
    // ③ 环境态载体：QIYU_PROFILE 与环境凭证并存。空串按「未设置」处理
    // （与 resolveProfileName 的空串口径同源 —— `export QIYU_PROFILE=` 就是「没填」）。
    const ambient = nonEmptyValue(envProfile)
    if (blank.length > 0) return undefined
    if (envNames.length === 0 || ambient === undefined) return undefined
    return {
      message: `环境凭证（${envNames.join('、')}）与 QIYU_PROFILE 不能同时使用：`
        + '环境凭证恒覆盖配置文件凭证，QIYU_PROFILE 选中的那一档的凭证不会生效 —— '
        + '而 QIYU_PROFILE 仍决定本地库路径与写族的档位标签，可能与凭证指向不同租户，本命令拒绝猜测',
      hint: `二选一：${unsetHint(envNames)} 改用配置档位（QIYU_PROFILE 指向的那一档），`
        + `或 ${unsetHint(['QIYU_PROFILE'])} 改用环境凭证（此时档位标签按默认口径）`
        + (envNames.length < 2
          ? ' —— 只设了一个环境变量会与环境/文件凭证混合来源，先把两个都设齐'
          : ''),
    }
  }
  if (profile.trim() === '') {
    return {
      message: '--profile 不能为空：空串会被当作「未设置」并静默回落 QIYU_PROFILE/默认档位，'
        + '纯空白会被当作档名去查 —— 你以为指定了凭证，实际用的可能是另一份',
      hint: '写 `--profile <档名>` 指定配置里的档位，或去掉该 flag 按默认规则选档',
    }
  }
  if (blank.length > 0) return undefined
  if (envNames.length > 0) {
    // ⚠️ 只设了一个环境变量时**不能**建议「去掉 --profile 使用环境凭证」：合流是
    // env 优先、缺项由文件补 —— 那会拼出一半环境一半文件的来源，比任何一种单一来源
    // 都更难解释（2026-12-10 双路评审）。
    const dropProfileAdvice = envNames.length < 2
      ? '或先把 QIYU_APP_KEY 与 QIYU_APP_SECRET 都设为环境变量，再去掉 --profile 使用环境凭证'
        + '（只设一个会与环境/文件凭证混合来源）'
      : '或去掉 --profile 使用环境凭证'
    // hint 里的命令会被 Agent 真的执行 —— 清除命令的 shell 方言由 `unsetHint`
    // 统一给（唯一实现点：PowerShell 没有 unset，Git Bash 没有 Remove-Item）。
    return {
      message: `环境凭证（${envNames.join('、')}）与 --profile 不能同时使用：`
        + '环境凭证恒覆盖配置文件凭证，--profile 会静默失效 —— 两个信号可能指向不同租户，本命令拒绝猜测',
      hint: `二选一：${unsetHint(envNames)} 改用配置档位，${dropProfileAdvice}`,
    }
  }
  return undefined
}

/**
 * 凭证 + 档位标签的**唯一**合流实现（同一次解析产出两样东西）。
 *
 * `resolveCredentialsUsingFile` 是它的去标签视图。
 */
export function resolveCredentialsWithLabel(
  env: CredEnv = currentCredentialEnv(),
  opts: {
    configPath?: string; profile?: string; envProfile?: string
    /**
     * 已读入的配置文件（**与库路径同一次读取**的配对载体；CodeRabbit recheck26 major）。
     * 给了它就不再读文件 —— 库路径与凭证因此出自同一份修订（默认档位在两次读之间被
     * 改写时，不会出现「A 的库 + B 的凭证」）。
     */
    loaded?: LoadedConfig
  } = {},
): CredResolution {
  const envKey = has(env.appKey)
  const envSecret = has(env.appSecret)
  // ⚠️ 纯空白（A12，2026-11-06）：`' '` 是 truthy，此前被当成「已配置」，
  // 于是既不读文件、也不报缺凭证，直到服务端 14001 才暴露。它也不是「未设置」——
  // 用户确实给了值，只是给错了：**拒绝并点名变量**，而不是悄悄回落到配置文件。
  // ⚠️ 判据顺序：**空白检查在冲突检查之前** —— 空白值不是有效凭证，拿它去谈
  // 「档位信号冲突」会把矛头指向 QIYU_PROFILE，而真正给坏值的是那个空白变量。
  const blank = blankEnvNames(env)
  if (blank.length > 0) {
    return {
      ok: false,
      error: {
        code: 'auth_missing', kind: 'auth_missing', retryable: false,
        message: `环境变量 ${blank.join('、')} 只有空白字符（不是有效凭证）`,
        hint: `请把它们设为真实值；若本意是不设置，用 ${unsetHint(blank)} 删除变量，让配置文件的凭证生效`,
      },
    }
  }
  // ⚠️ 档位信号（`--profile` / `QIYU_PROFILE`）与环境凭证的冲突：**唯一实现点**在
  // `profileFlagProblem`（两个载体同一种冲突，见那里的注释）。判据放在合流**内部**，
  // 于是所有用凭证的调用点都受约束 —— 此前只有显式传 `--profile` 的调用点自己判，
  // `QIYU_PROFILE` 这一载体没人管（库路径与档位标签却仍然按它走 → 静默分叉）。
  // 冲突是**用法错误**（退出码 2），不是「缺凭证」（退出码 1）：Agent 该改的是环境/
  // 命令行，不是去配凭证。
  const effectiveEnvProfile = opts.envProfile !== undefined
    ? opts.envProfile
    : nonEmptyValue(process.env.QIYU_PROFILE)
  const conflict = profileFlagProblem(opts.profile, env, effectiveEnvProfile)
  if (conflict !== undefined) {
    return {
      ok: false,
      error: {
        code: 'usage', kind: 'usage', retryable: false,
        message: conflict.message,
        ...(conflict.hint !== undefined ? { hint: conflict.hint } : {}),
      },
    }
  }
  let fromFile: Partial<Credentials> | undefined
  let configWarn: string | undefined
  let profileLabel: string | undefined
  if (!envKey || !envSecret) {
    // ⚠️ `opts.profile` 是命令行的 `--profile`，必须传进来：只按 QIYU_PROFILE/defaultProfile
    // 选档会让凭证与 store 选到不同的 profile（`QIYU_PROFILE=staging … --profile prod`
    // → staging 的凭证写 prod 的库）。`opts.profile` 缺省 `undefined` 时**凭证**行为与旧版逐字一致
    // （返回形状多了一个 `profileLabel`，见函数文档）。
    // `envProfile` 可注入只为测试不碰真实 `QIYU_PROFILE`（生产调用点一律走缺省）。
    const envProfile = effectiveEnvProfile
    const r = fileCredentials(opts.configPath, envProfile, opts.profile, opts.loaded)
    if (r.fatal !== undefined) {
      // 权限拒绝带 kind（config_insecure）：如实透出 —— 退出码 1、hint 点名 chmod。
      const t = r.fatal as ErrorEnvelope & { message: string }
      return {
        ok: false,
        error: {
          code: t.code ?? 'config_insecure', kind: t.kind ?? 'config_insecure',
          retryable: t.retryable ?? false, message: t.message, ...(t.hint !== undefined ? { hint: t.hint } : {}),
        },
      }
    }
    fromFile = r.creds
    configWarn = r.warn
    // 标签与凭证出自**同一次选档**（含配置 defaultProfile）——不再另读一次配置算标签。
    profileLabel = r.profileName
  }
  try {
    // 空串视为未设置传给 resolveCredentials：`??` 链会把 '' 当有效值放行，
    // 随后 `if (!appKey)` 又按缺失报错 —— 两层对"空"的判定不一致，先归一。
    const creds = resolveCredentials(
      {
        appKey: has(env.appKey) ? env.appKey : undefined,
        appSecret: has(env.appSecret) ? env.appSecret : undefined,
      },
      fromFile,
    )
    return {
      ok: true, creds,
      ...(profileLabel !== undefined ? { profileLabel } : {}),
    }
  } catch (e) {
    // ⚠️ 缺凭证是**环境配置**问题（退出码 1），不是参数写错 —— 否则 Agent 会去改
    // 命令行参数，而正确动作是配凭证。与 `auth whoami` 同一 kind，两处必须一致。
    const detail = configWarn !== undefined ? `（另外：配置文件读取失败 —— ${configWarn}）` : ''
    return {
      ok: false,
      error: {
        code: 'auth_missing', kind: 'auth_missing', retryable: false,
        message: `${e instanceof Error ? e.message : String(e)}${detail}`,
        hint: '运行 `qiyu auth login`（从环境变量 QIYU_APP_KEY/QIYU_APP_SECRET 写入配置文件），或直接设置这两个环境变量',
      },
    }
  }
}

/**
 * 凭证合流的**去标签视图**（共享契约，形状不变）。
 *
 * ⚠️ 需要「凭证 + 档位标签同源」的调用方（kb 写族的快照 `profile` 字段与删除指纹
 * `snapshot_hash` 绑定）必须用 `resolveCredentialsWithLabel` —— 另读一次配置算标签
 * 会在两次读之间给错档（CodeRabbit 2026-12-17）。
 */
export function resolveCredentialsUsingFile(
  env: CredEnv = currentCredentialEnv(),
  opts: {
    configPath?: string; profile?: string; envProfile?: string
    /** 已读入的配置文件（与库路径同一次读取的配对载体；见 `resolveCredentialsWithLabel`）。 */
    loaded?: LoadedConfig
  } = {},
): CredOutcome {
  const r = resolveCredentialsWithLabel(env, opts)
  return r.ok ? { ok: true, creds: r.creds } : r
}
