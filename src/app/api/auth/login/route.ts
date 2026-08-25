import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { signSession, verifyPassword, SESSION_COOKIE } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

  const [rows] = await getDb().query(
    "SELECT id, username, nickname, password_hash FROM users WHERE username = ?",
    [username]
  );
  const user = (rows as { id: number; password_hash: string | null }[])[0];
  if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
    return NextResponse.json({ error: "用户名或密码错误" }, { status: 401 });
  }

  const res = NextResponse.json({
    user: { id: user.id, username: (rows as { username: string }[])[0].username },
  });
  res.cookies.set(SESSION_COOKIE.name, signSession(user.id), {
    httpOnly: true,
    sameSite: "lax",
    maxAge: SESSION_COOKIE.maxAge,
    path: "/",
  });
  return res;
}
