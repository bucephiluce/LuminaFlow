// Agent 会话/消息/工具调用的 DB 访问层（表结构见 scripts/migrations/0003_agent.sql）。
// 风格对齐 tasks.ts：行映射 + 条件 UPDATE（affectedRows 判赢）；
// JSON 列容错解析（mysql2 对 JSON 列可能返回 string 或已解析对象，同 tasks.ts 的 media 先例）。

import type {
  AgentModelPrefs,
  AgentSession,
  AgentSessionStatus,
  AgentStage,
  GenerationTask,
} from "@luminaflow/contracts";
import type { DbPool } from "../db";
import { rowToTask, type TaskRow } from "../tasks";

/** agent_sessions 行结构 */
export interface AgentSessionRow {
  id: number;
  user_id: number;
  title: string;
  skill_slug: string | null;
  stage: AgentStage;
  status: AgentSessionStatus;
  running: number;
  model_prefs: string | AgentModelPrefs | null;
  context: string | Record<string, unknown> | null;
  summary: string | null;
  summary_up_to: number | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/** agent_messages 行结构 */
export interface AgentMessageRow {
  id: number;
  session_id: number;
  role: "user" | "assistant" | "tool";
  kind: "text" | "proposal" | "task_status" | "error";
  content: string;
  payload: string | unknown | null;
  token_usage: string | { promptTokens?: number; completionTokens?: number } | null;
  status: "pending" | "done" | "failed";
  created_at: Date | string;
}

/** 服务端内部会话视图（含 context/summary，API 不透出） */
export interface AgentSessionInternal {
  id: number;
  userId: number;
  title: string;
  skillSlug: string | null;
  stage: AgentStage;
  status: AgentSessionStatus;
  running: boolean;
  modelPrefs: AgentModelPrefs | null;
  /** 已确认的流程产物累积（确认后的剧本/资产提示词/选定资产/视频参数），无则 {} */
  context: Record<string, unknown>;
  summary: string | null;
  summaryUpTo: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 消息记录（payload/tokenUsage 已容错解析） */
export interface AgentMessageRecord {
  id: number;
  sessionId: number;
  role: "user" | "assistant" | "tool";
  kind: "text" | "proposal" | "task_status" | "error";
  content: string;
  payload: unknown;
  tokenUsage: { promptTokens?: number; completionTokens?: number } | null;
  status: "pending" | "done" | "failed";
  createdAt: number;
}

function toMs(d: Date | string): number {
  return d instanceof Date ? d.getTime() : new Date(d).getTime();
}

/** JSON 列容错解析：string → parse（失败回 null）；已解析对象/其他原样返回 */
function parseJsonColumn<T>(v: string | T | null | undefined): T | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }
  return v;
}

/** 行 → API 视图（contracts AgentSession；不含 context/summary；running 转 boolean） */
export function rowToAgentSession(row: AgentSessionRow): AgentSession {
  return {
    id: row.id,
    title: row.title,
    skillSlug: row.skill_slug,
    stage: row.stage,
    status: row.status,
    running: !!row.running,
    modelPrefs: parseJsonColumn<AgentModelPrefs>(row.model_prefs),
    error: row.error,
    createdAt: toMs(row.created_at),
    updatedAt: toMs(row.updated_at),
  };
}

/** 行 → 服务端内部视图（context 解析为对象，坏 JSON 回 {}） */
function rowToInternal(row: AgentSessionRow): AgentSessionInternal {
  return {
    ...rowToAgentSession(row),
    // contracts 的 AgentSession.stage 经 Schema 的 as never 退化为 unknown，用行类型覆盖回 AgentStage
    stage: row.stage,
    userId: row.user_id,
    context: parseJsonColumn<Record<string, unknown>>(row.context) ?? {},
    summary: row.summary,
    summaryUpTo: row.summary_up_to,
  };
}

/** 行 → 消息记录 */
function rowToMessage(row: AgentMessageRow): AgentMessageRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    kind: row.kind,
    content: row.content,
    payload: parseJsonColumn(row.payload),
    tokenUsage: parseJsonColumn(row.token_usage),
    status: row.status,
    createdAt: toMs(row.created_at),
  };
}

/** 创建会话，返回内部完整视图 */
export async function createAgentSession(
  db: DbPool,
  input: { userId: number; skillSlug?: string | null; modelPrefs?: AgentModelPrefs | null }
): Promise<AgentSessionInternal> {
  const [r] = await db.query(
    `INSERT INTO agent_sessions (user_id, skill_slug, model_prefs) VALUES (?, ?, ?)`,
    [
      input.userId,
      input.skillSlug ?? null,
      input.modelPrefs ? JSON.stringify(input.modelPrefs) : null,
    ]
  );
  const id = (r as { insertId: number }).insertId;
  const session = await getAgentSession(db, id);
  if (!session) throw new Error("会话创建失败");
  return session;
}

/** 按 id 取会话（服务端内部视图，含 context/summary/running） */
export async function getAgentSession(
  db: DbPool,
  id: number
): Promise<AgentSessionInternal | null> {
  const [rows] = await db.query("SELECT * FROM agent_sessions WHERE id = ?", [id]);
  const row = (rows as AgentSessionRow[])[0];
  return row ? rowToInternal(row) : null;
}

/** 归属校验：不存在或非本人 → null */
export async function getOwnAgentSession(
  db: DbPool,
  id: number,
  userId: number
): Promise<AgentSessionInternal | null> {
  const [rows] = await db.query(
    "SELECT * FROM agent_sessions WHERE id = ? AND user_id = ?",
    [id, userId]
  );
  const row = (rows as AgentSessionRow[])[0];
  return row ? rowToInternal(row) : null;
}

/** 用户会话列表（API 视图，updated_at 倒序，LIMIT 100 防无界） */
export async function listAgentSessions(
  db: DbPool,
  userId: number
): Promise<AgentSession[]> {
  const [rows] = await db.query(
    "SELECT * FROM agent_sessions WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 100",
    [userId]
  );
  return (rows as AgentSessionRow[]).map(rowToAgentSession);
}

/** 追加消息，返回 insertId */
export async function appendAgentMessage(
  db: DbPool,
  input: {
    sessionId: number;
    role: "user" | "assistant" | "tool";
    kind?: "text" | "proposal" | "task_status" | "error";
    content: string;
    payload?: unknown;
    status?: "pending" | "done" | "failed";
    tokenUsage?: { promptTokens?: number; completionTokens?: number } | null;
  }
): Promise<number> {
  const [r] = await db.query(
    `INSERT INTO agent_messages (session_id, role, kind, content, payload, token_usage, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.sessionId,
      input.role,
      input.kind ?? "text",
      input.content,
      input.payload === undefined ? null : JSON.stringify(input.payload),
      input.tokenUsage ? JSON.stringify(input.tokenUsage) : null,
      input.status ?? "done",
    ]
  );
  return (r as { insertId: number }).insertId;
}

/**
 * 用户发言/确认动作的事务入口（写法参考 outbox.ts dispatchGenerationTx）：
 * 同一事务内落 user 消息 + outbox_events（event_type='agent.run'，
 * payload={sessionId, triggerMessageId}），由发件箱 worker 投递 agent 队列。
 * 归属/状态/附件校验由路由层在调用前完成。
 * setTitle=true 时同事务命名：首条 user 消息且标题仍是「新会话」→ 取内容前 10 字
 * （对齐对话的自动命名，Agent 用 10 字可读性更好；confirm 动作的默认文案不参与命名）。
 */
export async function postAgentMessageTx(
  db: DbPool,
  input: {
    sessionId: number;
    content: string;
    payload?: unknown;
    /** 首条用户消息时自动命名会话（仅 messages 端点传 true；confirm 不传） */
    setTitle?: boolean;
    /**
     * 偏好/技能热更新：路由层比对过现值、仅在变化时传入（防写放大）。
     * modelPrefs=null 表示清空偏好（回自动）；skillSlug=null 表示取消技能。
     * 与消息同一事务落库，下一轮 agent.run 装配上下文即生效（进行中的 run 用旧值）。
     */
    sync?: { modelPrefs?: AgentModelPrefs | null; skillSlug?: string | null };
  }
): Promise<number> {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query(
      `INSERT INTO agent_messages (session_id, role, kind, content, payload, status)
       VALUES (?, 'user', 'text', ?, ?, 'done')`,
      [
        input.sessionId,
        input.content,
        input.payload === undefined ? null : JSON.stringify(input.payload),
      ]
    );
    const messageId = (r as { insertId: number }).insertId;
    if (input.setTitle) {
      // 条件 UPDATE：仅首条 user 消息（id 更小的 user 消息不存在）且标题未命名时生效，
      // 第二条起不覆盖（用户可能已改名或已命名过）
      await conn.query(
        `UPDATE agent_sessions SET title = ?
         WHERE id = ? AND title = '新会话'
           AND NOT EXISTS (
             SELECT 1 FROM agent_messages WHERE session_id = ? AND role = 'user' AND id < ?
           )`,
        [
          input.content.trim().slice(0, 10) || "新会话",
          input.sessionId,
          input.sessionId,
          messageId,
        ]
      );
    }
    // 热更新（仅变化时由路由传入）：同事务写 model_prefs / skill_slug
    if (input.sync) {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (input.sync.modelPrefs !== undefined) {
        sets.push("model_prefs = ?");
        args.push(
          input.sync.modelPrefs === null ? null : JSON.stringify(input.sync.modelPrefs)
        );
      }
      if (input.sync.skillSlug !== undefined) {
        sets.push("skill_slug = ?");
        args.push(input.sync.skillSlug);
      }
      if (sets.length > 0) {
        args.push(input.sessionId);
        await conn.query(
          `UPDATE agent_sessions SET ${sets.join(", ")} WHERE id = ?`,
          args
        );
      }
    }
    await conn.query(
      `INSERT INTO outbox_events (event_type, payload) VALUES ('agent.run', ?)`,
      [JSON.stringify({ sessionId: input.sessionId, triggerMessageId: messageId })]
    );
    // 触动会话 updated_at，让会话列表按最近活动排序
    await conn.query("UPDATE agent_sessions SET updated_at = NOW() WHERE id = ?", [
      input.sessionId,
    ]);
    await conn.commit();
    return messageId;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** 会话消息列表（id 升序 = 对话顺序；afterId 增量拉取用） */
export async function listAgentMessages(
  db: DbPool,
  sessionId: number,
  opts?: { afterId?: number; limit?: number }
): Promise<AgentMessageRecord[]> {
  const afterId = opts?.afterId ?? 0;
  const limit = Math.min(Math.max(opts?.limit ?? 500, 1), 1000);
  const [rows] = await db.query(
    "SELECT * FROM agent_messages WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
    [sessionId, afterId, limit]
  );
  return (rows as AgentMessageRow[]).map(rowToMessage);
}

/** 推进 stage（调用方在 worker 串行区，无需条件更新） */
export async function updateSessionStage(
  db: DbPool,
  sessionId: number,
  stage: AgentStage
): Promise<void> {
  await db.query("UPDATE agent_sessions SET stage = ? WHERE id = ?", [
    stage,
    sessionId,
  ]);
}

/**
 * 条件 stage 迁移：仅当前 stage === from 时推进到 to，返回是否判赢。
 * agent.progress 多事件并发到达时只有一个赢（输家幂等忽略，防重复推进/重复写消息）。
 */
export async function transitionSessionStage(
  db: DbPool,
  sessionId: number,
  from: AgentStage,
  to: AgentStage
): Promise<boolean> {
  const [r] = await db.query(
    "UPDATE agent_sessions SET stage = ? WHERE id = ? AND stage = ?",
    [to, sessionId, from]
  );
  return (r as { affectedRows: number }).affectedRows > 0;
}

/**
 * context JSON 浅合并：读出 → 合并 → 写回。
 * 调用方都在 worker 串行区（会话级 running 互斥保护下），无并发写冲突。
 */
export async function mergeSessionContext(
  db: DbPool,
  sessionId: number,
  patch: Record<string, unknown>
): Promise<void> {
  const [rows] = await db.query(
    "SELECT context FROM agent_sessions WHERE id = ?",
    [sessionId]
  );
  const row = (rows as Pick<AgentSessionRow, "context">[])[0];
  if (!row) throw new Error("会话不存在");
  const current =
    parseJsonColumn<Record<string, unknown>>(row.context) ?? {};
  await db.query("UPDATE agent_sessions SET context = ? WHERE id = ?", [
    JSON.stringify({ ...current, ...patch }),
    sessionId,
  ]);
}

/** 会话挂起：status='failed' + 脱敏原因（截断到列宽） */
export async function failAgentSession(
  db: DbPool,
  sessionId: number,
  error: string
): Promise<void> {
  await db.query(
    "UPDATE agent_sessions SET status = 'failed', error = ? WHERE id = ?",
    [error.slice(0, 1024), sessionId]
  );
}

/**
 * 恢复挂起的会话：failed → active + 清 error（条件 UPDATE 防并发重复恢复）。
 * 用于「生成全部失败挂起 → 用户重试任务成功」的恢复链路（agent.progress 判定可恢复后调用）。
 */
export async function recoverAgentSession(
  db: DbPool,
  sessionId: number
): Promise<boolean> {
  const [r] = await db.query(
    "UPDATE agent_sessions SET status = 'active', error = NULL WHERE id = ? AND status = 'failed'",
    [sessionId]
  );
  return (r as { affectedRows: number }).affectedRows > 0;
}

/** 交付完成：status='done' */
export async function markSessionDone(
  db: DbPool,
  sessionId: number
): Promise<void> {
  await db.query(
    "UPDATE agent_sessions SET status = 'done' WHERE id = ?",
    [sessionId]
  );
}

/**
 * 视频再生（regenerate-video）：done/delivered → active + 回到 video_generating（条件 UPDATE，
 * 仅 stage 仍为 delivered 才生效——提交后重复请求/并发阶段变化自然拒绝）。
 * 之后 agent.progress 按既有 video_generating → delivered 路径重新交付（markDone）。
 */
export async function reopenSessionForVideoRegen(
  db: DbPool,
  sessionId: number
): Promise<boolean> {
  const [r] = await db.query(
    "UPDATE agent_sessions SET status = 'active', stage = 'video_generating', error = NULL WHERE id = ? AND stage = 'delivered'",
    [sessionId]
  );
  return (r as { affectedRows: number }).affectedRows > 0;
}

/**
 * 会话级互斥抢锁：同一会话同时只有一个 agent.run 在执行。
 * 条件 UPDATE 判赢（running=0 且 active 才抢得到），多实例/重复投递安全。
 */
export async function acquireSessionRun(
  db: DbPool,
  sessionId: number
): Promise<boolean> {
  const [r] = await db.query(
    "UPDATE agent_sessions SET running = 1 WHERE id = ? AND running = 0 AND status = 'active'",
    [sessionId]
  );
  return (r as { affectedRows: number }).affectedRows > 0;
}

/** 释放会话互斥锁（无条件放回；终态会话也允许，保证异常路径不卡死） */
export async function releaseSessionRun(
  db: DbPool,
  sessionId: number
): Promise<void> {
  await db.query("UPDATE agent_sessions SET running = 0 WHERE id = ?", [
    sessionId,
  ]);
}

/** 写回滚动摘要及其覆盖到的消息 id（记忆压缩，见 llm.ts） */
export async function updateSessionSummary(
  db: DbPool,
  sessionId: number,
  summary: string,
  upToMessageId: number
): Promise<void> {
  await db.query(
    "UPDATE agent_sessions SET summary = ?, summary_up_to = ? WHERE id = ?",
    [summary, upToMessageId, sessionId]
  );
}

/** 本会话关联的生成任务（资产确认/进度查询用；排序与 listTasks 一致：新→旧） */
export async function listSessionTasks(
  db: DbPool,
  sessionId: number
): Promise<GenerationTask[]> {
  const [rows] = await db.query(
    "SELECT * FROM generation_records WHERE agent_session_id = ? ORDER BY created_at DESC, id DESC LIMIT 100",
    [sessionId]
  );
  return (rows as TaskRow[]).map(rowToTask);
}

/**
 * 工具调用留痕（agent_tool_calls 审计表）：权限校验后的每次工具执行成功/失败都记录。
 * input/output 摘要化存储（各自 ≤4KB 截断），不存大段内容。
 */
export async function recordAgentToolCall(
  db: DbPool,
  input: {
    sessionId: number;
    messageId?: number | null;
    tool: string;
    input?: unknown;
    output?: unknown;
    status: "succeeded" | "failed";
    error?: string | null;
  }
): Promise<void> {
  // output 列是 JSON 类型：字符串原样插入会被 MySQL 拒（ERROR 3140，如 propose 工具返回的
  // 纯中文文案不是合法 JSON——生产实测留痕全丢）。字符串先 try parse：已是 JSON 原文且
  // 不超 4KB 则保留；否则按纯文本处理（stringify 包成 JSON 字符串，截断在 stringify 前做，
  // 保证截断后仍是合法 JSON）。对象/数组一律 stringify（超长同样退化为纯文本截断）。
  const toJson = (v: unknown): string | null => {
    if (v === undefined) return null;
    if (typeof v === "string") {
      try {
        JSON.parse(v);
        if (v.length <= 4096) return v; // 已是合法 JSON 且不超长，原样保留
      } catch {
        // 非 JSON 纯文本，走下方统一截断打包
      }
      return JSON.stringify(v.slice(0, 4096));
    }
    const s = JSON.stringify(v);
    return s.length <= 4096 ? s : JSON.stringify(s.slice(0, 4096));
  };
  await db.query(
    `INSERT INTO agent_tool_calls (session_id, message_id, tool, input, output, status, error, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      input.sessionId,
      input.messageId ?? null,
      input.tool,
      toJson(input.input),
      toJson(input.output),
      input.status,
      input.error ? input.error.slice(0, 1024) : null,
    ]
  );
}
