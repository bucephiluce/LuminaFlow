// 生成模型常量（page.tsx 与 Agent 偏好面板共用，避免页面组件被反向 import）

/** 创作类型（agent 为 Agent 短剧制作模式：主区域与 composer 整体切换；
 *  page.tsx 主 composer 与 AgentComposer 的创作类型切换器共用此表） */
export const CREATION_TYPES = [
  { value: "video", label: "视频生成" },
  { value: "image", label: "图片生成" },
  { value: "agent", label: "Agent 模式" },
] as const;

/** 视频生成模型（Wan3.0，首个为默认） */
export const MODELS = [
  { value: "wan3.0-video", label: "Wan3.0-Video", desc: "标准版" },
  { value: "wan3.0-video-prime", label: "Wan3.0-Video-Prime", desc: "高速版" },
] as const;

/** 图片生成模型（LaoZhang gpt-image 系列，接口一致仅模型名不同；首个为默认。
 *  2.5 的 -vip 渠道上游容量不足暂不可用——老张公告，恢复后摘掉标注即可） */
export const IMAGE_MODELS = [
  { value: "gpt-image-2-vip", label: "GPT Image 2 VIP", desc: "默认" },
  { value: "gpt-image-2.5-web", label: "GPT Image 2.5 Web", desc: "Web 线路" },
  { value: "gpt-image-2.5-flare-vip", label: "GPT Image 2.5 Flare", desc: "上游暂不可用" },
  { value: "gpt-image-2.5-sunburst-vip", label: "GPT Image 2.5 Sunburst", desc: "上游暂不可用" },
] as const;

export const ALL_MODELS = [...MODELS, ...IMAGE_MODELS];

/** 模型展示名（卡片/详情共用，两类型模型表合并查） */
export function modelLabelOf(value: string): string {
  return ALL_MODELS.find((m) => m.value === value)?.label ?? value;
}
