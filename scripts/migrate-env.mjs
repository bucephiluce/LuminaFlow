/**
 * 旧 JSON 配置 → .env 迁移工具：node scripts/migrate-env.mjs [--force]
 * - 源：luminaflow.config.json（可用 LUMINAFLOW_CONFIG 覆盖路径）
 * - 目标：仓库根 .env（可用 LUMINAFLOW_ENV_FILE 覆盖）
 * - 目标已存在时拒绝覆盖（--force 会先备份为 .env.bak-<时间戳> 再写入）
 * - 控制台只打印写入的变量名，绝不打印敏感值
 * - 迁移后旧 JSON 文件保留为本地备份（已 gitignore，不入库），运行时不再读取
 */
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcPath =
  process.env.LUMINAFLOW_CONFIG ?? path.join(root, "luminaflow.config.json");
const dstPath = process.env.LUMINAFLOW_ENV_FILE ?? path.join(root, ".env");
const force = process.argv.includes("--force");

if (!existsSync(srcPath)) {
  console.error(`源配置不存在：${srcPath}`);
  process.exit(1);
}
if (existsSync(dstPath)) {
  if (!force) {
    console.error(
      `目标已存在：${dstPath}\n为避免覆盖已有配置，本次未写入。确认要重建请先自行备份删除，或加 --force（自动备份为 .env.bak-<时间戳>）`
    );
    process.exit(1);
  }
  const backup = `${dstPath}.bak-${new Date()
    .toISOString()
    .replace(/[:.]/g, "-")}`;
  renameSync(dstPath, backup);
  console.log(`已备份原 .env → ${path.basename(backup)}`);
}

const cfg = JSON.parse(readFileSync(srcPath, "utf-8"));

/** 逐段生成 .env 文本；注释与 .env.example 保持一致 */
const lines = [
  "# 由 scripts/migrate-env.mjs 从 luminaflow.config.json 迁移生成",
  "# Redis 等旧配置没有的项保留占位符，请手工填写",
  "",
  "# ── 数据库（MySQL / RDS）──",
  `MYSQL_HOST=${cfg.mysql?.host ?? ""}`,
  `MYSQL_PORT=${cfg.mysql?.port ?? 3306}`,
  `MYSQL_USER=${cfg.mysql?.user ?? ""}`,
  `MYSQL_PASSWORD=${cfg.mysql?.password ?? ""}`,
  `MYSQL_DATABASE=${cfg.mysql?.database ?? "luminaflow"}`,
  "",
  "# ── Redis（队列 / 在途信号量 / 登录限流）──",
  "# 要求 maxmemory-policy noeviction；建议开启 AOF",
  "REDIS_HOST=your-redis-host            # 必填，请填写",
  "REDIS_PORT=6379",
  "REDIS_USERNAME=",
  "REDIS_PASSWORD=your-redis-password    # 必填，请填写",
  "REDIS_TLS=false",
  "REDIS_KEY_PREFIX=luminaflow",
  "",
  "# ── OSS ──",
  `OSS_ACCESS_KEY_ID=${cfg.oss?.accessKeyId ?? ""}`,
  `OSS_ACCESS_KEY_SECRET=${cfg.oss?.accessKeySecret ?? ""}`,
  `OSS_REGION=${cfg.oss?.region ?? ""}`,
  `OSS_BUCKET=${cfg.oss?.bucket ?? ""}`,
  "",
  "# ── 模型供应商 ──",
  `DASHSCOPE_API_KEY=${cfg.dashscope?.apiKey ?? ""}`,
  `DASHSCOPE_BASE_URL=${cfg.dashscope?.baseUrl ?? "https://dashscope.aliyuncs.com"}`,
  `LAOZHANG_API_KEY=${cfg.laozhang?.apiKey ?? ""}`,
  `LAOZHANG_BASE_URL=${cfg.laozhang?.baseUrl ?? "https://api2.laozhang.ai/v1"}`,
  "ENABLE_MOCK_PROVIDER=false",
  "",
  "# ── 会话 ──",
  `SESSION_SECRET=${cfg.sessionSecret ?? ""}`,
  `OPEN_REGISTER=${cfg.openRegister === true}`,
  "",
  "# ── 并发 ──",
  `VIDEO_PROVIDER_MAX_INFLIGHT=${cfg.maxConcurrency ?? 10}`,
  `IMAGE_PROVIDER_MAX_INFLIGHT=${cfg.imageMaxConcurrency ?? 50}`,
  "WORKER_VIDEO_CONCURRENCY=5",
  "WORKER_IMAGE_CONCURRENCY=10",
  "",
  "# ── 服务 ──",
  "API_PORT=3001",
  "API_HOST=0.0.0.0",
  "API_INTERNAL_URL=http://127.0.0.1:3001",
  "WORKER_HEALTH_PORT=3002",
  "LOG_LEVEL=info",
  "NODE_ENV=development",
  "",
];

writeFileSync(dstPath, lines.join("\n"), { mode: 0o600 });
console.log(`已写入 ${dstPath}（变量名清单，值不回显）：`);
for (const line of lines) {
  const m = /^([A-Z][A-Z0-9_]+)=/.exec(line);
  if (m) console.log(`  - ${m[1]}`);
}
console.log(
  "\n请手工填写 REDIS_HOST / REDIS_PASSWORD 等待占位项；旧 luminaflow.config.json 保留为本地备份（已 gitignore），运行时不再读取。"
);
