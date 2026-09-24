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
  /** 恢复挂起会话：failed → active + 清 error（重试任务成功后的会话恢复用） */
  recoverSession(sessionId: number): Promise<boolean>;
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

/** 批次失败原因摘要（去重拼接、截断）。generation_records.error 落库时已是供应商/业务原文
 * （上游饱和/参数非法/内容审核等，无堆栈无密钥），这里只做聚合不再加工——
 * 坑 10 的基础设施脱敏边界不变（API catch 层仍通用文案）。 */
function summarizeFailReasons(batch: GenerationTask[]): string {
  const reasons = [
    ...new Set(
      batch
        .filter((t) => t.status !== "succeeded" && t.error)
        .map((t) => t.error!.trim())
    ),
  ];
  if (reasons.length === 0) return "";
  const joined = reasons.join("；");
  return joined.length > 500 ? `${joined.slice(0, 500)}…` : joined;
}

type ProgressJobData = AgentProgressJob & { rc?: number };

export function createAgentProgressProcessor(deps: AgentProgressDeps) {
  return async function process(job: JobControl<ProgressJobData>): Promise<void> {
    const { sessionId, recordId } = job.data;
    const log = deps.logger.child({ job: "agent.progress", sessionId, recordId });

    const session = await deps.getSession(sessionId);
    if (!session) return;

    // 「全部生成失败挂起 → 用户重试任务成功」的恢复路径：
    // failSession 时 stage 停在 *_generating 不动，重试到终态后本事件再次到达。
    // 可恢复条件：status='failed' 且 error 是「生成全部失败」（其他挂起原因不自动恢复）。
    const isRecoverableFail =
      session.status === "failed" && session.error?.includes("生成全部失败");
    if (session.status !== "active" && !isRecoverableFail) {
      log.info({ status: session.status }, "[agent.progress] 会话非 active，忽略");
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
    const isImage = record.creationType === "image";

    if (isRecoverableFail) {
      // 恢复路径：stage 必须还停在 generating（用户若已走其他路径处理过则不动）
      if (session.stage !== expected.generating) {
        log.info(
          { stage: session.stage },
          "[agent.progress] 挂起会话 stage 已变化，不自动恢复"
        );
        return;
      }
      const batch = (await deps.listTasks(sessionId)).filter(
        (t) => t.creationType === record.creationType
      );
      // 还有重试中的任务未到终态 → 等它的终态事件再判定
      if (batch.some((t) => t.status === "queued" || t.status === "running")) {
        log.info("[agent.progress] 重试中的任务未完成，等待后续终态事件");
        return;
      }
      const recovered = batch.filter((t) => t.status === "succeeded");
      if (recovered.length === 0) {
        log.info("[agent.progress] 重试仍全部失败，会话保持挂起");
        return;
      }
      // 恢复会话 active + 按现有规则推进（条件迁移判赢，并发终态事件只有一个写消息）
      const won = await deps.recoverSession(sessionId);
      if (!won) {
        log.info("[agent.progress] 会话已被其他路径恢复，忽略");
        return;
      }
      if (isImage) {
        const moved = await deps.transitionStage(
          sessionId,
          "image_generating",
          "asset_select"
        );
        if (!moved) {
          log.info("[agent.progress] stage 已被其他事件推进，忽略");
          return;
        }
        const assetKeys = recovered
          .map((t) => t.videoPath)
          .filter(Boolean) as string[];
        await deps.appendMessage({
          sessionId,
          role: "assistant",
          kind: "task_status",
          content:
            `重试成功，图片生成完成：成功 ${recovered.length} 项` +
            (recovered.length < batch.length
              ? `，失败 ${batch.length - recovered.length} 项（可继续重试）`
              : "") +
            "。请选定用于视频生成的资产；如果只需要这批图片，点下方「只要图片，到此交付」即可。",
          payload: {
            recordIds: recovered.map((t) => Number(t.id)),
            assetKeys,
            failedIds: batch
              .filter((t) => t.status !== "succeeded")
              .map((t) => Number(t.id)),
          },
        });
        log.info(
          { recovered: recovered.length },
          "[agent.progress] 重试成功，会话已恢复并进入选资产阶段"
        );
        return;
      }
      const moved = await deps.transitionStage(
        sessionId,
        "video_generating",
        "delivered"
      );
      if (!moved) {
        log.info("[agent.progress] stage 已被其他事件推进，忽略");
        return;
      }
      const videoKeys = recovered
        .map((t) => t.videoPath)
        .filter(Boolean) as string[];
      await deps.markDone(sessionId);
      await deps.appendMessage({
        sessionId,
        role: "assistant",
        kind: "task_status",
        content:
          `重试成功，视频生成完成，交付 ${recovered.length} 个视频` +
          (recovered.length < batch.length
            ? `（${batch.length - recovered.length} 个失败，可继续重试）`
            : "") +
          "。本次短剧制作流程已完成。",
        payload: {
          recordIds: recovered.map((t) => Number(t.id)),
          videoKeys,
        },
      });
      log.info(
        { recovered: recovered.length },
        "[agent.progress] 重试成功，会话已恢复并交付"
      );
      return;
    }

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
      // 选资产环节的再生任务（regenerate-image API 确定性直达创建）终态：
      // 不做 stage 迁移，只写一条 task_status 消息——用户面板可见（MiniTaskCard 联动），
      // Agent 后续轮次的上下文（消息流）也能看到再生结果，不出现「用户再生过图 Agent 不知道」的错位
      if (session.stage === "asset_select" && isImage) {
        const t = (await deps.listTasks(sessionId)).find(
          (x) => Number(x.id) === recordId
        );
        if (!t) return;
        await deps.appendMessage({
          sessionId,
          role: "assistant",
          kind: "task_status",
          content:
            t.status === "succeeded"
              ? "重新生成的图片已完成，已加入候选网格，可勾选后继续。"
              : `重新生成失败${t.error ? `：${t.error}` : ""}。可在任务卡片重试，或调整提示词再次重新生成。`,
          payload: {
            recordIds: [recordId],
            ...(t.status === "succeeded" && t.videoPath
              ? { assetKeys: [t.videoPath] }
              : {}),
          },
        });
        log.info({ status: t.status }, "[agent.progress] 选资产环节再生任务终态，已写消息");
        return;
      }
      // 其他 stage（delivered 等）：幂等忽略
      log.info({ stage: session.stage }, "[agent.progress] 非生成中阶段，忽略");
      return;
    }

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
    const failReason = summarizeFailReasons(batch);

    try {
      if (isImage) {
        if (succeeded.length === 0) {
          // 图片全失败：挂起（用户可新建会话重来；单个失败任务仍可在资产页重试）。
          // 挂起原因与消息都带供应商原文要点（用户可见、Agent 恢复轮可据此决策）；
          // error 保留「生成全部失败」字样（上方 isRecoverableFail 依它判定恢复路径）
          await deps.appendMessage({
            sessionId,
            role: "assistant",
            kind: "error",
            content:
              `图片全部生成失败（${failedCount} 个）` +
              (failReason ? `：${failReason}` : "") +
              "。可点任务卡片「重试」恢复会话，或新建会话重试",
          });
          await deps.failSession(
            sessionId,
            `图片生成全部失败${failReason ? `：${failReason}` : ""}`
          );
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
            (failedCount > 0
              ? `，失败 ${failedCount} 项${failReason ? `（${failReason}）` : ""}，可在任务卡片重试`
              : "") +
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
          content:
            `视频全部生成失败（${failedCount} 个）` +
            (failReason ? `：${failReason}` : "") +
            "。可点任务卡片「重试」恢复会话，或新建会话重试",
        });
        await deps.failSession(
          sessionId,
          `视频生成全部失败${failReason ? `：${failReason}` : ""}`
        );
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
      const failedIds = batch
        .filter((t) => t.status !== "succeeded")
        .map((t) => Number(t.id));
      await deps.appendMessage({
        sessionId,
        role: "assistant",
        kind: "task_status",
        content:
          `视频生成完成，交付 ${succeeded.length} 个视频` +
          (failedCount > 0
            ? `（${failedCount} 个失败${failReason ? `：${failReason}` : ""}，可在任务卡片重试）`
            : "") +
          "。本次短剧制作流程已完成。",
        // recordIds 联动失败任务的 MiniTaskCard（含原因与重试入口）；videoKeys 供交付区展示
        payload: { videoKeys, ...(failedIds.length > 0 ? { recordIds: failedIds, failedIds } : {}) },
      });
      log.info({ succeeded: succeeded.length, failed: failedCount }, "[agent.progress] 会话已交付");
    } catch (err) {
      // DB 抖动等：抛给 BullMQ 重试（attempts:3）；条件迁移保幂等，重跑安全
      log.warn({ err: errMsg(err) }, "[agent.progress] 处理异常，交 BullMQ 重试");
      throw err;
    }
  };
}
