// LaoZhang gpt-image 系列（聚合 API，OpenAI images 协议，同步长请求）。
// 移植自旧 src/lib/providers/gptImage2.ts，getConfig()/globalThis 缓存改工厂注入。
// 清扫策略：旧实现在 poll 时顺手清扫超时 entry；工厂化后额外导出 sweep() 实例方法，
// 由 worker 在合适时机显式调用（模块 import 不得启动定时器），poll 内仍保留顺手清扫。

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

/** 同步生图接口实测耗时 30s~2min+，超时放宽到 5 分钟 */
const REQUEST_TIMEOUT_MS = 300_000;
/** 参考图字节下载超时（自有 OSS 签名 URL，正常秒级） */
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;
/** 结局兜底驻留上限：超过 15 分钟未被 poll 取走的 entry 直接中止并清除（防泄漏；
 *  极端情况 5 张参考图各吃满 60s 下载 + 300s 生成 ≈ 600s，留足余量） */
const PENDING_MAX_AGE_MS = 900_000;

/** 进行中请求的结局（done 前 poll 一律返回 running，不阻塞队列 worker） */
interface PendingImage {
  done: boolean;
  key?: string; // 产物已落 OSS 的 key（注入 onImageReady 时，b64 转存后即释放）
  b64?: string; // 未注入 onImageReady 的兜底：b64 驻留内存等 poll 取走
  error?: string;
  errorKind?: PollErrorKind; // 失败分类（http/network/local），worker 据此区分 failed 与 submit_unknown
  controller: AbortController; // cancel/清扫时中止进行中的 fetch
  createdAt: number; // 兜底清扫用（超时未取走的 entry 不永久驻留）
}

/** 错误分类：HttpResponseError → http；超时/中止/网络错误（无响应）→ network；其余本地错误 → local */
function classifyError(err: unknown): PollErrorKind {
  if (err instanceof HttpResponseError) return "http";
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return "network";
  }
  if (err instanceof TypeError) return "network"; // undici 网络层错误（fetch failed 等）是 TypeError
  return "local";
}

export interface GptImage2Provider extends GenerationProvider {
  /** 显式清扫超时未取走的结局 entry（worker 定期调用；poll 也会顺手清扫） */
  sweep(): void;
}

/**
 * gpt-image-2.6 / 2.5 / 2 的 Web 与 VIP 线路（不接官转），
 * 接口一致，模型名与输出参数由任务参数透传（input.model / imageOutputFormat 等）。
 * 与百炼异步任务不同，该接口是同步返回 b64_json 的长请求：
 * submit 只启动请求并立即返回本地 taskId，poll 查询内部 promise 结局
 * （未完结返回 running，不阻塞队列 worker）。
 * 拿到 b64 后：若队列注入了 onImageReady，立即转存 OSS 并释放 base64 内存，
 * poll 返回已落盘的 OSS key；服务重启后任务置 submit_unknown，由人工确认后重试。
 * cancel(taskId)：任务被删除/判死时由队列调用，中止进行中的 fetch 并清除结局。
 */
export function createGptImage2Provider(config: AppConfig): GptImage2Provider {
  const apiKey = config.laozhang.apiKey;
  const baseUrl = config.laozhang.baseUrl;

  // 进行中的同步请求（taskId → 结局），实例级（不再用 globalThis）
  const pending = new Map<string, PendingImage>();

  /** 中止并清除超时未取走的 entry（任务被删/判死后 queue 会调 cancel，这里只是兜底） */
  function sweep() {
    if (pending.size === 0) return;
    const now = Date.now();
    for (const [id, entry] of pending) {
      if (now - entry.createdAt > PENDING_MAX_AGE_MS) {
        entry.controller.abort(new Error("结局超时未取走，清理"));
        pending.delete(id);
      }
    }
  }

  /** 调用 LaoZhang 生图接口；有参考图走 edits（multipart），否则 generations（JSON） */
  async function requestImage(
    input: SubmitInput,
    signal: AbortSignal
  ): Promise<string> {
    const outputFormat = input.imageOutputFormat ?? "png";
    const fields: Record<string, string | number> = {
      size: input.imageSize ?? "auto",
      quality: input.imageQuality ?? "high",
      response_format: "b64_json",
      output_format: outputFormat,
    };
    if (input.imageComplexity) fields.complexity = input.imageComplexity;
    if (input.imageBackground === "transparent" && outputFormat === "png") {
      fields.background = "transparent";
    }
    if (outputFormat === "gif") {
      fields.frame_count = input.imageFrameCount ?? 9;
      fields.frame_duration_ms = input.imageFrameDurationMs ?? 200;
    }

    let res: Response;
    if (input.media.length > 0) {
      // 图生图：先把参考图字节从签名 URL 拉下来，再 multipart 转发（最多 5 张，路由层已限）
      const form = new FormData();
      form.append("model", input.model);
      form.append("prompt", input.prompt ?? "");
      for (const [key, value] of Object.entries(fields)) {
        form.append(key, String(value));
      }
      for (const m of input.media) {
        const r = await fetch(m.url, {
          // 合并 cancel 信号与本次下载超时（任一触发即中止）
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS),
          ]),
        });
        if (!r.ok) {
          await r.text().catch(() => ""); // 消费响应体，undici 连接归还池
          throw new HttpResponseError(`参考图下载失败：HTTP ${r.status}`, r.status);
        }
        const buf = Buffer.from(await r.arrayBuffer());
        // 顺序即「图N」编号（图1=第 1 张参考图），上游 collectMedia→route→queue 全程保序
        form.append("image", new Blob([buf], { type: "image/png" }), "reference.png");
      }
      res = await fetch(`${baseUrl}/images/edits`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } else {
      // 文生图
      res = await fetch(`${baseUrl}/images/generations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: input.model,
          prompt: input.prompt ?? "",
          ...fields,
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message ?? data?.message ?? `HTTP ${res.status}`;
      throw new HttpResponseError(`图片生成失败（${input.model}）：${msg}`, res.status);
    }
    const item = data?.data?.[0];
    if (item?.b64_json) return item.b64_json as string;
    if (item?.url) {
      const download = await fetch(item.url as string, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS)]),
      });
      if (!download.ok) {
        await download.text().catch(() => "");
        throw new HttpResponseError(`图片产物下载失败：HTTP ${download.status}`, download.status);
      }
      return Buffer.from(await download.arrayBuffer()).toString("base64");
    }
    throw new HttpResponseError(`图片生成失败（${input.model}）：响应缺少图片内容`, res.status);
  }

  return {
    name: "gptImage2",
    label: "GPT Image 系列",

    async submit(input: SubmitInput): Promise<SubmitResult> {
      const taskId = `gptimg2-${randomBytes(8).toString("hex")}`;
      const entry: PendingImage = {
        done: false,
        controller: new AbortController(),
        createdAt: Date.now(),
      };
      pending.set(taskId, entry);
      void requestImage(input, entry.controller.signal)
        .then(async (b64) => {
          if (input.onImageReady) {
            // 生成完成立即转存 OSS（回调含重试与删除竞态检查），成功后释放 b64
            entry.key = await input.onImageReady(b64);
          } else {
            entry.b64 = b64;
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
      sweep(); // poll 时顺手清扫（与旧实现一致）
      const entry = pending.get(taskId);
      if (!entry) {
        // 正常不会发生（重启后由恢复流程置 submit_unknown）；兜底防异常路径
        return { status: "failed", error: "任务结局已丢失（服务重启），请人工重试" };
      }
      if (!entry.done) return { status: "running" };
      pending.delete(taskId); // 已取走结局，释放内存
      if (entry.error) {
        return { status: "failed", error: entry.error, errorKind: entry.errorKind };
      }
      if (entry.key) return { status: "succeeded", imagePath: entry.key };
      return { status: "succeeded", imageBase64: entry.b64 };
    },

    cancel(taskId: string): void {
      const entry = pending.get(taskId);
      if (!entry) return; // 已完结取走或不归本进程管，忽略
      entry.controller.abort(new Error("任务已取消"));
      pending.delete(taskId);
    },

    sweep,
  };
}
