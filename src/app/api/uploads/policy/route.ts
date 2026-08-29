import { NextResponse } from "next/server";
import { createHmac } from "crypto";
import { getCurrentUser } from "@/lib/auth";
import { getConfig } from "@/lib/config";
import { RULES, buildUploadKey } from "@/lib/uploads";
import type { UploadKind } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/uploads/policy?kind=image|audio|video|doc[&name=文件名]
 * 签发 OSS PostObject 直传凭证（5 分钟有效），浏览器拿凭证后 multipart POST 直传 OSS，
 * 文件流量不过服务器（替代旧 fetch → 服务端 Buffer 整读 → oss.put 的链路）。
 * ali-oss Node SDK 没有干净的 postPolicy API，这里用 node:crypto 手写签名。
 * 返回 {host, OSSAccessKeyId, policy, signature, prefix, key, kind, maxMB}；
 * host 必须用公网 endpoint——配置里的 region 可能是内网地址（-internal 后缀），派生时去掉。
 */
export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const kind = searchParams.get("kind") as UploadKind | null;
  if (!kind || !(kind in RULES)) {
    return NextResponse.json(
      { error: "非法的素材类型 kind（image/audio/video/doc）" },
      { status: 400 }
    );
  }
  const rule = RULES[kind];
  const { accessKeyId, accessKeySecret, region, bucket } = getConfig().oss;
  if (!accessKeyId || !accessKeySecret || !region || !bucket) {
    console.error("[uploads/policy] 配置缺失：oss.accessKeyId / accessKeySecret / region / bucket");
    return NextResponse.json({ error: "操作失败，请稍后重试" }, { status: 500 });
  }

  const prefix = `assets/${rule.dir}/${user.id}/`;
  // 建议完整 key（浏览器直传的 key 字段，须落在 prefix 内）；文件名缺省/非法时兜底默认名
  const rawName = searchParams.get("name") ?? "";
  const built =
    buildUploadKey(rawName, kind, user.id) ??
    buildUploadKey(`file.${rule.exts[0]}`, kind, user.id)!;

  const policyDoc = {
    expiration: new Date(Date.now() + 5 * 60 * 1000).toISOString(), // 5 分钟后过期
    conditions: [
      { bucket },
      ["content-length-range", 1, rule.maxMB * 1024 * 1024], // 大小硬兜底
      ["starts-with", "$key", prefix], // 只能直传到本人目录
    ],
  };
  const policy = Buffer.from(JSON.stringify(policyDoc)).toString("base64");
  const signature = createHmac("sha1", accessKeySecret)
    .update(policy)
    .digest("base64");

  return NextResponse.json({
    // 内网 endpoint（-internal 后缀）对浏览器不可达，直传必须公网
    host: `https://${bucket}.${region.replace(/-internal$/, "")}.aliyuncs.com`,
    OSSAccessKeyId: accessKeyId,
    policy,
    signature,
    prefix,
    key: built.key,
    kind,
    maxMB: rule.maxMB,
  });
}
