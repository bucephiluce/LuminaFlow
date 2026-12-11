// HappyWan 视频生成（阿里云百炼 / DashScope，HTTP 异步协议）。

import type { AppConfig } from "../config";
import {
  HttpResponseError,
  type GenerationProvider,
  type PollResult,
  type SubmitInput,
  type SubmitResult,
} from "./types";

type RemoteStatus =
  | "PENDING"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELED"
  | "UNKNOWN";

/**
 * - 模型：happywan / happywan-prime / happywan-prime-us
 * - 原生支持 21:9 与 2-45 秒时长，素材规则由 API 路由按模型校验
 * - 任务成功后 output.video_url 为视频链接，沿用统一转存 OSS 流程
 */
export function createHappyWanProvider(config: AppConfig): GenerationProvider {
  const apiKey = config.dashscope.apiKey;
  const baseUrl = config.dashscope.baseUrl;

  return {
    name: "happywan",
    label: "HappyWan",

    async submit(input: SubmitInput): Promise<SubmitResult> {
      const res = await fetch(
        `${baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "X-DashScope-Async": "enable",
          },
          body: JSON.stringify({
            model: input.model,
            input: {
              ...(input.prompt ? { prompt: input.prompt } : {}),
              ...(input.media.length > 0 ? { media: input.media } : {}),
            },
            parameters: {
              reference_task_type: "auto",
              resolution: input.resolution,
              ratio: input.ratio,
              duration: input.duration,
              audio: input.audio,
              watermark: input.watermark,
            },
          }),
          signal: AbortSignal.timeout(30_000),
        }
      );

      const data = await res.json().catch(() => ({}));
      const taskId = data?.output?.task_id;
      if (!res.ok || !taskId) {
        const msg = data?.message ?? data?.code ?? `HTTP ${res.status}`;
        throw new HttpResponseError(`HappyWan 提交失败：${msg}`, res.status);
      }
      return { taskId };
    },

    async poll(taskId: string): Promise<PollResult> {
      const res = await fetch(`${baseUrl}/api/v1/tasks/${taskId}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(30_000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.message ?? data?.code ?? `HTTP ${res.status}`;
        throw new Error(`HappyWan 查询失败：${msg}`);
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
