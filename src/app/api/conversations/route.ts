import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { resignAssetUrl } from "@/lib/oss";
import { getCurrentUser } from "@/lib/auth";
import type { Conversation } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ConvRow {
  id: number;
  title: string;
  cover_url: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function rowToConversation(row: ConvRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    coverUrl: resignAssetUrl(row.cover_url), // OSS 封面去 query 存储，响应层重签
    createdAt: new Date(row.created_at).getTime(),
    updatedAt: new Date(row.updated_at).getTime(),
  };
}

/** GET /api/conversations — 当前用户的对话（updated_at 倒序） */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const [rows] = await getDb().query(
    "SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 100",
    [user.id]
  );
  return NextResponse.json({
    conversations: (rows as ConvRow[]).map(rowToConversation),
  });
}

/** POST /api/conversations — 新建对话，返回记录 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  let title = "新对话";
  try {
    const body = (await request.json()) as Record<string, unknown>;
    if (typeof body.title === "string" && body.title.trim()) {
      title = body.title.trim().slice(0, 255);
    }
  } catch {
    // 空 body 也可以，用默认标题
  }
  const [r] = await getDb().query(
    "INSERT INTO conversations (user_id, title) VALUES (?, ?)",
    [user.id, title]
  );
  const id = (r as { insertId: number }).insertId;
  const [rows] = await getDb().query("SELECT * FROM conversations WHERE id = ?", [
    id,
  ]);
  return NextResponse.json(
    { conversation: rowToConversation((rows as ConvRow[])[0]) },
    { status: 201 }
  );
}
