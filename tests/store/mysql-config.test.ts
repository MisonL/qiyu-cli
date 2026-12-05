// tests/store/mysql-config.test.ts —— C2-mysql 的配置/URI/方言/沙箱词法纯函数层。
// 零网络、零数据库；MySQL 容器行为由 tests/store/mysql-integration.test.ts 覆盖。
import { describe, expect, it } from 'vitest'
import { isMysqlUri, isPostgresUri, isSqlUri, redactConnString } from '../../src/core/db-uri.js'
import { parseMysqlVersion, mysqlDdlFor, mysqlColumnType, mysqlUpsertSql, mysqlJsonSafe } from '../../src/store/mysql.js'
import { uriHasQueryKey } from '../../src/core/db-uri.js'
import { rawTxControlAtStart } from '../../src/store/tx-control.js'
import { analyzeStatement } from '../../src/query/sandbox-mysql.js'
import { dialectFor } from '../../src/query/dialect.js'
import { TABLES, tableByName } from '../../src/store/schema.js'
import { planUpsert } from '../../src/store/upsert.js'

describe('MySQL URI 判定与脱敏（唯一实现点）', () => {
  it('mysql/postgres scheme 各自识别，非 URI 原样', () => {
    expect(isMysqlUri('mysql://u:p@h:3306/d')).toBe(true)
    expect(isMysqlUri('MYSQL://u@h/d')).toBe(true)
    expect(isPostgresUri('postgres://u@h/d')).toBe(true)
    expect(isSqlUri('mysql://u@h/d')).toBe(true)
    expect(isSqlUri('postgresql://u@h/d')).toBe(true)
    expect(isSqlUri('/tmp/q.duckdb')).toBe(false)
    expect(isMysqlUri('sqlite://u@h/d')).toBe(false)
  })

  it('userinfo 与 query 两处密码全脱敏（连 scheme/用户名/其余字节保留）', () => {
    const u = 'mysql://qiyu:s3cr3t@db.internal:3306/qiyu?charset=utf8mb4&password=p%40ss'
    expect(redactConnString(u)).toBe('mysql://qiyu:***@db.internal:3306/qiyu?charset=utf8mb4&password=***')
    expect(redactConnString(u)).not.toContain('s3cr3t')
    expect(redactConnString(u)).not.toContain('p%40ss')
    expect(redactConnString('mysql://qiyu@db/q')).toBe('mysql://qiyu@db/q')
    expect(redactConnString('/tmp/q.duckdb')).toBe('/tmp/q.duckdb')
    // postgres 仍按原规则（%70assword 编码键名也认）
    expect(redactConnString('postgres://u:p@h/d?%70assword=x')).toContain('%70assword=***')
  })
})

describe('MySQL 版本下限', () => {
  it('8.0.19 及以上放行，8.0.18/5.7/不可解析拒绝', () => {
    expect(parseMysqlVersion('8.4.13')).toEqual([8, 4, 13])
    expect(parseMysqlVersion('8.0.19-log')).toEqual([8, 0, 19])
    expect(parseMysqlVersion('5.7.44')).toEqual([5, 7, 44])
    expect(parseMysqlVersion('garbage')).toBeNull()
  })
})

describe('MySQL DDL 类型映射（spec D7）', () => {
  it('主键 VARCHAR→VARCHAR(191)、其余 VARCHAR→MEDIUMTEXT、INTEGER→INT', () => {
    const sessions = tableByName('sessions')!
    expect(mysqlColumnType(sessions, 'session_id', 'VARCHAR')).toBe('VARCHAR(191)')
    expect(mysqlColumnType(sessions, 'payload', 'VARCHAR')).toBe('MEDIUMTEXT')
    expect(mysqlColumnType(sessions, 'version', 'INTEGER')).toBe('INT')
    const ddl = mysqlDdlFor(tableByName('schema_version')!)
    expect(ddl).toContain('"version" INT NOT NULL')
    expect(ddl).toContain('PRIMARY KEY ("version")')
    // 回归钉（CodeRabbit 2026-12-05 major）：表级排序规则必须钉死为二进制、NO PAD ——
    // 否则继承库默认 ai_ci 后「A」与「a」在唯一键上相等，ON DUPLICATE KEY UPDATE 会把
    // 两条不同业务行静默合并。
    expect(ddl).toContain('COLLATE=utf8mb4_0900_bin')
    // 25 张声明表都能生成 DDL（无未映射类型）
    for (const t of TABLES) expect(mysqlDdlFor(t)).toMatch(/^CREATE TABLE IF NOT EXISTS/)
  })
})

describe('MySQL upsert SQL', () => {
  const t = tableByName('schema_version')!
  const plan = planUpsert(t, [{ version: 1 }])
  it('仅主键列 → 自赋值 no-op（不吞其他错误的 INSERT IGNORE）', () => {
    const sql = mysqlUpsertSql(t, plan, 1)
    expect(sql).toContain('ON DUPLICATE KEY UPDATE "version" = "version"')
    expect(sql).not.toContain('IGNORE')
  })
  const sessions = tableByName('sessions')!
  it('有非键列 → INSERT … AS new ON DUPLICATE KEY UPDATE', () => {
    const p = planUpsert(sessions, [{
      session_id: 's1', payload: '{}', staffId: null, startTime: null, endTime: null,
      session_type: null, categoryDetail: null, userPhone: null, userName: null,
      userEmail: null, userAddress: null, fromIp: null, userIpCity: null,
      userCrmInfo: null, synchronized_at: null,
    }])
    const sql = mysqlUpsertSql(sessions, p, 1)
    expect(sql).toContain('AS new ON DUPLICATE KEY UPDATE')
    expect(sql).toContain('"payload" = new."payload"')
    expect(sql).not.toContain('excluded.')
  })
})

describe('MySQL 值归一', () => {
  it('Uint8Array→0xhex、非有限数→字符串、bigint 小值→number 大值→string', () => {
    expect(mysqlJsonSafe(Buffer.from('hi'))).toBe('0x6869')
    expect(mysqlJsonSafe(Number.NaN)).toBe('NaN')
    expect(mysqlJsonSafe(Infinity)).toBe('Infinity')
    expect(mysqlJsonSafe(-Infinity)).toBe('-Infinity')
    expect(mysqlJsonSafe(1n)).toBe(1)
    expect(mysqlJsonSafe(10n ** 30n)).toBe((10n ** 30n).toString())
  })
})

describe('MySQL 只读沙箱词法（analyzeStatement）', () => {
  it('语句头白名单：写/DDL/SET/CALL/BEGIN 一律 sandbox_blocked', () => {
    for (const sql of [
      'INSERT INTO t VALUES (1)', 'UPDATE t SET a=1', 'DELETE FROM t',
      'CREATE TABLE t (id INT)', 'DROP TABLE t', 'ALTER TABLE t ADD c INT',
      'SET autocommit=1', 'BEGIN', 'COMMIT', 'CALL p()', 'GRANT SELECT ON *.* TO u',
    ]) {
      expect(() => analyzeStatement(sql), sql).toThrow(/只读沙箱只放行/)
    }
  })
  it('可执行注释 /*! … */ 一律拒绝（内容会被服务端执行；CodeRabbit 2026-12-05 major）', () => {
    // 旧行为：当普通注释跳过 —— `SELECT 1 /*! INTO OUTFILE '/x' */` 会躲过 INTO 判据
    // 却被服务端执行；尾部形态还会被 stripTrailingSemicolon 从重写后的 SQL 里剥掉。
    for (const sql of ["SELECT 1 /*! INTO OUTFILE '/x' */", 'SELECT 1 /*!40101 + 1 */', 'SELECT /*! WHERE 0 */ 1']) {
      expect(() => analyzeStatement(sql), sql).toThrow(/可执行注释/)
    }
    // 普通块注释不受影响
    expect(() => analyzeStatement('SELECT 1 /* plain */')).not.toThrow()
  })
  it('改写执行预算/会话语义的优化器提示被拒（Codex 2026-12-06 P1：SET_VAR 实测可关掉超时）', () => {
    for (const sql of [
      'SELECT /*+ SET_VAR(max_execution_time=0) */ SLEEP(1)',
      'SELECT /*+ set_var(MAX_EXECUTION_TIME = 0) */ 1',
      'SELECT /*+ MAX_EXECUTION_TIME(99999999) */ 1',
      "SELECT /*+ SET_VAR(sql_mode='') */ 1",
    ]) {
      expect(() => analyzeStatement(sql), sql).toThrow(/优化器提示/)
    }
    // 只影响计划的提示放行
    expect(() => analyzeStatement('SELECT /*+ NO_INDEX_MERGE(t) */ 1 FROM t')).not.toThrow()
  })
  it('多语句（含引号/注释内的分号不算）按判据拒绝或放行', () => {
    expect(() => analyzeStatement('SELECT 1; SELECT 2')).toThrow(/一次只接受一条语句/)
    expect(() => analyzeStatement("SELECT 'a;b' AS x")).not.toThrow()
    expect(() => analyzeStatement('SELECT `a;b` FROM t')).not.toThrow()
    expect(() => analyzeStatement("SELECT 'a\\'; SELECT 2' AS x")).not.toThrow()
    expect(() => analyzeStatement('SELECT 1 /* ; */')).not.toThrow()
    expect(() => analyzeStatement('SELECT 1 -- ;\n')).not.toThrow()
    expect(() => analyzeStatement('SELECT 1 # ;\n')).not.toThrow()
    // `#` 才是 MySQL 注释；`--x`（后面没有空白）是减号，随后语句仍合法
    expect(() => analyzeStatement('SELECT 1--x')).not.toThrow()
  })
  it('EXPLAIN ANALYZE 与 INTO OUTFILE/DUMPFILE 拒绝（会真执行/写文件）', () => {
    expect(() => analyzeStatement('EXPLAIN ANALYZE SELECT 1')).toThrow(/EXPLAIN ANALYZE/)
    expect(() => analyzeStatement('EXPLAIN SELECT 1')).not.toThrow()
    expect(() => analyzeStatement('SELECT 1 INTO OUTFILE \'/tmp/x\'')).toThrow(/INTO OUTFILE/)
    expect(() => analyzeStatement("SELECT 1 INTO DUMPFILE '/tmp/x'")).toThrow(/INTO DUMPFILE/)
    // 反引号/双引号标识符不能绕过独立词判据
    expect(() => analyzeStatement('SELECT 1 INTO `OUTFILE`')).toThrow(/INTO OUTFILE/)
    expect(() => analyzeStatement('SELECT 1 INTO "DUMPFILE"')).toThrow(/INTO DUMPFILE/)
    // 字符串字面量里的词不算
    expect(() => analyzeStatement("SELECT 'INTO OUTFILE' AS x")).not.toThrow()
  })
})

describe('MySQL 方言 SQL 形态', () => {
  const mysql = dialectFor('mysql')
  it('epoch-ms 形态守卫先于 CAST（0x10/1_0/前导空白判脏，1e3 接受）', () => {
    const pred = mysql.shapePredicates('epoch-ms', '"startTime"').join(' AND ')
    expect(pred).toContain('REGEXP_LIKE')
    expect(pred).toContain('DECIMAL(38,10)')
    // 正则体是 SQL 字面量（反斜杠翻倍）：`\\.` 形态
    expect(pred).toContain('\\\\.')
  })
  it('iso 形态正则 + CAST(… AS DATETIME(6)) 双守卫', () => {
    const pred = mysql.shapePredicates('iso-instant', '"stat_date"').join(' AND ')
    expect(pred).toContain('REGEXP_LIKE')
    expect(pred).toContain('DATETIME(6)')
  })
  it('日分桶是纯算术（不用 CONVERT_TZ），+8h/86400000 微秒算式', () => {
    expect(mysql.dayBucketExpr('"startTime"', 'epoch-ms')).toContain('28800000')
    expect(mysql.dayBucketExpr('"stat_date"', 'iso-day')).toContain('TIMESTAMPDIFF(MICROSECOND')
    expect(mysql.dayBucketExpr('"stat_date"', 'iso-day')).toContain('86400000000.0')
    expect(mysql.dayBucketExpr('"stat_date"', 'iso-day')).not.toContain('CONVERT_TZ')
  })
  it('custom-field 用 JSON_TABLE + DISTINCT 子查询；descriptions 走 GROUP_CONCAT(DISTINCT JSON_QUOTE)（跳过 NULL）', () => {
    const sql = mysql.customFieldAggSql(["\"s\".\"startTime\" >= '2026-10-01'"])
    expect(sql).toContain('JSON_TABLE')
    expect(sql).toContain('SELECT DISTINCT')
    expect(sql).toContain('COUNT(DISTINCT t.sid)')
    // 回归钉（M19）：JSON_ARRAYAGG 会把 NULL 编进数组（真库整月实测 637KB 全 null），
    // MySQL 的 GROUP_CONCAT 原生跳过 NULL —— 这条 SQL 不许再出现 JSON_ARRAYAGG。
    expect(sql).not.toContain('JSON_ARRAYAGG')
    expect(sql).toContain('GROUP_CONCAT(DISTINCT JSON_QUOTE(t.d)')
    expect(sql).toContain('CAST(CONCAT(')
    // 冗余外守卫已移除（JSON_TABLE(NULL) 空集不抛，8.0.19/8.4 实测）——守卫只在 CASE 里。
    expect(sql).not.toContain('JSON_VALID(s."payload") AND')
    expect(sql.match(/JSON_VALID\(s\."payload"\)/g)).toHaveLength(1)
  })
})

describe('查询参数口令脱敏（mysql2 认证因子键；Codex 2026-12-06 P1）', () => {
  it('password / password1-3 / passwordSha1 / sslpassword 一律脱敏，值不落回显', () => {
    for (const k of ['password', 'password1', 'password2', 'password3', 'passwordSha1', 'sslpassword', 'PASSWORD2']) {
      const out = redactConnString(`mysql://u:p@h:3306/db?${k}=SEKRET&other=1`)
      expect(out, k).not.toContain('SEKRET')
      expect(out, k).toContain(`${k}=***`)
      expect(out, k).toContain('other=1')
    }
    // 非口令键不受影响
    expect(redactConnString('mysql://u:p@h/db?connectTimeout=10')).toContain('connectTimeout=10')
  })
})

describe('uriHasQueryKey（驱动合并优先级的前提判据）', () => {
  it('大小写/百分号编码/无查询参数', () => {
    expect(uriHasQueryKey('mysql://u:p@h/db?allowPublicKeyRetrieval=false', 'allowPublicKeyRetrieval')).toBe(true)
    expect(uriHasQueryKey('mysql://u:p@h/db?ALLOWPUBLICKEYRETRIEVAL=1', 'allowPublicKeyRetrieval')).toBe(true)
    expect(uriHasQueryKey('mysql://u:p@h/db?%61llowPublicKeyRetrieval=false', 'allowPublicKeyRetrieval')).toBe(true)
    expect(uriHasQueryKey('mysql://u:p@h/db?ssl=true', 'allowPublicKeyRetrieval')).toBe(false)
    expect(uriHasQueryKey('mysql://u:p@h/db', 'allowPublicKeyRetrieval')).toBe(false)
    // 值里含 & 的其它参数不误判
    expect(uriHasQueryKey('mysql://u:p@h/db?a=1&b=2#frag', 'a')).toBe(true)
  })
})

describe('rawTxControlAtStart（store.query 的事务控制闸门；注释语义按方言）', () => {
  it('放行普通查询与字面量/', () => {
    for (const ok of ['SELECT 1', '  select * from t', 'WITH x AS (SELECT 1) SELECT * FROM x',
      "SELECT 'COMMIT'", 'SELECT 1 -- trailing', '(SELECT 1)']) {
      for (const d of ['postgres', 'mysql', 'sqlite'] as const) {
        expect(rawTxControlAtStart(ok, d), `${d}: ${ok}`).toBe(false)
      }
    }
  })
  it('拒绝事务控制（含前导注释/空白）', () => {
    for (const bad of ['COMMIT', 'commit', '  ROLLBACK', 'BEGIN', 'START TRANSACTION',
      '-- x\nCOMMIT', '/* x */ COMMIT', '# x\nROLLBACK', 'END', 'ABORT']) {
      for (const d of ['postgres', 'mysql', 'sqlite'] as const) {
        expect(rawTxControlAtStart(bad, d), `${d}: ${bad}`).toBe(true)
      }
    }
  })
  it('MySQL/SQLite 非嵌套：`/* a /* b */ COMMIT` 的 COMMIT 会被执行（复评 P1）', () => {
    for (const d of ['mysql', 'sqlite'] as const) {
      expect(rawTxControlAtStart('/* outer /* inner */ COMMIT', d), d).toBe(true)
      expect(rawTxControlAtStart('/* a /* b /* c */ COMMIT', d), d).toBe(true)
      expect(rawTxControlAtStart('/* outer /* inner */ SELECT 1', d), d).toBe(false)
    }
  })
  it('PostgreSQL 可嵌套：`/* a /* b */ */ COMMIT` 须拒绝，嵌套未闭合则整条是注释（复评 P1）', () => {
    // 合法 PG：外层注释完整闭合后才是 COMMIT（真实 PG 15 容器执行成功）
    expect(rawTxControlAtStart('/* outer /* inner */ */ COMMIT', 'postgres')).toBe(true)
    // `/* a /* b */ COMMIT` 在 PG 里外层未闭合（COMMIT 在注释内）→ 不是事务控制
    expect(rawTxControlAtStart('/* outer /* inner */ COMMIT', 'postgres')).toBe(false)
    // 同一串在 MySQL 语义下是 COMMIT —— 两侧语义确实相反
    expect(rawTxControlAtStart('/* outer /* inner */ COMMIT', 'mysql')).toBe(true)
  })
})
