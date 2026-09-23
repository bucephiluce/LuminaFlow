// video.submit 处理器：对应旧 queue.ts 的 submitTask（视频分支）。
// 语义迁移要点：
// - 旧「内存 Map 存在性检查（删除竞态）」→ 分布式下改为「条件 UPDATE affectedRows 判赢」；
// - 旧「并发槽计数」→ inflightLimiter（Redis 全局信号量），占不到槽延迟 5s 重排（不占执行槽）；
// - 错误分类（新语义，旧实现一律 failed）：收到 HTTP 响应 → failed；
//   无响应（超时/网络错误）→ submit_unknown（可能已计费，禁止自动重提）。
// - submit 成功后并发槽不释放，随任务转交 video.poll → video.transfer 终态释放。

import type { GenerationTask, VideoSubmitJob } from "@luminaflow/contracts";
import {
  hasHttpResponse,
  type SubmitInput,
  type SubmitResult,
} from "@luminaflow/server";
import type { WorkerLogger } from "../common";
import {
  errMsg,
  redispatchLater,
  RESCHEDULE_DELAY_MS,
  SlotGuard,
  type JobControl,
} from "../common";

export interface VideoSubmitDeps {
  getTask(recordId: number): Promise<GenerationTask | null>;
  acquire(): Promise<boolean>;
  release(): Promise<void>;
  submit(providerName: string, input: SubmitInput): Promise<SubmitResult>;
  /** media OSS key → 签名 URL（6 小时，百炼需在有效期内取到素材） */
  signMedia(key: string): string;
  markRunning(recordId: number, providerTaskId: string): Promise<boolean>;
  failTask(recordId: number, error: string): Promise<boolean>;
  markSubmitUnknown(recordId: number, error: string): Promise<boolean>;
  recordAttempt(input: {
    recordId: number;
    kind: string;
    status: "succeeded" | "failed";
    error?: string;
    meta?: Record<string, unknown>;
  }): Promise<void>;
  /** 入队延迟 10s 的 video.poll（pollCount:0） */
  enqueuePoll(recordId: number): Promise<void>;
  /** Agent 终态钩子（判赢后调用；main 注入投 agent.progress，无 agentSessionId 为 no-op） */
  onTerminal?(task: GenerationTask, outcome: "succeeded" | "failed" | "submit_unknown"): Promise<void>;
  logger: WorkerLogger;
}

export function createVideoSubmitProcessor(deps: VideoSubmitDeps) {
  return async function process(job: JobControl<VideoSubmitJob>): Promise<void> {
    const { recordId } = job.data;
    const log = deps.logger.child({ taskId: recordId, job: "video.submit" });

    const task = await deps.getTask(recordId);
    // 重复投递防护：非 queued 直接丢弃（jobId 去重之外的第二道防线）
    if (!task || task.status !== "queued") {
      log.info({ status: task?.status ?? null }, "[video.submit] 任务非 queued，丢弃");
      return;
    }

    // 全局在途槽：占不到则延迟 5s 重排（不占 Worker 执行槽空转）
    if (!(await deps.acquire())) {
      log.info("[video.submit] 无可用在途槽，延迟重排");
      await redispatchLater(job, RESCHEDULE_DELAY_MS); // 不返回（抛 DelayedError）
    }

    const slot = new SlotGuard({ release: () => deps.release() }, "video");
    try {
      const input: SubmitInput = {
        ...task.params,
        media: task.params.media.map((m) => ({
          type: m.type,
          url: m.key ? deps.signMedia(m.key) : (m.url ?? ""),
        })),
      };
      const { taskId } = await deps.submit(task.provider, input);

      const won = await deps.markRunning(recordId, taskId);
      if (!won) {
        // submit 成功但条件 UPDATE 0 行：任务已被删/状态已变。
        // 远端已受理（计费已发生）且无法取消，只记 attempts + 日志，不再跟进；
        // 槽位无人继承，立即释放。
        await deps.recordAttempt({
          recordId,
          kind: "video.submit",
          status: "succeeded",
          meta: { provider_task_id: taskId, orphaned: true },
        });
        log.warn("[video.submit] submit 成功但任务已变更，远端任务不再跟进");
        await slot.releaseOnce();
        return;
      }
      await deps.recordAttempt({
        recordId,
        kind: "video.submit",
        status: "succeeded",
        meta: { provider_task_id: taskId },
      });
      await deps.enqueuePoll(recordId);
      log.info({ providerTaskId: taskId }, "[video.submit] 提交成功，已入队轮询");
      // 槽位随任务转交 video.poll（终态释放），此处不释放
    } catch (err) {
      const message = errMsg(err);
      if (hasHttpResponse(err)) {
        // 收到 HTTP 响应（4xx/5xx、参数非法）：确定未被受理，直接判死
        if (await deps.failTask(recordId, `提交失败：${message}`)) {
          await deps.onTerminal?.(task, "failed");
        }
      } else {
        // 无响应（fetch 超时/网络错误）：结果未知，可能已受理计费，禁止自动重提
        if (await deps.markSubmitUnknown(recordId, `提交结果未知：${message}`)) {
          await deps.onTerminal?.(task, "submit_unknown");
        }
      }
      await deps.recordAttempt({
        recordId,
        kind: "video.submit",
        status: "failed",
        error: message,
      });
      await slot.releaseOnce();
      log.warn({ err: message }, "[video.submit] 提交失败");
    }
  };
}
