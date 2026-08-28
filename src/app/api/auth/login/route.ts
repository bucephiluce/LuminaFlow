import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { signSession, verifyPassword, SESSION_COOKIE } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 登录限流：IP+username 连续 5 次失败锁定 15 分钟（globalThis 缓存，顺手清过期 entry 防无界增长） */
const FAIL_THRESHOLD = 5;
const LOCK_MS = 15 * 60_000;

interface LoginFail {
  count: number;
  lastAt: number;
  lockedUntil?: number;
}

const globalKey = "__lumina_flow_login_fail__";
const g = globalThis as unknown as Record<
  string,
  Map<string, LoginFail> | undefined
>;
if (!g[globalKey]) g[globalKey] = new Map();
const failMap = g[globalKey]!;

function clientIp(request: Request): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown"
  );
}

function sweepExpired(now: number) {
  if (failMap.size < 100) return; // 量小不清，控制遍历成本
  for (const [k, v] of failMap) {
    const expiry = Math.max(v.lastAt, v.lockedUntil ?? 0) + LOCK_MS;
    if (expiry <= now) failMap.delete(k);
  }
}

/** POST /api/auth/login — {username, password}，成功种 httpOnly 会话 cookie */
export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!username || !password) {
    return NextResponse.json({ error: "请输入用户名和密码" }, { status: 400 });
  }

  // 限流检查：锁定期内（无论密码对错）一律拒绝
  const now = Date.now();
  sweepExpired(now);
  const failKey = `${clientIp(request)}:${username}`;
  const entry = failMap.get(failKey);
  if (entry?.lockedUntil && entry.lockedUntil > now) {
    const minutes = Math.ceil((entry.lockedUntil - now) / 60_000);
    return NextResponse.json(
      { error: `失败次数过多，已锁定，请 ${minutes} 分钟后再试` },
      { status: 429 }
    );
  }

  const [rows] = await getDb().query(
    "SELECT id, username, nickname, password_hash FROM users WHERE username = ?",
    [username]
  );
  const user = (rows as { id: number; password_hash: string | null }[])[0];
  if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
    // 失败计数（文案不区分用户不存在/密码错）
    const e = failMap.get(failKey) ?? { count: 0, lastAt: 0 };
    e.count++;
    e.lastAt = now;
    if (e.count >= FAIL_THRESHOLD) {
      e.lockedUntil = now + LOCK_MS;
      e.count = 0;
    }
    failMap.set(failKey, e);
    return NextResponse.json({ error: "用户名或密码错误" }, { status: 401 });
  }

  failMap.delete(failKey); // 登录成功清除失败记录
  const res = NextResponse.json({
    user: { id: user.id, username: (rows as { username: string }[])[0].username },
  });
  res.cookies.set(SESSION_COOKIE.name, signSession(user.id), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production", // 生产仅 https 下发
    maxAge: SESSION_COOKIE.maxAge,
    path: "/",
  });
  return res;
}
