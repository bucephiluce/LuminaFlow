import { NextResponse } from "next/server";
import { getQueue } from "@/lib/queue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** DELETE /api/generations/[id] — 删除任务及本地视频文件 */
export async function DELETE(
  _req: Request,
  ctx: RouteContext<"/api/generations/[id]">
) {
  const { id } = await ctx.params;
  const ok = await getQueue().removeTask(id);
  if (!ok) {
    return NextResponse.json({ error: "任务不存在" }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
