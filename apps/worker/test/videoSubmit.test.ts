// video.submit 处理器单测（fake db/limiter/provider，无真实 Redis/MySQL/网络）

import assert from "node:assert/strict";
import test from "node:test";
import { DelayedError } from "bullmq";
import { HttpResponseError } from "@luminaflow/server";
import {
  createVideoSubmitProcessor,
  type VideoSubmitDeps,
} from "../src/processors/videoSubmit";
import { fakeJob, makeTask, nullLogger, spy, type AttemptCall } from "./helpers";

function makeDeps(over: Partial<VideoSubmitDeps> = {}) {
  const acquire = spy(async () => true);
  const release = spy(async () => {});
  const submit = spy(async () => ({ taskId: "remote-1" }));
  const markRunning = spy<[number, string], Promise<boolean>>(async () => true);
  const failTask = spy<[number, string], Promise<boolean>>(async () => true);
  const markSubmitUnknown = spy<[number, string], Promise<boolean>>(async () => true);
  const enqueuePoll = spy<[number], Promise<void>>(async () => {});
  const recordAttempt = spy<[AttemptCall], Promise<void>>(async () => {});
  const deps: VideoSubmitDeps = {
    getTask: async () => makeTask({ status: "queued" }),
    acquire: acquire.fn,
    release: release.fn,
    submit: submit.fn,
    signMedia: (key) => `signed://${key}`,
    markRunning: markRunning.fn,
    failTask: failTask.fn,
    markSubmitUnknown: markSubmitUnknown.fn,
    recordAttempt: recordAttempt.fn,
    enqueuePoll: enqueuePoll.fn,
    logger: nullLogger,
    ...over,
  };
  return { deps, acquire, release, submit, markRunning, failTask, markSubmitUnknown, enqueuePoll, recordAttempt };
}

test("重复投递防护：任务已是 running，直接丢弃（不占槽、不提交）", async () => {
  const { deps, acquire, submit } = makeDeps({
    getTask: async () => makeTask({ status: "running" }),
  });
  const { job } = fakeJob({ recordId: 1 });
  await createVideoSubmitProcessor(deps)(job);
  assert.equal(acquire.calls.length, 0);
  assert.equal(submit.calls.length, 0);
});

test("无在途槽：延迟 5s 重排（moveToDelayed + DelayedError），不占执行槽空转", async () => {
  const { deps, submit } = makeDeps({ acquire: async () => false });
  const { job, state } = fakeJob({ recordId: 1 });
  await assert.rejects(createVideoSubmitProcessor(deps)(job), DelayedError);
  assert.ok(state.delayedTo !== null);
  assert.ok(state.delayedTo >= Date.now() + 4_000 && state.delayedTo <= Date.now() + 6_000);
  assert.equal(submit.calls.length, 0);
});

test("提交成功：置 running、记 attempts、入队延迟轮询；槽位转交不释放", async () => {
  const { deps, markRunning, enqueuePoll, release, recordAttempt } = makeDeps();
  const { job } = fakeJob({ recordId: 1 });
  await createVideoSubmitProcessor(deps)(job);
  assert.deepEqual(markRunning.calls[0], [1, "remote-1"]);
  assert.deepEqual(enqueuePoll.calls[0], [1]);
  assert.equal(release.calls.length, 0); // 槽随任务转交 video.poll
  assert.equal(recordAttempt.calls[0][0].status, "succeeded");
});

test("HTTP 响应错误（4xx/5xx）：置 failed，释放槽恰好一次", async () => {
  const { deps, failTask, markSubmitUnknown, release } = makeDeps({
    submit: async () => {
      throw new HttpResponseError("Wan3.0 提交失败：InvalidParameter", 400);
    },
  });
  const { job } = fakeJob({ recordId: 1 });
  await createVideoSubmitProcessor(deps)(job);
  assert.equal(failTask.calls.length, 1);
  assert.match(failTask.calls[0][1], /^提交失败：/);
  assert.equal(markSubmitUnknown.calls.length, 0);
  assert.equal(release.calls.length, 1);
});

test("无响应错误（fetch 超时/网络错误）：置 submit_unknown 禁止自动重提", async () => {
  const { deps, failTask, markSubmitUnknown, release } = makeDeps({
    submit: async () => {
      throw new TypeError("fetch failed"); // undici 网络层错误，无 HTTP 响应
    },
  });
  const { job } = fakeJob({ recordId: 1 });
  await createVideoSubmitProcessor(deps)(job);
  assert.equal(markSubmitUnknown.calls.length, 1);
  assert.match(markSubmitUnknown.calls[0][1], /^提交结果未知：/);
  assert.equal(failTask.calls.length, 0);
  assert.equal(release.calls.length, 1);
});

test("submit 成功但条件 UPDATE 0 行（任务已删）：只记录不跟进，释放槽位", async () => {
  const { deps, enqueuePoll, release, recordAttempt } = makeDeps({
    markRunning: async () => false,
  });
  const { job } = fakeJob({ recordId: 1 });
  await createVideoSubmitProcessor(deps)(job);
  assert.equal(enqueuePoll.calls.length, 0);
  assert.equal(release.calls.length, 1);
  assert.equal(recordAttempt.calls[0][0].meta?.orphaned, true);
});
