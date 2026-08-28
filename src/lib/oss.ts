import OSS from "ali-oss";
import { getConfig } from "@/lib/config";

/**
 * 自有阿里云 OSS 客户端单例（素材存储）。
 * 凭据从 luminaflow.config.json 读取，只允许服务端使用。
 */
let client: OSS | null = null;

export function getOss(): OSS {
  if (client) return client;
  const { accessKeyId, accessKeySecret, region, bucket } = getConfig().oss;
  if (!accessKeyId || !accessKeySecret || !region || !bucket) {
    throw new Error(
      "配置缺失：oss.accessKeyId / accessKeySecret / region / bucket（luminaflow.config.json）"
    );
  }
  client = new OSS({
    region,
    accessKeyId,
    accessKeySecret,
    bucket,
    secure: true, // 强制 https（http 上传易被中间网络 reset）
    timeout: 120_000, // 大文件上传放宽到 120s
  });
  return client;
}

/**
 * 生成签名 URL（默认 1 小时有效；submit 组装 media 时用 6 小时）。
 * 带缓存：同一 key 在临近过期前（余量 5 分钟）反复调用返回同一个 URL，
 * 避免前端轮询时 <video>/<img> 的 src 每次都变导致媒体反复重新加载。
 */
const urlCache = new Map<string, { url: string; expiresAt: number }>();

/**
 * 生成签名 URL（默认 1 小时；submit 组装 media 时用 6 小时）。
 * 带缓存：同一 key+同一参数在临近过期前（余量 5 分钟）反复调用返回同一个 URL，
 * 避免前端轮询时 <video>/<img> 的 src 每次都变导致媒体反复重新加载（坑 3）。
 * disposition 参与缓存键：同 key 的附件签名与普通签名是两个独立缓存条目。
 */
export function signUrl(
  key: string,
  expires = 3600,
  disposition?: string
): string {
  const cacheKey = `${expires}:${disposition ?? ""}:${key}`;
  const now = Date.now();
  const hit = urlCache.get(cacheKey);
  if (hit && hit.expiresAt - now > 5 * 60 * 1000) return hit.url;
  const url = getOss().signatureUrl(key, {
    expires,
    // 预签名带响应头：OSS 直接以该头响应（如 attachment 触发浏览器保存框）
    ...(disposition ? { response: { "content-disposition": disposition } } : {}),
  });
  urlCache.set(cacheKey, { url, expiresAt: now + expires * 1000 });
  // 顺手清扫已过期 entry（随机 key 会缓慢累积；未过期的不动，保持签名稳定性）
  for (const [k, v] of urlCache) {
    if (v.expiresAt <= now) urlCache.delete(k);
  }
  return url;
}

/** 校验 key 是否属于素材空间，防越权访问/删除任意对象（文件名可含中文等 Unicode 字符；拒绝 .. 防路径穿越） */
export function isAssetKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    !key.includes("..") &&
    /^assets\/[^\s?#]+$/.test(key)
  );
}

/**
 * 校验 key 是否归该用户所有（多用户隔离）：
 * 自己用户目录下的文件（assets/<dir>/<userId>/ 或 assets/generated/<dir>/<userId>/），
 * 或多用户改造前的历史扁平文件（assets/<dir>/<file>，对所有用户可见）。
 */
export function isOwnAssetKey(key: unknown, userId: number): key is string {
  if (!isAssetKey(key)) return false;
  const m = key.match(/^assets\/(?:generated\/)?(?:images|videos|audios|docs)\/(\d+)\//);
  if (m) return m[1] === String(userId);
  return /^assets\/(?:images|videos|audios|docs)\/[^/]+$/.test(key);
}

/** 去 query 的 OSS 对象地址（如对话封面 cover_url）在响应层重签；其他路径原样返回 */
export function resignAssetUrl(url: string | null, expires = 3600): string | null {
  if (!url) return url;
  const m = /^https?:\/\/[^/]+\/(assets\/[^\s?#]+)$/.exec(url);
  return m ? signUrl(m[1], expires) : url;
}
