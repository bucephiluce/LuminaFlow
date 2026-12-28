// video.poll 处理器单测

import assert from "node:assert/strict";
import test from "node:test";
import { DelayedError } from "bullmq";
import {
  createVideoPollProcessor,
  type VideoPollDeps,
} from "../src/processors/videoPoll";
import { fakeJob, makeTask, nullLogger, spy } from "./helpers";

function makeDeps(over: Partial<VideoPollDeps> = {}) {
  const release = spy(async () => {});
  const failTask = spy<[number, string], Promise<boolean>>(async () => true);
  const enqueueTransfer = spy<[number, string, string?], Promise<void>>(async () => {});
  const recordAttempt = spy(async () => {});
  const deps: VideoPollDeps = {
    getTask: async () =>
      makeTask({ status: "running", providerTaskId: "remote-1" }),
    release: release.fn,
    poll: async () => ({ status: "running" }),
    failTask: failTask.fn,
    recordAttempt: recordAttempt.fn,
    enqueueTransfer: enqueueTransfer.fn,
    logger: nullLogger,
    ...over,
  };
  return { deps, release, failTask, enqueueTransfer, recordAttempt };
}

test("远端 running：延迟 10s 重排，连续失败计数归零，不写库", async () => {
  const { deps, failTask, release } = makeDeps();
  const { job, state } = fakeJob({ recordId: 1, pollCount: 3 });
  await assert.rejects(createVideoPollProcessor(deps)(job), DelayedError);
  assert.ok(state.delayedTo !== null);
  assert.ok(state.delayedTo >= Date.now() + 9_000 && state.delayedTo <= Date.now() + 11_000);
  assert.deepEqual(state.updated, { recordId: 1, pollCount: 0 }); // 查询成功归零
  assert.equal(failTask.calls.length, 0); // running 分支不产生任何写库
  assert.equal(release.calls.length, 0);
});

test("任务非 running / 无远端任务 id：直接丢弃", async () => {
  const { deps, release } = makeDeps({
    getTask: async () => makeTask({ status: "succeeded" }),
  });
  const { job } = fakeJob({ recordId: 1, pollCount: 0 });
  await createVideoPollProcessor(deps)(job);
  assert.equal(release.calls.length, 0);
});

test("远端 succeeded + videoUrl：入队 video.transfer，槽位转交不释放", async () => {
  const { deps, enqueueTransfer, release } = makeDeps({
    poll: async () => ({ status: "succeeded", videoUrl: "https://cdn/x.mp4" }),
  });
  const { job } = fakeJob({ recordId: 1, pollCount: 0 });
  await createVideoPollProcessor(deps)(job);
  assert.deepEqual(enqueueTransfer.calls[0], [1, "https://cdn/x.mp4", undefined]);
  assert.equal(release.calls.length, 0);
});

test("远端 succeeded 带 sampleId：随 video.transfer 入队透传", async () => {
  const { deps, enqueueTransfer } = makeDeps({
    poll: async () => ({
      status: "succeeded",
      videoUrl: "https://cdn/x.mp4",
      sampleId: "sample-uuid-1",
    }),
  });
  const { job } = fakeJob({ recordId: 1, pollCount: 0 });
  await createVideoPollProcessor(deps)(job);
  assert.deepEqual(enqueueTransfer.calls[0], [1, "https://cdn/x.mp4", "sample-uuid-1"]);
});

test("超龄 30 分钟：置 failed 且释放槽恰好一次", async () => {
  const { deps, failTask, release } = makeDeps({
    getTask: async () =>
      makeTask({
        status: "running",
        providerTaskId: "remote-1",
        createdAt: Date.now() - 31 * 60_000,
      }),
  });
  const { job } = fakeJob({ recordId: 1, pollCount: 0 });
  await createVideoPollProcessor(deps)(job);
  assert.deepEqual(failTask.calls[0], [1, "任务超时（超过 30 分钟未完成）"]);
  assert.equal(release.calls.length, 1);
});

test("连续 poll 失败达 20 次：置 failed 并释放槽", async () => {
  const { deps, failTask, release } = makeDeps({
    poll: async () => {
      throw new Error("网络抖动");
    },
  });
  const { job } = fakeJob({ recordId: 1, pollCount: 19 }); // 第 20 次连续失败
  await createVideoPollProcessor(deps)(job);
  assert.equal(failTask.calls.length, 1);
  assert.match(failTask.calls[0][1], /^连续 20 次查询失败，任务终止：/);
  assert.equal(release.calls.length, 1);
});

test("瞬态 poll 失败（未超限）：不写库 error，重排并累计连续失败计数", async () => {
  const { deps, failTask, release, recordAttempt } = makeDeps({
    poll: async () => {
      throw new Error("网络抖动");
    },
  });
  const { job, state } = fakeJob({ recordId: 1, pollCount: 0 });
  await assert.rejects(createVideoPollProcessor(deps)(job), DelayedError);
  assert.deepEqual(state.updated, { recordId: 1, pollCount: 1 }); // 连续计数 +1
  assert.equal(failTask.calls.length, 0); // 坑 9：瞬态失败不落库 error
  assert.equal(release.calls.length, 0);
  assert.equal(recordAttempt.calls.length, 1); // 只记日志与 task_attempts
});
