// 密码哈希与会话签发（移植自旧 src/lib/auth.ts）。
// 差异：去掉 next/headers 依赖，cookie 解析留给调用方；
// 会话密钥由参数显式传入（不再读全局配置）。

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { SessionUser } from "@luminaflow/contracts";
import type { DbPool } from "./db";

export type { SessionUser };

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天

export const SESSION_COOKIE = {
  name: "lf_session",
  maxAge: SESSION_TTL_MS / 1000,
} as const;

/** scrypt 密码哈希，存 salt:hash（hex） */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const computed = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

function hmac(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

/** 签发会话：userId.expires.hmacSHA256 */
export function signSession(secret: string, userId: number): string {
  const payload = `${userId}.${Date.now() + SESSION_TTL_MS}`;
  return `${payload}.${hmac(secret, payload)}`;
}

/** 校验会话，返回 userId；无效/过期返回 null */
export function verifySession(
  secret: string,
  token: string
): { userId: number } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [userId, expires, sig] = parts;
  const payload = `${userId}.${expires}`;
  const expected = Buffer.from(hmac(secret, payload), "hex");
  const actual = Buffer.from(sig, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  if (Number(expires) < Date.now()) return null;
  const id = Number(userId);
  return Number.isInteger(id) && id > 0 ? { userId: id } : null;
}

/** 按 id 取用户（cookie 解析与会话校验由调用方完成） */
export async function getUserById(
  db: DbPool,
  userId: number
): Promise<SessionUser | null> {
  const [rows] = await db.query(
    "SELECT id, username, nickname, avatar_url AS avatarUrl FROM users WHERE id = ?",
    [userId]
  );
  const list = rows as SessionUser[];
  return list[0] ?? null;
}
