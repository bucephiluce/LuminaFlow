import { randomBytes } from "crypto";
import type {
  GenerationProvider,
  PollResult,
  SubmitInput,
  SubmitResult,
} from "./types";
import { getConfig } from "@/lib/config";

function getApiKey(): string {
  const key = getConfig().laozhang?.apiKey;
  if (!key) {
    throw new Error("配置缺失：laozhang.apiKey（luminaflow.config.json）");
  }
  return key;
}

function getBaseUrl(): string {
  return getConfig().laozhang?.baseUrl ?? "https://api2.laozhang.ai/v1";
}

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
  controller: AbortController; // cancel/清扫时中止进行中的 fetch
  createdAt: number; // 兜底清扫用（超时未取走的 entry 不永久驻留）
}

// 进行中的同步请求（taskId → 结局），globalThis 缓存防 dev HMR 丢失
const globalKey = "__lumina_flow_gpt_image2_pending__";
const g = globalThis as unknown as Record<
  string,
  Map<string, PendingImage> | undefined
>;
if (!g[globalKey]) g[globalKey] = new Map();
const pending = g[globalKey]!;

/** 中止并清除超时未取走的 entry（poll 时顺手清扫；任务被删/判死后 queue 会调 cancel，这里只是兜底） */
function sweepStale() {
  if (pending.size === 0) return;
  const now = Date.now();
  for (const [id, entry] of pending) {
    if (now - entry.createdAt > PENDING_MAX_AGE_MS) {
      entry.controller.abort(new Error("结局超时未取走，清理"));
      pending.delete(id);
    }
  }
}

/** 调用 LaoZhang 生图接口，返回 b64_json；有参考图走 edits（multipart），否则 generations（JSON） */
async function requestImage(
  input: SubmitInput,
  signal: AbortSignal
): Promise<string> {
  const size = input.imageSize ?? "auto";
  const quality = input.imageQuality ?? "high";
  let res: Response;
  if (input.media.length > 0) {
    // 图生图：先把参考图字节从签名 URL 拉下来，再 multipart 转发（最多 5 张，路由层已限）
    const form = new FormData();
    form.append("model", input.model);
    form.append("prompt", input.prompt ?? "");
    form.append("size", size);
    form.append("quality", quality);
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
        throw new Error(`参考图下载失败：HTTP ${r.status}`);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      // 顺序即「图N」编号（图1=第 1 张参考图），上游 collectMedia→route→queue 全程保序
      form.append("image", new Blob([buf], { type: "image/png" }), "reference.png");
    }
    res = await fetch(`${getBaseUrl()}/images/edits`, {
      method: "POST",
      headers: { Authorization: `Bearer ${getApiKey()}` },
      body: form,
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } else {
    // 文生图
    res = await fetch(`${getBaseUrl()}/images/generations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${getApiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: input.model,
        prompt: input.prompt ?? "",
        size,
        quality,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  }
  const data = await res.json().catch(() => ({}));
  const b64 = data?.data?.[0]?.b64_json;
  if (!res.ok || !b64) {
    const msg = data?.error?.message ?? data?.message ?? `HTTP ${res.status}`;
    throw new Error(`图片生成失败（${input.model}）：${msg}`);
  }
  return b64 as string;
}

/**
 * LaoZhang gpt-image 系列（聚合 API，OpenAI images 协议）：
 * gpt-image-2.5-flare-vip / gpt-image-2.5-sunburst-vip / gpt-image-2-vip，
 * 接口一致仅模型名不同，模型名由任务参数透传（input.model）。
 * 与百炼异步任务不同，该接口是同步返回 b64_json 的长请求：
 * submit 只启动请求并立即返回本地 taskId，poll 查询内部 promise 结局
 * （未完结返回 running，不阻塞队列 worker）。
 * 拿到 b64 后：若队列注入了 onImageReady，立即转存 OSS 并释放 base64 内存，
 * poll 返回已落盘的 OSS key；服务重启后任务由队列 recover() 重新入队重提（重新计费）。
 * cancel(taskId)：任务被删除/判死时由队列调用，中止进行中的 fetch 并清除结局。
 */
export const gptImage2Provider: GenerationProvider = {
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
      });
    return { taskId };
  },

  async poll(taskId: string): Promise<PollResult> {
    sweepStale();
    const entry = pending.get(taskId);
    if (!entry) {
      // 正常不会发生（重启后 recover() 会重新入队）；兜底防异常路径
      return { status: "failed", error: "任务结局已丢失（服务重启），请重新生成" };
    }
    if (!entry.done) return { status: "running" };
    pending.delete(taskId); // 已取走结局，释放内存
    if (entry.error) return { status: "failed", error: entry.error };
    if (entry.key) return { status: "succeeded", imagePath: entry.key };
    return { status: "succeeded", imageBase64: entry.b64 };
  },

  cancel(taskId: string): void {
    const entry = pending.get(taskId);
    if (!entry) return; // 已完结取走或不归本进程管，忽略
    entry.controller.abort(new Error("任务已取消"));
    pending.delete(taskId);
  },
};
