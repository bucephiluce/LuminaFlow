// LaoZhang Nano Banana 3（Gemini 原生 generateContent，同步长请求）。
// 支持 1K/2K/4K/8K、透明背景、位图分层与分层 SVG；不支持原生 GIF 参数。

import { randomBytes } from "node:crypto";
import type { AppConfig } from "../config";
import {
  HttpResponseError,
  type GenerationProvider,
  type PollErrorKind,
  type PollResult,
  type SubmitInput,
  type SubmitResult,
} from "./types";

const REQUEST_TIMEOUT_MS = 300_000;
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;
const PENDING_MAX_AGE_MS = 900_000;

interface PendingImage {
  done: boolean;
  keys?: string[];
  b64s?: string[];
  error?: string;
  errorKind?: PollErrorKind;
  controller: AbortController;
  createdAt: number;
}

function classifyError(err: unknown): PollErrorKind {
  if (err instanceof HttpResponseError) return "http";
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return "network";
  }
  if (err instanceof TypeError) return "network";
  return "local";
}

export interface NanoBanana3Provider extends GenerationProvider {
  sweep(): void;
}

export function createNanoBanana3Provider(config: AppConfig): NanoBanana3Provider {
  const apiKey = config.laozhang.apiKey;
  const baseUrl = config.laozhang.baseUrl.replace(/\/v1\/?$/, "");
  const pending = new Map<string, PendingImage>();

  function sweep() {
    const now = Date.now();
    for (const [id, entry] of pending) {
      if (now - entry.createdAt > PENDING_MAX_AGE_MS) {
        entry.controller.abort(new Error("结局超时未取走，清理"));
        pending.delete(id);
      }
    }
  }

  async function requestImages(input: SubmitInput, signal: AbortSignal): Promise<string[]> {
    const isSvg = input.imageOutputFormat === "svg";
    let prompt = input.prompt ?? "";
    if (input.imageLayerCount) {
      const count = input.imageLayerCount;
      const instruction = `Decompose this image into exactly ${count} separate full-canvas registered layers. Return exactly ${count} images in layer order: first the clean, fully inpainted opaque background with all foreground subjects and text removed, then ${count - 1} transparent PNG foreground layers. Keep every layer at the same canvas size and alignment.`;
      prompt = prompt ? `${prompt}\n\n${instruction}` : instruction;
    }

    const parts: Record<string, unknown>[] = [];
    if (prompt) parts.push({ text: prompt });
    for (const media of input.media) {
      const response = await fetch(media.url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS)]),
      });
      if (!response.ok) {
        await response.text().catch(() => "");
        throw new HttpResponseError(`参考图下载失败：HTTP ${response.status}`, response.status);
      }
      const data = Buffer.from(await response.arrayBuffer()).toString("base64");
      parts.push({
        inlineData: {
          mimeType: response.headers.get("content-type")?.split(";")[0] || "image/png",
          data,
        },
      });
    }

    const imageConfig: Record<string, unknown> = isSvg
      ? { task: "svg_layering" }
      : {
          aspectRatio: input.imageAspectRatio ?? "1:1",
          imageSize: input.imageSize ?? "1K",
          ...(input.imageBackground && input.imageBackground !== "auto"
            ? { background: input.imageBackground }
            : {}),
        };
    const res = await fetch(`${baseUrl}/v1beta/models/gemini-nano-banana-3:generateContent`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: isSvg ? ["IMAGE", "TEXT"] : ["IMAGE"],
          imageConfig,
          thinkingConfig: { thinkingLevel: input.imageComplexity ?? "medium" },
        },
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message ?? data?.message ?? `HTTP ${res.status}`;
      throw new HttpResponseError(`Nano Banana 3 生成失败：${msg}`, res.status);
    }
    const images = (data?.candidates ?? []).flatMap((candidate: {
      content?: { parts?: Record<string, unknown>[] };
    }) => candidate.content?.parts ?? []).flatMap((part: Record<string, unknown>) => {
      const inline = (part.inlineData ?? part.inline_data) as
        | { data?: string }
        | undefined;
      return inline?.data ? [inline.data] : [];
    });
    if (images.length === 0) {
      throw new HttpResponseError(
        "Nano Banana 3 响应缺少图片内容；上游 HTTP 200 仍可能已计费，请先在调用日志核实",
        res.status
      );
    }
    return images;
  }

  return {
    name: "nanoBanana3",
    label: "Nano Banana 3",

    async submit(input: SubmitInput): Promise<SubmitResult> {
      const taskId = `nanobanana3-${randomBytes(8).toString("hex")}`;
      const entry: PendingImage = {
        done: false,
        controller: new AbortController(),
        createdAt: Date.now(),
      };
      pending.set(taskId, entry);
      void requestImages(input, entry.controller.signal)
        .then(async (images) => {
          if (input.onImagesReady) {
            entry.keys = await input.onImagesReady(images);
          } else {
            entry.b64s = images;
          }
          entry.done = true;
        })
        .catch((err) => {
          entry.done = true;
          entry.error = err instanceof Error ? err.message : String(err);
          entry.errorKind = classifyError(err);
        });
      return { taskId };
    },

    async poll(taskId: string): Promise<PollResult> {
      sweep();
      const entry = pending.get(taskId);
      if (!entry) {
        return { status: "failed", error: "任务结局已丢失（服务重启），请人工重试" };
      }
      if (!entry.done) return { status: "running" };
      pending.delete(taskId);
      if (entry.error) {
        return { status: "failed", error: entry.error, errorKind: entry.errorKind };
      }
      if (entry.keys) return { status: "succeeded", imagePaths: entry.keys };
      return { status: "succeeded", imagesBase64: entry.b64s };
    },

    cancel(taskId: string): void {
      const entry = pending.get(taskId);
      if (!entry) return;
      entry.controller.abort(new Error("任务已取消"));
      pending.delete(taskId);
    },

    sweep,
  };
}
