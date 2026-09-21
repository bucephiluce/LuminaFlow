// workflow.step 处理器：Mock 两步工作流执行器。
// - 步骤顺序以 definition_snapshot.steps 为准（启动时快照，定义后续编辑不影响运行中实例）；
// - stepA：run.input trim + 截断 100 字；stepB：依赖 stepA.output，组装 `B(...)`；
// - 依赖边界验证：stepA 非 succeeded 或 output 为空 → 整个 run 置 failed「步骤依赖未满足」；
// - 幂等：作业重复投递时若 step_run 已 succeeded，直接跳到「入队下一步」（重复无副作用）；
// - 执行抛错：step_run.attempts+1；BullMQ attempts:2（backoff 3s）用尽 → step failed + run failed。

import type { WorkflowStepJob } from "@luminaflow/contracts";
import type { WorkerLogger } from "../common";
import { errMsg, WORKFLOW_STEP_MAX_ATTEMPTS, type JobControl } from "../common";

export interface WorkflowRunData {
  id: number;
  status: string;
  input: string;
  steps: { key: string }[];
}

export interface WorkflowStepData {
  status: string;
  output: string | null;
}

export interface WorkflowStepDeps {
  getRun(runId: number): Promise<WorkflowRunData | null>;
  getStepRun(runId: number, stepKey: string): Promise<WorkflowStepData | null>;
  ensureStepRunning(runId: number, stepKey: string, seq: number): Promise<void>;
  succeedStep(runId: number, stepKey: string, output: string): Promise<void>;
  failStep(runId: number, stepKey: string, error: string): Promise<void>;
  bumpStepAttempts(runId: number, stepKey: string, error: string): Promise<void>;
  succeedRun(runId: number, output: string): Promise<void>;
  failRun(runId: number, error: string): Promise<void>;
  /** 入队下一步作业（jobId wf-<runId>-<stepKey>，重复入队去重无害） */
  enqueueStep(runId: number, stepKey: string): Promise<void>;
  logger: WorkerLogger;
}

/** 步骤依赖未满足：业务终态（不重试），run 直接判 failed */
class StepDependencyError extends Error {}

/** Mock 步骤执行逻辑（按 stepKey 分派；未知步骤抛错走重试/判死路径） */
async function executeStep(
  deps: WorkflowStepDeps,
  run: WorkflowRunData,
  stepKey: string
): Promise<string> {
  if (stepKey === "stepA") {
    // mock-normalize：归一化输入（trim + 截断 100 字）
    return run.input.trim().slice(0, 100);
  }
  if (stepKey === "stepB") {
    // mock-compose：依赖 stepA 输出组装结果
    const a = await deps.getStepRun(run.id, "stepA");
    if (!a || a.status !== "succeeded" || !a.output) {
      throw new StepDependencyError("步骤依赖未满足：stepA 未完成");
    }
    return `B(${a.output})`;
  }
  throw new Error(`未知步骤：${stepKey}`);
}

export function createWorkflowStepProcessor(deps: WorkflowStepDeps) {
  return async function process(job: JobControl<WorkflowStepJob>): Promise<void> {
    const { runId, stepKey } = job.data;
    const log = deps.logger.child({ runId, stepKey, job: "workflow.step" });

    const run = await deps.getRun(runId);
    if (!run || run.status !== "running") {
      log.info({ status: run?.status ?? null }, "[workflow.step] run 非 running，丢弃");
      return;
    }
    const idx = run.steps.findIndex((s) => s.key === stepKey);
    if (idx < 0) {
      await deps.failRun(runId, `步骤定义缺失：${stepKey}`);
      log.warn("[workflow.step] 步骤不在定义快照中，run 置 failed");
      return;
    }

    const stepRun = await deps.getStepRun(runId, stepKey);
    if (stepRun?.status === "failed") {
      // 终败步骤的重复投递：run 已 failed（或状态不一致等人工），丢弃
      log.info("[workflow.step] 步骤已是 failed 终态，丢弃");
      return;
    }

    let output: string;
    if (stepRun?.status === "succeeded") {
      // 幂等：重复投递不重复执行，直接复用结局推进
      output = stepRun.output ?? "";
      log.info("[workflow.step] 步骤已 succeeded，直接推进（幂等）");
    } else {
      await deps.ensureStepRunning(runId, stepKey, idx);
      try {
        output = await executeStep(deps, run, stepKey);
      } catch (err) {
        const message = errMsg(err);
        if (err instanceof StepDependencyError) {
          // 依赖边界：业务终态，step + run 双 failed，不重试
          await deps.failStep(runId, stepKey, message);
          await deps.failRun(runId, message);
          log.warn({ err: message }, "[workflow.step] 依赖未满足，run 置 failed");
          return;
        }
        await deps.bumpStepAttempts(runId, stepKey, message);
        if (job.attemptsMade + 1 >= WORKFLOW_STEP_MAX_ATTEMPTS) {
          await deps.failStep(runId, stepKey, message);
          await deps.failRun(runId, message);
          log.warn({ err: message }, "[workflow.step] 步骤终败，run 置 failed");
          return;
        }
        throw err; // 交给 BullMQ backoff 3s 重试
      }
      await deps.succeedStep(runId, stepKey, output);
      log.info({ output }, "[workflow.step] 步骤成功");
    }

    // 推进：有下一步入队；无则收官（run succeeded + output = 末步输出）
    const next = run.steps[idx + 1];
    if (next) {
      await deps.enqueueStep(runId, next.key);
      log.info({ next: next.key }, "[workflow.step] 已入队下一步");
    } else {
      await deps.succeedRun(runId, output);
      log.info("[workflow.step] 末步完成，run 置 succeeded");
    }
  };
}
