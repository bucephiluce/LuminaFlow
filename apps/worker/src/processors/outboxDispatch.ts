// outbox 派发器：发件箱兜底补偿的核心。
// 每 3s 扫一次 outbox_events 的 pending 事件，按 event_type 投递到对应 BullMQ 队列
// （jobId 幂等，重复入队无害）。入队失败（Redis 抖动）只记 markOutboxFailed——
// 事件保持 pending，Redis 恢复后自动补偿，这是发件箱的核心职责。
// attempts >= 20 的 poison 事件置 failed 不再派发，日志告警人工介入。

import type { CreationType, OutboxEventType } from "@luminaflow/contracts";
import type { WorkerLogger } from "../common";
import { errMsg, type JobControl } from "../common";

export interface OutboxDispatchDeps {
  fetchPending(limit: number): Promise<
    {
      id: number;
      event_type: string;
      payload: unknown;
    }[]
  >;
  markDispatched(id: number): Promise<void>;
  markFailed(id: number, error: string): Promise<void>;
  /** 查 generation_records 的 creation_type；记录不存在返回 null */
  getTaskType(recordId: number): Promise<CreationType | null>;
  enqueueVideoSubmit(recordId: number): Promise<void>;
  enqueueImageRun(recordId: number): Promise<void>;
  /** 从 workflow_runs 快照读第一个步骤 key；run 不存在/无步骤返回 null */
  getWorkflowFirstStep(runId: number): Promise<string | null>;
  enqueueWorkflowStep(runId: number, stepKey: string): Promise<void>;
  /** 投 agent 队列的 agent.run（jobId arun-<sessionId>-<triggerMessageId> 幂等） */
  enqueueAgentRun(sessionId: number, triggerMessageId: number): Promise<void>;
  logger: WorkerLogger;
}

const BATCH_SIZE = 50;

function parsePayload(payload: unknown): Record<string, unknown> {
  if (typeof payload === "string") {
    try {
      return JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return (payload ?? {}) as Record<string, unknown>;
}

export function createOutboxDispatchProcessor(deps: OutboxDispatchDeps) {
  return async function process(_job: JobControl<Record<string, never>>): Promise<void> {
    const log = deps.logger.child({ job: "outbox.dispatch" });
    let rows;
    try {
      rows = await deps.fetchPending(BATCH_SIZE);
    } catch (err) {
      // DB 抖动：整批下次再来（repeat 3s 一拍），不视为作业失败
      log.warn({ err: errMsg(err) }, "[outbox] 扫描 pending 事件失败");
      return;
    }

    for (const row of rows) {
      try {
        const payload = parsePayload(row.payload);
        const eventType = row.event_type as OutboxEventType | "workflow.start";

        if (eventType === "generation.dispatch") {
          const recordId = Number(payload.recordId);
          const type = await deps.getTaskType(recordId);
          if (!type) {
            // 任务已删：事件无意义，直接标记已派发（否则会永远 pending）
            log.warn({ recordId }, "[outbox] 生成记录不存在，跳过派发");
          } else if (type === "video") {
            await deps.enqueueVideoSubmit(recordId);
          } else {
            await deps.enqueueImageRun(recordId);
          }
          await deps.markDispatched(row.id);
        } else if (eventType === "workflow.start") {
          const runId = Number(payload.runId);
          const first = await deps.getWorkflowFirstStep(runId);
          if (first) {
            await deps.enqueueWorkflowStep(runId, first);
          } else {
            log.warn({ runId }, "[outbox] 工作流运行不存在或无步骤，跳过派发");
          }
          await deps.markDispatched(row.id);
        } else if (eventType === "agent.run") {
          // Agent 用户消息/确认动作：投 agent 队列（sessionId/triggerMessageId 由
          // postAgentMessageTx 同事务落库，形状可信；异常形状跳过避免 poison）
          const sessionId = Number(payload.sessionId);
          const triggerMessageId = Number(payload.triggerMessageId);
          if (sessionId > 0 && triggerMessageId > 0) {
            await deps.enqueueAgentRun(sessionId, triggerMessageId);
          } else {
            log.warn({ payload }, "[outbox] agent.run 载荷形状异常，跳过");
          }
          await deps.markDispatched(row.id);
        } else {
          // 未知事件类型：重试无意义，标记已派发并告警
          log.warn({ eventType: row.event_type }, "[outbox] 未知事件类型，跳过");
          await deps.markDispatched(row.id);
        }
      } catch (err) {
        // 入队失败（Redis 抖动）：attempts+1（>=20 置 failed 不再派发）；
        // 事件保持 pending，恢复后自动补偿——这是发件箱的核心职责
        const message = errMsg(err);
        await deps.markFailed(row.id, message).catch(() => {});
        log.warn({ id: row.id, err: message }, "[outbox] 事件派发失败，保持 pending 待补偿");
      }
    }
  };
}
