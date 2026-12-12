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
  imageOutputFormat: string; // 图片输出格式
  imageComplexity: string; // GPT Image 2.6 规划力度
  imageFrameCount: number; // GIF 帧数
  imageFrameDurationMs: number; // GIF 每帧时长
  imageBackground: string; // 图片背景（auto/transparent/opaque）
  imageAspectRatio: string; // Nano Banana 3 原生比例
  imageLayerCount: number; // Nano Banana 3 位图分层（0=关闭，3-6 层）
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

/**
 * 草稿按「切换目标」分存（仅内存，F5 丢失与快照一致）：
 * - 普通模式：`c<convId>-video` / `c<convId>-image`（视频与图片分草稿——图片只留参考图，
 *   切来切去不再丢视频/音频芯片与首尾帧；提交任务后该草稿即被清空态覆盖）
 * - Agent 模式：`a<sessionId>` / `a-new`（开场态；text/chips 存在 AgentComposer 内部 state，
 *   由它自己按 key 存取，page 层只负责普通模式字段）
 * 切走时保存旧 key（page 聚合快照 / AgentComposer 各自写），切来时有草稿恢复、无草稿回默认，
 * 不再出现「草稿串到另一个会话」。
 */
export const draftStore: { drafts: Map<string, ComposerSnapshot> } = {
  drafts: new Map(),
};

/**
 * 同会话视频↔图片切换且目标无草稿时的继承投影（创作中的文本/兼容素材带过去）：
 * 图片目标只保留图片类芯片（参考图语义）、清首尾帧；视频目标原样继承。
 */
export function projectDraft(
  targetKey: string,
  src: ComposerSnapshot
): ComposerSnapshot {
  const toImage = targetKey.endsWith("-image");
  return {
    ...src,
    mode: "reference",
    model: toImage ? "gpt-image-2.6-web" : "wan3.0-video-prime",
    refChips: toImage
      ? src.refChips.filter((c) => c.kind === "image")
      : src.refChips,
    firstFrame: toImage ? null : src.firstFrame,
    lastFrame: toImage ? null : src.lastFrame,
  };
}
