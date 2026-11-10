import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/config";
import { createGptImage2Provider } from "../src/providers/gptImage2";
import type { SubmitInput } from "../src/providers/types";

const PNG_B64 = "iVBORw0KGgo=";
const GIF_B64 = "R0lGODlh";
const SVG_B64 = Buffer.from("<svg></svg>").toString("base64");

function input(over: Partial<SubmitInput> = {}): SubmitInput {
  return {
    mode: "reference",
    prompt: "测试",
    media: [],
    model: "gpt-image-2.6-web",
    resolution: "720P",
    ratio: "adaptive",
    duration: -1,
    audio: false,
    promptExtend: false,
    watermark: false,
    imageSize: "1024x1024",
    imageQuality: "high",
    ...over,
  };
}

function config(): AppConfig {
  return { laozhang: { apiKey: "test-key", baseUrl: "https://api.example/v1" } } as AppConfig;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("2.6 Web GIF：complexity、输出格式与帧参数进入 generations JSON", async (t) => {
  let request: { url: string; init?: RequestInit } | undefined;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    request = { url: String(url), init };
    return Response.json({ data: [{ b64_json: GIF_B64 }] });
  });
  const provider = createGptImage2Provider(config());
  let saved = "";
  const { taskId } = await provider.submit(
    input({
      imageOutputFormat: "gif",
      imageComplexity: "medium",
      imageFrameCount: 8,
      imageFrameDurationMs: 120,
      onImageReady: async (b64) => {
        saved = b64;
        return "assets/generated/images/7/a.gif";
      },
    })
  );
  await settle();
  assert.equal(request?.url, "https://api.example/v1/images/generations");
  const body = JSON.parse(String(request?.init?.body));
  assert.deepEqual(body, {
    model: "gpt-image-2.6-web",
    prompt: "测试",
    size: "1024x1024",
    quality: "high",
    response_format: "b64_json",
    output_format: "gif",
    complexity: "medium",
    frame_count: 8,
    frame_duration_ms: 120,
  });
  assert.equal(saved, GIF_B64);
  assert.deepEqual(await provider.poll(taskId), {
    status: "succeeded",
    imagePath: "assets/generated/images/7/a.gif",
  });
});

test("2.6 VIP 图生 GIF：参数进入 edits multipart", async (t) => {
  let form: FormData | undefined;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "signed://reference") {
      return new Response(Buffer.from("reference"));
    }
    form = init?.body as FormData;
    return Response.json({ data: [{ b64_json: GIF_B64 }] });
  });
  const provider = createGptImage2Provider(config());
  const { taskId } = await provider.submit(
    input({
      model: "gpt-image-2.6-flare-vip",
      media: [{ type: "reference_image", url: "signed://reference" }],
      imageSize: "816x816" as SubmitInput["imageSize"],
      imageOutputFormat: "gif",
      imageComplexity: "low",
      imageFrameCount: 8,
      imageFrameDurationMs: 120,
    })
  );
  await settle();
  assert.equal(form?.get("output_format"), "gif");
  assert.equal(form?.get("complexity"), "low");
  assert.equal(form?.get("frame_count"), "8");
  assert.equal(form?.get("frame_duration_ms"), "120");
  assert.equal(form?.get("size"), "816x816");
  assert.equal((await provider.poll(taskId)).status, "succeeded");
});

test("2.6 Web 图生 GIF：走 edits multipart 并透传帧参数", async (t) => {
  let url = "";
  let form: FormData | undefined;
  t.mock.method(globalThis, "fetch", async (inputUrl: string | URL | Request, init?: RequestInit) => {
    if (String(inputUrl) === "signed://reference") {
      return new Response(Buffer.from("reference"));
    }
    url = String(inputUrl);
    form = init?.body as FormData;
    return Response.json({ data: [{ b64_json: GIF_B64 }] });
  });
  const provider = createGptImage2Provider(config());
  const { taskId } = await provider.submit(
    input({
      media: [{ type: "reference_image", url: "signed://reference" }],
      imageOutputFormat: "gif",
      imageComplexity: "medium",
      imageFrameCount: 4,
      imageFrameDurationMs: 120,
    })
  );
  await settle();
  assert.equal(url, "https://api.example/v1/images/edits");
  assert.equal(form?.get("output_format"), "gif");
  assert.equal(form?.get("complexity"), "medium");
  assert.equal(form?.get("frame_count"), "4");
  assert.equal(form?.get("frame_duration_ms"), "120");
  assert.equal((await provider.poll(taskId)).status, "succeeded");
});

test("透明 PNG 与 2.6 Web SVG 参数正确透传", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return Response.json({
      data: [{ b64_json: body.output_format === "svg" ? SVG_B64 : PNG_B64 }],
    });
  });
  const provider = createGptImage2Provider(config());
  const png = await provider.submit(
    input({
      model: "gpt-image-2.6-sunburst-vip",
      imageOutputFormat: "png",
      imageBackground: "transparent",
    })
  );
  await settle();
  assert.equal((await provider.poll(png.taskId)).status, "succeeded");
  const svg = await provider.submit(input({ imageOutputFormat: "svg", imageComplexity: "high" }));
  await settle();
  assert.equal((await provider.poll(svg.taskId)).status, "succeeded");
  assert.equal(bodies[0].background, "transparent");
  assert.equal(bodies[0].output_format, "png");
  assert.equal(bodies[1].output_format, "svg");
  assert.equal(bodies[1].complexity, "high");
});

test("上游返回 URL 时下载产物并转为 base64", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    if (String(url) === "https://cdn.example/a.svg") return new Response(SVG);
    return Response.json({ data: [{ url: "https://cdn.example/a.svg" }] });
  });
  const provider = createGptImage2Provider(config());
  const { taskId } = await provider.submit(input({ imageOutputFormat: "svg" }));
  await settle();
  const result = await provider.poll(taskId);
  assert.equal(result.status, "succeeded");
  assert.equal(result.imageBase64, SVG_B64);
});

const SVG = Buffer.from("<svg></svg>");
