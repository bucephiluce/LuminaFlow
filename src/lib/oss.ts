import OSS from "ali-oss";

/**
 * 自有阿里云 OSS 客户端单例（素材存储）。
 * 凭据仅从环境变量读取，只允许服务端使用。
 */
let client: OSS | null = null;

export function getOss(): OSS {
  if (client) return client;
  const { OSS_ACCESS_KEY_ID, OSS_ACCESS_KEY_SECRET, OSS_REGION, OSS_BUCKET } =
    process.env;
  if (
    !OSS_ACCESS_KEY_ID ||
    !OSS_ACCESS_KEY_SECRET ||
    !OSS_REGION ||
    !OSS_BUCKET
  ) {
    throw new Error(
      "缺少 OSS 环境变量（OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET / OSS_REGION / OSS_BUCKET）"
    );
  }
  client = new OSS({
    region: OSS_REGION,
    accessKeyId: OSS_ACCESS_KEY_ID,
    accessKeySecret: OSS_ACCESS_KEY_SECRET,
    bucket: OSS_BUCKET,
  });
  return client;
}

/** 生成签名 URL（默认 1 小时有效；submit 组装 media 时用 6 小时） */
export function signUrl(key: string, expires = 3600): string {
  return getOss().signatureUrl(key, { expires });
}

/** 校验 key 是否属于素材空间，防越权访问/删除任意对象 */
export function isAssetKey(key: unknown): key is string {
  return typeof key === "string" && /^assets\/[\w./-]+$/.test(key);
}
