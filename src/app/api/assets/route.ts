import { NextResponse } from "next/server";
import type { AssetObject, UploadKind } from "@/lib/types";
import { getOss, signUrl, isAssetKey } from "@/lib/oss";
import { KIND_DIR } from "@/lib/uploads";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KINDS: UploadKind[] = ["image", "video", "audio", "doc"];

/** GET /api/assets?kind=image|video|audio|doc — 列出自有 OSS 中对应类型的素材（新→旧） */
export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const kind = new URL(request.url).searchParams.get("kind") as UploadKind;
  if (!KINDS.includes(kind)) {
    return NextResponse.json(
      { error: "kind 必须是 image|video|audio|doc" },
      { status: 400 }
    );
  }
  try {
    const result = await getOss().list(
      {
        prefix: `assets/${KIND_DIR[kind]}/`,
        "max-keys": 1000,
      },
      {}
    );
    const objects: AssetObject[] = (result.objects ?? [])
      .filter((o) => o.name && !o.name.endsWith("/"))
      .map((o) => ({
        key: o.name,
        kind,
        name: o.name.split("/").pop() ?? o.name,
        size: o.size,
        lastModified: o.lastModified,
        url: signUrl(o.name, 3600), // 1 小时签名预览 URL
      }))
      .sort((a, b) => b.lastModified.localeCompare(a.lastModified));
    return NextResponse.json({ objects });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

/** DELETE /api/assets — body {key}，删除 OSS 对象（仅限 assets/ 前缀） */
export async function DELETE(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }
  if (!isAssetKey(body.key)) {
    return NextResponse.json({ error: "非法的资产 key" }, { status: 400 });
  }
  try {
    await getOss().delete(body.key);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
