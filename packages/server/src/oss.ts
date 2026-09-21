// 自有阿里云 OSS 客户端与签名 URL（移植自旧 src/lib/oss.ts，单例改工厂）。
// 无模块级副作用：客户端与签名缓存都由工厂创建，由调用方（API/Worker）持有。

import OSS from "ali-oss";
import type { AppConfig } from "./config";

/** 创建 OSS 客户端（secure 强制 https；timeout 大文件放宽到 120s） */
export function createOssClient(config: AppConfig): OSS {
  const { accessKeyId, accessKeySecret, region, bucket } = config.oss;
  return new OSS({
    region,
    accessKeyId,
    accessKeySecret,
    bucket,
    secure: true, // 强制 https（http 上传易被中间网络 reset）
    timeout: 120_000, // 大文件上传放宽到 120s
  });
}

export type SignUrlFn = (
  key: string,
  expires?: number,
  disposition?: string
) => string;

/**
 * 签名对齐窗口（秒）：绝对过期时间向上对齐到 300s 边界。
 * 同一窗口内任何 API 实例对同一 key 签出的 URL 完全一致（跨实例稳定性），
 * 前端 4s 轮询不会因实例切换/缓存未命中导致 <video>/<img> src 抖动重载（坑 3）。
 */
const ALIGN_WINDOW_S = 300;
/** 余量：URL 剩余有效期不足 5 分钟时不发也不复用，重签进下一个窗口 */
const MIN_MARGIN_S = 5 * 60;

/**
 * 创建 signUrl（默认 1 小时有效；submit 组装 media 时用 6 小时）。
 *
 * 跨实例稳定性的实现依据：
 * ali-oss@6 的 signatureUrl（lib/common/object/signatureUrl.js）内部计算
 *   Expires = utility.timestamp() + (options.expires || 1800)
 * 其中 utility.timestamp() === Math.round(Date.now() / 1000)。
 * 即 Expires 是「调用时刻 epoch 秒 + 相对秒数」。因此我们用同一算法算出当前
 * epoch 秒，把绝对过期时间向上对齐到 300s 窗口边界，再反推相对秒数传给 SDK：
 *   target = ceil((now + expires) / 300) * 300（剩余不足 5 分钟再进一个窗口）
 *   options.expires = target - now
 * SDK 随后算出的 Expires 即 target 本身，与窗口内任何其他实例完全一致。
 *
 * 已知秒级边界误差：我们取 now 与 SDK 内部 Math.round(Date.now()/1000) 之间
 * 若恰好跨过 1 秒边界，Expires 会差 1 秒（URL 不同但均有效）；进程内缓存会
 * 吸收本实例的重复调用，仅影响「跨实例且恰好压秒」的极端情形，可接受。
 *
 * 进程内缓存沿用旧策略：同 key+同参数在临过期前（余量 5 分钟）返回同一 URL。
 */
export function createSignUrl(oss: OSS): SignUrlFn {
  const urlCache = new Map<string, { url: string; expiresAt: number }>();

  return function signUrl(key: string, expires = 3600, disposition?: string) {
    const cacheKey = `${expires}:${disposition ?? ""}:${key}`;
    const nowSec = Math.round(Date.now() / 1000); // 与 SDK 内部同算法
    const hit = urlCache.get(cacheKey);
    if (hit && hit.expiresAt - nowSec > MIN_MARGIN_S) return hit.url;

    // 绝对过期时间向上对齐 300s 窗口；对齐后剩余不足 5 分钟则再进一个窗口
    let expiresAt = Math.ceil((nowSec + expires) / ALIGN_WINDOW_S) * ALIGN_WINDOW_S;
    if (expiresAt - nowSec < MIN_MARGIN_S) expiresAt += ALIGN_WINDOW_S;

    const url = oss.signatureUrl(key, {
      expires: expiresAt - nowSec,
      // 预签名带响应头：OSS 直接以该头响应（如 attachment 触发浏览器保存框）
      ...(disposition ? { response: { "content-disposition": disposition } } : {}),
    });
    urlCache.set(cacheKey, { url, expiresAt });
    // 顺手清扫已过期 entry（随机 key 会缓慢累积；未过期的不动，保持签名稳定性）
    for (const [k, v] of urlCache) {
      if (v.expiresAt <= nowSec) urlCache.delete(k);
    }
    return url;
  };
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

/**
 * 去 query 的 OSS 对象地址（如对话封面 cover_url）在响应层重签；其他路径原样返回。
 * 与旧实现的差异：旧版内部直接调模块级 signUrl，工厂化后改为显式注入 signUrl 函数。
 */
export function resignAssetUrl(
  signUrl: SignUrlFn,
  url: string | null,
  expires = 3600
): string | null {
  if (!url) return url;
  const m = /^https?:\/\/[^/]+\/(assets\/[^\s?#]+)$/.exec(url);
  return m ? signUrl(m[1], expires) : url;
}
