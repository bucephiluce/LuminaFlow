// 生成任务路由：GET/POST /api/generations、DELETE /api/generations/:id、POST /api/generations/:id/retry，
// 移植自旧 src/app/api/generations[/[id]]/route.ts，校验逻辑逐条保留。
// 差异：旧实现 queue.createTasks 直接 INSERT + 入进程内队列；迁移后创建走
// dispatchGenerationTx（同一事务写 generation_records + outbox_events），
// 由发件箱 worker 投递 BullMQ，API 不再直接入队。retry 为新增端点（旧版无）。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  CreateGenerationBodySchema,
  CreateGenerationResponseSchema,
  ErrorResponseSchema,
  GenerationsResponseSchema,
  OkResponseSchema,
  type CreationType,
  type GenerationParams,
  type GenerationsResponse,
  type GenMode,
  type GenerationTask,
  type ImageAspectRatio,
  type ImageBackground,
  type ImageComplexity,
  type ImageOutputFormat,
  type ImageQuality,
  type ImageSize,
  type MediaRef,
  type MediaType,
} from "@luminaflow/contracts";
import {
  dispatchGenerationTx,
  getQueueStats,
  getTaskById,
  imageProviderForModel,
  isAssetKey,
  isOwnAssetKey,
  listTasks,
  removeTask,
  retryTask,
  videoProviderForModel,
} from "@luminaflow/server";
import type { AppDeps } from "../deps";

const RESOLUTIONS = ["480P", "720P", "1080P"] as const;
const RATIOS = ["adaptive", "16:9", "21:9", "9:16", "1:1", "4:3", "3:4"] as const;
const HAPPY_WAN_MODELS = ["happywan", "happywan-prime"] as const;
const MODELS = [
  "happywan-prime",
  "happywan",
  "wan3.0-video-prime",
  "wan3.0-video",
  "kling/kling-v4.5-preview-video-generation",
  "pixverse/pixverse-v7-r2v",
] as const;
const PIXVERSE_RESOLUTIONS = ["480P", "720P", "1080P", "2K"] as const;
const PIXVERSE_RATIOS = [
  "adaptive",
  "16:9",
  "21:9",
  "9:16",
  "1:1",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
] as const;
const MODES: GenMode[] = ["text", "frames", "reference"];
// 图片生成（LaoZhang gpt-image 系列）白名单，首个为默认模型
const IMAGE_MODELS = [
  "gpt-image-2.6-web",
  "gpt-image-2.6-flare-vip",
  "gpt-image-2.6-sunburst-vip",
  "gpt-image-2.5-flare-vip",
  "gpt-image-2.5-sunburst-vip",
  "gpt-image-2.5-web",
  "gpt-image-2-vip",
  "gemini-nano-banana-3",
] as const;
const NANO_IMAGE_SIZES = ["1K", "2K", "4K", "8K"] as const;
const NANO_ASPECT_RATIOS = [
  "1:1", "1:4", "4:1", "1:8", "8:1", "2:3", "3:2",
  "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9",
] as const;
const IMAGE_QUALITIES: ImageQuality[] = ["low", "medium", "high", "xhigh", "max"];
const IMAGE_COMPLEXITIES: ImageComplexity[] = ["low", "medium", "high"];
const VIP_GIF_SIZES = ["816x816", "1024x768", "768x1024"];
/**
 * 图片尺寸校验：auto 或任意 WxH（实测模型接受任意尺寸精确返回），
 * 但须满足官方硬性约束：最大边 ≤3840、宽高都是 16 的倍数、
 * 长边:短边 ≤3:1、总像素 655,360~8,294,400
 */
function parseImageSize(v: unknown): ImageSize | null {
  if (v === "auto") return "auto";
  if (typeof v === "string") {
    const m = /^(\d{3,4})x(\d{3,4})$/.exec(v);
    if (m) {
      const w = Number(m[1]);
      const h = Number(m[2]);
      const long = Math.max(w, h);
      const short = Math.min(w, h);
      const pixels = w * h;
      if (
        long <= 3840 &&
        w % 16 === 0 &&
        h % 16 === 0 &&
        long <= short * 3 &&
        pixels >= 655360 &&
        pixels <= 8294400
      ) {
        return v as ImageSize;
      }
    }
  }
  return null;
}
/** 图生图参考图数量上限 */
const IMAGE_REF_LIMIT = 5;
const FRAME_TYPES: MediaType[] = ["first_frame", "last_frame"];
const REF_TYPES: MediaType[] = [
  "reference_image",
  "reference_video",
  "reference_audio",
  "file",
  "link",
];
/** 全能参考模式各类素材数量上限 */
const REF_LIMITS: Partial<Record<MediaType, number>> = {
  reference_image: 10,
  reference_video: 5,
  reference_audio: 5,
  file: 1,
  link: 1,
};
const HAPPY_WAN_REF_LIMITS: Partial<Record<MediaType, number>> = {
  reference_image: 50,
  reference_video: 10,
  reference_audio: 10,
};
const PIXVERSE_REF_LIMITS: Partial<Record<MediaType, number>> = {
  reference_image: 30,
  reference_video: 5,
  reference_audio: 5,
};

const IdParamsSchema = Type.Object({ id: Type.String() });
const ListQuerySchema = Type.Object({
  conversationId: Type.Optional(Type.String()),
});

export function generationRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { config, db, oss, signUrl, providers } = deps;

  return async (app) => {
    /** GET /api/generations — 当前用户任务（新→旧，可按对话过滤）+ 队列概览，前端每 4s 轮询 */
    app.get(
      "/api/generations",
      {
        schema: {
          querystring: ListQuerySchema,
          response: { 200: GenerationsResponseSchema, "5xx": ErrorResponseSchema },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const convParam = request.query.conversationId;
        const conversationId = convParam ? Number(convParam) : undefined;
        const tasks = await listTasks(db, user.id, conversationId);
        // video_path 存 OSS key，响应层现签 6 小时签名 URL 供前端播放/下载；DB 里仍存 key
        // 原始 key 随 videoKey 一并下发（代理下载 /api/assets/download 用；签名逻辑不变，坑 3 不受影响）
        for (const t of tasks) {
          if (t.videoPath && isAssetKey(t.videoPath)) {
            t.videoKey = t.videoPath;
            t.videoPath = signUrl(t.videoPath, 21600);
          }
          if (t.imagePaths?.length) {
            const keys = t.imagePaths.filter(isAssetKey);
            t.imageKeys = keys;
            t.imagePaths = keys.map((key) => signUrl(key, 21600));
          }
        }
        const body: GenerationsResponse = {
          tasks,
          // 两池上限之和（与旧 queue.stats() 合并展示语义一致；计数改由库统计）
          stats: await getQueueStats(db, {
            videoMax: config.videoProviderMaxInflight,
            imageMax: config.imageProviderMaxInflight,
          }),
        };
        return reply.send(body);
      }
    );

    /** POST /api/generations — 创建 count 个生成任务（body 必带 conversationId） */
    app.post(
      "/api/generations",
      {
        schema: {
          body: CreateGenerationBodySchema,
          response: {
            201: CreateGenerationResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const body = request.body;

        // 对话归属校验
        const conversationId = Number(body.conversationId);
        if (!Number.isInteger(conversationId) || conversationId <= 0) {
          return reply.code(400).send({ error: "缺少 conversationId" });
        }
        const [convRows] = await db.query(
          "SELECT id FROM conversations WHERE id = ? AND user_id = ?",
          [conversationId, user.id]
        );
        if ((convRows as unknown[]).length === 0) {
          return reply.code(404).send({ error: "对话不存在" });
        }

        // 创作类型（image 走图片生成分支，其余按视频处理）
        const creationType: CreationType =
          body.creationType === "image" ? "image" : "video";

        // 模型与参数白名单（按创作类型分别校验；非法模型回落默认）
        const model =
          creationType === "image"
            ? IMAGE_MODELS.includes(body.model as (typeof IMAGE_MODELS)[number])
              ? (body.model as GenerationParams["model"])
              : "gpt-image-2.6-web"
            : MODELS.includes(body.model as (typeof MODELS)[number])
              ? (body.model as GenerationParams["model"])
              : "happywan-prime";
        const isHappyWan = HAPPY_WAN_MODELS.includes(
          model as (typeof HAPPY_WAN_MODELS)[number]
        );
        const isKling = model.startsWith("kling/");
        const isPixVerse = model.startsWith("pixverse/");
        const isNanoBanana = model === "gemini-nano-banana-3";

        // 生成模式（非法值按全能模式处理，其零素材提交等价于文生视频；图片类型恒为 reference）
        let mode: GenMode =
          creationType === "image"
            ? "reference"
            : MODES.includes(body.mode as GenMode)
              ? (body.mode as GenMode)
              : "reference";

        const prompt =
          typeof body.prompt === "string" && body.prompt.trim()
            ? body.prompt.trim()
            : undefined;
        if (prompt && prompt.length > 20000) {
          return reply
            .code(400)
            .send({ error: "prompt 不能超过 20000 字符" });
        }

        // 素材：link 直接带 URL；其余传自有 OSS 的 key（任务记录存 key，submit 时现签）
        const mediaRefs: MediaRef[] = Array.isArray(body.mediaIds)
          ? body.mediaIds
          : [];
        const media: MediaRef[] = [];
        for (const ref of mediaRefs) {
          if (ref.type === "link") {
            if (typeof ref.url !== "string" || !/^https?:\/\//.test(ref.url)) {
              return reply
                .code(400)
                .send({ error: "link 素材必须是公网 http(s) 链接" });
            }
            media.push({ type: "link", url: ref.url });
            continue;
          }
          if (!isOwnAssetKey(ref.key, user.id)) {
            return reply
              .code(400)
              .send({ error: `非法的素材 key：${String(ref.key)}` });
          }
          media.push({ type: ref.type, key: ref.key });
        }

        // 模式与素材的互斥校验（视频与 Wan3.0 API 规则一致；图片仅允许 ≤5 张参考图）
        const types = media.map((m) => m.type);
        // PixVerse V7 为参考生视频：仅支持全能参考，至少 1 个参考素材且 prompt 必填
        if (creationType === "video" && isPixVerse) {
          if (mode !== "reference") {
            return reply.code(400).send({
              error: "PixVerse V7 仅支持全能参考模式（参考生视频），不支持文生/首尾帧模式",
            });
          }
          if (media.length === 0) {
            return reply.code(400).send({
              error: "PixVerse V7 至少上传 1 个参考素材（参考图/参考视频/参考音频）",
            });
          }
          if (!prompt) {
            return reply.code(400).send({ error: "PixVerse V7 必须填写提示词" });
          }
        }
        if (creationType === "image") {
          if (types.some((t) => t !== "reference_image")) {
            return reply
              .code(400)
              .send({ error: "图片生成只支持参考图素材" });
          }
          const imageRefLimit = isNanoBanana ? 14 : IMAGE_REF_LIMIT;
          if (media.length > imageRefLimit) {
            return reply.code(400).send({
              error: `参考图最多 ${imageRefLimit} 张（当前 ${media.length} 张）`,
            });
          }
        }
        if (creationType === "video" && mode === "text" && media.length > 0) {
          return reply.code(400).send({ error: "文生视频模式不支持素材" });
        }
        if (creationType === "video" && mode === "frames") {
          if (types.some((t) => !FRAME_TYPES.includes(t))) {
            return reply
              .code(400)
              .send({ error: "首尾帧模式只能使用首帧/尾帧图片" });
          }
          if (!types.includes("first_frame")) {
            return reply
              .code(400)
              .send({ error: "首尾帧模式必须上传首帧图片" });
          }
          if (
            types.filter((t) => t === "first_frame").length > 1 ||
            types.filter((t) => t === "last_frame").length > 1
          ) {
            return reply.code(400).send({ error: "首帧与尾帧各最多 1 张" });
          }
        }
        if (creationType === "video" && mode === "reference") {
          // Kling 4.5 无全能参考：零素材归一为文生视频，带参考素材直接拒绝
          if (isKling) {
            if (media.length === 0) {
              mode = "text";
            } else {
              return reply.code(400).send({
                error: "Kling 4.5 不支持全能参考模式，请使用文生视频或首尾帧模式（首帧/尾帧）",
              });
            }
          }
          if (types.some((t) => !REF_TYPES.includes(t))) {
            return reply.code(400).send({
              error: "全能参考模式只能使用参考图/参考视频/参考音频/文档/网页链接",
            });
          }
          if ((isHappyWan || isPixVerse) && types.some((t) => t === "file" || t === "link")) {
            return reply.code(400).send({
              error: isPixVerse
                ? "PixVerse V7 只支持参考图/参考视频/参考音频素材"
                : "HappyWan 全能参考模式只支持参考图/参考视频/参考音频",
            });
          }
          // 允许零素材提交（等价于文生视频），有素材时校验互斥与数量上限
          // file 与 link 互斥（各最多 1 个），其余类型按模型上限计数
          if (types.includes("file") && types.includes("link")) {
            return reply
              .code(400)
              .send({ error: "文档（file）与网页链接（link）不能同时使用" });
          }
          const refLimits = isHappyWan
            ? HAPPY_WAN_REF_LIMITS
            : isPixVerse
              ? PIXVERSE_REF_LIMITS
              : REF_LIMITS;
          for (const [t, limit] of Object.entries(refLimits)) {
            const n = types.filter((x) => x === t).length;
            if (limit !== undefined && n > limit) {
              return reply.code(400).send({
                error: `素材类型 ${t} 最多 ${limit} 个（当前 ${n} 个）`,
              });
            }
          }
        }
        if (!prompt && media.length === 0) {
          return reply.code(400).send({
            error:
              mode === "text"
                ? "文生视频模式必须填写提示词"
                : "prompt 与素材至少填写一项",
          });
        }

        // 图片尺寸/质量按模型解析；Nano Banana 3 使用 1K-8K 档位
        let imageSize: ImageSize = isNanoBanana
          ? NANO_IMAGE_SIZES.includes(body.imageSize as (typeof NANO_IMAGE_SIZES)[number])
            ? (body.imageSize as ImageSize)
            : "1K"
          : parseImageSize(body.imageSize) ?? "1536x1024";
        const supportsFiveQualities =
          model === "gpt-image-2.5-flare-vip" ||
          model === "gpt-image-2.5-sunburst-vip";
        const requestedQuality = body.imageQuality as ImageQuality;
        const imageQuality: ImageQuality =
          IMAGE_QUALITIES.includes(requestedQuality) &&
          (supportsFiveQualities || !["xhigh", "max"].includes(requestedQuality))
            ? requestedQuality
            : "high";

        const isImage26 = model.startsWith("gpt-image-2.6-");
        const supportedFormats: ImageOutputFormat[] = isNanoBanana
          ? ["jpeg", "png", "svg"]
          : model === "gpt-image-2.6-web"
            ? ["png", "jpeg", "webp", "gif", "svg"]
            : isImage26
              ? ["png", "gif"]
              : ["png"];
        const imageOutputFormat = (body.imageOutputFormat ??
          (isNanoBanana ? "jpeg" : "png")) as ImageOutputFormat;
        if (creationType === "image" && !supportedFormats.includes(imageOutputFormat)) {
          return reply.code(400).send({
            error: `当前模型不支持 ${imageOutputFormat.toUpperCase()}，可选：${supportedFormats.join("/")}`,
          });
        }
        if (isNanoBanana && imageOutputFormat === "svg") imageSize = "1K";
        const requestedComplexity = body.imageComplexity as ImageComplexity | undefined;
        const complexityOptions = isNanoBanana
          ? (["minimal", "medium", "high"] as const)
          : IMAGE_COMPLEXITIES.filter((value) => value !== "minimal");
        if (
          creationType === "image" &&
          (isImage26 || isNanoBanana) &&
          requestedComplexity !== undefined &&
          !complexityOptions.includes(requestedComplexity as "medium")
        ) {
          return reply.code(400).send({
            error: isNanoBanana
              ? "thinkingLevel 必须是 minimal/medium/high"
              : "complexity 必须是 low/medium/high",
          });
        }
        const imageComplexity = isNanoBanana
          ? (requestedComplexity ?? "medium")
          : isImage26
            ? (requestedComplexity ?? "high")
            : undefined;
        const imageBackground = (body.imageBackground ?? "auto") as ImageBackground;
        const backgroundOptions = isNanoBanana
          ? ["auto", "transparent", "opaque"]
          : ["auto", "transparent"];
        if (creationType === "image" && !backgroundOptions.includes(imageBackground)) {
          return reply.code(400).send({
            error: `background 必须是 ${backgroundOptions.join("/")}`,
          });
        }
        const supportsTransparent =
          isNanoBanana || model.endsWith("-vip") || model === "gpt-image-2.5-web";
        if (
          creationType === "image" &&
          imageBackground === "transparent" &&
          (imageOutputFormat !== "png" || !supportsTransparent)
        ) {
          return reply.code(400).send({ error: "当前模型不支持透明背景，或输出格式不是 PNG" });
        }
        if (
          creationType === "image" &&
          media.length > 0 &&
          model === "gpt-image-2.6-web" &&
          imageOutputFormat === "svg"
        ) {
          return reply.code(400).send({ error: "2.6 Web 的 SVG 仅支持文生图，图生图请改用 GIF/PNG/JPEG/WebP" });
        }

        let imageAspectRatio: ImageAspectRatio | undefined;
        let imageLayerCount: number | undefined;
        if (creationType === "image" && isNanoBanana) {
          imageAspectRatio = imageOutputFormat === "svg"
            ? undefined
            : NANO_ASPECT_RATIOS.includes(
                  body.imageAspectRatio as (typeof NANO_ASPECT_RATIOS)[number]
                )
              ? (body.imageAspectRatio as ImageAspectRatio)
              : "1:1";
          const layers = Number(body.imageLayerCount ?? 0);
          if (layers !== 0 && (!Number.isInteger(layers) || layers < 3 || layers > 6)) {
            return reply.code(400).send({ error: "位图分层数量必须是 3-6 的整数" });
          }
          if (layers > 0 && imageOutputFormat === "svg") {
            return reply.code(400).send({ error: "分层 SVG 与位图分层不能同时使用" });
          }
          imageLayerCount = layers > 0 ? layers : undefined;
        }

        let imageFrameCount: number | undefined;
        let imageFrameDurationMs: number | undefined;
        if (creationType === "image" && imageOutputFormat === "gif") {
          imageFrameCount = Number(body.imageFrameCount ?? 9);
          imageFrameDurationMs = Number(body.imageFrameDurationMs ?? 200);
          const maxFrames =
            model === "gpt-image-2.6-web"
              ? 64
              : String(imageSize) === "816x816"
                ? 12
                : 9;
          if (!Number.isInteger(imageFrameCount) || imageFrameCount < 2 || imageFrameCount > maxFrames) {
            return reply.code(400).send({ error: `GIF 帧数必须是 2-${maxFrames} 的整数` });
          }
          const isWeb = model === "gpt-image-2.6-web";
          if (
            !Number.isInteger(imageFrameDurationMs) ||
            imageFrameDurationMs < 20 ||
            (isWeb && imageFrameDurationMs > 2000)
          ) {
            return reply.code(400).send({
              error: isWeb
                ? "GIF 每帧时长必须是 20-2000ms 的整数"
                : "GIF 每帧时长至少为 20ms，且必须是整数",
            });
          }
          if (model === "gpt-image-2.6-web" && imageSize === "auto") {
            return reply.code(400).send({ error: "2.6 Web 生成 GIF 必须指定尺寸" });
          }
          if (isImage26 && model !== "gpt-image-2.6-web" && !VIP_GIF_SIZES.includes(imageSize)) {
            return reply.code(400).send({
              error: `2.6 VIP 的 GIF 尺寸仅支持 ${VIP_GIF_SIZES.join("/")}`,
            });
          }
        }
        let resolution: GenerationParams["resolution"] = RESOLUTIONS.includes(
          body.resolution as (typeof RESOLUTIONS)[number]
        )
          ? (body.resolution as GenerationParams["resolution"])
          : "720P";
        if (creationType === "video" && isKling) {
          if (
            body.resolution === undefined ||
            body.resolution === null ||
            body.resolution === ""
          ) {
            resolution = "1080P";
          } else if (body.resolution !== "480P" && body.resolution !== "1080P") {
            return reply.code(400).send({
              error: "Kling 4.5 分辨率仅支持 480P（样片）/ 1080P（正片）",
            });
          }
        }
        if (creationType === "video" && isPixVerse) {
          if (
            body.resolution === undefined ||
            body.resolution === null ||
            body.resolution === ""
          ) {
            resolution = "720P";
          } else if (
            PIXVERSE_RESOLUTIONS.includes(
              body.resolution as (typeof PIXVERSE_RESOLUTIONS)[number]
            )
          ) {
            resolution = body.resolution as GenerationParams["resolution"];
          } else {
            return reply.code(400).send({
              error: "PixVerse V7 分辨率仅支持 480P/720P/1080P/2K",
            });
          }
        }
        const ratioPool: readonly string[] = isPixVerse ? PIXVERSE_RATIOS : RATIOS;
        const ratio = ratioPool.includes(body.ratio as string)
          ? (body.ratio as GenerationParams["ratio"])
          : "16:9";
        if (
          creationType === "video" &&
          isPixVerse &&
          ratio === "adaptive" &&
          types.every((t) => t === "reference_audio")
        ) {
          return reply.code(400).send({
            error: "PixVerse V7 纯音频参考不支持自适应比例，请指定具体宽高比",
          });
        }

        // 时长仅视频有效；图片任务占位 -1（列 NOT NULL，无语义）
        // Kling 4.5 仅支持 3-45 整数秒、PixVerse V7 仅支持 3-60 整数秒（均无 -1 智能时长），未指定时默认 5 秒
        const duration =
          creationType === "image"
            ? -1
            : (isKling || isPixVerse) && body.duration === undefined
              ? 5
              : Number(body.duration);
        const maxDuration = isHappyWan || isKling ? 45 : isPixVerse ? 60 : 30;
        if (creationType === "video" && (isKling || isPixVerse)) {
          if (
            !Number.isInteger(duration) ||
            duration < 3 ||
            duration > maxDuration
          ) {
            return reply.code(400).send({
              error: isKling
                ? "Kling 4.5 duration 必须是 3-45 的整数（不支持智能时长）"
                : "PixVerse V7 duration 必须是 3-60 的整数（不支持智能时长）",
            });
          }
        } else if (
          creationType === "video" &&
          (!Number.isInteger(duration) ||
            duration === 0 ||
            duration < -1 ||
            duration > maxDuration ||
            duration === 1)
        ) {
          return reply.code(400).send({
            error: `duration 必须是 2-${maxDuration} 的整数，或 -1（智能时长）`,
          });
        }

        const count = Number(body.count ?? 1);
        if (!Number.isInteger(count) || count < 1 || count > 4) {
          return reply.code(400).send({ error: "count 必须是 1-4 的整数" });
        }

        const seed =
          body.seed === undefined || body.seed === null || body.seed === ""
            ? undefined
            : Number(body.seed);
        if (seed !== undefined && !Number.isInteger(seed)) {
          return reply.code(400).send({ error: "seed 必须是整数" });
        }
        if (seed !== undefined && isPixVerse && (seed < -1 || seed > 2147483647)) {
          return reply.code(400).send({
            error: "PixVerse V7 seed 必须是 -1 到 2147483647 的整数",
          });
        }

        const params: GenerationParams = {
          mode,
          prompt,
          media,
          model,
          resolution,
          ratio,
          duration,
          // 声音/改写/水印仅视频有意义，图片任务恒为关
          audio:
            creationType === "image"
              ? false
              : isKling
                ? true
                : body.audio === undefined
                  ? true
                  : Boolean(body.audio),
          promptExtend:
            creationType === "video" &&
            !isHappyWan &&
            !isKling &&
            !isPixVerse &&
            Boolean(body.promptExtend),
          watermark: creationType === "video" && Boolean(body.watermark),
          seed: isHappyWan || isKling ? undefined : seed,
          ...(creationType === "image"
            ? {
                imageSize,
                imageQuality,
                imageOutputFormat,
                imageComplexity,
                imageFrameCount,
                imageFrameDurationMs,
                imageBackground,
                imageAspectRatio,
                imageLayerCount,
              }
            : {}),
        };

        // provider 名经注册表校验（未注册即配置错误，registry.get 抛错 → 500 脱敏）
        const provider =
          creationType === "image" ? imageProviderForModel(model) : videoProviderForModel(model);
        providers.get(provider);

        // 事务写 generation_records + outbox_events（不再直接入进程内队列）；
        // 派发由发件箱 worker 投递 BullMQ（至少一次，消费端幂等防重）
        const recordIds = await dispatchGenerationTx(db, {
          userId: user.id,
          conversationId,
          creationType,
          provider,
          params,
          count,
        });
        // 响应形状与旧 createTasks 一致：按创建顺序返回任务数组
        const tasks: GenerationTask[] = [];
        for (const id of recordIds) {
          const task = await getTaskById(db, id);
          if (task) tasks.push(task);
        }
        return reply.code(201).send({ tasks });
      }
    );

    /**
     * POST /api/generations/:id/convert-draft — Kling 480P 样片转 1080P 正片。
     * 源样片 ID（sample_id 列存的上游 output.id）作为 input.draft_id 提交，提示词/素材/时长/比例沿用样片；
     * 生成样片与每次转为正片均为独立任务、分别计费（14 天内可多次转正）。
     */
    app.post(
      "/api/generations/:id/convert-draft",
      {
        schema: {
          params: IdParamsSchema,
          response: {
            201: CreateGenerationResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的任务 id" });
        }
        const origin = await getTaskById(db, id);
        if (!origin || origin.userId !== user.id) {
          return reply.code(404).send({ error: "任务不存在" });
        }
        if (origin.creationType !== "video" || !origin.params.model.startsWith("kling/")) {
          return reply.code(400).send({ error: "仅 Kling 样片任务支持转为正片" });
        }
        if (origin.status !== "succeeded") {
          return reply.code(400).send({ error: "样片生成完成后才能转为正片" });
        }
        if (origin.params.resolution !== "480P" || origin.params.draftId || !origin.sampleId) {
          return reply.code(400).send({
            error: "仅 480P 样片可转为 1080P 正片（需样片任务成功且样片 ID 已记录）",
          });
        }
        const rawCount = (request.body as { count?: unknown } | null | undefined)?.count;
        const count = rawCount === undefined ? 1 : Number(rawCount);
        if (!Number.isInteger(count) || count < 1 || count > 4) {
          return reply.code(400).send({ error: "count 必须是 1-4 的整数" });
        }

        const p = origin.params;
        const params: GenerationParams = {
          mode: p.mode,
          prompt: p.prompt,
          media: p.media.map((m) => ({ ...m })),
          model: p.model,
          resolution: "1080P",
          ratio: p.ratio,
          duration: p.duration,
          audio: true,
          draftId: origin.sampleId,
          promptExtend: false,
          watermark: p.watermark,
        };
        const provider = videoProviderForModel(params.model);
        providers.get(provider);
        const recordIds = await dispatchGenerationTx(db, {
          userId: user.id,
          conversationId: origin.conversationId,
          agentSessionId: origin.agentSessionId ?? undefined,
          creationType: "video",
          provider,
          params,
          count,
        });
        const tasks: GenerationTask[] = [];
        for (const rid of recordIds) {
          const task = await getTaskById(db, rid);
          if (task) tasks.push(task);
        }
        return reply.code(201).send({ tasks });
      }
    );

    /** DELETE /api/generations/:id — 删除任务（限本人、限终态含 submit_unknown）及产物 OSS 对象；生成中（queued/running）拒绝 */
    app.delete(
      "/api/generations/:id",
      {
        schema: {
          params: IdParamsSchema,
          response: {
            200: OkResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await removeTask(db, oss, {
          id: request.params.id,
          userId: request.currentUser!.id,
        });
        if (result === "not_found") {
          return reply.code(404).send({ error: "任务不存在" });
        }
        if (result === "active") {
          return reply.code(400).send({ error: "生成中，完成后才能删除" });
        }
        return reply.send({ ok: true as const });
      }
    );

    /**
     * POST /api/generations/:id/retry — 重试失败任务（新增端点，旧版无）。
     * 仅 failed/submit_unknown 可重试：置 queued + 新发件箱事件（条件 UPDATE 防并发重试）。
     * 注意：人工重试会重新计费——submit_unknown 需人工核实远端未受理后才应重试
     * （若远端实际已受理，重试会产生重复计费）。
     */
    app.post(
      "/api/generations/:id/retry",
      {
        schema: {
          params: IdParamsSchema,
          response: {
            200: OkResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const result = await retryTask(db, {
          id: request.params.id,
          userId: request.currentUser!.id,
        });
        if (result === "not_found") {
          return reply.code(404).send({ error: "任务不存在" });
        }
        if (result === "not_retryable") {
          return reply.code(400).send({ error: "任务当前状态不可重试" });
        }
        return reply.send({ ok: true as const });
      }
    );
  };
}
