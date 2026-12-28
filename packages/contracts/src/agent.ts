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
  /** 图片比例（偏好面板九宫格；缺省=自动由模型判断） */
  imageRatio: Type.Optional(Type.String()),
  /** 图片清晰度档（1K/2K/4K；与 imageRatio 一起换算 imageSize，见下方换算表） */
  imageQuality: Type.Optional(Type.String()),
  /** 视频比例（Wan3.0 的 21:9 由 provider 注入 prompt；HappyWan / Kling 原生支持） */
  videoRatio: Type.Optional(Type.String()),
  /** 视频清晰度（480P/720P/1080P；PixVerse 另支持 2K） */
  videoResolution: Type.Optional(Type.String()),
});
export type AgentModelPrefs = Static<typeof AgentModelPrefsSchema>;

/* ---------- 偏好面板档位（web PreferencePanel 与 server 工具默认值链共用） ---------- */

/** 图片比例九宫格（auto=智能，由模型判断尺寸） */
export const AGENT_IMAGE_RATIOS = [
  "auto",
  "1:1",
  "3:4",
  "16:9",
  "4:3",
  "9:16",
  "2:3",
  "3:2",
  "21:9",
] as const;

/** 图片清晰度档 */
export const AGENT_IMAGE_TIERS = ["1K", "2K", "4K"] as const;

/** 视频比例（自适应=不指定，由模型/素材判断） */
export const AGENT_VIDEO_RATIOS = [
  "auto",
  "16:9",
  "4:3",
  "1:1",
  "3:4",
  "9:16",
  "21:9",
] as const;

/** 视频清晰度档 */
export const AGENT_VIDEO_RESOLUTIONS = ["480P", "720P", "1080P"] as const;

/**
 * 图片「比例 × 清晰度档 → imageSize」换算表（尺寸与 web format 弹层的 30 档表同源，
 * 均为 gpt-image 系列实测支持的合法尺寸：16 倍数、长边 ≤3840、总像素区间内）。
 * auto 不在表内（换算函数直接返回 "auto"）。
 */
export const AGENT_IMAGE_SIZE_TABLE: Record<string, [string, string, string]> = {
  "1:1": ["1024x1024", "2048x2048", "2880x2880"],
  "3:4": ["896x1200", "1792x2400", "2400x3200"],
  "16:9": ["1376x768", "2048x1152", "3840x2160"],
  "4:3": ["1200x896", "2400x1792", "3200x2400"],
  "9:16": ["768x1376", "1152x2048", "2160x3840"],
  "2:3": ["1024x1536", "1664x2496", "2304x3456"],
  "3:2": ["1536x1024", "2496x1664", "3456x2304"],
  "21:9": ["1584x672", "3168x1344", "3584x1536"],
};

/**
 * 比例 + 清晰度档 → imageSize：auto/缺比例 → "auto"；未知组合 → null（调用方回落系统默认）。
 */
export function imageSizeOf(ratio?: string | null, tier?: string | null): string | null {
  if (!ratio || ratio === "auto") return ratio === "auto" ? "auto" : null;
  const ti = tier ? AGENT_IMAGE_TIERS.indexOf(tier as (typeof AGENT_IMAGE_TIERS)[number]) : -1;
  return AGENT_IMAGE_SIZE_TABLE[ratio]?.[ti] ?? null;
}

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
      referenceAssetKeys: Type.Optional(Type.Array(Type.String())), // 改图/图生图的参考图 OSS key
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

/** 消息附件（OSS 图片）：引用编号 + key——编号（图1…）与 prompt 文本中的「图N」标记对应，
 *  服务端装配 LLM 上下文时以「图N = key」映射进文本通道（模型据此把编号对上具体资产） */
export const AgentAttachmentSchema = Type.Object({
  label: Type.String(),
  key: Type.String(),
});
export type AgentAttachment = Static<typeof AgentAttachmentSchema>;

/** POST /api/agent/sessions/:id/messages 请求体 */
export const PostAgentMessageBodySchema = Type.Object({
  content: Type.String({ minLength: 1 }),
  attachments: Type.Optional(Type.Array(AgentAttachmentSchema)), // 图片附件（进多模态上下文 + 编号映射）
  /** 偏好/技能热更新：携带即同步进会话（服务端仅值变化才写库），下轮 LLM 上下文即生效 */
  modelPrefs: Type.Optional(AgentModelPrefsSchema),
  skillSlug: Type.Optional(Type.String()),
  /** 显式取消会话技能（与 skillSlug 互斥；true 时 skill_slug 置 NULL） */
  clearSkill: Type.Optional(Type.Boolean()),
});
export type PostAgentMessageBody = Static<typeof PostAgentMessageBodySchema>;

/** POST /api/agent/sessions/:id/confirm 请求体：结构化确认动作 */
export const AgentConfirmBodySchema = Type.Object({
  action: Type.Union([
    Type.Literal("confirm_script"),
    Type.Literal("confirm_asset_prompts"),
    Type.Literal("select_assets"),
    Type.Literal("confirm_video"),
    // 只要图片、到此交付（对应 asset_select 阶段；不做视频计划直接交付图片资产）
    Type.Literal("finish_with_images"),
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

/** POST /api/agent/sessions/:id/regenerate-image 请求体：选资产环节按原任务参数换提示词再生 */
export const RegenerateImageBodySchema = Type.Object({
  recordId: Type.Number(), // 原图片任务 id（须属本会话且终态）
  prompt: Type.String(), // 新提示词（非空，≤20000 字符）
});
export type RegenerateImageBody = Static<typeof RegenerateImageBodySchema>;

/** regenerate-image 响应（201：新任务已落库并派发） */
export const RegenerateImageResponseSchema = Type.Object({
  recordId: Type.Number(),
});

/** POST /api/agent/sessions/:id/regenerate-video 请求体：交付区按原视频任务参数换提示词再生 */
export const RegenerateVideoBodySchema = Type.Object({
  recordId: Type.Number(), // 原视频任务 id（须属本会话且终态）
  prompt: Type.String(), // 新提示词（非空，≤20000 字符）
});
export type RegenerateVideoBody = Static<typeof RegenerateVideoBodySchema>;

/** regenerate-video 响应（201：新任务已落库并派发，会话已恢复 active 回到视频生成中） */
export const RegenerateVideoResponseSchema = Type.Object({
  recordId: Type.Number(),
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
  "edit_image_tasks",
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
