// 生成模型常量（page.tsx 与 Agent 偏好面板共用，避免页面组件被反向 import）

/** 创作类型（agent 为 Agent 短剧制作模式：主区域与 composer 整体切换；
 *  page.tsx 主 composer 与 AgentComposer 的创作类型切换器共用此表） */
export const CREATION_TYPES = [
  { value: "video", label: "视频生成" },
  { value: "image", label: "图片生成" },
  { value: "agent", label: "Agent 模式" },
] as const;

/** 视频生成模型（HappyWan / Wan3.0 / Kling / PixVerse，首个为默认） */
export const MODELS = [
  { value: "happywan-prime", label: "HappyWan-Prime", desc: "默认 · 优速版 · 2-45 秒" },
  { value: "happywan", label: "HappyWan", desc: "标准版 · 2-45 秒" },
  { value: "wan3.0-video-prime", label: "Wan3.0-Video-Prime", desc: "高速版" },
  { value: "wan3.0-video", label: "Wan3.0-Video", desc: "标准版" },
  {
    value: "kling/kling-v4.5-preview-video-generation",
    label: "Kling 4.5 Preview",
    desc: "文生/首尾帧 · 3-45秒 · 固定有声",
  },
  {
    value: "pixverse/pixverse-v7-r2v",
    label: "PixVerse V7",
    desc: "参考生视频 · 图/视频/音频参考 · 3-60秒 · 2K",
  },
] as const;

/** 图片生成模型（LaoZhang；首个为默认） */
export const IMAGE_MODELS = [
  { value: "gpt-image-2.6-web", label: "GPT Image 2.6 Web", desc: "默认 · 静态图/GIF/SVG" },
  { value: "gemini-nano-banana-3", label: "Nano Banana 3", desc: "1K-8K · 透明/分层 SVG" },
  { value: "gpt-image-2.6-flare-vip", label: "GPT Image 2.6 Flare VIP", desc: "原生 4K · PNG/GIF" },
  { value: "gpt-image-2.6-sunburst-vip", label: "GPT Image 2.6 Sunburst VIP", desc: "精细编辑 · PNG/GIF" },
  { value: "gpt-image-2.5-flare-vip", label: "GPT Image 2.5 Flare VIP", desc: "五档质量" },
  { value: "gpt-image-2.5-sunburst-vip", label: "GPT Image 2.5 Sunburst VIP", desc: "五档质量" },
  { value: "gpt-image-2.5-web", label: "GPT Image 2.5 Web", desc: "Web 线路" },
  { value: "gpt-image-2-vip", label: "GPT Image 2 VIP", desc: "上一代" },
] as const;

export const ALL_MODELS = [...MODELS, ...IMAGE_MODELS];

/** 模型展示名（卡片/详情共用，两类型模型表合并查） */
export function modelLabelOf(value: string): string {
  return ALL_MODELS.find((m) => m.value === value)?.label ?? value;
}
