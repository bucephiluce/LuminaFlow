// 通义万相 Wan3.0 视频生成（阿里云百炼 / DashScope，HTTP 异步协议）。
// 移植自旧 src/lib/providers/wan30.ts，getConfig() 改为工厂注入。

import type { AppConfig } from "../config";
import {
  HttpResponseError,
  type GenerationProvider,
  type PollResult,
  type SubmitInput,
  type SubmitResult,
} from "./types";

/** DashScope 异步任务原始状态 */
type RemoteStatus =
  | "PENDING"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELED"
  | "UNKNOWN";

/**
 * - 模型：wan3.0-video（标准版）/ wan3.0-video-prime（高速版）
 * - 创建任务必须带 X-DashScope-Async: enable
 * - input.media 支持首帧/尾帧/参考图/参考视频/参考音频/文档/网页链接
 *   （首尾帧与其余类型互斥；素材 URL 为自有 OSS 的签名公网 URL，submit 前现签）
 * - 任务成功后 output.video_url 为 MP4 链接（24 小时有效）
 */
export function createWan30Provider(config: AppConfig): GenerationProvider {
  const apiKey = config.dashscope.apiKey;
  const baseUrl = config.dashscope.baseUrl;

  return {
    name: "wan30",
    label: "通义万相 Wan3.0",

    async submit(input: SubmitInput): Promise<SubmitResult> {
      // 21:9 不在 API 支持列表（adaptive/16:9/4:3/1:1/3:4/9:16）内：
      // 实测可行方案——ratio 传 adaptive，并在 prompt 中声明【生成比例】21:9
      const is219 = input.ratio === "21:9";
      let prompt = input.prompt;
      let ratio = input.ratio;
      if (is219) {
        ratio = "adaptive";
        const marker = "【生成比例】21:9";
        if (!(prompt ?? "").includes("【生成比例】")) {
          prompt = prompt ? `${marker}\n${prompt}` : marker;
        }
      }

      const res = await fetch(
        `${baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "X-DashScope-Async": "enable", // 必须，异步协议要求
          },
          body: JSON.stringify({
            model: input.model,
            input: {
              ...(prompt ? { prompt } : {}),
              ...(input.media.length > 0 ? { media: input.media } : {}),
            },
            parameters: {
              resolution: input.resolution,
              ratio,
              duration: input.duration,
              audio: input.audio,
              prompt_extend: input.promptExtend,
              watermark: input.watermark,
              ...(input.seed !== undefined ? { seed: input.seed } : {}),
            },
          }),
          // 轻量请求加 30s 超时：连接半开永不返回时，队列 tick 串行 await 会整体卡死
          signal: AbortSignal.timeout(30_000),
        }
      );

      const data = await res.json().catch(() => ({}));
      const taskId = data?.output?.task_id;
      if (!res.ok || !taskId) {
        // 失败响应含 code / message；已收到 HTTP 响应 → HttpResponseError（worker 置 failed，区别于无响应的 submit_unknown）
        const msg = data?.message ?? data?.code ?? `HTTP ${res.status}`;
        throw new HttpResponseError(`Wan3.0 提交失败：${msg}`, res.status);
      }
      return { taskId };
    },

    async poll(taskId: string): Promise<PollResult> {
      const res = await fetch(`${baseUrl}/api/v1/tasks/${taskId}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(30_000), // 同 submit，防半开连接卡死队列
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.message ?? data?.code ?? `HTTP ${res.status}`;
        throw new Error(`Wan3.0 查询失败：${msg}`);
      }

      const status = data?.output?.task_status as RemoteStatus | undefined;
      switch (status) {
        case "PENDING":
        case "RUNNING":
          return { status: "running" };
        case "SUCCEEDED":
          return { status: "succeeded", videoUrl: data.output.video_url };
        case "FAILED":
        case "CANCELED":
        case "UNKNOWN":
        default:
          return {
            status: "failed",
            error:
              data?.output?.message ??
              data?.output?.code ??
              `远端状态异常：${status ?? "未知"}`,
          };
      }
    },
  };
}
