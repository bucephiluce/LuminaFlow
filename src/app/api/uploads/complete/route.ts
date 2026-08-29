import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { isAssetKey, isOwnAssetKey, signUrl } from "@/lib/oss";
import { KIND_DIR, detectKind } from "@/lib/uploads";
import type { AssetObject } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/uploads/complete — 浏览器 PostObject 直传 OSS 成功后登记资产。
 * body：{key, size, lastModified?}。
 * 校验：登录 + key 归本人素材目录（assets/<dir>/<userId>/，历史扁平文件不允许登记）
 * + 扩展名过 detectKind 且与目录一致。不做 oss.put（文件已由浏览器直传）。
 * 返回 {key, kind, name, size, lastModified, url}（url 为 1 小时签名预览 URL）。
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });

  let body: { key?: unknown; size?: unknown; lastModified?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求必须是 JSON" }, { status: 400 });
  }

  const { key, size, lastModified } = body;
  if (typeof key !== "string" || !isAssetKey(key) || !isOwnAssetKey(key, user.id)) {
    return NextResponse.json(
      { error: "只能登记本人素材目录下的上传结果" },
      { status: 400 }
    );
  }

  const ext = key.split(".").pop()!.toLowerCase();
  const kind = detectKind(ext);
  // key 必须是本人素材目录 assets/<dir>/<userId>/ 且目录与类型一致
  // （历史扁平文件 isOwnAssetKey 也放行，但直传登记不接受）
  if (!kind || !key.startsWith(`assets/${KIND_DIR[kind]}/${user.id}/`)) {
    return NextResponse.json(
      { error: "只能登记本人素材目录下的上传结果" },
      { status: 400 }
    );
  }

  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
    return NextResponse.json({ error: "缺少合法的 size" }, { status: 400 });
  }

  const record: AssetObject = {
    key,
    kind,
    name: key.split("/").pop() ?? key,
    size,
    lastModified:
      typeof lastModified === "string" && lastModified
        ? lastModified
        : new Date().toISOString(),
    url: signUrl(key, 3600), // 1 小时签名预览 URL（坑 3：一律走 signUrl 缓存）
  };
  return NextResponse.json(record, { status: 201 });
}
