// scripts/ci-mysql-grant.mjs —— CI 专用：给 MySQL service 的应用账号补「可建库」权限。
//
// 背景：集成/parity 测试按**独立 database**隔离（MySQL 写者的命名锁按库名排他，
// 分片并行时库级隔离是必需的，见 tests/parity/read-path-parity.test.ts 的注释）。
// mysql:8.4 service 默认只把 MYSQL_DATABASE 一个库授予应用账号，CREATE DATABASE
// 会报 1044。这里用 root 补一次 GRANT（口令是 workflow 内的合成值，无真实凭据）。
import mysql from 'mysql2/promise'

const run = async () => {
  const c = await mysql.createConnection({
    host: '127.0.0.1',
    port: Number(process.env['CI_MYSQL_PORT'] ?? 3306),
    user: 'root',
    password: process.env['CI_MYSQL_ROOT_PASSWORD'],
    allowPublicKeyRetrieval: true,
  })
  try {
    await c.query(`GRANT ALL PRIVILEGES ON *.* TO 'qiyu_ci_user'@'%'`)
    console.log('granted: qiyu_ci_user can create test databases')
  } finally {
    await c.end()
  }
}

run().catch((e) => {
  console.error('ci-mysql-grant failed:', e instanceof Error ? e.message : e)
  process.exit(1)
})
