// Agent 功能的浏览器侧类型（与 packages/contracts/src/agent.ts 形状手写对齐的本地副本，
// 模式同 lib/types.ts——web 不依赖 contracts 包；改契约时两边同步）。

/** 会话 stage 状态机（与 agent_sessions.stage 一致） */
export type AgentStage =
  | "collecting" // 补齐信息（可多轮对话）
  | "script_review" // 剧本已出，待用户确认
  | "asset_prompts_review" // 资产提示词待确认
  | "image_generating" // 图片任务执行中
  | "asset_select" // 待用户选定资产
  | "video_review" // 视频提示词+参考资产+参数待确认
  | "video_generating" // 视频任务执行中
  | "delivered"; // 交付完成

export type AgentSessionStatus = "active" | "failed" | "done";

/** 会话级生成偏好（NULL=系统默认模型；与 contracts AgentModelPrefsSchema 同步） */
export interface AgentModelPrefs {
  imageModel?: string;
  videoModel?: string;
  /** 图片比例（偏好面板九宫格；缺省=自动由模型判断） */
  imageRatio?: string;
  /** 图片清晰度档（1K/2K/4K；与 imageRatio 一起换算 imageSize） */
  imageQuality?: string;
  /** 视频比例 */
  videoRatio?: string;
  /** 视频清晰度（480P/720P/1080P） */
  videoResolution?: string;
}

/** 会话视图（GET /api/agent/sessions 元素） */
export interface AgentSession {
  id: number;
  title: string;
  skillSlug: string | null;
  stage: AgentStage;
  status: AgentSessionStatus;
  running: boolean;
  modelPrefs: AgentModelPrefs | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 剧本提案：分镜数组 */
export interface ScriptProposal {
  type: "script";
  scenes: { no: number; title: string; description: string }[];
}

/** 资产提示词提案 */
export interface AssetPromptsProposal {
  type: "asset_prompts";
  items: {
    key: string;
    purpose: string;
    prompt: string;
    referenceAssetKeys?: string[]; // 改图/图生图的参考图 OSS key
    imageSize?: string;
  }[];
}

/** 视频计划提案：提示词 + 参考资产 + 生成参数 */
export interface VideoPlanProposal {
  type: "video_plan";
  items: {
    key: string;
    prompt: string;
    referenceAssetKeys: string[];
    ratio?: string;
    resolution?: string;
    duration?: number;
    audio?: boolean;
  }[];
}

export type ProposalPayload =
  | ScriptProposal
  | AssetPromptsProposal
  | VideoPlanProposal;

/** 消息视图（GET /api/agent/sessions/:id 的 messages 元素） */
export interface AgentMessage {
  id: number;
  sessionId: number;
  role: "user" | "assistant" | "tool";
  kind: "text" | "proposal" | "task_status" | "error";
  content: string;
  payload?: unknown;
  status: "pending" | "done" | "failed";
  createdAt: number;
}

/** 技能（GET /api/skills 元素） */
export interface AgentSkill {
  slug: string;
  name: string;
  description: string;
}

/** GET /api/agent/sessions/:id 响应 */
export interface AgentSessionDetail {
  session: AgentSession;
  messages: AgentMessage[];
  tasks: import("@/lib/types").GenerationTask[];
}
