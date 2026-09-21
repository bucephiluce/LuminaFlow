/* ==================== Agent（短剧制作 Agent）契约 ====================
 * 纯类型与 TypeBox Schema，浏览器安全（不依赖 Node/DB/OSS SDK）。
 * 对应表：agent_sessions / agent_messages / agent_tool_calls（0003_agent.sql）。
 */
import { Type, type Static } from "@sinclair/typebox";

/** 会话 stage 状态机（与 agent_sessions.stage 一致） */
export const AGENT_STAGES = [
  "collecting", // 补齐信息（可多轮对话）
  "script_review", // 剧本已出，待用户确认
  "asset_prompts_review", // 资产提示词待确认
  "image_generating", // 图片任务执行中
  "asset_select", // 待用户选定资产
  "video_review", // 视频提示词+参考资产+参数待确认
  "video_generating", // 视频任务执行中
  "delivered", // 交付完成
] as const;
export type AgentStage = (typeof AGENT_STAGES)[number];

export const AgentStageSchema = Type.Union([
  Type.Literal("collecting"),
  Type.Literal("script_review"),
  Type.Literal("asset_prompts_review"),
  Type.Literal("image_generating"),
  Type.Literal("asset_select"),
  Type.Literal("video_review"),
  Type.Literal("video_generating"),
  Type.Literal("delivered"),
]);

export const AGENT_SESSION_STATUS = ["active", "failed", "done"] as const;
export type AgentSessionStatus = (typeof AGENT_SESSION_STATUS)[number];

/** 会话级生成偏好（「自动」面板）：NULL=系统默认模型 */
export const AgentModelPrefsSchema = Type.Object({
  imageModel: Type.Optional(Type.String()),
  videoModel: Type.Optional(Type.String()),
});
export type AgentModelPrefs = Static<typeof AgentModelPrefsSchema>;

/** 会话视图（API 返回；context/summary 为服务端内部状态，不透出） */
export const AgentSessionSchema = Type.Object({
  id: Type.Number(),
  title: Type.String(),
  skillSlug: Type.Union([Type.String(), Type.Null()]),
  stage: AgentStageSchema,
  status: Type.Union([
    Type.Literal("active"),
    Type.Literal("failed"),
    Type.Literal("done"),
  ]),
  running: Type.Boolean(),
  modelPrefs: Type.Union([AgentModelPrefsSchema, Type.Null()]),
  error: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
});
export type AgentSession = Static<typeof AgentSessionSchema>;

/* ---------- 提案载荷（assistant 消息 payload 的结构化内容，LLM 结构化输出同形） ---------- */

/** 剧本提案：分镜数组 */
export const ScriptProposalSchema = Type.Object({
  type: Type.Literal("script"),
  scenes: Type.Array(
    Type.Object({
      no: Type.Number(),
      title: Type.String(),
      description: Type.String(),
    })
  ),
});
export type ScriptProposal = Static<typeof ScriptProposalSchema>;

/** 资产提示词提案 */
export const AssetPromptsProposalSchema = Type.Object({
  type: Type.Literal("asset_prompts"),
  items: Type.Array(
    Type.Object({
      key: Type.String(), // 资产编号，如 asset-1（后续选定/引用用）
      purpose: Type.String(), // 用途说明，如「主图-童装整体展示」
      prompt: Type.String(),
      imageSize: Type.Optional(Type.String()),
    })
  ),
});
export type AssetPromptsProposal = Static<typeof AssetPromptsProposalSchema>;

/** 视频计划提案：提示词 + 参考资产 + 生成参数 */
export const VideoPlanProposalSchema = Type.Object({
  type: Type.Literal("video_plan"),
  items: Type.Array(
    Type.Object({
      key: Type.String(),
      prompt: Type.String(),
      referenceAssetKeys: Type.Array(Type.String()), // 选定的 OSS 图片 key
      ratio: Type.Optional(Type.String()),
      resolution: Type.Optional(Type.String()),
      duration: Type.Optional(Type.Number()),
      audio: Type.Optional(Type.Boolean()),
    })
  ),
});
export type VideoPlanProposal = Static<typeof VideoPlanProposalSchema>;

export const ProposalPayloadSchema = Type.Union([
  ScriptProposalSchema,
  AssetPromptsProposalSchema,
  VideoPlanProposalSchema,
]);
export type ProposalPayload = Static<typeof ProposalPayloadSchema>;

/** 消息视图（API 返回） */
export const AgentMessageSchema = Type.Object({
  id: Type.Number(),
  sessionId: Type.Number(),
  role: Type.Union([
    Type.Literal("user"),
    Type.Literal("assistant"),
    Type.Literal("tool"),
  ]),
  kind: Type.Union([
    Type.Literal("text"),
    Type.Literal("proposal"),
    Type.Literal("task_status"),
    Type.Literal("error"),
  ]),
  content: Type.String(),
  payload: Type.Optional(Type.Unknown()),
  status: Type.Union([
    Type.Literal("pending"),
    Type.Literal("done"),
    Type.Literal("failed"),
  ]),
  createdAt: Type.Number(),
});
export type AgentMessage = Static<typeof AgentMessageSchema>;

/* ---------- API 请求/响应 ---------- */

/** POST /api/agent/sessions 请求体 */
export const CreateAgentSessionBodySchema = Type.Object({
  skillSlug: Type.Optional(Type.String()),
  modelPrefs: Type.Optional(AgentModelPrefsSchema),
});
export type CreateAgentSessionBody = Static<typeof CreateAgentSessionBodySchema>;

export const AgentSessionResponseSchema = Type.Object({
  session: AgentSessionSchema,
});

export const AgentSessionsResponseSchema = Type.Object({
  sessions: Type.Array(AgentSessionSchema),
});

/** POST /api/agent/sessions/:id/messages 请求体 */
export const PostAgentMessageBodySchema = Type.Object({
  content: Type.String({ minLength: 1 }),
  attachments: Type.Optional(Type.Array(Type.String())), // OSS 资产 key（图片进多模态上下文）
});
export type PostAgentMessageBody = Static<typeof PostAgentMessageBodySchema>;

/** POST /api/agent/sessions/:id/confirm 请求体：结构化确认动作 */
export const AgentConfirmBodySchema = Type.Object({
  action: Type.Union([
    Type.Literal("confirm_script"),
    Type.Literal("confirm_asset_prompts"),
    Type.Literal("select_assets"),
    Type.Literal("confirm_video"),
  ]),
  selectedAssetKeys: Type.Optional(Type.Array(Type.String())), // select_assets 用
  note: Type.Optional(Type.String()), // 确认时附带的补充说明
});
export type AgentConfirmBody = Static<typeof AgentConfirmBodySchema>;

/** GET /api/agent/sessions/:id 响应：会话 + 消息 + 本会话关联的生成任务 */
export const AgentSessionDetailResponseSchema = Type.Object({
  session: AgentSessionSchema,
  messages: Type.Array(AgentMessageSchema),
  tasks: Type.Array(Type.Unknown()), // 服务端填 GenerationTask[]（避免循环依赖，此处不重复定义）
});

/** POST /api/agent/sessions/:id/messages 与 /confirm 响应（201：消息已落库，agent.run 已派发） */
export const AgentMessageAcceptedResponseSchema = Type.Object({
  messageId: Type.Number(),
});

/* ---------- Skill ---------- */

export const AgentSkillSchema = Type.Object({
  slug: Type.String(),
  name: Type.String(),
  description: Type.String(),
});
export type AgentSkill = Static<typeof AgentSkillSchema>;

export const SkillListResponseSchema = Type.Object({
  skills: Type.Array(AgentSkillSchema),
});

/** POST /api/skills/upload 响应（仅 admin；body 为 multipart，无请求 Schema） */
export const SkillUploadResponseSchema = Type.Object({
  ok: Type.Literal(true),
  slug: Type.String(),
});

/* ---------- 工具 I/O（agent_tool_calls 记录与 LLM 工具定义共享） ---------- */

export const AGENT_TOOL_NAMES = [
  "read_asset",
  "list_skills",
  "read_skill",
  "create_image_tasks",
  "create_video_tasks",
  "get_task_status",
  "propose_script",
  "propose_asset_prompts",
  "propose_video_plan",
] as const;
export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

/* ---------- 队列载荷 ---------- */

/** agent.run：处理一条用户消息/确认动作（LLM + 工具循环） */
export interface AgentRunJob {
  sessionId: number;
  triggerMessageId: number;
}

/** agent.progress：生成任务到终态后推进会话 stage */
export interface AgentProgressJob {
  sessionId: number;
  recordId: number;
}
