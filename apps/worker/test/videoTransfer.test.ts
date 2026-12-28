// video.transfer 处理器单测

import assert from "node:assert/strict";
import test from "node:test";
import {
  createVideoTransferProcessor,
  type VideoTransferDeps,
} from "../src/processors/videoTransfer";
import { fakeJob, makeTask, nullLogger, spy } from "./helpers";

function makeDeps(over: Partial<VideoTransferDeps> = {}) {
  const release = spy(async () => {});
  const deleteObject = spy<[string], Promise<void>>(async () => {});
  const succeedTransfer = spy<[number, string, string?], Promise<boolean>>(async () => true);
  const failTask = spy<[number, string], Promise<boolean>>(async () => true);
  const deps: VideoTransferDeps = {
    getTask: async () =>
      makeTask({ status: "running", providerTaskId: "remote-1" }),
    release: release.fn,
    saveVideo: async () => "assets/generated/videos/7/abc.mp4",
    deleteObject: deleteObject.fn,
    succeedTransfer: succeedTransfer.fn,
    failTask: failTask.fn,
    recordAttempt: async () => {},
    logger: nullLogger,
    ...over,
  };
  return { deps, release, deleteObject, succeedTransfer, failTask };
}

test("转存成功：条件 UPDATE 命中，置 succeeded 并释放槽", async () => {
  const { deps, succeedTransfer, release, deleteObject } = makeDeps();
  const { job } = fakeJob({ recordId: 1, videoUrl: "https://cdn/x.mp4" });
  await createVideoTransferProcessor(deps)(job);
  assert.deepEqual(succeedTransfer.calls[0], [1, "assets/generated/videos/7/abc.mp4", undefined]);
  assert.equal(deleteObject.calls.length, 0);
  assert.equal(release.calls.length, 1);
});

test("载荷带 sampleId：转存成功后透传给 succeedTransfer 落库", async () => {
  const { deps, succeedTransfer } = makeDeps();
  const { job } = fakeJob({
    recordId: 1,
    videoUrl: "https://cdn/x.mp4",
    sampleId: "sample-uuid-1",
  });
  await createVideoTransferProcessor(deps)(job);
  assert.deepEqual(succeedTransfer.calls[0], [
    1,
    "assets/generated/videos/7/abc.mp4",
    "sample-uuid-1",
  ]);
});

test("条件 UPDATE 0 行（任务已删/已终态）：删除刚传的孤儿对象", async () => {
  const { deps, deleteObject, release } = makeDeps({
    succeedTransfer: async () => false,
  });
  const { job } = fakeJob({ recordId: 1, videoUrl: "https://cdn/x.mp4" });
  await createVideoTransferProcessor(deps)(job); // 正常完成，不算作业失败
  assert.deepEqual(deleteObject.calls[0], ["assets/generated/videos/7/abc.mp4"]);
  assert.equal(release.calls.length, 1);
});

test("转存失败且重试未用尽：抛错交 BullMQ 退避重试，不判死不释放", async () => {
  const { deps, failTask, release } = makeDeps({
    saveVideo: async () => {
      throw new Error("HTTP 502");
    },
  });
  const { job } = fakeJob({ recordId: 1, videoUrl: "https://cdn/x.mp4" }, 0); // 第 1 次
  await assert.rejects(createVideoTransferProcessor(deps)(job), /HTTP 502/);
  assert.equal(failTask.calls.length, 0);
  assert.equal(release.calls.length, 0);
});

test("转存失败且重试用尽（第 3 次）：置 failed「产物转存失败：…」并释放槽", async () => {
  const { deps, failTask, release } = makeDeps({
    saveVideo: async () => {
      throw new Error("HTTP 502");
    },
  });
  const { job } = fakeJob({ recordId: 1, videoUrl: "https://cdn/x.mp4" }, 2); // attemptsMade+1 = 3
  await createVideoTransferProcessor(deps)(job); // 终败由 processor 收口，不再抛
  assert.equal(failTask.calls.length, 1);
  assert.match(failTask.calls[0][1], /^产物转存失败：HTTP 502$/);
  assert.equal(release.calls.length, 1);
});
