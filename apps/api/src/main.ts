// API 进程入口：组装真实依赖 → buildApp → listen → 优雅退出。
// getConfig() 在缺配置时抛错（只列变量名、绝不打印值），此处直接让进程非零退出。

import {
  closeDbPool,
  createDbPool,
  createLogger,
  createLoginRateLimiter,
  createOssClient,
  createProviderRegistry,
  createRedis,
  createSignUrl,
  getConfig,
  getUserById,
  verifySession,
} from "@luminaflow/server";
import { buildApp } from "./app";

async function main(): Promise<void> {
  const config = getConfig(); // 缺必需环境变量时抛错（仅列变量名），进程退出码 1
  const logger = createLogger("api", config.logLevel);

  const db = createDbPool(config);
  const oss = createOssClient(config);
  const signUrl = createSignUrl(oss);
  const redis = createRedis(config); // 登录限流的共享存储（BullMQ 在 worker 侧，API 不碰队列）
  const loginLimiter = createLoginRateLimiter(redis, config.redis.keyPrefix);
  // 注册表仅用于 generations POST 校验 provider 名（未注册即配置错误）
  const providers = createProviderRegistry(config, logger);

  const app = await buildApp({
    config,
    db,
    oss,
    signUrl,
    redis,
    loginLimiter,
    providers,
    logger,
    verifySession: (token) => verifySession(config.sessionSecret, token),
    getUserById: (userId) => getUserById(db, userId),
  });

  await app.listen({ port: config.api.port, host: config.api.host });

  // 优雅退出：先停收请求并等存量请求结束，再关 redis / db pool；10s 兜底强退
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "收到退出信号，开始优雅关闭");
    const force = setTimeout(() => {
      logger.error("优雅关闭超时（10s），强制退出");
      process.exit(1);
    }, 10_000);
    void (async () => {
      try {
        await app.close();
        redis.disconnect();
        await closeDbPool(db);
        clearTimeout(force);
        logger.info("已退出");
        process.exit(0);
      } catch (err) {
        logger.error(err, "优雅关闭过程出错");
        process.exit(1);
      }
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err: unknown) => {
  // 启动失败（配置缺失/端口占用等）：只打印 message（配置错误文案只含变量名，不含值）
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
