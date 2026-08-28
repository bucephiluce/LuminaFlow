import { NextResponse } from "next/server";
import { getQueue } from "@/lib/queue";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** DELETE /api/generations/[id] — 删除任务（限本人、限终态）及产物 OSS 对象；生成中（queued/running）拒绝 */
export async function DELETE(
  _req: Request,
  ctx: RouteContext<"/api/generations/[id]">
) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { id } = await ctx.params;
  const result = await getQueue().removeTask(id, user.id);
  if (result === "not_found") {
    return NextResponse.json({ error: "任务不存在" }, { status: 404 });
  }
  if (result === "active") {
    return NextResponse.json(
      { error: "生成中，完成后才能删除" },
      { status: 400 }
    );
  }
  return NextResponse.json({ ok: true });
}
