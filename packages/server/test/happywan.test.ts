import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/config";
import { createHappyWanProvider } from "../src/providers/happywan";
import type { SubmitInput } from "../src/providers/types";

function config(): AppConfig {
  return {
    dashscope: { apiKey: "bailian-test-key", baseUrl: "https://dashscope.example" },
  } as AppConfig;
}

function input(over: Partial<SubmitInput> = {}): SubmitInput {
  return {
    mode: "reference",
    prompt: "小猫在月光下奔跑",
    media: [{ type: "reference_image", url: "https://signed.example/cat.png" }],
    model: "happywan-prime",
    resolution: "1080P",
    ratio: "21:9",
    duration: 45,
    audio: true,
    promptExtend: true,
    watermark: false,
    seed: 123,
    ...over,
  };
}

test("HappyWan 使用百炼 key 提交异步任务并原生透传 21:9 与 45 秒", async (t) => {
  let request: { url: string; init?: RequestInit } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    request = { url: String(url), init };
    return Response.json({ output: { task_id: "happy-task-1" } });
  });

  const provider = createHappyWanProvider(config());
  assert.deepEqual(await provider.submit(input()), { taskId: "happy-task-1" });
  assert.equal(
    request?.url,
    "https://dashscope.example/api/v1/services/aigc/video-generation/video-synthesis"
  );
  const headers = new Headers(request?.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer bailian-test-key");
  assert.equal(headers.get("x-dashscope-async"), "enable");
  assert.deepEqual(JSON.parse(String(request?.init?.body)), {
    model: "happywan-prime",
    input: {
      prompt: "小猫在月光下奔跑",
      media: [{ type: "reference_image", url: "https://signed.example/cat.png" }],
    },
    parameters: {
      reference_task_type: "auto",
      resolution: "1080P",
      ratio: "21:9",
      duration: 45,
      audio: true,
      watermark: false,
    },
  });
});

test("HappyWan 查询复用百炼任务端点并映射终态", async (t) => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const outputs = [
    { task_status: "RUNNING" },
    { task_status: "SUCCEEDED", video_url: "https://cdn.example/result.mp4" },
    { task_status: "FAILED", message: "内容审核未通过" },
  ];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return Response.json({ output: outputs.shift() });
  });

  const provider = createHappyWanProvider(config());
  assert.deepEqual(await provider.poll("happy-task-1"), { status: "running" });
  assert.deepEqual(await provider.poll("happy-task-1"), {
    status: "succeeded",
    videoUrl: "https://cdn.example/result.mp4",
  });
  assert.deepEqual(await provider.poll("happy-task-1"), {
    status: "failed",
    error: "内容审核未通过",
  });
  assert.equal(requests[0].url, "https://dashscope.example/api/v1/tasks/happy-task-1");
  assert.equal(
    new Headers(requests[0].init?.headers).get("authorization"),
    "Bearer bailian-test-key"
  );
});
