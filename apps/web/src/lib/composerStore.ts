import type { AssetObject, GenMode, UploadKind } from "@/lib/types";

export type ChipKind = UploadKind | "link";

/** composer 中的一枚素材芯片（与生成页 Chip 同构） */
export interface ComposerChip {
  key: string; // 本地临时 key
  kind: ChipKind;
  status: "uploading" | "ready" | "error";
  progress?: number; // status === "uploading" 时的直传进度（0-100）
  record?: AssetObject; // OSS 资产（含 key 与签名预览 url）
  linkUrl?: string; // kind === "link" 时
  error?: string;
}

/** 创作区状态快照（客户端路由切换后完整恢复用） */
export interface ComposerSnapshot {
  mode: GenMode;
  prompt: string;
  creationType: string;
  model: string;
  resolution: string;
  ratio: string;
  duration: number;
  smartDuration: boolean;
  count: number;
  audio: boolean;
  seed: string;
  promptExtend: boolean;
  watermark: boolean;
  imageSize: string; // 图片生成尺寸（creationType=image 用）
  imageQuality: string; // 图片生成质量
  refChips: ComposerChip[];
  firstFrame: ComposerChip | null;
  lastFrame: ComposerChip | null;
  currentConvId: number | null;
  /** Agent 模式状态（可选，旧快照无这些字段） */
  agentSkillSlug?: string | null; // 选中的技能（仅 slug 快照，名称重新拉列表还原）
  agentSkillName?: string | null;
  agentImageModel?: string | null; // 生图偏好（null=自动）
  agentVideoModel?: string | null; // 生视频偏好（null=自动）
  agentImageRatio?: string | null; // 图片比例偏好
  agentImageQuality?: string | null; // 图片清晰度档（1K/2K/4K）
  agentVideoRatio?: string | null; // 视频比例偏好
  agentVideoResolution?: string | null; // 视频清晰度偏好
  currentAgentSessionId?: number | null;
  /** Agent composer 草稿（就地切换创作类型不丢输入；由 AgentComposer 合并写入、Home 透传保留） */
  agentDraftText?: string;
  agentChips?: ComposerChip[]; // 仅 ready 附件（uploading/error 的快照无意义，丢弃）
}

/**
 * 模块级快照容器（仅内存，页面 F5 刷新后丢失）。
 * 生成页：useState 初始化时读、状态变化时聚合写回。
 */
export const composerStore: { snapshot: ComposerSnapshot | null } = {
  snapshot: null,
};
