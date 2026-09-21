// 上传素材规则与 OSS PostObject 直传凭证（移植自旧 src/lib/uploads.ts
// 与 src/app/api/uploads/policy/route.ts；getOss/signUrl 改显式注入）。

import { createHmac, randomBytes } from "node:crypto";
import type { AssetObject, UploadKind } from "@luminaflow/contracts";
import type OSS from "ali-oss";
import type { AppConfig } from "./config";
import type { SignUrlFn } from "./oss";

/** 各类型的格式、大小限制与 OSS 目录（policy 直传与 saveUpload 共用） */
export const RULES: Record<
  UploadKind,
  { exts: string[]; maxMB: number; dir: string }
> = {
  image: { exts: ["jpg", "jpeg", "png", "bmp", "webp"], maxMB: 20, dir: "images" },
  audio: { exts: ["wav", "mp3"], maxMB: 15, dir: "audios" },
  video: { exts: ["mp4", "mov"], maxMB: 100, dir: "videos" },
  doc: {
    exts: [
      "docx", "doc", "xlsx", "xls", "pptx", "ppt",
      "pdf", "txt", "key", "pages", "numbers", "md",
    ],
    maxMB: 100,
    dir: "docs",
  },
};

export const KIND_DIR: Record<UploadKind, string> = Object.fromEntries(
  Object.entries(RULES).map(([k, r]) => [k, r.dir])
) as Record<UploadKind, string>;

export function detectKind(ext: string): UploadKind | null {
  for (const [kind, rule] of Object.entries(RULES)) {
    if (rule.exts.includes(ext)) return kind as UploadKind;
  }
  return null;
}

/** 原名去扩展名后 sanitize：保留中英文/数字/-_.，其余替换为 _，最长 50 字符 */
export function sanitizeBaseName(name: string): string {
  return (
    name.replace(/\.[^.]+$/, "").replace(/[^\w一-龥.-]/g, "_").slice(0, 50) ||
    "file"
  );
}

/**
 * 生成上传 key（assets/<dir>/<userId>/<原名>-<yyyymmdd>-<随机8位>.<ext>），
 * 供 PostObject 直传（服务端给建议 key）与 saveUpload 共用；
 * 扩展名不在该类型白名单时返回 null。
 */
export function buildUploadKey(
  fileName: string,
  kind: UploadKind,
  userId: number
): { key: string; name: string } | null {
  const ext = (fileName.split(".").pop() ?? "").toLowerCase();
  if (!RULES[kind].exts.includes(ext)) return null;
  const base = sanitizeBaseName(fileName);
  const now = new Date();
  const ymd =
    now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, "0") +
    String(now.getDate()).padStart(2, "0");
  const rand = randomBytes(4).toString("hex"); // 随机 8 位防重名
  const name = `${base}-${ymd}-${rand}.${ext}`;
  return { key: `assets/${RULES[kind].dir}/${userId}/${name}`, name };
}

/**
 * 处理一次上传：校验类型/大小 → 直接 put 到自有 OSS。
 * （浏览器直连 OSS 的 PostObject 方案见 createUploadPolicy，
 * 本函数仅保留作回退路径。）
 */
export async function saveUpload(
  oss: OSS,
  signUrl: SignUrlFn,
  file: File,
  userId: number
): Promise<AssetObject> {
  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  const kind = detectKind(ext);
  if (!kind) {
    throw new Error(
      `不支持的文件类型 .${ext}（图片：jpg/png/bmp/webp；音频：wav/mp3；视频：mp4/mov；文档：docx/doc/xlsx/xls/pptx/ppt/pdf/txt/key/pages/numbers/md）`
    );
  }
  const rule = RULES[kind];
  if (file.size > rule.maxMB * 1024 * 1024) {
    throw new Error(`文件超过大小限制（${kind} 最大 ${rule.maxMB}MB）`);
  }

  const built = buildUploadKey(file.name, kind, userId);
  if (!built) {
    // 理论上 detectKind 已拦截，防御性兜底
    throw new Error(`不支持的文件类型 .${ext}`);
  }
  const { key, name } = built;

  const buf = Buffer.from(await file.arrayBuffer());
  await oss.put(key, buf);

  return {
    key,
    kind,
    name,
    size: file.size,
    lastModified: new Date().toISOString(),
    url: signUrl(key, 3600), // 1 小时签名预览 URL
  };
}

export interface UploadPolicyResult {
  host: string;
  OSSAccessKeyId: string;
  policy: string;
  signature: string;
  prefix: string;
  key: string;
  kind: UploadKind;
  maxMB: number;
}

/**
 * 签发 OSS PostObject 直传凭证（5 分钟有效），浏览器拿凭证后 multipart POST 直传 OSS，
 * 文件流量不过服务器。ali-oss Node SDK 没有干净的 postPolicy API，这里用 node:crypto
 * 手写签名（base64(policy JSON) + HMAC-SHA1(accessKeySecret)，不是 SDK 的签名）。
 * host 必须用公网 endpoint——配置里的 region 可能是内网地址（-internal 后缀），派生时去掉。
 */
export function createUploadPolicy(
  config: AppConfig,
  input: { kind: UploadKind; name?: string; userId: number }
): UploadPolicyResult {
  const { kind, userId } = input;
  const rule = RULES[kind];
  const { accessKeyId, accessKeySecret, region, bucket } = config.oss;

  const prefix = `assets/${rule.dir}/${userId}/`;
  // 建议完整 key（浏览器直传的 key 字段，须落在 prefix 内）；文件名缺省/非法时兜底默认名
  const built =
    buildUploadKey(input.name ?? "", kind, userId) ??
    buildUploadKey(`file.${rule.exts[0]}`, kind, userId)!;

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

  return {
    // 内网 endpoint（-internal 后缀）对浏览器不可达，直传必须公网
    host: `https://${bucket}.${region.replace(/-internal$/, "")}.aliyuncs.com`,
    OSSAccessKeyId: accessKeyId,
    policy,
    signature,
    prefix,
    key: built.key,
    kind,
    maxMB: rule.maxMB,
  };
}
