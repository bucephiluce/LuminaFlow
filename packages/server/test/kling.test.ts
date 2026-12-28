import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/config";
import { createKlingProvider } from "../src/providers/kling";
import {
  createProviderRegistry,
  KLING_PROVIDER,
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
    mode: "text",
    prompt: "小猫在月光下奔跑",
    media: [],
    model: "kling/kling-v4.5-preview-video-generation",
    resolution: "1080P",
    ratio: "16:9",
    duration: 10,
    audio: false,
    promptExtend: false,
    watermark: false,
    ...over,
  };
}

test("Kling 文生视频使用百炼 key 提交，resolution 转小写、固定有声且不传 mode/seed/prompt_extend", async (t) => {
  let request: { url: string; init?: RequestInit } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    request = { url: String(url), init };
    return Response.json({ output: { task_id: "kling-task-1", task_status: "PENDING" } });
  });

  const provider = createKlingProvider(config());
  assert.deepEqual(await provider.submit(input({ resolution: "480P", ratio: "21:9", duration: 45, watermark: true })), {
    taskId: "kling-task-1",
  });
  assert.equal(
    request?.url,
    "https://dashscope.example/api/v1/services/aigc/video-generation/video-synthesis"
  );
  const headers = new Headers(request?.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer bailian-test-key");
  assert.equal(headers.get("x-dashscope-async"), "enable");
  assert.deepEqual(JSON.parse(String(request?.init?.body)), {
    model: "kling/kling-v4.5-preview-video-generation",
    input: { prompt: "小猫在月光下奔跑" },
    parameters: {
      resolution: "480p",
      aspect_ratio: "21:9",
      duration: 45,
      audio: true,
      watermark: true,
    },
  });
});

test("Kling 首尾帧透传 first_frame/last_frame 与 1080p，并过滤非帧素材", async (t) => {
  let body: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ output: { task_id: "kling-task-2" } });
  });

  const provider = createKlingProvider(config());
  await provider.submit(
    input({
      mode: "frames",
      resolution: "1080P",
      media: [
        { type: "first_frame", url: "https://signed.example/first.png" },
        { type: "last_frame", url: "https://signed.example/last.png" },
      ],
    })
  );
  assert.deepEqual(body?.input, {
    prompt: "小猫在月光下奔跑",
    media: [
      { type: "first_frame", url: "https://signed.example/first.png" },
      { type: "last_frame", url: "https://signed.example/last.png" },
    ],
  });
  assert.deepEqual(body?.parameters, {
    resolution: "1080p",
    aspect_ratio: "16:9",
    duration: 10,
    audio: true,
    watermark: false,
  });
});

test("Kling submit HTTP 失败抛 HttpResponseError（worker 据此判 failed 而非 submit_unknown）", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ code: "InvalidApiKey", message: "No API-key provided." }, { status: 401 })
  );
  const provider = createKlingProvider(config());
  await assert.rejects(
    () => provider.submit(input()),
    (err: unknown) => {
      assert.ok(hasHttpResponse(err));
      assert.match((err as Error).message, /Kling 提交失败.*No API-key provided\./);
      return true;
    }
  );
});

test("Kling poll 复用百炼任务端点并映射状态与上游参数错误", async (t) => {
  const urls: string[] = [];
  const outputs = [
    { task_status: "PENDING" },
    { task_status: "RUNNING" },
    { task_status: "SUCCEEDED", id: "sample-id-abc", video_url: "https://cdn.example/kling.mp4" },
    { task_status: "FAILED", code: "InvalidParameter", message: "duration value '2' is invalid" },
    { task_status: "CANCELED" },
    { task_status: "SUCCEEDED", video_url: "https://cdn.example/kling-no-id.mp4" },
  ];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    urls.push(String(url));
    return Response.json({ output: outputs.shift() });
  });

  const provider = createKlingProvider(config());
  assert.deepEqual(await provider.poll("kling-task-1"), { status: "running" });
  assert.deepEqual(await provider.poll("kling-task-1"), { status: "running" });
  assert.deepEqual(await provider.poll("kling-task-1"), {
    status: "succeeded",
    videoUrl: "https://cdn.example/kling.mp4",
    sampleId: "sample-id-abc",
  });
  assert.deepEqual(await provider.poll("kling-task-1"), {
    status: "failed",
    error: "duration value '2' is invalid",
  });
  assert.deepEqual(await provider.poll("kling-task-1"), {
    status: "failed",
    error: "远端状态异常：CANCELED",
  });
  assert.deepEqual(await provider.poll("kling-task-1"), {
    status: "succeeded",
    videoUrl: "https://cdn.example/kling-no-id.mp4",
    sampleId: "kling-task-1",
  });
  assert.equal(urls[0], "https://dashscope.example/api/v1/tasks/kling-task-1");
});

test("Kling 样片转正提交只带 input.draft_id 与 1080p/watermark（禁传 prompt/media/duration/aspect_ratio）", async (t) => {
  let body: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ output: { task_id: "kling-hd-task-1" } });
  });

  const provider = createKlingProvider(config());
  assert.deepEqual(
    await provider.submit(
      input({
        mode: "frames",
        draftId: "sample-id-abc",
        prompt: "原样片提示词",
        media: [{ type: "first_frame", url: "https://signed.example/first.png" }],
        resolution: "1080P",
        ratio: "9:16",
        duration: 25,
        watermark: true,
      })
    ),
    { taskId: "kling-hd-task-1" }
  );
  assert.deepEqual(body, {
    model: "kling/kling-v4.5-preview-video-generation",
    input: { draft_id: "sample-id-abc" },
    parameters: { resolution: "1080p", audio: true, watermark: true },
  });
});

test("Kling 模型分流到 kling provider，mock 与真实注册表均注册该 provider", () => {
  assert.equal(KLING_PROVIDER, "kling");
  assert.equal(videoProviderForModel("kling/kling-v4.5-preview-video-generation"), "kling");
  assert.equal(videoProviderForModel("happywan-prime"), "happywan");
  assert.equal(videoProviderForModel("wan3.0-video"), "wan30");

  const mockReg = createProviderRegistry(config({ enableMockProvider: true }));
  assert.equal(mockReg.get("kling").name, "kling");
  const realReg = createProviderRegistry(config({ enableMockProvider: false }));
  assert.equal(realReg.get("kling").label, "Kling");
});
