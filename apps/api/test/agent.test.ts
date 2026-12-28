// Agent 路由集成测试：fastify.inject + fake deps，不触真实 DB/OSS/网络。
// fake db：pool.query 走 onQuery 返回假数据；getConnection 返回记录型事务连接，
// 用于断言 postAgentMessageTx 的「user 消息 + outbox agent.run」同事务落库。

import assert from "node:assert/strict";
import { test } from "node:test";
import { SESSION_COOKIE, type DbPool } from "@luminaflow/server";
import { buildApp } from "../src/app";
import type { OssClient } from "../src/deps";
import { makeDeps, TEST_USER, validSessionCookie } from "./fakes";

const SKILL_MD = "---\nname: 短剧脚本\ndescription: 出分镜剧本\n---\n正文";

/** agent_sessions 假行（snake_case，对齐 DB 返回） */
function sessionRow(over: Record<string, unknown> = {}) {
  return {
    id: 11,
    user_id: TEST_USER.id,
    title: "新会话",
    skill_slug: null,
    stage: "collecting",
    status: "active",
    running: 0,
    model_prefs: null,
    context: null,
    summary: null,
    summary_up_to: null,
    error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...over,
  };
}

/** 记录型 fake db：poolCalls 捕 pool 查询，connCalls 捕事务内查询（BEGIN/COMMIT 也入列） */
function makeDb(onQuery?: (sql: string, args: unknown[]) => unknown) {
  const poolCalls: { sql: string; args: unknown[] }[] = [];
  const connCalls: { sql: string; args?: unknown[] }[] = [];
  let insertSeq = 500;
  const db = {
    query: async (sql: string, args: unknown[]) => {
      poolCalls.push({ sql, args });
      return [onQuery?.(sql, args) ?? [], []];
    },
    getConnection: async () => ({
      beginTransaction: async () => connCalls.push({ sql: "BEGIN" }),
      commit: async () => connCalls.push({ sql: "COMMIT" }),
      rollback: async () => connCalls.push({ sql: "ROLLBACK" }),
      release: () => {},
      query: async (sql: string, args: unknown[]) => {
        connCalls.push({ sql, args });
        if (
          sql.includes("INSERT INTO agent_messages") ||
          sql.includes("INSERT INTO generation_records")
        ) {
          return [{ insertId: insertSeq++ }, []];
        }
        return [{}, []];
      },
    }),
  } as unknown as DbPool;
  return { db, poolCalls, connCalls };
}

/** 默认 onQuery：会话按 id/用户都能查到 */
function defaultOnQuery(row = sessionRow()) {
  return (sql: string): unknown => {
    if (sql.startsWith("SELECT * FROM agent_sessions WHERE id = ? AND user_id")) {
      return [row];
    }
    if (sql.startsWith("SELECT * FROM agent_sessions WHERE id = ?")) return [row];
    if (sql.startsWith("INSERT INTO agent_sessions")) return { insertId: row.id };
    if (sql.startsWith("SELECT * FROM agent_sessions WHERE user_id")) return [row];
    return [];
  };
}

function makeOss(opts: { skillMd?: string; prefixes?: string[]; puts?: string[] } = {}) {
  return {
    get: async () => {
      if (opts.skillMd) return { content: Buffer.from(opts.skillMd, "utf8") };
      const e = new Error("NoSuchKey") as Error & { code: string };
      e.code = "NoSuchKey";
      throw e;
    },
    list: async () => ({ prefixes: opts.prefixes ?? [], objects: [] }),
    put: async (key: string) => {
      opts.puts?.push(key);
      return {};
    },
  } as unknown as OssClient;
}

function authed(url: string, method: "GET" | "POST" = "GET") {
  return {
    method,
    url,
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  } as const;
}

/** 带 JSON body 的已登录 POST 选项 */
function authedPost(url: string, payload: unknown) {
  return {
    method: "POST" as const,
    url,
    headers: {
      cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}`,
      "content-type": "application/json",
    },
    payload: payload as Record<string, unknown>,
  };
}

/** 构造 multipart/form-data body（字段 + 文件） */
function multipartBody(
  parts: { name: string; value?: string; filename?: string; content?: string }[]
) {
  const boundary = "----agenttestboundary";
  const chunks: string[] = [];
  for (const p of parts) {
    chunks.push(`--${boundary}\r\n`);
    if (p.filename !== undefined) {
      chunks.push(
        `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n${p.content ?? ""}\r\n`
      );
    } else {
      chunks.push(
        `Content-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value ?? ""}\r\n`
      );
    }
  }
  chunks.push(`--${boundary}--\r\n`);
  return {
    payload: chunks.join(""),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/* ==================== 鉴权 ==================== */

test("未登录访问 Agent 路由 → 401", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({ method: "GET", url: "/api/agent/sessions" });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json(), { error: "未登录" });
  await app.close();
});

/* ==================== POST /api/agent/sessions ==================== */

test("创建会话成功 201，响应不含 context/summary 内部字段", async () => {
  const { db } = makeDb(defaultOnQuery());
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(authedPost("/api/agent/sessions", {}));
  assert.equal(res.statusCode, 201);
  const body = res.json();
  assert.equal(body.session.id, 11);
  assert.equal(body.session.stage, "collecting");
  assert.equal(body.session.status, "active");
  assert.equal("context" in body.session, false);
  assert.equal("summary" in body.session, false);
  await app.close();
});

test("创建会话：skill 不存在 → 400", async () => {
  const app = await buildApp(makeDeps({ oss: makeOss() })); // get 恒抛 NoSuchKey
  const res = await app.inject(
    authedPost("/api/agent/sessions", { skillSlug: "no-such-skill" })
  );
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "技能不存在" });
  await app.close();
});

test("创建会话：非法 modelPrefs → 400", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject(
    authedPost("/api/agent/sessions", { modelPrefs: { imageModel: "dalle-3" } })
  );
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "非法的图片模型" });
  await app.close();
});

/* ==================== GET 列表/详情 ==================== */

test("GET sessions：只查本人（SQL 带 user_id），返回列表", async () => {
  const { db, poolCalls } = makeDb(defaultOnQuery());
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(authed("/api/agent/sessions"));
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().sessions.length, 1);
  const q = poolCalls.find((c) => c.sql.includes("FROM agent_sessions WHERE user_id"))!;
  assert.deepEqual(q.args, [TEST_USER.id]);
  await app.close();
});

test("GET sessions/:id：他人会话 → 404", async () => {
  // 归属查询返回空（非本人）
  const { db } = makeDb(() => []);
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(authed("/api/agent/sessions/11"));
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: "会话不存在" });
  await app.close();
});

test("GET sessions/:id：返回消息与任务，videoPath 响应层签名", async () => {
  const taskRow = {
    id: 55,
    user_id: TEST_USER.id,
    conversation_id: null,
    agent_session_id: 11,
    creation_type: "video",
    provider: "wan30",
    provider_task_id: "remote-1",
    status: "succeeded",
    mode: "text",
    prompt: "猫在跑",
    media: "[]",
    model: "wan3.0-video",
    ratio: "16:9",
    resolution: "720P",
    duration: 5,
    audio: 1,
    prompt_extend: 0,
    watermark: 0,
    seed: null,
    video_path: "assets/generated/videos/7/ab.mp4",
    error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
  };
  const msgRow = {
    id: 1,
    session_id: 11,
    role: "user",
    kind: "text",
    content: "你好",
    payload: null,
    token_usage: null,
    status: "done",
    created_at: new Date(0),
  };
  const base = defaultOnQuery();
  const { db } = makeDb((sql, _args) => {
    if (sql.includes("FROM agent_messages")) return [msgRow];
    if (sql.includes("FROM generation_records WHERE agent_session_id")) {
      return [taskRow];
    }
    return base(sql);
  });
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(authed("/api/agent/sessions/11"));
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].content, "你好");
  assert.equal(body.tasks.length, 1);
  assert.equal(
    body.tasks[0].videoPath,
    "https://signed.example/assets/generated/videos/7/ab.mp4"
  );
  assert.equal(body.tasks[0].videoKey, "assets/generated/videos/7/ab.mp4");
  await app.close();
});

test("GET /api/agent/sessions/:id：失败任务的 error（供应商原文）随 tasks 透传给前端展示", async () => {
  const failedTaskRow = {
    id: 9,
    conversation_id: null,
    agent_session_id: 11,
    user_id: 7,
    creation_type: "image",
    provider: "gptImage2",
    provider_task_id: "gptimg2-x",
    status: "failed",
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
    video_path: null,
    error: "图片生成失败（gpt-image-2-vip）：当前分组上游负载已饱和，请稍后再试",
    created_at: new Date(0),
    updated_at: new Date(0),
  };
  const base = defaultOnQuery();
  const { db } = makeDb((sql, _args) => {
    if (sql.includes("FROM agent_messages")) return [];
    if (sql.includes("FROM generation_records WHERE agent_session_id")) {
      return [failedTaskRow];
    }
    return base(sql);
  });
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(authed("/api/agent/sessions/11"));
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.tasks.length, 1);
  assert.equal(body.tasks[0].status, "failed");
  assert.match(body.tasks[0].error, /上游负载已饱和/);
  await app.close();
});

/* ==================== POST messages ==================== */

test("POST messages：failed 会话 → 400", async () => {
  const { db } = makeDb(defaultOnQuery(sessionRow({ status: "failed" })));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", { content: "继续" })
  );
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "会话已挂起，请新建会话" });
  await app.close();
});

test("POST messages：附件越权 → 400", async () => {
  const { db } = makeDb(defaultOnQuery());
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "看这张图",
      attachments: [{ label: "图1", key: "assets/images/8/other.png" }], // 他人的 key
    })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /非法的附件 key/);
  await app.close();
});

test("POST messages：成功——同事务落 user 消息 + outbox agent.run，201", async () => {
  const { db, connCalls } = makeDb(defaultOnQuery());
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "帮我做个短剧",
      attachments: [{ label: "图1", key: "assets/images/7/a.png" }],
    })
  );
  assert.equal(res.statusCode, 201);
  const messageId = res.json().messageId as number;
  assert.ok(messageId >= 500);

  // 同事务：BEGIN → 消息 → outbox → COMMIT
  assert.equal(connCalls[0].sql, "BEGIN");
  const msgInsert = connCalls.find((c) => c.sql.includes("INSERT INTO agent_messages"))!;
  assert.equal(msgInsert.args![0], 11); // sessionId
  assert.equal(msgInsert.args![1], "帮我做个短剧"); // content
  // payload 附件带引用编号（图N ↔ key 映射，供 LLM 上下文对齐）
  const payload = JSON.parse(msgInsert.args![2] as string);
  assert.deepEqual(payload, {
    attachments: [{ label: "图1", key: "assets/images/7/a.png" }],
  });
  const outbox = connCalls.find((c) => c.sql.includes("INSERT INTO outbox_events"))!;
  assert.match(outbox.sql, /'agent\.run'/);
  assert.deepEqual(JSON.parse(outbox.args![0] as string), {
    sessionId: 11,
    triggerMessageId: messageId,
  });
  assert.equal(connCalls.at(-1)!.sql, "COMMIT");
  await app.close();
});

/* ==================== POST confirm ==================== */

test("POST confirm：stage 不匹配 → 400", async () => {
  // 会话在 collecting，动作要求 script_review
  const { db } = makeDb(defaultOnQuery(sessionRow({ stage: "collecting" })));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/confirm", { action: "confirm_script" })
  );
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "当前阶段不支持该操作" });
  await app.close();
});

test("POST confirm：select_assets 缺 keys → 400", async () => {
  const { db } = makeDb(defaultOnQuery(sessionRow({ stage: "asset_select" })));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/confirm", { action: "select_assets" })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /请选择/);
  await app.close();
});

test("POST confirm：select_assets 成功——payload 带 action/keys，默认文案", async () => {
  const { db, connCalls } = makeDb(
    defaultOnQuery(sessionRow({ stage: "asset_select" }))
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/confirm", {
      action: "select_assets",
      selectedAssetKeys: ["assets/generated/images/7/x.png"],
    })
  );
  assert.equal(res.statusCode, 201);
  const msgInsert = connCalls.find((c) => c.sql.includes("INSERT INTO agent_messages"))!;
  assert.equal(msgInsert.args![1], "确认选定资产"); // 无 note 用默认文案
  const payload = JSON.parse(msgInsert.args![2] as string);
  assert.equal(payload.action, "select_assets");
  assert.deepEqual(payload.selectedAssetKeys, ["assets/generated/images/7/x.png"]);
  assert.ok(connCalls.some((c) => c.sql.includes("'agent.run'")));
  await app.close();
});

/* ==================== skills ==================== */

test("GET /api/skills：返回技能列表", async () => {
  const oss = makeOss({ skillMd: SKILL_MD, prefixes: ["skills/drama/"] });
  const app = await buildApp(makeDeps({ oss }));
  const res = await app.inject(authed("/api/skills"));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    skills: [{ slug: "drama", name: "短剧脚本", description: "出分镜剧本" }],
  });
  await app.close();
});

test("POST /api/skills/upload：非 admin → 403", async () => {
  const app = await buildApp(makeDeps());
  const { payload, contentType } = multipartBody([
    { name: "slug", value: "s1" },
    { name: "file", filename: "SKILL.md", content: SKILL_MD },
  ]);
  const res = await app.inject({
    method: "POST",
    url: "/api/skills/upload",
    headers: {
      cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}`,
      "content-type": contentType,
    },
    payload,
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "仅管理员可上传技能" });
  await app.close();
});

/** admin 身份的 deps（id=1 / username=admin） */
function adminDeps(over: Parameters<typeof makeDeps>[0] = {}) {
  return makeDeps({
    getUserById: async (userId) =>
      userId === 1
        ? { id: 1, username: "admin", nickname: "Admin", avatarUrl: null }
        : null,
    ...over,
  });
}

test("POST /api/skills/upload：缺 slug → 400", async () => {
  const app = await buildApp(adminDeps());
  const { payload, contentType } = multipartBody([
    { name: "file", filename: "SKILL.md", content: SKILL_MD },
  ]);
  const res = await app.inject({
    method: "POST",
    url: "/api/skills/upload",
    headers: {
      cookie: `${SESSION_COOKIE.name}=${validSessionCookie(1)}`,
      "content-type": contentType,
    },
    payload,
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json(), { error: "缺少 slug 字段" });
  await app.close();
});

test("POST /api/skills/upload：成功——全部文件写到 skills/<slug>/ 下", async () => {
  const puts: string[] = [];
  const app = await buildApp(adminDeps({ oss: makeOss({ puts }) }));
  const { payload, contentType } = multipartBody([
    { name: "slug", value: "drama" },
    { name: "file", filename: "SKILL.md", content: SKILL_MD },
    // 目录上传场景：相对路径走 fieldname（filename 会被 busboy 归一为 basename）
    { name: "scripts/gen.sh", filename: "gen.sh", content: "echo hi" },
  ]);
  const res = await app.inject({
    method: "POST",
    url: "/api/skills/upload",
    headers: {
      cookie: `${SESSION_COOKIE.name}=${validSessionCookie(1)}`,
      "content-type": contentType,
    },
    payload,
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, slug: "drama" });
  assert.deepEqual(puts, ["skills/drama/SKILL.md", "skills/drama/scripts/gen.sh"]);
  await app.close();
});

test("POST /api/skills/upload：坏 frontmatter → 400 具体文案，不落文件", async () => {
  const puts: string[] = [];
  const app = await buildApp(adminDeps({ oss: makeOss({ puts }) }));
  const { payload, contentType } = multipartBody([
    { name: "slug", value: "drama" },
    { name: "file", filename: "SKILL.md", content: "没有头" },
  ]);
  const res = await app.inject({
    method: "POST",
    url: "/api/skills/upload",
    headers: {
      cookie: `${SESSION_COOKIE.name}=${validSessionCookie(1)}`,
      "content-type": contentType,
    },
    payload,
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /frontmatter/);
  assert.equal(puts.length, 0);
  await app.close();
});

/* ==================== DELETE /api/skills/:slug ==================== */

test("DELETE /api/skills/:slug：非 admin → 403", async () => {
  const app = await buildApp(makeDeps());
  const res = await app.inject({
    method: "DELETE",
    url: "/api/skills/drama",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "仅管理员可删除技能" });
  await app.close();
});

test("DELETE /api/skills/:slug：非法 slug → 400；不存在 → 404", async () => {
  const oss = {
    list: async () => ({ objects: [] }), // 无任何对象 → 不存在
  } as unknown as OssClient;
  const app = await buildApp(adminDeps({ oss }));
  // 大写/下划线不满足 slug 规则（".." 会被 URL 归一化，走不到路由）
  const bad = await app.inject({
    method: "DELETE",
    url: "/api/skills/INVALID_SLUG",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie(1)}` },
  });
  assert.equal(bad.statusCode, 400);
  const missing = await app.inject({
    method: "DELETE",
    url: "/api/skills/ghost",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie(1)}` },
  });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: "技能不存在" });
  await app.close();
});

test("DELETE /api/skills/:slug：成功——OSS 对象全删并返回 ok", async () => {
  const deleted: string[][] = [];
  const oss = {
    list: async () => ({
      objects: [
        { name: "skills/drama/SKILL.md" },
        { name: "skills/drama/scripts/a.sh" },
      ],
    }),
    deleteMulti: async (keys: string[]) => {
      deleted.push(keys);
      return {};
    },
  } as unknown as OssClient;
  const app = await buildApp(adminDeps({ oss }));
  const res = await app.inject({
    method: "DELETE",
    url: "/api/skills/drama",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie(1)}` },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  assert.deepEqual(deleted, [["skills/drama/SKILL.md", "skills/drama/scripts/a.sh"]]);
  await app.close();
});

/* ==================== DELETE /api/agent/sessions/:id ==================== */

test("DELETE agent 会话：非本人 → 404", async () => {
  const { db } = makeDb(() => []); // 归属查询返回空
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject({
    method: "DELETE",
    url: "/api/agent/sessions/11",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: "会话不存在" });
  await app.close();
});

test("DELETE agent 会话：有进行中任务 → 400；submit_unknown 也 400", async () => {
  const base = defaultOnQuery();
  const { db } = makeDb((sql, _args) => {
    if (sql.includes("COUNT(*)") && sql.includes("generation_records")) {
      return [{ n: 2 }];
    }
    return base(sql);
  });
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject({
    method: "DELETE",
    url: "/api/agent/sessions/11",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /生成中或结果未知/);
  await app.close();
});

test("DELETE agent 会话：进行中任务的拦截 SQL 覆盖 queued/running/submit_unknown", async () => {
  const base = defaultOnQuery();
  const { db, poolCalls } = makeDb((sql, _args) => {
    if (sql.includes("COUNT(*)") && sql.includes("generation_records")) {
      return [{ n: 0 }];
    }
    if (sql.includes("video_path")) return [];
    return base(sql);
  });
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject({
    method: "DELETE",
    url: "/api/agent/sessions/11",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 200);
  const guard = poolCalls.find((c) => c.sql.includes("COUNT(*)"))!;
  assert.match(guard.sql, /'queued','running','submit_unknown'/);
  await app.close();
});

test("DELETE agent 会话：成功级联——终态任务删除、OSS 产物清理、会话行删除（消息/工具 FK 级联）", async () => {
  const base = defaultOnQuery();
  const { db, poolCalls } = makeDb((sql, _args) => {
    if (sql.includes("COUNT(*)")) return [{ n: 0 }];
    if (sql.includes("video_path")) {
      return [
        { video_path: "assets/generated/images/7/a.png" },
        { video_path: "assets/generated/videos/7/b.mp4" },
      ];
    }
    return base(sql);
  });
  const ossDeleted: string[] = [];
  const oss = {
    delete: async (key: string) => {
      ossDeleted.push(key);
      return {};
    },
  } as unknown as OssClient;
  const app = await buildApp(makeDeps({ db, oss }));
  const res = await app.inject({
    method: "DELETE",
    url: "/api/agent/sessions/11",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  // OSS 产物逐个删除
  assert.deepEqual(ossDeleted, [
    "assets/generated/images/7/a.png",
    "assets/generated/videos/7/b.mp4",
  ]);
  // 终态任务与会话行删除（消息/工具记录靠 FK 级联，无需单独 SQL）
  assert.ok(
    poolCalls.some(
      (c) =>
        c.sql.includes("DELETE FROM generation_records") &&
        c.sql.includes("agent_session_id")
    )
  );
  assert.ok(
    poolCalls.some((c) => c.sql.includes("DELETE FROM agent_sessions"))
  );
  await app.close();
});

test("POST confirm：finish_with_images 映射 asset_select（成功）；stage 不匹配 400", async () => {
  // 在 asset_select 阶段：受理（落 user 消息 + outbox agent.run）
  const { db, connCalls } = makeDb(
    defaultOnQuery(sessionRow({ stage: "asset_select" }))
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/confirm", { action: "finish_with_images" })
  );
  assert.equal(res.statusCode, 201);
  const msgInsert = connCalls.find((c) => c.sql.includes("INSERT INTO agent_messages"))!;
  assert.equal(msgInsert.args![1], "只要图片，到此交付"); // 默认文案
  await app.close();

  // stage 不匹配（如 video_review）→ 400
  const { db: db2 } = makeDb(defaultOnQuery(sessionRow({ stage: "video_review" })));
  const app2 = await buildApp(makeDeps({ db: db2 }));
  const res2 = await app2.inject(
    authedPost("/api/agent/sessions/11/confirm", { action: "finish_with_images" })
  );
  assert.equal(res2.statusCode, 400);
  assert.deepEqual(res2.json(), { error: "当前阶段不支持该操作" });
  await app2.close();
});

/* ==================== 会话自动命名（首条 user 消息前 10 字） ==================== */

test("POST messages：首条 user 消息同事务命名会话（前 10 字），SQL 带防覆盖条件", async () => {
  const { db, connCalls } = makeDb(defaultOnQuery());
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "  帮我做一个关于猫的短剧，要有反转  ",
    })
  );
  assert.equal(res.statusCode, 201);
  const naming = connCalls.find(
    (c) => c.sql.includes("UPDATE agent_sessions SET title")
  );
  assert.ok(naming, "首条消息应触发命名 UPDATE");
  assert.equal(naming.args![0], "帮我做一个关于猫的短"); // trim 后前 10 字
  // 第二条不覆盖的语义由 SQL 条件保证：标题未命名 + 此前无 user 消息
  assert.match(naming.sql, /title = '新会话'/);
  assert.match(naming.sql, /NOT EXISTS[\s\S]*role = 'user' AND id < \?/);
  await app.close();
});

test("POST confirm：确认动作不参与命名（无 title UPDATE）", async () => {
  const { db, connCalls } = makeDb(
    defaultOnQuery(sessionRow({ stage: "script_review" }))
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/confirm", { action: "confirm_script" })
  );
  assert.equal(res.statusCode, 201);
  assert.equal(
    connCalls.filter((c) => c.sql.includes("UPDATE agent_sessions SET title"))
      .length,
    0
  );
  await app.close();
});

/* ==================== 偏好/技能热更新（POST messages 携带 sync） ==================== */

test("POST messages 热更新：prefs 变化 → 同事务写 model_prefs", async () => {
  const { db, connCalls } = makeDb(
    defaultOnQuery(sessionRow({ model_prefs: null }))
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "改成横屏",
      modelPrefs: { videoRatio: "16:9", videoResolution: "1080P" },
    })
  );
  assert.equal(res.statusCode, 201);
  const sync = connCalls.find((c) =>
    c.sql.includes("UPDATE agent_sessions SET model_prefs")
  );
  assert.ok(sync, "prefs 变化应写 model_prefs");
  const written = JSON.parse(sync.args![0] as string);
  assert.deepEqual(written, { videoRatio: "16:9", videoResolution: "1080P" });
  await app.close();
});

test("POST messages 热更新：prefs 未变 → 不写库（无 sync UPDATE）", async () => {
  const { db, connCalls } = makeDb(
    defaultOnQuery(
      sessionRow({ model_prefs: '{"videoRatio":"16:9","videoResolution":"1080P"}' })
    )
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "继续",
      modelPrefs: { videoRatio: "16:9", videoResolution: "1080P" },
    })
  );
  assert.equal(res.statusCode, 201);
  assert.equal(
    connCalls.filter((c) => c.sql.includes("SET model_prefs")).length,
    0
  );
  await app.close();
});

test("POST messages 热更新：换技能写 skill_slug；clearSkill 置 NULL；非法 skill 400", async () => {
  // 换技能（oss.get 返回有效 SKILL.md）
  const { db, connCalls } = makeDb(
    defaultOnQuery(sessionRow({ skill_slug: "old-skill" }))
  );
  const app = await buildApp(makeDeps({ db, oss: makeOss({ skillMd: SKILL_MD }) }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "换技能",
      skillSlug: "new-skill",
    })
  );
  assert.equal(res.statusCode, 201);
  const sync = connCalls.find((c) =>
    c.sql.includes("UPDATE agent_sessions SET skill_slug")
  );
  assert.ok(sync, "换技能应写 skill_slug");
  assert.equal(sync.args![0], "new-skill");

  // 取消技能
  const { db: db2, connCalls: cc2 } = makeDb(
    defaultOnQuery(sessionRow({ skill_slug: "old-skill" }))
  );
  const app2 = await buildApp(makeDeps({ db: db2 }));
  const res2 = await app2.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "不要技能了",
      clearSkill: true,
    })
  );
  assert.equal(res2.statusCode, 201);
  const sync2 = cc2.find((c) =>
    c.sql.includes("UPDATE agent_sessions SET skill_slug")
  );
  assert.ok(sync2, "取消技能应写 skill_slug=NULL");
  assert.equal(sync2.args![0], null);

  // 非法 skill → 400
  const { db: db3 } = makeDb(defaultOnQuery());
  const app3 = await buildApp(
    makeDeps({ db: db3, oss: makeOss() }) // get 恒抛 NoSuchKey
  );
  const res3 = await app3.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "换技能",
      skillSlug: "no-such",
    })
  );
  assert.equal(res3.statusCode, 400);
  assert.deepEqual(res3.json(), { error: "技能不存在" });
  await app.close();
  await app2.close();
  await app3.close();
});

test("POST messages 热更新：skillSlug 与落库相同 → 不写库", async () => {
  const { db, connCalls } = makeDb(
    defaultOnQuery(sessionRow({ skill_slug: "same-skill" }))
  );
  const app = await buildApp(makeDeps({ db, oss: makeOss({ skillMd: SKILL_MD }) }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/messages", {
      content: "继续",
      skillSlug: "same-skill",
    })
  );
  assert.equal(res.statusCode, 201);
  assert.equal(
    connCalls.filter((c) => c.sql.includes("SET skill_slug")).length,
    0
  );
  await app.close();
});

/* ==================== POST /api/agent/sessions/:id/regenerate-image（选资产环节再生） ==================== */

/** 图片任务假行（snake_case；ratio/resolution 列复用存 imageSize/imageQuality） */
function imageTaskRow(over: Record<string, unknown> = {}) {
  return {
    id: 77,
    conversation_id: null,
    agent_session_id: 11,
    user_id: TEST_USER.id,
    creation_type: "image",
    provider: "gptImage2",
    provider_task_id: "gptimg2-x",
    status: "succeeded",
    mode: "reference",
    prompt: "原提示词",
    media: JSON.stringify([
      { type: "reference_image", key: "assets/images/7/ref.png" },
    ]),
    model: "gpt-image-2.5-web",
    ratio: "1024x1536",
    resolution: "low",
    duration: -1,
    audio: 0,
    prompt_extend: 0,
    watermark: 0,
    seed: null,
    video_path: "assets/generated/images/7/x.png",
    error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...over,
  };
}

/** onQuery：asset_select 会话 + 指定任务行 */
function regenOnQuery(taskRow: Record<string, unknown> | null) {
  const base = defaultOnQuery(sessionRow({ stage: "asset_select" }));
  return (sql: string): unknown => {
    if (sql.startsWith("SELECT * FROM generation_records WHERE id = ?")) {
      return taskRow ? [taskRow] : [];
    }
    return base(sql);
  };
}

test("regenerate-image：成功（模型/尺寸/质量/参考图沿用原任务，只换提示词）", async () => {
  const { db, connCalls } = makeDb(regenOnQuery(imageTaskRow()));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-image", {
      recordId: 77,
      prompt: "新提示词：换成雪景",
    })
  );
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().recordId, 500); // fake conn 的 insertSeq 起始
  const insert = connCalls.find((c) =>
    c.sql.includes("INSERT INTO generation_records")
  )!;
  const a = insert.args as unknown[];
  assert.equal(a[0], null); // conversation_id（Agent 任务恒 null）
  assert.equal(a[1], 11); // agent_session_id（同会话）
  assert.equal(a[3], "image");
  assert.equal(a[4], "gptImage2");
  assert.equal(a[6], "新提示词：换成雪景"); // 只换提示词
  assert.equal(a[7], JSON.stringify([
    { type: "reference_image", key: "assets/images/7/ref.png" },
  ])); // 参考图沿用
  assert.equal(a[8], "gpt-image-2.5-web"); // 模型沿用
  assert.equal(a[9], "1024x1536"); // imageSize 沿用（ratio 列）
  assert.equal(a[10], "low"); // imageQuality 沿用（resolution 列）
  // 同事务写发件箱事件（worker 派发 image.run）
  assert.ok(
    connCalls.some((c) => c.sql.includes("INSERT INTO outbox_events"))
  );
  await app.close();
});

test("regenerate-image：非 asset_select 阶段 → 400", async () => {
  const { db } = makeDb(defaultOnQuery(sessionRow({ stage: "image_generating" })));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-image", {
      recordId: 77,
      prompt: "x",
    })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /仅选定资产环节/);
  await app.close();
});

test("regenerate-image：空提示词 → 400", async () => {
  const { db } = makeDb(regenOnQuery(imageTaskRow()));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-image", {
      recordId: 77,
      prompt: "   ",
    })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /提示词不能为空/);
  await app.close();
});

test("regenerate-image：任务不存在/不属本会话 → 404", async () => {
  const { db } = makeDb(regenOnQuery(null));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-image", {
      recordId: 999,
      prompt: "x",
    })
  );
  assert.equal(res.statusCode, 404);
  // 属其他会话的任务同样 404
  const { db: db2 } = makeDb(regenOnQuery(imageTaskRow({ agent_session_id: 99 })));
  const app2 = await buildApp(makeDeps({ db: db2 }));
  const res2 = await app2.inject(
    authedPost("/api/agent/sessions/11/regenerate-image", {
      recordId: 77,
      prompt: "x",
    })
  );
  assert.equal(res2.statusCode, 404);
  await app.close();
  await app2.close();
});

test("regenerate-image：进行中任务 / 视频任务 → 400", async () => {
  const { db } = makeDb(regenOnQuery(imageTaskRow({ status: "running" })));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-image", {
      recordId: 77,
      prompt: "x",
    })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /还在生成中/);
  const { db: db2 } = makeDb(
    regenOnQuery(imageTaskRow({ creation_type: "video" }))
  );
  const app2 = await buildApp(makeDeps({ db: db2 }));
  const res2 = await app2.inject(
    authedPost("/api/agent/sessions/11/regenerate-image", {
      recordId: 77,
      prompt: "x",
    })
  );
  assert.equal(res2.statusCode, 400);
  assert.match(res2.json().error, /只能重新生成图片任务/);
  await app.close();
  await app2.close();
});

/* ==================== POST /api/agent/sessions/:id/regenerate-video（交付区再生） ==================== */

/** 视频任务假行（snake_case） */
function videoTaskRow(over: Record<string, unknown> = {}) {
  return {
    id: 88,
    conversation_id: null,
    agent_session_id: 11,
    user_id: TEST_USER.id,
    creation_type: "video",
    provider: "wan30",
    provider_task_id: "wan-x",
    status: "succeeded",
    mode: "reference",
    prompt: "原视频提示词",
    media: JSON.stringify([
      { type: "reference_image", key: "assets/images/7/ref.png" },
    ]),
    model: "wan3.0-video-prime",
    ratio: "9:16",
    resolution: "1080P",
    duration: 25,
    audio: 1,
    prompt_extend: 0,
    watermark: 0,
    seed: 42,
    video_path: "assets/generated/videos/7/x.mp4",
    error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...over,
  };
}

/** onQuery：delivered 会话 + 指定任务行 */
function regenVideoOnQuery(
  taskRow: Record<string, unknown> | null,
  sessionOver: Record<string, unknown> = {}
) {
  const base = defaultOnQuery(
    sessionRow({ stage: "delivered", status: "done", ...sessionOver })
  );
  return (sql: string): unknown => {
    if (sql.startsWith("SELECT * FROM generation_records WHERE id = ?")) {
      return taskRow ? [taskRow] : [];
    }
    return base(sql);
  };
}

test("regenerate-video：成功（参数沿用 + 会话 done→active 回 video_generating）", async () => {
  const { db, poolCalls, connCalls } = makeDb(
    regenVideoOnQuery(videoTaskRow())
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", {
      recordId: 88,
      prompt: "新提示词：改成白天海边",
    })
  );
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().recordId, 500);
  const insert = connCalls.find((c) =>
    c.sql.includes("INSERT INTO generation_records")
  )!;
  const a = insert.args as unknown[];
  assert.equal(a[0], null);
  assert.equal(a[1], 11);
  assert.equal(a[3], "video");
  assert.equal(a[4], "wan30");
  assert.equal(a[6], "新提示词：改成白天海边"); // 只换提示词
  assert.equal(a[7], JSON.stringify([
    { type: "reference_image", key: "assets/images/7/ref.png" },
  ])); // 参考图沿用
  assert.equal(a[8], "wan3.0-video-prime"); // 模型沿用
  assert.equal(a[9], "9:16"); // 比例沿用
  assert.equal(a[10], "1080P"); // 清晰度沿用
  assert.equal(a[11], 25); // 时长沿用（≤30s 原任务已保证）
  assert.equal(a[15], 42); // seed 沿用
  // 会话重开：done/delivered → active + video_generating（条件 UPDATE 限 stage=delivered）
  const reopen = poolCalls.find((c) =>
    c.sql.includes("stage = 'video_generating'")
  );
  assert.ok(reopen, "应执行会话重开 UPDATE");
  assert.match(reopen.sql, /status = 'active'/);
  assert.match(reopen.sql, /stage = 'delivered'/);
  await app.close();
});

test("regenerate-video：非 delivered 阶段 / failed 会话 → 400", async () => {
  const { db } = makeDb(regenVideoOnQuery(videoTaskRow(), { stage: "video_review" }));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "x" })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /仅交付完成后/);
  const { db: db2 } = makeDb(
    regenVideoOnQuery(videoTaskRow(), { status: "failed" })
  );
  const app2 = await buildApp(makeDeps({ db: db2 }));
  const res2 = await app2.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "x" })
  );
  assert.equal(res2.statusCode, 400);
  await app.close();
  await app2.close();
});

test("regenerate-video：空提示词 → 400", async () => {
  const { db } = makeDb(regenVideoOnQuery(videoTaskRow()));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "  " })
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /提示词不能为空/);
  await app.close();
});

test("regenerate-video：任务不属会话 / 图片任务 / 进行中 → 404/400", async () => {
  const { db } = makeDb(regenVideoOnQuery(videoTaskRow({ agent_session_id: 99 })));
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "x" })
  );
  assert.equal(res.statusCode, 404);
  const { db: db2 } = makeDb(regenVideoOnQuery(videoTaskRow({ creation_type: "image" })));
  const app2 = await buildApp(makeDeps({ db: db2 }));
  const res2 = await app2.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "x" })
  );
  assert.equal(res2.statusCode, 400);
  assert.match(res2.json().error, /只能重新生成视频任务/);
  const { db: db3 } = makeDb(regenVideoOnQuery(videoTaskRow({ status: "running" })));
  const app3 = await buildApp(makeDeps({ db: db3 }));
  const res3 = await app3.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "x" })
  );
  assert.equal(res3.statusCode, 400);
  assert.match(res3.json().error, /还在生成中/);
  await app.close();
  await app2.close();
  await app3.close();
});

/* ==================== GET /api/agent/sessions/:id/stream（SSE 流式输出） ==================== */

/** 可编程的 fake Redis 订阅连接（对齐 ioredis subscriber 的最小接口） */
class FakeSub {
  channel: string | null = null;
  handlers = new Map<string, (...args: never[]) => void>();
  disconnected = false;
  subscribe(ch: string, cb?: (err: Error | null) => void) {
    this.channel = ch;
    cb?.(null);
  }
  on(event: string, fn: (...args: never[]) => void) {
    this.handlers.set(event, fn);
  }
  removeAllListeners() {
    this.handlers.clear();
  }
  disconnect() {
    this.disconnected = true;
  }
  emitMessage(msg: string) {
    (this.handlers.get("message") as ((c: string, m: string) => void) | undefined)?.(
      this.channel ?? "",
      msg
    );
  }
  emitError(err: Error) {
    (this.handlers.get("error") as ((e: Error) => void) | undefined)?.(err);
  }
}

function streamDeps(sub: FakeSub) {
  const { db } = makeDb(defaultOnQuery());
  return makeDeps({
    db,
    createRedisSubscriber: () => sub as never,
  });
}

test("SSE stream：非本人会话 → 404", async () => {
  const { db } = makeDb(() => []); // 归属查询返回空
  const app = await buildApp(
    makeDeps({ db, createRedisSubscriber: () => new FakeSub() as never })
  );
  const res = await app.inject({
    method: "GET",
    url: "/api/agent/sessions/11/stream",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: "会话不存在" });
  await app.close();
});

test("SSE stream：订阅频道按 sessionId 隔离，消息原样转发，断开后清理", async () => {
  const sub = new FakeSub();
  const app = await buildApp(streamDeps(sub));
  const p = app.inject({
    method: "GET",
    url: "/api/agent/sessions/11/stream",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  // 等路由完成订阅注册（inject 在连接结束前不 resolve）
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // worker → Redis → SSE 的消息原样转发
  sub.emitMessage(JSON.stringify({ d: "你好" }));
  sub.emitMessage(JSON.stringify({ done: true }));
  // 用 error 事件结束连接（真实链路里客户端主动断开；测试用它收尾）
  sub.emitError(new Error("test-end"));
  const res = await p;

  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] ?? "", /text\/event-stream/);
  assert.equal(sub.channel, "luminaflow:agent:stream:11"); // 频道含 keyPrefix 且按会话隔离
  assert.ok(res.body.includes(": subscribed"));
  assert.ok(res.body.includes(`data: {"d":"你好"}`));
  assert.ok(res.body.includes(`data: {"done":true}`));
  assert.equal(sub.disconnected, true); // error 后断开订阅连接
  await app.close();
});

test("SSE stream：Redis 订阅失败 → error 事件并结束（前端降级轮询）", async () => {
  const sub = new FakeSub();
  sub.subscribe = (_ch: string, cb?: (err: Error | null) => void) => {
    cb?.(new Error("redis down"));
  };
  const app = await buildApp(streamDeps(sub));
  const res = await app.inject({
    method: "GET",
    url: "/api/agent/sessions/11/stream",
    headers: { cookie: `${SESSION_COOKIE.name}=${validSessionCookie()}` },
  });
  assert.equal(res.statusCode, 200); // SSE 连接建立过（200 头已发），用事件告知失败
  assert.ok(res.body.includes("event: error"));
  assert.ok(res.body.includes("subscribe_failed"));
  assert.equal(sub.disconnected, true);
  await app.close();
});


test("创建会话：接受 Kling 4.5 视频模型偏好", async () => {
  const { db } = makeDb(defaultOnQuery());
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions", {
      modelPrefs: { videoModel: "kling/kling-v4.5-preview-video-generation", videoResolution: "480P" },
    })
  );
  assert.equal(res.statusCode, 201);
  await app.close();
});

test("regenerate-video：Kling 任务按 kling 分流并校验 3-45 秒整数时长", async () => {
  const { db, connCalls } = makeDb(
    regenVideoOnQuery(
      videoTaskRow({
        provider: "kling",
        model: "kling/kling-v4.5-preview-video-generation",
        mode: "text",
        media: "[]",
        resolution: "480P",
        ratio: "21:9",
        duration: 40,
      })
    )
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "改成分镜长镜头" })
  );
  assert.equal(res.statusCode, 201);
  const insert = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!;
  const a = insert.args as unknown[];
  assert.equal(a[4], "kling");
  assert.equal(a[5], "text");
  assert.equal(a[8], "kling/kling-v4.5-preview-video-generation");
  assert.equal(a[9], "21:9");
  assert.equal(a[10], "480P");
  assert.equal(a[11], 40);
  await app.close();

  const { db: db2 } = makeDb(
    regenVideoOnQuery(
      videoTaskRow({
        model: "kling/kling-v4.5-preview-video-generation",
        duration: -1,
      })
    )
  );
  const app2 = await buildApp(makeDeps({ db: db2 }));
  const bad = await app2.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "x" })
  );
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /时长参数非法/);
  await app2.close();
});


test("创建会话：接受 PixVerse V7 视频模型与 2K 清晰度偏好", async () => {
  const { db } = makeDb(defaultOnQuery());
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions", {
      modelPrefs: { videoModel: "pixverse/pixverse-v7-r2v", videoResolution: "2K" },
    })
  );
  assert.equal(res.statusCode, 201);
  await app.close();
});

test("regenerate-video：PixVerse 任务按 pixverse 分流并支持 2K/60 秒/3:2，非法时长拒绝", async () => {
  const { db, connCalls } = makeDb(
    regenVideoOnQuery(
      videoTaskRow({
        provider: "pixverse",
        model: "pixverse/pixverse-v7-r2v",
        mode: "reference",
        resolution: "2K",
        ratio: "3:2",
        duration: 60,
      })
    )
  );
  const app = await buildApp(makeDeps({ db }));
  const res = await app.inject(
    authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "镜头缓慢推近" })
  );
  assert.equal(res.statusCode, 201);
  const insert = connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!;
  const a = insert.args as unknown[];
  assert.equal(a[4], "pixverse");
  assert.equal(a[5], "reference");
  assert.equal(a[8], "pixverse/pixverse-v7-r2v");
  assert.equal(a[9], "3:2");
  assert.equal(a[10], "2K");
  assert.equal(a[11], 60);
  await app.close();

  for (const badDuration of [-1, 61, 2]) {
    const { db: db2 } = makeDb(
      regenVideoOnQuery(
        videoTaskRow({
          provider: "pixverse",
          model: "pixverse/pixverse-v7-r2v",
          duration: badDuration,
        })
      )
    );
    const app2 = await buildApp(makeDeps({ db: db2 }));
    const bad = await app2.inject(
      authedPost("/api/agent/sessions/11/regenerate-video", { recordId: 88, prompt: "x" })
    );
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /时长参数非法/);
    await app2.close();
  }
});
