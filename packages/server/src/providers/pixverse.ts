// PixVerse V7 参考生视频（阿里云百炼 / DashScope，HTTP 异步协议）。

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

const MEDIA_TYPE_MAP = {
  reference_image: "image_url",
  reference_video: "video_url",
  reference_audio: "audio_url",
} as const;

/**
 * - 模型：pixverse/pixverse-v7-r2v（参考生视频，必须至少 1 个参考素材且 prompt 非空，不支持纯文生）
 * - 分辨率 parameters.resolution 大写透传：480P / 720P / 1080P / 2K
 * - 比例走 parameters.aspect_ratio（不是 ratio）：内部 adaptive 映射为上游 auto（纯音频参考不支持 auto），
 *   另支持 3:2 / 2:3 及 16:9 / 21:9 / 9:16 / 1:1 / 4:3 / 3:4
 * - 时长 duration 实测仅接受 3-60 整数秒（文档写的 "auto" 字符串在网关报 must be a JSON number），不支持智能时长
 * - 素材：参考图 ≤30 张、参考视频 ≤5 段、参考音频 ≤5 段；media.type 为 image_url / video_url / audio_url；
 *   v7 支持自然语言引用素材，不传 ref_name（避免 ref_name 唯一性及与 @ref_name 对应的限制）
 * - 支持 audio（有声/无声同价）、watermark、seed（整数 -1~2147483647，-1 为随机）；不支持 prompt_extend / size
 * - 计费：单价按输出分辨率（480P 0.235 / 720P 0.469 / 1080P 0.939 / 2K 1.76 元/秒），
 *   计费时长 = 参考视频实际时长之和（各段向上取整）+ 输出时长；参考图/音频不计费；失败不计费
 * - 参数错误为异步校验：submit 返回 200 + task_id，约 0.3s 后 poll 返回 FAILED + InvalidParameter，poll 透传 message
 */
export function createPixverseProvider(config: AppConfig): GenerationProvider {
  const apiKey = config.dashscope.apiKey;
  const baseUrl = config.dashscope.baseUrl;

  return {
    name: "pixverse",
    label: "PixVerse",

    async submit(input: SubmitInput): Promise<SubmitResult> {
      const media = input.media
        .filter(
          (m): m is SubmitInput["media"][number] & { type: keyof typeof MEDIA_TYPE_MAP } =>
            m.type in MEDIA_TYPE_MAP
        )
        .map((m) => ({ type: MEDIA_TYPE_MAP[m.type], url: m.url }));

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
              media,
            },
            parameters: {
              resolution: input.resolution,
              aspect_ratio: input.ratio === "adaptive" ? "auto" : input.ratio,
              duration: input.duration,
              audio: input.audio,
              watermark: input.watermark,
              ...(input.seed !== undefined ? { seed: input.seed } : {}),
            },
          }),
          signal: AbortSignal.timeout(30_000),
        }
      );

      const data = await res.json().catch(() => ({}));
      const taskId = data?.output?.task_id;
      if (!res.ok || !taskId) {
        const msg = data?.message ?? data?.code ?? `HTTP ${res.status}`;
        throw new HttpResponseError(`PixVerse 提交失败：${msg}`, res.status);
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
        throw new Error(`PixVerse 查询失败：${msg}`);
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
