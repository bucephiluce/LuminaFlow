// 服务端配置：从仓库根 .env 加载（进程环境变量优先），getConfig() 缓存 + 校验。
// 硬性约束：本模块 import 时无任何副作用——不读文件、不校验，首次 getConfig() 才执行。

import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

/**
 * 仓库根定位：从本文件目录向上逐级找含 pnpm-workspace.yaml 的目录。
 * 不依赖 process.cwd()（worker / api / 脚本的启动目录可能不同）。
 * 可用 LUMINAFLOW_ENV_FILE 显式指定 .env 路径覆盖（测试/特殊部署）。
 */
function findRepoRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(
        `无法定位仓库根目录：从 ${startDir} 向上未找到 pnpm-workspace.yaml`
      );
    }
    dir = parent;
  }
}

function loadEnvFile(): void {
  const envFile = process.env.LUMINAFLOW_ENV_FILE;
  const file = envFile ?? path.join(findRepoRoot(__dirname), ".env");
  if (!fs.existsSync(file)) return; // 无 .env 时纯靠进程环境变量
  // dotenv 默认不覆盖已有 process.env：保持「进程环境变量优先于 .env」
  dotenv.config({ path: file, quiet: true });
}

/** 布尔解析：1/true/yes/on 为 true，0/false/no/off 为 false，其余回落默认 */
function parseBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v.trim() === "") return fallback;
  const s = v.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

/** 数字解析：非法/非有限值回落默认 */
function parseNum(v: string | undefined, fallback: number): number {
  if (v === undefined || v.trim() === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export interface AppConfig {
  mysql: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
  };
  redis: {
    host: string;
    port: number;
    username: string;
    password: string;
    tls: boolean;
    keyPrefix: string;
  };
  oss: {
    accessKeyId: string;
    accessKeySecret: string;
    region: string;
    bucket: string;
  };
  dashscope: { apiKey: string; baseUrl: string };
  laozhang: { apiKey: string; baseUrl: string };
  sessionSecret: string;
  openRegister: boolean;
  /** 供应商侧全局在途上限（跨 worker 实例，Redis 信号量） */
  videoProviderMaxInflight: number;
  imageProviderMaxInflight: number;
  /** 单个 worker 进程的消费并发 */
  workerVideoConcurrency: number;
  workerImageConcurrency: number;
  workerAgentConcurrency: number;
  /** Agent LLM（复用 dashscope.apiKey，OpenAI 兼容协议） */
  agent: {
    model: string;
    baseUrl: string;
    /** 会话上下文估算 token 超此值触发记忆压缩（滚动摘要） */
    contextMaxTokens: number;
    /** 单次 LLM 调用超时毫秒 */
    timeoutMs: number;
  };
  api: { port: number; host: string; internalUrl: string };
  /** worker 健康检查 HTTP 端口（GET /health） */
  workerHealthPort: number;
  logLevel: string;
  nodeEnv: string;
  enableMockProvider: boolean;
}

let cached: AppConfig | null = null;

/**
 * 读取并校验配置（缓存）。校验失败抛出中文错误，列出所有缺失的变量名
 * （绝不打印任何值，防密钥进日志）。
 */
export function getConfig(): AppConfig {
  if (cached) return cached;
  loadEnvFile();
  const env = process.env;

  const enableMockProvider = parseBool(env.ENABLE_MOCK_PROVIDER, false);

  // 必需项（ENABLE_MOCK_PROVIDER=true 时两个模型 key 可缺省）
  const required: [string, string | undefined][] = [
    ["MYSQL_HOST", env.MYSQL_HOST],
    ["MYSQL_USER", env.MYSQL_USER],
    ["MYSQL_PASSWORD", env.MYSQL_PASSWORD],
    ["MYSQL_DATABASE", env.MYSQL_DATABASE],
    ["REDIS_HOST", env.REDIS_HOST],
    ["REDIS_PASSWORD", env.REDIS_PASSWORD],
    ["OSS_ACCESS_KEY_ID", env.OSS_ACCESS_KEY_ID],
    ["OSS_ACCESS_KEY_SECRET", env.OSS_ACCESS_KEY_SECRET],
    ["OSS_REGION", env.OSS_REGION],
    ["OSS_BUCKET", env.OSS_BUCKET],
    ["SESSION_SECRET", env.SESSION_SECRET],
    ...(enableMockProvider
      ? []
      : ([
          ["DASHSCOPE_API_KEY", env.DASHSCOPE_API_KEY],
          ["LAOZHANG_API_KEY", env.LAOZHANG_API_KEY],
        ] as [string, string | undefined][])),
  ];
  const missing = required
    .filter(([, v]) => v === undefined || v.trim() === "")
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `配置缺失：以下环境变量未设置（.env 或进程环境）：${missing.join("、")}`
    );
  }

  cached = {
    mysql: {
      host: env.MYSQL_HOST!,
      port: parseNum(env.MYSQL_PORT, 3306),
      user: env.MYSQL_USER!,
      password: env.MYSQL_PASSWORD!,
      database: env.MYSQL_DATABASE!,
    },
    redis: {
      host: env.REDIS_HOST!,
      port: parseNum(env.REDIS_PORT, 6379),
      username: env.REDIS_USERNAME ?? "",
      password: env.REDIS_PASSWORD!,
      tls: parseBool(env.REDIS_TLS, false),
      keyPrefix: env.REDIS_KEY_PREFIX ?? "luminaflow",
    },
    oss: {
      accessKeyId: env.OSS_ACCESS_KEY_ID!,
      accessKeySecret: env.OSS_ACCESS_KEY_SECRET!,
      region: env.OSS_REGION!,
      bucket: env.OSS_BUCKET!,
    },
    dashscope: {
      apiKey: env.DASHSCOPE_API_KEY ?? "",
      baseUrl: env.DASHSCOPE_BASE_URL ?? "https://dashscope.aliyuncs.com",
    },
    laozhang: {
      apiKey: env.LAOZHANG_API_KEY ?? "",
      baseUrl: env.LAOZHANG_BASE_URL ?? "https://api2.laozhang.ai/v1",
    },
    sessionSecret: env.SESSION_SECRET!,
    openRegister: parseBool(env.OPEN_REGISTER, false),
    videoProviderMaxInflight: Math.max(
      1,
      parseNum(env.VIDEO_PROVIDER_MAX_INFLIGHT, 10)
    ),
    imageProviderMaxInflight: Math.max(
      1,
      parseNum(env.IMAGE_PROVIDER_MAX_INFLIGHT, 50)
    ),
    workerVideoConcurrency: Math.max(
      1,
      parseNum(env.WORKER_VIDEO_CONCURRENCY, 5)
    ),
    workerImageConcurrency: Math.max(
      1,
      parseNum(env.WORKER_IMAGE_CONCURRENCY, 10)
    ),
    workerAgentConcurrency: Math.max(
      1,
      parseNum(env.WORKER_AGENT_CONCURRENCY, 3)
    ),
    agent: {
      model: env.AGENT_LLM_MODEL ?? "deepseek-v4.1-flash",
      baseUrl:
        env.AGENT_LLM_BASE_URL ??
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
      contextMaxTokens: Math.max(
        1000,
        parseNum(env.AGENT_CONTEXT_MAX_TOKENS, 250000)
      ),
      timeoutMs: Math.max(5000, parseNum(env.AGENT_LLM_TIMEOUT_MS, 120000)),
    },
    api: {
      port: parseNum(env.API_PORT, 3001),
      host: env.API_HOST ?? "0.0.0.0",
      internalUrl: env.API_INTERNAL_URL ?? "http://127.0.0.1:3001",
    },
    workerHealthPort: parseNum(env.WORKER_HEALTH_PORT, 3002),
    logLevel: env.LOG_LEVEL ?? "info",
    nodeEnv: env.NODE_ENV ?? "development",
    enableMockProvider,
  };
  return cached;
}

/** 仅测试用：清除缓存让下一次 getConfig() 重新读取环境 */
export function resetConfigCacheForTest(): void {
  cached = null;
}
