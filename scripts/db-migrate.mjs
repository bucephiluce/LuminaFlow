/**
 * 版本化数据库迁移（幂等）：node scripts/db-migrate.mjs
 * - 连接信息读取顺序：进程环境变量 > 仓库根 .env（不再读 luminaflow.config.json）
 * - 建库（IF NOT EXISTS）→ 按文件名顺序应用 scripts/migrations/*.sql（_migrations 表记录已应用项）
 * - 种入 admin 用户与其「默认创作」对话（查重后插入，scrypt 哈希在 JS 侧计算）
 * 全程只打印进度与表名，绝不打印密码等敏感值。
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import mysql from "mysql2/promise";
import dotenv from "dotenv";
import { randomBytes, scryptSync } from "node:crypto";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = process.env.LUMINAFLOW_ENV_FILE ?? path.join(root, ".env");
if (existsSync(envFile)) dotenv.config({ path: envFile }); // 不覆盖已存在的进程变量

const {
  MYSQL_HOST,
  MYSQL_PORT = "3306",
  MYSQL_USER,
  MYSQL_PASSWORD,
  MYSQL_DATABASE = "luminaflow",
} = process.env;

const missing = ["MYSQL_HOST", "MYSQL_USER", "MYSQL_PASSWORD"].filter(
  (k) => !process.env[k]
);
if (missing.length > 0) {
  console.error(
    `缺少必需环境变量：${missing.join("、")}\n请在仓库根创建 .env（参考 .env.example）或直接注入进程环境变量`
  );
  process.exit(1);
}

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
  charset: "utf8mb4",
});
console.log(`连接 MySQL ${MYSQL_HOST}:${Number(MYSQL_PORT) || 3306} 成功`);

// 1. 建库
await conn.query(
  `CREATE DATABASE IF NOT EXISTS \`${MYSQL_DATABASE}\` DEFAULT CHARSET utf8mb4 COLLATE utf8mb4_unicode_ci`
);
await conn.query(`USE \`${MYSQL_DATABASE}\``);
console.log(`数据库 ${MYSQL_DATABASE} 就绪`);

// 2. 迁移版本表（VARCHAR(191)：老版本 MySQL utf8mb4 单键最长 767 字节）
await conn.query(`
CREATE TABLE IF NOT EXISTS _migrations (
  name VARCHAR(191) PRIMARY KEY,
  applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`);

// 3. 按序应用迁移（MySQL DDL 无事务，逐文件应用并记录；失败即中止，修复后重跑会跳过已成功文件）
const dir = path.join(root, "scripts", "migrations");
const files = readdirSync(dir)
  .filter((f) => /^\d+_.*\.sql$/.test(f))
  .sort();
const [appliedRows] = await conn.query("SELECT name FROM _migrations");
const applied = new Set(appliedRows.map((r) => r.name));
for (const file of files) {
  if (applied.has(file)) {
    console.log(`跳过 ${file}（已应用）`);
    continue;
  }
  const sql = readFileSync(path.join(dir, file), "utf-8");
  console.log(`应用 ${file} ...`);
  await conn.query(sql);
  await conn.query("INSERT INTO _migrations (name) VALUES (?)", [file]);
  console.log(`已应用 ${file}`);
}

// 4. 种子：admin 用户 + 「默认创作」对话（幂等）
const [admins] = await conn.query("SELECT id FROM users WHERE username = ?", [
  "admin",
]);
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
