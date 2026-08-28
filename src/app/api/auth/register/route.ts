import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { hashPassword } from "@/lib/auth";
import { getConfig } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/auth/register — {username, password, nickname?}
 * 预留接口（UI 不暴露入口）：创建用户并返回 id。
 * 默认关闭（luminaflow.config.json openRegister=false），防无防护批量刷库。
 */
export async function POST(request: Request) {
  if (!getConfig().openRegister) {
    return NextResponse.json({ error: "不存在" }, { status: 404 });
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const nickname =
    typeof body.nickname === "string" ? body.nickname.trim() : "";

  if (!/^\w{2,32}$/.test(username)) {
    return NextResponse.json(
      { error: "用户名需为 2-32 位字母/数字/下划线" },
      { status: 400 }
    );
  }
  if (password.length < 6 || password.length > 64) {
    return NextResponse.json(
      { error: "密码需为 6-64 位" },
      { status: 400 }
    );
  }

  const db = getDb();
  const [exist] = await db.query("SELECT id FROM users WHERE username = ?", [
    username,
  ]);
  if ((exist as unknown[]).length > 0) {
    return NextResponse.json({ error: "用户名已被占用" }, { status: 409 });
  }

  const [r] = await db.query(
    "INSERT INTO users (username, password_hash, nickname) VALUES (?, ?, ?)",
    [username, hashPassword(password), nickname]
  );
  const userId = (r as { insertId: number }).insertId;

  // 顺手为新用户建一个「默认创作」对话，与迁移脚本行为一致
  await db.query("INSERT INTO conversations (user_id, title) VALUES (?, ?)", [
    userId,
    "默认创作",
  ]);

  return NextResponse.json({ id: userId, username }, { status: 201 });
}
