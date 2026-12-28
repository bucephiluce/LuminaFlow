// Kling 4.5 Preview 视频生成（阿里云百炼 / DashScope，HTTP 异步协议）。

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
 * - 模型：kling/kling-v4.5-preview-video-generation
 * - 分辨率走 parameters.resolution（"480p" 样片 / "1080p" 正片），不传 mode（上游提示 4.5 用 resolution 替代 mode）
 * - 比例原生支持 21:9 / 16:9 / 9:16 / 1:1 / 4:3 / 3:4（adaptive 上游亦接受；传帧图时跟随帧图）
 * - 时长 3-45 整数秒（不支持 -1 智能时长），固定有声（audio 传 true），支持 watermark
 * - 素材仅支持 first_frame / last_frame（不支持全能参考/中间帧/主体）
 * - 参数错误在异步校验阶段（提交后约 0.5s）以 FAILED + InvalidParameter 返回，poll 透传原因
 */
export function createKlingProvider(config: AppConfig): GenerationProvider {
  const apiKey = config.dashscope.apiKey;
  const baseUrl = config.dashscope.baseUrl;

  return {
    name: "kling",
    label: "Kling",

    async submit(input: SubmitInput): Promise<SubmitResult> {
      const media = input.media
        .filter((m) => m.type === "first_frame" || m.type === "last_frame")
        .map((m) => ({ type: m.type, url: m.url }));

      // 样片转正片（input.draft_id）：上游禁止传 prompt/media/duration/aspect_ratio，全部沿用样片；
      // resolution 固定 "1080p"（传 480p 报参数错误），watermark 可显式指定
      const payload = input.draftId
        ? {
            model: input.model,
            input: { draft_id: input.draftId },
            parameters: {
              resolution: "1080p",
              audio: true,
              watermark: input.watermark,
            },
          }
        : {
            model: input.model,
            input: {
              ...(input.prompt ? { prompt: input.prompt } : {}),
              ...(media.length > 0 ? { media } : {}),
            },
            parameters: {
              resolution: input.resolution === "480P" ? "480p" : "1080p",
              aspect_ratio: input.ratio,
              duration: input.duration,
              audio: true,
              watermark: input.watermark,
            },
          };

      const res = await fetch(
        `${baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "X-DashScope-Async": "enable",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(30_000),
        }
      );

      const data = await res.json().catch(() => ({}));
      const taskId = data?.output?.task_id;
      if (!res.ok || !taskId) {
        const msg = data?.message ?? data?.code ?? `HTTP ${res.status}`;
        throw new HttpResponseError(`Kling 提交失败：${msg}`, res.status);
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
        throw new Error(`Kling 查询失败：${msg}`);
      }

      const status = data?.output?.task_status as RemoteStatus | undefined;
      switch (status) {
        case "PENDING":
        case "RUNNING":
          return { status: "running" };
        case "SUCCEEDED":
          return {
            status: "succeeded",
            videoUrl: data.output.video_url,
            sampleId: data.output.id || taskId,
          };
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
