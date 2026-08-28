import { NextResponse } from "next/server";
import { saveUpload } from "@/lib/uploads";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/uploads — multipart 上传图片/音频/视频/文档到自有 OSS。
 * 表单字段：file（必选）。
 * 返回 {key, kind, name, size, lastModified, url}（url 为 1 小时签名预览 URL）。
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "请求必须是 multipart/form-data" },
      { status: 400 }
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "缺少文件字段 file" }, { status: 400 });
  }

  try {
    const record = await saveUpload(file, user.id);
    return NextResponse.json(record, { status: 201 });
  } catch (err) {
    console.error("[uploads] 上传失败：", err);
    return NextResponse.json(
      { error: "上传失败，请稍后重试" },
      { status: 400 }
    );
  }
}
