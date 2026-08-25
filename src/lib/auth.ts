import {
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "crypto";
import { cookies } from "next/headers";
import { getDb } from "@/lib/db";
import { getConfig } from "@/lib/config";

const COOKIE_NAME = "lf_session";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天

export interface SessionUser {
  id: number;
  username: string;
  nickname: string;
  avatarUrl: string | null;
}

function getSecret(): string {
  const s = getConfig().sessionSecret;
  if (!s) throw new Error("配置缺失：sessionSecret（luminaflow.config.json）");
  return s;
}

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

function hmac(payload: string): string {
  return createHmac("sha256", getSecret()).update(payload).digest("hex");
}

/** 签发会话：userId.expires.hmacSHA256 */
export function signSession(userId: number): string {
  const payload = `${userId}.${Date.now() + SESSION_TTL_MS}`;
  return `${payload}.${hmac(payload)}`;
}

/** 校验会话，返回 userId；无效/过期返回 null */
export function verifySession(token: string): { userId: number } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [userId, expires, sig] = parts;
  const payload = `${userId}.${expires}`;
  const expected = Buffer.from(hmac(payload), "hex");
  const actual = Buffer.from(sig, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  if (Number(expires) < Date.now()) return null;
  const id = Number(userId);
  return Number.isInteger(id) && id > 0 ? { userId: id } : null;
}

export const SESSION_COOKIE = {
  name: COOKIE_NAME,
  maxAge: SESSION_TTL_MS / 1000,
} as const;

/** 从请求 cookie 解析当前用户（服务端路由用；未登录返回 null） */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const store = await cookies();
  const token = store.get(COOKIE_NAME)?.value;
  const sess = token ? verifySession(token) : null;
  if (!sess) return null;
  const [rows] = await getDb().query(
    "SELECT id, username, nickname, avatar_url AS avatarUrl FROM users WHERE id = ?",
    [sess.userId]
  );
  const list = rows as SessionUser[];
  return list[0] ?? null;
}
