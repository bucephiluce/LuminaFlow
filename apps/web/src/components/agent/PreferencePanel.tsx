// Agent 生成偏好面板（对齐参考 UI）：顶部开关（自动=系统默认；自定义=展开自定义项）。
// 进入自定义时按推荐默认填好：图片 2:3 / 1K / GPT Image 2.6 Web，视频 16:9 / 720P /
// HappyWan-Prime——可逐项再改。「图片」「视频」两个 Tab：比例九宫格 + 清晰度胶囊 +
// 模型下拉。缺省（null）= 该项自动；比例档与 contracts 的 AGENT_IMAGE_RATIOS/
// AGENT_VIDEO_RATIOS 同源（web 不依赖 contracts 包，本地副本，改档时两边同步）。
"use client";

import { useEffect, useState } from "react";
import { SettingsIcon } from "@/components/icons";
import { IMAGE_MODELS, MODELS } from "@/lib/models";

export interface AgentPrefs {
  imageModel: string | null; // null = 自动（系统默认）
  videoModel: string | null;
  imageRatio: string | null; // 图片比例（null=智能，由模型判断）
  imageQuality: string | null; // 图片清晰度档 1K/2K/4K
  videoRatio: string | null; // 视频比例
  videoResolution: string | null; // 视频清晰度
}

/** 进入自定义时的推荐默认（用户可逐项再改） */
const CUSTOM_DEFAULTS: Required<AgentPrefs> = {
  imageModel: "gpt-image-2.6-web",
  videoModel: "happywan-prime",
  imageRatio: "2:3",
  imageQuality: "1K",
  videoRatio: "16:9",
  videoResolution: "720P",
};

/** 图片比例九宫格（与 contracts AGENT_IMAGE_RATIOS 同源） */
const IMAGE_RATIOS = ["auto", "1:1", "3:4", "16:9", "4:3", "9:16", "2:3", "3:2", "21:9"] as const;
const IMAGE_TIERS = ["1K", "2K", "4K"] as const;
/** 视频比例（与 contracts AGENT_VIDEO_RATIOS 同源；auto=自适应） */
const VIDEO_RATIOS = ["auto", "16:9", "4:3", "1:1", "3:4", "9:16", "21:9"] as const;
const VIDEO_RESOLUTIONS = ["480P", "720P", "1080P"] as const;
const PIXVERSE_VIDEO_RESOLUTIONS = ["480P", "720P", "1080P", "2K"] as const;

/** 宽高比小矩形线框图标（与 page.tsx format 弹层同款；auto 用虚线框） */
function RatioIcon({ ratio }: { ratio: string }) {
  const dims: Record<string, [number, number, boolean]> = {
    auto: [18, 11, true],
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
      className={`inline-block rounded-[2px] border border-current ${dashed ? "border-dashed" : ""}`}
      style={{ width: w, height: h }}
    />
  );
}

/** 比例九宫格按钮组（value=null 表示 auto/智能） */
function RatioGrid({
  ratios,
  labels,
  value,
  onChange,
}: {
  ratios: readonly string[];
  labels: Record<string, string>;
  value: string | null;
  onChange(v: string | null): void;
}) {
  return (
    <div className="grid grid-cols-3 gap-1.5">
      {ratios.map((r) => {
        const active = (value ?? "auto") === r;
        return (
          <button
            key={r}
            onClick={() => onChange(r === "auto" ? null : r)}
            className={`flex flex-col items-center gap-1 rounded-xl border py-2 transition ${
              active
                ? "border-accent bg-accent-soft text-accent"
                : "border-hairline text-muted hover:border-faint"
            }`}
          >
            <RatioIcon ratio={r} />
            <span className="text-xs">{labels[r] ?? r}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 胶囊单选组（清晰度用；value=null 表示自动） */
function PillGroup({
  options,
  value,
  onChange,
}: {
  options: readonly { value: string | null; label: string; desc?: string }[];
  value: string | null;
  onChange(v: string | null): void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <button
          key={o.value ?? "auto"}
          onClick={() => onChange(o.value)}
          title={o.desc}
          className={`rounded-full border px-3 py-1.5 text-xs transition ${
            value === o.value
              ? "border-accent bg-accent-soft text-accent"
              : "border-hairline text-muted hover:border-faint"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** 模型下拉（自定义态模型收敛为下拉列表，选项多也不挤面板） */
function ModelSelect({
  options,
  value,
  onChange,
}: {
  options: readonly { value: string; label: string; desc?: string }[];
  value: string | null;
  onChange(v: string): void;
}) {
  return (
    <select
      value={value ?? options[0]?.value ?? ""}
      onChange={(e) => onChange(e.target.value)}
      className="w-full cursor-pointer rounded-xl border border-hairline bg-surface px-3 py-2 text-sm text-ink outline-none transition focus:border-accent"
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
          {o.desc ? `（${o.desc}）` : ""}
        </option>
      ))}
    </select>
  );
}

export default function PreferencePanel({
  prefs,
  onChange,
}: {
  prefs: AgentPrefs;
  onChange(next: AgentPrefs): void;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"image" | "video">("image");
  /** 是否处于自定义展开态（本地 state）：
   *  不能用「prefs 全 null」当开关状态——全 null 时点开关若不写值，开关会立刻弹回自动，
   *  自定义项永远展不开（实测 bug）。关=展开自定义（prefs 不动，改哪项写哪项）；
   *  开=清空 prefs 回系统默认并收起。 */
  const [customizing, setCustomizing] = useState(
    () =>
      prefs.imageModel !== null ||
      prefs.videoModel !== null ||
      prefs.imageRatio !== null ||
      prefs.imageQuality !== null ||
      prefs.videoRatio !== null ||
      prefs.videoResolution !== null
  );

  // data-pop 模式：点容器外关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-pref-pop]")) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  return (
    <div className="relative" data-pref-pop>
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 py-1.5 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
        title="生成偏好"
      >
        <SettingsIcon width={14} height={14} />
        {customizing ? "自定义" : "自动"}
        <span className="text-xs text-faint">▾</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 flex w-[340px] flex-col gap-3 rounded-2xl border border-hairline bg-surface p-4 shadow-xl animate-pop">
          {/* 开关：自动=清空自定义回系统默认；自定义=展开并按推荐默认填好（可逐项再改） */}
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-ink">
              {customizing ? "自定义" : "自动"}
            </span>
            <button
              role="switch"
              aria-checked={!customizing}
              onClick={() => {
                if (customizing) {
                  // 回自动：清空全部自定义
                  onChange({
                    imageModel: null,
                    videoModel: null,
                    imageRatio: null,
                    imageQuality: null,
                    videoRatio: null,
                    videoResolution: null,
                  });
                  setCustomizing(false);
                } else {
                  // 进自定义：已改的项保留，未改的项填推荐默认
                  onChange({
                    imageModel: prefs.imageModel ?? CUSTOM_DEFAULTS.imageModel,
                    videoModel: prefs.videoModel ?? CUSTOM_DEFAULTS.videoModel,
                    imageRatio: prefs.imageRatio ?? CUSTOM_DEFAULTS.imageRatio,
                    imageQuality: prefs.imageQuality ?? CUSTOM_DEFAULTS.imageQuality,
                    videoRatio: prefs.videoRatio ?? CUSTOM_DEFAULTS.videoRatio,
                    videoResolution: prefs.videoResolution ?? CUSTOM_DEFAULTS.videoResolution,
                  });
                  setCustomizing(true);
                }
              }}
              className={`flex h-5 w-9 items-center rounded-full p-0.5 transition ${
                customizing
                  ? "justify-start bg-faint/40"
                  : "justify-end bg-accent"
              }`}
              title={customizing ? "自定义" : "自动（系统默认）"}
            >
              <span className="h-4 w-4 rounded-full bg-surface shadow" />
            </button>
          </div>

          {customizing && (
            <>
              {/* 图片/视频 Tab */}
              <div className="flex gap-1 rounded-xl bg-paper p-1">
                {(
                  [
                    ["image", "图片"],
                    ["video", "视频"],
                  ] as const
                ).map(([v, label]) => (
                  <button
                    key={v}
                    onClick={() => setTab(v)}
                    className={`flex-1 rounded-lg py-1.5 text-sm transition ${
                      tab === v
                        ? "bg-surface font-medium text-ink shadow-sm"
                        : "text-muted hover:text-ink"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {tab === "image" ? (
                <>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">比例</p>
                    <RatioGrid
                      ratios={IMAGE_RATIOS}
                      labels={{ auto: "智能" }}
                      value={prefs.imageRatio}
                      onChange={(v) => onChange({ ...prefs, imageRatio: v })}
                    />
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">清晰度</p>
                    <PillGroup
                      options={IMAGE_TIERS.map((t) => ({ value: t as string, label: t }))}
                      value={prefs.imageQuality}
                      onChange={(v) => onChange({ ...prefs, imageQuality: v })}
                    />
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">生图模型</p>
                    <ModelSelect
                      options={IMAGE_MODELS.map((m) => ({
                        value: m.value as string,
                        label: m.label,
                        desc: m.desc,
                      }))}
                      value={prefs.imageModel}
                      onChange={(v) => onChange({ ...prefs, imageModel: v })}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">比例</p>
                    <RatioGrid
                      ratios={VIDEO_RATIOS}
                      labels={{ auto: "自适应" }}
                      value={prefs.videoRatio}
                      onChange={(v) => onChange({ ...prefs, videoRatio: v })}
                    />
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">清晰度</p>
                    <PillGroup
                      options={(prefs.videoModel?.startsWith("kling/")
                        ? ["480P", "1080P"]
                        : prefs.videoModel?.startsWith("pixverse/")
                          ? PIXVERSE_VIDEO_RESOLUTIONS
                          : VIDEO_RESOLUTIONS
                      ).map((r) => ({
                        value: r as string,
                        label: r,
                      }))}
                      value={prefs.videoResolution}
                      onChange={(v) => onChange({ ...prefs, videoResolution: v })}
                    />
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">生视频模型</p>
                    <ModelSelect
                      options={MODELS.map((m) => ({
                        value: m.value as string,
                        label: m.label,
                        desc: m.desc,
                      }))}
                      value={prefs.videoModel}
                      onChange={(v) =>
                        onChange({
                          ...prefs,
                          videoModel: v,
                          videoResolution: v.startsWith("kling/")
                            ? prefs.videoResolution === "480P" ||
                              prefs.videoResolution === "1080P"
                              ? prefs.videoResolution
                              : "1080P"
                            : v.startsWith("pixverse/")
                              ? prefs.videoResolution === "480P" ||
                                prefs.videoResolution === "720P" ||
                                prefs.videoResolution === "1080P" ||
                                prefs.videoResolution === "2K"
                                ? prefs.videoResolution
                                : "720P"
                              : prefs.videoResolution === "2K"
                                ? "720P"
                                : prefs.videoResolution,
                        })
                      }
                    />
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
