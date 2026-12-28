import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/config";
import { createPixverseProvider } from "../src/providers/pixverse";
import {
  createProviderRegistry,
  PIXVERSE_PROVIDER,
  videoProviderForModel,
} from "../src/providers/registry";
import { hasHttpResponse } from "../src/providers/types";
import type { SubmitInput } from "../src/providers/types";

function config(over: Partial<AppConfig> = {}): AppConfig {
  return {
    dashscope: { apiKey: "bailian-test-key", baseUrl: "https://dashscope.example" },
    laozhang: { apiKey: "laozhang-test-key", baseUrl: "https://laozhang.example/v1" },
    ...over,
  } as AppConfig;
}

function input(over: Partial<SubmitInput> = {}): SubmitInput {
  return {
    mode: "reference",
    prompt: "图1 在海边奔跑",
    media: [{ type: "reference_image", url: "https://signed.example/ref.png" }],
    model: "pixverse/pixverse-v7-r2v",
    resolution: "720P",
    ratio: "16:9",
    duration: 5,
    audio: true,
    promptExtend: false,
    watermark: false,
    ...over,
  };
}

test("PixVerse 参考生视频使用百炼 key 提交，素材映射 image/video/audio_url，adaptive 转 auto 且过滤文档/链接", async (t) => {
  let request: { url: string; init?: RequestInit } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    request = { url: String(url), init };
    return Response.json({ output: { task_id: "pv-task-1", task_status: "PENDING" } });
  });

  const provider = createPixverseProvider(config());
  assert.deepEqual(
    await provider.submit(
      input({
        prompt: "参考图1与视频1生成新视频",
        media: [
          { type: "reference_image", url: "https://signed.example/1.png" },
          { type: "reference_video", url: "https://signed.example/1.mp4" },
          { type: "reference_audio", url: "https://signed.example/1.mp3" },
          { type: "file", url: "https://signed.example/1.pdf" },
          { type: "link", url: "https://example.com/page" },
        ],
        ratio: "adaptive",
        resolution: "480P",
        duration: 8,
        promptExtend: true,
        watermark: true,
      })
    ),
    { taskId: "pv-task-1" }
  );
  assert.equal(
    request?.url,
    "https://dashscope.example/api/v1/services/aigc/video-generation/video-synthesis"
  );
  const headers = new Headers(request?.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer bailian-test-key");
  assert.equal(headers.get("x-dashscope-async"), "enable");
  assert.deepEqual(JSON.parse(String(request?.init?.body)), {
    model: "pixverse/pixverse-v7-r2v",
    input: {
      prompt: "参考图1与视频1生成新视频",
      media: [
        { type: "image_url", url: "https://signed.example/1.png" },
        { type: "video_url", url: "https://signed.example/1.mp4" },
        { type: "audio_url", url: "https://signed.example/1.mp3" },
      ],
    },
    parameters: {
      resolution: "480P",
      aspect_ratio: "auto",
      duration: 8,
      audio: true,
      watermark: true,
    },
  });
});

test("PixVerse 透传 2K、3:2/2:3、audio false 与 seed（含 -1），不传智能改写", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ output: { task_id: "pv-task-2" } });
  });

  const provider = createPixverseProvider(config());
  await provider.submit(
    input({
      resolution: "2K",
      ratio: "3:2",
      duration: 60,
      audio: false,
      seed: 2147483647,
      promptExtend: true,
    })
  );
  await provider.submit(input({ resolution: "1080P", ratio: "2:3", seed: -1 }));
  await provider.submit(input({ ratio: "21:9" }));

  assert.deepEqual(bodies[0].parameters, {
    resolution: "2K",
    aspect_ratio: "3:2",
    duration: 60,
    audio: false,
    watermark: false,
    seed: 2147483647,
  });
  assert.deepEqual(bodies[1].parameters, {
    resolution: "1080P",
    aspect_ratio: "2:3",
    duration: 5,
    audio: true,
    watermark: false,
    seed: -1,
  });
  assert.deepEqual(bodies[2].parameters, {
    resolution: "720P",
    aspect_ratio: "21:9",
    duration: 5,
    audio: true,
    watermark: false,
  });
});

test("PixVerse submit HTTP 失败或缺 task_id 抛 HttpResponseError（worker 据此判 failed）", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ code: "InvalidApiKey", message: "No API-key provided." }, { status: 401 })
  );
  const provider = createPixverseProvider(config());
  await assert.rejects(
    () => provider.submit(input()),
    (err: unknown) => {
      assert.ok(hasHttpResponse(err));
      assert.match((err as Error).message, /PixVerse 提交失败.*No API-key provided\./);
      return true;
    }
  );
});

test("PixVerse submit 200 但无 task_id 同样按 HTTP 错误处理", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ output: {} }));
  const provider = createPixverseProvider(config());
  await assert.rejects(
    () => provider.submit(input()),
    (err: unknown) => hasHttpResponse(err)
  );
});

test("PixVerse poll 复用百炼任务端点并映射状态、video_url 与上游错误（不产出样片 ID）", async (t) => {
  const urls: string[] = [];
  const outputs = [
    { task_status: "PENDING" },
    { task_status: "RUNNING" },
    { task_status: "SUCCEEDED", id: "should-not-be-sample-id", video_url: "https://cdn.example/pv.mp4" },
    { task_status: "FAILED", code: "InvalidParameter", message: "Provide at least one reference in 'input.media'." },
    { task_status: "FAILED", code: "InvalidParameter" },
    { task_status: "CANCELED" },
  ];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    urls.push(String(url));
    return Response.json({ output: outputs.shift() });
  });

  const provider = createPixverseProvider(config());
  assert.deepEqual(await provider.poll("pv-task-1"), { status: "running" });
  assert.deepEqual(await provider.poll("pv-task-1"), { status: "running" });
  assert.deepEqual(await provider.poll("pv-task-1"), {
    status: "succeeded",
    videoUrl: "https://cdn.example/pv.mp4",
  });
  assert.deepEqual(await provider.poll("pv-task-1"), {
    status: "failed",
    error: "Provide at least one reference in 'input.media'.",
  });
  assert.deepEqual(await provider.poll("pv-task-1"), {
    status: "failed",
    error: "InvalidParameter",
  });
  assert.deepEqual(await provider.poll("pv-task-1"), {
    status: "failed",
    error: "远端状态异常：CANCELED",
  });
  assert.equal(urls[0], "https://dashscope.example/api/v1/tasks/pv-task-1");
});

test("PixVerse poll HTTP 失败抛错（交由 worker 记录瞬态失败而非立即判死）", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ message: "Internal Error" }, { status: 500 })
  );
  const provider = createPixverseProvider(config());
  await assert.rejects(() => provider.poll("pv-x"), /PixVerse 查询失败：Internal Error/);
});

test("PixVerse 模型分流到 pixverse provider，mock 与真实注册表均注册该 provider", () => {
  assert.equal(PIXVERSE_PROVIDER, "pixverse");
  assert.equal(videoProviderForModel("pixverse/pixverse-v7-r2v"), "pixverse");
  assert.equal(videoProviderForModel("kling/kling-v4.5-preview-video-generation"), "kling");
  assert.equal(videoProviderForModel("happywan-prime"), "happywan");
  assert.equal(videoProviderForModel("wan3.0-video"), "wan30");

  const mockReg = createProviderRegistry(config({ enableMockProvider: true }));
  assert.equal(mockReg.get("pixverse").name, "pixverse");
  const realReg = createProviderRegistry(config({ enableMockProvider: false }));
  assert.equal(realReg.get("pixverse").label, "PixVerse");
});
