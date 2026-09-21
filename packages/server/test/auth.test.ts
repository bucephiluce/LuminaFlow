import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  hashPassword,
  SESSION_COOKIE,
  signSession,
  verifyPassword,
  verifySession,
} from "../src/auth";

const SECRET = "test-secret-64-hex-chars-padding-padding-padding-padding-pad";

test("hashPassword/verifyPassword 往返；错误密码不通过", () => {
  const stored = hashPassword("luminaflow");
  assert.match(stored, /^[0-9a-f]{32}:[0-9a-f]{128}$/); // salt:hash（hex）
  assert.equal(verifyPassword("luminaflow", stored), true);
  assert.equal(verifyPassword("wrong", stored), false);
  assert.equal(verifyPassword("luminaflow", "garbage"), false);
});

test("signSession/verifySession 往返", () => {
  const token = signSession(SECRET, 42);
  assert.deepEqual(verifySession(SECRET, token), { userId: 42 });
});

test("篡改签名/载荷校验失败", () => {
  const token = signSession(SECRET, 42);
  const [userId, expires, sig] = token.split(".");
  // 篡改 userId（签名不对应）
  assert.equal(verifySession(SECRET, `43.${expires}.${sig}`), null);
  // 篡改签名
  assert.equal(verifySession(SECRET, `${userId}.${expires}.${"0".repeat(64)}`), null);
  // 错误密钥
  assert.equal(verifySession("other-secret", token), null);
  // 形状非法
  assert.equal(verifySession(SECRET, "not-a-token"), null);
});

test("过期会话校验失败", () => {
  // 手工构造一个已过期的合法签名 token
  const payload = `1.${Date.now() - 1000}`;
  const sig = createHmac("sha256", SECRET).update(payload).digest("hex");
  assert.equal(verifySession(SECRET, `${payload}.${sig}`), null);
});

test("SESSION_COOKIE 常量：lf_session / 7 天", () => {
  assert.equal(SESSION_COOKIE.name, "lf_session");
  assert.equal(SESSION_COOKIE.maxAge, 7 * 24 * 3600);
});
