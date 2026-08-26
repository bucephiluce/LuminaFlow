import { promises as fs } from "fs";
import path from "path";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getOss, resignAssetUrl } from "@/lib/oss";
import { getCurrentUser } from "@/lib/auth";
import type { Conversation } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VIDEOS_DIR = path.join(process.cwd(), "public", "videos");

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

/** 校验对话归属，返回行或 null */
async function findOwnConversation(id: number, userId: number) {
  const [rows] = await getDb().query(
    "SELECT * FROM conversations WHERE id = ? AND user_id = ?",
    [id, userId]
  );
  return (rows as ConvRow[])[0] ?? null;
}

/** PATCH /api/conversations/[id] — 改标题/封面 {title?, coverUrl?} */
export async function PATCH(
  request: Request,
  ctx: RouteContext<"/api/conversations/[id]">
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const id = Number((await ctx.params).id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "非法的对话 id" }, { status: 400 });
  }
  if (!(await findOwnConversation(id, user.id))) {
    return NextResponse.json({ error: "对话不存在" }, { status: 404 });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }

  const sets: string[] = [];
  const args: unknown[] = [];
  if (typeof body.title === "string" && body.title.trim()) {
    sets.push("title = ?");
    args.push(body.title.trim().slice(0, 255));
  }
  if (typeof body.coverUrl === "string") {
    sets.push("cover_url = ?");
    args.push(body.coverUrl.slice(0, 512));
  }
  if (sets.length === 0) {
    return NextResponse.json({ error: "没有需要更新的字段" }, { status: 400 });
  }
  args.push(id);
  await getDb().query(
    `UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`,
    args
  );
  const row = await findOwnConversation(id, user.id);
  return NextResponse.json({ conversation: rowToConversation(row!) });
}

/** DELETE /api/conversations/[id] — 删除对话、级联删除生成记录，并清理产物（OSS 对象或历史本地文件） */
export async function DELETE(
  _req: Request,
  ctx: RouteContext<"/api/conversations/[id]">
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const id = Number((await ctx.params).id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "非法的对话 id" }, { status: 400 });
  }
  if (!(await findOwnConversation(id, user.id))) {
    return NextResponse.json({ error: "对话不存在" }, { status: 404 });
  }

  const db = getDb();
  // 先取该对话所有产物路径：OSS key 删对象，历史 /videos/ 路径删本地文件（防路径穿越只取文件名）
  const [rows] = await db.query(
    "SELECT video_path FROM generation_records WHERE conversation_id = ? AND video_path IS NOT NULL",
    [id]
  );
  for (const row of rows as { video_path: string }[]) {
    if (row.video_path.startsWith("assets/")) {
      await getOss()
        .delete(row.video_path)
        .catch(() => {});
    } else if (row.video_path.startsWith("/videos/")) {
      await fs
        .unlink(path.join(VIDEOS_DIR, path.basename(row.video_path)))
        .catch(() => {});
    }
  }
  // generation_records 有 ON DELETE CASCADE，随对话一并删除
  await db.query(
    "DELETE FROM conversations WHERE id = ? AND user_id = ?",
    [id, user.id]
  );
  return NextResponse.json({ ok: true });
}
