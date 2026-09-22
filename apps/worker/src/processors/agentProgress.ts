// agent.progress 处理器：生成任务到终态后推进 Agent 会话 stage。
// 每个终态的 generation_records（agent_session_id 非空）都会投一个本事件
// （jobId aprog-<sessionId>-<recordId> 幂等），只有「该批任务全部终态」的那个事件
// 真正推进；stage 迁移走条件 UPDATE 判赢，并发到达的多个终态事件只有一个写消息。
//
// 竞态（生产实测）：mock 下图片秒级完成，终态钩子可能在 agent.run 的 LLM 循环
// 还没收尾（stage 仍是前置 review 阶段）时到达——此时不能简单忽略（agent.run 收尾
// 把 stage 置为 generating 后再无 progress 事件，会话会永久卡住），而是延迟重排
// 等收尾（5s × 12 = 60s 窗口，rc 计数在 job data 里，超限才告警忽略）。
// 其他 stage（asset_select/delivered 等）→ 忽略（幂等）。

import type {
  AgentProgressJob,
  AgentStage,
  CreationType,
  GenerationTask,
} from "@luminaflow/contracts";
import type { AgentSessionInternal } from "@luminaflow/server";
import {
  errMsg,
  redispatchLater,
  RESCHEDULE_DELAY_MS,
  type JobControl,
  type WorkerLogger,
} from "../common";
import type { AgentAppendInput } from "./agentRun";

export interface AgentProgressDeps {
  getSession(sessionId: number): Promise<AgentSessionInternal | null>;
  /** 查生成记录的 creationType（判定期望的 generating/review stage；记录不存在返回 null） */
  getRecord(recordId: number): Promise<{ creationType: CreationType } | null>;
  listTasks(sessionId: number): Promise<GenerationTask[]>;
  /** 条件 stage 迁移（from 匹配才推进），返回是否判赢 */
  transitionStage(sessionId: number, from: AgentStage, to: AgentStage): Promise<boolean>;
  markDone(sessionId: number): Promise<void>;
  failSession(sessionId: number, error: string): Promise<void>;
  appendMessage(input: AgentAppendInput): Promise<number>;
  logger: WorkerLogger;
}

/** record creationType → 期望的 generating stage 及其前置 review stage */
const STAGE_OF_TYPE: Record<
  CreationType,
  { generating: AgentStage; review: AgentStage }
> = {
  image: { generating: "image_generating", review: "asset_prompts_review" },
  video: { generating: "video_generating", review: "video_review" },
};

/** 前置 review 阶段的延迟重排上限：5s × 12 = 60s 窗口（等 agent.run 收尾置 generating） */
const PROGRESS_REDELIVER_MAX = 12;

/** 终态集合（与 generation_records.status 一致） */
const TERMINAL = new Set(["succeeded", "failed", "submit_unknown"]);

type ProgressJobData = AgentProgressJob & { rc?: number };

export function createAgentProgressProcessor(deps: AgentProgressDeps) {
  return async function process(job: JobControl<ProgressJobData>): Promise<void> {
    const { sessionId, recordId } = job.data;
    const log = deps.logger.child({ job: "agent.progress", sessionId, recordId });

    const session = await deps.getSession(sessionId);
    if (!session || session.status !== "active") {
      log.info({ status: session?.status ?? null }, "[agent.progress] 会话非 active，忽略");
      return;
    }

    // 按 record 的 creationType 得出期望的 generating stage（不能只看 session.stage：
    // 终态事件可能比 agent.run 收尾早到，见文件头竞态说明）
    const record = await deps.getRecord(recordId);
    if (!record) {
      log.warn("[agent.progress] 生成记录不存在，忽略");
      return;
    }
    const expected = STAGE_OF_TYPE[record.creationType];

    if (session.stage === expected.review) {
      // agent.run 收尾还在飞：延迟重排等它把 stage 置为 generating（60s 窗口）
      const rc = (job.data.rc ?? 0) + 1;
      if (rc > PROGRESS_REDELIVER_MAX) {
        log.warn(
          { stage: session.stage, rc },
          "[agent.progress] 等待 generating 阶段超时，忽略（agent.run 收尾可能异常，留待人工排查）"
        );
        return;
      }
      log.info({ rc }, "[agent.progress] 前置确认阶段，延迟重排等 agent.run 收尾");
      await redispatchLater(job, RESCHEDULE_DELAY_MS, { ...job.data, rc }); // 不返回（抛 DelayedError）
    }

    if (session.stage !== expected.generating) {
      // 其他 stage（asset_select/delivered 等）：幂等忽略
      log.info({ stage: session.stage }, "[agent.progress] 非生成中阶段，忽略");
      return;
    }

    const isImage = record.creationType === "image";
    const batch = (await deps.listTasks(sessionId)).filter((t) =>
      isImage ? t.creationType === "image" : t.creationType === "video"
    );
    // 未全部终态 → 不动作，等下一个终态事件
    if (batch.length === 0 || batch.some((t) => !TERMINAL.has(t.status))) {
      log.info("[agent.progress] 批次未全部终态，等待后续事件");
      return;
    }

    const succeeded = batch.filter((t) => t.status === "succeeded");
    const failedCount = batch.length - succeeded.length;

    try {
      if (isImage) {
        if (succeeded.length === 0) {
          // 图片全失败：挂起（用户可新建会话重来；单个失败任务仍可在资产页重试）
          await deps.appendMessage({
            sessionId,
            role: "assistant",
            kind: "error",
            content: `图片全部生成失败（${failedCount} 个），会话已挂起，请新建会话重试`,
          });
          await deps.failSession(sessionId, "图片生成全部失败");
          log.warn("[agent.progress] 图片全部失败，会话挂起");
          return;
        }
        // 有成功 → asset_select（条件迁移判赢，并发终态事件只有一个写消息）
        const won = await deps.transitionStage(sessionId, "image_generating", "asset_select");
        if (!won) {
          log.info("[agent.progress] stage 已被其他事件推进，忽略");
          return;
        }
        const assetKeys = succeeded.map((t) => t.videoPath).filter(Boolean) as string[];
        await deps.appendMessage({
          sessionId,
          role: "assistant",
          kind: "task_status",
          content:
            `图片生成完成：成功 ${succeeded.length} 项` +
            (failedCount > 0 ? `，失败 ${failedCount} 项（可在任务卡片重试）` : "") +
            "。请选定用于视频生成的资产；如果只需要这批图片，点下方「只要图片，到此交付」即可。",
          payload: {
            assetKeys,
            failedIds: batch.filter((t) => t.status !== "succeeded").map((t) => Number(t.id)),
          },
        });
        log.info({ succeeded: succeeded.length, failed: failedCount }, "[agent.progress] 进入选资产阶段");
        return;
      }

      // video_generating
      if (succeeded.length === 0) {
        await deps.appendMessage({
          sessionId,
          role: "assistant",
          kind: "error",
          content: `视频全部生成失败（${failedCount} 个），会话已挂起，请新建会话重试`,
        });
        await deps.failSession(sessionId, "视频生成全部失败");
        log.warn("[agent.progress] 视频全部失败，会话挂起");
        return;
      }
      const won = await deps.transitionStage(sessionId, "video_generating", "delivered");
      if (!won) {
        log.info("[agent.progress] stage 已被其他事件推进，忽略");
        return;
      }
      const videoKeys = succeeded.map((t) => t.videoPath).filter(Boolean) as string[];
      await deps.markDone(sessionId);
      await deps.appendMessage({
        sessionId,
        role: "assistant",
        kind: "task_status",
        content:
          `视频生成完成，交付 ${succeeded.length} 个视频` +
          (failedCount > 0 ? `（${failedCount} 个失败，可在任务卡片重试）` : "") +
          "。本次短剧制作流程已完成。",
        payload: { videoKeys },
      });
      log.info({ succeeded: succeeded.length, failed: failedCount }, "[agent.progress] 会话已交付");
    } catch (err) {
      // DB 抖动等：抛给 BullMQ 重试（attempts:3）；条件迁移保幂等，重跑安全
      log.warn({ err: errMsg(err) }, "[agent.progress] 处理异常，交 BullMQ 重试");
      throw err;
    }
  };
}
