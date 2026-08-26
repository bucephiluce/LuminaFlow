/**
 * 历史生成视频迁移脚本（幂等）：
 *   node scripts/migrate-videos-to-oss.mjs
 * 把 generation_records 中 video_path 为 /videos/<id>.mp4（本地 public/videos/）的记录
 * 上传到自有 OSS（assets/generated/videos/<userId>/<id>.mp4，按用户隔离），更新 DB 为 OSS key 后删除本地文件。
 * 已迁移的记录（video_path 为 OSS key）不会再次匹配；本地文件缺失的记录打印并跳过，不中断。
 * MySQL / OSS 连接信息读取自 luminaflow.config.json（可用 LUMINAFLOW_CONFIG 覆盖路径）。
 */
import { readFileSync, promises as fs } from "fs";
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

const [rows] = await conn.query(
  "SELECT id, user_id, video_path FROM generation_records WHERE video_path LIKE '/videos/%'"
);
console.log(`共 ${rows.length} 条本地视频记录待迁移`);

let ok = 0;
let missing = 0;
let failed = 0;
for (const row of rows) {
  // OSS 路径按用户隔离，与 queue.ts saveVideo 的命名规则一致
  const key = `assets/generated/videos/${row.user_id}/${row.id}.mp4`;
  const file = path.join(
    root,
    "public",
    "videos",
    path.basename(row.video_path) // 防路径穿越，只取文件名
  );
  const buf = await fs.readFile(file).catch(() => null);
  if (!buf) {
    missing++;
    console.log(`#${row.id} 本地文件缺失（${row.video_path}），跳过`);
    continue;
  }
  try {
    await oss.put(key, buf);
    await conn.query(
      "UPDATE generation_records SET video_path = ? WHERE id = ?",
      [key, row.id]
    );
    await fs.unlink(file).catch(() => {});
    ok++;
    console.log(`#${row.id} 已迁移 → ${key}`);
  } catch (err) {
    failed++;
    console.error(`#${row.id} 迁移失败：${err.message}`);
  }
}

await conn.end();
console.log(`迁移完成 ✔ 成功 ${ok}，本地文件缺失跳过 ${missing}，失败 ${failed}`);
