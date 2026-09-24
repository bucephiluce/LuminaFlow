// agent.run 处理器单测：in-memory 会话 store + 真实 buildAgentTools（fake db/oss）+
// 脚本化 runLoop，覆盖锁/文本回复/提案/确认全链路/异常重试/记忆压缩。

import assert from "node:assert/strict";
import test from "node:test";
import { DelayedError } from "bullmq";
import type {
  AgentLoopResult,
  AgentMessageRecord,
  AgentSessionInternal,
  AgentToolDeps,
  AppConfig,
  DbPool,
} from "@luminaflow/server";
import { buildAgentTools } from "@luminaflow/server";
import {
  createAgentRunProcessor,
  type AgentAppendInput,
  type AgentRunDeps,
} from "../src/processors/agentRun";
import { fakeJob, nullLogger } from "./helpers";

const SESSION_ID = 42;
const USER_ID = 7;

/** 测试共享内存 store：会话行、追加的消息、工具留痕、摘要写回 */
interface Store {
  session: AgentSessionInternal;
  messages: AgentMessageRecord[];
  appended: AgentAppendInput[];
  toolCallRecords: unknown[];
  summaryUpdates: { summary: string; upTo: number }[];
}

function makeSession(over: Partial<AgentSessionInternal> = {}): AgentSessionInternal {
  return {
    id: SESSION_ID,
    userId: USER_ID,
    title: "t",
    skillSlug: null,
    stage: "collecting",
    status: "active",
    running: false,
    modelPrefs: null,
    context: {},
    summary: null,
    summaryUpTo: null,
    error: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

let msgSeq = 1;
function makeMsg(over: Partial<AgentMessageRecord> = {}): AgentMessageRecord {
  return {
    id: msgSeq++,
    sessionId: SESSION_ID,
    role: "user",
    kind: "text",
    content: "你好",
    payload: null,
    tokenUsage: null,
    status: "done",
    createdAt: 0,
    ...over,
  };
}

/**
 * fake db pool：支撑真实工具的 mergeSessionContext（SELECT/UPDATE context 与 store 同步）、
 * recordAgentToolCall（INSERT 捕获）、dispatchGenerationTx（getConnection 事务捕获）。
 */
function makePool(store: Store, connCalls: { sql: string; args?: unknown[] }[]) {
  let recordSeq = 100;
  const db = {
    query: async (sql: string, args: unknown[]) => {
      if (sql.startsWith("SELECT context FROM agent_sessions")) {
        return [[{ context: JSON.stringify(store.session.context) }], []];
      }
      if (sql.startsWith("UPDATE agent_sessions SET context")) {
        store.session = {
          ...store.session,
          context: JSON.parse(args[0] as string) as Record<string, unknown>,
        };
        return [{}, []];
      }
      if (sql.includes("INSERT INTO agent_tool_calls")) {
        store.toolCallRecords.push(args);
        return [{}, []];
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
          return [{ insertId: recordSeq++ }, []];
        }
        return [{}, []];
      },
    }),
  } as unknown as DbPool;
  return db;
}

const fakeOss = {
  get: async () => ({ content: Buffer.from("x") }),
  list: async () => ({ prefixes: [], objects: [] }),
} as unknown as AgentToolDeps["oss"];

interface Harness {
  store: Store;
  connCalls: { sql: string; args?: unknown[] }[];
  releases: number[];
  summarizeCalls: unknown[];
  runLoopCalls: { messages: unknown[] }[];
  deps: AgentRunDeps;
}

function makeHarness(
  over: {
    session?: AgentSessionInternal;
    messages?: AgentMessageRecord[];
    acquire?: boolean;
    runLoop?: AgentRunDeps["runLoop"];
    contextMaxTokens?: number;
  } = {}
): Harness {
  const store: Store = {
    session: over.session ?? makeSession(),
    messages: over.messages ?? [makeMsg({ content: "帮我做个短剧" })],
    appended: [],
    toolCallRecords: [],
    summaryUpdates: [],
  };
  const connCalls: Harness["connCalls"] = [];
  const releases: number[] = [];
  const summarizeCalls: unknown[] = [];
  const runLoopCalls: Harness["runLoopCalls"] = [];
  const db = makePool(store, connCalls);

  const deps: AgentRunDeps = {
    getSession: async () => store.session,
    acquire: async () => over.acquire ?? true,
    release: async (id) => {
      releases.push(id);
    },
    listMessages: async () => store.messages,
    listTasks: async () => [],
    markDone: async (id) => {
      store.session = { ...store.session, status: "done" };
      void id;
    },
    readSkillBody: async () => null,
    signUrl: (k) => `signed://${k}`,
    appendMessage: async (input) => {
      store.appended.push(input);
      return 900 + store.appended.length;
    },
    mergeContext: async (id, patch) => {
      store.session = {
        ...store.session,
        context: { ...store.session.context, ...patch },
      };
    },
    updateStage: async (id, stage) => {
      store.session = { ...store.session, stage };
    },
    failSession: async (id, error) => {
      store.session = { ...store.session, status: "failed", error };
    },
    updateSummary: async (id, summary, upTo) => {
      store.summaryUpdates.push({ summary, upTo });
      store.session = { ...store.session, summary, summaryUpTo: upTo };
    },
    makeTools: ({ userId, sessionId, modelPrefs }) =>
      buildAgentTools({
        db,
        oss: fakeOss,
        signUrl: (k) => `signed://${k}`,
        config: {} as AppConfig,
        logger: nullLogger,
        userId,
        sessionId,
        modelPrefs,
      }),
    runLoop:
      over.runLoop ??
      (async (input) => {
        runLoopCalls.push({ messages: input.messages as unknown[] });
        return {
          finalText: "好的，我来帮你",
          toolCalls: [],
          usage: { promptTokens: 12, completionTokens: 6 },
          iterations: 1,
        };
      }),
    summarize: async (input) => {
      summarizeCalls.push(input);
      return "压缩后的摘要";
    },
    contextMaxTokens: over.contextMaxTokens ?? 8000,
    defaultImageModel: "gpt-image-2-vip",
    defaultVideoModel: "wan3.0-video",
    logger: nullLogger,
  };
  return { store, connCalls, releases, summarizeCalls, runLoopCalls, deps };
}

const defaultLoopResult: AgentLoopResult = {
  finalText: "好的",
  toolCalls: [],
  usage: { promptTokens: 1, completionTokens: 1 },
  iterations: 1,
};

test("failed 会话：job 直接完成（不抢锁、不跑 LLM）", async () => {
  const h = makeHarness({ session: makeSession({ status: "failed" }) });
  let acquireCalled = false;
  h.deps.acquire = async () => ((acquireCalled = true), true);
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 1 });
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(acquireCalled, false);
  assert.equal(h.store.appended.length, 0);
});

test("锁抢不到：确认会话仍 active 后延迟重投（DelayedError）", async () => {
  const h = makeHarness({ acquire: false });
  const { job, state } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 1 });
  await assert.rejects(
    () => createAgentRunProcessor(h.deps)(job),
    (err) => err instanceof DelayedError
  );
  assert.ok(state.delayedTo !== null); // moveToDelayed 已调用
  assert.equal(h.releases.length, 0); // 未抢到锁，不应释放
});

test("文本回复路径：assistant 消息落库（kind=text + token_usage），锁释放", async () => {
  const h = makeHarness();
  const { job } = fakeJob({
    sessionId: SESSION_ID,
    triggerMessageId: h.store.messages.at(-1)!.id,
  });
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(h.store.appended.length, 1);
  const msg = h.store.appended[0];
  assert.equal(msg.role, "assistant");
  assert.equal(msg.kind, "text");
  assert.equal(msg.content, "好的，我来帮你");
  assert.deepEqual(msg.tokenUsage, { promptTokens: 12, completionTokens: 6 });
  assert.deepEqual(h.releases, [SESSION_ID]);
  assert.equal(h.store.session.stage, "collecting"); // 无提案无任务，stage 不动
});

test("propose_script 路径：draft 落 context + stage=script_review + proposal 消息", async () => {
  const h = makeHarness({
    runLoop: async ({ tools }) => {
      const t = tools.find((x) => x.name === "propose_script")!;
      const output = (await t.invoke({
        scenes: [{ no: 1, title: "开场", description: "主角登场" }],
      })) as string;
      return {
        ...defaultLoopResult,
        finalText: "剧本已生成，请确认",
        toolCalls: [{ name: "propose_script", input: {}, output }],
      };
    },
  });
  const { job } = fakeJob({
    sessionId: SESSION_ID,
    triggerMessageId: h.store.messages.at(-1)!.id,
  });
  await createAgentRunProcessor(h.deps)(job);

  assert.deepEqual(h.store.session.context.draft, {
    type: "script",
    data: { scenes: [{ no: 1, title: "开场", description: "主角登场" }] },
  });
  assert.equal(h.store.session.stage, "script_review");
  const msg = h.store.appended.at(-1)!;
  assert.equal(msg.kind, "proposal");
  assert.equal(msg.content, "剧本已生成，请确认");
  assert.deepEqual(msg.payload, {
    type: "script",
    scenes: [{ no: 1, title: "开场", description: "主角登场" }],
  });
  // 工具留痕（agent_tool_calls）
  assert.equal(h.store.toolCallRecords.length, 1);
});

test("confirm_asset_prompts 全链路：draft 确认迁移 → create_image_tasks → image_generating", async () => {
  const draft = {
    type: "asset_prompts",
    data: { items: [{ key: "asset-1", purpose: "主图", prompt: "一只猫" }] },
  };
  const trigger = makeMsg({
    id: 88,
    content: "确认资产提示词",
    payload: { action: "confirm_asset_prompts" },
  });
  const h = makeHarness({
    session: makeSession({ stage: "asset_prompts_review", context: { draft } }),
    messages: [makeMsg({ id: 1 }), trigger],
    runLoop: async ({ tools, messages }) => {
      // 确认提示已注入 system 之后
      const hint = (messages[1] as { content: string }).content;
      assert.match(hint, /用户已确认资产提示词/);
      const t = tools.find((x) => x.name === "create_image_tasks")!;
      const output = (await t.invoke({
        items: [{ prompt: "一只猫", imageSize: "1024x1024" }],
      })) as string;
      return {
        ...defaultLoopResult,
        toolCalls: [{ name: "create_image_tasks", input: {}, output }],
      };
    },
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);

  // draft → assetPrompts 迁移，draft 清空
  assert.deepEqual(h.store.session.context.assetPrompts, draft.data);
  assert.equal(h.store.session.context.draft, null);
  // 真实 dispatchGenerationTx 落了 generation_records（agent_session_id 落库）
  const insert = h.connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!;
  assert.equal(insert.args![0], null); // conversation_id
  assert.equal(insert.args![1], SESSION_ID); // agent_session_id
  // stage 推进 + task_status 消息
  assert.equal(h.store.session.stage, "image_generating");
  const msg = h.store.appended.at(-1)!;
  assert.equal(msg.kind, "task_status");
  assert.deepEqual(msg.payload, { recordIds: [100] });
});

test("confirm_asset_prompts：LLM 选 edit_image_tasks（图生图条目）同样满足期望并推进 image_generating", async () => {
  const draft = {
    type: "asset_prompts",
    data: {
      items: [
        {
          key: "asset-1",
          purpose: "改图",
          prompt: "基于图1换背景",
          referenceAssetKeys: ["assets/images/7/a.png"],
        },
      ],
    },
  };
  const trigger = makeMsg({
    id: 88,
    content: "确认资产提示词",
    payload: { action: "confirm_asset_prompts" },
  });
  const h = makeHarness({
    session: makeSession({ stage: "asset_prompts_review", context: { draft } }),
    messages: [makeMsg({ id: 1 }), trigger],
    runLoop: async ({ tools }) => {
      const t = tools.find((x) => x.name === "edit_image_tasks")!;
      const output = (await t.invoke({
        items: [
          { prompt: "基于图1换背景", referenceAssetKeys: ["assets/images/7/a.png"] },
        ],
      })) as string;
      return {
        ...defaultLoopResult,
        toolCalls: [{ name: "edit_image_tasks", input: {}, output }],
      };
    },
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);

  // edit_image_tasks 建的同样落 generation_records（media 带参考图）+ stage 推进
  const insert = h.connCalls.find((c) => c.sql.includes("INSERT INTO generation_records"))!;
  assert.equal(
    insert.args![7],
    JSON.stringify([{ type: "reference_image", key: "assets/images/7/a.png" }])
  );
  assert.equal(h.store.session.stage, "image_generating");
  assert.equal(h.store.appended.at(-1)!.kind, "task_status");
});

test("confirm 时 draft 缺失：会话挂起 + error 消息（数据不一致不硬猜）", async () => {
  const trigger = makeMsg({
    id: 88,
    payload: { action: "confirm_script" },
  });
  const h = makeHarness({
    session: makeSession({ stage: "script_review" }), // context 无 draft
    messages: [trigger],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);

  assert.equal(h.store.session.status, "failed");
  const msg = h.store.appended.at(-1)!;
  assert.equal(msg.kind, "error");
  assert.match(msg.content, /数据不一致/);
  assert.deepEqual(h.releases, [SESSION_ID]); // 锁仍释放
});

test("确认动作与 stage 不匹配：跳过迁移按普通消息处理", async () => {
  const trigger = makeMsg({ id: 88, payload: { action: "confirm_video" } });
  const h = makeHarness({
    session: makeSession({ stage: "collecting" }),
    messages: [trigger],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(h.store.session.status, "active"); // 不挂起
  assert.equal(h.store.appended.at(-1)!.kind, "text");
});

test("LLM 异常（首次）：抛给 BullMQ 重试 + 锁释放，会话不挂起", async () => {
  const h = makeHarness({
    runLoop: async () => {
      throw new Error("LLM 超时");
    },
  });
  const { job } = fakeJob(
    { sessionId: SESSION_ID, triggerMessageId: h.store.messages.at(-1)!.id },
    0
  );
  await assert.rejects(() => createAgentRunProcessor(h.deps)(job), /LLM 超时/);
  assert.equal(h.store.session.status, "active");
  assert.deepEqual(h.releases, [SESSION_ID]);
});

test("LLM 异常（attempts 用尽）：会话挂起 + error 消息 + 不再抛错", async () => {
  const h = makeHarness({
    runLoop: async () => {
      throw new Error("LLM 超时");
    },
  });
  const { job } = fakeJob(
    { sessionId: SESSION_ID, triggerMessageId: h.store.messages.at(-1)!.id },
    2 // 第 3 次
  );
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(h.store.session.status, "failed");
  assert.equal(h.store.session.error, "Agent 执行失败，请新建会话重试"); // 脱敏文案
  const msg = h.store.appended.at(-1)!;
  assert.equal(msg.kind, "error");
  assert.deepEqual(h.releases, [SESSION_ID]);
});

test("压缩触发：context 超限时先 summarize 再装配（保留近 10 条原文）", async () => {
  const msgs = Array.from({ length: 15 }, (_, i) =>
    makeMsg({ id: i + 1, content: `消息${i + 1}` })
  );
  const h = makeHarness({ messages: msgs, contextMaxTokens: 1 });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 15 });
  await createAgentRunProcessor(h.deps)(job);

  assert.equal(h.summarizeCalls.length, 1);
  // 压缩到第 5 条（保留近 10 条：id 6-15）
  assert.deepEqual(h.store.summaryUpdates, [{ summary: "压缩后的摘要", upTo: 5 }]);
  // 重新装配后 runLoop 收到的上下文含摘要，且不含已被压缩的原文
  const llmMessages = h.runLoopCalls[0].messages as { content: unknown }[];
  const texts = llmMessages.map((m) => String(m.content));
  assert.ok(texts.some((t) => t.includes("压缩后的摘要")));
  assert.ok(!texts.some((t) => t.includes("消息1\n") || t === "消息1"));
  assert.ok(texts.some((t) => t === "消息15")); // 近 10 条原文保留
});

test("过期 trigger：存在更新的 user/assistant 消息时 job 变 no-op（防乱序重复提案）", async () => {
  // msg1 的 job 延迟重排期间，msg2 的 job 已执行完（产出 assistant msg3）
  const msgs = [
    makeMsg({ id: 1, content: "第一条" }),
    makeMsg({ id: 2, content: "第二条" }),
    makeMsg({ id: 3, role: "assistant", content: "第二条已处理" }),
  ];
  let runLoopCalled = false;
  let mergeCalled = false;
  const h = makeHarness({
    messages: msgs,
    runLoop: async () => {
      runLoopCalled = true;
      return defaultLoopResult;
    },
  });
  h.deps.mergeContext = async () => {
    mergeCalled = true;
  };
  // trigger=msg1（已被 msg3 覆盖）
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 1 });
  await createAgentRunProcessor(h.deps)(job);

  assert.equal(runLoopCalled, false); // 不跑 LLM
  assert.equal(mergeCalled, false); // 不做确认迁移
  assert.equal(h.store.appended.length, 0); // 不写任何消息
  assert.equal(h.store.session.status, "active"); // 不挂起
  assert.deepEqual(h.releases, [SESSION_ID]); // 锁正常释放
});

test("过期判定不误伤：tool 行与 trigger 自身的消息不触发 no-op", async () => {
  const msgs = [
    makeMsg({ id: 1, content: "需求" }),
    makeMsg({ id: 2, role: "tool", content: "工具留痕行" }), // tool 行不算「更新消息」
  ];
  const h = makeHarness({ messages: msgs });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 2 });
  await createAgentRunProcessor(h.deps)(job);
  // 正常走文本回复路径
  assert.equal(h.store.appended.at(-1)!.kind, "text");
});

test("模型输出特殊 token 垃圾：清洗后落库，全垃圾时用兜底文案", async () => {
  const h = makeHarness({
    runLoop: async () => ({
      ...defaultLoopResult,
      finalText: "<｜begin▁of▁sentence｜>##煤",
    }),
  });
  const { job } = fakeJob({
    sessionId: SESSION_ID,
    triggerMessageId: h.store.messages.at(-1)!.id,
  });
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(h.store.appended.at(-1)!.content, "##煤"); // 垃圾 token 被剥掉

  const h2 = makeHarness({
    runLoop: async () => ({
      ...defaultLoopResult,
      finalText: "<|im_start|>```",
    }),
  });
  const { job: job2 } = fakeJob({
    sessionId: SESSION_ID,
    triggerMessageId: h2.store.messages.at(-1)!.id,
  });
  await createAgentRunProcessor(h2.deps)(job2);
  assert.equal(
    h2.store.appended.at(-1)!.content,
    "（本次没有产出有效内容，请再说一次或换个说法）" // 清洗后为空 → 兜底文案
  );
});

test("确认轮纠偏：首次纯文本 → 纠偏后第二次调 propose_video_plan → 推进 video_review，usage 累加", async () => {
  const trigger = makeMsg({
    id: 88,
    content: "确认选定资产",
    payload: {
      action: "select_assets",
      selectedAssetKeys: ["assets/generated/images/7/a.png"],
    },
  });
  let loopCalls = 0;
  const h = makeHarness({
    session: makeSession({ stage: "asset_select" }),
    messages: [makeMsg({ id: 1 }), trigger],
    runLoop: async ({ tools }) => {
      loopCalls++;
      if (loopCalls === 1) {
        // 翻车现场：只用 markdown 描述视频计划，没调工具
        return {
          finalText: "视频计划如下：| 分镜 | 提示词 |……已提交。",
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 5 },
          iterations: 1,
        };
      }
      const t = tools.find((x) => x.name === "propose_video_plan")!;
      const output = (await t.invoke({
        items: [
          {
            key: "scene-1",
            prompt: "猫在跑",
            referenceAssetKeys: ["assets/generated/images/7/a.png"],
          },
        ],
      })) as string;
      return {
        finalText: "视频计划已提交",
        toolCalls: [{ name: "propose_video_plan", input: {}, output }],
        usage: { promptTokens: 20, completionTokens: 8 },
        iterations: 1,
      };
    },
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);

  assert.equal(loopCalls, 2); // 纠偏重试恰好一次
  assert.equal(h.store.session.stage, "video_review");
  const msg = h.store.appended.at(-1)!;
  assert.equal(msg.kind, "proposal");
  assert.equal((msg.payload as { type: string }).type, "video_plan");
  assert.deepEqual(msg.tokenUsage, { promptTokens: 30, completionTokens: 13 }); // 两轮累加
  // draft 落 context 待用户确认（propose 工具的确定性结果）
  assert.equal(
    (h.store.session.context.draft as { type: string }).type,
    "video_plan"
  );
});

test("确认轮纠偏两次都没调工具 → text 消息附「请回复『继续』重试」，stage 不动、不挂起", async () => {
  const trigger = makeMsg({
    id: 88,
    payload: { action: "confirm_script" },
  });
  let loopCalls = 0;
  const h = makeHarness({
    session: makeSession({
      stage: "script_review",
      context: {
        draft: { type: "script", data: { scenes: [{ no: 1, title: "t", description: "d" }] } },
      },
    }),
    messages: [makeMsg({ id: 1 }), trigger],
    runLoop: async () => {
      loopCalls++;
      return {
        finalText: "资产提示词如下：……",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
        iterations: 1,
      };
    },
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);

  assert.equal(loopCalls, 2);
  const msg = h.store.appended.at(-1)!;
  assert.equal(msg.kind, "text");
  assert.match(msg.content, /请回复「继续」重试/);
  assert.equal(h.store.session.stage, "script_review"); // stage 不动
  assert.equal(h.store.session.status, "active"); // 不挂起
});

test("普通消息轮纯文本：不触发纠偏重试（runLoop 只调一次）", async () => {
  let loopCalls = 0;
  const h = makeHarness({
    runLoop: async () => {
      loopCalls++;
      return {
        finalText: "随便聊聊",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
        iterations: 1,
      };
    },
  });
  const { job } = fakeJob({
    sessionId: SESSION_ID,
    triggerMessageId: h.store.messages.at(-1)!.id,
  });
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(loopCalls, 1);
  assert.equal(h.store.appended.at(-1)!.kind, "text");
});

test("收尾优先级：同一轮既有新 draft 又建成任务 → 任务创建优先（防 stage 撕裂）", async () => {
  const trigger = makeMsg({
    id: 88,
    payload: { action: "confirm_asset_prompts" },
  });
  const draft = {
    type: "asset_prompts",
    data: { items: [{ key: "asset-1", purpose: "主图", prompt: "一只猫" }] },
  };
  const h = makeHarness({
    session: makeSession({ stage: "asset_prompts_review", context: { draft } }),
    messages: [makeMsg({ id: 1 }), trigger],
    runLoop: async ({ tools }) => {
      // 一轮里既 propose（产生新 draft）又 create_image_tasks（建成任务）
      const pt = tools.find((x) => x.name === "propose_script")!;
      const proposalOut = (await pt.invoke({
        scenes: [{ no: 1, title: "开场", description: "主角登场" }],
      })) as string;
      const ct = tools.find((x) => x.name === "create_image_tasks")!;
      const taskOut = (await ct.invoke({ items: [{ prompt: "一只猫" }] })) as string;
      return {
        finalText: "好的",
        toolCalls: [
          { name: "propose_script", input: {}, output: proposalOut },
          { name: "create_image_tasks", input: {}, output: taskOut },
        ],
        usage: { promptTokens: 1, completionTokens: 1 },
        iterations: 1,
      };
    },
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);
  // 任务创建优先：stage 推进到 image_generating（不停留在 review），消息是 task_status 而非 proposal
  assert.equal(h.store.session.stage, "image_generating");
  assert.equal(h.store.appended.at(-1)!.kind, "task_status");
});

test("finish_with_images：asset_select 阶段全确定性交付（delivered+done+图片清单，不跑 LLM）", async () => {
  const trigger = makeMsg({
    id: 88,
    content: "只要图片，到此交付",
    payload: { action: "finish_with_images" },
  });
  let runLoopCalled = false;
  const h = makeHarness({
    session: makeSession({ stage: "asset_select" }),
    messages: [makeMsg({ id: 1 }), trigger],
    runLoop: async () => {
      runLoopCalled = true;
      return defaultLoopResult;
    },
  });
  h.deps.listTasks = async () => [
    {
      id: "1",
      creationType: "image",
      status: "succeeded",
      videoPath: "assets/generated/images/7/a.png",
    },
    { id: "2", creationType: "image", status: "failed" },
    {
      id: "3",
      creationType: "video",
      status: "succeeded",
      videoPath: "assets/generated/videos/7/b.mp4", // 视频不进图片交付清单
    },
  ] as never;
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);

  assert.equal(runLoopCalled, false); // 不跑 LLM
  assert.equal(h.store.session.stage, "delivered");
  assert.equal(h.store.session.status, "done");
  const msg = h.store.appended.at(-1)!;
  assert.equal(msg.kind, "task_status");
  assert.match(msg.content, /已交付 1 张图片/);
  assert.deepEqual(msg.payload, { assetKeys: ["assets/generated/images/7/a.png"] });
});

test("finish_with_images 与 stage 不符（重复/乱序投递）：按普通消息走 LLM，不重复交付", async () => {
  const trigger = makeMsg({ id: 88, payload: { action: "finish_with_images" } });
  let runLoopCalls = 0;
  const h = makeHarness({
    session: makeSession({ stage: "delivered", status: "active" }),
    messages: [makeMsg({ id: 1 }), trigger],
    runLoop: async () => {
      runLoopCalls++;
      return defaultLoopResult;
    },
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, triggerMessageId: 88 });
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(runLoopCalls, 1); // 走普通消息路径
  assert.equal(h.store.session.stage, "delivered"); // stage 不变
});

test("流式输出：publishDelta 逐增量发布到本会话频道，publishDone 在终态发出", async () => {
  const published: { ch: number; payload: string }[] = [];
  const h = makeHarness({
    runLoop: async (input) => {
      // 模拟真实链路：processor 把 deps.publishDelta 经 onDelta 传进 runLoop
      input.onDelta?.("你好");
      input.onDelta?.("，世界");
      return {
        finalText: "你好，世界",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
        iterations: 1,
      };
    },
  });
  // 注入 main.ts 同款 publish 实现语义（频道按 sessionId 隔离）
  h.deps.publishDelta = (sessionId, delta) => {
    published.push({ ch: sessionId, payload: JSON.stringify({ d: delta }) });
  };
  h.deps.publishDone = (sessionId) => {
    published.push({ ch: sessionId, payload: JSON.stringify({ done: true }) });
  };
  const { job } = fakeJob({
    sessionId: SESSION_ID,
    triggerMessageId: h.store.messages.at(-1)!.id,
  });
  await createAgentRunProcessor(h.deps)(job);

  const deltas = published.filter((p) => p.ch === SESSION_ID && p.payload.includes('"d"'));
  assert.deepEqual(
    deltas.map((p) => JSON.parse(p.payload).d),
    ["你好", "，世界"]
  );
  const dones = published.filter(
    (p) => p.ch === SESSION_ID && JSON.parse(p.payload).done === true
  );
  assert.equal(dones.length, 1); // 文本终态恰好一次 done
});

test("流式输出：未注入 publishDelta 时 onDelta 为 undefined（静默降级）", async () => {
  let gotOnDelta: unknown = "unset";
  const h = makeHarness({
    runLoop: async (input) => {
      gotOnDelta = input.onDelta;
      return defaultLoopResult;
    },
  });
  // 不注入 publishDelta/publishDone（harness 默认无）
  const { job } = fakeJob({
    sessionId: SESSION_ID,
    triggerMessageId: h.store.messages.at(-1)!.id,
  });
  await createAgentRunProcessor(h.deps)(job);
  assert.equal(gotOnDelta, undefined);
});

test("流式输出：重试用尽挂起时也发 publishDone（订阅方及时收尾）", async () => {
  const dones: number[] = [];
  const h = makeHarness({
    runLoop: async () => {
      throw new Error("LLM 超时");
    },
  });
  h.deps.publishDone = (sessionId) => {
    dones.push(sessionId);
  };
  const { job } = fakeJob(
    { sessionId: SESSION_ID, triggerMessageId: h.store.messages.at(-1)!.id },
    2 // 第 3 次（重试用尽）
  );
  await createAgentRunProcessor(h.deps)(job);
  assert.deepEqual(dones, [SESSION_ID]);
});
