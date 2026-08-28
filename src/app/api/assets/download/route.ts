import { NextResponse } from "next/server";
import { Readable } from "stream";
import { getOss, isOwnAssetKey } from "@/lib/oss";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/assets/download?key=&name= — 服务端代理下载（流式转发，不整读内存）。
 * 背景：bucket 未配 CORS，浏览器 fetch 签名 URL 被拦；<a download> 对跨域 URL 也失效，
 * 所以下载必须走同源代理。归属校验与 /api/assets/sign 一致（isOwnAssetKey，限本人资产）。
 */
export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const url = new URL(request.url);
  const key = url.searchParams.get("key");
  if (!isOwnAssetKey(key, user.id)) {
    return NextResponse.json({ error: "非法的资产 key" }, { status: 400 });
  }
  // 下载文件名：query name 优先（剥掉路径/特殊字符），否则取 key 最后一段
  const raw = url.searchParams.get("name") ?? key.split("/").pop()!;
  const filename = raw.replace(/[/\\?#%]/g, "_").slice(0, 128) || "download";
  try {
    const result = await getOss().getStream(key);
    const resHeaders = result.res.headers as Record<string, string | undefined>;
    const headers: Record<string, string> = {
      "Content-Type": resHeaders["content-type"] ?? "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
    };
    const len = resHeaders["content-length"];
    if (len) headers["Content-Length"] = String(len);
    // Node Readable → Web ReadableStream，边下边转，大文件不占内存
    const stream = Readable.toWeb(result.stream) as ReadableStream;
    return new NextResponse(stream, { headers });
  } catch (err) {
    console.error("[assets/download] 下载失败：", err);
    return NextResponse.json(
      { error: "下载失败，请稍后重试" },
      { status: 404 }
    );
  }
}
