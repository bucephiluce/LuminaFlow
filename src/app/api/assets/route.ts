import { NextResponse } from "next/server";
import type { AssetObject, UploadKind } from "@/lib/types";
import { getOss, signUrl, isOwnAssetKey } from "@/lib/oss";
import { KIND_DIR } from "@/lib/uploads";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KINDS: UploadKind[] = ["image", "video", "audio", "doc"];

/** GET /api/assets?kind=image|video|audio|doc — 列出自有 OSS 中对应类型的素材（新→旧；图片/视频含生成产物） */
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
    // 多用户隔离：只列自己用户目录下的文件；assets/<dir>/ 顶层的历史扁平文件
    // （多用户改造前上传的）用 delimiter 列出，对所有用户可见。
    // 图片/视频额外列出 assets/generated/ 下的生成产物（带 generated 标记）。
    const dir = KIND_DIR[kind];
    const specs: { prefix: string; generated: boolean; flat?: boolean }[] = [
      { prefix: `assets/${dir}/${user.id}/`, generated: false },
      { prefix: `assets/${dir}/`, generated: false, flat: true },
    ];
    if (kind === "image" || kind === "video") {
      specs.push({
        prefix: `assets/generated/${dir}/${user.id}/`,
        generated: true,
      });
    }
    const lists = await Promise.all(
      specs.map(async ({ prefix, generated, flat }) => {
        const result = await getOss().list(
          { prefix, "max-keys": 1000, ...(flat ? { delimiter: "/" } : {}) },
          {}
        );
        return (result.objects ?? [])
          .filter((o) => o.name && !o.name.endsWith("/"))
          .map(
            (o): AssetObject => ({
              key: o.name,
              kind,
              name: o.name.split("/").pop() ?? o.name,
              size: o.size,
              lastModified: o.lastModified,
              url: signUrl(o.name, 3600), // 1 小时签名预览 URL
              ...(generated ? { generated: true } : {}),
            })
          );
      })
    );
    const objects = lists
      .flat()
      .sort((a, b) => b.lastModified.localeCompare(a.lastModified));
    return NextResponse.json({ objects });
  } catch (err) {
    console.error("[assets] 列表失败：", err);
    return NextResponse.json(
      { error: "加载失败，请稍后重试" },
      { status: 500 }
    );
  }
}

/** DELETE /api/assets — body {key}，删除 OSS 对象（嵌套用户目录限本人；历史扁平文件仅 admin） */
export async function DELETE(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }
  // 多用户改造前的扁平遗留文件（assets/<dir>/<file>）对所有用户可见，
  // 但删除权限收紧为仅 admin；嵌套用户目录维持 isOwnAssetKey 归属校验
  const isFlatLegacy =
    typeof body.key === "string" &&
    /^assets\/(?:images|videos|audios|docs)\/[^/]+$/.test(body.key);
  if (isFlatLegacy) {
    if (user.username !== "admin") {
      return NextResponse.json(
        { error: "历史遗留文件仅管理员可删除" },
        { status: 403 }
      );
    }
  } else if (!isOwnAssetKey(body.key, user.id)) {
    return NextResponse.json({ error: "非法的资产 key" }, { status: 400 });
  }
  try {
    await getOss().delete(body.key as string);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[assets] 删除失败：", err);
    return NextResponse.json(
      { error: "操作失败，请稍后重试" },
      { status: 500 }
    );
  }
}
