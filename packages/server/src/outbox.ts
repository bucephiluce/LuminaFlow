// 事务发件箱：生成记录的创建与派发事件在同一事务落库，
// 由独立的发件箱 worker 把 pending 事件投递到 BullMQ（至少一次，消费端幂等防重）。
//
// outbox_events 表结构约定（由 db-migrate 建表）：
//   id BIGINT AUTO_INCREMENT PK, event_type VARCHAR, payload JSON,
//   status ENUM('pending','dispatched','failed') DEFAULT 'pending',
//   attempts INT DEFAULT 0, last_error TEXT NULL,
//   created_at / dispatched_at TIMESTAMP

import type { CreationType, GenerationParams } from "@luminaflow/contracts";
import type { DbPool } from "./db";

export interface DispatchGenerationInput {
  userId: number;
  /** 所属对话；Agent 创建的任务为 null（0003 起 generation_records.conversation_id 可空） */
  conversationId: number | null;
  /** 所属 Agent 会话（普通对话任务不传；0003 起 generation_records.agent_session_id） */
  agentSessionId?: number;
  creationType: CreationType;
  provider: string;
  params: GenerationParams;
  count: number;
}

export interface OutboxEventRow {
  id: number;
  event_type: string;
  payload: string | { recordId: number };
  status: "pending" | "dispatched" | "failed";
  attempts: number;
  last_error: string | null;
  created_at: Date | string;
  dispatched_at: Date | string | null;
}

/**
 * 事务内创建 count 条 generation_records（status='queued'），每条配一条
 * outbox_events（event_type='generation.dispatch'，payload={recordId}），
 * 并触动 conversations.updated_at。返回全部 recordId（与插入顺序一致）。
 */
export async function dispatchGenerationTx(
  db: DbPool,
  input: DispatchGenerationInput
): Promise<number[]> {
  const { userId, conversationId, agentSessionId, creationType, provider, params, count } =
    input;
  // 图片任务复用 ratio/resolution 列存 imageSize/imageQuality（免表结构变更）
  const isImage = creationType === "image";
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const recordIds: number[] = [];
    for (let i = 0; i < count; i++) {
      const [r] = await conn.query(
        `INSERT INTO generation_records
         (conversation_id, agent_session_id, user_id, creation_type, provider, mode, prompt, media,
          model, ratio, resolution, duration, audio, prompt_extend, watermark, seed,
          image_output_format, image_complexity, image_frame_count,
          image_frame_duration_ms, image_background, image_aspect_ratio,
          image_layer_count, draft_id, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued')`,
        [
          conversationId,
          agentSessionId ?? null,
          userId,
          creationType,
          provider,
          params.mode,
          params.prompt ?? null,
          JSON.stringify(params.media),
          params.model,
          isImage ? (params.imageSize ?? "1536x1024") : params.ratio,
          isImage ? (params.imageQuality ?? "high") : params.resolution,
          params.duration,
          params.audio ? 1 : 0,
          params.promptExtend ? 1 : 0,
          params.watermark ? 1 : 0,
          params.seed ?? null,
          isImage ? (params.imageOutputFormat ?? "png") : null,
          isImage
            ? (params.imageComplexity ??
              (params.model.startsWith("gpt-image-2.6-") ? "high" : null))
            : null,
          isImage ? (params.imageFrameCount ?? null) : null,
          isImage ? (params.imageFrameDurationMs ?? null) : null,
          isImage ? (params.imageBackground ?? "auto") : null,
          isImage ? (params.imageAspectRatio ?? null) : null,
          isImage ? (params.imageLayerCount ?? null) : null,
          isImage ? null : (params.draftId ?? null),
        ]
      );
      const recordId = (r as { insertId: number }).insertId;
      recordIds.push(recordId);
      await conn.query(
        `INSERT INTO outbox_events (event_type, payload) VALUES ('generation.dispatch', ?)`,
        [JSON.stringify({ recordId })]
      );
    }
    // 触动所属会话的 updated_at，让列表按最近活动排序（对话任务 / Agent 任务二选一）
    if (conversationId !== null) {
      await conn.query("UPDATE conversations SET updated_at = NOW() WHERE id = ?", [
        conversationId,
      ]);
    }
    if (agentSessionId !== undefined) {
      await conn.query("UPDATE agent_sessions SET updated_at = NOW() WHERE id = ?", [
        agentSessionId,
      ]);
    }
    await conn.commit();
    return recordIds;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** 取待派发事件（id 序 = 创建序），供发件箱 worker 批量投递 */
export async function fetchPendingOutbox(
  db: DbPool,
  limit: number
): Promise<OutboxEventRow[]> {
  const [rows] = await db.query(
    "SELECT * FROM outbox_events WHERE status = 'pending' ORDER BY id LIMIT ?",
    [limit]
  );
  return rows as OutboxEventRow[];
}

export async function markOutboxDispatched(db: DbPool, id: number): Promise<void> {
  await db.query(
    "UPDATE outbox_events SET status = 'dispatched', dispatched_at = NOW() WHERE id = ?",
    [id]
  );
}

/**
 * 投递失败：attempts+1、记 last_error；attempts 达到 20 置 status='failed' 不再派发
 * （ poison 事件人工介入：查 last_error 修复后手工改回 'pending' 或线下处理）。
 */
export async function markOutboxFailed(
  db: DbPool,
  id: number,
  error: string
): Promise<void> {
  await db.query(
    `UPDATE outbox_events
     SET attempts = attempts + 1,
         last_error = ?,
         status = IF(attempts + 1 >= 20, 'failed', status)
     WHERE id = ?`,
    [error.slice(0, 2000), id]
  );
}
