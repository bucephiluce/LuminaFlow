// 鉴权钩子 / Origin 防护 / 错误脱敏的集成测试（fastify.inject，不触真实依赖）。

import assert from "node:assert/strict";
import { test } from "node:test";
import { signSession } from "@luminaflow/server";
import type { DbPool } from "@luminaflow/server";
import { buildApp } from "../src/app";
import { SESSION_COOKIE } from "@luminaflow/server";
import { makeDeps, TEST_USER, validSessionCookie } from "./fakes";

test("未带 cookie 访问受保护路由 → 401 未登录", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({ method: "GET", url: "/api/conversations" });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json(), { error: "未登录" });
  await app.close();
});

test("伪造签名 cookie → 401", async () => {
  const app = await buildApp(makeDeps());
  // 用另一个 secret 签的 cookie（结构合法但签名不对）
  const forged = signSession("other-secret", TEST_USER.id);
  const res = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    headers: { cookie: `${SESSION_COOKIE.name}=${forged}` },
  });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json(), { error: "未登录" });
  await app.close();
});

test("合法签名 cookie 通过鉴权钩子 → 200 返回当前用户", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    headers: {
      cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}`,
    },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { user: TEST_USER });
  // 每个请求回带 x-request-id
  assert.ok(res.headers["x-request-id"]);
  await app.close();
});

test("签名合法但用户不存在 → 401", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie(999)}` },
  });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test("Origin host 与请求 Host 不一致的非 GET 请求 → 403", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "POST",
    url: "/api/conversations",
    headers: {
      origin: "https://evil.example.com",
      "content-type": "application/json",
    },
    payload: {},
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "非法的请求来源" });
  await app.close();
});

test("Origin 与 Host 一致时放行（无 cookie 走到鉴权 401 而非 403）", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "POST",
    url: "/api/conversations",
    headers: {
      // inject 默认 Host 是 localhost:80
      origin: "http://localhost:80",
      "content-type": "application/json",
    },
    payload: {},
  });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test("经反向代理：Host 被改写为上游地址时按 x-forwarded-host 比较，同源放行", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "POST",
    url: "/api/conversations",
    headers: {
      // 模拟 Next.js rewrite 代理后的请求：Host 已是 API 上游地址，
      // 浏览器原始 Host 由 x-forwarded-host 携带
      host: "127.0.0.1:3001",
      "x-forwarded-host": "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "application/json",
    },
    payload: {},
  });
  // 同源应放行（走到鉴权 401），不能被 403 误拦
  assert.equal(res.statusCode, 401);
  await app.close();
});

test("经反向代理：Origin 与 x-forwarded-host 不一致仍 403", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "POST",
    url: "/api/conversations",
    headers: {
      host: "127.0.0.1:3001",
      "x-forwarded-host": "localhost:3000",
      origin: "https://evil.example.com",
      "content-type": "application/json",
    },
    payload: {},
  });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test("GET 请求不受 Origin 防护限制", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "GET",
    url: "/api/conversations",
    headers: { origin: "https://evil.example.com" },
  });
  // 跨站 GET 不带 cookie 的场景由鉴权兜底（401），不会被 403 拦
  assert.equal(res.statusCode, 401);
  await app.close();
});

test("errorHandler 对 500 脱敏：不泄露内部错误原文", async () => {
  const secretDetail = "ER_BAD_DB_ERROR-internal-secret-detail";
  const db = {
    query: async () => {
      throw new Error(secretDetail);
    },
  } as unknown as DbPool;
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject({
    method: "GET",
    url: "/api/conversations",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), { error: "操作失败，请稍后重试" });
  assert.ok(!res.body.includes(secretDetail), "响应不得包含内部错误原文");
  await app.close();
});

test("公开路径免登录：logout 无 cookie 也返回 ok 并清 cookie（同旧实现）", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({ method: "POST", url: "/api/auth/logout" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  const setCookie = res.headers["set-cookie"];
  assert.ok(setCookie && String(setCookie).includes("lf_session="));
  await app.close();
});

test("非法 JSON body → 400 中文文案（对齐旧「请求体必须是 JSON」）", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { "content-type": "application/json" },
    payload: "{not-json",
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "请求体必须是 JSON" });
  await app.close();
});
