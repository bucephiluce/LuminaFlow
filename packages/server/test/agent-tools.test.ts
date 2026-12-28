// agent 工具集单测：fake db/oss 注入，验证归属校验、数量上限、参数容错与调用留痕。

import assert from "node:assert/strict";
import { test } from "node:test";
import type OSS from "ali-oss";
import type { DbPool } from "../src/db";
import { buildAgentTools, type AgentToolDeps } from "../src/agent/tools";
import type { AppConfig } from "../src/config";

const USER_ID = 7;
const SESSION_ID = 42;

/** fake db：pool.query 走 handler；getConnection 返回记录型事务连接（dispatchGenerationTx 用） */
function makeFakeDb(opts?: {
  onQuery?: (sql: string, args: unknown[]) => unknown;
}): {
  db: DbPool;
  poolCalls: { sql: string; args: unknown[] }[];
  connCalls: { sql: string; args: unknown[] }[];
} {
  const poolCalls: { sql: string; args: unknown[] }[] = [];
  const connCalls: { sql: string; args: unknown[] }[] = [];
  let insertSeq = 100;
  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: async (sql: string, args: unknown[]) => {
      connCalls.push({ sql, args });
      if (sql.includes("INSERT INTO generation_records")) {
        return [{ insertId: insertSeq++ }, []];
      }
      return [{}, []];
    },
  };
  const db = {
    query: async (sql: string, args: unknown[]) => {
      poolCalls.push({ sql, args });
      return [opts?.onQuery?.(sql, args) ?? [], []];
    },
    getConnection: async () => conn,
  } as unknown as DbPool;
  return { db, poolCalls, connCalls };
}

function makeOss(getContent?: Buffer): OSS {
  return {
    get: async () => ({ content: getContent ?? Buffer.from("文件内容", "utf8") }),
    list: async () => ({ prefixes: [], objects: [] }),
  } as unknown as OSS;
}

function makeDeps(over: Partial<AgentToolDeps> = {}): AgentToolDeps {
  const { db } = makeFakeDb();
  return {
    db,
    oss: makeOss(),
    signUrl: (key) => `signed://${key}`,
    config: {} as AppConfig,
    userId: USER_ID,
    sessionId: SESSION_ID,
    modelPrefs: { imageModel: "gpt-image-2-vip", videoModel: "wan3.0-video" },
    ...over,
  };
}

function findTool(tools: ReturnType<typeof buildAgentTools>, name: string) {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `工具 ${name} 应存在`);
  return t!;
}

/** 从 pool 调用里取最后一条 agent_tool_calls 留痕的 args */
function lastToolCallRecord(poolCalls: { sql: string; args: unknown[] }[]) {
  const c = [...poolCalls].reverse().find((x) => x.sql.includes("agent_tool_calls"));
  assert.ok(c, "应有工具留痕");
  return c!.args as (string | number | null)[];
}

test("read_asset：越权 key 被拒（返回 error + failed 留痕）", async () => {
  const { db, poolCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "read_asset").invoke({ key: "assets/images/8/other.png" })) as string
  );
  assert.match(out.error, /无权读取/);
  const rec = lastToolCallRecord(poolCalls);
  assert.equal(rec[2], "read_asset");
  assert.equal(rec[5], "failed");
});

test("read_asset：文本资产返回内容，超 32KB 截断", async () => {
  const big = Buffer.from("长".repeat(40 * 1024), "utf8");
  const tools = buildAgentTools(makeDeps({ oss: makeOss(big) }));
  const out = JSON.parse(
    (await findTool(tools, "read_asset").invoke({ key: "assets/docs/7/notes.md" })) as string
  );
  assert.equal(out.type, "text");
  assert.equal(out.truncated, true);
  assert.equal(out.content.length, 32 * 1024);
});

test("read_asset：图片资产返回签名 URL 与提示说明", async () => {
  const tools = buildAgentTools(makeDeps());
  const out = JSON.parse(
    (await findTool(tools, "read_asset").invoke({ key: "assets/images/7/a.png" })) as string
  );
  assert.equal(out.type, "image");
  assert.equal(out.url, "signed://assets/images/7/a.png");
  assert.match(out.note, /无法通过本工具查看图片/);
});

test("create_image_tasks：正常创建（conversationId=null + agentSessionId 落库）并留痕", async () => {
  const { db, poolCalls, connCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "create_image_tasks").invoke({
      items: [{ prompt: "一只猫", imageSize: "1024x1024", imageQuality: "low" }],
    })) as string
  );
  assert.deepEqual(out.recordIds, [100]);
  const insert = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!;
  const args = insert.args as unknown[];
  assert.equal(args[0], null); // conversation_id
  assert.equal(args[1], SESSION_ID); // agent_session_id
  assert.equal(args[3], "image");
  assert.equal(args[8], "gpt-image-2-vip");
  assert.equal(args[9], "1024x1024"); // imageSize 落 ratio 列
  assert.equal(args[10], "low"); // imageQuality 落 resolution 列
  // agent_sessions.updated_at 被触动
  assert.ok(connCalls.some((c) => c.sql.includes("UPDATE agent_sessions")));
  const rec = lastToolCallRecord(poolCalls);
  assert.equal(rec[2], "create_image_tasks");
  assert.equal(rec[5], "succeeded");
});

test("create_image_tasks：超 8 个被 schema 拒绝", async () => {
  const tools = buildAgentTools(makeDeps());
  const items = Array.from({ length: 9 }, (_, i) => ({ prompt: `p${i}` }));
  await assert.rejects(() =>
    findTool(tools, "create_image_tasks").invoke({ items })
  );
});

test("create_image_tasks：非法尺寸/质量容错回落默认", async () => {
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  await findTool(tools, "create_image_tasks").invoke({
    items: [{ prompt: "猫", imageSize: "999x999", imageQuality: "ultra" }],
  });
  const args = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[9], "1536x1024"); // 非法尺寸回落默认
  assert.equal(args[10], "high"); // 非法质量回落默认
});

test("create_image_tasks：五档质量仅用于两个 2.5 VIP 模型", async () => {
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(
    makeDeps({
      db,
      modelPrefs: { imageModel: "gpt-image-2.5-flare-vip", videoModel: "wan3.0-video-prime" },
    })
  );
  await findTool(tools, "create_image_tasks").invoke({
    items: [
      { prompt: "猫", imageQuality: "xhigh" },
      { prompt: "狗", imageQuality: "max" },
    ],
  });
  const vipInserts = connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records"));
  assert.deepEqual(vipInserts.map((c) => c.args[10]), ["xhigh", "max"]);

  const { db: legacyDb, connCalls: legacyCalls } = makeFakeDb();
  const legacyTools = buildAgentTools(makeDeps({ db: legacyDb }));
  await findTool(legacyTools, "create_image_tasks").invoke({
    items: [{ prompt: "猫", imageQuality: "max" }],
  });
  const legacyInsert = legacyCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!;
  assert.equal(legacyInsert.args[10], "high");
});

test("create_image_tasks：无参考图参数（文生图），media 恒为空", async () => {
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  // 即使误传 referenceAssetKeys，zod schema 也会剥掉（文生图工具不接收参考图）
  const out = JSON.parse(
    (await findTool(tools, "create_image_tasks").invoke({
      items: [{ prompt: "一只猫", referenceAssetKeys: ["assets/images/7/a.png"] }],
    })) as string
  );
  assert.deepEqual(out.recordIds, [100]);
  const args = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[7], "[]"); // media 恒为空（文生图端点）
});

test("edit_image_tasks：参考图转 MediaRef 落 media（图生图/改图链路）", async () => {
  const { db, poolCalls, connCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "edit_image_tasks").invoke({
      items: [{ prompt: "基于图1重绘", referenceAssetKeys: ["assets/images/7/a.png"] }],
    })) as string
  );
  assert.deepEqual(out.recordIds, [100]);
  const args = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(
    args[7],
    JSON.stringify([{ type: "reference_image", key: "assets/images/7/a.png" }])
  );
  assert.equal(lastToolCallRecord(poolCalls)[2], "edit_image_tasks"); // 留痕工具名
});

test("edit_image_tasks：缺 referenceAssetKeys 被 schema 拒绝（图生图必传参考图）", async () => {
  const tools = buildAgentTools(makeDeps());
  await assert.rejects(() =>
    findTool(tools, "edit_image_tasks").invoke({ items: [{ prompt: "猫" }] })
  );
  await assert.rejects(() =>
    findTool(tools, "edit_image_tasks").invoke({
      items: [{ prompt: "猫", referenceAssetKeys: [] }],
    })
  );
});

test("edit_image_tasks：参考图超 5 张被 schema 拒绝", async () => {
  const tools = buildAgentTools(makeDeps());
  const keys = Array.from({ length: 6 }, (_, i) => `assets/images/7/${i}.png`);
  await assert.rejects(() =>
    findTool(tools, "edit_image_tasks").invoke({
      items: [{ prompt: "猫", referenceAssetKeys: keys }],
    })
  );
});

test("edit_image_tasks：越权参考图被拒（error + failed 留痕，不落任务）", async () => {
  const { db, poolCalls, connCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "edit_image_tasks").invoke({
      items: [{ prompt: "猫", referenceAssetKeys: ["assets/images/8/other.png"] }],
    })) as string
  );
  assert.match(out.error, /非法的素材 key/);
  assert.equal(connCalls.length, 0); // 未落任何任务
  assert.equal(lastToolCallRecord(poolCalls)[5], "failed");
});

test("create_video_tasks：越权参考资产被拒（error + failed 留痕）", async () => {
  const { db, poolCalls, connCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "create_video_tasks").invoke({
      items: [{ prompt: "猫在跑", referenceAssetKeys: ["assets/images/8/other.png"] }],
    })) as string
  );
  assert.match(out.error, /非法的素材 key/);
  assert.equal(connCalls.length, 0); // 未落任何任务
  assert.equal(lastToolCallRecord(poolCalls)[5], "failed");
});

test("create_video_tasks：参考资产转 MediaRef，非法参数容错回落", async () => {
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "create_video_tasks").invoke({
      items: [
        {
          prompt: "猫在跑",
          referenceAssetKeys: ["assets/images/7/a.png"],
          ratio: "3:2", // 非法 → 16:9
          resolution: "4K", // 非法 → 720P
          duration: 99, // 非法 → -1
        },
      ],
    })) as string
  );
  assert.equal(out.recordIds.length, 1);
  const args = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[3], "video");
  assert.equal(args[5], "reference"); // 有素材 → reference 模式
  assert.deepEqual(JSON.parse(args[7] as string), [
    { type: "reference_image", key: "assets/images/7/a.png" },
  ]);
  assert.equal(args[8], "wan3.0-video");
  assert.equal(args[9], "16:9");
  assert.equal(args[10], "720P");
  assert.equal(args[11], -1);
});

test("get_task_status：SQL 强制本 session 条件，返回映射字段", async () => {
  const row = {
    id: 55,
    user_id: USER_ID,
    conversation_id: null,
    agent_session_id: SESSION_ID,
    creation_type: "image",
    provider: "gptImage2",
    provider_task_id: null,
    status: "succeeded",
    mode: "reference",
    prompt: "猫",
    media: "[]",
    model: "gpt-image-2-vip",
    ratio: "1024x1024",
    resolution: "high",
    duration: -1,
    audio: 0,
    prompt_extend: 0,
    watermark: 0,
    seed: null,
    video_path: "assets/generated/images/7/ab.png",
    error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
  };
  const { db, poolCalls } = makeFakeDb({ onQuery: () => [row] });
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "get_task_status").invoke({ recordIds: [55] })) as string
  );
  const statusQuery = poolCalls.find((c) => c.sql.includes("generation_records"))!;
  assert.match(statusQuery.sql, /AND agent_session_id = \?/); // 只认本 session 任务
  assert.deepEqual(statusQuery.args, [55, SESSION_ID]);
  assert.deepEqual(out.tasks, [
    {
      id: 55,
      creationType: "image",
      status: "succeeded",
      videoKey: "assets/generated/images/7/ab.png",
    },
  ]);
});

test("list_skills / read_skill 走 OSS 技能存取", async () => {
  const SKILL_MD = "---\nname: n\ndescription: d\n---\n正文";
  const oss = {
    list: async () => ({ prefixes: ["skills/s1/"], objects: [] }),
    get: async () => ({ content: Buffer.from(SKILL_MD, "utf8") }),
  } as unknown as OSS;
  const tools = buildAgentTools(makeDeps({ oss }));
  const list = JSON.parse((await findTool(tools, "list_skills").invoke({})) as string);
  assert.deepEqual(list.skills, [{ slug: "s1", name: "n", description: "d" }]);
  const detail = JSON.parse(
    (await findTool(tools, "read_skill").invoke({ slug: "s1" })) as string
  );
  assert.equal(detail.body, "正文");
});

test("propose_script：draft 经 mergeSessionContext 落 context 并留痕", async () => {
  const { db, poolCalls } = makeFakeDb({
    onQuery: (sql) =>
      sql.startsWith("SELECT context") ? [{ context: '{"a":1}' }] : [],
  });
  const tools = buildAgentTools(makeDeps({ db }));
  const out = (await findTool(tools, "propose_script").invoke({
    scenes: [{ no: 1, title: "开场", description: "主角登场" }],
  })) as string;
  assert.match(out, /等待用户确认/);
  const update = poolCalls.find((c) => c.sql.startsWith("UPDATE agent_sessions SET context"))!;
  const written = JSON.parse(update.args[0] as string);
  assert.equal(written.a, 1); // 浅合并保留原键
  assert.equal(written.draft.type, "script");
  assert.equal(written.draft.data.scenes.length, 1);
  assert.equal(lastToolCallRecord(poolCalls)[5], "succeeded");
});

test("propose_video_plan：越权 referenceAssetKeys 被拒（不落 draft）", async () => {
  const { db, poolCalls } = makeFakeDb();
  const tools = buildAgentTools(makeDeps({ db }));
  const out = JSON.parse(
    (await findTool(tools, "propose_video_plan").invoke({
      items: [
        { key: "scene-1", prompt: "猫在跑", referenceAssetKeys: ["assets/images/8/x.png"] },
      ],
    })) as string
  );
  assert.match(out.error, /非法的素材 key/);
  assert.equal(
    poolCalls.filter((c) => c.sql.startsWith("UPDATE agent_sessions SET context")).length,
    0
  );
  assert.equal(lastToolCallRecord(poolCalls)[5], "failed");
});

test("create_image_tasks 默认值链：item 指定 > prefs（比例+清晰度档换算）> 系统默认", async () => {
  // prefs 换算：16:9 + 2K → 2048x1152
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(
    makeDeps({
      db,
      modelPrefs: {
        imageModel: "gpt-image-2-vip",
        videoModel: "wan3.0-video",
        imageRatio: "16:9",
        imageQuality: "2K",
      },
    })
  );
  await findTool(tools, "create_image_tasks").invoke({ items: [{ prompt: "猫" }] });
  let args = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[9], "2048x1152"); // prefs 换算命中

  // item 显式指定优先于 prefs
  const { db: db2, connCalls: cc2 } = makeFakeDb();
  const tools2 = buildAgentTools(
    makeDeps({
      db: db2,
      modelPrefs: {
        imageModel: "gpt-image-2-vip",
        videoModel: "wan3.0-video",
        imageRatio: "16:9",
        imageQuality: "2K",
      },
    })
  );
  await findTool(tools2, "create_image_tasks").invoke({
    items: [{ prompt: "猫", imageSize: "1024x1536" }],
  });
  args = cc2.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[9], "1024x1536"); // item 指定优先

  // 无 prefs → 系统默认 1536x1024 / high
  const { db: db3, connCalls: cc3 } = makeFakeDb();
  const tools3 = buildAgentTools(makeDeps({ db: db3 }));
  await findTool(tools3, "create_image_tasks").invoke({ items: [{ prompt: "猫" }] });
  args = cc3.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[9], "1536x1024");
  assert.equal(args[10], "high");
});

test("create_video_tasks 默认值链：prefs 命中 > 系统默认；自动时末端恒为 720P", async () => {
  // prefs 命中
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(
    makeDeps({
      db,
      modelPrefs: {
        imageModel: "gpt-image-2-vip",
        videoModel: "wan3.0-video",
        videoRatio: "9:16",
        videoResolution: "1080P",
      },
    })
  );
  await findTool(tools, "create_video_tasks").invoke({ items: [{ prompt: "猫在跑" }] });
  let args = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[9], "9:16");
  assert.equal(args[10], "1080P");

  // item 指定优先
  const { db: db2, connCalls: cc2 } = makeFakeDb();
  const tools2 = buildAgentTools(
    makeDeps({
      db: db2,
      modelPrefs: {
        imageModel: "gpt-image-2-vip",
        videoModel: "wan3.0-video",
        videoRatio: "9:16",
        videoResolution: "1080P",
      },
    })
  );
  await findTool(tools2, "create_video_tasks").invoke({
    items: [{ prompt: "猫在跑", ratio: "1:1", resolution: "480P" }],
  });
  args = cc2.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[9], "1:1");
  assert.equal(args[10], "480P");

  // 无 prefs 且 item 未指定 → 系统默认 16:9 / 720P
  const { db: db3, connCalls: cc3 } = makeFakeDb();
  const tools3 = buildAgentTools(makeDeps({ db: db3 }));
  await findTool(tools3, "create_video_tasks").invoke({ items: [{ prompt: "猫在跑" }] });
  args = cc3.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[9], "16:9");
  assert.equal(args[10], "720P");
});


test("create_video_tasks：Kling 4.5 映射首帧/尾帧并收敛清晰度、时长与固定有声", async () => {
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(
    makeDeps({
      db,
      modelPrefs: { imageModel: "gpt-image-2-vip", videoModel: "kling/kling-v4.5-preview-video-generation" },
    })
  );
  const out = JSON.parse(
    (await findTool(tools, "create_video_tasks").invoke({
      items: [
        {
          prompt: "首帧镜头",
          referenceAssetKeys: ["assets/images/7/a.png"],
          resolution: "720P",
          duration: -1,
          audio: false,
        },
        {
          prompt: "首尾帧镜头",
          referenceAssetKeys: ["assets/images/7/a.png", "assets/images/7/b.png"],
          resolution: "480P",
          duration: 45,
          ratio: "21:9",
        },
        { prompt: "纯文生镜头", resolution: "1080P", duration: 10 },
      ],
    })) as string
  );
  assert.equal(out.recordIds.length, 3);
  const inserts = connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records"));
  assert.equal(inserts.length, 3);

  const a1 = inserts[0].args as unknown[];
  assert.equal(a1[4], "kling");
  assert.equal(a1[5], "frames");
  assert.deepEqual(JSON.parse(a1[7] as string), [
    { type: "first_frame", key: "assets/images/7/a.png" },
  ]);
  assert.equal(a1[10], "1080P"); // 720P 非法 → Kling 默认 1080P
  assert.equal(a1[11], 5); // -1 非法 → Kling 默认 5 秒
  assert.equal(a1[12], 1); // 固定有声

  const a2 = inserts[1].args as unknown[];
  assert.deepEqual(JSON.parse(a2[7] as string), [
    { type: "first_frame", key: "assets/images/7/a.png" },
    { type: "last_frame", key: "assets/images/7/b.png" },
  ]);
  assert.equal(a2[9], "21:9");
  assert.equal(a2[10], "480P");
  assert.equal(a2[11], 45);

  const a3 = inserts[2].args as unknown[];
  assert.equal(a3[5], "text");
  assert.equal(a3[7], "[]");
  assert.equal(a3[10], "1080P");
  assert.equal(a3[11], 10);
});

test("create_video_tasks：Kling 4.5 参考图超过 2 张报错不落任务，prefs 480P 可被采纳", async () => {
  const { db, poolCalls, connCalls } = makeFakeDb();
  const tools = buildAgentTools(
    makeDeps({
      db,
      modelPrefs: {
        imageModel: "gpt-image-2-vip",
        videoModel: "kling/kling-v4.5-preview-video-generation",
        videoResolution: "480P",
      },
    })
  );
  const tooMany = JSON.parse(
    (await findTool(tools, "create_video_tasks").invoke({
      items: [
        {
          prompt: "三图参考",
          referenceAssetKeys: ["assets/images/7/a.png", "assets/images/7/b.png", "assets/images/7/c.png"],
        },
      ],
    })) as string
  );
  assert.match(tooMany.error, /最多 2 张/);
  assert.equal(connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records")).length, 0);
  assert.equal(lastToolCallRecord(poolCalls)[5], "failed");

  await findTool(tools, "create_video_tasks").invoke({
    items: [{ prompt: "用偏好清晰度" }],
  });
  const args = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!
    .args as unknown[];
  assert.equal(args[10], "480P");
  assert.equal(args[11], 5);
});


test("create_video_tasks：PixVerse V7 参考图映射 reference_image，支持 2K/3:2、3-60 秒并对非法时长回落 5 秒", async () => {
  const { db, connCalls } = makeFakeDb();
  const tools = buildAgentTools(
    makeDeps({
      db,
      modelPrefs: {
        imageModel: "gpt-image-2-vip",
        videoModel: "pixverse/pixverse-v7-r2v",
        videoResolution: "2K",
        videoRatio: "3:2",
      },
    })
  );
  const out = JSON.parse(
    (await findTool(tools, "create_video_tasks").invoke({
      items: [
        {
          prompt: "参考图角色走动",
          referenceAssetKeys: ["assets/images/7/a.png", "assets/images/7/b.png"],
          duration: 60,
          audio: false,
        },
        {
          prompt: "指定比例与清晰度",
          referenceAssetKeys: ["assets/images/7/a.png"],
          resolution: "720P",
          ratio: "16:9",
          duration: -1,
        },
      ],
    })) as string
  );
  assert.equal(out.recordIds.length, 2);
  const inserts = connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records"));
  assert.equal(inserts.length, 2);

  const a1 = inserts[0].args as unknown[];
  assert.equal(a1[4], "pixverse");
  assert.equal(a1[5], "reference");
  assert.deepEqual(JSON.parse(a1[7] as string), [
    { type: "reference_image", key: "assets/images/7/a.png" },
    { type: "reference_image", key: "assets/images/7/b.png" },
  ]);
  assert.equal(a1[8], "pixverse/pixverse-v7-r2v");
  assert.equal(a1[9], "3:2"); // 继承 prefs 的 3:2
  assert.equal(a1[10], "2K"); // 继承 prefs 的 2K
  assert.equal(a1[11], 60);
  assert.equal(a1[12], 0);
  assert.equal(a1[13], 0);

  const a2 = inserts[1].args as unknown[];
  assert.equal(a2[9], "16:9");
  assert.equal(a2[10], "720P");
  assert.equal(a2[11], 5); // -1 智能时长非法 → 回落 5 秒
  assert.equal(a2[12], 1);
});

test("create_video_tasks：PixVerse V7 空参考或超 30 张报错不落任务，普通模型参考图上限仍为 10 张", async () => {
  const { db, poolCalls, connCalls } = makeFakeDb();
  const pvTools = buildAgentTools(
    makeDeps({
      db,
      modelPrefs: { imageModel: "gpt-image-2-vip", videoModel: "pixverse/pixverse-v7-r2v" },
    })
  );
  const empty = JSON.parse(
    (await findTool(pvTools, "create_video_tasks").invoke({
      items: [{ prompt: "纯文生不应允许" }],
    })) as string
  );
  assert.match(empty.error, /至少需要 1 张参考图/);
  assert.equal(connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records")).length, 0);
  assert.equal(lastToolCallRecord(poolCalls)[5], "failed");

  // 31 张由 zod schema（max 30）在工具入口直接拒绝（抛错，不进入执行函数）
  await assert.rejects(
    findTool(pvTools, "create_video_tasks").invoke({
      items: [
        {
          prompt: "31 张参考图",
          referenceAssetKeys: Array.from({ length: 31 }, (_, i) => `assets/images/7/r${i}.png`),
        },
      ],
    })
  );
  assert.equal(connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records")).length, 0);

  const wanTools = buildAgentTools(makeDeps({ db }));
  const wanMany = JSON.parse(
    (await findTool(wanTools, "create_video_tasks").invoke({
      items: [
        {
          prompt: "普通模型 11 张参考图",
          referenceAssetKeys: Array.from({ length: 11 }, (_, i) => `assets/images/7/w${i}.png`),
        },
      ],
    })) as string
  );
  assert.match(wanMany.error, /最多 10 张/);
  assert.equal(connCalls.filter((c) => c.sql.includes("INSERT INTO generation_records")).length, 0);
});
