// inflight 单测：Lua 脚本抽为常量，用 fake redis 验证 eval 调用与参数
// （不模拟 Lua 执行本身——脚本逻辑在 Redis 侧，集成环境再验）。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACQUIRE_LUA,
  createInflightLimiter,
  RELEASE_LUA,
} from "../src/inflight";
import type { AppConfig } from "../src/config";
import type { DbPool } from "../src/db";

interface EvalCall {
  script: string;
  numKeys: number;
  args: string[];
}

function makeFakeRedis(evalResult: unknown = 1) {
  const evalCalls: EvalCall[] = [];
  const msetCalls: unknown[][] = [];
  const store = new Map<string, string>();
  const redis = {
    eval: async (script: string, numKeys: number, ...args: string[]) => {
      evalCalls.push({ script, numKeys, args });
      return evalResult;
    },
    mget: async (...keys: string[]) => keys.map((k) => store.get(k) ?? null),
    mset: async (...args: unknown[]) => {
      msetCalls.push(args);
      for (let i = 0; i < args.length; i += 2) {
        store.set(String(args[i]), String(args[i + 1]));
      }
      return "OK";
    },
  };
  return { redis, evalCalls, msetCalls, store };
}

const CONFIG = {
  redis: { keyPrefix: "luminaflow" },
  videoProviderMaxInflight: 10,
  imageProviderMaxInflight: 50,
} as AppConfig;

test("acquire：eval 调 ACQUIRE_LUA，键与上限按 kind 正确", async () => {
  const { redis, evalCalls } = makeFakeRedis(1);
  const limiter = createInflightLimiter(redis as never, CONFIG);

  assert.equal(await limiter.acquire("video"), true);
  assert.equal(await limiter.acquire("image"), true);

  assert.equal(evalCalls.length, 2);
  assert.equal(evalCalls[0].script, ACQUIRE_LUA);
  assert.equal(evalCalls[0].numKeys, 1);
  assert.deepEqual(evalCalls[0].args, ["luminaflow:inflight:video", "10"]);
  assert.deepEqual(evalCalls[1].args, ["luminaflow:inflight:image", "50"]);
});

test("acquire 满员（eval 返回 0）返回 false；release 调 RELEASE_LUA", async () => {
  const { redis, evalCalls } = makeFakeRedis(0);
  const limiter = createInflightLimiter(redis as never, CONFIG);

  assert.equal(await limiter.acquire("video"), false);

  await limiter.release("video");
  const rel = evalCalls[1];
  assert.equal(rel.script, RELEASE_LUA);
  assert.deepEqual(rel.args, ["luminaflow:inflight:video"]);
});

test("counts 读 mget；reconcileFromDb 按 running 实际计数重置", async () => {
  const { redis, msetCalls, store } = makeFakeRedis();
  const limiter = createInflightLimiter(redis as never, CONFIG);

  store.set("luminaflow:inflight:video", "3");
  assert.deepEqual(await limiter.counts(), { video: 3, image: 0 });

  const fakeDb = {
    query: async () => [[{ t: "image", n: 7 }, { t: "video", n: 2 }]],
  } as unknown as DbPool;
  const result = await limiter.reconcileFromDb(fakeDb);
  assert.deepEqual(result, { video: 2, image: 7 });
  assert.deepEqual(msetCalls[0], [
    "luminaflow:inflight:video", "2",
    "luminaflow:inflight:image", "7",
  ]);
  assert.deepEqual(await limiter.counts(), { video: 2, image: 7 });
});
