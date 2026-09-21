// pino 日志工厂。redact 路径统一收口，防密钥/凭证进日志。

import { pino, type Logger, type Level } from "pino";

/** pino redact 路径：认证头、cookie、各类密钥字段（任意嵌套层级） */
export const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "*.password",
  "*.apiKey",
  "*.accessKeySecret",
] as const;

export function createLogger(name: string, level: Level | string = "info"): Logger {
  return pino({
    level,
    base: { service: name },
    redact: { paths: [...LOG_REDACT_PATHS], censor: "[Redacted]" },
  });
}
