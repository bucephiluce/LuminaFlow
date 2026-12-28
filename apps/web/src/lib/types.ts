// 前后端共享的类型定义（不依赖 Node API，可在客户端组件中导入）

/** 本地任务状态（submit_unknown：提交结果未知/待人工处理，可能已计费，禁止自动重试） */
export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "submit_unknown";

/** 创作类型（generation_records.creation_type） */
export type CreationType = "video" | "image";

/** 图片生成尺寸（gpt-image 系列已验证支持；auto 由模型自行判断） */
export type ImageSize =
  | "1K"
  | "2K"
  | "4K"
  | "8K"
  | "1024x1024"
  | "1536x1024"
  | "1024x1536"
  | "2048x2048"
  | "2048x1152"
  | "1152x2048"
  | "3840x2160"
  | "2160x3840"
  | "auto";

/** 图片生成质量 */
export type ImageQuality = "low" | "medium" | "high" | "xhigh" | "max";

/** 图片输出格式（SVG 仅 2.6 Web 开放，VIP 不提供） */
export type ImageOutputFormat = "png" | "jpeg" | "webp" | "gif" | "svg";
/** GPT Image 2.6 出图前规划力度 */
export type ImageComplexity = "low" | "minimal" | "medium" | "high";
/** 图片背景（透明仅用于 PNG；opaque 为 Nano Banana 3 显式不透明） */
export type ImageBackground = "auto" | "transparent" | "opaque";

/** 生成模式：文生视频 / 首尾帧 / 全能参考 */
export type GenMode = "text" | "frames" | "reference";

/** Wan3.0 media 素材类型（首尾帧与 reference 系/file/link 互斥，file 与 link 互斥各最多1个） */
export type MediaType =
  | "first_frame"
  | "last_frame"
  | "reference_image"
  | "reference_video"
  | "reference_audio"
  | "file"
  | "link";

export interface MediaInput {
  type: MediaType;
  url: string; // 签名公网 URL（submit 时由 key 现签）
}

/**
 * 任务记录/请求中的素材引用：
 * - key：自有 OSS 对象（assets/... 前缀），submit 时现签 6 小时签名 URL
 * - url：仅 type === "link" 时的公网外链
 */
export interface MediaRef {
  type: MediaType;
  key?: string;
  url?: string;
}

/** 生成参数（与 Wan3.0 对齐，后续 provider 可扩展自己的参数） */
export interface GenerationParams {
  mode: GenMode;
  prompt?: string; // 与 media 必填其一
  media: MediaRef[]; // 存 OSS key / link 外链，不存临时 URL
  model:
    | "wan3.0-video"
    | "wan3.0-video-prime"
    | "happywan"
    | "happywan-prime"
    | "kling/kling-v4.5-preview-video-generation"
    | "pixverse/pixverse-v7-r2v"
    | "gemini-nano-banana-3"
    | "gpt-image-2.6-web"
    | "gpt-image-2.6-flare-vip"
    | "gpt-image-2.6-sunburst-vip"
    | "gpt-image-2.5-flare-vip"
    | "gpt-image-2.5-sunburst-vip"
    | "gpt-image-2.5-web"
    | "gpt-image-2-vip"; // 视频标准版/高速版；gpt-image-* 为图片生成（LaoZhang，接口一致仅模型名不同）
  resolution: "480P" | "720P" | "1080P" | "2K"; // 2K 仅 PixVerse V7
  ratio: "adaptive" | "16:9" | "21:9" | "9:16" | "1:1" | "4:3" | "3:4" | "3:2" | "2:3"; // 3:2、2:3 仅 PixVerse；PixVerse 的 adaptive 由 provider 转 auto
  duration: number; // Wan3.0 2-30 秒、HappyWan 2-45 秒（-1 智能时长），Kling 4.5 为 3-45 秒整数、PixVerse 为 3-60 秒整数
  audio: boolean; // 是否含音轨
  draftId?: string; // Kling 样片转正片的源样片 ID（非空表示该任务由样片转正生成）
  promptExtend: boolean; // 智能改写
  watermark: boolean;
  seed?: number;
  /** 图片生成参数（仅 creationType=image 使用；尺寸/质量复用 ratio/resolution 列） */
  imageSize?: ImageSize;
  imageQuality?: ImageQuality;
  imageOutputFormat?: ImageOutputFormat;
  imageComplexity?: ImageComplexity;
  imageFrameCount?: number;
  imageFrameDurationMs?: number;
  imageBackground?: ImageBackground;
  imageAspectRatio?: string;
  imageLayerCount?: number;
}

/** 一条生成任务记录 */
export interface GenerationTask {
  id: string; // 本地任务 id
  userId: number; // 属主用户（OSS 产物按用户隔离目录）
  conversationId: number; // 所属对话
  creationType: CreationType; // 创作类型（video/image）
  provider: string; // provider 注册名，如 "wan30"
  providerTaskId?: string; // 远端任务 id（submit 成功后写入）
  sampleId?: string; // 产出样片 ID（Kling 480P 样片 14 天内可转为 1080P 正片）
  status: TaskStatus;
  remoteStatus?: string; // 远端原始状态（PENDING/RUNNING/...）
  params: GenerationParams;
  videoPath?: string; // 产物 OSS key（assets/generated/<videos|images>/<userId>/<随机32位>.<mp4|png|jpg|webp|gif|svg>）；API 响应层签名后下发
  videoKey?: string; // 产物原始 OSS key（仅 GET /api/generations 响应层附带，供 /api/assets/download 代理下载用）
  imagePaths?: string[]; // 多图产物签名 URL
  imageKeys?: string[]; // 多图产物原始 OSS keys
  error?: string;
  createdAt: number;
  updatedAt: number;
  lastPollAt?: number; // 上次轮询时间，用于控制轮询节奏
  pollFailures?: number; // 连续轮询失败次数（仅内存态，超限置 failed）
}

/** 队列概览，供前端展示「运行中 x/上限，排队 y」 */
export interface QueueStats {
  running: number;
  queued: number;
  maxConcurrency: number;
}

export interface GenerationsResponse {
  tasks: GenerationTask[];
  stats: QueueStats;
}

/** 一个对话（创作会话），生成记录按对话分组 */
export interface Conversation {
  id: number;
  title: string;
  coverUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 上传素材的类别（link 网页链接不走上传，仅作素材角色存在） */
export type UploadKind = "image" | "audio" | "video" | "doc";

/**
 * 一个 OSS 资产对象（POST /api/uploads 与 GET /api/assets 的返回元素）。
 * url 为签名 URL（1 小时有效），供前端预览。
 */
export interface AssetObject {
  key: string; // OSS 对象 key，如 assets/images/20260824-ab12cd34.png
  kind: UploadKind;
  name: string; // 文件名（key 的最后一段）
  size: number; // 字节
  lastModified: string; // ISO 时间
  url: string; // 签名预览 URL
  generated?: boolean; // 生成产物（assets/generated/ 前缀），资产页显示「生成」徽标
}

