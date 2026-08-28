import { readFileSync } from "fs";
import path from "path";

/** 资源配置文件结构（ luminaflow.config.json ） */
export interface AppConfig {
  dashscope: {
    /** 阿里云百炼 API Key（仅服务端使用） */
    apiKey: string;
    /** DashScope 服务地址 */
    baseUrl: string;
  };
  /** LaoZhang 聚合 API（gpt-image-2-vip 图片生成，仅服务端使用） */
  laozhang: {
    apiKey: string;
    baseUrl: string;
  };
  oss: {
    accessKeyId: string;
    accessKeySecret: string;
    region: string;
    bucket: string;
  };
  mysql: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
  };
  /** 会话 HMAC 签名密钥（随机 32 位 hex） */
  sessionSecret: string;
  /** 视频生成任务并发上限 */
  maxConcurrency: number;
  /** 图片生成任务并发上限（image 池与 video 池独立） */
  imageMaxConcurrency: number;
  /** 是否开放注册接口（默认关，防批量刷库；UI 本就不暴露入口） */
  openRegister?: boolean;
}

const globalKey = "__lumina_flow_config__";
const g = globalThis as unknown as Record<string, AppConfig | undefined>;

/** 配置文件路径：环境变量 LUMINAFLOW_CONFIG 可覆盖，默认项目根 luminaflow.config.json */
function configPath(): string {
  return (
    process.env.LUMINAFLOW_CONFIG ??
    path.join(process.cwd(), "luminaflow.config.json")
  );
}

/**
 * 读取并缓存资源配置（fs 同步读取，globalThis 缓存防重复 IO）。
 * 文件缺失或 JSON 损坏时抛出清晰错误。仅服务端可用（middleware/客户端勿引）。
 */
export function getConfig(): AppConfig {
  if (g[globalKey]) return g[globalKey]!;
  const file = configPath();
  let raw: string;
  try {
    raw = readFileSync(file, "utf-8");
  } catch {
    throw new Error(
      `配置文件不存在：${file}\n请从模板复制：cp luminaflow.config.example.json luminaflow.config.json，并填写真实配置`
    );
  }
  let parsed: AppConfig;
  try {
    parsed = JSON.parse(raw) as AppConfig;
  } catch (err) {
    throw new Error(
      `配置文件 JSON 解析失败：${file}（${err instanceof Error ? err.message : String(err)}）`
    );
  }
  g[globalKey] = parsed;
  return parsed;
}
