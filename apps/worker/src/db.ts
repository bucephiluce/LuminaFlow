// worker 侧 SQL 收口：task_attempts 执行记录、工作流运行/步骤读写、启动恢复扫描。
// generation_records 的读写一律复用 @luminaflow/server/tasks.ts 的条件更新函数，
// 本文件只补充 server 包没有的部分。所有 processor 依赖本文件的函数签名（可 fake）。

import type { DbPool } from "@luminaflow/server";

/* ==================== task_attempts（执行尝试记录） ==================== */

export interface TaskAttemptInput {
  recordId: number;
  kind: string; // video.submit / video.poll / video.transfer / image.run
  status: "succeeded" | "failed";
  error?: string;
  meta?: Record<string, unknown>;
}

/** 写一条任务执行尝试记录（审计/排障用；失败不阻塞主流程） */
export async function insertTaskAttempt(
  db: DbPool,
  input: TaskAttemptInput
): Promise<void> {
  await db.query(
    `INSERT INTO task_attempts (record_id, kind, status, error, meta, finished_at)
     VALUES (?,?,?,?,?,NOW())`,
    [
      input.recordId,
      input.kind,
      input.status,
      input.error?.slice(0, 1000) ?? null,
      input.meta ? JSON.stringify(input.meta) : null,
    ]
  );
}

/* ==================== 启动恢复扫描 ==================== */

export interface ActiveRecordRow {
  id: number;
  creation_type: string;
  status: string;
  provider_task_id: string | null;
}

/** 扫描未完结的生成记录（queued/running/submit_unknown） */
export async function listActiveRecords(db: DbPool): Promise<ActiveRecordRow[]> {
  const [rows] = await db.query(
    `SELECT id, creation_type, status, provider_task_id FROM generation_records
     WHERE status IN ('queued','running','submit_unknown')`
  );
  return rows as ActiveRecordRow[];
}

/* ==================== 工作流 ==================== */

export interface WorkflowStepDef {
  key: string;
}

export interface WorkflowRunInfo {
  id: number;
  status: string;
  input: string; // JSON 列解析出的文本（mock 定义的 input 是字符串）
  steps: WorkflowStepDef[]; // definition_snapshot.steps 的顺序即执行顺序
}

export interface WorkflowStepRunInfo {
  status: string;
  output: string | null;
  attempts: number;
}

/** JSON 列 → 文本：mysql2 可能已解析（直接是 string），也可能是未解析的 JSON 串 */
function jsonText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return typeof parsed === "string" ? parsed : String(parsed);
    } catch {
      return v;
    }
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** 解析 definition_snapshot.steps（JSON 列，可能是 string 或已解析对象） */
export function parseStepDefs(snapshot: unknown): WorkflowStepDef[] {
  let v: unknown = snapshot;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  const steps = (v as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  return steps
    .map((s) => ({ key: String((s as { key?: unknown })?.key ?? "") }))
    .filter((s) => s.key !== "");
}

export async function getWorkflowRun(
  db: DbPool,
  runId: number
): Promise<WorkflowRunInfo | null> {
  const [rows] = await db.query(
    "SELECT id, status, input, definition_snapshot FROM workflow_runs WHERE id = ?",
    [runId]
  );
  const row = (
    rows as {
      id: number;
      status: string;
      input: unknown;
      definition_snapshot: unknown;
    }[]
  )[0];
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    input: jsonText(row.input),
    steps: parseStepDefs(row.definition_snapshot),
  };
}

export async function listRunningWorkflowRuns(
  db: DbPool
): Promise<{ id: number; steps: WorkflowStepDef[] }[]> {
  const [rows] = await db.query(
    "SELECT id, definition_snapshot FROM workflow_runs WHERE status = 'running'"
  );
  return (
    rows as { id: number; definition_snapshot: unknown }[]
  ).map((r) => ({ id: r.id, steps: parseStepDefs(r.definition_snapshot) }));
}

export async function getStepRun(
  db: DbPool,
  runId: number,
  stepKey: string
): Promise<WorkflowStepRunInfo | null> {
  const [rows] = await db.query(
    "SELECT status, output, attempts FROM workflow_step_runs WHERE run_id = ? AND step_key = ?",
    [runId, stepKey]
  );
  const row = (rows as { status: string; output: unknown; attempts: number }[])[0];
  if (!row) return null;
  return {
    status: row.status,
    output: row.output === null || row.output === undefined ? null : jsonText(row.output),
    attempts: row.attempts,
  };
}

export async function listStepRuns(
  db: DbPool,
  runId: number
): Promise<{ stepKey: string; status: string }[]> {
  const [rows] = await db.query(
    "SELECT step_key, status FROM workflow_step_runs WHERE run_id = ?",
    [runId]
  );
  return (rows as { step_key: string; status: string }[]).map((r) => ({
    stepKey: r.step_key,
    status: r.status,
  }));
}

/**
 * 步骤进入 running（自愈式 upsert）：行不存在则插入；已存在且 pending 则置 running。
 * succeeded/failed 终态不动（重复投递安全）。
 */
export async function ensureStepRunning(
  db: DbPool,
  runId: number,
  stepKey: string,
  seq: number
): Promise<void> {
  await db.query(
    `INSERT INTO workflow_step_runs (run_id, step_key, seq, status)
     VALUES (?,?,?,'running')
     ON DUPLICATE KEY UPDATE
       status = IF(status = 'pending', 'running', status)`,
    [runId, stepKey, seq]
  );
}

export async function succeedStepRun(
  db: DbPool,
  runId: number,
  stepKey: string,
  output: string
): Promise<void> {
  await db.query(
    `UPDATE workflow_step_runs
     SET status = 'succeeded', output = ?, finished_at = NOW()
     WHERE run_id = ? AND step_key = ?`,
    [JSON.stringify(output), runId, stepKey]
  );
}

export async function failStepRun(
  db: DbPool,
  runId: number,
  stepKey: string,
  error: string
): Promise<void> {
  await db.query(
    `UPDATE workflow_step_runs
     SET status = 'failed', error = ?, finished_at = NOW()
     WHERE run_id = ? AND step_key = ?`,
    [error.slice(0, 1000), runId, stepKey]
  );
}

/** 步骤执行抛错：attempts+1 并记录最近错误（终败与否由 processor 按 BullMQ 重试次数决定） */
export async function bumpStepAttempts(
  db: DbPool,
  runId: number,
  stepKey: string,
  error: string
): Promise<void> {
  await db.query(
    `UPDATE workflow_step_runs
     SET attempts = attempts + 1, error = ?
     WHERE run_id = ? AND step_key = ?`,
    [error.slice(0, 1000), runId, stepKey]
  );
}

/** run 置 succeeded（条件 UPDATE：仅 running 可收官，并发/重复投递安全） */
export async function succeedWorkflowRun(
  db: DbPool,
  runId: number,
  output: string
): Promise<void> {
  await db.query(
    `UPDATE workflow_runs
     SET status = 'succeeded', output = ?, finished_at = NOW()
     WHERE id = ? AND status = 'running'`,
    [JSON.stringify(output), runId]
  );
}

/** run 置 failed（条件 UPDATE：仅 running 可判死） */
export async function failWorkflowRun(
  db: DbPool,
  runId: number,
  error: string
): Promise<void> {
  await db.query(
    `UPDATE workflow_runs
     SET status = 'failed', error = ?, finished_at = NOW()
     WHERE id = ? AND status = 'running'`,
    [error.slice(0, 1000), runId]
  );
}
