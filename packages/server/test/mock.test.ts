// mock provider 单测：状态流转 + onImageReady 回调路径（不发起真实请求）。

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  createMockImageProvider,
  createMockVideoProvider,
  MOCK_VIDEO_DATA_URL,
} from "../src/providers/mock";
import type { SubmitInput } from "../src/providers/types";

const BASE_INPUT: SubmitInput = {
  mode: "text",
  prompt: "测试",
  media: [],
  model: "wan3.0-video",
  resolution: "720P",
  ratio: "adaptive",
  duration: 5,
  audio: false,
  promptExtend: false,
  watermark: false,
};

test("mock video：submit 后立即 poll 为 running", async () => {
  const p = createMockVideoProvider();
  const { taskId } = await p.submit(BASE_INPUT);
  assert.match(taskId, /^mock-v-\d+-[0-9a-f]+$/);
  assert.deepEqual(await p.poll(taskId), { status: "running" });
});

test("mock video：篡改 taskId 时间戳（>5s 前）直接走 succeeded 分支", async () => {
  const p = createMockVideoProvider();
  const old = `mock-v-${Date.now() - 10_000}-abcdef123456`;
  const r = await p.poll(old);
  assert.equal(r.status, "succeeded");
  assert.equal(r.videoUrl, MOCK_VIDEO_DATA_URL);
  assert.ok(r.videoUrl!.startsWith("data:video/mp4;base64,"));
  // data: URL 可被 Node fetch 真实取回（转存链路依赖此行为）
  const res = await fetch(r.videoUrl!);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.length > 0);
  assert.equal(buf.subarray(4, 8).toString(), "ftyp"); // MP4 头
});

test("mock video：非法 taskId 返回 failed", async () => {
  const p = createMockVideoProvider();
  const r = await p.poll("not-a-mock-id");
  assert.equal(r.status, "failed");
  assert.ok(r.error);
});

test("mock image：onImageReady 回调路径，succeeded 返回 imagePath", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const p = createMockImageProvider();
    const received: string[] = [];
    const { taskId } = await p.submit({
      ...BASE_INPUT,
      onImageReady: async (b64) => {
        received.push(b64);
        return "assets/generated/images/7/mock.png";
      },
    });
    assert.match(taskId, /^mock-i-\d+-[0-9a-f]+$/);
    assert.deepEqual(await p.poll(taskId), { status: "running" });

    // 时间前进 3s（>2s 阈值），走 succeeded + 回调
    mock.timers.setTime(Date.now() + 3_000);
    const r = await p.poll(taskId);
    assert.equal(r.status, "succeeded");
    assert.equal(r.imagePath, "assets/generated/images/7/mock.png");
    assert.equal(received.length, 1);
    // 回调收到的是 1x1 PNG 常量
    const png = Buffer.from(received[0], "base64");
    assert.equal(png.subarray(1, 4).toString(), "PNG");
  } finally {
    mock.timers.reset();
  }
});

test("mock image：未注入 onImageReady 时返回 imageBase64 兜底", async () => {
  const p = createMockImageProvider();
  const old = `mock-i-${Date.now() - 5_000}-abcdef123456`;
  const r = await p.poll(old);
  assert.equal(r.status, "succeeded");
  assert.ok(r.imageBase64);
  assert.equal(Buffer.from(r.imageBase64!, "base64").subarray(1, 4).toString(), "PNG");
});

test("mock image：prompt 带 [mock-fail:原因] → poll 判死并透传该原因", async () => {
  const p = createMockImageProvider();
  const { taskId } = await p.submit({
    ...BASE_INPUT,
    prompt: "一只猫 [mock-fail:当前分组上游负载已饱和，请稍后再试]",
  });
  assert.deepEqual(await p.poll(taskId), { status: "running" });
  // 用篡改时间戳的旧 id 不行（失败注入在进程内 Map），直接等 2s+
  await new Promise((r) => setTimeout(r, 2_100));
  const r = await p.poll(taskId);
  assert.equal(r.status, "failed");
  assert.equal(r.error, "当前分组上游负载已饱和，请稍后再试");
  assert.equal(r.errorKind, "http");
  // 结局只取一次：再次 poll 走成功兜底（Map 已删）
  const r2 = await p.poll(taskId);
  assert.equal(r2.status, "succeeded");
});

test("mock video：prompt 带 [mock-fail]（无原因）→ 判死带默认原因", async () => {
  const p = createMockVideoProvider();
  const { taskId } = await p.submit({ ...BASE_INPUT, prompt: "猫 [mock-fail]" });
  await new Promise((r) => setTimeout(r, 5_100));
  const r = await p.poll(taskId);
  assert.equal(r.status, "failed");
  assert.equal(r.error, "mock 指定失败");
});
