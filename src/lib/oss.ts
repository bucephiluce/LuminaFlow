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
  });
  return client;
}

/** 生成签名 URL（默认 1 小时有效；submit 组装 media 时用 6 小时） */
export function signUrl(key: string, expires = 3600): string {
  return getOss().signatureUrl(key, { expires });
}

/** 校验 key 是否属于素材空间，防越权访问/删除任意对象（文件名可含中文等 Unicode 字符） */
export function isAssetKey(key: unknown): key is string {
  return typeof key === "string" && /^assets\/[^\s?#]+$/.test(key);
}
