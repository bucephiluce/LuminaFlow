import assert from "node:assert/strict";
import test from "node:test";
import { SESSION_COOKIE, type DbPool } from "@luminaflow/server";
import { buildApp } from "../src/app";
import { makeDeps, TEST_USER, validSessionCookie } from "./fakes";

function makeDb() {
  const connCalls: { sql: string; args?: unknown[] }[] = [];
  const db = {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT id FROM conversations")) return [[{ id: 1 }], []];
      return [[], []];
    },
    getConnection: async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      query: async (sql: string, args: unknown[]) => {
        connCalls.push({ sql, args });
        if (sql.includes("INSERT INTO generation_records")) {
          assert.equal((sql.match(/\?/g) ?? []).length, args.length, "INSERT 占位符与参数数量一致");
          return [{ insertId: 100 }, []];
        }
        return [{}, []];
      },
    }),
  } as unknown as DbPool;
  return { db, connCalls };
}

function post(payload: Record<string, unknown>) {
  return {
    method: "POST" as const,
    url: "/api/generations",
    headers: {
      cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}`,
      "content-type": "application/json",
    },
    payload: {
      conversationId: 1,
      creationType: "image",
      prompt: "测试图片",
      ...payload,
    },
  };
}

function depsWithDb(db: DbPool, onProvider?: (name: string) => void) {
  return makeDeps({
    db,
    providers: {
      get: (name) => {
        onProvider?.(name);
        return {} as never;
      },
      list: () => [],
    },
  });
}

function imageInsert(connCalls: { sql: string; args?: unknown[] }[]) {
  return connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!.args!;
}

test("图片默认模型为 2.6 Web，默认 PNG/high/auto", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const res = await app.inject(post({}));
  assert.equal(res.statusCode, 201);
  const args = imageInsert(connCalls);
  assert.equal(args[8], "gpt-image-2.6-web");
  assert.equal(args[16], "png");
  assert.equal(args[17], "high");
  assert.equal(args[20], "auto");
  await app.close();
});

test("2.6 Web GIF 新参数完整落库", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const res = await app.inject(
    post({
      imageSize: "1024x1024",
      imageOutputFormat: "gif",
      imageComplexity: "medium",
      imageFrameCount: 8,
      imageFrameDurationMs: 120,
    })
  );
  assert.equal(res.statusCode, 201);
  const args = imageInsert(connCalls);
  assert.deepEqual(args.slice(16, 21), ["gif", "medium", 8, 120, "auto"]);
  await app.close();
});

test("2.6 Web SVG 与 VIP 透明 PNG 可创建", async () => {
  const svgDb = makeDb();
  const svgApp = await buildApp(depsWithDb(svgDb.db));
  const svgRes = await svgApp.inject(
    post({ imageOutputFormat: "svg", imageComplexity: "low", imageSize: "1024x1024" })
  );
  assert.equal(svgRes.statusCode, 201);
  assert.deepEqual(imageInsert(svgDb.connCalls).slice(16, 18), ["svg", "low"]);
  await svgApp.close();

  const pngDb = makeDb();
  const pngApp = await buildApp(depsWithDb(pngDb.db));
  const pngRes = await pngApp.inject(
    post({
      model: "gpt-image-2.6-sunburst-vip",
      imageOutputFormat: "png",
      imageBackground: "transparent",
      imageSize: "1024x1024",
    })
  );
  assert.equal(pngRes.statusCode, 201);
  const args = imageInsert(pngDb.connCalls);
  assert.equal(args[16], "png");
  assert.equal(args[20], "transparent");
  await pngApp.close();
});

test("2.5 Web 透明 PNG 可创建并落库", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const res = await app.inject(
    post({
      model: "gpt-image-2.5-web",
      imageOutputFormat: "png",
      imageBackground: "transparent",
      imageSize: "1024x1024",
    })
  );
  assert.equal(res.statusCode, 201);
  const args = imageInsert(connCalls);
  assert.equal(args[8], "gpt-image-2.5-web");
  assert.equal(args[16], "png");
  assert.equal(args[20], "transparent");
  await app.close();
});

test("2.6 Web 图生 GIF 可创建并保留参考图", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const res = await app.inject(
    post({
      imageOutputFormat: "gif",
      imageSize: "1024x1024",
      mediaIds: [{ type: "reference_image", key: `assets/images/${TEST_USER.id}/ref.png` }],
    })
  );
  assert.equal(res.statusCode, 201);
  const args = imageInsert(connCalls);
  assert.equal(args[16], "gif");
  assert.match(String(args[7]), /reference_image/);
  await app.close();
});

test("Web 图生 SVG 与 VIP SVG 均在建单前拒绝", async () => {
  const cases = [
    post({
      imageOutputFormat: "svg",
      mediaIds: [{ type: "reference_image", key: `assets/images/${TEST_USER.id}/ref.png` }],
    }),
    post({ model: "gpt-image-2.6-flare-vip", imageOutputFormat: "svg" }),
  ];
  for (const options of cases) {
    const { db, connCalls } = makeDb();
    const app = await buildApp(depsWithDb(db));
    const res = await app.inject(options);
    assert.equal(res.statusCode, 400);
    assert.equal(connCalls.length, 0);
    await app.close();
  }
});

test("VIP GIF 尺寸与分尺寸帧数上限在建单前校验", async () => {
  const badSizeDb = makeDb();
  const badSizeApp = await buildApp(depsWithDb(badSizeDb.db));
  const badSize = await badSizeApp.inject(
    post({
      model: "gpt-image-2.6-flare-vip",
      imageOutputFormat: "gif",
      imageSize: "1024x1024",
    })
  );
  assert.equal(badSize.statusCode, 400);
  assert.match(badSize.json().error, /816x816/);
  await badSizeApp.close();

  const tooManyDb = makeDb();
  const tooManyApp = await buildApp(depsWithDb(tooManyDb.db));
  const tooMany = await tooManyApp.inject(
    post({
      model: "gpt-image-2.6-flare-vip",
      imageOutputFormat: "gif",
      imageSize: "1024x768",
      imageFrameCount: 10,
    })
  );
  assert.equal(tooMany.statusCode, 400);
  assert.match(tooMany.json().error, /2-9/);
  await tooManyApp.close();
});


test("HappyWan 两个模型均路由到 happywan，并支持 45 秒与原生 21:9", async () => {
  for (const model of ["happywan", "happywan-prime"]) {
    const { db, connCalls } = makeDb();
    let provider = "";
    const app = await buildApp(depsWithDb(db, (name) => { provider = name; }));
    const res = await app.inject(
      post({
        creationType: "video",
        model,
        duration: 45,
        ratio: "21:9",
        promptExtend: true,
        seed: 123,
      })
    );
    assert.equal(res.statusCode, 201);
    assert.equal(provider, "happywan");
    const args = imageInsert(connCalls);
    assert.equal(args[4], "happywan");
    assert.equal(args[8], model);
    assert.equal(args[9], "21:9");
    assert.equal(args[11], 45);
    assert.equal(args[13], 0);
    assert.equal(args[15], null);
    await app.close();
  }
});

test("HappyWan 支持 50 张参考图，拒绝文档与超过 45 秒的时长", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const mediaIds = Array.from({ length: 50 }, (_, i) => ({
    type: "reference_image",
    key: `assets/images/${TEST_USER.id}/ref-${i}.png`,
  }));
  const ok = await app.inject(
    post({ creationType: "video", model: "happywan-prime", duration: 45, mediaIds })
  );
  assert.equal(ok.statusCode, 201);
  assert.equal(JSON.parse(String(imageInsert(connCalls)[7])).length, 50);

  const tooLong = await app.inject(
    post({ creationType: "video", model: "happywan-prime", duration: 46 })
  );
  assert.equal(tooLong.statusCode, 400);
  assert.match(tooLong.json().error, /2-45/);

  const withDoc = await app.inject(
    post({
      creationType: "video",
      model: "happywan-prime",
      duration: 5,
      mediaIds: [{ type: "file", key: `assets/docs/${TEST_USER.id}/story.pdf` }],
    })
  );
  assert.equal(withDoc.statusCode, 400);
  assert.match(withDoc.json().error, /只支持参考图/);
  await app.close();
});

test("Wan3.0 仍限制最长 30 秒并使用 wan30 provider", async () => {
  const { db } = makeDb();
  let provider = "";
  const app = await buildApp(depsWithDb(db, (name) => { provider = name; }));
  const res = await app.inject(
    post({ creationType: "video", model: "wan3.0-video-prime", duration: 31 })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /2-30/);
  assert.equal(provider, "");
  await app.close();
});


test("Nano Banana 3 原生尺寸、思考级别、背景与三层拆解落库并分流", async () => {
  const { db, connCalls } = makeDb();
  let provider = "";
  const app = await buildApp(depsWithDb(db, (name) => { provider = name; }));
  const res = await app.inject(post({
    model: "gemini-nano-banana-3",
    imageSize: "4K",
    imageAspectRatio: "21:9",
    imageOutputFormat: "png",
    imageComplexity: "minimal",
    imageBackground: "opaque",
    imageLayerCount: 3,
  }));
  assert.equal(res.statusCode, 201);
  assert.equal(provider, "nanoBanana3");
  const args = imageInsert(connCalls);
  assert.equal(args[4], "nanoBanana3");
  assert.equal(args[8], "gemini-nano-banana-3");
  assert.deepEqual(args.slice(9, 12), ["4K", "high", -1]);
  assert.deepEqual(args.slice(16, 23), ["png", "minimal", null, null, "opaque", "21:9", 3]);
  await app.close();
});

test("Nano Banana 3 分层 SVG 固定 1K，拒绝 GIF 与位图分层混用", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const svg = await app.inject(post({
    model: "gemini-nano-banana-3",
    imageSize: "8K",
    imageAspectRatio: "16:9",
    imageOutputFormat: "svg",
  }));
  assert.equal(svg.statusCode, 201);
  const args = imageInsert(connCalls);
  assert.equal(args[9], "1K");
  assert.equal(args[16], "svg");
  assert.equal(args[21], null);
  assert.equal(args[22], null);

  const gif = await app.inject(post({
    model: "gemini-nano-banana-3",
    imageOutputFormat: "gif",
  }));
  assert.equal(gif.statusCode, 400);
  assert.match(gif.json().error, /不支持 GIF/);

  const mixed = await app.inject(post({
    model: "gemini-nano-banana-3",
    imageOutputFormat: "svg",
    imageLayerCount: 3,
  }));
  assert.equal(mixed.statusCode, 400);
  assert.match(mixed.json().error, /不能同时使用/);
  await app.close();
});

test("Nano Banana 3 允许 14 张参考图并拒绝第 15 张", async () => {
  const { db } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const mediaIds = Array.from({ length: 14 }, (_, i) => ({
    type: "reference_image",
    key: `assets/images/${TEST_USER.id}/nano-${i}.png`,
  }));
  const ok = await app.inject(post({ model: "gemini-nano-banana-3", mediaIds }));
  assert.equal(ok.statusCode, 201);
  const tooMany = await app.inject(post({
    model: "gemini-nano-banana-3",
    mediaIds: [...mediaIds, { type: "reference_image", key: `assets/images/${TEST_USER.id}/nano-14.png` }],
  }));
  assert.equal(tooMany.statusCode, 400);
  assert.match(tooMany.json().error, /最多 14 张/);
  await app.close();
});


test("视频未指定模型时默认 HappyWan Prime 并路由 happywan", async () => {
  const { db, connCalls } = makeDb();
  let provider = "";
  const app = await buildApp(depsWithDb(db, (name) => { provider = name; }));
  const res = await app.inject(post({ creationType: "video", duration: 5 }));
  assert.equal(res.statusCode, 201);
  assert.equal(provider, "happywan");
  const args = imageInsert(connCalls);
  assert.equal(args[4], "happywan");
  assert.equal(args[8], "happywan-prime");
  await app.close();
});


const KLING_MODEL = "kling/kling-v4.5-preview-video-generation";

test("Kling 4.5 文生视频：零素材 reference 归一为 text、固定有声并路由 kling", async () => {
  const { db, connCalls } = makeDb();
  let provider = "";
  const app = await buildApp(depsWithDb(db, (name) => { provider = name; }));
  const res = await app.inject(
    post({
      creationType: "video",
      model: KLING_MODEL,
      mode: "reference",
      prompt: "小猫在月光下奔跑",
      ratio: "21:9",
      resolution: "480P",
      duration: 45,
      audio: false,
      promptExtend: true,
      seed: 123,
      watermark: true,
    })
  );
  assert.equal(res.statusCode, 201);
  assert.equal(provider, "kling");
  const args = imageInsert(connCalls);
  assert.equal(args[4], "kling");
  assert.equal(args[5], "text");
  assert.equal(args[7], "[]");
  assert.equal(args[8], KLING_MODEL);
  assert.equal(args[9], "21:9");
  assert.equal(args[10], "480P");
  assert.equal(args[11], 45);
  assert.equal(args[12], 1); // Kling 固定有声
  assert.equal(args[13], 0); // 不支持智能改写
  assert.equal(args[14], 1); // 水印透传
  assert.equal(args[15], null); // 不传 seed
  await app.close();
});

test("Kling 4.5 首尾帧：仅首帧可建，缺省分辨率回落 1080P、缺省时长回落 5 秒", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const res = await app.inject(
    post({
      creationType: "video",
      model: KLING_MODEL,
      mode: "frames",
      prompt: "让画面动起来",
      mediaIds: [{ type: "first_frame", key: `assets/images/${TEST_USER.id}/first.png` }],
    })
  );
  assert.equal(res.statusCode, 201);
  const args = imageInsert(connCalls);
  assert.equal(args[5], "frames");
  assert.deepEqual(JSON.parse(String(args[7])), [
    { type: "first_frame", key: `assets/images/${TEST_USER.id}/first.png` },
  ]);
  assert.equal(args[10], "1080P");
  assert.equal(args[11], 5);
  await app.close();
});

test("Kling 4.5 不支持的分辨率/时长/参考模式/素材组合返回 400", async () => {
  const { db } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const base = { creationType: "video", model: KLING_MODEL, prompt: "测试" };
  const frame = (type: string, name: string) => ({
    type,
    key: `assets/images/${TEST_USER.id}/${name}.png`,
  });

  const badDur1 = await app.inject(post({ ...base, duration: -1 }));
  assert.equal(badDur1.statusCode, 400);
  assert.match(badDur1.json().error, /3-45/);
  const badDur2 = await app.inject(post({ ...base, duration: 2 }));
  assert.equal(badDur2.statusCode, 400);
  assert.match(badDur2.json().error, /3-45/);
  const badDur3 = await app.inject(post({ ...base, duration: 46 }));
  assert.equal(badDur3.statusCode, 400);

  const badRes = await app.inject(post({ ...base, duration: 5, resolution: "720P" }));
  assert.equal(badRes.statusCode, 400);
  assert.match(badRes.json().error, /480P/);

  const refMode = await app.inject(
    post({
      ...base,
      duration: 5,
      mode: "reference",
      mediaIds: [frame("reference_image", "ref")],
    })
  );
  assert.equal(refMode.statusCode, 400);
  assert.match(refMode.json().error, /不支持全能参考/);

  const onlyLast = await app.inject(
    post({
      ...base,
      duration: 5,
      mode: "frames",
      mediaIds: [frame("last_frame", "last")],
    })
  );
  assert.equal(onlyLast.statusCode, 400);
  assert.match(onlyLast.json().error, /首帧/);

  const twoFirst = await app.inject(
    post({
      ...base,
      duration: 5,
      mode: "frames",
      mediaIds: [frame("first_frame", "f1"), frame("first_frame", "f2")],
    })
  );
  assert.equal(twoFirst.statusCode, 400);
  assert.match(twoFirst.json().error, /各最多 1 张/);

  const noPrompt = await app.inject(
    post({ ...base, prompt: "", duration: 5, mode: "text", mediaIds: [] })
  );
  assert.equal(noPrompt.statusCode, 400);
  assert.match(noPrompt.json().error, /提示词/);

  await app.close();
});


function sampleTaskRow(over: Record<string, unknown> = {}) {
  return {
    id: 901,
    conversation_id: 1,
    agent_session_id: null,
    user_id: TEST_USER.id,
    creation_type: "video",
    provider: "kling",
    provider_task_id: "task-sample-1",
    sample_id: "sample-id-abc",
    draft_id: null,
    status: "succeeded",
    mode: "text",
    prompt: "原样片提示词",
    media: "[]",
    model: KLING_MODEL,
    ratio: "21:9",
    resolution: "480P",
    duration: 8,
    audio: 1,
    prompt_extend: 0,
    watermark: 1,
    seed: null,
    video_path: "assets/generated/videos/1/sample.mp4",
    error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...over,
  };
}

function makeConvertDraftDb(originRow: Record<string, unknown> | null) {
  const connCalls: { sql: string; args?: unknown[] }[] = [];
  let nextId = 950;
  const insertedRows = new Map<number, Record<string, unknown>>();
  const db = {
    query: async (sql: string, args?: unknown[]) => {
      if (sql.startsWith("SELECT * FROM generation_records WHERE id = ?")) {
        const rid = Number(args?.[0]);
        if (originRow && rid === Number(originRow.id)) return [[originRow], []];
        if (insertedRows.has(rid)) return [[insertedRows.get(rid)], []];
      }
      return [[], []];
    },
    getConnection: async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      query: async (sql: string, args: unknown[]) => {
        connCalls.push({ sql, args });
        if (sql.includes("INSERT INTO generation_records")) {
          assert.equal((sql.match(/\?/g) ?? []).length, args.length);
          const id = nextId++;
          insertedRows.set(
            id,
            sampleTaskRow({
              id,
              status: "queued",
              resolution: args[10],
              ratio: args[9],
              duration: args[11],
              watermark: args[14],
              draft_id: args[23],
              prompt: args[6],
              media: args[7],
              model: args[8],
              mode: args[5],
              video_path: null,
            })
          );
          return [{ insertId: id }, []];
        }
        return [{}, []];
      },
    }),
  } as unknown as DbPool;
  return { db, connCalls };
}

test("Kling 样片转正接口：校验源样片并创建 1080P + draft_id 独立任务", async () => {
  const { db, connCalls } = makeConvertDraftDb(sampleTaskRow());
  let provider = "";
  const app = await buildApp(depsWithDb(db, (name) => { provider = name; }));
  const res = await app.inject({
    method: "POST",
    url: "/api/generations/901/convert-draft",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 201);
  assert.equal(provider, "kling");
  const insert = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!;
  const args = insert.args!;
  assert.equal(args[4], "kling");
  assert.equal(args[5], "text");
  assert.equal(args[6], "原样片提示词"); // 库中保留样片提示词供卡片展示
  assert.equal(args[8], KLING_MODEL);
  assert.equal(args[9], "21:9"); // 比例沿用样片
  assert.equal(args[10], "1080P"); // 正片分辨率固定 1080P
  assert.equal(args[11], 8); // 时长沿用样片
  assert.equal(args[12], 1);
  assert.equal(args[13], 0);
  assert.equal(args[14], 1); // 水印沿用样片
  assert.equal(args[23], "sample-id-abc"); // draft_id 写入独立列
  assert.ok(connCalls.some((c) => c.sql.includes("INSERT INTO outbox_events")));
  assert.equal(res.json().tasks[0].params.draftId, "sample-id-abc");
  await app.close();
});

test("Kling 样片转正接口：非本人/不存在 404，非 480P 样片或非成功态/重复转正/非法 count 400", async () => {
  const cases: [Record<string, unknown> | null, number][] = [
    [null, 404],
    [sampleTaskRow({ user_id: 999 }), 404],
    [sampleTaskRow({ model: "wan3.0-video" }), 400],
    [sampleTaskRow({ status: "running" }), 400],
    [sampleTaskRow({ resolution: "1080P" }), 400],
    [sampleTaskRow({ sample_id: null }), 400],
    [sampleTaskRow({ draft_id: "prev-draft" }), 400],
  ];
  for (const [row, expectedStatus] of cases) {
    const { db, connCalls } = makeConvertDraftDb(row);
    const app = await buildApp(depsWithDb(db));
    const res = await app.inject({
      method: "POST",
      url: "/api/generations/901/convert-draft",
      headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
    });
    assert.equal(res.statusCode, expectedStatus);
    assert.equal(connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records")).length, 0);
    await app.close();
  }

  const { db } = makeConvertDraftDb(sampleTaskRow());
  const app = await buildApp(depsWithDb(db));
  for (const count of [0, 5, 1.5]) {
    const res = await app.inject({
      method: "POST",
      url: "/api/generations/901/convert-draft",
      headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}`, "content-type": "application/json" },
      payload: JSON.stringify({ count }),
    });
    assert.equal(res.statusCode, 400);
  }
  await app.close();
});


const PIXVERSE_MODEL = "pixverse/pixverse-v7-r2v";

function pvMedia(type: string, name: string) {
  const dir = type === "reference_video" ? "videos" : type === "reference_audio" ? "audios" : type === "file" ? "docs" : "images";
  return { type, key: `assets/${dir}/${TEST_USER.id}/${name}` };
}

test("PixVerse V7 全能参考：图/视频/音频混传、2K/3:2/60秒/seed 落库并路由 pixverse", async () => {
  const { db, connCalls } = makeDb();
  let provider = "";
  const app = await buildApp(depsWithDb(db, (name) => { provider = name; }));
  const res = await app.inject(
    post({
      creationType: "video",
      model: PIXVERSE_MODEL,
      mode: "reference",
      prompt: "让图1的角色跳起舞来",
      mediaIds: [
        pvMedia("reference_image", "a.png"),
        pvMedia("reference_video", "b.mp4"),
        pvMedia("reference_audio", "c.mp3"),
      ],
      ratio: "3:2",
      resolution: "2K",
      duration: 60,
      audio: false,
      promptExtend: true,
      seed: 12345,
      watermark: true,
    })
  );
  assert.equal(res.statusCode, 201);
  assert.equal(provider, "pixverse");
  const args = imageInsert(connCalls);
  assert.equal(args[4], "pixverse");
  assert.equal(args[5], "reference");
  assert.deepEqual(JSON.parse(String(args[7])), [
    pvMedia("reference_image", "a.png"),
    pvMedia("reference_video", "b.mp4"),
    pvMedia("reference_audio", "c.mp3"),
  ]);
  assert.equal(args[8], PIXVERSE_MODEL);
  assert.equal(args[9], "3:2");
  assert.equal(args[10], "2K");
  assert.equal(args[11], 60);
  assert.equal(args[12], 0); // audio 可关（有声无声同价）
  assert.equal(args[13], 0); // 不支持智能改写
  assert.equal(args[14], 1); // 水印透传
  assert.equal(args[15], 12345); // seed 支持
  assert.equal(args[23], null); // 非样片转正任务 draft_id 为空
  await app.close();
});

test("PixVerse V7 缺省参数默认 720P / 5 秒 / 16:9，支持纯音频参考（具体比例）", async () => {
  const { db, connCalls } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const res = await app.inject(
    post({
      creationType: "video",
      model: PIXVERSE_MODEL,
      prompt: "跟着这段旋律生成画面",
      mediaIds: [pvMedia("reference_audio", "voice.mp3")],
    })
  );
  assert.equal(res.statusCode, 201);
  const args = imageInsert(connCalls);
  assert.equal(args[9], "16:9");
  assert.equal(args[10], "720P");
  assert.equal(args[11], 5);
  assert.equal(args[12], 1);
  assert.equal(args[15], null);
  await app.close();
});

test("PixVerse V7 非法模式/素材/比例/分辨率/时长/seed 组合返回 400", async () => {
  const { db } = makeDb();
  const app = await buildApp(depsWithDb(db));
  const img = (n: string) => pvMedia("reference_image", `${n}.png`);
  const vid = (n: string) => pvMedia("reference_video", `${n}.mp4`);
  const aud = (n: string) => pvMedia("reference_audio", `${n}.mp3`);
  const base = { creationType: "video", model: PIXVERSE_MODEL, mode: "reference", prompt: "测试提示词" };

  const cases: { payload: Record<string, unknown>; pattern: RegExp }[] = [
    { payload: { ...base, mode: "text", mediaIds: [img("a")] }, pattern: /全能参考/ },
    { payload: { ...base, mode: "text", mediaIds: [] }, pattern: /全能参考/ },
    { payload: { ...base, mode: "frames", mediaIds: [{ type: "first_frame", key: `assets/images/${TEST_USER.id}/f.png` }] }, pattern: /全能参考/ },
    { payload: { ...base, mediaIds: [] }, pattern: /至少上传 1 个参考素材/ },
    { payload: { ...base, prompt: "  ", mediaIds: [img("a")] }, pattern: /必须填写提示词/ },
    { payload: { ...base, mediaIds: [img("a"), pvMedia("file", "d.pdf")] }, pattern: /只支持参考图\/参考视频\/参考音频/ },
    { payload: { ...base, mediaIds: [{ type: "link", url: "https://example.com" }] }, pattern: /只支持参考图\/参考视频\/参考音频/ },
    { payload: { ...base, mediaIds: Array.from({ length: 31 }, (_, i) => img(`i${i}`)) }, pattern: /最多 30/ },
    { payload: { ...base, mediaIds: Array.from({ length: 6 }, (_, i) => vid(`v${i}`)) }, pattern: /最多 5/ },
    { payload: { ...base, mediaIds: Array.from({ length: 6 }, (_, i) => aud(`u${i}`)) }, pattern: /最多 5/ },
    { payload: { ...base, mediaIds: [img("a")], resolution: "4K" }, pattern: /480P\/720P\/1080P\/2K/ },
    { payload: { ...base, mediaIds: [img("a")], resolution: "720p" }, pattern: /480P\/720P\/1080P\/2K/ },
    { payload: { ...base, mediaIds: [img("a")], duration: -1 }, pattern: /3-60/ },
    { payload: { ...base, mediaIds: [img("a")], duration: 2 }, pattern: /3-60/ },
    { payload: { ...base, mediaIds: [img("a")], duration: 61 }, pattern: /3-60/ },
    { payload: { ...base, mediaIds: [img("a")], duration: 3.5 }, pattern: /3-60/ },
    { payload: { ...base, mediaIds: [aud("only")], ratio: "adaptive" }, pattern: /纯音频参考不支持自适应/ },
    { payload: { ...base, mediaIds: [img("a")], seed: 2147483648 }, pattern: /seed/ },
    { payload: { ...base, mediaIds: [img("a")], seed: -2 }, pattern: /seed/ },
  ];
  for (const c of cases) {
    const res = await app.inject(post(c.payload));
    assert.equal(res.statusCode, 400, JSON.stringify(c.payload));
    assert.match(res.json().error, c.pattern);
  }

  // 上限边界合法：30 图 + 5 视频 + 5 音频（共 40 个参考素材）可提交，duration 3 秒合法
  const okBoundary = await app.inject(
    post({
      ...base,
      duration: 3,
      resolution: "480P",
      ratio: "2:3",
      mediaIds: [
        ...Array.from({ length: 30 }, (_, i) => img(`ok${i}`)),
        ...Array.from({ length: 5 }, (_, i) => vid(`okv${i}`)),
        ...Array.from({ length: 5 }, (_, i) => aud(`oku${i}`)),
      ],
    })
  );
  assert.equal(okBoundary.statusCode, 201);

  // 非 PixVerse 模型不开放 2K / 3:2：2K 回落 720P、3:2 回落 16:9（与既有白名单回落行为一致）
  const happy = await app.inject(
    post({
      creationType: "video",
      model: "happywan-prime",
      mode: "reference",
      prompt: "测试",
      resolution: "2K",
      ratio: "3:2",
      duration: 5,
    })
  );
  assert.equal(happy.statusCode, 201);
  await app.close();
});
