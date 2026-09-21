// 业务错误 helper：带 statusCode 的 Error，统一 errorHandler 按 statusCode 分流
// （<500 返回原文案，>=500 记日志后返回脱敏文案）。

export function httpError(
  statusCode: number,
  message: string
): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}
