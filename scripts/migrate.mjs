/**
 * LuminaFlow 数据库迁移脚本（幂等）：
 *   node scripts/migrate.mjs
 * 建库 + 建三张表（users / conversations / generation_records）+
 * 种入 admin 用户与其「默认创作」对话，全部操作可重复执行。
 */
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import mysql from "mysql2/promise";
import { randomBytes, scryptSync } from "crypto";

// 读取 .env.local（脚本独立运行，不经 Next 环境加载）
const envPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".env.local"
);
for (const line of readFileSync(envPath, "utf-8").split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}

const {
  MYSQL_HOST,
  MYSQL_PORT,
  MYSQL_USER,
  MYSQL_PASSWORD,
  MYSQL_DATABASE = "luminaflow",
} = process.env;

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

const conn = await mysql.createConnection({
  host: MYSQL_HOST,
  port: Number(MYSQL_PORT) || 3306,
  user: MYSQL_USER,
  password: MYSQL_PASSWORD,
  multipleStatements: true,
});

console.log(`连接 MySQL ${MYSQL_HOST}:${MYSQL_PORT} 成功`);

// 1. 建库
await conn.query(
  `CREATE DATABASE IF NOT EXISTS \`${MYSQL_DATABASE}\` DEFAULT CHARSET utf8mb4 COLLATE utf8mb4_unicode_ci`
);
await conn.query(`USE \`${MYSQL_DATABASE}\``);
console.log(`数据库 ${MYSQL_DATABASE} 就绪`);

// 2. 建表（IF NOT EXISTS，幂等）
await conn.query(`
CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  username VARCHAR(64) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NULL,
  nickname VARCHAR(64) NOT NULL DEFAULT '',
  avatar_url VARCHAR(512) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`);
console.log("表 users 就绪");

await conn.query(`
CREATE TABLE IF NOT EXISTS conversations (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(255) NOT NULL DEFAULT '新对话',
  cover_url VARCHAR(512) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_user_updated (user_id, updated_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`);
console.log("表 conversations 就绪");

await conn.query(`
CREATE TABLE IF NOT EXISTS generation_records (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  conversation_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  creation_type VARCHAR(32) NOT NULL DEFAULT 'video',
  provider VARCHAR(32) NOT NULL DEFAULT 'wan30',
  mode VARCHAR(16) NOT NULL,
  prompt MEDIUMTEXT NULL,
  media JSON NULL,
  model VARCHAR(64) NOT NULL,
  ratio VARCHAR(16) NOT NULL,
  resolution VARCHAR(8) NOT NULL,
  duration INT NOT NULL,
  audio TINYINT(1) NOT NULL DEFAULT 1,
  prompt_extend TINYINT(1) NOT NULL DEFAULT 0,
  watermark TINYINT(1) NOT NULL DEFAULT 0,
  seed INT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  provider_task_id VARCHAR(64) NULL,
  video_path VARCHAR(512) NULL,
  error VARCHAR(1024) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_conv_created (conversation_id, created_at),
  INDEX idx_status (status),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`);
console.log("表 generation_records 就绪");

// 3. 种子：admin 用户（查重后插入）
const [admins] = await conn.query(
  "SELECT id FROM users WHERE username = ?",
  ["admin"]
);
let adminId;
if (admins.length > 0) {
  adminId = admins[0].id;
  console.log(`admin 用户已存在（id=${adminId}），跳过`);
} else {
  const [r] = await conn.query(
    "INSERT INTO users (username, password_hash, nickname) VALUES (?, ?, ?)",
    ["admin", hashPassword("luminaflow"), "管理员"]
  );
  adminId = r.insertId;
  console.log(`已创建 admin 用户（id=${adminId}，初始密码 luminaflow）`);
}

// 4. 种子：admin 的「默认创作」对话
const [convs] = await conn.query(
  "SELECT id FROM conversations WHERE user_id = ? AND title = ?",
  [adminId, "默认创作"]
);
if (convs.length > 0) {
  console.log(`「默认创作」对话已存在（id=${convs[0].id}），跳过`);
} else {
  const [r] = await conn.query(
    "INSERT INTO conversations (user_id, title) VALUES (?, ?)",
    [adminId, "默认创作"]
  );
  console.log(`已创建「默认创作」对话（id=${r.insertId}）`);
}

await conn.end();
console.log("迁移完成 ✔");
