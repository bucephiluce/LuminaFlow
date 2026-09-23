// buildApp 的依赖注入入口：main.ts 组装真实依赖，测试注入内存 fake。
// verifySession/getUserById 以函数形式注入（而非固定走 @luminaflow/server），
// 便于鉴权钩子在不依赖真实 DB 的情况下单测。
//
// ali-oss / ioredis / pino 是 @luminaflow/server 的依赖而非本包依赖，
// 这里一律用工厂返回类型派生，不直接 import 这些包的类型。

import type { SessionUser } from "@luminaflow/contracts";
import type {
  AppConfig,
  createLogger,
  createOssClient,
  createRedis,
  DbPool,
  LoginRateLimiter,
  ProviderRegistry,
  SignUrlFn,
} from "@luminaflow/server";

export type OssClient = ReturnType<typeof createOssClient>;
export type RedisClient = ReturnType<typeof createRedis>;
export type Logger = ReturnType<typeof createLogger>;

export interface AppDeps {
  config: AppConfig;
  db: DbPool;
  oss: OssClient;
  signUrl: SignUrlFn;
  redis: RedisClient;
  loginLimiter: LoginRateLimiter;
  providers: ProviderRegistry;
  logger: Logger;
  /** 校验会话 cookie，返回 userId；无效/过期返回 null */
  verifySession: (token: string) => { userId: number } | null;
  /** 按 id 取用户；不存在返回 null */
  getUserById: (userId: number) => Promise<SessionUser | null>;
  /**
   * Agent SSE 专用 Redis 订阅连接工厂（可选；不注入时生产端用 createRedis(config) 现场建）。
   * 订阅连接必须独立——ioredis 进入 subscriber 模式后不能跑其他命令，
   * 与登录限流共用的 redis 连接不能拿来订阅。测试注入 fake 避免真连。
   */
  createRedisSubscriber?: () => RedisClient;
}
