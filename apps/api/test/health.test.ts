// /api/health 测试：依赖 down 时 503，全 up 时 200 且带 outbox 待派发计数。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DbPool } from "@luminaflow/server";
import type { RedisClient } from "../src/deps";
import { buildApp } from "../src/app";
import { makeDeps } from "./fakes";

test("db down → 503，db=down / redis=up", async () => {
  const db = {
    query: async () => {
      throw new Error("connection refused");
    },
  } as unknown as DbPool;
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), {
    ok: false,
    db: "down",
    redis: "up",
    outboxPending: 0,
  });
  await app.close();
});

test("redis down → 503，db=up / redis=down", async () => {
  const db = {
    query: async (sql: string) =>
      sql.includes("COUNT") ? [[{ n: 5 }], []] : [[], []],
  } as unknown as DbPool;
  const redis = {
    ping: async () => {
      throw new Error("redis down");
    },
  } as unknown as RedisClient;
  const app = await buildApp(makeDeps({ db, redis }));
  const res = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.json(), {
    ok: false,
    db: "up",
    redis: "down",
    outboxPending: 5,
  });
  await app.close();
});

test("全部依赖 up → 200，outboxPending 取自 outbox_events 计数", async () => {
  const db = {
    query: async (sql: string) =>
      sql.includes("COUNT") ? [[{ n: 3 }], []] : [[], []],
  } as unknown as DbPool;
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    ok: true,
    db: "up",
    redis: "up",
    outboxPending: 3,
  });
  await app.close();
});

test("/api/health 是公开路径（无 cookie 不 401）", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({ method: "GET", url: "/api/health" });
  assert.notEqual(res.statusCode, 401);
  await app.close();
});
