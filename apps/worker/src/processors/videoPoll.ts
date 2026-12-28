// video.poll 处理器：对应旧 queue.ts 的 pollTask（视频分支）。
// 语义迁移要点：
// - 旧「内存串行轮询 + lastPollAt 节奏」→ 每 10s 延迟重排一次本作业（moveToDelayed，
//   同 jobId，不占执行槽）；
// - 旧坑 9（写放大/updated_at 抖动）：running 分支不写库；瞬态 poll 失败不落库 error，
//   只记日志与 task_attempts；
// - 连续失败计数从内存 task.pollFailures 迁移到 job 载荷 pollCount（成功时归零）；
// - 并发槽由 video.submit 传入，本处理器走到终态（failed/超时/连续失败/无产物）时释放；
//   succeeded 时槽位转交 video.transfer。

import { DelayedError } from "bullmq";
import type { GenerationTask, VideoPollJob } from "@luminaflow/contracts";
import type { PollResult } from "@luminaflow/server";
import type { WorkerLogger } from "../common";
import {
  errMsg,
  MAX_POLL_FAILURES,
  MAX_TASK_AGE_MS,
  redispatchLater,
  SlotGuard,
  VIDEO_POLL_INTERVAL_MS,
  type JobControl,
} from "../common";

export interface VideoPollDeps {
  getTask(recordId: number): Promise<GenerationTask | null>;
  release(): Promise<void>;
  poll(providerName: string, providerTaskId: string): Promise<PollResult>;
  failTask(recordId: number, error: string): Promise<boolean>;
  recordAttempt(input: {
    recordId: number;
    kind: string;
    status: "succeeded" | "failed";
    error?: string;
    meta?: Record<string, unknown>;
  }): Promise<void>;
  /** 入队 video.transfer（载荷 {recordId, videoUrl, sampleId?}，jobId vtr-<recordId>） */
  enqueueTransfer(recordId: number, videoUrl: string, sampleId?: string): Promise<void>;
  /** Agent 终态钩子（判赢后调用；main 注入投 agent.progress，无 agentSessionId 为 no-op） */
  onTerminal?(task: GenerationTask, outcome: "succeeded" | "failed" | "submit_unknown"): Promise<void>;
  logger: WorkerLogger;
}

export function createVideoPollProcessor(deps: VideoPollDeps) {
  return async function process(job: JobControl<VideoPollJob>): Promise<void> {
    const { recordId } = job.data;
    const log = deps.logger.child({ taskId: recordId, job: "video.poll" });
    const slot = new SlotGuard({ release: () => deps.release() }, "video");

    const task = await deps.getTask(recordId);
    // 丢弃：任务消失、已离开 running（被删/已终态）、或状态残缺无远端任务 id
    if (!task || task.status !== "running" || !task.providerTaskId) {
      log.info(
        { status: task?.status ?? null },
        "[video.poll] 任务非 running 或无远端任务 id，丢弃"
      );
      return;
    }

    // 兜底超时：远端任务永远不完结时置 failed，释放并发槽（旧 MAX_TASK_AGE_MS）
    if (Date.now() - task.createdAt > MAX_TASK_AGE_MS) {
      if (await deps.failTask(recordId, "任务超时（超过 30 分钟未完成）")) {
        await deps.onTerminal?.(task, "failed");
        await slot.releaseOnce();
      }
      await deps.recordAttempt({
        recordId,
        kind: "video.poll",
        status: "failed",
        error: "任务超时（超过 30 分钟未完成）",
      });
      log.warn("[video.poll] 任务超龄，置 failed");
      return;
    }

    try {
      const result = await deps.poll(task.provider, task.providerTaskId);

      if (result.status === "running") {
        // 旧坑 9：remoteStatus 无变化不写库——本实现 running 分支本来就不产生任何
        // 需要落库的状态变化（库中无 remote_status 列），天然避免写放大与 updated_at 抖动
        await redispatchLater(job, VIDEO_POLL_INTERVAL_MS, {
          recordId,
          pollCount: 0, // 查询成功，连续失败计数归零
        });
      }

      if (result.status === "failed") {
        const error = result.error ?? "生成失败";
        if (await deps.failTask(recordId, error)) {
          await deps.onTerminal?.(task, "failed");
          await slot.releaseOnce();
        }
        await deps.recordAttempt({ recordId, kind: "video.poll", status: "failed", error });
        log.warn({ error }, "[video.poll] 远端任务失败");
        return;
      }

      // succeeded
      if (result.videoUrl) {
        await deps.enqueueTransfer(recordId, result.videoUrl, result.sampleId);
        await deps.recordAttempt({
          recordId,
          kind: "video.poll",
          status: "succeeded",
          meta: { provider_task_id: task.providerTaskId },
        });
        log.info("[video.poll] 远端成功，已入队产物转存");
        // 槽位转交 video.transfer（终态释放），此处不释放
        return;
      }
      // succeeded 但无产物
      if (await deps.failTask(recordId, "任务成功但未返回产物")) {
        await deps.onTerminal?.(task, "failed");
        await slot.releaseOnce();
      }
      await deps.recordAttempt({
        recordId,
        kind: "video.poll",
        status: "failed",
        error: "任务成功但未返回产物",
      });
      log.warn("[video.poll] 远端成功但未返回产物");
    } catch (err) {
      // DelayedError 是 running 分支「延迟重排」的控制流信号，必须穿透，不能当 poll 失败
      if (err instanceof DelayedError) throw err;
      const message = errMsg(err);
      const failures = (job.data.pollCount ?? 0) + 1;
      if (failures >= MAX_POLL_FAILURES) {
        // 连续失败超限：判死释放槽（旧 MAX_POLL_FAILURES 语义）
        const error = `连续 ${failures} 次查询失败，任务终止：${message}`;
        if (await deps.failTask(recordId, error)) {
          await deps.onTerminal?.(task, "failed");
          await slot.releaseOnce();
        }
        await deps.recordAttempt({ recordId, kind: "video.poll", status: "failed", error });
        log.warn({ failures }, "[video.poll] 连续查询失败超限，置 failed");
        return;
      }
      // 旧坑 9：瞬态失败只记日志与 task_attempts，不写库 error
      // （落库会让 running 任务详情挂上误导性错误行，抖动自愈后不消）
      await deps
        .recordAttempt({ recordId, kind: "video.poll", status: "failed", error: message })
        .catch(() => {}); // 审计写入失败不阻塞重排
      log.warn({ failures, err: message }, "[video.poll] 查询失败，稍后重试");
      await redispatchLater(job, VIDEO_POLL_INTERVAL_MS, {
        recordId,
        pollCount: failures,
      });
    }
  };
}
