import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/config";
import { createNanoBanana3Provider } from "../src/providers/nanoBanana3";
import type { SubmitInput } from "../src/providers/types";

const SVG_B64 = Buffer.from('<svg><g><text>BANANA</text></g></svg>').toString("base64");
const PNG_B64 = "iVBORw0KGgo=";

function config(): AppConfig {
  return { laozhang: { apiKey: "test-key", baseUrl: "https://api.example/v1" } } as AppConfig;
}

function input(over: Partial<SubmitInput> = {}): SubmitInput {
  return {
    mode: "reference",
    prompt: "咖啡节海报",
    media: [],
    model: "gemini-nano-banana-3",
    resolution: "720P",
    ratio: "adaptive",
    duration: -1,
    audio: false,
    promptExtend: false,
    watermark: false,
    imageSize: "1K",
    imageQuality: "high",
    imageOutputFormat: "jpeg",
    imageComplexity: "medium",
    imageAspectRatio: "1:1",
    imageBackground: "auto",
    ...over,
  };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("Nano Banana 3 分层 SVG 使用原生任务并保存 SVG 与 PNG 预览", async (t) => {
  let request: { url: string; init?: RequestInit } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    request = { url: String(url), init };
    return Response.json({
      candidates: [{ content: { parts: [
        { inlineData: { mimeType: "image/svg+xml", data: SVG_B64 } },
        { inlineData: { mimeType: "image/png", data: PNG_B64 } },
      ] } }],
    });
  });
  const provider = createNanoBanana3Provider(config());
  let keys: string[] = [];
  const { taskId } = await provider.submit(input({
    imageOutputFormat: "svg",
    imageSize: "8K",
    onImagesReady: async (images) => {
      assert.deepEqual(images, [SVG_B64, PNG_B64]);
      keys = ["assets/generated/images/7/a.svg", "assets/generated/images/7/b.png"];
      return keys;
    },
  }));
  await settle();
  assert.equal(request?.url, "https://api.example/v1beta/models/gemini-nano-banana-3:generateContent");
  assert.equal(new Headers(request?.init?.headers).get("authorization"), "Bearer test-key");
  const body = JSON.parse(String(request?.init?.body));
  assert.deepEqual(body.generationConfig, {
    responseModalities: ["IMAGE", "TEXT"],
    imageConfig: { task: "svg_layering" },
    thinkingConfig: { thinkingLevel: "medium" },
  });
  assert.deepEqual(await provider.poll(taskId), { status: "succeeded", imagePaths: keys });
});

test("Nano Banana 3 位图分层追加分层指令并下载参考图原始 MIME", async (t) => {
  let body: {
    contents: { parts: { text?: string; inlineData?: { mimeType: string; data: string } }[] }[];
    generationConfig: {
      imageConfig: Record<string, unknown>;
      thinkingConfig: Record<string, unknown>;
    };
  } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "signed://reference") {
      return new Response(Buffer.from("jpeg"), { headers: { "content-type": "image/jpeg" } });
    }
    body = JSON.parse(String(init?.body));
    return Response.json({
      candidates: [{ content: { parts: [
        { inlineData: { mimeType: "image/jpeg", data: "background" } },
        { inlineData: { mimeType: "image/png", data: "layer-2" } },
        { inlineData: { mimeType: "image/png", data: "layer-3" } },
      ] } }],
    });
  });
  const provider = createNanoBanana3Provider(config());
  const { taskId } = await provider.submit(input({
    media: [{ type: "reference_image", url: "signed://reference" }],
    imageLayerCount: 3,
    imageSize: "2K",
    imageAspectRatio: "16:9",
    imageBackground: "opaque",
    imageComplexity: "minimal",
  }));
  await settle();
  assert.ok(body);
  const parts = body.contents[0].parts;
  assert.match(parts[0].text ?? "", /exactly 3 separate full-canvas registered layers/);
  assert.deepEqual(parts[1].inlineData, {
    mimeType: "image/jpeg",
    data: Buffer.from("jpeg").toString("base64"),
  });
  assert.deepEqual(body?.generationConfig.imageConfig, {
    aspectRatio: "16:9",
    imageSize: "2K",
    background: "opaque",
  });
  assert.deepEqual(body?.generationConfig.thinkingConfig, { thinkingLevel: "minimal" });
  const result = await provider.poll(taskId);
  assert.equal(result.status, "succeeded");
  assert.equal(result.imagesBase64?.length, 3);
});

test("Nano Banana 3 HTTP 200 空图片响应明确提示可能已计费", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ candidates: [] }));
  const provider = createNanoBanana3Provider(config());
  const { taskId } = await provider.submit(input());
  await settle();
  const result = await provider.poll(taskId);
  assert.equal(result.status, "failed");
  assert.equal(result.errorKind, "http");
  assert.match(result.error ?? "", /HTTP 200 仍可能已计费/);
});


test("Nano Banana 3 文生图与图生图共用 generateContent，仅 parts 是否含图片不同", async (t) => {
  const requests: {
    url: string;
    body: { contents: { parts: { text?: string; inlineData?: { mimeType: string } }[] }[] };
  }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "signed://reference") {
      return new Response(Buffer.from("png"), { headers: { "content-type": "image/png" } });
    }
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_B64 } }] } }],
    });
  });
  const provider = createNanoBanana3Provider(config());
  const textTask = await provider.submit(input({ prompt: "纯文本文生图" }));
  await settle();
  const editTask = await provider.submit(input({
    prompt: "基于参考图编辑",
    media: [{ type: "reference_image", url: "signed://reference" }],
  }));
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, requests[1].url);
  assert.match(requests[0].url, /gemini-nano-banana-3:generateContent$/);
  assert.deepEqual(requests[0].body.contents[0].parts, [{ text: "纯文本文生图" }]);
  assert.equal(requests[1].body.contents[0].parts[0].text, "基于参考图编辑");
  assert.equal(requests[1].body.contents[0].parts[1].inlineData?.mimeType, "image/png");
  await provider.poll(textTask.taskId);
  await provider.poll(editTask.taskId);
});
