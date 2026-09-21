// Redis 连接工厂。无模块级副作用；keyPrefix 不塞 ioredis 的 keyPrefix
// （BullMQ 用自己的 prefix 机制，ioredis 层再包一层会双重前缀）。

import { Redis, type RedisOptions } from "ioredis";
import type { AppConfig } from "./config";

/**
 * ioredis 选项。maxRetriesPerRequest: null 是 BullMQ 的硬性要求
 * （BullMQ 自己控制重试/阻塞命令，ioredis 自动重试会破坏其语义）。
 */
export function createRedisOptions(config: AppConfig): RedisOptions {
  return {
    host: config.redis.host,
    port: config.redis.port,
    ...(config.redis.username ? { username: config.redis.username } : {}),
    password: config.redis.password,
    ...(config.redis.tls ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  };
}

export function createRedis(config: AppConfig): Redis {
  return new Redis(createRedisOptions(config));
}

/** BullMQ 的 prefix（队列键统一落在 <keyPrefix> 命名空间下） */
export function queuePrefix(config: AppConfig): string {
  return config.redis.keyPrefix;
}
