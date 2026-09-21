// 登录限流（共享存储版）：IP+username 连续 5 次失败锁定 15 分钟。
// 旧实现是进程内 Map（多实例/重启失效），迁移为 Redis 计数。
// 取舍：Redis 调用抛错时不吞、向上抛——由 API 决定返回 503（fail-closed）。
// 若吞掉错误静默放行，限流在 Redis 抖动时形同虚设，暴力破解成本骤降；
// 宁可登录短暂不可用，也不放开防护。

import type { Redis } from "ioredis";

const FAIL_THRESHOLD = 5;
const LOCK_TTL_S = 15 * 60; // 15 分钟

/**
 * recordFailure：INCR 计数，首次失败起挂 900s TTL（计数窗口与锁同时长，
 * 达到阈值即锁——锁的语义就是「TTL 内不再受理」，无需单独的锁定键）。
 * 返回当前失败次数。
 */
export const RECORD_FAILURE_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return n
`;

export interface LoginRateLimiter {
  /** 锁定期内（连续失败已达阈值且 TTL 未过）返回 true */
  isLocked(ip: string, username: string): Promise<boolean>;
  /** 记录一次失败，返回当前失败次数（>= 5 即进入锁定） */
  recordFailure(ip: string, username: string): Promise<number>;
  /** 登录成功清除失败记录 */
  clear(ip: string, username: string): Promise<void>;
}

export function createLoginRateLimiter(
  redis: Redis,
  keyPrefix: string
): LoginRateLimiter {
  const keyOf = (ip: string, username: string) =>
    `${keyPrefix}:login:${ip}:${username}`;

  return {
    async isLocked(ip, username) {
      const v = await redis.get(keyOf(ip, username));
      return Number(v ?? 0) >= FAIL_THRESHOLD;
    },

    async recordFailure(ip, username) {
      const n = await redis.eval(
        RECORD_FAILURE_LUA,
        1,
        keyOf(ip, username),
        String(LOCK_TTL_S)
      );
      return Number(n);
    },

    async clear(ip, username) {
      await redis.del(keyOf(ip, username));
    },
  };
}
