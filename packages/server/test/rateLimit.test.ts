// rateLimit 单测：fake redis 验证键名/TTL 参数与判定逻辑（Lua 执行本身不模拟）。

import assert from "node:assert/strict";
import { test } from "node:test";
import { createLoginRateLimiter, RECORD_FAILURE_LUA } from "../src/rateLimit";

function makeFakeRedis() {
  const store = new Map<string, string>();
  const evalCalls: { script: string; args: string[] }[] = [];
  const redis = {
    get: async (k: string) => store.get(k) ?? null,
    del: async (k: string) => {
      store.delete(k);
      return 1;
    },
    eval: async (script: string, _numKeys: number, ...args: string[]) => {
      evalCalls.push({ script, args });
      // 模拟 INCR + 首调 EXPIRE 的最小行为
      const n = Number(store.get(args[0]) ?? 0) + 1;
      store.set(args[0], String(n));
      return n;
    },
  };
  return { redis, store, evalCalls };
}

test("失败计数达 5 次即锁定；clear 解除", async () => {
  const { redis, store, evalCalls } = makeFakeRedis();
  const rl = createLoginRateLimiter(redis as never, "luminaflow");

  assert.equal(await rl.isLocked("1.2.3.4", "admin"), false);
  for (let i = 1; i <= 4; i++) {
    assert.equal(await rl.recordFailure("1.2.3.4", "admin"), i);
    assert.equal(await rl.isLocked("1.2.3.4", "admin"), false);
  }
  assert.equal(await rl.recordFailure("1.2.3.4", "admin"), 5);
  assert.equal(await rl.isLocked("1.2.3.4", "admin"), true);

  // 键名与 TTL 参数
  assert.ok(store.has("luminaflow:login:1.2.3.4:admin"));
  assert.equal(evalCalls[0].script, RECORD_FAILURE_LUA);
  assert.equal(evalCalls[0].args[1], String(15 * 60)); // 900s

  // 不同 ip/username 互不影响
  assert.equal(await rl.isLocked("1.2.3.4", "other"), false);
  assert.equal(await rl.isLocked("5.6.7.8", "admin"), false);

  await rl.clear("1.2.3.4", "admin");
  assert.equal(await rl.isLocked("1.2.3.4", "admin"), false);
});

test("Redis 抛错不吞：向上传播（fail-closed，由 API 决定 503）", async () => {
  const broken = {
    get: async () => {
      throw new Error("ECONNREFUSED");
    },
  };
  const rl = createLoginRateLimiter(broken as never, "luminaflow");
  await assert.rejects(() => rl.isLocked("1.2.3.4", "admin"), /ECONNREFUSED/);
});
