/**
 * 抢救「转存失败」记录（幂等）：
 *   node scripts/rescue-failed-videos.mjs
 * 远端生成已成功、但视频转存 OSS 失败的记录（error LIKE '视频下载失败%'），
 * 在远端视频 24 小时有效期内重新拉取并转存，成功后状态改回 succeeded。
 * MySQL / OSS / DashScope 连接信息读取自 luminaflow.config.json（可用 LUMINAFLOW_CONFIG 覆盖路径）。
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
const baseUrl =
  config.dashscope?.baseUrl ?? "https://dashscope.aliyuncs.com";
const apiKey = config.dashscope?.apiKey;
if (!apiKey) {
  console.error("配置缺失：dashscope.apiKey");
  process.exit(1);
}

const conn = await mysql.createConnection({
  host: MYSQL_HOST,
  port: Number(MYSQL_PORT) || 3306,
  user: MYSQL_USER,
  password: MYSQL_PASSWORD,
  database: MYSQL_DATABASE,
});
// 与 src/lib/oss.ts 一致：https + 120s 超时
const oss = new OSS({
  region,
  accessKeyId,
  accessKeySecret,
  bucket,
  secure: true,
  timeout: 120_000,
});

const [rows] = await conn.query(
  `SELECT id, user_id, provider_task_id FROM generation_records
   WHERE status = 'failed' AND provider_task_id IS NOT NULL
     AND error LIKE '视频下载失败%'
     AND updated_at > NOW() - INTERVAL 24 HOUR`
);
console.log(`共 ${rows.length} 条转存失败记录待抢救（24 小时内）`);

let ok = 0;
let skip = 0;
let failed = 0;
for (const row of rows) {
  try {
    // 查远端任务，取视频地址
    const res = await fetch(`${baseUrl}/api/v1/tasks/${row.provider_task_id}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const data = await res.json().catch(() => ({}));
    const videoUrl = data?.output?.video_url;
    if (data?.output?.task_status !== "SUCCEEDED" || !videoUrl) {
      skip++;
      console.log(
        `#${row.id} 远端不可抢救（状态 ${data?.output?.task_status ?? "未知"}），跳过`
      );
      continue;
    }
    // 下载 + 转存（与 queue.saveVideo 相同的命名规则与重试节奏）
    let lastErr;
    let key;
    for (let attempt = 1; attempt <= 3 && !key; attempt++) {
      try {
        const vres = await fetch(videoUrl, {
          signal: AbortSignal.timeout(120_000),
        });
        if (!vres.ok) throw new Error(`HTTP ${vres.status}`);
        const buf = Buffer.from(await vres.arrayBuffer());
        key = `assets/generated/videos/${row.user_id}/${randomBytes(16).toString("hex")}.mp4`;
        await oss.put(key, buf);
      } catch (err) {
        lastErr = err;
        if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (!key) throw lastErr;
    await conn.query(
      "UPDATE generation_records SET status = 'succeeded', video_path = ?, error = NULL WHERE id = ?",
      [key, row.id]
    );
    ok++;
    console.log(`#${row.id} 抢救成功 → ${key}`);
  } catch (err) {
    failed++;
    console.error(`#${row.id} 抢救失败：${err.message}`);
  }
}

await conn.end();
console.log(`抢救完成 ✔ 成功 ${ok}，远端不可抢救 ${skip}，失败 ${failed}`);
