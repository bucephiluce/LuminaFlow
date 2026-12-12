// image.run 处理器单测

import assert from "node:assert/strict";
import test from "node:test";
import type { SubmitInput } from "@luminaflow/server";
import {
  createImageRunProcessor,
  type ImageRunDeps,
} from "../src/processors/imageRun";
import { fakeJob, makeTask, nullLogger, spy } from "./helpers";

const instantSleep = async () => {};

function makeDeps(over: Partial<ImageRunDeps> = {}) {
  const acquire = spy(async () => true);
  const release = spy(async () => {});
  const markRunning = spy(async () => true);
  const succeedTransfer = spy<[number, string, string[]?], Promise<boolean>>(async () => true);
  const failTask = spy<[number, string], Promise<boolean>>(async () => true);
  const markSubmitUnknown = spy<[number, string], Promise<boolean>>(async () => true);
  const saveImage = spy(async () => "assets/generated/images/7/abc.png");
  const deleteObject = spy<[string], Promise<void>>(async () => {});
  const deps: ImageRunDeps = {
    getTask: async () => makeTask({ status: "queued", creationType: "image" }),
    acquire: acquire.fn,
    release: release.fn,
    submit: async () => ({ taskId: "gptimg2-x" }),
    poll: async () => ({ status: "succeeded", imagePath: "assets/generated/images/7/abc.png" }),
    cancel: () => {},
    signMedia: (key) => `signed://${key}`,
    markRunning: markRunning.fn,
    succeedTransfer: succeedTransfer.fn,
    failTask: failTask.fn,
    markSubmitUnknown: markSubmitUnknown.fn,
    saveImage: saveImage.fn,
    deleteObject: deleteObject.fn,
    recordAttempt: async () => {},
    sleep: instantSleep,
    logger: nullLogger,
    ...over,
  };
  return { deps, acquire, release, markRunning, succeedTransfer, failTask, markSubmitUnknown, saveImage, deleteObject };
}

test("submit 抛无响应错误（超时/断连）：置 submit_unknown，禁止自动重试", async () => {
  const { deps, failTask, markSubmitUnknown, release } = makeDeps({
    submit: async () => {
      throw new TypeError("fetch failed");
    },
  });
  const { job } = fakeJob({ recordId: 1 });
  await createImageRunProcessor(deps)(job);
  assert.equal(markSubmitUnknown.calls.length, 1);
  assert.match(markSubmitUnknown.calls[0][1], /^提交结果未知：/);
  assert.equal(failTask.calls.length, 0);
  assert.equal(release.calls.length, 1);
});

test("onImageReady 在任务已删时拒绝转存（防孤儿对象），任务判 failed", async () => {
  let savedInput: SubmitInput | null = null;
  let taskReads = 0;
  const { deps, saveImage, failTask, release } = makeDeps({
    // 首次（queued 检查）返回任务；回调再查时任务已删
    getTask: async () =>
      taskReads++ === 0
        ? makeTask({ status: "queued", creationType: "image" })
        : null,
    submit: async (_p, input) => {
      savedInput = input;
      return { taskId: "gptimg2-x" };
    },
    // 模拟 provider：生成完成后调 onImageReady，回调抛错包装为 failed 结局（local）
    poll: async () => {
      try {
        await savedInput!.onImageReady!("b64data");
        return { status: "succeeded", imagePath: "x" };
      } catch (err) {
        return {
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
          errorKind: "local" as const,
        };
      }
    },
  });
  const { job } = fakeJob({ recordId: 1 });
  await createImageRunProcessor(deps)(job);
  assert.equal(saveImage.calls.length, 0); // 未转存
  assert.equal(failTask.calls.length, 1);
  assert.match(failTask.calls[0][1], /任务已删除，产物不再转存/);
  assert.equal(release.calls.length, 1);
});

test("poll 结局 failed + errorKind=network：置 submit_unknown（可能已计费）", async () => {
  const { deps, failTask, markSubmitUnknown, release } = makeDeps({
    poll: async () => ({ status: "failed", error: "上游超时", errorKind: "network" }),
  });
  const { job } = fakeJob({ recordId: 1 });
  await createImageRunProcessor(deps)(job);
  assert.equal(markSubmitUnknown.calls.length, 1);
  assert.equal(failTask.calls.length, 0);
  assert.equal(release.calls.length, 1);
});

test("poll 结局 succeeded + imagePath：置 succeeded 并释放槽恰好一次", async () => {
  const { deps, succeedTransfer, release } = makeDeps();
  const { job } = fakeJob({ recordId: 1 });
  await createImageRunProcessor(deps)(job);
  assert.deepEqual(succeedTransfer.calls[0], [
    1,
    "assets/generated/images/7/abc.png",
    ["assets/generated/images/7/abc.png"],
  ]);
  assert.equal(release.calls.length, 1);
});

test("succeedTransfer 0 行（任务已删）：删除已落盘的孤儿对象", async () => {
  const { deps, deleteObject, release } = makeDeps({
    succeedTransfer: async () => false,
  });
  const { job } = fakeJob({ recordId: 1 });
  await createImageRunProcessor(deps)(job);
  assert.deepEqual(deleteObject.calls[0], ["assets/generated/images/7/abc.png"]);
  assert.equal(release.calls.length, 1);
});


test("poll 多图结局：主产物与全部分层一起落库", async () => {
  const keys = [
    "assets/generated/images/7/layer-1.jpg",
    "assets/generated/images/7/layer-2.png",
    "assets/generated/images/7/layer-3.png",
  ];
  const { deps, succeedTransfer, release } = makeDeps({
    poll: async () => ({ status: "succeeded", imagePaths: keys }),
  });
  const { job } = fakeJob({ recordId: 1 });
  await createImageRunProcessor(deps)(job);
  assert.deepEqual(succeedTransfer.calls[0], [1, keys[0], keys]);
  assert.equal(release.calls.length, 1);
});

test("多图转存中途失败：清理已保存图层并判死", async () => {
  const deleted: string[] = [];
  let saves = 0;
  const { deps, failTask, release } = makeDeps({
    poll: async () => ({ status: "succeeded", imagesBase64: ["one", "two", "three"] }),
    saveImage: async () => {
      saves++;
      if (saves === 2) throw new Error("OSS 写入失败");
      return "assets/generated/images/7/layer-1.png";
    },
    deleteObject: async (key) => { deleted.push(key); },
  });
  const { job } = fakeJob({ recordId: 1 });
  await createImageRunProcessor(deps)(job);
  assert.deepEqual(deleted, ["assets/generated/images/7/layer-1.png"]);
  assert.equal(failTask.calls.length, 1);
  assert.equal(release.calls.length, 1);
});
