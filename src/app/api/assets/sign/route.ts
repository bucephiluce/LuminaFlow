import { NextResponse } from "next/server";
import { signUrl, isOwnAssetKey } from "@/lib/oss";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/assets/sign — body {keys: string[]}，批量重签 1 小时预览 URL。
 * 用于历史卡片素材缩略图与「重新编辑」恢复芯片（签名 URL 会过期，需现签）。
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }
  const keys = Array.isArray(body.keys) ? body.keys : [];
  const urls: Record<string, string> = {};
  for (const k of keys) {
    if (isOwnAssetKey(k, user.id)) urls[k] = signUrl(k, 3600);
  }
  return NextResponse.json({ urls });
}
