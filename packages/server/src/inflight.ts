// 供应商侧全局在途信号量（跨 Worker 实例共享，Redis 计数器实现）。
// 作用：限制打到模型供应商（百炼/老张）的并发请求总数——单 worker 的 BullMQ
// concurrency 只约束本进程，多实例部署时需要一个全局上限。

import type { Redis } from "ioredis";
import type { AppConfig } from "./config";
import type { DbPool } from "./db";

export type InflightKind = "video" | "image";

/** acquire：当前值 < 上限才 INCR 返回 1，否则返回 0（原子） */
export const ACQUIRE_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if cur < tonumber(ARGV[1]) then
  redis.call('INCR', KEYS[1])
  return 1
end
return 0
`;

/** release：DECR 但不低于 0（防御重复 release / reconcile 后的漂移） */
export const RELEASE_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if cur > 0 then
  redis.call('DECR', KEYS[1])
  return cur - 1
end
return 0
`;

export interface InflightLimiter {
  /** 尝试占一个名额；满了返回 false（调用方应稍后重试，不要硬等） */
  acquire(kind: InflightKind): Promise<boolean>;
  release(kind: InflightKind): Promise<void>;
  counts(): Promise<{ video: number; image: number }>;
  /**
   * 崩溃泄漏自愈：worker 崩溃时已 acquire 未 release 的计数会永久泄漏。
   * worker 启动时以 generation_records 里 status='running' 的实际计数为准
   * 重置两个计数器（库是持久真相源；此时新任务尚未开始消费，计数一致）。
   */
  reconcileFromDb(db: DbPool): Promise<{ video: number; image: number }>;
}

export function createInflightLimiter(
  redis: Redis,
  config: AppConfig
): InflightLimiter {
  const prefix = config.redis.keyPrefix;
  const keyOf = (kind: InflightKind) => `${prefix}:inflight:${kind}`;
  const limitOf = (kind: InflightKind) =>
    kind === "video"
      ? config.videoProviderMaxInflight
      : config.imageProviderMaxInflight;

  return {
    async acquire(kind) {
      const r = await redis.eval(ACQUIRE_LUA, 1, keyOf(kind), String(limitOf(kind)));
      return Number(r) === 1;
    },

    async release(kind) {
      await redis.eval(RELEASE_LUA, 1, keyOf(kind));
    },

    async counts() {
      const [video, image] = await redis.mget(keyOf("video"), keyOf("image"));
      return { video: Number(video ?? 0), image: Number(image ?? 0) };
    },

    async reconcileFromDb(db) {
      const [rows] = await db.query(
        `SELECT creation_type AS t, COUNT(*) AS n FROM generation_records
         WHERE status = 'running' GROUP BY creation_type`
      );
      let video = 0;
      let image = 0;
      for (const row of rows as { t: string; n: number }[]) {
        if (row.t === "image") image = Number(row.n);
        else video = Number(row.n);
      }
      await redis.mset(keyOf("video"), String(video), keyOf("image"), String(image));
      return { video, image };
    },
  };
}
