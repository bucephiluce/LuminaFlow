import { NextResponse } from "next/server";
import { signUrl, isOwnAssetKey } from "@/lib/oss";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/assets/sign — body {keys: string[]}，批量重签 1 小时预览 URL。
 * 用于历史卡片素材缩略图、「重新编辑」恢复芯片与下载（签名 URL 会过期，需现签）。
 * query `download=1&name=<文件名>`：签名带 `Content-Disposition: attachment`（OSS 预签名响应头），
 * 前端 <a> 点击直连下载——链接导航不走 CORS，bucket 无需配 CORS（fetch/上传直连才需要）。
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
  const params = new URL(request.url).searchParams;
  const download = params.get("download") === "1";
  // 下载文件名：剥路径/特殊字符、限长，与 download 代理同款 sanitize；中文用 filename* 编码
  const rawName = params.get("name") ?? "download";
  const filename = rawName.replace(/[/\\?#%]/g, "_").slice(0, 128) || "download";
  const disposition = download
    ? `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
    : undefined;
  const urls: Record<string, string> = {};
  for (const k of keys) {
    if (isOwnAssetKey(k, user.id)) urls[k] = signUrl(k, 3600, disposition);
  }
  return NextResponse.json({ urls });
}
