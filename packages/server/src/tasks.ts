// 生成任务业务服务：SQL 移植自旧 src/lib/queue.ts 的持久层部分。
// 与旧实现的差异：不再有进程内任务 Map 与 tick worker（调度迁至 BullMQ），
// 这里只保留行映射、查询、删除/重试与条件状态更新（防重复投递）。
// 状态流转一律用「条件 UPDATE + affectedRows」判赢，重复投递/多实例竞争安全。

import type {
  CreationType,
  GenerationParams,
  GenerationTask,
  ImageBackground,
  ImageComplexity,
  ImageOutputFormat,
  ImageQuality,
  ImageSize,
  MediaRef,
  QueueStats,
  TaskStatus,
} from "@luminaflow/contracts";
import type OSS from "ali-oss";
import type { DbPool } from "./db";

/** generation_records 行结构（仅本文件使用的字段） */
export interface TaskRow {
  id: number;
  user_id: number;
  conversation_id: number | null; // 0003 起可空（Agent 任务不属于普通对话）
  agent_session_id?: number | null;
  creation_type: string;
  provider: string;
  provider_task_id: string | null;
  draft_id?: string | null;
  sample_id?: string | null;
  status: TaskStatus;
  mode: GenerationParams["mode"];
  prompt: string | null;
  media: string | MediaRef[] | null;
  model: GenerationParams["model"];
  ratio: GenerationParams["ratio"];
  resolution: GenerationParams["resolution"];
  duration: number;
  audio: number;
  prompt_extend: number;
  watermark: number;
  seed: number | null;
  image_output_format?: ImageOutputFormat | null;
  image_complexity?: ImageComplexity | null;
  image_frame_count?: number | null;
  image_frame_duration_ms?: number | null;
  image_background?: ImageBackground | null;
  image_aspect_ratio?: GenerationParams["imageAspectRatio"] | null;
  image_layer_count?: number | null;
  image_assets?: string | string[] | null;
  video_path: string | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toMs(d: Date | string): number {
  return d instanceof Date ? d.getTime() : new Date(d).getTime();
}

/** 行 → 任务（图片任务 ratio/resolution ↔ imageSize/imageQuality 双向映射，读出时还原） */
export function rowToTask(row: TaskRow): GenerationTask {
  const creationType: CreationType =
    row.creation_type === "image" ? "image" : "video";
  // 图片任务复用 ratio/resolution 列存 imageSize/imageQuality（免表结构变更），读出时还原
  const isImage = creationType === "image";
  return {
    id: String(row.id),
    userId: row.user_id,
    conversationId: row.conversation_id,
    agentSessionId: row.agent_session_id ?? null,
    creationType,
    provider: row.provider,
    providerTaskId: row.provider_task_id ?? undefined,
    sampleId: row.sample_id ?? undefined,
    status: row.status,
    params: {
      mode: row.mode,
      prompt: row.prompt ?? undefined,
      media:
        typeof row.media === "string"
          ? (JSON.parse(row.media) as MediaRef[])
          : (row.media ?? []),
      model: row.model,
      ratio: isImage ? "adaptive" : row.ratio,
      resolution: isImage ? "720P" : row.resolution,
      duration: row.duration,
      audio: !!row.audio,
      draftId: row.draft_id ?? undefined,
      promptExtend: !!row.prompt_extend,
      watermark: !!row.watermark,
      seed: row.seed ?? undefined,
      ...(isImage
        ? {
            imageSize: row.ratio as ImageSize,
            imageQuality: row.resolution as ImageQuality,
            imageOutputFormat: row.image_output_format ?? "png",
            imageComplexity: row.image_complexity ?? undefined,
            imageFrameCount: row.image_frame_count ?? undefined,
            imageFrameDurationMs: row.image_frame_duration_ms ?? undefined,
            imageBackground: row.image_background ?? "auto",
            imageAspectRatio: row.image_aspect_ratio ?? undefined,
            imageLayerCount: row.image_layer_count ?? undefined,
          }
        : {}),
    },
    videoPath: row.video_path ?? undefined,
    imagePaths: row.image_assets
      ? typeof row.image_assets === "string"
        ? (JSON.parse(row.image_assets) as string[])
        : row.image_assets
      : undefined,
    error: row.error ?? undefined,
    createdAt: toMs(row.created_at),
    updatedAt: toMs(row.updated_at),
  };
}

/** 按 id 取单条任务（不限用户；归属校验由调用方做） */
export async function getTaskById(
  db: DbPool,
  id: number
): Promise<GenerationTask | null> {
  const [rows] = await db.query(
    "SELECT * FROM generation_records WHERE id = ?",
    [id]
  );
  const row = (rows as TaskRow[])[0];
  return row ? rowToTask(row) : null;
}

/** 查询任务（库为准）：按用户过滤，可选按对话过滤，新→旧（LIMIT 防历史无界全量返回） */
export async function listTasks(
  db: DbPool,
  userId: number,
  conversationId?: number
): Promise<GenerationTask[]> {
  const sql = conversationId
    ? "SELECT * FROM generation_records WHERE user_id = ? AND conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 200"
    : "SELECT * FROM generation_records WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 200";
  const args = conversationId ? [userId, conversationId] : [userId];
  const [rows] = await db.query(sql, args);
  return (rows as TaskRow[]).map(rowToTask);
}

/**
 * 队列概览（库为准）：按 generation_records 中 queued/running 计数；
 * maxConcurrency 为 video/image 两池上限之和（由调用方从配置传入）。
 */
export async function getQueueStats(
  db: DbPool,
  limits: { videoMax: number; imageMax: number }
): Promise<QueueStats> {
  const [rows] = await db.query(
    `SELECT status, COUNT(*) AS n FROM generation_records
     WHERE status IN ('queued','running') GROUP BY status`
  );
  let running = 0;
  let queued = 0;
  for (const row of rows as { status: string; n: number }[]) {
    if (row.status === "running") running = Number(row.n);
    else if (row.status === "queued") queued = Number(row.n);
  }
  return { running, queued, maxConcurrency: limits.videoMax + limits.imageMax };
}

/**
 * 删除任务（限本人）及产物 OSS 对象。
 * 仅终态（succeeded/failed/submit_unknown）可删：queued/running 返回 "active"
 * （生成中禁止删除，避免已计费任务被误删）。
 */
export async function removeTask(
  db: DbPool,
  oss: OSS,
  input: { id: string; userId: number }
): Promise<"deleted" | "not_found" | "active"> {
  const { id, userId } = input;
  const [rows] = await db.query(
    "SELECT video_path, image_assets, status FROM generation_records WHERE id = ? AND user_id = ?",
    [Number(id), userId]
  );
  const row = (rows as {
    video_path: string | null;
    image_assets?: string | string[] | null;
    status: TaskStatus;
  }[])[0];
  if (!row) return "not_found";
  if (row.status === "queued" || row.status === "running") return "active";
  await db.query(
    "DELETE FROM generation_records WHERE id = ? AND user_id = ?",
    [Number(id), userId]
  );
  const extraKeys = row.image_assets
    ? typeof row.image_assets === "string"
      ? (JSON.parse(row.image_assets) as string[])
      : row.image_assets
    : [];
  for (const key of new Set([row.video_path, ...extraKeys])) {
    if (key?.startsWith("assets/")) await oss.delete(key).catch(() => {});
  }
  return "deleted";
}

/**
 * 重试任务（限 failed / submit_unknown）：
 * 事务内置 queued、清 error/provider_task_id、写新的派发事件。
 * submit_unknown 是「提交结果未知」——人工核实远端未受理后才应调用本函数
 * （若远端实际已受理，重试会产生重复计费）。
 */
export async function retryTask(
  db: DbPool,
  input: { id: string; userId: number }
): Promise<"ok" | "not_found" | "not_retryable"> {
  const { id, userId } = input;
  const [rows] = await db.query(
    "SELECT status FROM generation_records WHERE id = ? AND user_id = ?",
    [Number(id), userId]
  );
  const row = (rows as { status: TaskStatus }[])[0];
  if (!row) return "not_found";
  if (row.status !== "failed" && row.status !== "submit_unknown") {
    return "not_retryable";
  }
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    // 条件 UPDATE 防并发重试（两个请求同时过前置检查时只有一个赢）
    const [r] = await conn.query(
      `UPDATE generation_records
       SET status = 'queued', error = NULL, provider_task_id = NULL
       WHERE id = ? AND user_id = ? AND status IN ('failed','submit_unknown')`,
      [Number(id), userId]
    );
    if ((r as { affectedRows: number }).affectedRows === 0) {
      await conn.rollback();
      return "not_retryable";
    }
    await conn.query(
      `INSERT INTO outbox_events (event_type, payload) VALUES ('generation.dispatch', ?)`,
      [JSON.stringify({ recordId: Number(id) })]
    );
    await conn.commit();
    return "ok";
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/* ==================== 条件状态更新 helper（重复投递防重） ==================== */

async function condUpdate(
  db: DbPool,
  sql: string,
  args: unknown[]
): Promise<boolean> {
  const [r] = await db.query(sql, args);
  return (r as { affectedRows: number }).affectedRows > 0;
}

/** queued → running（submit 成功，写入远端 taskId）；已被抢占/删除时返回 false */
export function markRunning(
  db: DbPool,
  id: number,
  providerTaskId: string
): Promise<boolean> {
  return condUpdate(
    db,
    `UPDATE generation_records SET status = 'running', provider_task_id = ?
     WHERE id = ? AND status = 'queued'`,
    [providerTaskId, id]
  );
}

/** → failed（仅跃任务可判死；终态不再覆盖，重复投递安全） */
export function failTask(
  db: DbPool,
  id: number,
  error: string
): Promise<boolean> {
  return condUpdate(
    db,
    `UPDATE generation_records SET status = 'failed', error = ?
     WHERE id = ? AND status IN ('queued','running')`,
    [error.slice(0, 2000), id]
  );
}

/** running → succeeded（产物已转存 OSS）；重复转存/并发完成时只有一个赢 */
export function succeedTransfer(
  db: DbPool,
  id: number,
  videoPath: string,
  imagePaths?: string[],
  sampleId?: string
): Promise<boolean> {
  const setSample = sampleId ? ", sample_id = ?" : "";
  const sampleArgs = sampleId ? [sampleId] : [];
  return condUpdate(
    db,
    imagePaths
      ? `UPDATE generation_records
         SET status = 'succeeded', video_path = ?, image_assets = ?${setSample}
         WHERE id = ? AND status = 'running'`
      : `UPDATE generation_records SET status = 'succeeded', video_path = ?${setSample}
         WHERE id = ? AND status = 'running'`,
    imagePaths
      ? [videoPath, JSON.stringify(imagePaths), ...sampleArgs, id]
      : [videoPath, ...sampleArgs, id]
  );
}

/**
 * → submit_unknown：submit 请求发出后结果未知（网络断裂/进程濒死等），
 * 无法确认远端是否已受理。不自动重试，待人工核实后走 retryTask。
 */
export function markSubmitUnknown(
  db: DbPool,
  id: number,
  error: string
): Promise<boolean> {
  return condUpdate(
    db,
    `UPDATE generation_records SET status = 'submit_unknown', error = ?
     WHERE id = ? AND status IN ('queued','running')`,
    [error.slice(0, 2000), id]
  );
}
