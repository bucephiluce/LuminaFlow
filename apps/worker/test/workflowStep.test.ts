// workflow.step 处理器单测

import assert from "node:assert/strict";
import test from "node:test";
import {
  createWorkflowStepProcessor,
  type WorkflowStepDeps,
} from "../src/processors/workflowStep";
import { fakeJob, nullLogger, spy } from "./helpers";

function makeDeps(over: Partial<WorkflowStepDeps> = {}) {
  const getStepRun = spy(async (_runId: number, _stepKey: string) => null as {
    status: string;
    output: string | null;
  } | null);
  const ensureStepRunning = spy(async () => {});
  const succeedStep = spy<[number, string, string], Promise<void>>(async () => {});
  const failStep = spy(async () => {});
  const bumpStepAttempts = spy(async () => {});
  const succeedRun = spy<[number, string], Promise<void>>(async () => {});
  const failRun = spy<[number, string], Promise<void>>(async () => {});
  const enqueueStep = spy<[number, string], Promise<void>>(async () => {});
  const deps: WorkflowStepDeps = {
    getRun: async () => ({
      id: 1,
      status: "running",
      input: "  你好，世界  ",
      steps: [{ key: "stepA" }, { key: "stepB" }],
    }),
    getStepRun: getStepRun.fn,
    ensureStepRunning: ensureStepRunning.fn,
    succeedStep: succeedStep.fn,
    failStep: failStep.fn,
    bumpStepAttempts: bumpStepAttempts.fn,
    succeedRun: succeedRun.fn,
    failRun: failRun.fn,
    enqueueStep: enqueueStep.fn,
    logger: nullLogger,
    ...over,
  };
  return { deps, getStepRun, ensureStepRunning, succeedStep, failStep, bumpStepAttempts, succeedRun, failRun, enqueueStep };
}

test("stepA 正常执行：trim + 截断 100 字，置 succeeded 并入队 stepB", async () => {
  const { deps, succeedStep, enqueueStep, succeedRun } = makeDeps();
  const { job } = fakeJob({ runId: 1, stepKey: "stepA" });
  await createWorkflowStepProcessor(deps)(job);
  assert.deepEqual(succeedStep.calls[0], [1, "stepA", "你好，世界"]);
  assert.deepEqual(enqueueStep.calls[0], [1, "stepB"]);
  assert.equal(succeedRun.calls.length, 0);
});

test("stepA 重复投递幂等：已 succeeded 则直接入队下一步，不重复执行", async () => {
  const { deps, ensureStepRunning, succeedStep, enqueueStep } = makeDeps({
    getStepRun: async () => ({ status: "succeeded", output: "你好，世界" }),
  });
  const { job } = fakeJob({ runId: 1, stepKey: "stepA" });
  await createWorkflowStepProcessor(deps)(job);
  assert.equal(ensureStepRunning.calls.length, 0); // 不重新进入 running
  assert.equal(succeedStep.calls.length, 0); // 不重复写结局
  assert.deepEqual(enqueueStep.calls[0], [1, "stepB"]); // 重复入队由 jobId 去重
});

test("stepB 依赖边界：stepA 未完成 → 整个 run 置 failed「步骤依赖未满足」", async () => {
  const { deps, failStep, failRun, enqueueStep } = makeDeps({
    getStepRun: async (_runId, stepKey) =>
      stepKey === "stepA" ? { status: "running", output: null } : null,
  });
  const { job } = fakeJob({ runId: 1, stepKey: "stepB" });
  await createWorkflowStepProcessor(deps)(job); // 业务终态，不抛错重试
  assert.equal(failStep.calls.length, 1);
  assert.equal(failRun.calls.length, 1);
  assert.match(failRun.calls[0][1], /步骤依赖未满足/);
  assert.equal(enqueueStep.calls.length, 0);
});

test("stepB 成功（末步）：run 置 succeeded，output = B(stepA.output)", async () => {
  const { deps, succeedStep, succeedRun } = makeDeps({
    getStepRun: async (_runId, stepKey) =>
      stepKey === "stepA" ? { status: "succeeded", output: "你好，世界" } : null,
  });
  const { job } = fakeJob({ runId: 1, stepKey: "stepB" });
  await createWorkflowStepProcessor(deps)(job);
  assert.deepEqual(succeedStep.calls[0], [1, "stepB", "B(你好，世界)"]);
  assert.deepEqual(succeedRun.calls[0], [1, "B(你好，世界)"]);
});

test("步骤执行抛错：attempts+1，重试未用尽则抛给 BullMQ 退避重试", async () => {
  const { deps, bumpStepAttempts, failRun } = makeDeps({
    getRun: async () => ({
      id: 1,
      status: "running",
      input: "x",
      steps: [{ key: "stepX" }], // 未知步骤 → 执行抛错
    }),
  });
  const { job } = fakeJob({ runId: 1, stepKey: "stepX" }, 0); // 第 1 次
  await assert.rejects(createWorkflowStepProcessor(deps)(job), /未知步骤/);
  assert.equal(bumpStepAttempts.calls.length, 1);
  assert.equal(failRun.calls.length, 0);
});

test("步骤执行抛错且重试用尽：step failed + run failed", async () => {
  const { deps, failStep, failRun } = makeDeps({
    getRun: async () => ({
      id: 1,
      status: "running",
      input: "x",
      steps: [{ key: "stepX" }],
    }),
  });
  const { job } = fakeJob({ runId: 1, stepKey: "stepX" }, 1); // attemptsMade+1 = 2，用尽
  await createWorkflowStepProcessor(deps)(job);
  assert.equal(failStep.calls.length, 1);
  assert.equal(failRun.calls.length, 1);
  assert.match(failRun.calls[0][1], /未知步骤/);
});
