// src/commands/query-notes.ts
//
// `query` 两个通道（`--table` / `--sql`）共用的 `meta.field_notes` —— 9 个键的逐条释义。
//
// ⚠️ 为什么需要：`query` 是 skill 协议指定的主查询入口，它的 meta 里有一半是 Agent
// 要**按值分支**的机器值，而其中三处的字面与事实不符（2026-10-27 真库实测）：
//   · `masked: true` ≠ 「有值被改写」—— 它只表示脱敏开关开着，实际改写看 `masked_columns`
//     （实测：脱敏开着而 `masked_columns: []` 是常态）；
//   · `mask_warnings: []` ≠ 「脱敏完整」—— `--no-mask` 时它**恒为空**，风险警告在
//     `warnings` 里（实测）；
//   · `data_coverage` 只有首尾两点，**看不见内部缺口** —— 实测 7 天窗口里只有第 1、7 天
//     有数据时它照样报满区间，且 iso-instant / epoch-ms 表**没有任何警告兜底**
//     （`buildCoverageQuery` 只对 iso-day 算 `days`，其余是 `NULL AS days`）。
//
// ⚠️ 释义正文不用 `；`：`renderNotes` 系（sync / stats）用它拼 `a = 释义；b = 释义`，
// 正文里再出现会让反向解析多出幽灵取值（PR #26 踩过两次）。本文件没有枚举字段，
// 但保持同一约定，将来加枚举时不必回头改。

/**
 * `query --custom-field` 的 `meta.field_notes`（导出供测试核对真实渲染路径）。
 * 该模式的输出**不含** masked / masked_columns / mask_warnings —— 聚合结果只有
 * code/label/计数，PII 到不了输出，解释不存在的键就是「声明了但没人读」的反向形态。
 */
export function customFieldFieldNotes(): Record<string, string> {
  return {
    field: '展开的字段名（--custom-field 的原样回显）。比较是精确相等（大小写敏感）：'
      + '与 payload.customFiled[].name 不完全一致时结果 0 行并附 warning —— 用 `query --sql` 抽查一行 payload 确认字段名',
    rows: '本次返回的分组行数（= data.rows.length，聚合之后）。它不是会话数 —— 会话数在每行的 sessions',
    truncated: 'true = 分组数超过 limit_applied，本次只返回前 limit_applied 行（聚合后通常远小于上限）',
    limit_applied: '本次生效的行数上限（没给 --limit 时是默认 1000）',
    resolved_range: '实际生效的时间过滤边界（按 sessions.startTime，+08:00 ISO）。'
      + 'null = 没有完整区间可回显：没给 --since/--until/--month（全表聚合），或只给 --until '
      + '而表的时间列没有可解析的下界（空表/全脏值，此时 warnings 里有说明）',
    'rows[].code': '该字段选中项的 value 原值（code，字符串化）。null = 选中项没有 value 键'
      + '（原样呈现；没有 code 的计数行单独成一组，排在最后）',
    'rows[].label': '由该 code 的 description 的 [{"text":"CODE-LABEL"}] 按「CODE- 前缀」解析出的后缀'
      + '（同 code 有多份 description 原文时逐份解析，取字典序最小的非 null）；匹配不到为 null（不猜、不回退成整串）',
    'rows[].sessions': '该 code 的会话数（COUNT(DISTINCT session_id) —— 同一会话里同 code 出现多次只计一次，'
      + '不因 description 原文不同而重复计）',
    columns: '固定为 code / label / sessions 三列',
  }
}

/** `query` 的 `meta.field_notes`（导出供测试核对真实渲染路径）。 */
export function queryFieldNotes(): Record<string, string> {
  return {
    rows: '本次返回的行数（= data.rows.length，脱敏与截断之后）。'
      + '⚠️ 它不是「命中的总行数」：truncated 为 true 时实际命中更多',
    truncated: 'true = 命中行数超过 limit_applied，本次只返回前 limit_applied 行。'
      + '⚠️ false 只说明「没超过上限」，不说明结果是全表——过滤条件仍可能排除了你要的行',
    limit_applied: '本次生效的行数上限（没给 --limit 时是默认 1000，可设 1–10000）。'
      + '它是上限不是实际行数，实际行数看 rows',
    masked: 'true = 脱敏开着（默认）。false = 本次用了 --no-mask，输出是原始 PII。'
      + '⚠️ true 不代表「有值被改写」——那要看 masked_columns',
    masked_columns: '本次实际被改写的列（至少一行的值在脱敏前后不同）。'
      + '⚠️ 为空不代表「没有敏感列」：只说明本次结果里没有需要改写的值'
      + '（全 null、全空串、敏感列没被查出来，或本次 --no-mask 根本没脱敏）',
    mask_warnings: '脱敏缺口与副作用警告（字符串数组，非空必须逐条读），包括但不限于：'
      + '① 声明为敏感、却没能被脱敏的数据 —— 表定义之外的列、SQL 里被别名或表达式改名的敏感列、'
      + 'payload 里的 JSON 内 PII。'
      + '② 脱敏本身对分析结果的影响 —— GROUP BY / DISTINCT 的「分组键」是敏感列时，'
      + '不同原值被压成同一个脱敏值（分组与计数会失真，别名分组与 GROUP BY 序号也认）、'
      + '用了 query()/query_table()/COLUMNS() 之类嵌套 SQL 构造'
      + '（内层敏感列无法识别）、非敏感列按值形态（手机号/邮箱/IPv4）被误改。'
      + '⚠️ --no-mask 时恒为空数组——空不等于脱敏完整，那是「根本没脱敏」，风险警告在 warnings 里',
    warnings: '非空必须逐条读——0 行成因、截断、窗口内部缺口、库漂移缺列、--no-mask 风险、'
      + 'skill 安装提示都可能出现在这里（本键不是「只装查询警告」的专用通道）。'
      + '忽略它们的 Agent 会把残缺数据当事实汇报',
    resolved_range: '实际生效的时间过滤边界（+08:00 ISO）。⚠️ 它是过滤边界不是「有数据的范围」，'
      + '后者看 data_coverage。null 有四种成因：--sql 通道不判定区间、没给 --since/--until、'
      + '表没有时间列、只给 --until 而该表时间列无可用值（下界解析不出，此时 warnings 里有说明）',
    data_coverage: '时间列在过滤范围内的 MIN/MAX（+08:00 ISO。没有时间过滤时是全表，'
      + '但只算时间值形态合法的行）。'
      + '独立于 --limit 计算，不受截断影响。'
      + '⚠️ 结构上只有首尾两点，看不见内部缺口：7 天里只有第 1、7 天有数据时它照样报满区间。'
      + '⚠️ iso-day 表在给了 --since/--until 时另有 warnings 兜底（「区间内应有 N 个自然日，'
      + '实际只有 M 个有数据」），没有时间过滤时这条兜底不触发。iso-instant 与 epoch-ms 表'
      + '任何情况下都没有兜底，必须自己按自然日 GROUP BY 数行。'
      + 'null 有三种成因：--sql 通道、表没有时间列、范围内没有一行的时间值能过形态谓词'
      + '（空表、过滤后 0 行、时间列全是脏值或 NULL）。第三种最隐蔽：rows 可能大于 0'
      + '（无过滤时脏值行照常返回，给了时间过滤时它们被排除、改由 warnings 报数量）'
      + '而 data_coverage 为 null，没有时间过滤时这份响应里不会有关于它的警告',
  }
}
