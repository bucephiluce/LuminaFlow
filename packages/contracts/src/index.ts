// 前后端共享契约：纯类型 + TypeBox 运行时 Schema。
// 浏览器安全：本包禁止 import 任何 Node 内置模块 / 数据库 / OSS SDK。
// 类型与 API 形状移植自旧 Next 单工程（git fdec3a2），字段名与结构保持一致。

import { Type, type Static } from "@sinclair/typebox";
import type { AgentRunJob, AgentProgressJob } from "./agent";

export * from "./agent";

/* ==================== 共享领域类型（移植自 apps/web/src/lib/types.ts） ==================== */

/**
 * 本地任务状态。
 * submit_unknown：提交结果未知/待人工处理——submit 请求发出后进程崩溃或网络断裂，
 * 无法确认远端是否已受理（可能已计费），不自动重试，需人工核实后走 retry。
 */
export type TaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "submit_unknown";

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
/** Nano Banana 3 原生比例 */
export type ImageAspectRatio =
  | "1:1" | "1:4" | "4:1" | "1:8" | "8:1" | "2:3" | "3:2"
  | "3:4" | "4:3" | "4:5" | "5:4" | "9:16" | "16:9" | "21:9";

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
  resolution: "480P" | "720P" | "1080P" | "2K"; // 2K 仅 PixVerse V7；Kling 4.5 仅 480P（样片）/ 1080P（正片）
  ratio: "adaptive" | "16:9" | "21:9" | "9:16" | "1:1" | "4:3" | "3:4" | "3:2" | "2:3"; // Wan3.0 的 21:9 由 provider 变通，HappyWan/Kling/PixVerse 原生支持；3:2、2:3 仅 PixVerse；PixVerse 的 adaptive 由 provider 转 auto
  duration: number; // Wan3.0 2-30 秒、HappyWan 2-45 秒（-1 智能时长），Kling 4.5 为 3-45 秒整数、PixVerse 为 3-60 秒整数（均无智能时长）
  audio: boolean; // 是否含音轨（Kling 4.5 固定有声；PixVerse 有声无声同价）
  /** Kling 样片转正片的源样片 ID（上游 input.draft_id；设置后上游禁止再传 prompt/media/duration/aspect_ratio，全部沿用样片） */
  draftId?: string;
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
  /** Nano Banana 3 原生比例与位图分层数量（3-6；缺省不分层） */
  imageAspectRatio?: ImageAspectRatio;
  imageLayerCount?: number;
}

/** 一条生成任务记录 */
export interface GenerationTask {
  id: string; // 本地任务 id
  userId: number; // 属主用户（OSS 产物按用户隔离目录）
  conversationId: number | null; // 所属对话（Agent 创建的任务为 null）
  agentSessionId?: number | null; // 所属 Agent 会话（普通对话创建的任务无此字段）
  creationType: CreationType; // 创作类型（video/image）
  provider: string; // provider 注册名，如 "wan30"
  providerTaskId?: string; // 远端任务 id（submit 成功后写入）
  sampleId?: string; // 本任务产出样片的 ID（Kling 上游 output.id，用于 14 天内 draft_id 转 1080P 正片）
  status: TaskStatus;
  remoteStatus?: string; // 远端原始状态（PENDING/RUNNING/...）
  params: GenerationParams;
  videoPath?: string; // 产物 OSS key（assets/generated/<videos|images>/<userId>/<随机32位>.<mp4|png|jpg|webp|gif|svg>）；API 响应层签名后下发
  videoKey?: string; // 产物原始 OSS key（仅 GET /api/generations 响应层附带，供 /api/assets/download 代理下载用）
  imagePaths?: string[]; // 多图产物（内部为 OSS keys，API 响应层现签）
  imageKeys?: string[]; // 多图产物原始 OSS keys（API 响应层附带，供逐张下载）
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

/* ==================== TypeBox 基础构件 ==================== */

const MediaTypeSchema = Type.Union([
  Type.Literal("first_frame"),
  Type.Literal("last_frame"),
  Type.Literal("reference_image"),
  Type.Literal("reference_video"),
  Type.Literal("reference_audio"),
  Type.Literal("file"),
  Type.Literal("link"),
]);

const MediaRefSchema = Type.Object({
  type: MediaTypeSchema,
  key: Type.Optional(Type.String()),
  url: Type.Optional(Type.String()),
});

const CreationTypeSchema = Type.Union([
  Type.Literal("video"),
  Type.Literal("image"),
]);

const TaskStatusSchema = Type.Union([
  Type.Literal("queued"),
  Type.Literal("running"),
  Type.Literal("succeeded"),
  Type.Literal("failed"),
  Type.Literal("submit_unknown"),
]);

const GenModeSchema = Type.Union([
  Type.Literal("text"),
  Type.Literal("frames"),
  Type.Literal("reference"),
]);

const ModelSchema = Type.Union([
  Type.Literal("wan3.0-video"),
  Type.Literal("wan3.0-video-prime"),
  Type.Literal("happywan"),
  Type.Literal("happywan-prime"),
  Type.Literal("kling/kling-v4.5-preview-video-generation"),
  Type.Literal("pixverse/pixverse-v7-r2v"),
  Type.Literal("gemini-nano-banana-3"),
  Type.Literal("gpt-image-2.6-web"),
  Type.Literal("gpt-image-2.6-flare-vip"),
  Type.Literal("gpt-image-2.6-sunburst-vip"),
  Type.Literal("gpt-image-2.5-flare-vip"),
  Type.Literal("gpt-image-2.5-sunburst-vip"),
  Type.Literal("gpt-image-2.5-web"),
  Type.Literal("gpt-image-2-vip"),
]);

const ResolutionSchema = Type.Union([
  Type.Literal("480P"),
  Type.Literal("720P"),
  Type.Literal("1080P"),
  Type.Literal("2K"),
]);

const RatioSchema = Type.Union([
  Type.Literal("adaptive"),
  Type.Literal("16:9"),
  Type.Literal("21:9"),
  Type.Literal("9:16"),
  Type.Literal("1:1"),
  Type.Literal("4:3"),
  Type.Literal("3:4"),
  Type.Literal("3:2"),
  Type.Literal("2:3"),
]);

const ImageQualitySchema = Type.Union([
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);
const ImageOutputFormatSchema = Type.Union([
  Type.Literal("png"),
  Type.Literal("jpeg"),
  Type.Literal("webp"),
  Type.Literal("gif"),
  Type.Literal("svg"),
]);
const ImageComplexitySchema = Type.Union([
  Type.Literal("low"),
  Type.Literal("minimal"),
  Type.Literal("medium"),
  Type.Literal("high"),
]);
const ImageBackgroundSchema = Type.Union([
  Type.Literal("auto"),
  Type.Literal("transparent"),
  Type.Literal("opaque"),
]);
const ImageAspectRatioSchema = Type.Union([
  Type.Literal("1:1"), Type.Literal("1:4"), Type.Literal("4:1"),
  Type.Literal("1:8"), Type.Literal("8:1"), Type.Literal("2:3"),
  Type.Literal("3:2"), Type.Literal("3:4"), Type.Literal("4:3"),
  Type.Literal("4:5"), Type.Literal("5:4"), Type.Literal("9:16"),
  Type.Literal("16:9"), Type.Literal("21:9"),
]);

/** 图片尺寸：auto 或任意 WxH（服务端再做 16 倍数/像素区间等硬性约束校验） */
const ImageSizeSchema = Type.String();

const GenerationParamsSchema = Type.Object({
  mode: GenModeSchema,
  prompt: Type.Optional(Type.String()),
  media: Type.Array(MediaRefSchema),
  model: ModelSchema,
  resolution: ResolutionSchema,
  ratio: RatioSchema,
  duration: Type.Number(),
  audio: Type.Boolean(),
  draftId: Type.Optional(Type.String()),
  promptExtend: Type.Boolean(),
  watermark: Type.Boolean(),
  seed: Type.Optional(Type.Number()),
  imageSize: Type.Optional(ImageSizeSchema),
  imageQuality: Type.Optional(ImageQualitySchema),
  imageOutputFormat: Type.Optional(ImageOutputFormatSchema),
  imageComplexity: Type.Optional(ImageComplexitySchema),
  imageFrameCount: Type.Optional(Type.Number()),
  imageFrameDurationMs: Type.Optional(Type.Number()),
  imageBackground: Type.Optional(ImageBackgroundSchema),
  imageAspectRatio: Type.Optional(ImageAspectRatioSchema),
  imageLayerCount: Type.Optional(Type.Number()),
});

const GenerationTaskSchema = Type.Object({
  id: Type.String(),
  userId: Type.Number(),
  // Agent 创建的任务不属于普通对话（0003 起 conversation_id 可空）
  conversationId: Type.Union([Type.Number(), Type.Null()]),
  agentSessionId: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  creationType: CreationTypeSchema,
  provider: Type.String(),
  providerTaskId: Type.Optional(Type.String()),
  sampleId: Type.Optional(Type.String()),
  status: TaskStatusSchema,
  remoteStatus: Type.Optional(Type.String()),
  params: GenerationParamsSchema,
  videoPath: Type.Optional(Type.String()),
  videoKey: Type.Optional(Type.String()),
  imagePaths: Type.Optional(Type.Array(Type.String())),
  imageKeys: Type.Optional(Type.Array(Type.String())),
  error: Type.Optional(Type.String()),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
  lastPollAt: Type.Optional(Type.Number()),
  pollFailures: Type.Optional(Type.Number()),
});

const QueueStatsSchema = Type.Object({
  running: Type.Number(),
  queued: Type.Number(),
  maxConcurrency: Type.Number(),
});

const ConversationSchema = Type.Object({
  id: Type.Number(),
  title: Type.String(),
  coverUrl: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
});

const UploadKindSchema = Type.Union([
  Type.Literal("image"),
  Type.Literal("audio"),
  Type.Literal("video"),
  Type.Literal("doc"),
]);

export const AssetObjectSchema = Type.Object({
  key: Type.String(),
  kind: UploadKindSchema,
  name: Type.String(),
  size: Type.Number(),
  lastModified: Type.String(),
  url: Type.String(),
  generated: Type.Optional(Type.Boolean()),
});

/* ==================== 通用 ==================== */

/** 通用错误响应（所有 API 的 4xx/5xx 统一形状） */
export const ErrorResponseSchema = Type.Object({
  error: Type.String(),
});
export type ErrorResponse = Static<typeof ErrorResponseSchema>;

/* ==================== auth ==================== */

/** POST /api/auth/login 请求体 */
export const LoginBodySchema = Type.Object({
  username: Type.String(),
  password: Type.String(),
});
export type LoginBody = Static<typeof LoginBodySchema>;

/** POST /api/auth/register 请求体（预留接口，默认关闭） */
export const RegisterBodySchema = Type.Object({
  username: Type.String(),
  password: Type.String(),
  nickname: Type.Optional(Type.String()),
});
export type RegisterBody = Static<typeof RegisterBodySchema>;

/** 会话用户（GET /api/auth/me 的 user 字段） */
export const SessionUserSchema = Type.Object({
  id: Type.Number(),
  username: Type.String(),
  nickname: Type.String(),
  avatarUrl: Type.Union([Type.String(), Type.Null()]),
});
export type SessionUser = Static<typeof SessionUserSchema>;

/** POST /api/auth/login 成功响应（旧实现只回 id/username） */
export const LoginResponseSchema = Type.Object({
  user: Type.Object({
    id: Type.Number(),
    username: Type.String(),
  }),
});
export type LoginResponse = Static<typeof LoginResponseSchema>;

/** GET /api/auth/me 响应 */
export const MeResponseSchema = Type.Object({
  user: SessionUserSchema,
});
export type MeResponse = Static<typeof MeResponseSchema>;

/* ==================== conversations ==================== */

/** POST /api/conversations 请求体（空 body 也可以，用默认标题） */
export const CreateConversationBodySchema = Type.Object({
  title: Type.Optional(Type.String()),
});
export type CreateConversationBody = Static<typeof CreateConversationBodySchema>;

/** PATCH /api/conversations/[id] 请求体 */
export const PatchConversationBodySchema = Type.Object({
  title: Type.Optional(Type.String()),
  coverUrl: Type.Optional(Type.String()),
});
export type PatchConversationBody = Static<typeof PatchConversationBodySchema>;

/** 单个对话响应（POST 创建 / PATCH 更新） */
export const ConversationResponseSchema = Type.Object({
  conversation: ConversationSchema,
});
export type ConversationResponse = Static<typeof ConversationResponseSchema>;

/** GET /api/conversations 响应 */
export const ConversationsResponseSchema = Type.Object({
  conversations: Type.Array(ConversationSchema),
});
export type ConversationsResponse = Static<typeof ConversationsResponseSchema>;

/* ==================== generations ==================== */

/**
 * POST /api/generations 请求体。
 * 旧路由对多数字段做容错解析（非法值回落默认），故仅 conversationId 必填；
 * 互斥/数量上限等业务校验仍在服务端执行，Schema 只约束形状。
 */
export const CreateGenerationBodySchema = Type.Object({
  conversationId: Type.Number(),
  creationType: Type.Optional(CreationTypeSchema),
  mode: Type.Optional(GenModeSchema),
  // 长度上限由服务端在 trim 后校验（旧实现文案「prompt 不能超过 20000 字符」），Schema 不抢先拒绝
  prompt: Type.Optional(Type.String()),
  mediaIds: Type.Optional(Type.Array(MediaRefSchema)),
  model: Type.Optional(Type.String()),
  ratio: Type.Optional(Type.String()),
  resolution: Type.Optional(Type.String()),
  duration: Type.Optional(Type.Number()),
  audio: Type.Optional(Type.Boolean()),
  // 1-4 整数由服务端校验（旧实现文案「count 必须是 1-4 的整数」），Schema 只约束形状
  count: Type.Optional(Type.Number()),
  seed: Type.Optional(Type.Union([Type.Number(), Type.Null(), Type.String()])),
  promptExtend: Type.Optional(Type.Boolean()),
  watermark: Type.Optional(Type.Boolean()),
  imageSize: Type.Optional(Type.String()),
  imageQuality: Type.Optional(Type.String()),
  imageOutputFormat: Type.Optional(Type.String()),
  imageComplexity: Type.Optional(Type.String()),
  imageFrameCount: Type.Optional(Type.Number()),
  imageFrameDurationMs: Type.Optional(Type.Number()),
  imageBackground: Type.Optional(Type.String()),
  imageAspectRatio: Type.Optional(Type.String()),
  imageLayerCount: Type.Optional(Type.Number()),
});
export type CreateGenerationBody = Static<typeof CreateGenerationBodySchema>;

/** GET /api/generations 响应（含队列概览） */
export const GenerationsResponseSchema = Type.Object({
  tasks: Type.Array(GenerationTaskSchema),
  stats: QueueStatsSchema,
});

/** POST /api/generations 响应 */
export const CreateGenerationResponseSchema = Type.Object({
  tasks: Type.Array(GenerationTaskSchema),
});
export type CreateGenerationResponse = Static<
  typeof CreateGenerationResponseSchema
>;

/* ==================== uploads ==================== */

/** GET /api/uploads/policy 查询参数 */
export const PolicyQuerySchema = Type.Object({
  kind: UploadKindSchema,
  name: Type.Optional(Type.String()),
});
export type PolicyQuery = Static<typeof PolicyQuerySchema>;

/** GET /api/uploads/policy 响应（OSS PostObject 直传凭证，5 分钟有效） */
export const PolicyResponseSchema = Type.Object({
  host: Type.String(),
  OSSAccessKeyId: Type.String(),
  policy: Type.String(),
  signature: Type.String(),
  prefix: Type.String(),
  key: Type.String(),
  kind: UploadKindSchema,
  maxMB: Type.Number(),
});
export type PolicyResponse = Static<typeof PolicyResponseSchema>;

/** POST /api/uploads/complete 请求体 */
export const CompleteUploadBodySchema = Type.Object({
  key: Type.String(),
  size: Type.Number(),
  lastModified: Type.Optional(Type.String()),
});
export type CompleteUploadBody = Static<typeof CompleteUploadBodySchema>;

/* ==================== assets ==================== */

/** GET /api/assets 响应 */
export const AssetListResponseSchema = Type.Object({
  objects: Type.Array(AssetObjectSchema),
});
export type AssetListResponse = Static<typeof AssetListResponseSchema>;

/** DELETE /api/assets 请求体 */
export const DeleteAssetBodySchema = Type.Object({
  key: Type.String(),
});
export type DeleteAssetBody = Static<typeof DeleteAssetBodySchema>;

/** POST /api/assets/sign 请求体（批量重签预览/下载 URL） */
export const SignAssetsBodySchema = Type.Object({
  keys: Type.Array(Type.String()),
});
export type SignAssetsBody = Static<typeof SignAssetsBodySchema>;

/** POST /api/assets/sign 响应 */
export const SignAssetsResponseSchema = Type.Object({
  urls: Type.Record(Type.String(), Type.String()),
});
export type SignAssetsResponse = Static<typeof SignAssetsResponseSchema>;

/** POST /api/assets/download-zip 请求体（JSON 形式；也兼容 form-urlencoded） */
export const DownloadZipBodySchema = Type.Object({
  keys: Type.Array(Type.String(), { minItems: 1, maxItems: 50 }),
  name: Type.Optional(Type.String()),
});
export type DownloadZipBody = Static<typeof DownloadZipBodySchema>;

/* ==================== 任务载荷契约（API / Worker / 发件箱共享） ==================== */

/** 视频提交任务：worker 拿到后调 provider.submit */
export interface VideoSubmitJob {
  recordId: number;
}

/** 视频轮询任务：查询远端任务状态 */
export interface VideoPollJob {
  recordId: number;
  pollCount: number;
}

/** 视频转存任务：远端已成功，下载 videoUrl 并转存自有 OSS */
export interface VideoTransferJob {
  recordId: number;
  videoUrl: string;
  /** 样片 ID（Kling poll 的 output.id，随转存终态一并落库 sample_id 列） */
  sampleId?: string;
}

/** 图片执行任务：同步长请求生图（submit + 等结局 + 转存一体） */
export interface ImageRunJob {
  recordId: number;
}

/** 工作流步骤任务 */
export interface WorkflowStepJob {
  runId: number;
  stepKey: string;
}

export type JobPayload =
  | VideoSubmitJob
  | VideoPollJob
  | VideoTransferJob
  | ImageRunJob
  | WorkflowStepJob
  | AgentRunJob
  | AgentProgressJob;

/** 发件箱事件类型 */
export type OutboxEventType =
  | "generation.dispatch"
  | "workflow.start"
  | "agent.run";

/** BullMQ 队列名常量 */
export const QUEUE_NAMES = {
  video: "generation-video",
  image: "generation-image",
  workflow: "workflow",
  outbox: "outbox",
  agent: "agent",
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** 幂等 jobId 构造（同 recordId/步骤的重复投递会被 BullMQ 去重）。
 * 注意：BullMQ v5 禁止自定义 jobId 含冒号，分隔符用 `-` */
export function makeJobId(
  kind: "vsub" | "vpoll" | "vtr" | "img",
  recordId: number
): string;
export function makeJobId(
  kind: "wf",
  runId: number,
  stepKey: string
): string;
export function makeJobId(
  kind: "arun",
  sessionId: number,
  triggerMessageId: number
): string;
export function makeJobId(
  kind: "aprog",
  sessionId: number,
  recordId: number
): string;
export function makeJobId(
  kind: "vsub" | "vpoll" | "vtr" | "img" | "wf" | "arun" | "aprog",
  id: number,
  extra?: string | number
): string {
  if (kind === "wf" || kind === "arun" || kind === "aprog") {
    return `${kind}-${id}-${extra}`;
  }
  return `${kind}-${id}`;
}

/* ==================== 工作流契约 ==================== */

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "canceled";

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "skipped";

/** 工作流运行视图：run 本体 + 各步骤状态 */
export interface WorkflowRunView {
  run: {
    id: number;
    status: WorkflowRunStatus;
    input?: string;
    output?: string;
    error?: string;
    createdAt: number;
    updatedAt: number;
  };
  steps: {
    stepKey: string;
    status: WorkflowStepStatus;
    attempts: number;
    error?: string;
    startedAt?: number;
    finishedAt?: number;
  }[];
}

/** POST 创建 mock 工作流运行的请求体 */
export const CreateMockRunBodySchema = Type.Object({
  input: Type.Optional(Type.String()),
});
export type CreateMockRunBody = Static<typeof CreateMockRunBodySchema>;

const WorkflowRunStatusSchema = Type.Union([
  Type.Literal("queued"),
  Type.Literal("running"),
  Type.Literal("succeeded"),
  Type.Literal("failed"),
  Type.Literal("canceled"),
]);

const WorkflowStepStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("running"),
  Type.Literal("succeeded"),
  Type.Literal("failed"),
  Type.Literal("skipped"),
]);

/** 工作流运行视图 Schema（POST mock/runs 与 GET runs/:id 的响应形状） */
export const WorkflowRunViewSchema = Type.Object({
  run: Type.Object({
    id: Type.Number(),
    status: WorkflowRunStatusSchema,
    input: Type.Optional(Type.String()),
    output: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
    createdAt: Type.Number(),
    updatedAt: Type.Number(),
  }),
  steps: Type.Array(
    Type.Object({
      stepKey: Type.String(),
      status: WorkflowStepStatusSchema,
      attempts: Type.Number(),
      error: Type.Optional(Type.String()),
      startedAt: Type.Optional(Type.Number()),
      finishedAt: Type.Optional(Type.Number()),
    })
  ),
});

/* ==================== 通用成功/健康响应 ==================== */

/** 通用成功响应（DELETE /api/generations/[id]、POST .../retry、logout 等） */
export const OkResponseSchema = Type.Object({
  ok: Type.Literal(true),
});
export type OkResponse = Static<typeof OkResponseSchema>;

/** POST /api/auth/register 成功响应（201） */
export const RegisterResponseSchema = Type.Object({
  id: Type.Number(),
  username: Type.String(),
});
export type RegisterResponse = Static<typeof RegisterResponseSchema>;

const UpDownSchema = Type.Union([Type.Literal("up"), Type.Literal("down")]);

/** GET /api/health 响应（任一依赖 down 时状态码 503，形状不变） */
export const HealthResponseSchema = Type.Object({
  ok: Type.Boolean(),
  db: UpDownSchema,
  redis: UpDownSchema,
  outboxPending: Type.Number(),
});
export type HealthResponse = Static<typeof HealthResponseSchema>;
