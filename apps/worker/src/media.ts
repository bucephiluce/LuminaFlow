// 生成产物转存：移植旧 queue.ts 的 saveVideo / saveImage。
// 与旧实现的差异：saveVideo 不再内层重试——video.transfer 作业本身有 BullMQ
// attempts:3 + 2s/4s 指数退避（重试语义上移到队列层）；saveImage 保留内层
// 2s/4s 重试 3 次，因为它跑在 provider 的 onImageReady 回调里，回调路径没有
// 队列重试覆盖（与旧实现一致）。

import { randomBytes } from "node:crypto";
import { sleep } from "./common";

/** 生成产物在 OSS 的目录（video → assets/generated/videos，image → assets/generated/images） */
function generatedDir(type: "video" | "image"): string {
  return `assets/generated/${type === "video" ? "videos" : "images"}`;
}

/** 按文件头识别真实格式，不能把 GIF/SVG 等产物一律命名成 PNG */
function imageExtensionOf(buf: Buffer): "png" | "jpg" | "webp" | "gif" | "svg" {
  if (buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "webp";
  }
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") return "gif";
  if (buf.subarray(0, 2048).toString("utf8").toLowerCase().includes("<svg")) return "svg";
  throw new Error("无法识别的图片格式");
}

export interface ObjectStore {
  put(key: string, buf: Buffer): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}

export interface MediaStore {
  /** 下载远端视频并上传 OSS：assets/generated/videos/<userId>/<rand32>.mp4（单次尝试，重试由队列承担） */
  saveVideo(userId: number, url: string): Promise<string>;
  /** 图片 base64 解码上传 OSS，按文件头保存 png/jpg/webp/gif/svg（内层 2s/4s 重试 3 次） */
  saveImage(userId: number, b64: string): Promise<string>;
}

export function createMediaStore(
  oss: ObjectStore,
  fetchImpl: typeof fetch = fetch,
  sleepFn: (ms: number) => Promise<void> = sleep
): MediaStore {
  return {
    async saveVideo(userId, url) {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        await res.text().catch(() => ""); // 消费响应体，undici 连接归还池
        throw new Error(`HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const rand = randomBytes(16).toString("hex"); // 32 位随机码，防遍历
      const key = `${generatedDir("video")}/${userId}/${rand}.mp4`;
      await oss.put(key, buf);
      return key;
    },

    async saveImage(userId, b64) {
      // b64 可能带 data:image/png;base64, 前缀（解码前去除），并补齐 = padding
      let raw = b64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
      raw = raw.replace(/\s/g, "");
      const pad = raw.length % 4;
      if (pad) raw += "=".repeat(4 - pad);
      const buf = Buffer.from(raw, "base64");
      if (buf.length === 0) throw new Error("图片 base64 解码为空");
      const rand = randomBytes(16).toString("hex"); // 32 位随机码
      const key = `${generatedDir("image")}/${userId}/${rand}.${imageExtensionOf(buf)}`;
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await oss.put(key, buf);
          return key;
        } catch (err) {
          lastErr = err;
          if (attempt < 3) await sleepFn(attempt * 2000); // 2s / 4s 退避
        }
      }
      throw lastErr;
    },
  };
}
