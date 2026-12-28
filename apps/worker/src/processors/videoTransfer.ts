// video.transfer 处理器：对应旧 queue.ts 中「poll 到 videoUrl 后转存 OSS」的分支
// （saveVideo 内层重试上移到 BullMQ attempts:3 + 2s/4s 退避）。
// 语义迁移要点：
// - 旧「转存期间任务被删则不落盘」→ 分布式下改为「先传 OSS，再条件 UPDATE 判赢；
//   0 行则删除刚传的孤儿对象」（等价的副作用消除）；
// - 重试用尽 → failed「产物转存失败：…」并释放并发槽；成功也释放。
//   每个终态路径恰好 release 一次（SlotGuard + 集中终态点）。

import type { GenerationTask, VideoTransferJob } from "@luminaflow/contracts";
import type { WorkerLogger } from "../common";
import {
  errMsg,
  SlotGuard,
  VIDEO_TRANSFER_MAX_ATTEMPTS,
  type JobControl,
} from "../common";

export interface VideoTransferDeps {
  getTask(recordId: number): Promise<GenerationTask | null>;
  release(): Promise<void>;
  /** 下载远端视频并上传自有 OSS，返回对象 key（单次尝试；重试由 BullMQ 承担） */
  saveVideo(userId: number, url: string): Promise<string>;
  deleteObject(key: string): Promise<void>;
  /** running → succeeded 条件更新（重复转存/并发完成时只有一个赢）；sampleId 有值时写入样片 ID */
  succeedTransfer(recordId: number, key: string, sampleId?: string): Promise<boolean>;
  failTask(recordId: number, error: string): Promise<boolean>;
  recordAttempt(input: {
    recordId: number;
    kind: string;
    status: "succeeded" | "failed";
    error?: string;
    meta?: Record<string, unknown>;
  }): Promise<void>;
  /** Agent 终态钩子（判赢后调用；main 注入投 agent.progress，无 agentSessionId 为 no-op） */
  onTerminal?(task: GenerationTask, outcome: "succeeded" | "failed" | "submit_unknown"): Promise<void>;
  logger: WorkerLogger;
}

export function createVideoTransferProcessor(deps: VideoTransferDeps) {
  return async function process(job: JobControl<VideoTransferJob>): Promise<void> {
    const { recordId, videoUrl, sampleId } = job.data;
    const log = deps.logger.child({ taskId: recordId, job: "video.transfer" });

    const task = await deps.getTask(recordId);
    // 重复投递防护：必须 running（vpoll 入队后任务已完结/被删则丢弃）
    if (!task || task.status !== "running") {
      log.info({ status: task?.status ?? null }, "[video.transfer] 任务非 running，丢弃");
      return;
    }

    const slot = new SlotGuard({ release: () => deps.release() }, "video");
    try {
      const key = await deps.saveVideo(task.userId, videoUrl);

      const won = await deps.succeedTransfer(recordId, key, sampleId);
      if (!won) {
        // 条件 UPDATE 0 行：任务在转存期间被删/已终态——删除刚传的孤儿对象
        await deps.deleteObject(key).catch(() => {});
        await deps.recordAttempt({
          recordId,
          kind: "video.transfer",
          status: "succeeded",
          meta: { key, orphaned: true },
        });
        log.warn("[video.transfer] 任务已变更，已清理孤儿对象");
        await slot.releaseOnce();
        return;
      }
      await deps.recordAttempt({
        recordId,
        kind: "video.transfer",
        status: "succeeded",
        meta: { key },
      });
      log.info({ key }, "[video.transfer] 转存成功");
      await deps.onTerminal?.(task, "succeeded"); // succeedTransfer 已判赢（won=true）
      await slot.releaseOnce();
    } catch (err) {
      const message = errMsg(err);
      if (job.attemptsMade + 1 >= VIDEO_TRANSFER_MAX_ATTEMPTS) {
        // 重试用尽：终败（旧「2s/4s 重试 3 次再判死」语义，由 BullMQ attempts 承担）
        const error = `产物转存失败：${message}`;
        if (await deps.failTask(recordId, error)) await deps.onTerminal?.(task, "failed");
        await deps.recordAttempt({ recordId, kind: "video.transfer", status: "failed", error });
        log.warn({ err: message }, "[video.transfer] 转存终败");
        await slot.releaseOnce();
        return;
      }
      await deps
        .recordAttempt({ recordId, kind: "video.transfer", status: "failed", error: message })
        .catch(() => {});
      throw err; // 交给 BullMQ 退避重试
    }
  };
}
