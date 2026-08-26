/**
 * 生成产物改名脚本（幂等）：
 *   node scripts/randomize-generated-names.mjs
 * 把 generation_records 中 video_path 为 assets/generated/<dir>/<userId>/<顺序数字>.<ext>
 * 的记录重命名为 32 位随机码（OSS copy → 更新 DB → 删旧对象）。
 * 已是随机码命名的记录不匹配，重复运行安全；失败逐条记录不中断。
 * MySQL / OSS 连接信息读取自 luminaflow.config.json（可用 LUMINAFLOW_CONFIG 覆盖路径）。
 */
import { readFileSync } from "fs";
import { randomBytes } from "crypto";
import { fileURLToPath } from "url";
import path from "path";
import mysql from "mysql2/promise";
import OSS from "ali-oss";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath =
  process.env.LUMINAFLOW_CONFIG ?? path.join(root, "luminaflow.config.json");
const config = JSON.parse(readFileSync(configPath, "utf-8"));

const {
  host: MYSQL_HOST,
  port: MYSQL_PORT,
  user: MYSQL_USER,
  password: MYSQL_PASSWORD,
  database: MYSQL_DATABASE = "luminaflow",
} = config.mysql;

const { accessKeyId, accessKeySecret, region, bucket } = config.oss;
if (!accessKeyId || !accessKeySecret || !region || !bucket) {
  console.error(
    "配置缺失：oss.accessKeyId / accessKeySecret / region / bucket（luminaflow.config.json）"
  );
  process.exit(1);
}

const conn = await mysql.createConnection({
  host: MYSQL_HOST,
  port: Number(MYSQL_PORT) || 3306,
  user: MYSQL_USER,
  password: MYSQL_PASSWORD,
  database: MYSQL_DATABASE,
});
const oss = new OSS({ region, accessKeyId, accessKeySecret, bucket });

console.log(`连接 MySQL ${MYSQL_HOST}:${MYSQL_PORT}/${MYSQL_DATABASE} 成功`);

// 只匹配顺序数字命名的产物（assets/generated/<dir>/<userId>/<数字>.<ext>）
const [rows] = await conn.query(
  "SELECT id, video_path FROM generation_records WHERE video_path REGEXP '^assets/generated/[a-z]+/[0-9]+/[0-9]+\\\\.[a-z0-9]+$'"
);
console.log(`共 ${rows.length} 条顺序数字命名的产物待改名`);

let ok = 0;
let failed = 0;
for (const row of rows) {
  const ext = row.video_path.split(".").pop();
  const dir = path.posix.dirname(row.video_path); // assets/generated/<dir>/<userId>
  const key = `${dir}/${randomBytes(16).toString("hex")}.${ext}`;
  try {
    await oss.copy(key, row.video_path);
    await conn.query(
      "UPDATE generation_records SET video_path = ? WHERE id = ?",
      [key, row.id]
    );
    await oss.delete(row.video_path).catch(() => {});
    ok++;
    console.log(`#${row.id} ${row.video_path} → ${key}`);
  } catch (err) {
    failed++;
    console.error(`#${row.id} 改名失败：${err.message}`);
  }
}

await conn.end();
console.log(`改名完成 ✔ 成功 ${ok}，失败 ${failed}`);
