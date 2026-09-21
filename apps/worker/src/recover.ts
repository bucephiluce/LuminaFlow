// 启动恢复扫描：worker 重启后把库里未完结的任务重新接上 BullMQ。
// 对应旧 queue.ts 的 recover()，语义差异（分布式可靠性升级）：
// - 旧实现 image running 一律重置 queued 重提（重新计费）；新实现置 submit_unknown
//   「Worker 重启中断，结果未知，可人工重试（不自动重新计费）」——同步长请求发出后
//   无法确认远端是否已受理，重提可能重复计费；
// - 视频 running 有 provider_task_id → 续接 video.poll；无 → 状态残缺置 submit_unknown；
// - submit_unknown 不自动处理（等人工 retry），只打统计日志。
// 所有「确保作业存在」的 add 都带幂等 jobId，重复恢复/并发启动去重无害。
// 单个恢复失败只打日志，不阻塞启动。

import type { DbPool } from "@luminaflow/server";
import type { WorkerLogger } from "./common";
import { errMsg } from "./common";
import { listActiveRecords, listRunningWorkflowRuns, listStepRuns } from "./db";

export interface RecoverDeps {
  db: DbPool;
  enqueueVideoSubmit(recordId: number): Promise<void>;
  enqueueVideoPoll(recordId: number): Promise<void>;
  enqueueImageRun(recordId: number): Promise<void>;
  enqueueWorkflowStep(runId: number, stepKey: string): Promise<void>;
  markSubmitUnknown(recordId: number, error: string): Promise<boolean>;
  logger: WorkerLogger;
}

const INTERRUPTED_MESSAGE =
  "Worker 重启中断，结果未知，可人工重试（不自动重新计费）";

export async function recoverOnStartup(deps: RecoverDeps): Promise<void> {
  const log = deps.logger.child({ job: "recover" });

  // ── 生成记录恢复 ──
  try {
    const rows = await listActiveRecords(deps.db);
    let submitUnknownCount = 0;
    for (const row of rows) {
      try {
        const isImage = row.creation_type === "image";
        if (row.status === "submit_unknown") {
          // 不自动处理（等人工核实后 retry），只统计
          submitUnknownCount++;
        } else if (row.status === "queued") {
          // 确保派发作业存在（重复 add 由 jobId 去重，幂等）
          if (isImage) await deps.enqueueImageRun(row.id);
          else await deps.enqueueVideoSubmit(row.id);
        } else if (row.status === "running") {
          if (isImage) {
            // 同步长请求结局随进程消亡，无法续传也无法确认远端是否受理
            await deps.markSubmitUnknown(row.id, INTERRUPTED_MESSAGE);
          } else if (row.provider_task_id) {
            await deps.enqueueVideoPoll(row.id);
          } else {
            await deps.markSubmitUnknown(
              row.id,
              "状态残缺：running 但无远端任务 id"
            );
          }
        }
      } catch (err) {
        log.warn({ recordId: row.id, err: errMsg(err) }, "[recover] 单条记录恢复失败");
      }
    }
    log.info(
      { total: rows.length, submitUnknown: submitUnknownCount },
      "[recover] 生成记录恢复扫描完成（submit_unknown 不自动处理，等人工 retry）"
    );
  } catch (err) {
    log.warn({ err: errMsg(err) }, "[recover] 生成记录恢复扫描失败（不阻塞启动）");
  }

  // ── 工作流恢复：running 的 run 找到第一个非终态步骤，确保对应作业存在 ──
  try {
    const runs = await listRunningWorkflowRuns(deps.db);
    for (const run of runs) {
      try {
        const stepRuns = await listStepRuns(deps.db, run.id);
        const statusOf = new Map(stepRuns.map((s) => [s.stepKey, s.status]));
        const next = run.steps.find((s) => {
          const st = statusOf.get(s.key);
          return st !== "succeeded" && st !== "skipped";
        });
        if (next) {
          await deps.enqueueWorkflowStep(run.id, next.key);
        } else {
          // 全部步骤终态但 run 还 running：状态不一致，留给人工/后续兜底
          log.warn({ runId: run.id }, "[recover] run 无待执行步骤但仍 running");
        }
      } catch (err) {
        log.warn({ runId: run.id, err: errMsg(err) }, "[recover] 单个 run 恢复失败");
      }
    }
    log.info({ runs: runs.length }, "[recover] 工作流恢复扫描完成");
  } catch (err) {
    log.warn({ err: errMsg(err) }, "[recover] 工作流恢复扫描失败（不阻塞启动）");
  }
}

export { INTERRUPTED_MESSAGE };
