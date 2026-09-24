// agent.progress 处理器单测：生成任务终态推进会话 stage（条件迁移幂等）。

import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStage, GenerationTask } from "@luminaflow/contracts";
import type { AgentSessionInternal } from "@luminaflow/server";
import {
  createAgentProgressProcessor,
  type AgentProgressDeps,
} from "../src/processors/agentProgress";
import type { AgentAppendInput } from "../src/processors/agentRun";
import { fakeJob, makeTask, nullLogger, spy } from "./helpers";

const SESSION_ID = 42;

function makeSession(over: Partial<AgentSessionInternal> = {}): AgentSessionInternal {
  return {
    id: SESSION_ID,
    userId: 7,
    title: "t",
    skillSlug: null,
    stage: "image_generating",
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

/** 会话任务（图片/视频，终态可配） */
function sessionTask(over: Partial<GenerationTask> = {}): GenerationTask {
  return makeTask({
    conversationId: null,
    agentSessionId: SESSION_ID,
    creationType: "image",
    status: "succeeded",
    videoPath: "assets/generated/images/7/x.png",
    ...over,
  });
}

function makeDeps(over: Partial<AgentProgressDeps> = {}) {
  const appended: AgentAppendInput[] = [];
  const transitionStage = spy<[number, AgentStage, AgentStage], Promise<boolean>>(
    async () => true
  );
  const markDone = spy<[number], Promise<void>>(async () => {});
  const failSession = spy<[number, string], Promise<void>>(async () => {});
  const deps: AgentProgressDeps = {
    getSession: async () => makeSession(),
    getRecord: async () => ({ creationType: "image" }), // 默认图片记录；video 用例覆盖
    listTasks: async () => [sessionTask()],
    transitionStage: transitionStage.fn,
    markDone: markDone.fn,
    recoverSession: async () => true, // 恢复路径用例在 makeRecoverDeps 覆盖
    failSession: failSession.fn,
    appendMessage: async (input) => {
      appended.push(input);
      return 1;
    },
    logger: nullLogger,
    ...over,
  };
  return { deps, appended, transitionStage, markDone, failSession };
}

test("image 部分成功 → asset_select + task_status 消息（assetKeys/failedIds）", async () => {
  const { deps, appended, transitionStage } = makeDeps({
    listTasks: async () => [
      sessionTask({ id: "1", status: "succeeded", videoPath: "assets/generated/images/7/a.png" }),
      sessionTask({ id: "2", status: "failed", videoPath: undefined }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 2 });
  await createAgentProgressProcessor(deps)(job);

  assert.deepEqual(transitionStage.calls, [[SESSION_ID, "image_generating", "asset_select"]]);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].kind, "task_status");
  assert.match(appended[0].content, /成功 1 项/);
  assert.match(appended[0].content, /失败 1 项/);
  assert.deepEqual(appended[0].payload, {
    assetKeys: ["assets/generated/images/7/a.png"],
    failedIds: [2],
  });
});

test("image 部分失败 → task_status 消息带失败任务的供应商错误原文", async () => {
  const { deps, appended } = makeDeps({
    listTasks: async () => [
      sessionTask({ id: "1", status: "succeeded", videoPath: "assets/generated/images/7/a.png" }),
      sessionTask({
        id: "2",
        status: "failed",
        videoPath: undefined,
        error: "图片生成失败（gpt-image-2-vip）：当前分组上游负载已饱和，请稍后再试",
      }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 2 });
  await createAgentProgressProcessor(deps)(job);

  assert.match(appended[0].content, /失败 1 项（图片生成失败（gpt-image-2-vip）：当前分组上游负载已饱和/);
});

test("image 全失败 → 会话挂起 + error 消息（含供应商失败原文；挂起原因保留「生成全部失败」字样供恢复判定）", async () => {
  const { deps, appended, transitionStage, failSession } = makeDeps({
    listTasks: async () => [
      sessionTask({ id: "1", status: "failed", error: "图片生成失败（gpt-image-2-vip）：上游负载已饱和" }),
      sessionTask({ id: "2", status: "submit_unknown", error: "提交结果未知：fetch failed" }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 2 });
  await createAgentProgressProcessor(deps)(job);

  assert.equal(transitionStage.calls.length, 0); // 不做 stage 迁移
  assert.equal(failSession.calls.length, 1);
  const [, reason] = failSession.calls[0];
  assert.match(reason, /图片生成全部失败：/); // 恢复路径靠「生成全部失败」子串判定，须保留
  assert.match(reason, /上游负载已饱和/); // 供应商原文透传
  assert.match(reason, /提交结果未知：fetch failed/); // 多种失败原因去重拼接
  assert.equal(appended.at(-1)!.kind, "error");
  assert.match(appended.at(-1)!.content, /全部生成失败/);
  assert.match(appended.at(-1)!.content, /上游负载已饱和/); // 用户可见消息同样带原因
});

test("image 全失败且任务无 error → 挂起原因不含多余后缀", async () => {
  const { deps, failSession } = makeDeps({
    listTasks: async () => [sessionTask({ id: "1", status: "failed" })],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(failSession.calls[0][1], "图片生成全部失败");
});

test("video 有成功 → delivered + markDone + 交付消息（videoKeys）", async () => {
  const { deps, appended, transitionStage, markDone } = makeDeps({
    getSession: async () => makeSession({ stage: "video_generating" }),
    getRecord: async () => ({ creationType: "video" }),
    listTasks: async () => [
      sessionTask({
        id: "1",
        creationType: "video",
        status: "succeeded",
        videoPath: "assets/generated/videos/7/a.mp4",
      }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);

  assert.deepEqual(transitionStage.calls, [[SESSION_ID, "video_generating", "delivered"]]);
  assert.equal(markDone.calls.length, 1);
  assert.match(appended.at(-1)!.content, /交付 1 个视频/);
  assert.deepEqual(appended.at(-1)!.payload, {
    videoKeys: ["assets/generated/videos/7/a.mp4"],
  });
});

test("video 全失败 → 会话挂起（原因带供应商原文）", async () => {
  const { deps, failSession, markDone, appended } = makeDeps({
    getSession: async () => makeSession({ stage: "video_generating" }),
    getRecord: async () => ({ creationType: "video" }),
    listTasks: async () => [
      sessionTask({
        id: "1",
        creationType: "video",
        status: "failed",
        error: "提交失败：InvalidParameter: ratio 不支持 21:9",
      }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(failSession.calls.length, 1);
  assert.match(failSession.calls[0][1], /视频生成全部失败：/);
  assert.match(failSession.calls[0][1], /InvalidParameter/);
  assert.match(appended.at(-1)!.content, /InvalidParameter/);
  assert.equal(markDone.calls.length, 0);
});

test("asset_select 阶段：再生任务终态写 task_status 消息（不迁移 stage，Agent 上下文可见）", async () => {
  const { deps, appended, transitionStage } = makeDeps({
    getSession: async () => makeSession({ stage: "asset_select" }),
    listTasks: async () => [
      sessionTask({ id: "5", status: "succeeded", videoPath: "assets/generated/images/7/regen.png" }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 5 });
  await createAgentProgressProcessor(deps)(job);

  assert.equal(transitionStage.calls.length, 0); // 不做 stage 迁移
  assert.equal(appended.length, 1);
  assert.equal(appended[0].kind, "task_status");
  assert.match(appended[0].content, /重新生成的图片已完成/);
  assert.deepEqual(appended[0].payload, {
    recordIds: [5],
    assetKeys: ["assets/generated/images/7/regen.png"],
  });
});

test("asset_select 阶段：再生失败写消息带失败原因（不迁移 stage）", async () => {
  const { deps, appended, transitionStage } = makeDeps({
    getSession: async () => makeSession({ stage: "asset_select" }),
    listTasks: async () => [
      sessionTask({
        id: "5",
        status: "failed",
        videoPath: undefined,
        error: "图片生成失败（gpt-image-2-vip）：上游负载已饱和",
      }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 5 });
  await createAgentProgressProcessor(deps)(job);

  assert.equal(transitionStage.calls.length, 0);
  assert.match(appended.at(-1)!.content, /重新生成失败：图片生成失败（gpt-image-2-vip）：上游负载已饱和/);
  assert.deepEqual(appended.at(-1)!.payload, { recordIds: [5] }); // 失败无 assetKeys
});

test("video 再生轮回：旧片+新片全部成功 → 重新 delivered + markDone（交付 2 个）", async () => {
  const { deps, appended, transitionStage, markDone } = makeDeps({
    getSession: async () => makeSession({ stage: "video_generating" }),
    getRecord: async () => ({ creationType: "video" }),
    listTasks: async () => [
      sessionTask({
        id: "1",
        creationType: "video",
        status: "succeeded",
        videoPath: "assets/generated/videos/7/old.mp4",
      }),
      sessionTask({
        id: "2",
        creationType: "video",
        status: "succeeded",
        videoPath: "assets/generated/videos/7/regen.mp4",
      }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 2 });
  await createAgentProgressProcessor(deps)(job);

  assert.deepEqual(transitionStage.calls, [[SESSION_ID, "video_generating", "delivered"]]);
  assert.equal(markDone.calls.length, 1); // 重新交付
  assert.match(appended.at(-1)!.content, /交付 2 个视频/);
  assert.deepEqual(appended.at(-1)!.payload, {
    videoKeys: ["assets/generated/videos/7/old.mp4", "assets/generated/videos/7/regen.mp4"],
  });
});

test("video 再生失败：旧片成功+新片失败 → 仍交付旧片，消息带失败原因并联动失败任务卡", async () => {
  const { deps, appended, transitionStage, markDone } = makeDeps({
    getSession: async () => makeSession({ stage: "video_generating" }),
    getRecord: async () => ({ creationType: "video" }),
    listTasks: async () => [
      sessionTask({
        id: "1",
        creationType: "video",
        status: "succeeded",
        videoPath: "assets/generated/videos/7/old.mp4",
      }),
      sessionTask({
        id: "2",
        creationType: "video",
        status: "failed",
        error: "提交失败：当前分组上游负载已饱和",
      }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 2 });
  await createAgentProgressProcessor(deps)(job);

  assert.deepEqual(transitionStage.calls, [[SESSION_ID, "video_generating", "delivered"]]);
  assert.equal(markDone.calls.length, 1);
  const msg = appended.at(-1)!;
  assert.match(msg.content, /交付 1 个视频/);
  assert.match(msg.content, /1 个失败：提交失败：当前分组上游负载已饱和/); // 失败原因原文
  assert.deepEqual(msg.payload, {
    videoKeys: ["assets/generated/videos/7/old.mp4"],
    recordIds: [2], // 联动 MiniTaskCard（含重试入口）
    failedIds: [2],
  });
});

test("批次未全部终态 → 不动作（等下一个终态事件）", async () => {
  const { deps, appended, transitionStage } = makeDeps({
    listTasks: async () => [
      sessionTask({ id: "1", status: "succeeded" }),
      sessionTask({ id: "2", status: "running" }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(transitionStage.calls.length, 0);
  assert.equal(appended.length, 0);
});

test("其他 stage 收到 progress → 幂等忽略", async () => {
  const { deps, appended, transitionStage } = makeDeps({
    getSession: async () => makeSession({ stage: "collecting" }),
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(transitionStage.calls.length, 0);
  assert.equal(appended.length, 0);
});

test("会话非 active → 忽略（不查任务）", async () => {
  let listCalled = false;
  const { deps } = makeDeps({
    getSession: async () => makeSession({ status: "failed" }),
    listTasks: async () => ((listCalled = true), []),
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(listCalled, false);
});

test("条件迁移判输（并发终态事件）→ 不写重复消息", async () => {
  const { deps, appended, markDone } = makeDeps({
    getSession: async () => makeSession({ stage: "video_generating" }),
    getRecord: async () => ({ creationType: "video" }),
    transitionStage: async () => false, // 另一个事件已推进
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(markDone.calls.length, 0);
  assert.equal(appended.length, 0);
});

test("竞态：record 图片 + stage 仍是 asset_prompts_review → 延迟重排且 rc 递增", async () => {
  const { deps, appended, transitionStage } = makeDeps({
    getSession: async () => makeSession({ stage: "asset_prompts_review" }),
  });
  const { job, state } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  const { DelayedError } = await import("bullmq");
  await assert.rejects(
    () => createAgentProgressProcessor(deps)(job),
    (err) => err instanceof DelayedError
  );
  assert.ok(state.delayedTo !== null); // moveToDelayed 已调用
  assert.deepEqual(state.updated, { sessionId: SESSION_ID, recordId: 1, rc: 1 });
  assert.equal(transitionStage.calls.length, 0); // 不推进
  assert.equal(appended.length, 0); // 不写消息
});

test("竞态：rc 超限（>12）→ 忽略不重排（agent.run 收尾异常，留 warn 待查）", async () => {
  const { deps, appended, transitionStage } = makeDeps({
    getSession: async () => makeSession({ stage: "asset_prompts_review" }),
  });
  const { job, state } = fakeJob({ sessionId: SESSION_ID, recordId: 1, rc: 12 });
  await createAgentProgressProcessor(deps)(job); // 第 13 次：不抛 DelayedError
  assert.equal(state.delayedTo, null);
  assert.equal(transitionStage.calls.length, 0);
  assert.equal(appended.length, 0);
});

test("video 对应关系：record 视频 + stage video_review → 延迟重排（不落成图片分支）", async () => {
  const { deps, transitionStage } = makeDeps({
    getSession: async () => makeSession({ stage: "video_review" }),
    getRecord: async () => ({ creationType: "video" }),
  });
  const { job, state } = fakeJob({ sessionId: SESSION_ID, recordId: 9 });
  const { DelayedError } = await import("bullmq");
  await assert.rejects(
    () => createAgentProgressProcessor(deps)(job),
    (err) => err instanceof DelayedError
  );
  assert.deepEqual(state.updated, { sessionId: SESSION_ID, recordId: 9, rc: 1 });
  assert.equal(transitionStage.calls.length, 0);
});

test("生成记录不存在 → 忽略（不查任务不推进）", async () => {
  let listCalled = false;
  const { deps, transitionStage } = makeDeps({
    getRecord: async () => null,
    listTasks: async () => ((listCalled = true), []),
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 404 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(listCalled, false);
  assert.equal(transitionStage.calls.length, 0);
});

/* ==================== 「全部失败挂起 → 重试成功 → 会话恢复」 ==================== */

function makeRecoverDeps(over: Partial<AgentProgressDeps> = {}) {
  const appended: AgentAppendInput[] = [];
  const transitionStage = spy<[number, AgentStage, AgentStage], Promise<boolean>>(
    async () => true
  );
  const markDone = spy<[number], Promise<void>>(async () => {});
  const recoverSession = spy<[number], Promise<boolean>>(async () => true);
  const failSession = spy<[number, string], Promise<void>>(async () => {});
  const deps: AgentProgressDeps = {
    getSession: async () =>
      makeSession({
        stage: "image_generating",
        status: "failed",
        error: "图片生成全部失败",
      }),
    getRecord: async () => ({ creationType: "image" }),
    listTasks: async () => [sessionTask()],
    transitionStage: transitionStage.fn,
    markDone: markDone.fn,
    recoverSession: recoverSession.fn,
    failSession: failSession.fn,
    appendMessage: async (input) => {
      appended.push(input);
      return 1;
    },
    logger: nullLogger,
    ...over,
  };
  return { deps, appended, transitionStage, markDone, recoverSession, failSession };
}

test("恢复路径（图片）：重试成功 → recoverSession + asset_select + 恢复消息（assetKeys）", async () => {
  const { deps, appended, transitionStage, recoverSession, markDone } =
    makeRecoverDeps({
      listTasks: async () => [
        sessionTask({
          id: "9",
          status: "succeeded",
          videoPath: "assets/generated/images/7/retry-ok.png",
        }),
      ],
    });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 9 });
  await createAgentProgressProcessor(deps)(job);

  assert.deepEqual(recoverSession.calls, [[SESSION_ID]]);
  assert.deepEqual(transitionStage.calls, [
    [SESSION_ID, "image_generating", "asset_select"],
  ]);
  assert.equal(markDone.calls.length, 0); // 图片不交付
  const msg = appended.at(-1)!;
  assert.equal(msg.kind, "task_status");
  assert.match(msg.content, /重试成功/);
  assert.deepEqual((msg.payload as { assetKeys: string[] }).assetKeys, [
    "assets/generated/images/7/retry-ok.png",
  ]);
});

test("恢复路径（图片）：重试中的任务未到终态 → 等待不动作", async () => {
  const { deps, recoverSession, transitionStage, appended } = makeRecoverDeps({
    listTasks: async () => [
      sessionTask({ id: "1", status: "failed" }),
      sessionTask({ id: "2", status: "running" }),
    ],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(recoverSession.calls.length, 0);
  assert.equal(transitionStage.calls.length, 0);
  assert.equal(appended.length, 0);
});

test("恢复路径（图片）：重试仍全部失败 → 不恢复，会话保持挂起", async () => {
  const { deps, recoverSession, transitionStage, appended } = makeRecoverDeps({
    listTasks: async () => [sessionTask({ id: "1", status: "failed" })],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(recoverSession.calls.length, 0);
  assert.equal(transitionStage.calls.length, 0);
  assert.equal(appended.length, 0);
});

test("恢复路径（图片）：非「生成全部失败」的挂起原因 → 不自动恢复", async () => {
  const { deps, recoverSession, appended } = makeRecoverDeps({
    getSession: async () =>
      makeSession({
        stage: "image_generating",
        status: "failed",
        error: "Agent 执行失败，请新建会话重试", // 非生成失败类错误
      }),
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 1 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(recoverSession.calls.length, 0);
  assert.equal(appended.length, 0);
});

test("恢复路径（视频）：重试成功 → recoverSession + delivered + markDone + 恢复消息", async () => {
  const { deps, appended, transitionStage, recoverSession, markDone } =
    makeRecoverDeps({
      getSession: async () =>
        makeSession({
          stage: "video_generating",
          status: "failed",
          error: "视频生成全部失败",
        }),
      getRecord: async () => ({ creationType: "video" }),
      listTasks: async () => [
        sessionTask({
          id: "7",
          creationType: "video",
          status: "succeeded",
          videoPath: "assets/generated/videos/7/retry-ok.mp4",
        }),
      ],
    });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 7 });
  await createAgentProgressProcessor(deps)(job);

  assert.deepEqual(recoverSession.calls, [[SESSION_ID]]);
  assert.deepEqual(transitionStage.calls, [
    [SESSION_ID, "video_generating", "delivered"],
  ]);
  assert.deepEqual(markDone.calls, [[SESSION_ID]]);
  const msg = appended.at(-1)!;
  assert.equal(msg.kind, "task_status");
  assert.match(msg.content, /重试成功，视频生成完成/);
  assert.deepEqual((msg.payload as { videoKeys: string[] }).videoKeys, [
    "assets/generated/videos/7/retry-ok.mp4",
  ]);
});

test("恢复路径：recoverSession 判输（已被其他路径恢复）→ 不写消息", async () => {
  const { deps, appended, transitionStage } = makeRecoverDeps({
    recoverSession: async () => false,
    listTasks: async () => [sessionTask({ id: "9", status: "succeeded" })],
  });
  const { job } = fakeJob({ sessionId: SESSION_ID, recordId: 9 });
  await createAgentProgressProcessor(deps)(job);
  assert.equal(transitionStage.calls.length, 0);
  assert.equal(appended.length, 0);
});
