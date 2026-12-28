"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  AssetObject,
  Conversation,
  GenerationTask,
  GenerationsResponse,
  GenMode,
  MediaRef,
  MediaType,
  QueueStats,
  UploadKind,
} from "@/lib/types";
import { extractPromptText } from "@/lib/promptText";
import { CREATION_TYPES, IMAGE_MODELS, MODELS, modelLabelOf } from "@/lib/models";
import type { AgentSession, AgentSkill } from "@/lib/agentTypes";
import AgentPanel from "@/components/agent/AgentPanel";
import AgentComposer, {
  type AgentSendInput,
} from "@/components/agent/AgentComposer";
import type { AgentPrefs } from "@/components/agent/PreferencePanel";
import LazyVideo from "@/components/LazyVideo";
import {
  composerStore,
  draftStore,
  projectDraft,
  type ChipKind,
  type ComposerChip,
  type ComposerSnapshot,
} from "@/lib/composerStore";
import {
  labelOfChips,
  makePill,
  rebuildEditor,
  updatePillContent,
} from "@/lib/promptPills";
import { PillPreview, ResignImg } from "@/components/PillPreview";
import {
  charAnchorRect,
  useAnchoredPopupPos,
  type PopupAnchorRect,
} from "@/lib/useAnchoredPopupPos";
import {
  ArrowUpIcon,
  AudioIcon,
  BotIcon,
  CloseIcon,
  CollapseIcon,
  DocIcon,
  ExpandIcon,
  FilmIcon,
  FolderIcon,
  ImageIcon,
  InfoIcon,
  LinkIcon,
  PaperclipIcon,
  PlusIcon,
  SettingsIcon,
  SparkIcon,
  UploadIcon,
  VideoIcon,
  WarningIcon,
} from "@/components/icons";

const RESOLUTIONS = ["480P", "720P", "1080P"] as const;
const RATIOS: { value: string; label: string }[] = [
  { value: "adaptive", label: "自动" },
  { value: "16:9", label: "16:9" },
  { value: "21:9", label: "21:9" },
  { value: "4:3", label: "4:3" },
  { value: "1:1", label: "1:1" },
  { value: "3:4", label: "3:4" },
  { value: "9:16", label: "9:16" },
];
const IMAGE_QUALITIES = ["low", "medium", "high", "xhigh", "max"] as const;
const IMAGE_COMPLEXITIES = ["low", "medium", "high"] as const;
const IMAGE_FORMAT_LABELS = { png: "PNG", jpeg: "JPEG", webp: "WebP", gif: "GIF", svg: "SVG" } as const;
const VIP_GIF_SIZES = ["816x816", "1024x768", "768x1024"] as const;
const supportsFiveImageQualities = (model: string) =>
  model === "gpt-image-2.5-flare-vip" || model === "gpt-image-2.5-sunburst-vip";
const isImage26 = (model: string) => model.startsWith("gpt-image-2.6-");
const isNanoBanana = (model: string) => model === "gemini-nano-banana-3";
const NANO_IMAGE_SIZES = ["1K", "2K", "4K", "8K"] as const;
const NANO_ASPECT_RATIOS = [
  "1:1", "1:4", "4:1", "1:8", "8:1", "2:3", "3:2",
  "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9",
] as const;
const NANO_THINKING_LEVELS = ["minimal", "medium", "high"] as const;
const supportsTransparentImage = (model: string) =>
  isNanoBanana(model) || model.endsWith("-vip") || model === "gpt-image-2.5-web";
const imageFormatsOf = (model: string): (keyof typeof IMAGE_FORMAT_LABELS)[] =>
  isNanoBanana(model)
    ? ["jpeg", "png", "svg"]
    : model === "gpt-image-2.6-web"
    ? ["png", "jpeg", "webp", "gif", "svg"]
    : isImage26(model)
      ? ["png", "gif"]
      : ["png"];
// 图片生成分辨率表（10 比例 × 3 档；gpt-image 系列实测接受任意 WxH，不限文档列表）
const IMAGE_RESOLUTION_ROWS: { ratio: string; tiers: [string, string, string] }[] = [
  { ratio: "1:1", tiers: ["1024×1024", "2048×2048", "2880×2880"] },
  { ratio: "16:9", tiers: ["1376×768", "2048×1152", "3840×2160"] },
  { ratio: "9:16", tiers: ["768×1376", "1152×2048", "2160×3840"] },
  { ratio: "4:3", tiers: ["1200×896", "2400×1792", "3200×2400"] },
  { ratio: "3:4", tiers: ["896×1200", "1792×2400", "2400×3200"] },
  { ratio: "21:9", tiers: ["1584×672", "3168×1344", "3584×1536"] },
  { ratio: "3:2", tiers: ["1536×1024", "2496×1664", "3456×2304"] },
  { ratio: "2:3", tiers: ["1024×1536", "1664×2496", "2304×3456"] },
  { ratio: "5:4", tiers: ["1152×896", "2304×1792", "3200×2560"] },
  { ratio: "4:5", tiers: ["896×1152", "1792×2304", "2560×3200"] },
];
const RES_TIER_LABELS = ["1K", "2K", "4K"] as const;
/** 图片尺寸（WxH）→ 比例（RatioIcon/卡片占位比例用；先查常用映射再查 30 档表，auto/未知用虚线框） */
function ratioOfImageSize(size: string): string {
  const known = (
    {
      "1024x1024": "1:1",
      "2048x2048": "1:1",
      "1536x1024": "3:2",
      "1024x1536": "2:3",
      "2048x1152": "16:9",
      "3840x2160": "16:9",
      "1152x2048": "9:16",
      "2160x3840": "9:16",
    } as Record<string, string>
  )[size];
  if (known) return known;
  const dim = size.replace("x", "×"); // 分辨率表用 × 记尺寸
  for (const r of IMAGE_RESOLUTION_ROWS) {
    if ((r.tiers as readonly string[]).includes(dim)) return r.ratio;
  }
  return "adaptive";
}
// 全能模式零素材提交即等价文生视频，故不再单列「文生视频」选项
const MODES: { value: GenMode; label: string }[] = [
  { value: "reference", label: "全能模式" },
  { value: "frames", label: "首尾帧" },
];
// Kling 4.5 不支持全能参考：单列文生视频（frames 仅传首帧即首帧生视频）
const KLING_MODES: { value: GenMode; label: string }[] = [
  { value: "text", label: "文生视频" },
  { value: "frames", label: "首尾帧" },
];
const KLING_RESOLUTIONS = ["480P", "1080P"] as const;
// PixVerse V7 为参考生视频：仅全能参考模式（至少 1 个参考素材 + prompt），支持 2K 与 3:2/2:3
const PIXVERSE_MODES: { value: GenMode; label: string }[] = [
  { value: "reference", label: "全能模式" },
];
const PIXVERSE_RESOLUTIONS = ["480P", "720P", "1080P", "2K"] as const;
const PIXVERSE_RATIOS: { value: string; label: string }[] = [
  ...RATIOS,
  { value: "3:2", label: "3:2" },
  { value: "2:3", label: "2:3" },
];

/** 素材编号前缀（与 API 引用规则一致；实现已抽至 @/lib/promptPills，Agent composer 共用） */
const ACCEPT: Record<UploadKind, string> = {
  image: ".jpg,.jpeg,.png,.bmp,.webp",
  audio: ".wav,.mp3",
  video: ".mp4,.mov",
  doc: ".docx,.doc,.xlsx,.xls,.pptx,.ppt,.pdf,.txt,.key,.pages,.numbers,.md",
};
/** 各类型大小上限（与 API 服务 uploads 规则的 RULES 一致，前端预检用；policy 的 content-length-range 是硬兜底） */
const MAX_MB: Record<UploadKind, number> = {
  image: 20,
  audio: 15,
  video: 100,
  doc: 100,
};

const STATUS_TEXT: Record<GenerationTask["status"], string> = {
  queued: "排队中",
  running: "生成中",
  succeeded: "成功",
  failed: "失败",
  submit_unknown: "结果未知",
};

/** 生成耗时格式化：42s / 5min19s / 1h2min3s */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${m}min${s}s`;
  return `${m}min${s}s`;
}
const MODE_LABEL: Record<GenMode, string> = {
  text: "文生视频",
  frames: "首尾帧",
  reference: "全能模式",
};

/** 全站胶囊按钮统一配色：hairline 描边，hover 转流光紫 */
const pillCls =
  "inline-flex items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 py-1.5 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent";

/** composer 中的一枚素材芯片（定义在 composerStore，供快照复用） */
type Chip = ComposerChip;

type Pop =
  | "creationType"
  | "model"
  | "mode"
  | "format"
  | "at"
  | "uploadMedia"
  | "uploadFile"
  | "duration"
  | "settings"
  | "link"
  | "slotFirst"
  | "slotLast"
  | null;

/** 资产选择器的目标 */
interface PickerState {
  kinds: UploadKind[];
  target: "reference" | "first" | "last";
}

function linkDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** 宽高比小矩形线框图标（自动档用虚线框） */
function RatioIcon({ ratio }: { ratio: string }) {
  const dims: Record<string, [number, number, boolean]> = {
    adaptive: [18, 11, true],
    "16:9": [18, 10, false],
    "21:9": [20, 8.5, false],
    "4:3": [14, 10.5, false],
    "1:1": [12, 12, false],
    "3:4": [10.5, 14, false],
    "9:16": [10, 18, false],
    "3:2": [15, 10, false],
    "2:3": [10, 15, false],
  };
  const [w, h, dashed] = dims[ratio] ?? [18, 11, true];
  return (
    <span
      className={`inline-block rounded-[2px] border border-current ${
        dashed ? "border-dashed" : ""
      }`}
      style={{ width: w, height: h }}
    />
  );
}

/** 单紫色渐变虚线分隔（参数模块之间用） */
function GradientDash() {
  return (
    <div
      className="mb-4 h-px w-full"
      style={{
        background: "linear-gradient(to right, #d9d2fb, #b7a7f7)",
        WebkitMaskImage:
          "repeating-linear-gradient(to right, black 0 6px, transparent 6px 11px)",
        maskImage:
          "repeating-linear-gradient(to right, black 0 6px, transparent 6px 11px)",
      }}
    />
  );
}

function StatusBadge({ status }: { status: GenerationTask["status"] }) {
  const color =
    status === "succeeded"
      ? "bg-success-soft text-success"
      : status === "failed" || status === "submit_unknown"
        ? "bg-danger-soft text-danger"
        : "bg-accent-soft text-accent";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${color}`}
    >
      {(status === "queued" || status === "running") && (
        <span className="h-2 w-2 animate-ping rounded-full bg-accent" />
      )}
      {STATUS_TEXT[status]}
    </span>
  );
}

/** 对话封面：视频路径用 <video> 抓首帧；无封面/加载失败显示默认可爱图 */
function CoverThumb({ url }: { url: string | null }) {
  const [err, setErr] = useState(false);
  if (!url || err) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src="/default-cover.svg"
        alt=""
        className="h-full w-full object-cover"
      />
    );
  }
  if (/\.mp4(\?|$)/i.test(url)) {
    return (
      <LazyVideo
        src={url}
        muted
        playsInline
        className="h-full w-full object-cover"
        onError={() => setErr(true)}
      />
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt=""
      loading="lazy"
      className="h-full w-full object-cover"
      onError={() => setErr(true)}
    />
  );
}

/** 卡片上素材缩略图行：签名 URL 由 Home 层批量重签后经 props 透传（图标样式与创作区芯片一致） */
function MediaThumbs({
  media,
  urls,
}: {
  media: MediaRef[];
  urls: Record<string, string>;
}) {
  if (media.length === 0) return null;
  return (
    <div className="mb-1.5 flex flex-wrap gap-1.5">
      {media.map((m, i) => {
        const isImage =
          m.type === "first_frame" ||
          m.type === "last_frame" ||
          m.type === "reference_image";
        // 非图片素材按类型渲染线性图标
        const ThumbIcon =
          m.type === "reference_video"
            ? VideoIcon
            : m.type === "reference_audio"
              ? AudioIcon
              : m.type === "file"
                ? DocIcon
                : m.type === "link"
                  ? LinkIcon
                  : ImageIcon;
        return (
          <span
            key={m.key ?? m.url ?? i}
            className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-md border border-hairline bg-paper text-sm"
            title={m.key ?? m.url}
          >
            {isImage && m.key && urls[m.key] ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={urls[m.key]}
                alt=""
                loading="lazy"
                className="h-full w-full object-cover"
              />
            ) : (
              <ThumbIcon width={16} height={16} className="text-faint" />
            )}
          </span>
        );
      })}
    </div>
  );
}

/** prompt 文本渲染：引用标记显示为流光紫药丸样式小标签（纯文本，无悬停预览） */
function PromptText({ text }: { text?: string }) {
  if (!text) return <span className="text-faint">（无提示词）</span>;
  const parts: React.ReactNode[] = [];
  const re = /(图\d+|视频\d+|音频\d+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(
      <span
        key={m.index}
        className="mx-0.5 rounded bg-accent-soft px-1 py-0.5 text-[0.85em] font-medium text-accent"
      >
        {m[0]}
      </span>
    );
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

/** 生成记录的 meta 信息行（卡片 ⓘ 浮层与详情弹窗共用） */
function buildInfoRows(task: GenerationTask): [string, string][] {
  const p = task.params;
  const fmtTime = (ts: number) =>
    new Date(ts).toLocaleString("zh-CN", { hour12: false });
  if (task.creationType === "image") {
    return [
      ["模型", modelLabelOf(p.model)],
      ["尺寸", p.imageSize === "auto" ? "自动" : (p.imageSize ?? "-")],
      ...(isNanoBanana(p.model) ? [] : [["质量", p.imageQuality ?? "-"] as [string, string]]),
      ["格式", (p.imageOutputFormat ?? "png").toUpperCase()],
      ...(p.imageAspectRatio ? [["比例", p.imageAspectRatio] as [string, string]] : []),
      ...(p.imageComplexity ? [[isNanoBanana(p.model) ? "思考级别" : "规划力度", p.imageComplexity] as [string, string]] : []),
      ...(p.imageLayerCount ? [["位图分层", `${p.imageLayerCount} 层`] as [string, string]] : []),
      ...(p.imageBackground === "transparent" ? [["背景", "透明"] as [string, string]] : []),
      ...(p.imageFrameCount ? [["GIF 帧数", String(p.imageFrameCount)] as [string, string]] : []),
      ...(p.imageFrameDurationMs ? [["每帧时长", `${p.imageFrameDurationMs}ms`] as [string, string]] : []),
      ["创建时间", fmtTime(task.createdAt)],
      ["完成时间", fmtTime(task.updatedAt)],
      ...(task.error ? [["错误", task.error] as [string, string]] : []),
    ];
  }
  return [
    ["模型", modelLabelOf(p.model)],
    ["模式", MODE_LABEL[p.mode]],
    ["比例", RATIOS.find((r) => r.value === p.ratio)?.label ?? p.ratio],
    [
      "分辨率",
      p.draftId
        ? `${p.resolution}（样片转正）`
        : p.model.startsWith("kling/") && p.resolution === "480P"
          ? "480P（样片）"
          : p.resolution,
    ],
    ["时长", p.duration === -1 ? "智能时长" : `${p.duration}s`],
    ["声音", p.audio ? "含音轨" : "无音轨"],
    ...(p.seed !== undefined ? [["Seed", String(p.seed)] as [string, string]] : []),
    ["创建时间", fmtTime(task.createdAt)],
    ["完成时间", fmtTime(task.updatedAt)],
    ...(task.error ? [["错误", task.error] as [string, string]] : []),
  ];
}

/** 下载产物：<a> 点击直连 OSS 预签名 URL（带 disposition=attachment，OSS 以附件响应弹保存框；
 *  链接导航不走 CORS，bucket 无需配 CORS）——文件流量不过服务器，对齐对象存储最佳实践 */
function downloadAsset(key: string, filename: string) {
  const a = document.createElement("a");
  a.href = `/api/assets/sign?key=${encodeURIComponent(key)}&download=1&name=${encodeURIComponent(filename)}`;
  a.click();
}

function TaskCard({
  task,
  signMap,
  onDelete,
  onReEdit,
  onRetry,
  onConvertDraft,
  onPlay,
}: {
  task: GenerationTask;
  signMap: Record<string, string>; // 素材 key → 签名预览 URL（Home 层批量重签）
  onDelete: (id: string) => void;
  onReEdit: (task: GenerationTask) => void;
  onRetry: (id: string) => void;
  onConvertDraft: (task: GenerationTask) => void;
  onPlay: (task: GenerationTask) => void;
}) {
  const p = task.params;
  const isImageTask = task.creationType === "image";
  const canConvertDraft =
    task.status === "succeeded" &&
    p.model.startsWith("kling/") &&
    p.resolution === "480P" &&
    !p.draftId &&
    !!task.sampleId;
  const [infoPos, setInfoPos] = useState<{ left: number; bottom: number } | null>(
    null
  );
  const ratioClass = isImageTask
    ? {
        "1:1": "aspect-square",
        "3:2": "aspect-[3/2]",
        "2:3": "aspect-[2/3]",
        "16:9": "aspect-video",
        "9:16": "aspect-[9/16]",
      }[p.imageAspectRatio ?? ratioOfImageSize(p.imageSize ?? "auto")]
    : {
        "16:9": "aspect-video",
        "9:16": "aspect-[9/16]",
        "1:1": "aspect-square",
        "4:3": "aspect-[4/3]",
        "3:4": "aspect-[3/4]",
        "3:2": "aspect-[3/2]",
        "2:3": "aspect-[2/3]",
      }[p.ratio as string];
  const aspectClass = ratioClass ?? "aspect-video";
  const imagePaths = task.imagePaths?.length
    ? task.imagePaths
    : task.videoPath
      ? [task.videoPath]
      : [];

  const infoRows = buildInfoRows(task);

  return (
    <div className="group flex flex-col overflow-hidden rounded-2xl border border-hairline bg-surface shadow-sm transition hover:shadow-md">
      {/* 上部：左素材缩略图行 + 右 prompt（最多 2 行截断） */}
      <div className="flex gap-2.5 p-3 pb-0">
        {p.media.length > 0 && (
          <div className="shrink-0">
            <MediaThumbs media={p.media} urls={signMap} />
          </div>
        )}
        <p
          className="line-clamp-2 flex-1 whitespace-pre-wrap break-words text-sm leading-6 text-ink"
          title={p.prompt}
        >
          <PromptText text={p.prompt} />
        </p>
      </div>
      {/* meta 行：模型 · 参数 · 详细信息（图片显示尺寸/质量，视频显示时长/比例/分辨率） */}
      <div className="flex items-center gap-1 px-3 py-1.5 text-xs text-faint">
        <span>{modelLabelOf(p.model)}</span>
        {isImageTask ? (
          <>
            <span className="text-faint/60">·</span>
            <span>{p.imageSize === "auto" ? "自动尺寸" : p.imageSize}</span>
            <span className="text-faint/60">·</span>
            <span>
              {isNanoBanana(p.model) ? `思考 ${p.imageComplexity}` : `质量 ${p.imageQuality}`}
            </span>
            <span className="text-faint/60">·</span>
            <span>{(p.imageOutputFormat ?? "png").toUpperCase()}</span>
            {p.imageLayerCount ? <span>· {p.imageLayerCount} 层</span> : null}
          </>
        ) : (
          <>
            <span className="text-faint/60">·</span>
            <span>{p.duration === -1 ? "智能时长" : `${p.duration}s`}</span>
            <span className="text-faint/60">·</span>
            <span>{RATIOS.find((r) => r.value === p.ratio)?.label ?? p.ratio}</span>
            <span className="text-faint/60">·</span>
            <span>{p.resolution}</span>
          </>
        )}
        <button
          onMouseEnter={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setInfoPos({
              left: Math.max(8, Math.min(r.left, window.innerWidth - 280)),
              bottom: window.innerHeight - r.top + 6,
            });
          }}
          onMouseLeave={() => setInfoPos(null)}
          className="ml-auto flex items-center gap-1 rounded-full px-1.5 py-0.5 transition hover:bg-accent-soft hover:text-accent"
        >
          详细信息
          <InfoIcon width={12} height={12} />
        </button>
        {infoPos &&
          createPortal(
            <div
              style={{
                position: "fixed",
                left: infoPos.left,
                bottom: infoPos.bottom,
                zIndex: 100,
              }}
              className="pointer-events-none w-64 rounded-2xl border border-hairline bg-surface p-3 shadow-xl"
            >
              {infoRows.map(([k, v]) => (
                <div key={k} className="flex gap-2 py-0.5 text-xs">
                  <span className="w-16 shrink-0 text-faint">{k}</span>
                  <span className="break-all text-muted">{v}</span>
                </div>
              ))}
            </div>,
            document.body
          )}
      </div>

      {/* 下部：生成结果区（成功产物可点击打开详情弹窗） */}
      <div
        className={`relative w-full ${aspectClass} max-h-72 bg-paper flex items-center justify-center ${
          task.status === "succeeded" && task.videoPath
            ? "cursor-pointer"
            : ""
        }`}
        onClick={() => {
          if (task.status === "succeeded" && task.videoPath) onPlay(task);
        }}
        title={
          task.status === "succeeded" && task.videoPath
            ? "点击查看详情"
            : undefined
        }
      >
        {task.status === "succeeded" && task.videoPath ? (
          isImageTask ? (
            <div className={`grid h-full w-full ${imagePaths.length > 1 ? "grid-cols-2" : ""}`}>
              {imagePaths.map((url, index) => (
                <div key={url} className="relative min-h-0 overflow-hidden bg-black">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={url}
                    alt={`产物 ${index + 1}`}
                    loading="lazy"
                    className="h-full w-full object-contain"
                  />
                  {imagePaths.length > 1 && (
                    <span className="absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 font-mono text-[10px] text-white">
                      {index + 1}/{imagePaths.length}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <LazyVideo
              src={task.videoPath}
              controls
              className="h-full w-full object-contain bg-black"
            />
          )
        ) : task.status === "failed" || task.status === "submit_unknown" ? (
          <div className="flex flex-col items-center gap-2 p-4 text-center">
            <WarningIcon width={24} height={24} className="text-danger" />
            <span className="text-sm text-danger break-all">
              {task.error ?? "生成失败"}
            </span>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-faint border-t-accent" />
            <span className="text-sm text-muted">
              {STATUS_TEXT[task.status]}…
            </span>
          </div>
        )}
      </div>

      {/* 底部操作行：左 重新编辑 / 右 下载+删除 */}
      <div className="flex items-center justify-between px-3 py-2">
        {(task.status === "succeeded" ||
          task.status === "failed" ||
          task.status === "submit_unknown") && (
          <button
            onClick={() => onReEdit(task)}
            className={`${pillCls} text-xs`}
          >
            重新编辑
          </button>
        )}
        {/* 失败/结果未知可人工重试（会重新发起一次计费请求，后端置 queued 重新派发） */}
        {(task.status === "failed" || task.status === "submit_unknown") && (
          <button
            onClick={() => onRetry(task.id)}
            title="重新提交该任务（会重新计费）"
            className={`${pillCls} text-xs`}
          >
            重试
          </button>
        )}
        <StatusBadge status={task.status} />
        {task.status === "succeeded" && (
          <span
            className="font-mono text-xs text-faint"
            title={`开始于 ${new Date(task.createdAt).toLocaleString()}`}
          >
            耗时 {formatElapsed(task.updatedAt - task.createdAt)}
          </span>
        )}
        <div className="flex flex-wrap gap-2">
          {canConvertDraft && (
            <button
              onClick={() => onConvertDraft(task)}
              title={`转为 1080P 正片（沿用样片提示词/素材/时长/比例，按 ${p.duration} 秒 × 1.5 元/秒 计费）`}
              className={`${pillCls} whitespace-nowrap text-xs`}
            >
              转为正片
            </button>
          )}
          {task.status === "succeeded" && task.videoKey && (
            <button
              onClick={() =>
                downloadAsset(
                  task.videoKey!,
                  `${task.id}.${isImageTask ? (task.videoKey!.split(".").pop() ?? "png") : "mp4"}`
                )
              }
              title={isImageTask ? "下载图片" : "下载视频"}
              className={`${pillCls} text-xs`}
            >
              下载
            </button>
          )}
          {/* 生成中（queued/running）禁止删除，终态才可删（后端同样兜底） */}
          {task.status === "queued" || task.status === "running" ? (
            <span
              title="生成中，完成后才能删除"
              className="inline-flex cursor-not-allowed items-center gap-1 rounded-full bg-danger-soft px-2.5 py-1.5 text-xs text-danger opacity-40"
            >
              删除
            </span>
          ) : (
            <button
              onClick={() => onDelete(task.id)}
              title="删除任务"
              className="inline-flex items-center gap-1 rounded-full bg-danger-soft px-2.5 py-1.5 text-xs text-danger transition hover:bg-danger hover:text-white"
            >
              删除
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 素材芯片缩略内容 */
function ChipThumb({ chip }: { chip: Chip }) {
  if (chip.status === "uploading") {
    const pct = chip.progress ?? 0;
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1">
        <span className="font-mono text-[10px] leading-none text-muted">
          {pct}%
        </span>
        <div className="h-0.5 w-9 overflow-hidden rounded-full bg-faint/30">
          <div
            className="h-full rounded-full bg-accent transition-[width]"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
    );
  }
  if (chip.status === "error") {
    // 悬停显示失败原因
    return (
      <span title={chip.error}>
        <WarningIcon width={20} height={20} className="text-danger" />
      </span>
    );
  }
  if (chip.kind === "image" && chip.record) {
    return (
      <ResignImg
        assetKey={chip.record.key}
        url={chip.record.url} // 签名预览 URL（1h）
        alt={chip.record.name}
        className="h-full w-full object-cover"
      />
    );
  }
  // 链接用 LinkIcon，其余按素材类型取对应线性图标
  const KindIcon =
    chip.kind === "link"
      ? LinkIcon
      : (
          {
            image: ImageIcon,
            video: VideoIcon,
            audio: AudioIcon,
            doc: DocIcon,
          } as const
        )[chip.kind];
  return <KindIcon width={20} height={20} className="text-faint" />;
}

let chipSeq = 0;

/** 自绘时长滑块（Wan3.0 2-30s，HappyWan 2-45s，Kling 4.5 3-45s，PixVerse 3-60s） */
function DurationSlider({
  value,
  min = 2,
  max,
  disabled,
  onChange,
}: {
  value: number;
  min?: number;
  max: number;
  disabled: boolean;
  onChange: (v: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const MIN = min;
  const MAX = max;

  const setFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onChange(Math.round(MIN + ratio * (MAX - MIN)));
  };

  const pct = ((value - MIN) / (MAX - MIN)) * 100;

  return (
    <div className={disabled ? "opacity-30" : ""}>
      {/* 轨道 */}
      <div
        ref={trackRef}
        className="relative h-2 w-64 cursor-pointer rounded-full bg-hairline"
        onPointerDown={(e) => {
          if (disabled) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (disabled || e.buttons !== 1) return;
          setFromClientX(e.clientX);
        }}
      >
        <div
          className="absolute left-0 top-0 h-full rounded-full bg-gradient-to-r from-accent/50 to-accent"
          style={{ width: `${pct}%` }}
        />
        <div
          className="absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface bg-accent shadow"
          style={{ left: `${pct}%` }}
        />
      </div>
      {/* 刻度（可点击设定秒数；0 低于有效范围 2，置灰不可选） */}
      <div className="relative mt-1.5 h-4 w-64 text-[10px]">
        {Array.from({ length: MAX / 5 + 1 }, (_, i) => i * 5).map((t) => {
          const tickDisabled = disabled || t < MIN;
          return (
            <button
              key={t}
              type="button"
              disabled={tickDisabled}
              onClick={() => onChange(Math.max(MIN, t))}
              className={`absolute -translate-x-1/2 rounded px-0.5 transition ${
                tickDisabled
                  ? "cursor-not-allowed text-faint/40"
                  : Math.abs(value - t) < 1
                    ? "cursor-pointer font-semibold text-accent"
                    : "cursor-pointer text-faint hover:text-accent"
              }`}
              style={{ left: `${(t / MAX) * 100}%` }}
            >
              {t}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default function Home() {
  const [tasks, setTasks] = useState<GenerationTask[]>([]);
  const [stats, setStats] = useState<QueueStats>({
    running: 0,
    queued: 0,
    maxConcurrency: 10,
  });

  // composer 状态（useState 初始化时从模块级快照恢复，客户端路由切换不丢）
  const snap = composerStore.snapshot;
  const [mode, setMode] = useState<GenMode>(snap?.mode ?? "reference");
  const [prompt, setPrompt] = useState(snap?.prompt ?? "");
  const [creationType, setCreationType] = useState<string>(
    snap?.creationType ?? "video"
  );
  const [model, setModel] = useState<string>(snap?.model ?? "happywan-prime");
  const [resolution, setResolution] = useState<string>(
    snap?.resolution ?? "720P"
  );
  const [ratio, setRatio] = useState<string>(snap?.ratio ?? "16:9");
  const [duration, setDuration] = useState(snap?.duration ?? 5);
  const [smartDuration, setSmartDuration] = useState(
    snap?.smartDuration ?? false
  );
  const [count, setCount] = useState(snap?.count ?? 1);
  const [audio, setAudio] = useState(snap?.audio ?? true); // 声音默认开启
  const [seed, setSeed] = useState(snap?.seed ?? "");
  const [promptExtend, setPromptExtend] = useState(
    snap?.promptExtend ?? false
  ); // 智能改写默认关闭
  const [watermark, setWatermark] = useState(snap?.watermark ?? false);
  // 图片生成参数（creationType=image 用）
  const [imageSize, setImageSize] = useState<string>(
    snap?.imageSize ?? "1536x1024"
  );
  const [imageQuality, setImageQuality] = useState<string>(
    snap?.imageQuality ?? "high"
  );
  const [imageOutputFormat, setImageOutputFormat] = useState<string>(
    snap?.imageOutputFormat ?? "png"
  );
  const [imageComplexity, setImageComplexity] = useState<string>(
    snap?.imageComplexity ?? "high"
  );
  const [imageFrameCount, setImageFrameCount] = useState(
    snap?.imageFrameCount ?? 9
  );
  const [imageFrameDurationMs, setImageFrameDurationMs] = useState(
    snap?.imageFrameDurationMs ?? 200
  );
  const [imageBackground, setImageBackground] = useState<string>(
    snap?.imageBackground ?? "auto"
  );
  const [imageAspectRatio, setImageAspectRatio] = useState<string>(
    snap?.imageAspectRatio ?? "1:1"
  );
  const [imageLayerCount, setImageLayerCount] = useState(
    snap?.imageLayerCount ?? 0
  );
  const isImage = creationType === "image";
  const imageRefLimit = isNanoBanana(model) ? 14 : 5;
  const isHappyWan = model.startsWith("happywan");
  const isKling = model.startsWith("kling/");
  const isPixVerse = model.startsWith("pixverse/");
  const smartDurationActive = smartDuration && !isKling && !isPixVerse;
  const videoDurationMax = isHappyWan || isKling ? 45 : isPixVerse ? 60 : 30;
  const videoDurationMin = isKling || isPixVerse ? 3 : 2;
  const videoMediaLimits = isHappyWan
    ? { image: 50, video: 10, audio: 10 }
    : isPixVerse
      ? { image: 30, video: 5, audio: 5 }
      : { image: 10, video: 5, audio: 5 };
  // Agent 模式：主区域换 AgentPanel、composer 换 AgentComposer（视频/图片参数区整体隐藏）
  const isAgent = creationType === "agent";

  // 历史卡片素材缩略图的签名 URL 表（key → url）：Home 层一次批量重签，透传给各卡片，
  // 替代原来每卡各自 POST /api/assets/sign（signUrl 服务端带缓存，重复签名无副作用）
  const [signMap, setSignMap] = useState<Record<string, string>>({});
  useEffect(() => {
    const keys = [
      ...new Set(
        tasks.flatMap((t) =>
          t.params.media
            .map((m) => m.key)
            .filter((k): k is string => typeof k === "string" && k.length > 0)
        )
      ),
    ];
    if (keys.length === 0) return;
    fetch("/api/assets/sign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys }),
    })
      .then((r) => r.json())
      .then((d) => setSignMap(d.urls ?? {}))
      .catch(() => {});
  }, [tasks]);

  // 素材：全能参考用芯片列表；首尾帧用两个固定槽位
  const [refChips, setRefChips] = useState<Chip[]>(snap?.refChips ?? []);
  const [firstFrame, setFirstFrame] = useState<Chip | null>(
    snap?.firstFrame ?? null
  );
  const [lastFrame, setLastFrame] = useState<Chip | null>(
    snap?.lastFrame ?? null
  );
  const hasImageRefs = refChips.some((c) => c.kind === "image");
  const isGif = isImage && imageOutputFormat === "gif";
  const maxGifFrames =
    model === "gpt-image-2.6-web" ? 64 : imageSize === "816x816" ? 12 : 9;

  // 按线路能力收敛参数，避免模型/参考图切换后提交上游必然拒绝的组合
  useEffect(() => {
    if (!isImage) return;
    const formats = imageFormatsOf(model);
    let nextFormat = formats.includes(imageOutputFormat as "png")
      ? imageOutputFormat
      : isNanoBanana(model)
        ? "jpeg"
        : "png";
    if (model === "gpt-image-2.6-web" && hasImageRefs && nextFormat === "svg") {
      nextFormat = "png";
    }
    if (nextFormat !== imageOutputFormat) setImageOutputFormat(nextFormat);

    let nextSize = imageSize;
    if (isNanoBanana(model)) {
      if (nextFormat === "svg" || !NANO_IMAGE_SIZES.includes(nextSize as "1K")) {
        nextSize = "1K";
      }
      if (nextSize !== imageSize) setImageSize(nextSize);
      if (!NANO_THINKING_LEVELS.includes(imageComplexity as "medium")) {
        setImageComplexity("medium");
      }
      if (nextFormat === "svg" && imageLayerCount !== 0) setImageLayerCount(0);
    } else {
      if (NANO_IMAGE_SIZES.includes(imageSize as "1K")) setImageSize("1536x1024");
      if (imageComplexity === "minimal") setImageComplexity("high");
      if (imageLayerCount !== 0) setImageLayerCount(0);
    }
    if (nextFormat === "gif") {
      if (model === "gpt-image-2.6-web" && nextSize === "auto") {
        nextSize = "1024x1024";
      } else if (
        model !== "gpt-image-2.6-web" &&
        !(VIP_GIF_SIZES as readonly string[]).includes(nextSize)
      ) {
        nextSize = "816x816";
      }
      if (nextSize !== imageSize) setImageSize(nextSize);
      const limit = model === "gpt-image-2.6-web" ? 64 : nextSize === "816x816" ? 12 : 9;
      if (imageFrameCount < 2) setImageFrameCount(2);
      else if (imageFrameCount > limit) setImageFrameCount(limit);
      if (imageBackground !== "auto") setImageBackground("auto");
    } else if (
      (imageBackground === "transparent" &&
        (nextFormat !== "png" || !supportsTransparentImage(model))) ||
      (imageBackground === "opaque" && !isNanoBanana(model))
    ) {
      setImageBackground("auto");
    }
  }, [
    isImage,
    model,
    imageOutputFormat,
    imageSize,
    imageFrameCount,
    imageBackground,
    imageComplexity,
    imageLayerCount,
    hasImageRefs,
  ]);

  // 视频参数按模型能力收敛：Kling 4.5 仅 480P/1080P、3-45 整数秒、文生/首尾帧；
  // PixVerse V7 仅全能参考、480P-2K、3-60 整数秒；两者均不支持智能时长
  useEffect(() => {
    if (isImage) return;
    if (isKling) {
      if (resolution !== "480P" && resolution !== "1080P") setResolution("1080P");
      if (smartDuration) setSmartDuration(false);
      if (!Number.isInteger(duration) || duration < 3 || duration > 45) {
        setDuration(Math.min(45, Math.max(3, Math.round(duration) || 5)));
      }
      if (mode === "reference") setMode("text");
    } else if (isPixVerse) {
      if (!(PIXVERSE_RESOLUTIONS as readonly string[]).includes(resolution)) {
        setResolution("720P");
      }
      if (smartDuration) setSmartDuration(false);
      if (!Number.isInteger(duration) || duration < 3 || duration > 60) {
        setDuration(Math.min(60, Math.max(3, Math.round(duration) || 5)));
      }
      if (mode !== "reference") setMode("reference");
    } else {
      if (resolution === "2K") setResolution("720P");
      if (mode === "text") setMode("reference");
    }
  }, [isKling, isPixVerse, isImage, resolution, smartDuration, duration, mode]);

  const [openPop, setOpenPop] = useState<Pop>(null);
  const [linkInput, setLinkInput] = useState("");
  const [linkError, setLinkError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 轻提示：2.5s 自动消失 */
  function showToast(msg: string) {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2500);
  }

  // 卸载时清理 toast 计时器（防卸载后 setState）
  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  // 「回到底部」胶囊：离开底部超过一屏多时显示
  const [showToBottom, setShowToBottom] = useState(false);
  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement;
      const nearBottom =
        window.scrollY + window.innerHeight >= doc.scrollHeight - 200;
      setShowToBottom(!nearBottom);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  function scrollToBottom(smooth = true) {
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  }

  // 资产选择器状态
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [pickerAssets, setPickerAssets] = useState<AssetObject[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState("");
  const [pickerSelected, setPickerSelected] = useState<Set<string>>(new Set());

  const fileInputRef = useRef<HTMLInputElement>(null);
  // contentEditable prompt 编辑器（非受控：onInput 提取纯文本写 state，React 不重渲染其内容）
  const editorRef = useRef<HTMLDivElement>(null);
  // 编辑器内最后一次选区（点弹层按钮失焦后恢复用）
  const savedRangeRef = useRef<Range | null>(null);
  // 键入 @ 触发弹层时记录的 @ 字符位置（确认后用药丸替换）
  const atMarkRef = useRef<{ node: Text; offset: number } | null>(null);
  // beforeinput 标记：下一次 input 事件需要捕获 @ 位置
  const atPendingRef = useRef(false);
  // @ 弹层是否由「键入 @」触发（决定选择后是否替换掉该 @）
  const atTypedRef = useRef(false);
  // @ 弹层键盘导航高亮下标
  const [atIndex, setAtIndex] = useState(0);
  const atListRef = useRef<HTMLDivElement>(null);
  const atButtonRef = useRef<HTMLButtonElement>(null);
  const atPopRef = useRef<HTMLDivElement>(null);
  const atHoverReadyRef = useRef(false); // 弹层重开后鼠标真正移动才受理 hover 抢高亮
  const [atTrigger, setAtTrigger] = useState<"typed" | "button">("button");
  const [atCaretRect, setAtCaretRect] = useState<PopupAnchorRect | null>(null);
  useAnchoredPopupPos({
    open: openPop === "at",
    prefer: atTrigger === "typed" ? "below" : "above",
    popRef: atPopRef,
    markRef: atMarkRef,
    buttonRef: atButtonRef,
    fallbackRect: atCaretRect,
  });
  // 药丸悬停大预览
  const [pillPreview, setPillPreview] = useState<{
    chip: Chip;
    label: string;
    anchor: { left: number; bottom: number };
  } | null>(null);
  // 视频详情弹窗（仅成功卡片可打开）
  const [detailTask, setDetailTask] = useState<GenerationTask | null>(null);
  const [detailImageIndex, setDetailImageIndex] = useState(0);
  const detailImagePaths = detailTask
    ? detailTask.imagePaths?.length
      ? detailTask.imagePaths
      : detailTask.videoPath
        ? [detailTask.videoPath]
        : []
    : [];
  const detailImageUrl = detailImagePaths[detailImageIndex] ?? detailImagePaths[0];
  const detailImageKey =
    detailTask?.imageKeys?.[detailImageIndex] ??
    detailTask?.imageKeys?.[0] ??
    detailTask?.videoKey;

  // 详情弹窗 Esc 关闭
  useEffect(() => {
    if (!detailTask) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDetailTask(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailTask]);
  // 记录当前文件选择的目标：全能参考素材（kind 为 mixed 时表示混选）/ 首帧 / 尾帧
  const uploadTargetRef = useRef<
    | { target: "reference"; kind: UploadKind | "mixed" }
    | { target: "first" | "last" }
    | null
  >(null);

  // 浏览器直连 OSS 上传（POST Policy）：xhr 按芯片 key 登记，芯片被移除时 abort 并清理
  const uploadXhrs = useRef(new Map<string, XMLHttpRequest>());
  // 已被取消（芯片移除）的 key：排队等待中的上传拿到空位后据此放弃，迟到的回调也不回写
  const uploadCancelled = useRef(new Set<string>());
  // 直传并发上限 3（信号量，超出的 uploadOne 排队等待）
  const uploadSlots = useRef(3);
  const uploadWaiters = useRef<(() => void)[]>([]);

  // 对话状态（左侧二级对话栏）
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [currentConvId, setCurrentConvId] = useState<number | null>(
    snap?.currentConvId ?? null
  );
  const [convPanelOpen, setConvPanelOpen] = useState(true);

  // Agent 模式状态（会话列表并入左侧「最近」；skill/偏好/当前会话快照进 composerStore）
  const [agentSessions, setAgentSessions] = useState<AgentSession[]>([]);
  const [currentAgentSessionId, setCurrentAgentSessionId] = useState<
    number | null
  >(snap?.currentAgentSessionId ?? null);
  const [agentSkill, setAgentSkill] = useState<AgentSkill | null>(
    snap?.agentSkillSlug
      ? {
          slug: snap.agentSkillSlug,
          name: snap.agentSkillName ?? snap.agentSkillSlug,
          description: "",
        }
      : null
  );
  const [agentPrefs, setAgentPrefs] = useState<AgentPrefs>({
    imageModel: snap?.agentImageModel ?? null,
    videoModel: snap?.agentVideoModel ?? null,
    imageRatio: snap?.agentImageRatio ?? null,
    imageQuality: snap?.agentImageQuality ?? null,
    videoRatio: snap?.agentVideoRatio ?? null,
    videoResolution: snap?.agentVideoResolution ?? null,
  });
  // 草稿键：普通模式按「对话+创作类型」分（视频/图片草稿独立，切模式不丢素材）；
  // Agent 按会话分（a-new=开场态）。切走时保存、切来时恢复（见下方 draftKey effect）
  const draftKey = isAgent
    ? currentAgentSessionId
      ? `a${currentAgentSessionId}`
      : "a-new"
    : `c${currentConvId ?? 0}-${isImage ? "image" : "video"}`;
  // AgentComposer → AgentPanel 的发送桥（Panel mount 时注册 send 方法）
  const agentSendRef = useRef<
    ((input: AgentSendInput) => Promise<boolean>) | null
  >(null);
  const registerAgentSend = useCallback(
    (fn: ((input: AgentSendInput) => Promise<boolean>) | null) => {
      agentSendRef.current = fn;
    },
    []
  );
  // 当前会话落库的 skillSlug（AgentPanel 加载后回显；会话态「技能」按钮显示它）
  const [agentSessionSkill, setAgentSessionSkill] = useState<string | null>(null);
  // 当前会话 running 状态（AgentPanel 轮询上报；会话态运行时锁定 composer）
  const [agentRunning, setAgentRunning] = useState(false);

  /** 会话详情首次加载后回显：skill/prefs 以会话落库值为准（覆盖 composer 草稿态） */
  const handleAgentSessionLoaded = useCallback((s: AgentSession) => {
    setAgentSessionSkill(s.skillSlug);
    setAgentPrefs({
      imageModel: s.modelPrefs?.imageModel ?? null,
      videoModel: s.modelPrefs?.videoModel ?? null,
      imageRatio: s.modelPrefs?.imageRatio ?? null,
      imageQuality: s.modelPrefs?.imageQuality ?? null,
      videoRatio: s.modelPrefs?.videoRatio ?? null,
      videoResolution: s.modelPrefs?.videoResolution ?? null,
    });
    // 会话态技能跟随落库值，清空开场态的胶囊选择
    setAgentSkill(s.skillSlug ? { slug: s.skillSlug, name: s.skillSlug, description: "" } : null);
  }, []);

  // 请求序号：切换对话后丢弃迟到的旧响应，避免旧对话数据覆盖新对话
  const refreshSeq = useRef(0);
  // 进入页面/切换对话后，首次数据到位即滚动到底部（最新记录在最底部）
  const scrollBottomOnce = useRef(true);
  useEffect(() => {
    scrollBottomOnce.current = true;
  }, [currentConvId]);

  // 轮询渲染签名：与上次相同则跳过 setTasks/setStats（无变化不重渲染；切换对话时重置）
  const lastSigRef = useRef("");
  useEffect(() => {
    lastSigRef.current = "";
  }, [currentConvId]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    try {
      const qs = currentConvId ? `?conversationId=${currentConvId}` : "";
      const res = await fetch(`/api/generations${qs}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as GenerationsResponse;
      if (seq !== refreshSeq.current) return; // 已有更新的请求发出，本响应作废
      const sig =
        data.tasks.map((t) => `${t.id}:${t.status}:${t.updatedAt}`).join("|") +
        "#" +
        JSON.stringify(data.stats);
      if (sig === lastSigRef.current) return; // 任务与队列概览均无变化
      lastSigRef.current = sig;
      setTasks(data.tasks);
      setStats(data.stats);
      if (scrollBottomOnce.current) {
        scrollBottomOnce.current = false;
        setTimeout(() => scrollToBottom(false), 50);
      }
    } catch {
      // 网络异常时静默，下一轮再试
    }
  }, [currentConvId]);

  const refreshConversations = useCallback(async () => {
    try {
      const res = await fetch("/api/conversations", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const list = data.conversations as Conversation[];
      setConversations(list);
      // 默认进入第一个对话（updated_at 倒序，通常是「默认创作」）；当前对话被删时回退
      setCurrentConvId((prev) =>
        prev && list.some((c) => c.id === prev) ? prev : (list[0]?.id ?? null)
      );
    } catch {
      // 静默
    }
  }, []);

  /** 拉取 Agent 会话列表（左侧「最近」与普通对话合并展示） */
  const refreshAgentSessions = useCallback(async () => {
    try {
      const res = await fetch("/api/agent/sessions", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setAgentSessions((data.sessions as AgentSession[]) ?? []);
    } catch {
      // 静默
    }
  }, []);

  // 会话列表有变化（新建/删除/标题自动命名落库）时刷新左侧栏
  const handleAgentSessionsChanged = useCallback(() => {
    void refreshAgentSessions();
  }, [refreshAgentSessions]);

  useEffect(() => {
    const t = setTimeout(() => {
      void refreshConversations(); // 首次加载对话
      void refreshAgentSessions(); // 首次加载 Agent 会话（并入「最近」）
    }, 0);
    return () => clearTimeout(t);
  }, [refreshConversations, refreshAgentSessions]);

  // 弹层打开时，点击页面任意弹层外区域即关闭（弹层与触发按钮均在 data-pop 容器内）
  useEffect(() => {
    if (openPop === null || openPop === "link") return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-pop]")) {
        setOpenPop(null);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [openPop]);

  // 每 4 秒轮询；页面隐藏时跳过，重新可见立即刷一次；无活跃任务（running+queued=0）降频到约 30s
  const statsRef = useRef(stats);
  useEffect(() => {
    statsRef.current = stats;
  }, [stats]);
  useEffect(() => {
    let idleTicks = 0;
    const tick = () => {
      if (document.hidden) return; // 页面隐藏不轮询
      if (statsRef.current.running + statsRef.current.queued > 0) {
        idleTicks = 0;
        void refresh();
        return;
      }
      idleTicks++;
      if (idleTicks >= 8) {
        idleTicks = 0;
        void refresh();
      }
    };
    const first = setTimeout(() => void refresh(), 0); // 首次/切换对话后加载
    const timer = setInterval(tick, 4000);
    const onVisible = () => {
      if (!document.hidden) {
        idleTicks = 0;
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  // 对话自动命名与封面：仍叫「新对话」时取首条 prompt 前 6 字；封面取最新成功记录
  useEffect(() => {
    const current = conversations.find((c) => c.id === currentConvId);
    if (!current || tasks.length === 0) return;
    // 防御：tasks 不属于当前对话（切换对话的迟到响应）时不写标题/封面
    if (tasks.some((t) => t.conversationId !== currentConvId)) return;
    if (current.title === "新对话") {
      const first = [...tasks]
        .sort((a, b) => a.createdAt - b.createdAt)
        .find((t) => t.params.prompt);
      if (first?.params.prompt) {
        void fetch(`/api/conversations/${current.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: first.params.prompt.slice(0, 6) }),
        }).then(() => refreshConversations());
      }
    }
    const latestOk = tasks.find(
      (t) => t.status === "succeeded" && t.videoPath
    );
    // 签名 URL 每次轮询都会变，比较与存储都去掉 query（响应层重签）
    const cover = latestOk?.videoPath?.split("?")[0];
    if (cover && current.coverUrl?.split("?")[0] !== cover) {
      void fetch(`/api/conversations/${current.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ coverUrl: cover }),
      }).then(() => refreshConversations());
    }
  }, [tasks, conversations, currentConvId, refreshConversations]);

  /** 新建对话：普通模式建普通对话；Agent 模式回开场态（**延迟创建**——不先建空会话，
   *  等用户发首条消息时由 AgentPanel.send 一并创建，带上那时的技能/偏好选择；
   *  否则列表会积一堆空的「新会话」）。就地切换，无跳页感 */
  async function createConversation() {
    if (isAgent) {
      setCurrentAgentSessionId(null); // 干净的开场态（技能/偏好芯片保留在 composer 上）
      setAgentSessionSkill(null); // 清掉会话技能回显
      setAgentRunning(false); // 回开场态同时解锁 composer
      return;
    }
    try {
      const res = await fetch("/api/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error ?? "新建对话失败");
        return;
      }
      await refreshConversations();
      setCurrentConvId(data.conversation.id);
    } catch {
      showToast("网络异常，新建对话失败");
    }
  }

  /** 删除对话（级联删除其生成记录与本地视频；有进行中任务时后端拒删，错误 toast 出来） */
  async function deleteConversation(id: number) {
    if (!window.confirm("确定删除该对话及其全部生成记录吗？")) return;
    const res = await fetch(`/api/conversations/${id}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error ?? "删除对话失败");
      return;
    }
    await refreshConversations();
  }

  /** 删除 Agent 会话（生成中/结果未知任务后端拒删，错误 toast 出来） */
  async function deleteAgentSession(id: number) {
    if (!window.confirm("确定删除该 Agent 会话及其全部生成记录吗？")) return;
    const res = await fetch(`/api/agent/sessions/${id}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error ?? "删除会话失败");
      return;
    }
    if (currentAgentSessionId === id) {
      setCurrentAgentSessionId(null);
      setAgentSessionSkill(null);
      setAgentRunning(false);
    }
    await refreshAgentSessions();
  }

  // 各类素材用量（驱动上传菜单「剩余x/y」）
  const countOf = (k: ChipKind) => refChips.filter((c) => c.kind === k).length;
  const imgUsed = countOf("image");
  const vidUsed = countOf("video");
  const audUsed = countOf("audio");
  const docUsed = countOf("doc");
  const linkUsed = countOf("link");

  /** 切换模式：图片可在参考芯片与首尾帧槽位间转换；text（文生）暂存素材不参与提交 */
  function switchMode(next: GenMode) {
    if (next === mode) return;
    if (next === "frames") {
      const images = refChips.filter((c) => c.kind === "image");
      if (images.length > 0) {
        setFirstFrame(images[0] ?? null);
        setLastFrame(images[1] ?? null);
        setRefChips([]);
      }
    } else if (next === "reference") {
      const merged = [...refChips];
      for (const c of [firstFrame, lastFrame]) {
        if (c && !merged.some((x) => x.key === c.key)) merged.push(c);
      }
      setRefChips(merged);
      setFirstFrame(null);
      setLastFrame(null);
    }
    setMode(next);
    setOpenPop(null);
  }

  function pickFile(target: NonNullable<typeof uploadTargetRef.current>) {
    uploadTargetRef.current = target;
    const input = fileInputRef.current;
    if (!input) return;
    const mixed = target.target === "reference" && target.kind === "mixed";
    // 图片生成参考图：仅图片、可多选（最多 5 张，onFileChosen 里限）
    const multiImage =
      target.target === "reference" && target.kind === "image";
    input.accept = mixed
      ? "image/*,video/*,audio/*"
      : target.target === "reference"
        ? ACCEPT[target.kind as UploadKind]
        : ACCEPT.image;
    input.multiple = mixed || multiImage; // 混选/参考图入口允许一次框选多个文件
    input.value = "";
    input.click();
    setOpenPop(null);
  }

  /** 上传单个文件（浏览器直连 OSS，POST Policy 直传，文件流量不过服务器）并回写芯片状态 */
  async function uploadOne(
    file: File,
    chip: Chip,
    target: NonNullable<typeof uploadTargetRef.current>
  ) {
    const place = (updater: (c: Chip) => Chip) => {
      // 按 chip.key 校验再回写：芯片在 refChips / 首尾帧槽位哪个位置就更新哪里
      // （上传途中用户切换模式挪动了芯片，也不丢进度与结果）
      setRefChips((list) =>
        list.some((c) => c.key === chip.key)
          ? list.map((c) => (c.key === chip.key ? updater(c) : c))
          : list
      );
      setFirstFrame((c) => (c && c.key === chip.key ? updater(c) : c));
      setLastFrame((c) => (c && c.key === chip.key ? updater(c) : c));
    };

    // 并发上限 3：排队等空位；排队途中芯片被删除则直接放弃
    while (uploadSlots.current <= 0) {
      if (uploadCancelled.current.has(chip.key)) return;
      await new Promise<void>((resolve) => uploadWaiters.current.push(resolve));
    }
    if (uploadCancelled.current.has(chip.key)) return;
    uploadSlots.current--;
    try {
      // 1. 取 PostObject 签名凭证（kind 沿用现有 mime/ACCEPT 分类逻辑）
      const kind: UploadKind =
        target.target === "reference"
          ? target.kind === "mixed"
            ? (kindFromMime(file.type) ?? "image")
            : target.kind
          : "image";
      const pres = await fetch(`/api/uploads/policy?kind=${kind}&name=${encodeURIComponent(file.name)}`, {
        cache: "no-store",
      });
      const pdata = await pres.json();
      if (!pres.ok) throw new Error(pdata.error ?? "获取上传凭证失败");
      const policy = pdata as {
        host: string;
        key: string;
        OSSAccessKeyId: string;
        policy: string;
        signature: string;
        maxMB: number;
      };

      // 2. 大小预检（超限直接报错；policy 的 content-length-range 是硬兜底）
      if (file.size > policy.maxMB * 1024 * 1024) {
        throw new Error(`文件超过大小限制（最大 ${policy.maxMB}MB）`);
      }

      // 3. XHR 直传 OSS（fetch 不支持上传进度）
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        uploadXhrs.current.set(chip.key, xhr);
        const form = new FormData();
        // PostObject 字段顺序有要求：key → 凭证 → success_action_status → file（file 必须最后）
        form.append("key", policy.key);
        form.append("OSSAccessKeyId", policy.OSSAccessKeyId);
        form.append("policy", policy.policy);
        form.append("Signature", policy.signature);
        form.append("success_action_status", "200"); // 让 OSS 以 200 空响应返回
        form.append("file", file);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            const progress = Math.round((e.loaded / e.total) * 100);
            place((c) => ({ ...c, progress }));
          }
        };
        xhr.onload = () => {
          uploadXhrs.current.delete(chip.key);
          if (xhr.status === 200) return resolve();
          if (xhr.status === 403) return reject(new Error("上传凭证已过期，请重试"));
          reject(new Error(`上传失败（OSS 返回 ${xhr.status}）`));
        };
        xhr.onerror = () => {
          uploadXhrs.current.delete(chip.key);
          reject(new Error("网络错误，上传失败"));
        };
        xhr.onabort = () => {
          uploadXhrs.current.delete(chip.key);
          reject(new Error("已取消"));
        };
        xhr.open("POST", policy.host);
        xhr.send(form);
      });

      // 4. 直传完成 → 登记资产回写芯片（旧 POST /api/uploads 保留作回退，前端不再调用）
      const cres = await fetch("/api/uploads/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: policy.key,
          size: file.size,
          lastModified: new Date(file.lastModified).toISOString(),
        }),
      });
      const cdata = await cres.json();
      if (!cres.ok) throw new Error(cdata.error ?? "登记上传结果失败");
      place(() => ({
        ...chip,
        status: "ready",
        progress: undefined,
        record: cdata as AssetObject,
      }));
    } catch (err) {
      // 芯片已被移除/取消：芯片不在界面上，静默清理即可
      if (uploadCancelled.current.has(chip.key)) return;
      place(() => ({
        ...chip,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      uploadSlots.current++;
      uploadWaiters.current.shift()?.(); // 唤醒一个排队的上传
    }
  }

  // 芯片被移除的所有路径（单个删除/首尾帧槽位清空/切换模式丢弃/切换创作类型过滤/重编辑回填）
  // 统一在这里中止其直传请求：界面上已不存在的芯片不再占用并发槽、不回写状态
  useEffect(() => {
    const alive = new Set<string>();
    for (const c of refChips) alive.add(c.key);
    if (firstFrame) alive.add(firstFrame.key);
    if (lastFrame) alive.add(lastFrame.key);
    for (const [key, xhr] of uploadXhrs.current) {
      if (!alive.has(key)) {
        uploadCancelled.current.add(key);
        xhr.abort();
        uploadXhrs.current.delete(key);
      }
    }
  }, [refChips, firstFrame, lastFrame]);

  /** 按 mime 自动分类（混选上传用，只含图/视频/音频三类） */
  function kindFromMime(mime: string): "image" | "video" | "audio" | null {
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return null;
  }

  async function onFileChosen(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    const target = uploadTargetRef.current;
    if (files.length === 0 || !target) return;

    // 图片生成参考图入口：仅图片、逐个上传（并发）、最多 5 张
    if (target.target === "reference" && target.kind === "image") {
      let added = 0;
      let skipped = 0;
      for (const file of files) {
        if (
          kindFromMime(file.type) !== "image" ||
          imgUsed + added >= imageRefLimit ||
          file.size > MAX_MB.image * 1024 * 1024
        ) {
          skipped++;
          continue;
        }
        added++;
        const chip: Chip = { key: `c${++chipSeq}`, kind: "image", status: "uploading" };
        setRefChips((list) => [...list, chip]);
        void uploadOne(file, chip, target);
      }
      if (skipped > 0) {
        setSubmitError(`已跳过 ${skipped} 个文件（仅支持图片，参考图最多 ${imageRefLimit} 张，单文件不超 ${MAX_MB.image}MB）`);
      }
      return;
    }

    // 混选入口：按 mime 分类、逐个上传（并发）、超上限跳过并提示
    if (target.target === "reference" && target.kind === "mixed") {
      const added = { image: 0, video: 0, audio: 0 }; // 本批已占位数量
      let skipped = 0;
      for (const file of files) {
        const kind = kindFromMime(file.type);
        if (!kind) {
          skipped++;
          continue;
        }
        if (countOf(kind) + added[kind] >= videoMediaLimits[kind]) {
          skipped++;
          continue;
        }
        if (file.size > MAX_MB[kind] * 1024 * 1024) {
          skipped++;
          continue;
        }
        added[kind]++;
        const chip: Chip = { key: `c${++chipSeq}`, kind, status: "uploading" };
        setRefChips((list) => [...list, chip]);
        void uploadOne(file, chip, target);
      }
      if (skipped > 0) {
        setSubmitError(
          `已跳过 ${skipped} 个文件（类型不支持、超出数量上限：图${videoMediaLimits.image}/视频${videoMediaLimits.video}/音频${videoMediaLimits.audio}，或超过大小限制）`
        );
      }
      return;
    }

    // 单文件入口（文档 / 首尾帧槽位）
    const kind: ChipKind =
      target.target === "reference" ? (target.kind as UploadKind) : "image";
    if (files[0].size > MAX_MB[kind as UploadKind] * 1024 * 1024) {
      setSubmitError(`文件超过大小限制（最大 ${MAX_MB[kind as UploadKind]}MB）`);
      return;
    }
    // 互斥兜底：文档与网页链接互斥、文档最多 1 个（菜单层另有禁用）
    if (kind === "doc") {
      if (linkUsed > 0) {
        setSubmitError("文档与网页链接互斥，请先移除网页链接素材");
        return;
      }
      if (docUsed >= 1) {
        setSubmitError("最多上传 1 个文档");
        return;
      }
    }
    const chip: Chip = { key: `c${++chipSeq}`, kind, status: "uploading" };
    if (target.target === "first") setFirstFrame(chip);
    else if (target.target === "last") setLastFrame(chip);
    else setRefChips((list) => [...list, chip]);
    await uploadOne(files[0], chip, target);
  }

  /** 打开资产选择器并加载所有限定类型的资产（同屏混选） */
  function openPicker(kinds: UploadKind[], target: PickerState["target"]) {
    setOpenPop(null);
    setPicker({ kinds, target });
    setPickerSelected(new Set());
    void loadPickerAssets(kinds);
  }

  /** 并行拉取限定类型的资产，合并为一张列表（每项自带 kind 角标） */
  async function loadPickerAssets(kinds: UploadKind[]) {
    setPickerLoading(true);
    setPickerError("");
    try {
      const results = await Promise.all(
        kinds.map(async (k) => {
          const res = await fetch(`/api/assets?kind=${k}`, {
            cache: "no-store",
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error ?? "加载失败");
          return data.objects as AssetObject[];
        })
      );
      setPickerAssets(results.flat());
    } catch (err) {
      setPickerAssets([]);
      setPickerError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickerLoading(false);
    }
  }

  function togglePickerSelect(key: string) {
    setPickerSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        // 首尾帧槽位只能选一个
        if (picker && picker.target !== "reference") next.clear();
        next.add(key);
      }
      return next;
    });
  }

  /** 把选中的资产加入素材（不经上传，直接用 OSS key） */
  function confirmPicker() {
    if (!picker) return;
    const chosen = pickerAssets.filter((a) => pickerSelected.has(a.key));
    const chips: Chip[] = chosen.map((a) => ({
      key: `c${++chipSeq}`,
      kind: a.kind,
      status: "ready",
      record: a,
    }));
    if (picker.target === "first") setFirstFrame(chips[0] ?? null);
    else if (picker.target === "last") setLastFrame(chips[0] ?? null);
    else {
      // 互斥兜底：已有网页链接时过滤文档，且文档总数不超过 1
      let list = chips;
      if (linkUsed > 0) list = list.filter((c) => c.kind !== "doc");
      const docSlots = Math.max(0, 1 - docUsed);
      let docs = 0;
      list = list.filter((c) => {
        if (c.kind !== "doc") return true;
        docs++;
        return docs <= docSlots;
      });
      const dropped = chips.length - list.length;
      if (dropped > 0) {
        setSubmitError(
          `已跳过 ${dropped} 个文档（文档与网页链接互斥，且文档最多 1 个）`
        );
      }
      // 图片生成：参考图数量按模型限制（GPT 5 张，Nano Banana 3 14 张）
      if (isImage) {
        const slots = Math.max(0, imageRefLimit - imgUsed);
        if (list.length > slots) {
          setSubmitError(`参考图最多 ${imageRefLimit} 张，已跳过 ${list.length - slots} 张`);
          list = list.slice(0, slots);
        }
      }
      setRefChips((l) => [...l, ...list]);
    }
    setPicker(null);
  }

  /** 添加网页链接素材（不上传 OSS，media type 为 link） */
  function addLink() {
    const url = linkInput.trim();
    // 互斥兜底：已添加文档时禁止再添加网页链接（菜单层另有禁用）
    if (docUsed > 0) {
      setLinkError("文档与网页链接互斥，请先移除文档素材");
      return;
    }
    if (linkUsed >= 1) {
      setLinkError("最多添加 1 个网页链接");
      return;
    }
    if (!/^https?:\/\//.test(url)) {
      setLinkError("请输入以 http(s):// 开头的公网链接");
      return;
    }
    setRefChips((list) => [
      ...list,
      { key: `c${++chipSeq}`, kind: "link", status: "ready", linkUrl: url },
    ]);
    setLinkInput("");
    setLinkError("");
    setOpenPop(null);
  }

  function removeRefChip(key: string) {
    setRefChips((list) => list.filter((c) => c.key !== key));
  }

  /** 素材芯片的引用编号（基于当前 refChips） */
  function chipLabel(chip: Chip): string | null {
    return labelOfChips(refChips, chip);
  }

  /** 可被 @ 引用的素材（有编号的图/视频/音频芯片） */
  const referenceableChips = refChips.filter((c) => chipLabel(c) !== null);

  /** 从编辑器 DOM 同步纯文本到 prompt state（提取时药丸 → data-token） */
  function syncPrompt() {
    const editor = editorRef.current;
    if (!editor) return;
    setPrompt(extractPromptText(editor));
  }

  // 挂载时：从快照重建编辑器内容；并把 chipSeq 推到已用最大编号之后防 key 冲突
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const s = composerStore.snapshot;
    if (s && editorRef.current && s.prompt) {
      rebuildEditor(editorRef.current, s.prompt, refChips);
    }
    let max = 0;
    for (const c of [...refChips, firstFrame, lastFrame]) {
      const m = c?.key.match(/^c(\d+)$/);
      if (m) max = Math.max(max, Number(m[1]));
    }
    chipSeq = Math.max(chipSeq, max);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Agent 模式就地切换不丢输入：contentEditable 编辑器在 Agent 分支整体卸载（非受控 DOM 随之消失），
  // 切回视频/图片时按 prompt + refChips 状态重建编辑器内容（文本中的 图N 标记重新变回药丸）
  const wasAgentRef = useRef(isAgent);
  useEffect(() => {
    if (wasAgentRef.current === isAgent) return;
    wasAgentRef.current = isAgent;
    if (!isAgent && editorRef.current) {
      rebuildEditor(editorRef.current, prompt, refChips);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAgent]);

  // 状态变化时聚合写回快照（客户端路由来回切换后完整恢复创作区）
  useEffect(() => {
    composerStore.snapshot = {
      mode,
      prompt,
      creationType,
      model,
      resolution,
      ratio,
      duration,
      smartDuration,
      count,
      audio,
      seed,
      promptExtend,
      watermark,
      imageSize,
      imageQuality,
      imageOutputFormat,
      imageComplexity,
      imageFrameCount,
      imageFrameDurationMs,
      imageBackground,
      imageAspectRatio,
      imageLayerCount,
      refChips,
      firstFrame,
      lastFrame,
      currentConvId,
      agentSkillSlug: agentSkill?.slug ?? null,
      agentSkillName: agentSkill?.name ?? null,
      agentImageModel: agentPrefs.imageModel,
      agentVideoModel: agentPrefs.videoModel,
      agentImageRatio: agentPrefs.imageRatio,
      agentImageQuality: agentPrefs.imageQuality,
      agentVideoRatio: agentPrefs.videoRatio,
      agentVideoResolution: agentPrefs.videoResolution,
      currentAgentSessionId,
      // Agent composer 草稿由 AgentComposer 自己合并写快照，这里透传保留（防本 effect 整体覆盖丢掉）
      agentDraftText: composerStore.snapshot?.agentDraftText,
      agentChips: composerStore.snapshot?.agentChips,
    };
  }, [
    mode,
    prompt,
    creationType,
    model,
    resolution,
    ratio,
    duration,
    smartDuration,
    count,
    audio,
    seed,
    promptExtend,
    watermark,
    imageSize,
    imageQuality,
    imageOutputFormat,
    imageComplexity,
    imageFrameCount,
    imageFrameDurationMs,
    imageBackground,
    imageAspectRatio,
    imageLayerCount,
    refChips,
    firstFrame,
    lastFrame,
    currentConvId,
    agentSkill,
    agentPrefs,
    currentAgentSessionId,
  ]);

  /** 应用一份草稿到普通模式创作区（null = 回空白默认）；编辑器 DOM 同步重建 */
  function applyDraft(d: ComposerSnapshot | null) {
    setMode(d?.mode ?? "reference");
    setPrompt(d?.prompt ?? "");
    setModel(
      d?.model ??
      (creationType === "image" ? "gpt-image-2.6-web" : "happywan-prime")
    );
    setResolution(d?.resolution ?? "720P");
    setRatio(d?.ratio ?? "16:9");
    setDuration(d?.duration ?? 5);
    setSmartDuration(d?.smartDuration ?? false);
    setCount(d?.count ?? 1);
    setAudio(d?.audio ?? true);
    setSeed(d?.seed ?? "");
    setPromptExtend(d?.promptExtend ?? false);
    setWatermark(d?.watermark ?? false);
    setImageSize(d?.imageSize ?? "1536x1024");
    setImageQuality(d?.imageQuality ?? "high");
    setImageOutputFormat(d?.imageOutputFormat ?? "png");
    setImageComplexity(d?.imageComplexity ?? "high");
    setImageFrameCount(d?.imageFrameCount ?? 9);
    setImageFrameDurationMs(d?.imageFrameDurationMs ?? 200);
    setImageBackground(d?.imageBackground ?? "auto");
    setImageAspectRatio(d?.imageAspectRatio ?? "1:1");
    setImageLayerCount(d?.imageLayerCount ?? 0);
    setRefChips(d?.refChips ?? []);
    setFirstFrame(d?.firstFrame ?? null);
    setLastFrame(d?.lastFrame ?? null);
    const editor = editorRef.current;
    if (editor) rebuildEditor(editor, d?.prompt ?? "", d?.refChips ?? []);
  }

  // 草稿随切换目标分存（声明在聚合快照 effect 之后，保证存的是最新内容）：
  // 切走把当前快照存到旧键；切来恢复目标草稿——无草稿时同会话视频↔图片继承兼容投影
  // （文本与图片类素材带过去），跨会话/会话⇄Agent 回空白默认，杜绝草稿串会话。
  // Agent 键（a*）的 text/chips 由 AgentComposer 自己按 draftKey 存取，这里不碰。
  const prevDraftKeyRef = useRef(draftKey);
  useEffect(() => {
    const prevKey = prevDraftKeyRef.current;
    if (prevKey === draftKey) return;
    prevDraftKeyRef.current = draftKey;
    const snapNow = composerStore.snapshot;
    // Agent 键（a*）不在此保存：AgentComposer 的 merge effect 已对本键实时写 draftStore，
    // 这里若用全局快照覆盖，拿到的可能已是目标会话的草稿（子组件 effect 先跑），反而串稿
    if (snapNow && !prevKey.startsWith("a")) {
      draftStore.drafts.set(prevKey, { ...snapNow });
    }
    if (draftKey.startsWith("a")) return;
    const entry = draftStore.drafts.get(draftKey);
    if (entry) {
      applyDraft(entry);
      return;
    }
    const src = draftStore.drafts.get(prevKey);
    const sameConv =
      prevKey.startsWith("c") &&
      src !== undefined &&
      prevKey.split("-")[0] === draftKey.split("-")[0];
    applyDraft(sameConv && src ? projectDraft(draftKey, src) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  /** 把引用药丸插入编辑器；若由键入 @ 触发则替换掉该 @，光标落在药丸右侧 */
  function insertRef(label: string) {
    const editor = editorRef.current;
    const chip = refChips.find((c) => chipLabel(c) === label);
    if (!editor || !chip) {
      setOpenPop(null);
      return;
    }
    const pill = makePill(chip, label);

    let inserted = false;
    if (atTypedRef.current && atMarkRef.current) {
      const { node, offset } = atMarkRef.current;
      // 校验 @ 仍在原位置后删除并原位插入药丸
      if (node.parentNode && node.textContent?.[offset] === "@") {
        node.textContent =
          node.textContent.slice(0, offset) + node.textContent.slice(offset + 1);
        const range = document.createRange();
        range.setStart(node, offset);
        range.collapse(true);
        range.insertNode(pill);
        inserted = true;
      }
    }
    if (!inserted) {
      // 按钮触发：用保存的选区（没有则追加到末尾）
      editor.focus();
      let range = savedRangeRef.current;
      if (!range || !editor.contains(range.commonAncestorContainer)) {
        range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
      }
      range.deleteContents();
      range.insertNode(pill);
    }
    // 药丸后无节点时补一个空格，便于继续打字
    if (!pill.nextSibling) pill.after(document.createTextNode(" "));
    // 光标落到药丸右侧
    const sel = window.getSelection();
    const after = document.createRange();
    after.setStartAfter(pill.nextSibling ?? pill);
    after.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(after);

    atTypedRef.current = false;
    atMarkRef.current = null;
    setOpenPop(null);
    syncPrompt();
    editor.focus();
  }

  // 编辑器 beforeinput 监听：只在真实键入单个「@」时触发弹层（粘贴不触发）
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const onBeforeInput = (e: Event) => {
      const ie = e as InputEvent;
      if (
        ie.inputType === "insertText" &&
        ie.data === "@" &&
        mode === "reference"
      ) {
        atTypedRef.current = true;
        atPendingRef.current = true;
        atMarkRef.current = null;
        atHoverReadyRef.current = false;
        setAtTrigger("typed");
        setAtCaretRect(null);
        setAtIndex(0);
        setOpenPop("at");
      }
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
    // 依赖 isAgent：切到 Agent 模式普通编辑器整棵卸载、切回重新挂载是新 DOM 节点，
    // 不重新绑定的话监听器留在已分离的旧节点上，@ 永久失灵
  }, [mode, isAgent]);

  // 记录编辑器内最后选区（点击弹层失焦后恢复插入位置）
  useEffect(() => {
    const onSelectionChange = () => {
      const el = editorRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0) return;
      const r = sel.getRangeAt(0);
      if (el.contains(r.commonAncestorContainer)) {
        savedRangeRef.current = r.cloneRange();
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  // 素材变化时同步药丸：存在的刷新内容（上传完成等），已删除的退化为纯文本标记
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const map = new Map<string, Chip>();
    for (const c of refChips) {
      const l = chipLabel(c);
      if (l) map.set(l, c);
    }
    editor.querySelectorAll("[data-token]").forEach((node) => {
      const el = node as HTMLElement;
      const label = el.dataset.token!;
      const chip = map.get(label);
      if (chip) {
        updatePillContent(el, chip, label);
      } else {
        el.replaceWith(document.createTextNode(label));
      }
    });
    // 退化/刷新不改变提取文本，无需 syncPrompt
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refChips]);

  // @ 弹层高亮项自动滚入视野
  useEffect(() => {
    if (openPop !== "at") return;
    const item = atListRef.current?.children[atIndex] as
      | HTMLElement
      | undefined;
    item?.scrollIntoView({ block: "nearest" });
  }, [atIndex, openPop]);

  /** 收集提交用 mediaIds（OSS key 或 link url） */
  function collectMedia(): { key?: string; type: MediaType; url?: string }[] {
    if (mode === "text") return [];
    if (mode === "frames") {
      const out: { key: string; type: MediaType }[] = [];
      if (firstFrame?.record)
        out.push({ key: firstFrame.record.key, type: "first_frame" });
      if (lastFrame?.record)
        out.push({ key: lastFrame.record.key, type: "last_frame" });
      return out;
    }
    // 全能模式：允许零素材（等价文生视频）；图片生成只取图片芯片（参考图）
    return refChips
      .filter((c) => c.status === "ready" && (!isImage || c.kind === "image"))
      .map((c) =>
        c.kind === "link"
          ? { type: "link" as MediaType, url: c.linkUrl }
          : {
              key: c.record!.key,
              type: (c.kind === "doc"
                ? "file"
                : `reference_${c.kind}`) as MediaType,
            }
      );
  }

  const anyUploading =
    refChips.some((c) => c.status === "uploading") ||
    firstFrame?.status === "uploading" ||
    lastFrame?.status === "uploading";

  /** 提交前校验，返回错误提示（null 表示可提交） */
  function validate(): string | null {
    const media = collectMedia();
    if (isImage) {
      if (!prompt.trim() && media.length === 0)
        return "提示词与参考图至少填写一项";
      if (model === "gpt-image-2.6-web" && media.length > 0 && imageOutputFormat === "svg") {
        return "2.6 Web 的 SVG 仅支持文生图，图生图请改用 GIF/PNG/JPEG/WebP";
      }
      if (isGif) {
        if (!Number.isInteger(imageFrameCount) || imageFrameCount < 2 || imageFrameCount > maxGifFrames) {
          return `GIF 帧数必须是 2-${maxGifFrames} 的整数`;
        }
        if (
          !Number.isInteger(imageFrameDurationMs) ||
          imageFrameDurationMs < 20 ||
          (model === "gpt-image-2.6-web" && imageFrameDurationMs > 2000)
        ) {
          return model === "gpt-image-2.6-web"
            ? "GIF 每帧时长必须是 20-2000ms 的整数"
            : "GIF 每帧时长至少为 20ms，且必须是整数";
        }
      }
      return null;
    }
    if (isKling) {
      if (mode !== "text" && mode !== "frames")
        return "Kling 4.5 仅支持文生视频或首尾帧模式";
      if (!Number.isInteger(duration) || duration < 3 || duration > 45)
        return "Kling 4.5 时长须为 3-45 秒整数";
    }
    if (isPixVerse) {
      if (mode !== "reference") return "PixVerse V7 仅支持全能参考模式";
      if (media.some((m) => m.type === "file" || m.type === "link"))
        return "PixVerse V7 不支持文档或网页链接素材，请先移除";
      if (media.length === 0)
        return "PixVerse V7 请至少上传 1 个参考素材（图片/视频/音频）";
      if (!prompt.trim()) return "PixVerse V7 必须填写提示词";
      if (!Number.isInteger(duration) || duration < 3 || duration > 60)
        return "PixVerse V7 时长须为 3-60 秒整数";
      if (ratio === "adaptive" && media.every((m) => m.type === "reference_audio"))
        return "PixVerse V7 纯音频参考不支持自适应比例，请选择具体宽高比";
    }
    if (mode === "frames" && !media.some((m) => m.type === "first_frame"))
      return "首尾帧模式请先上传首帧图片";
    if (isHappyWan && media.some((m) => m.type === "file" || m.type === "link"))
      return "HappyWan 不支持文档或网页链接，请先移除";
    if (mode === "text" && !prompt.trim())
      return "文生视频模式请填写提示词";
    if (!prompt.trim() && media.length === 0)
      return "提示词与素材至少填写一项";
    return null;
  }

  async function handleSubmit() {
    const err = validate();
    if (err || submitting || anyUploading || !currentConvId) {
      setSubmitError(err ?? (currentConvId ? "" : "对话加载中，请稍候"));
      return;
    }
    setSubmitting(true);
    setSubmitError("");
    try {
      const res = await fetch("/api/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: currentConvId,
          creationType,
          mode: isPixVerse ? "reference" : isKling && mode === "reference" ? "text" : mode,
          prompt: prompt.trim() || undefined,
          mediaIds: collectMedia(),
          model,
          ratio,
          resolution,
          duration: isKling || isPixVerse ? duration : smartDuration ? -1 : duration,
          audio: isKling ? true : audio,
          count,
          seed: isHappyWan || isKling ? undefined : seed.trim() || undefined,
          promptExtend: isHappyWan || isKling || isPixVerse ? false : promptExtend,
          watermark,
          imageSize,
          imageQuality,
          imageOutputFormat,
          imageComplexity,
          imageFrameCount,
          imageFrameDurationMs,
          imageBackground,
          imageAspectRatio,
          imageLayerCount,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSubmitError(data.error ?? "提交失败");
      } else {
        // 提交成功后保留创作区全部内容（prompt/素材/参数不动）
        showToast(count > 1 ? `已提交 ${count} 个生成任务` : "任务提交成功");
        await refresh();
        // 最新任务在历史流最底部，滚动过去让用户看到排队/生成状态
        setTimeout(() => scrollToBottom(), 100);
      }
    } catch {
      setSubmitError("网络错误，提交失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(id: string) {
    const res = await fetch(`/api/generations/${id}`, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error ?? "删除失败"); // 生成中任务后端会拒删
      return;
    }
    await refresh();
  }

  /** 人工重试失败/结果未知的任务（后端置 queued 重新派发，会重新计费） */
  async function handleRetry(id: string) {
    const res = await fetch(`/api/generations/${id}/retry`, { method: "POST" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error ?? "重试失败");
      return;
    }
    showToast("已重新提交");
    await refresh();
  }

  /** Kling 480P 样片转 1080P 正片（新建独立计费任务，提示词/素材/时长/比例沿用样片） */
  async function handleConvertDraft(task: GenerationTask) {
    const duration = task.params.duration;
    const cost = (duration * 1.5).toFixed(1);
    if (
      !window.confirm(
        `将该 480P 样片转为 1080P 正片？\n沿用样片的提示词、素材、时长（${duration} 秒）与宽高比，按 1080P 单价 1.5 元/秒 计费（约 ${cost} 元）。样片本身保留不删除。`
      )
    ) {
      return;
    }
    try {
      const res = await fetch(`/api/generations/${task.id}/convert-draft`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data.error ?? "提交转正任务失败");
        return;
      }
      showToast("已提交 1080P 正片任务");
      await refresh();
      setTimeout(() => scrollToBottom(), 100);
    } catch {
      showToast("网络错误，提交失败");
    }
  }

  /** 清空 prompt（编辑器 DOM + state），素材芯片与参数不动 */
  function clearPrompt() {
    if (editorRef.current) editorRef.current.innerHTML = "";
    setPrompt("");
    savedRangeRef.current = null;
    editorRef.current?.focus();
  }

  /** 「重新编辑」：把记录的完整参数与素材覆盖回创作区 */
  async function handleReEdit(task: GenerationTask) {
    const p = task.params;
    setCreationType(task.creationType);
    setMode(task.creationType === "image" ? "reference" : p.mode);
    setModel(p.model);
    setRatio(p.ratio);
    setResolution(p.resolution);
    setImageSize(p.imageSize ?? "1536x1024");
    setImageQuality(p.imageQuality ?? "high");
    setImageOutputFormat(p.imageOutputFormat ?? "png");
    setImageComplexity(p.imageComplexity ?? "high");
    setImageFrameCount(p.imageFrameCount ?? 9);
    setImageFrameDurationMs(p.imageFrameDurationMs ?? 200);
    setImageBackground(p.imageBackground ?? "auto");
    setImageAspectRatio(p.imageAspectRatio ?? "1:1");
    setImageLayerCount(p.imageLayerCount ?? 0);
    setSmartDuration(p.duration === -1);
    if (p.duration !== -1) setDuration(p.duration);
    setAudio(p.audio);
    setSeed(p.seed !== undefined ? String(p.seed) : "");
    setPromptExtend(p.promptExtend);
    setWatermark(p.watermark);

    // 批量重签 media 的 OSS key（签名 URL 会过期，需现签）
    const ossKeys = p.media.filter((m) => m.key).map((m) => m.key!);
    let urls: Record<string, string> = {};
    if (ossKeys.length > 0) {
      try {
        const res = await fetch("/api/assets/sign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ keys: ossKeys }),
        });
        const data = await res.json();
        if (!res.ok) {
          // 签名失败不阻断恢复（芯片结构仍在），但要可见
          console.error("[重新编辑] 素材重签失败：", data);
          setSubmitError("素材预览图重签失败，参数与 prompt 已恢复，缩略图可能缺失");
        }
        urls = data.urls ?? {};
      } catch (err) {
        console.error("[重新编辑] 素材重签异常：", err);
        setSubmitError("素材预览图重签异常，参数与 prompt 已恢复，缩略图可能缺失");
      }
    }

    const kindOf = (t: MediaType): UploadKind =>
      t === "reference_video"
        ? "video"
        : t === "reference_audio"
          ? "audio"
          : t === "file"
            ? "doc"
            : "image";
    const chips: Chip[] = p.media.map((m) =>
      m.type === "link"
        ? {
            key: `c${++chipSeq}`,
            kind: "link" as const,
            status: "ready" as const,
            linkUrl: m.url,
          }
        : {
            key: `c${++chipSeq}`,
            kind: kindOf(m.type),
            status: "ready" as const,
            record: {
              key: m.key!,
              kind: kindOf(m.type),
              name: m.key!.split("/").pop() ?? m.key!,
              size: 0,
              lastModified: "",
              url: urls[m.key!] ?? "",
            },
          }
    );

    if (p.mode === "frames") {
      // 首尾帧按 type 回填两个槽位
      setRefChips([]);
      const first = p.media.findIndex((m) => m.type === "first_frame");
      const last = p.media.findIndex((m) => m.type === "last_frame");
      setFirstFrame(first >= 0 ? chips[first] : null);
      setLastFrame(last >= 0 ? chips[last] : null);
    } else {
      setRefChips(chips);
      setFirstFrame(null);
      setLastFrame(null);
    }

    // prompt 走 rebuildEditor：文本中的 图N 标记变回药丸
    const text = p.prompt ?? "";
    setPrompt(text);
    if (editorRef.current) {
      rebuildEditor(editorRef.current, text, p.mode === "frames" ? [] : chips);
    }

    // 平滑滚动到创作区并聚焦编辑器
    window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
    setTimeout(() => editorRef.current?.focus(), 400);
  }

  const toolBtn = pillCls; // 工具栏胶囊统一配色
  const submitBlocked = !!validate() || submitting || anyUploading;

  const currentCreationType =
    CREATION_TYPES.find((c) => c.value === creationType) ?? CREATION_TYPES[0];
  // 模型列表按创作类型过滤（图片类型为 GPT Image 系列）
  const modelOptions = isImage ? IMAGE_MODELS : MODELS;
  const currentModel = modelOptions.find((m) => m.value === model) ?? modelOptions[0];
  const imageQualityOptions = supportsFiveImageQualities(model)
    ? IMAGE_QUALITIES
    : IMAGE_QUALITIES.slice(0, 3);
  const videoModes = isKling ? KLING_MODES : isPixVerse ? PIXVERSE_MODES : MODES;
  const currentMode =
    videoModes.find((m) => m.value === mode) ?? videoModes[0];

  /** 切换创作类型：普通模式视频/图片草稿按 draftKey 分存（切走保存、切来恢复/继承，
   *  不再破坏性丢弃非图素材与首尾帧）；Agent 模式不动视频/图片参数（切回时原样恢复） */
  function switchCreationType(next: string) {
    if (next === creationType) {
      setOpenPop(null);
      return;
    }
    setCreationType(next);
    if (next === "agent") {
      // 切入 Agent 模式不回选快照/列表里的历史会话（否则「新对话→切 Agent」会跳到
      // 历史会话）：显示开场态；只有用户主动点左侧某个 Agent 会话才加载它
      setCurrentAgentSessionId(null);
      setAgentSessionSkill(null);
      setAgentRunning(false); // 开场态不锁输入
    }
    setOpenPop(null);
  }
  const currentRatioLabel =
    (isPixVerse ? PIXVERSE_RATIOS : RATIOS).find((r) => r.value === ratio)?.label ??
    ratio;

  /** 左侧「最近」合并列表：普通对话 + Agent 会话，按 updatedAt 倒序 */
  const recentItems = [
    ...conversations.map((c) => ({
      kind: "conv" as const,
      id: c.id,
      title: c.title,
      coverUrl: c.coverUrl,
      updatedAt: c.updatedAt,
    })),
    ...agentSessions.map((s) => ({
      kind: "agent" as const,
      id: s.id,
      title: s.title,
      coverUrl: null,
      updatedAt: s.updatedAt,
    })),
  ].sort((a, b) => b.updatedAt - a.updatedAt);

  /** 上传菜单单项 */
  function MenuItem({
    icon,
    label,
    used,
    limit,
    desc,
    disabled,
    onClick,
  }: {
    icon: ReactNode;
    label: string;
    used?: number;
    limit?: number;
    desc: string;
    disabled?: boolean;
    onClick: () => void;
  }) {
    const full = used !== undefined && limit !== undefined && used >= limit;
    return (
      <button
        disabled={disabled || full}
        onClick={onClick}
        className="flex w-full items-start gap-2.5 px-3 py-2 text-left transition hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-40"
      >
        <span className="mt-0.5 text-faint">{icon}</span>
        <span className="flex-1">
          <span className="flex items-center justify-between">
            <span className="text-sm text-ink">{label}</span>
            {used !== undefined && limit !== undefined && (
              <span className="text-xs text-faint">
                剩余{limit - used}/{limit}
              </span>
            )}
          </span>
          <span className="block text-xs text-faint">{desc}</span>
        </span>
      </button>
    );
  }

  /** 「参考媒体」菜单：混选上传 + 从资产库选择 */
  const mediaMenu = (
    <div className="w-72 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
      <MenuItem
        icon={<UploadIcon width={16} height={16} />}
        label="上传图片/视频/音频"
        desc={`可多选混选 · 图${videoMediaLimits.image - imgUsed}/${videoMediaLimits.image} · 视频${videoMediaLimits.video - vidUsed}/${videoMediaLimits.video} · 音频${videoMediaLimits.audio - audUsed}/${videoMediaLimits.audio}`}
        onClick={() => pickFile({ target: "reference", kind: "mixed" })}
      />
      <div className="mx-2 my-1 border-t border-hairline" />
      <MenuItem
        icon={<FolderIcon width={16} height={16} />}
        label="从资产库选择"
        desc="复用已上传的图片/视频/音频"
        onClick={() => openPicker(["image", "video", "audio"], "reference")}
      />
    </div>
  );

  /** 图片生成「参考图」菜单：仅图片、最多 5 张（有参考图走图生图，无则文生图） */
  const imageMenu = (
    <div className="w-72 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
      <MenuItem
        icon={<UploadIcon width={16} height={16} />}
        label="上传参考图"
        used={imgUsed}
        limit={imageRefLimit}
        desc={`可多选 · 最多 ${imageRefLimit} 张`}
        onClick={() => pickFile({ target: "reference", kind: "image" })}
      />
      <div className="mx-2 my-1 border-t border-hairline" />
      <MenuItem
        icon={<FolderIcon width={16} height={16} />}
        label="从资产库选择"
        desc="复用已上传的图片"
        onClick={() => openPicker(["image"], "reference")}
      />
    </div>
  );

  /** 「文件/链接」菜单：文档/网页链接（互斥）+ 从资产库选择 */
  const fileMenu = (
    <div className="w-72 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
      <MenuItem
        icon={<DocIcon width={16} height={16} />}
        label="上传文档"
        used={docUsed}
        limit={1}
        desc={linkUsed > 0 ? "与网页链接互斥" : "≤100MB · docx/pdf/txt/md 等"}
        disabled={linkUsed > 0}
        onClick={() => pickFile({ target: "reference", kind: "doc" })}
      />
      <MenuItem
        icon={<LinkIcon width={16} height={16} />}
        label="添加网页链接"
        used={linkUsed}
        limit={1}
        desc={docUsed > 0 ? "与文档互斥" : "粘贴一个公网 URL"}
        disabled={docUsed > 0}
        onClick={() => setOpenPop("link")}
      />
      <div className="mx-2 my-1 border-t border-hairline" />
      <MenuItem
        icon={<FolderIcon width={16} height={16} />}
        label="从资产库选择"
        desc="复用已上传的文档"
        disabled={linkUsed > 0}
        onClick={() => openPicker(["doc"], "reference")}
      />
    </div>
  );

  return (
    <div
      className={`min-h-screen bg-paper transition-[padding] ${
        convPanelOpen ? "pl-56" : ""
      }`}
    >
      {/* 左侧二级对话栏（生成页专用，可收起） */}
      {convPanelOpen ? (
        <aside className="fixed left-16 top-0 z-20 flex h-full w-56 flex-col border-r border-hairline bg-surface">
          <div className="flex items-center justify-between px-4 pb-1 pt-4">
            <span className="text-sm font-semibold text-ink">开启创作</span>
            <button
              onClick={() => setConvPanelOpen(false)}
              title="收起"
              className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition hover:bg-paper hover:text-muted"
            >
              <CollapseIcon width={14} height={14} />
            </button>
          </div>
          <button
            onClick={() => void createConversation()}
            className="mx-3 mb-2 flex items-center justify-center gap-1.5 rounded-xl bg-ink py-2 text-sm text-surface transition hover:bg-ink/85"
          >
            <PlusIcon width={14} height={14} /> 新对话
          </button>
          <div className="flex-1 overflow-y-auto px-2 pb-2">
            <p className="px-2 py-1 text-[11px] font-medium uppercase tracking-wider text-faint">最近</p>
            {recentItems.map((item) =>
              item.kind === "agent" ? (
                /* Agent 会话：机器人图标占位（封面右下角 Agent 角标，不占标题行）；
                   删除按钮与普通对话同款 hover 出现（MVP 起已支持删除端点） */
                <div
                  key={`a${item.id}`}
                  onClick={() => {
                    setCreationType("agent");
                    setCurrentAgentSessionId(item.id);
                  }}
                  className={`group mb-1 flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition ${
                    isAgent && currentAgentSessionId === item.id
                      ? "bg-accent-soft"
                      : "hover:bg-paper"
                  }`}
                >
                  <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-paper text-faint">
                    <BotIcon width={16} height={16} />
                    <span className="absolute -bottom-1 -right-1 rounded bg-accent-soft px-0.5 text-[9px] font-medium leading-3 text-accent">
                      Agent
                    </span>
                  </span>
                  <span
                    className={`flex-1 truncate text-sm ${
                      isAgent && currentAgentSessionId === item.id
                        ? "font-medium text-ink"
                        : "text-muted"
                    }`}
                  >
                    {item.title}
                  </span>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      void deleteAgentSession(item.id);
                    }}
                    title="删除会话"
                    className="hidden shrink-0 text-faint transition hover:text-danger group-hover:block"
                  >
                    <CloseIcon width={12} height={12} />
                  </button>
                </div>
              ) : (
              <div
                key={`c${item.id}`}
                onClick={() => {
                  // 从 Agent 会话切回普通对话时回到视频模式（原视频/图片选择不可考，取默认）
                  if (isAgent) setCreationType("video");
                  setCurrentConvId(item.id);
                }}
                className={`group mb-1 flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition ${
                  currentConvId === item.id && !isAgent
                    ? "bg-accent-soft"
                    : "hover:bg-paper"
                }`}
              >
                {/* 封面：视频用 video 抓首帧；无封面或加载失败显示默认图 */}
                <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-paper text-sm">
                  <CoverThumb url={item.coverUrl} />
                </span>
                <span
                  className={`flex-1 truncate text-sm ${
                    currentConvId === item.id && !isAgent
                      ? "font-medium text-ink"
                      : "text-muted"
                  }`}
                >
                  {item.title}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    void deleteConversation(item.id);
                  }}
                  title="删除对话"
                  className="hidden shrink-0 text-faint transition hover:text-danger group-hover:block"
                >
                  <CloseIcon width={12} height={12} />
                </button>
              </div>
              )
            )}
          </div>
        </aside>
      ) : (
        /* 收起后留一个展开按钮 */
        <button
          onClick={() => setConvPanelOpen(true)}
          title="展开对话栏"
          className="fixed left-[4.75rem] top-2.5 z-40 flex h-7 w-7 items-center justify-center rounded-lg border border-hairline bg-surface text-faint shadow-sm transition hover:text-accent"
        >
          <ExpandIcon width={14} height={14} />
        </button>
      )}
      {/* 顶部细 header */}
      <header className="sticky top-0 z-30 border-b border-hairline bg-paper/80 backdrop-blur">
        <div className="mx-auto flex h-12 max-w-5xl items-center justify-between px-6">
          <span className="spectrum-text font-display select-none text-lg">LuminaFlow</span>
          <span className="flex items-center gap-2 font-mono text-xs text-muted">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-success" />
            运行 {stats.running}/{stats.maxConcurrency} · 排队 {stats.queued}
          </span>
        </div>
      </header>

      {/* hero 区（非 main：页面唯一的 main 是底部生成历史） */}
      <div className="mx-auto w-full max-w-5xl px-6">
        <div className="mb-8 mt-10">
          <h1 className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="spectrum-text font-display text-4xl leading-none">LuminaFlow</span>
            <span className="text-sm text-muted">让我们一起，慢慢发光</span>
          </h1>
        </div>
      </div>

      {/* composer 固定在视口底部（带透明→背景色渐变衬底，宽度与主列一致） */}
      {/* 外层与衬底 pointer-events-none：否则覆盖在历史卡片上方会拦截卡片点击；仅卡片本体可交互 */}
      <div
        className={`pointer-events-none fixed bottom-0 right-0 z-30 ${
          convPanelOpen ? "left-72" : "left-16"
        }`}
      >
        {/* 回到底部：吸附在 composer 卡片右侧外沿（calc 锚定内容列右缘，跟随对话栏开合） */}
        {showToBottom && (
          <button
            onClick={() => scrollToBottom()}
            className="spectrum animate-pop pointer-events-auto absolute bottom-[23rem] right-[calc(50%_-_31rem)] z-40 flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium text-white shadow-md shadow-accent/30 transition hover:scale-105 active:scale-95"
          >
            <ArrowUpIcon width={12} height={12} className="rotate-180" />
            回到底部
          </button>
        )}
        <div className="pointer-events-none mx-auto w-full max-w-5xl bg-gradient-to-t from-paper via-paper/95 to-transparent px-6 pb-4 pt-12">
        {/* composer 大圆角卡片（光谱渐变描边光晕） */}
        <div className="pointer-events-auto rounded-[28px] spectrum-border p-[1.5px] shadow-[0_8px_40px_-12px_rgba(124,99,242,0.25)] transition-shadow duration-200 focus-within:shadow-[0_10px_48px_-8px_rgba(124,99,242,0.5)]">
          <div className="rounded-[27px] bg-surface p-4">
            {isAgent ? (
              /* Agent 模式：消息输入 + 技能/偏好/图片附件（发送经 agentSendRef 桥到 AgentPanel） */
              <AgentComposer
                skill={agentSkill}
                onSkillChange={setAgentSkill}
                prefs={agentPrefs}
                onPrefsChange={setAgentPrefs}
                draftKey={draftKey}
                onSend={(input) =>
                  agentSendRef.current?.(input) ?? Promise.resolve(false)
                }
                onToast={showToast}
                onSwitchCreationType={switchCreationType}
                hasSession={currentAgentSessionId !== null}
                locked={currentAgentSessionId !== null && agentRunning}
                sessionSkillSlug={agentSessionSkill}
                onSessionSkillSynced={setAgentSessionSkill}
              />
            ) : (
            <>
            {/* 素材区：全能模式双 tab 芯片 + 已上传素材；图片生成仅参考图（≤5 张） */}
            {(mode === "reference" || isImage) && (
              <div className="mb-3 flex flex-wrap items-center gap-2">
                {isImage ? (
                  <div className="relative" data-pop>
                    <button
                      onClick={() =>
                        setOpenPop(openPop === "uploadMedia" ? null : "uploadMedia")
                      }
                      className="flex h-14 items-center gap-2 rounded-2xl border border-dashed border-hairline bg-surface px-4 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
                    >
                      <PlusIcon width={16} height={16} /> 参考图
                      <span className="text-xs text-faint">{imgUsed}/{imageRefLimit}</span>
                    </button>
                    {openPop === "uploadMedia" && (
                      <div className="absolute left-0 top-full z-40 mt-2">
                        {imageMenu}
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="relative" data-pop>
                      <button
                        onClick={() =>
                          setOpenPop(openPop === "uploadMedia" ? null : "uploadMedia")
                        }
                        className="flex h-14 items-center gap-2 rounded-2xl border border-dashed border-hairline bg-surface px-4 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
                      >
                        <PlusIcon width={16} height={16} /> 参考媒体
                      </button>
                      {openPop === "uploadMedia" && (
                        <div className="absolute left-0 top-full z-40 mt-2">
                          {mediaMenu}
                        </div>
                      )}
                    </div>
                    {!isPixVerse && (
                      <div className="relative" data-pop>
                        <button
                          onClick={() =>
                            setOpenPop(openPop === "uploadFile" ? null : "uploadFile")
                          }
                          className="flex h-14 items-center gap-2 rounded-2xl border border-dashed border-hairline bg-surface px-4 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
                        >
                          <PaperclipIcon width={16} height={16} /> 文件/链接
                        </button>
                        {openPop === "uploadFile" && (
                          <div className="absolute left-0 top-full z-40 mt-2">
                            {fileMenu}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
                {refChips.map((chip) => {
                  const wide = chip.kind === "doc" || chip.kind === "link";
                  const label = chipLabel(chip);
                  return (
                    <div
                      key={chip.key}
                      className={`relative flex h-14 items-center justify-center overflow-hidden rounded-xl border border-hairline bg-paper animate-pop ${
                        wide ? "w-32 gap-1.5 px-2" : "w-14"
                      }`}
                      title={chip.record?.name ?? chip.linkUrl ?? chip.error}
                    >
                      <ChipThumb chip={chip} />
                      {wide && (
                        <span className="truncate text-[10px] text-muted">
                          {chip.kind === "doc"
                            ? (chip.record?.name ?? "上传中…")
                            : linkDomain(chip.linkUrl ?? "")}
                        </span>
                      )}
                      {label && (
                        <span className="absolute bottom-0 left-0 rounded-tr-md bg-ink/60 px-1 text-[10px] text-white">
                          {label}
                        </span>
                      )}
                      <button
                        onClick={() => removeRefChip(chip.key)}
                        className="absolute right-0 top-0 rounded-bl-md bg-ink/60 px-1 py-0.5 text-white hover:bg-ink/80"
                      >
                        <CloseIcon width={10} height={10} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {mode === "frames" && (
              <div className="mb-3 flex items-center gap-3">
                {(
                  [
                    ["first", "添加首帧", firstFrame, true],
                    ["last", "添加尾帧", lastFrame, false],
                  ] as const
                ).map(([target, label, chip, required]) => {
                  const pop: Pop = target === "first" ? "slotFirst" : "slotLast";
                  return (
                    <div
                      key={target}
                      data-pop className="relative flex h-20 w-32 items-center justify-center rounded-2xl border border-hairline bg-paper"
                    >
                      {chip ? (
                        <div className="absolute inset-0 overflow-hidden rounded-2xl">
                          <ChipThumb chip={chip} />
                          <button
                            onClick={() =>
                              target === "first"
                                ? setFirstFrame(null)
                                : setLastFrame(null)
                            }
                            className="absolute right-0 top-0 z-10 rounded-bl-md bg-ink/60 px-1 py-0.5 text-white hover:bg-ink/80"
                          >
                            <CloseIcon width={10} height={10} />
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            onClick={() =>
                              setOpenPop(openPop === pop ? null : pop)
                            }
                            className="flex h-full w-full flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-hairline text-faint hover:border-accent/60 hover:text-accent"
                          >
                            <PlusIcon width={18} height={18} />
                            <span className="text-xs">
                              {label}
                              {required ? "（必选）" : "（可选）"}
                            </span>
                          </button>
                          {openPop === pop && (
                            <div className="absolute left-0 top-full z-40 mt-2 w-44 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
                              <MenuItem
                                icon={<UploadIcon width={16} height={16} />}
                                label="本地上传"
                                desc="上传一张新图片"
                                onClick={() => pickFile({ target })}
                              />
                              <MenuItem
                                icon={<FolderIcon width={16} height={16} />}
                                label="从资产库选择"
                                desc="复用已上传的图片"
                                onClick={() => openPicker(["image"], target)}
                              />
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* prompt 输入（contentEditable 富文本：药丸内嵌、非受控） */}
            <div
              ref={editorRef}
              contentEditable
              suppressContentEditableWarning
              data-placeholder={
                isImage
                  ? `描述你想生成的图片，可添加参考图并用「图1」「图2」引用（最多 ${imageRefLimit} 张）`
                  : mode === "reference"
                    ? isPixVerse
                      ? "PixVerse 参考生视频：至少 1 个参考素材并描述画面，可用「图1」「视频1」「音频1」引用"
                      : "输入你的视频创作想法，可用「图1」「视频1」「音频1」引用素材"
                    : mode === "text"
                      ? "输入你的视频创作提示词（Kling 4.5 固定有声）"
                      : "输入你的内容…"
              }
              className="h-[11.5rem] max-h-[11.5rem] w-full overflow-y-auto whitespace-pre-wrap break-words px-1 py-2 text-[15px] leading-6 text-ink focus:outline-none"
              onInput={() => {
                // 键入 @ 后的首个 input：记录 @ 字符位置（供确认时替换）
                if (atPendingRef.current) {
                  atPendingRef.current = false;
                  const sel = window.getSelection();
                  if (sel && sel.rangeCount > 0) {
                    const r = sel.getRangeAt(0);
                    if (
                      r.startContainer.nodeType === Node.TEXT_NODE &&
                      r.startOffset > 0
                    ) {
                      const tn = r.startContainer as Text;
                      if (tn.textContent?.[r.startOffset - 1] === "@") {
                        atMarkRef.current = {
                          node: tn,
                          offset: r.startOffset - 1,
                        };
                        setAtCaretRect(charAnchorRect(tn, r.startOffset - 1));
                      }
                    }
                  }
                }
                // @ 被退格删除或被其他输入改变时：关闭弹层并清除触发状态
                if (openPop === "at" && atTypedRef.current) {
                  const mark = atMarkRef.current;
                  if (
                    !mark ||
                    !mark.node.parentNode ||
                    mark.node.textContent?.[mark.offset] !== "@"
                  ) {
                    atTypedRef.current = false;
                    atMarkRef.current = null;
                    setOpenPop(null);
                  }
                }
                syncPrompt();
              }}
              onPaste={(e) => {
                // 只插入纯文本：不触发 @ 弹层、不带入 HTML
                e.preventDefault();
                const text = e.clipboardData.getData("text/plain");
                if (text) {
                  document.execCommand("insertText", false, text);
                }
              }}
              onKeyDown={(e) => {
                // @ 弹层打开时：↑↓ 移动高亮 / Enter 确认 / Esc 关闭
                if (openPop === "at") {
                  const items = referenceableChips;
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    if (items.length > 0) {
                      setAtIndex(
                        (i) =>
                          (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) %
                          items.length
                      );
                    }
                    return;
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    const chip = items[atIndex];
                    if (chip) insertRef(chipLabel(chip)!);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    atTypedRef.current = false;
                    atMarkRef.current = null;
                    setOpenPop(null);
                    return;
                  }
                }
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              onMouseOver={(e) => {
                // 药丸悬停大预览（事件委托）
                const pill = (e.target as HTMLElement).closest?.("[data-token]");
                if (!pill) return;
                const label = (pill as HTMLElement).dataset.token!;
                const chip = refChips.find((c) => chipLabel(c) === label);
                if (!chip) return;
                const rect = (pill as HTMLElement).getBoundingClientRect();
                setPillPreview({
                  chip,
                  label,
                  anchor: {
                    left: rect.left,
                    bottom: window.innerHeight - rect.top + 6,
                  },
                });
              }}
              onMouseOut={(e) => {
                const pill = (e.target as HTMLElement).closest?.("[data-token]");
                if (!pill) return;
                // 仍在同一药丸内移动（子元素间切换）不关闭预览，防抖
                const to = e.relatedTarget as Node | null;
                if (to && (pill as HTMLElement).contains(to)) return;
                setPillPreview(null);
              }}
            />
            {pillPreview && (
              <PillPreview
                chip={pillPreview.chip}
                label={pillPreview.label}
                anchor={pillPreview.anchor}
              />
            )}

            {/* 底部工具栏：创作类型 → 模型 → 模式 → 格式组合 → @ → ⚙ → 提交 */}
            <div className="relative mt-1 flex flex-wrap items-center gap-1.5">
              {/* 创作类型（视频生成 / 图片生成） */}
              <div className="relative" data-pop>
                <button
                  onClick={() =>
                    setOpenPop(openPop === "creationType" ? null : "creationType")
                  }
                  className={toolBtn}
                >
                  {isAgent ? (
                    <BotIcon width={14} height={14} />
                  ) : isImage ? (
                    <ImageIcon width={14} height={14} />
                  ) : (
                    <VideoIcon width={14} height={14} />
                  )}
                  {currentCreationType.label}
                  <span className="text-xs text-faint">▾</span>
                </button>
                {openPop === "creationType" && (
                  <div className="absolute bottom-full left-0 z-40 mb-2 w-40 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
                    {CREATION_TYPES.map((c) => (
                      <button
                        key={c.value}
                        onClick={() => switchCreationType(c.value)}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted hover:bg-paper"
                      >
                        {c.value === "agent" ? (
                          <BotIcon width={14} height={14} />
                        ) : c.value === "image" ? (
                          <ImageIcon width={14} height={14} />
                        ) : (
                          <VideoIcon width={14} height={14} />
                        )}
                        {c.label}
                        {creationType === c.value && (
                          <span className="ml-auto text-accent">✓</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 模型选择 */}
              <div className="relative" data-pop>
                <button
                  onClick={() => setOpenPop(openPop === "model" ? null : "model")}
                  className={toolBtn}
                >
                  <SparkIcon width={13} height={13} className="text-accent" />
                  {currentModel.label}
                  <span className="text-xs text-faint">▾</span>
                </button>
                {openPop === "model" && (
                  <div className="absolute bottom-full left-0 z-40 mb-2 w-56 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
                    {modelOptions.map((m) => (
                      <button
                        key={m.value}
                        onClick={() => {
                          setModel(m.value);
                          if (
                            !m.value.startsWith("happywan") &&
                            !m.value.startsWith("kling/") &&
                            !m.value.startsWith("pixverse/") &&
                            duration > 30
                          ) {
                            setDuration(30);
                          }
                          if (
                            !supportsFiveImageQualities(m.value) &&
                            (imageQuality === "xhigh" || imageQuality === "max")
                          ) {
                            setImageQuality("high");
                          }
                          setOpenPop(null);
                        }}
                        className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-paper"
                      >
                        <span>
                          <span className="block text-sm text-ink">
                            {m.label}
                          </span>
                          {m.desc && (
                            <span className="block text-xs text-faint">
                              {m.desc}
                            </span>
                          )}
                        </span>
                        {model === m.value && (
                          <span className="text-accent">✓</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 模式切换（仅视频；图片生成不分模式） */}
              {!isImage && (
                <div className="relative" data-pop>
                <button
                  onClick={() => setOpenPop(openPop === "mode" ? null : "mode")}
                  className={toolBtn}
                >
                  {mode === "frames" ? (
                    <FilmIcon width={14} height={14} />
                  ) : (
                    <SparkIcon width={14} height={14} />
                  )}
                  {currentMode.label}
                  <span className="text-xs text-faint">▾</span>
                </button>
                {openPop === "mode" && (
                  <div className="absolute bottom-full left-0 z-40 mb-2 w-36 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
                    {videoModes.map((m) => (
                      <button
                        key={m.value}
                        onClick={() => switchMode(m.value)}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted hover:bg-paper"
                      >
                        {m.value === "frames" ? (
                          <FilmIcon width={14} height={14} />
                        ) : (
                          <SparkIcon width={14} height={14} />
                        )}
                        {m.label}
                        {mode === m.value && (
                          <span className="ml-auto text-accent">✓</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
                </div>
              )}

              {/* 比例+分辨率+时长+数量 组合控件（图片类型为 尺寸+质量+数量） */}
              <div className="relative" data-pop>
                <button
                  onClick={() =>
                    setOpenPop(openPop === "format" ? null : "format")
                  }
                  className={toolBtn}
                  title={isImage ? "尺寸 / 质量 / 输出格式 / 数量" : "比例 / 分辨率 / 时长 / 数量"}
                >
                  {isImage ? (
                    <>
                      <RatioIcon ratio={isNanoBanana(model) ? imageAspectRatio : ratioOfImageSize(imageSize)} />
                      {imageSize === "auto" ? "自动" : imageSize}
                      <span className="mx-0.5 text-faint/50">·</span>
                      {imageQuality}
                      <span className="mx-0.5 text-faint/50">·</span>
                      {imageOutputFormat.toUpperCase()}
                      <span className="mx-0.5 text-faint/50">·</span>
                      {count}
                    </>
                  ) : (
                    <>
                      <RatioIcon ratio={ratio} />
                      {currentRatioLabel}
                      <span className="mx-0.5 text-faint/50">·</span>
                      {resolution}
                      <span className="mx-0.5 text-faint/50">·</span>
                      {count}
                      <span className="mx-0.5 text-faint/50">·</span>
                      {smartDurationActive ? "智能" : `${duration}s`}
                    </>
                  )}
                </button>
                {openPop === "format" && !isImage && (
                  <div
                    className={`absolute bottom-full left-0 z-40 mb-2 rounded-2xl border border-hairline bg-surface p-4 shadow-xl animate-pop ${
                      isPixVerse ? "w-[30rem]" : "w-[26rem]"
                    }`}
                  >
                    {/* 选择比例 */}
                    <p className="mb-2 text-xs font-medium text-muted">
                      选择比例
                    </p>
                    <div className="mb-4 flex gap-1.5">
                      {(isPixVerse ? PIXVERSE_RATIOS : RATIOS).map((r) => (
                        <button
                          key={r.value}
                          onClick={() => setRatio(r.value)}
                          className={`flex flex-1 flex-col items-center gap-1.5 rounded-xl border py-2 transition ${
                            ratio === r.value
                              ? "border-accent bg-accent-soft text-accent"
                              : "border-hairline text-muted hover:border-faint"
                          }`}
                        >
                          <RatioIcon ratio={r.value} />
                          <span className="text-xs">{r.label}</span>
                        </button>
                      ))}
                    </div>
                    <GradientDash />
                    {/* 选择分辨率 */}
                    <p className="mb-2 text-xs font-medium text-muted">
                      选择分辨率
                    </p>
                    <div className="mb-4 flex gap-1.5">
                      {(isKling
                        ? KLING_RESOLUTIONS
                        : isPixVerse
                          ? PIXVERSE_RESOLUTIONS
                          : RESOLUTIONS
                      ).map((r) => (
                        <button
                          key={r}
                          onClick={() => setResolution(r)}
                          className={`flex-1 rounded-full border py-1.5 text-xs transition ${
                            resolution === r
                              ? "border-accent bg-accent-soft text-accent"
                              : "border-hairline text-muted hover:border-faint"
                          }`}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                    <GradientDash />
                    {/* 选择生成数量 */}
                    <p className="mb-2 text-xs font-medium text-muted">
                      选择生成数量
                    </p>
                    <div className="mb-4 flex gap-1.5">
                      {[1, 2, 3, 4].map((n) => (
                        <button
                          key={n}
                          onClick={() => setCount(n)}
                          className={`flex-1 rounded-full border py-1.5 text-xs transition ${
                            count === n
                              ? "border-accent bg-accent-soft text-accent"
                              : "border-hairline text-muted hover:border-faint"
                          }`}
                        >
                          {n}
                        </button>
                      ))}
                    </div>
                    <GradientDash />
                    {/* 选择生成时长 */}
                    <div className="mb-2 flex items-center justify-between">
                      <p className="text-xs font-medium text-muted">
                        选择生成时长
                      </p>
                      {/* 智能时长开关（Kling 4.5 / PixVerse V7 不支持，隐藏） */}
                      {!isKling && !isPixVerse && (
                        <button
                          onClick={() => setSmartDuration((v) => !v)}
                          className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ${
                            smartDuration
                              ? "bg-accent-soft text-accent"
                              : "bg-black/5 text-muted"
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              smartDuration ? "bg-accent" : "bg-faint"
                            }`}
                          />
                          智能时长
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <DurationSlider
                        value={duration}
                        min={videoDurationMin}
                        max={videoDurationMax}
                        disabled={smartDurationActive}
                        onChange={setDuration}
                      />
                      <div className="flex h-12 w-16 shrink-0 flex-col items-center justify-center rounded-xl bg-paper">
                        <span className="font-mono text-lg font-bold leading-none text-ink">
                          {smartDurationActive ? "智能" : duration}
                        </span>
                        {!smartDurationActive && (
                          <span className="text-[10px] text-faint">s</span>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* 图片格式弹层：尺寸区较宽，锚定工具栏行水平居中（相对 composer），而非偏向按钮右侧 */}
              {openPop === "format" && isImage && (
                <div
                  data-pop
                  className="absolute bottom-full left-1/2 z-40 mb-2 max-h-[75vh] w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-y-auto rounded-2xl border border-hairline bg-surface p-4 shadow-xl animate-pop"
                >
                  <p className="mb-2 text-xs font-medium text-muted">
                    选择尺寸
                    <span className="ml-1.5 font-normal text-faint">
                      直接作为生成尺寸（size 参数）
                    </span>
                  </p>
                  {isNanoBanana(model) ? (
                    <div className="mb-4">
                      <div className="mb-3 flex gap-1.5">
                        {NANO_IMAGE_SIZES.map((size) => (
                          <button
                            key={size}
                            disabled={imageOutputFormat === "svg" && size !== "1K"}
                            onClick={() => setImageSize(size)}
                            className={`flex-1 rounded-full border py-1.5 font-mono text-xs transition disabled:opacity-40 ${
                              imageSize === size
                                ? "border-accent bg-accent-soft text-accent"
                                : "border-hairline text-muted hover:border-faint"
                            }`}
                          >
                            {size}
                          </button>
                        ))}
                      </div>
                      <div className="grid max-w-2xl grid-cols-7 gap-1.5">
                        {NANO_ASPECT_RATIOS.map((value) => (
                          <button
                            key={value}
                            disabled={imageOutputFormat === "svg"}
                            onClick={() => setImageAspectRatio(value)}
                            className={`rounded-lg border py-1.5 font-mono text-xs transition disabled:opacity-40 ${
                              imageAspectRatio === value
                                ? "border-accent bg-accent-soft text-accent"
                                : "border-hairline text-muted hover:border-faint"
                            }`}
                          >
                            {value}
                          </button>
                        ))}
                      </div>
                      {imageOutputFormat === "svg" && (
                        <p className="mt-2 text-xs text-faint">分层 SVG 固定按 1K 计费，构图由提示词决定</p>
                      )}
                    </div>
                  ) : isGif && model !== "gpt-image-2.6-web" ? (
                    <div className="mb-4 flex gap-1.5">
                      {VIP_GIF_SIZES.map((size) => (
                        <button
                          key={size}
                          onClick={() => setImageSize(size)}
                          className={`rounded-full border px-3 py-1.5 font-mono text-xs transition ${
                            imageSize === size
                              ? "border-accent bg-accent-soft text-accent"
                              : "border-hairline text-muted hover:border-faint"
                          }`}
                        >
                          {size}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="mb-4 overflow-x-auto">
                      {RES_TIER_LABELS.map((tier, ti) => (
                        <div key={tier} className="mb-1.5 flex items-center gap-1.5">
                          <span className="w-8 shrink-0 text-xs font-medium text-faint">
                            {tier}
                          </span>
                          {IMAGE_RESOLUTION_ROWS.map((row) => {
                            const dim = row.tiers[ti];
                            const size = dim.replace("×", "x");
                            return (
                              <button
                                key={row.ratio}
                                onClick={() => setImageSize(size)}
                                className={`flex w-16 shrink-0 flex-col items-center gap-0.5 rounded-xl border py-1.5 transition ${
                                  imageSize === size
                                    ? "border-accent bg-accent-soft text-accent"
                                    : "border-hairline text-muted hover:border-faint"
                                }`}
                              >
                                <span className="text-xs">{row.ratio}</span>
                                <span className="font-mono text-[10px] text-faint">{dim}</span>
                              </button>
                            );
                          })}
                        </div>
                      ))}
                      {!isGif && (
                        <div className="mt-2 flex gap-1.5">
                          <button
                            onClick={() => setImageSize("auto")}
                            className={`rounded-full border px-3 py-1.5 text-xs transition ${
                              imageSize === "auto"
                                ? "border-accent bg-accent-soft text-accent"
                                : "border-hairline text-muted hover:border-faint"
                            }`}
                          >
                            自动 auto（由模型判断）
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                  {!isNanoBanana(model) && (
                    <>
                      <GradientDash />
                      <p className="mb-2 text-xs font-medium text-muted">选择质量</p>
                      <div className="mb-4 flex gap-1.5">
                        {imageQualityOptions.map((q) => (
                          <button
                            key={q}
                            onClick={() => setImageQuality(q)}
                            className={`flex-1 rounded-full border py-1.5 text-xs transition ${
                              imageQuality === q
                                ? "border-accent bg-accent-soft text-accent"
                                : "border-hairline text-muted hover:border-faint"
                            }`}
                          >
                            {q}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <GradientDash />
                  <p className="mb-2 text-xs font-medium text-muted">输出格式</p>
                  <div className="mb-4 flex gap-1.5">
                    {imageFormatsOf(model).map((format) => {
                      const disabled =
                        model === "gpt-image-2.6-web" && hasImageRefs && format === "svg";
                      return (
                        <button
                          key={format}
                          disabled={disabled}
                          title={disabled ? "SVG 仅支持文生图；图生图可使用 GIF" : undefined}
                          onClick={() => setImageOutputFormat(format)}
                          className={`flex-1 rounded-full border px-3 py-1.5 text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${
                            imageOutputFormat === format
                              ? "border-accent bg-accent-soft text-accent"
                              : "border-hairline text-muted hover:border-faint"
                          }`}
                        >
                          {IMAGE_FORMAT_LABELS[format]}
                        </button>
                      );
                    })}
                  </div>
                  {(isImage26(model) || isNanoBanana(model)) && (
                    <>
                      <GradientDash />
                      <p className="mb-2 text-xs font-medium text-muted">
                        {isNanoBanana(model) ? "思考级别" : "规划力度"}
                        <span className="ml-1.5 font-normal text-faint">
                          {isNanoBanana(model) ? "thinkingLevel（不影响价格）" : "complexity（独立于质量）"}
                        </span>
                      </p>
                      <div className="mb-4 flex gap-1.5">
                        {(isNanoBanana(model) ? NANO_THINKING_LEVELS : IMAGE_COMPLEXITIES).map((value) => (
                          <button
                            key={value}
                            onClick={() => setImageComplexity(value)}
                            className={`flex-1 rounded-full border py-1.5 text-xs transition ${
                              imageComplexity === value
                                ? "border-accent bg-accent-soft text-accent"
                                : "border-hairline text-muted hover:border-faint"
                            }`}
                          >
                            {value}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {imageOutputFormat === "png" && supportsTransparentImage(model) && (
                    <>
                      <GradientDash />
                      <p className="mb-2 text-xs font-medium text-muted">图片背景</p>
                      <div className="mb-4 flex gap-1.5">
                        {(isNanoBanana(model)
                          ? (["auto", "transparent", "opaque"] as const)
                          : (["auto", "transparent"] as const)
                        ).map((value) => (
                          <button
                            key={value}
                            onClick={() => setImageBackground(value)}
                            className={`flex-1 rounded-full border py-1.5 text-xs transition ${
                              imageBackground === value
                                ? "border-accent bg-accent-soft text-accent"
                                : "border-hairline text-muted hover:border-faint"
                            }`}
                          >
                            {value === "auto" ? "默认" : value === "opaque" ? "不透明" : "透明背景"}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {isNanoBanana(model) && imageOutputFormat !== "svg" && (
                    <>
                      <GradientDash />
                      <p className="mb-2 text-xs font-medium text-muted">位图分层</p>
                      <div className="mb-2 flex gap-1.5">
                        {[0, 3, 4, 5, 6].map((value) => (
                          <button
                            key={value}
                            onClick={() => setImageLayerCount(value)}
                            className={`flex-1 rounded-full border py-1.5 text-xs transition ${
                              imageLayerCount === value
                                ? "border-accent bg-accent-soft text-accent"
                                : "border-hairline text-muted hover:border-faint"
                            }`}
                          >
                            {value === 0 ? "关闭" : `${value} 层`}
                          </button>
                        ))}
                      </div>
                      <p className="mb-4 text-xs text-faint">
                        返回 1 张重绘背景 + 透明 PNG 图层；每张都计费，非矢量分层
                      </p>
                    </>
                  )}
                  {isGif && (
                    <>
                      <GradientDash />
                      <div className="mb-4 grid grid-cols-2 gap-3">
                        <label className="text-xs font-medium text-muted">
                          GIF 帧数（2-{maxGifFrames}）
                          <input
                            type="number"
                            min={2}
                            max={maxGifFrames}
                            value={imageFrameCount}
                            onChange={(e) => setImageFrameCount(Number(e.target.value))}
                            className="mt-2 w-full rounded-xl border border-hairline bg-paper px-3 py-2 font-mono text-sm text-ink outline-none focus:border-accent"
                          />
                        </label>
                        <label className="text-xs font-medium text-muted">
                          每帧时长（ms）
                          <input
                            type="number"
                            min={20}
                            max={model === "gpt-image-2.6-web" ? 2000 : undefined}
                            step={20}
                            value={imageFrameDurationMs}
                            onChange={(e) => setImageFrameDurationMs(Number(e.target.value))}
                            className="mt-2 w-full rounded-xl border border-hairline bg-paper px-3 py-2 font-mono text-sm text-ink outline-none focus:border-accent"
                          />
                        </label>
                      </div>
                    </>
                  )}
                  <GradientDash />
                  <p className="mb-2 text-xs font-medium text-muted">选择生成数量</p>
                  <div className="flex gap-1.5">
                    {[1, 2, 3, 4].map((n) => (
                      <button
                        key={n}
                        onClick={() => setCount(n)}
                        className={`flex-1 rounded-full border py-1.5 text-xs transition ${
                          count === n
                            ? "border-accent bg-accent-soft text-accent"
                            : "border-hairline text-muted hover:border-faint"
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* @ 引用素材（全能模式；图片生成的参考图同样按「图N」引用，
                  multipart 图片顺序与编号一致：图1=第 1 张参考图） */}
              {mode === "reference" && (
                <div className="relative" data-pop>
                  <button
                    ref={atButtonRef}
                    onClick={() => {
                      atTypedRef.current = false;
                      atMarkRef.current = null;
                      atHoverReadyRef.current = false;
                      setAtTrigger("button");
                      setAtCaretRect(null);
                      setAtIndex(0);
                      setOpenPop(openPop === "at" ? null : "at");
                    }}
                    className={toolBtn}
                    title="引用素材"
                  >
                    @
                  </button>
                  {openPop === "at" &&
                    createPortal(
                      <div
                        ref={atPopRef}
                        data-pop
                        style={{
                          position: "fixed",
                          left: 0,
                          top: 0,
                          zIndex: 100,
                          visibility: "hidden",
                        }}
                        className="w-72 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop"
                      >
                        {referenceableChips.length === 0 ? (
                          <p className="px-3 py-3 text-sm text-faint">
                            请先添加参考素材
                          </p>
                        ) : (
                          <div
                            ref={atListRef}
                            className="max-h-64 overflow-y-auto"
                            onMouseMove={() => {
                              atHoverReadyRef.current = true;
                            }}
                          >
                            {referenceableChips.map((chip, i) => (
                              <button
                                key={chip.key}
                                onMouseEnter={() => {
                                  if (atHoverReadyRef.current) setAtIndex(i);
                                }}
                                onClick={() => insertRef(chipLabel(chip)!)}
                                className={`flex w-full items-center gap-2 px-3 py-2 text-left transition ${
                                  i === atIndex
                                    ? "bg-accent-soft text-accent"
                                    : "hover:bg-accent-soft/60"
                                }`}
                              >
                                <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-md border border-hairline bg-paper">
                                  <ChipThumb chip={chip} />
                                </span>
                                <span className="rounded bg-black/5 px-1.5 py-0.5 text-xs font-medium text-muted">
                                  {chipLabel(chip)}
                                </span>
                                <span className="truncate text-xs text-faint">
                                  {chip.record?.name}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>,
                      document.body
                    )}
                </div>
              )}

              <div className="ml-auto flex items-center gap-1.5">
                {/* 清空 prompt（有内容才可点；素材芯片与参数不动） */}
                <button
                  onClick={clearPrompt}
                  disabled={!prompt.trim()}
                  className={`${pillCls} text-xs disabled:cursor-not-allowed disabled:opacity-40`}
                >
                  清空
                </button>
                {/* 高级参数（仅视频；图片生成无这些选项） */}
                {!isImage && (
                <div className="relative" data-pop>
                  <button
                    onClick={() =>
                      setOpenPop(openPop === "settings" ? null : "settings")
                    }
                    className={toolBtn}
                    title="高级参数"
                  >
                    <SettingsIcon width={15} height={15} />
                  </button>
                  {openPop === "settings" && (
                    <div className="absolute bottom-full right-0 z-40 mb-2 w-64 rounded-2xl border border-hairline bg-surface p-4 shadow-xl animate-pop">
                      <div className="flex flex-col gap-4">
                        {isKling ? (
                          <p className="text-xs text-muted">
                            Kling 4.5 固定音画同出（生成有声视频）
                          </p>
                        ) : (
                          <label className="flex cursor-pointer items-center gap-2 text-sm text-muted">
                            <input
                              type="checkbox"
                              checked={audio}
                              onChange={(e) => setAudio(e.target.checked)}
                              className="h-4 w-4 accent-accent"
                            />
                            声音（默认开启，生成音轨）
                          </label>
                        )}
                        {!isHappyWan && !isKling && (
                          <label className="block text-xs font-medium text-muted">
                            随机种子
                            <input
                              value={seed}
                              onChange={(e) => setSeed(e.target.value)}
                              placeholder="留空则随机"
                              className="mt-1.5 w-full rounded-lg border border-hairline px-2 py-1.5 text-sm font-normal text-ink focus:border-accent focus:outline-none"
                            />
                          </label>
                        )}
                        {!isHappyWan && !isKling && !isPixVerse && (
                          <label className="flex cursor-pointer items-center gap-2 text-sm text-muted">
                            <input
                              type="checkbox"
                              checked={promptExtend}
                              onChange={(e) => setPromptExtend(e.target.checked)}
                              className="h-4 w-4 accent-accent"
                            />
                            智能改写
                          </label>
                        )}
                        <label className="flex cursor-pointer items-center gap-2 text-sm text-muted">
                          <input
                            type="checkbox"
                            checked={watermark}
                            onChange={(e) => setWatermark(e.target.checked)}
                            className="h-4 w-4 accent-accent"
                          />
                          添加水印
                        </label>
                      </div>
                    </div>
                  )}
                </div>
                )}

                {/* 提交按钮 */}
                <button
                  onClick={() => void handleSubmit()}
                  disabled={submitBlocked}
                  title={validate() ?? "生成"}
                  className="spectrum flex h-10 w-10 items-center justify-center rounded-full text-white shadow-md shadow-accent/30 transition hover:scale-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:scale-100"
                >
                  <ArrowUpIcon width={18} height={18} />
                </button>
              </div>
            </div>

            {submitError && (
              <p className="mt-2 text-sm text-danger">{submitError}</p>
            )}
            </>
            )}
          </div>
        </div>
        </div>
      </div>

      {/* Agent 模式：主区域切换为 Agent 会话面板；否则为生成历史 */}
      {isAgent ? (
        <AgentPanel
          key={currentAgentSessionId ?? "none"}
          sessionId={currentAgentSessionId}
          skill={agentSkill}
          onToast={showToast}
          onSessionCreated={(id) => setCurrentAgentSessionId(id)}
          onSessionsChanged={handleAgentSessionsChanged}
          onNewSession={() => {
            setCurrentAgentSessionId(null);
            setAgentSessionSkill(null);
            setAgentRunning(false);
          }}
          registerSend={registerAgentSend}
          onSessionLoaded={handleAgentSessionLoaded}
          onRunningChange={setAgentRunning}
        />
      ) : (
      /* 生成历史（底部留白约 340px，避免被固定 composer 遮挡） */
      <main className="mx-auto w-full max-w-5xl px-6 pb-[340px]">
        <div className="mt-10">
          <h2 className="mb-4 text-sm font-semibold text-muted">
            生成历史
          </h2>
          {tasks.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center gap-2 text-faint">
              <VideoIcon width={36} height={36} className="text-faint" />
              <p className="text-sm">还没有生成记录</p>
              <p className="text-xs text-faint">在下方输入创作想法，提交第一个生成任务</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {/* API 返回新→旧，展示按旧→新：最新任务排在最底部，提交后一眼可见 */}
              {[...tasks].reverse().map((t) => (
                <TaskCard
                  key={t.id}
                  task={t}
                  signMap={signMap}
                  onDelete={handleDelete}
                  onReEdit={(task) => void handleReEdit(task)}
                  onRetry={(id) => void handleRetry(id)}
                  onConvertDraft={(task) => void handleConvertDraft(task)}
                  onPlay={(task) => {
                    // 打开详情弹窗前暂停页面上所有视频，只让弹窗里的播放
                    document.querySelectorAll("video").forEach((v) => v.pause());
                    setDetailImageIndex(0);
                    setDetailTask(task);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </main>
      )}

      {/* 添加网页链接弹层 */}
      {openPop === "link" && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20">
          <div className="w-96 rounded-2xl bg-surface p-5 shadow-2xl animate-pop">
            <h3 className="mb-3 text-sm font-semibold text-ink">
              添加网页链接
            </h3>
            <input
              autoFocus
              value={linkInput}
              onChange={(e) => {
                setLinkInput(e.target.value);
                setLinkError("");
              }}
              onKeyDown={(e) => e.key === "Enter" && addLink()}
              placeholder="https://example.com/page"
              className="w-full rounded-lg border border-hairline px-3 py-2 text-sm focus:border-accent focus:outline-none"
            />
            {linkError && (
              <p className="mt-1.5 text-xs text-danger">{linkError}</p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => {
                  setOpenPop(null);
                  setLinkInput("");
                  setLinkError("");
                }}
                className="rounded-full px-4 py-1.5 text-sm text-muted hover:bg-paper"
              >
                取消
              </button>
              <button
                onClick={addLink}
                className="rounded-full bg-ink px-4 py-1.5 text-sm text-surface hover:bg-ink/85"
              >
                添加
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 轻提示（提交成功等，2.5s 自动消失，浮在 composer 上方） */}
      {toast && (
        <div className="fixed bottom-44 left-1/2 z-50 -translate-x-1/2 rounded-full bg-ink/90 px-4 py-2 text-sm text-white shadow-lg animate-pop">
          {toast}
        </div>
      )}

      {/* 详情弹窗（左大产物 + 右信息面板，背板/✕/Esc 关闭） */}
      {detailTask &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
            onClick={() => setDetailTask(null)}
          >
            <div
              className="relative flex max-h-[92vh] w-full max-w-7xl overflow-hidden rounded-2xl bg-surface shadow-2xl animate-pop"
              onClick={(e) => e.stopPropagation()}
            >
              {/* 关闭按钮 */}
              <button
                onClick={() => setDetailTask(null)}
                className="absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-ink/40 text-white transition hover:bg-ink/60"
                title="关闭"
              >
                <CloseIcon width={14} height={14} />
              </button>
              {/* 左：大产物预览 */}
              <div className="flex flex-1 flex-col items-center justify-center bg-black">
                {detailTask.creationType === "image" ? (
                  <>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={detailImageUrl}
                      alt=""
                      className="max-h-[80vh] w-full flex-1 object-contain"
                    />
                    {detailImagePaths.length > 1 && (
                      <div className="flex w-full gap-2 overflow-x-auto p-3">
                        {detailImagePaths.map((url, index) => (
                          <button
                            key={url}
                            onClick={() => setDetailImageIndex(index)}
                            className={`relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border ${
                              detailImageIndex === index ? "border-accent" : "border-transparent"
                            }`}
                            title={`查看产物 ${index + 1}`}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={url} alt="" className="h-full w-full object-cover" />
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <video
                    src={detailTask.videoPath}
                    controls
                    autoPlay
                    className="max-h-[88vh] w-full object-contain"
                  />
                )}
              </div>
              {/* 右：信息面板 */}
              <div className="flex w-[380px] shrink-0 flex-col overflow-y-auto p-5">
                <h3 className="mb-2 text-sm font-semibold text-ink">
                  {detailTask.creationType === "image" ? "图片提示词" : "视频提示词"}
                </h3>
                <div className="mb-4 max-h-48 overflow-y-auto rounded-xl bg-paper p-3 text-sm leading-6 text-ink">
                  <PromptText text={detailTask.params.prompt} />
                </div>
                <div className="mb-4">
                  {buildInfoRows(detailTask).map(([k, v]) => (
                    <div key={k} className="flex gap-2 py-1 text-xs">
                      <span className="w-16 shrink-0 text-faint">{k}</span>
                      <span className="break-all text-muted">{v}</span>
                    </div>
                  ))}
                </div>
                {/* 操作区（独立区块，后续可扩展更多动作） */}
                <div className="mt-auto flex gap-2 border-t border-hairline pt-4">
                  <button
                    onClick={() => {
                      const t = detailTask;
                      setDetailTask(null);
                      void handleReEdit(t);
                    }}
                    className={`${pillCls} flex-1 justify-center text-xs`}
                  >
                    重新编辑
                  </button>
                  <button
                    onClick={() =>
                      downloadAsset(
                        detailImageKey!,
                        `${detailTask.id}-${detailImageIndex + 1}.${
                          detailTask.creationType === "image"
                            ? (detailImageKey!.split(".").pop() ?? "png")
                            : "mp4"
                        }`
                      )
                    }
                    className={`${pillCls} flex-1 justify-center text-xs`}
                  >
                    下载
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 资产选择器弹层 */}
      {picker && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20">
          <div className="flex max-h-[80vh] w-[36rem] flex-col rounded-2xl bg-surface p-5 shadow-2xl animate-pop">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink">
                从资产库选择
                {picker.target !== "reference" && (
                  <span className="ml-2 text-xs font-normal text-faint">
                    （单选）
                  </span>
                )}
              </h3>
              <button
                onClick={() => setPicker(null)}
                className="text-faint hover:text-muted"
              >
                <CloseIcon width={14} height={14} />
              </button>
            </div>
            <div className="min-h-40 flex-1 overflow-y-auto">
              {pickerLoading ? (
                <div className="flex h-40 items-center justify-center">
                  <div className="h-6 w-6 animate-spin rounded-full border-2 border-faint border-t-accent" />
                </div>
              ) : pickerError ? (
                <div className="flex h-40 items-center justify-center text-sm text-danger">
                  {pickerError}
                </div>
              ) : pickerAssets.length === 0 ? (
                <div className="flex h-40 items-center justify-center text-sm text-faint">
                  暂无资产
                </div>
              ) : (
                // 多类型时按类型分区同屏展示，支持跨类型多选
                picker.kinds.map((k) => {
                  const list = pickerAssets.filter((a) => a.kind === k);
                  if (list.length === 0) return null;
                  return (
                    <div key={k} className="mb-3">
                      {picker.kinds.length > 1 && (
                        <p className="mb-1.5 flex items-center gap-1 text-xs font-medium text-muted">
                          {k === "image" ? (
                            <ImageIcon width={14} height={14} className="text-faint" />
                          ) : k === "video" ? (
                            <VideoIcon width={14} height={14} className="text-faint" />
                          ) : k === "audio" ? (
                            <AudioIcon width={14} height={14} className="text-faint" />
                          ) : (
                            <DocIcon width={14} height={14} className="text-faint" />
                          )}
                          {k === "image"
                            ? "图片"
                            : k === "video"
                              ? "视频"
                              : k === "audio"
                                ? "音频"
                                : "文档"}
                        </p>
                      )}
                      <div className="grid grid-cols-4 gap-2">
                        {list.map((a) => {
                          const selected = pickerSelected.has(a.key);
                          return (
                            <button
                              key={a.key}
                              onClick={() => togglePickerSelect(a.key)}
                              className={`relative flex aspect-square items-center justify-center overflow-hidden rounded-lg border-2 bg-paper transition ${
                                selected
                                  ? "border-accent"
                                  : "border-transparent hover:border-faint"
                              }`}
                              title={a.name}
                            >
                              {a.kind === "image" ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  src={a.url}
                                  alt={a.name}
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <span className="text-faint">
                                  {a.kind === "video" ? (
                                    <VideoIcon width={24} height={24} />
                                  ) : a.kind === "audio" ? (
                                    <AudioIcon width={24} height={24} />
                                  ) : (
                                    <DocIcon width={24} height={24} />
                                  )}
                                </span>
                              )}
                              {selected && (
                                <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-xs text-white">
                                  ✓
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <div className="mt-4 flex items-center justify-between">
              <span className="text-xs text-faint">
                已选 {pickerSelected.size} 项
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => setPicker(null)}
                  className="rounded-full px-4 py-1.5 text-sm text-muted hover:bg-paper"
                >
                  取消
                </button>
                <button
                  onClick={confirmPicker}
                  disabled={pickerSelected.size === 0}
                  className="rounded-full bg-ink px-4 py-1.5 text-sm text-surface hover:bg-ink/85 disabled:opacity-40"
                >
                  添加
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 隐藏的文件选择框 */}
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        onChange={(e) => void onFileChosen(e)}
      />
    </div>
  );
}
