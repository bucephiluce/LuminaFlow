import { NextResponse } from "next/server";
import { getQueue } from "@/lib/queue";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** DELETE /api/generations/[id] — 删除任务（限本人）及产物（OSS 对象或历史本地文件） */
export async function DELETE(
  _req: Request,
  ctx: RouteContext<"/api/generations/[id]">
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { id } = await ctx.params;
  const ok = await getQueue().removeTask(id, user.id);
  if (!ok) {
    return NextResponse.json({ error: "任务不存在" }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
