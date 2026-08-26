import { randomBytes } from "crypto";
import type { AssetObject, UploadKind } from "@/lib/types";
import { getOss, signUrl } from "@/lib/oss";

/** 各类型的格式、大小限制与 OSS 目录 */
const RULES: Record<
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

/**
 * 处理一次上传：校验类型/大小 → 直接 put 到自有 OSS。
 * key 规则：assets/<images|videos|audios|docs>/<userId>/<原名>-<yyyymmdd>-<随机8位>.<ext>
 * （按用户隔离目录，多用户场景不会互相覆盖）
 */
export async function saveUpload(file: File, userId: number): Promise<AssetObject> {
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

  // 原名去扩展名后 sanitize：保留中英文/数字/-_.，其余替换为 _，最长 50 字符
  const base = file.name
    .replace(/\.[^.]+$/, "")
    .replace(/[^\w一-龥.-]/g, "_")
    .slice(0, 50) || "file";

  const now = new Date();
  const ymd =
    now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, "0") +
    String(now.getDate()).padStart(2, "0");
  const rand = randomBytes(4).toString("hex"); // 随机 8 位防重名
  const name = `${base}-${ymd}-${rand}.${ext}`;
  const key = `assets/${rule.dir}/${userId}/${name}`;

  const buf = Buffer.from(await file.arrayBuffer());
  await getOss().put(key, buf);

  return {
    key,
    kind,
    name,
    size: file.size,
    lastModified: now.toISOString(),
    url: signUrl(key, 3600), // 1 小时签名预览 URL
  };
}
