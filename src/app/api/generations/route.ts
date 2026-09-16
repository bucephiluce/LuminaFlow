import { NextResponse } from "next/server";
import { getQueue } from "@/lib/queue";
import { DEFAULT_PROVIDER, IMAGE_PROVIDER } from "@/lib/providers/registry";
import { isAssetKey, isOwnAssetKey, signUrl } from "@/lib/oss";
import { getDb } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import type {
  CreationType,
  GenerationParams,
  GenerationsResponse,
  GenMode,
  ImageQuality,
  ImageSize,
  MediaRef,
  MediaType,
} from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const RESOLUTIONS = ["480P", "720P", "1080P"] as const;
const RATIOS = ["adaptive", "16:9", "21:9", "9:16", "1:1", "4:3", "3:4"] as const;
const MODELS = ["wan3.0-video", "wan3.0-video-prime"] as const;
const MODES: GenMode[] = ["text", "frames", "reference"];
// 图片生成（LaoZhang gpt-image 系列）白名单，首个为默认模型；
// 2.5 的 -vip 渠道上游容量不足暂不可用（老张公告），恢复后可调回默认
const IMAGE_MODELS = [
  "gpt-image-2-vip",
  "gpt-image-2.5-web",
  "gpt-image-2.5-flare-vip",
  "gpt-image-2.5-sunburst-vip",
] as const;
const IMAGE_QUALITIES: ImageQuality[] = ["low", "medium", "high"];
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

/** GET /api/generations — 当前用户任务（新→旧，可按对话过滤）+ 队列概览，前端每 4s 轮询 */
export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const convParam = new URL(request.url).searchParams.get("conversationId");
  const conversationId = convParam ? Number(convParam) : undefined;
  const queue = getQueue();
  const tasks = await queue.listTasks(user.id, conversationId);
  // video_path 存 OSS key，响应层现签 6 小时签名 URL 供前端播放/下载；DB 里仍存 key
  // 原始 key 随 videoKey 一并下发（代理下载 /api/assets/download 用；签名逻辑不变，坑 3 不受影响）
  for (const t of tasks) {
    if (t.videoPath && isAssetKey(t.videoPath)) {
      t.videoKey = t.videoPath;
      t.videoPath = signUrl(t.videoPath, 21600);
    }
  }
  const body: GenerationsResponse = {
    tasks,
    stats: queue.stats(),
  };
  return NextResponse.json(body);
}

/** POST /api/generations — 创建 count 个生成任务（body 必带 conversationId） */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
  }

  // 对话归属校验
  const conversationId = Number(body.conversationId);
  if (!Number.isInteger(conversationId) || conversationId <= 0) {
    return NextResponse.json({ error: "缺少 conversationId" }, { status: 400 });
  }
  const [convRows] = await getDb().query(
    "SELECT id FROM conversations WHERE id = ? AND user_id = ?",
    [conversationId, user.id]
  );
  if ((convRows as unknown[]).length === 0) {
    return NextResponse.json({ error: "对话不存在" }, { status: 404 });
  }

  // 创作类型（image 走图片生成分支，其余按视频处理）
  const creationType: CreationType =
    body.creationType === "image" ? "image" : "video";

  // 生成模式（非法值按全能模式处理，其零素材提交等价于文生视频；图片类型恒为 reference）
  const mode: GenMode =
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
    return NextResponse.json(
      { error: "prompt 不能超过 20000 字符" },
      { status: 400 }
    );
  }

  // 素材：link 直接带 URL；其余传自有 OSS 的 key（任务记录存 key，submit 时现签）
  const mediaRefs: MediaRef[] = Array.isArray(body.mediaIds)
    ? (body.mediaIds as MediaRef[])
    : [];
  const media: MediaRef[] = [];
  for (const ref of mediaRefs) {
    if (ref.type === "link") {
      if (typeof ref.url !== "string" || !/^https?:\/\//.test(ref.url)) {
        return NextResponse.json(
          { error: "link 素材必须是公网 http(s) 链接" },
          { status: 400 }
        );
      }
      media.push({ type: "link", url: ref.url });
      continue;
    }
    if (!isOwnAssetKey(ref.key, user.id)) {
      return NextResponse.json(
        { error: `非法的素材 key：${String(ref.key)}` },
        { status: 400 }
      );
    }
    media.push({ type: ref.type, key: ref.key });
  }

  // 模式与素材的互斥校验（视频与 Wan3.0 API 规则一致；图片仅允许 ≤5 张参考图）
  const types = media.map((m) => m.type);
  if (creationType === "image") {
    if (types.some((t) => t !== "reference_image")) {
      return NextResponse.json(
        { error: "图片生成只支持参考图素材" },
        { status: 400 }
      );
    }
    if (media.length > IMAGE_REF_LIMIT) {
      return NextResponse.json(
        { error: `参考图最多 ${IMAGE_REF_LIMIT} 张（当前 ${media.length} 张）` },
        { status: 400 }
      );
    }
  }
  if (creationType === "video" && mode === "text" && media.length > 0) {
    return NextResponse.json(
      { error: "文生视频模式不支持素材" },
      { status: 400 }
    );
  }
  if (creationType === "video" && mode === "frames") {
    if (types.some((t) => !FRAME_TYPES.includes(t))) {
      return NextResponse.json(
        { error: "首尾帧模式只能使用首帧/尾帧图片" },
        { status: 400 }
      );
    }
    if (!types.includes("first_frame")) {
      return NextResponse.json(
        { error: "首尾帧模式必须上传首帧图片" },
        { status: 400 }
      );
    }
  }
  if (creationType === "video" && mode === "reference") {
    if (types.some((t) => !REF_TYPES.includes(t))) {
      return NextResponse.json(
        { error: "全能参考模式只能使用参考图/参考视频/参考音频/文档/网页链接" },
        { status: 400 }
      );
    }
    // 允许零素材提交（等价于文生视频），有素材时校验互斥与数量上限
    // file 与 link 互斥（各最多 1 个），其余类型按上限计数
    if (types.includes("file") && types.includes("link")) {
      return NextResponse.json(
        { error: "文档（file）与网页链接（link）不能同时使用" },
        { status: 400 }
      );
    }
    for (const [t, limit] of Object.entries(REF_LIMITS)) {
      const n = types.filter((x) => x === t).length;
      if (limit !== undefined && n > limit) {
        return NextResponse.json(
          { error: `素材类型 ${t} 最多 ${limit} 个（当前 ${n} 个）` },
          { status: 400 }
        );
      }
    }
  }
  if (!prompt && media.length === 0) {
    return NextResponse.json(
      { error: "prompt 与素材至少填写一项" },
      { status: 400 }
    );
  }

  // 模型与参数白名单（按创作类型分别校验；非法值回落默认）
  const model =
    creationType === "image"
      ? IMAGE_MODELS.includes(body.model as (typeof IMAGE_MODELS)[number])
        ? (body.model as GenerationParams["model"])
        : "gpt-image-2-vip"
      : MODELS.includes(body.model as (typeof MODELS)[number])
        ? (body.model as GenerationParams["model"])
        : "wan3.0-video";
  const imageSize: ImageSize = parseImageSize(body.imageSize) ?? "1536x1024";
  const imageQuality: ImageQuality = IMAGE_QUALITIES.includes(
    body.imageQuality as ImageQuality
  )
    ? (body.imageQuality as ImageQuality)
    : "high";
  const resolution = RESOLUTIONS.includes(
    body.resolution as (typeof RESOLUTIONS)[number]
  )
    ? (body.resolution as GenerationParams["resolution"])
    : "720P";
  const ratio = RATIOS.includes(body.ratio as (typeof RATIOS)[number])
    ? (body.ratio as GenerationParams["ratio"])
    : "adaptive";

  // 时长仅视频有效；图片任务占位 -1（列 NOT NULL，无语义）
  const duration = creationType === "image" ? -1 : Number(body.duration);
  if (
    creationType === "video" &&
    (!Number.isInteger(duration) ||
      duration === 0 ||
      duration < -1 ||
      duration > 30 ||
      duration === 1)
  ) {
    return NextResponse.json(
      { error: "duration 必须是 2-30 的整数，或 -1（智能时长）" },
      { status: 400 }
    );
  }

  const count = Number(body.count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    return NextResponse.json(
      { error: "count 必须是 1-4 的整数" },
      { status: 400 }
    );
  }

  const seed =
    body.seed === undefined || body.seed === null || body.seed === ""
      ? undefined
      : Number(body.seed);
  if (seed !== undefined && !Number.isInteger(seed)) {
    return NextResponse.json({ error: "seed 必须是整数" }, { status: 400 });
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
        : body.audio === undefined
          ? true
          : Boolean(body.audio),
    promptExtend: creationType === "video" && Boolean(body.promptExtend),
    watermark: creationType === "video" && Boolean(body.watermark),
    seed,
    ...(creationType === "image" ? { imageSize, imageQuality } : {}),
  };

  const queue = getQueue();
  const tasks = await queue.createTasks(
    user.id,
    conversationId,
    creationType,
    creationType === "image" ? IMAGE_PROVIDER : DEFAULT_PROVIDER,
    params,
    count
  );
  return NextResponse.json({ tasks }, { status: 201 });
}
