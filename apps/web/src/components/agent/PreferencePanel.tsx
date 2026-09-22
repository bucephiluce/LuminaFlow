// Agent 生成偏好面板（对齐参考 UI）：顶部「自动」开关（开=清空自定义回到系统默认，
// 关=展开自定义）；「图片」「视频」两个 Tab——图片 Tab = 比例九宫格 + 清晰度（1K/2K/4K）+
// 生图模型；视频 Tab = 比例 + 清晰度（480P/720P/1080P）+ 生视频模型。
// 缺省（null）= 该项自动；比例档与 contracts 的 AGENT_IMAGE_RATIOS/AGENT_VIDEO_RATIOS 同源
//（web 不依赖 contracts 包，本地副本，改档时两边同步）。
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

/** 图片比例九宫格（与 contracts AGENT_IMAGE_RATIOS 同源） */
const IMAGE_RATIOS = ["auto", "1:1", "3:4", "16:9", "4:3", "9:16", "2:3", "3:2", "21:9"] as const;
const IMAGE_TIERS = ["1K", "2K", "4K"] as const;
/** 视频比例（与 contracts AGENT_VIDEO_RATIOS 同源；auto=自适应） */
const VIDEO_RATIOS = ["auto", "16:9", "4:3", "1:1", "3:4", "9:16", "21:9"] as const;
const VIDEO_RESOLUTIONS = ["480P", "720P", "1080P"] as const;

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

/** 胶囊单选组（清晰度/模型通用；value=null 表示自动） */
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

export default function PreferencePanel({
  prefs,
  onChange,
}: {
  prefs: AgentPrefs;
  onChange(next: AgentPrefs): void;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"image" | "video">("image");
  const isAuto =
    prefs.imageModel === null &&
    prefs.videoModel === null &&
    prefs.imageRatio === null &&
    prefs.imageQuality === null &&
    prefs.videoRatio === null &&
    prefs.videoResolution === null;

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
        {isAuto ? "自动" : "自定义"}
        <span className="text-xs text-faint">▾</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 flex w-80 flex-col gap-3 rounded-2xl border border-hairline bg-surface p-4 shadow-xl animate-pop">
          {/* 自动开关：开=清空自定义回到系统默认 */}
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-ink">自动</span>
            <button
              role="switch"
              aria-checked={isAuto}
              onClick={() => {
                // 打开自动 = 清空全部自定义；关闭自动 = 展开自定义（不写值，改哪项写哪项）
                if (!isAuto) {
                  onChange({
                    imageModel: null,
                    videoModel: null,
                    imageRatio: null,
                    imageQuality: null,
                    videoRatio: null,
                    videoResolution: null,
                  });
                }
              }}
              className={`flex h-5 w-9 items-center rounded-full p-0.5 transition ${
                isAuto ? "justify-end bg-accent" : "justify-start bg-faint/40"
              }`}
              title={isAuto ? "自动（系统默认）" : "自定义"}
            >
              <span className="h-4 w-4 rounded-full bg-surface shadow" />
            </button>
          </div>
          <p className="-mt-1 text-xs text-faint">
            {isAuto ? "全部使用系统默认（生图 GPT Image 2 VIP / 生视频 Wan3.0-Video，视频 720P）" : "自定义各项参数"}
          </p>

          {!isAuto && (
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
                      options={[
                        { value: null, label: "自动" },
                        ...IMAGE_TIERS.map((t) => ({ value: t as string, label: t })),
                      ]}
                      value={prefs.imageQuality}
                      onChange={(v) => onChange({ ...prefs, imageQuality: v })}
                    />
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">生图模型</p>
                    <PillGroup
                      options={[
                        { value: null, label: "自动" },
                        ...IMAGE_MODELS.map((m) => ({
                          value: m.value as string,
                          label: m.label,
                          desc: m.desc,
                        })),
                      ]}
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
                      options={[
                        { value: null, label: "自动（720P）" },
                        ...VIDEO_RESOLUTIONS.map((r) => ({
                          value: r as string,
                          label: r,
                        })),
                      ]}
                      value={prefs.videoResolution}
                      onChange={(v) => onChange({ ...prefs, videoResolution: v })}
                    />
                  </div>
                  <div>
                    <p className="mb-2 text-xs font-medium text-muted">生视频模型</p>
                    <PillGroup
                      options={[
                        { value: null, label: "自动" },
                        ...MODELS.map((m) => ({
                          value: m.value as string,
                          label: m.label,
                          desc: m.desc,
                        })),
                      ]}
                      value={prefs.videoModel}
                      onChange={(v) => onChange({ ...prefs, videoModel: v })}
                    />
                  </div>
                </>
              )}
              <p className="text-xs text-faint">
                偏好仅作用于新创建的 Agent 会话；单项「自动」使用系统默认。
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
