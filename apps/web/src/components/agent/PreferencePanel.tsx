// Agent 生成偏好面板：「自动」按钮弹层，生图/生视频模型两个下拉（默认自动=不传 modelPrefs）。
// 模型选项复用 lib/models 的常量（与 page.tsx 同源）。
"use client";

import { useEffect, useState } from "react";
import { SettingsIcon } from "@/components/icons";
import { IMAGE_MODELS, MODELS } from "@/lib/models";

export interface AgentPrefs {
  imageModel: string | null; // null = 自动（系统默认）
  videoModel: string | null;
}

/** 一组模型选项按钮（自动 + 模型清单） */
function ModelGroup({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string | null;
  options: readonly { value: string; label: string; desc?: string }[];
  onChange(v: string | null): void;
}) {
  return (
    <div>
      <p className="mb-2 text-xs font-medium text-muted">{label}</p>
      <div className="flex flex-col gap-1">
        <button
          onClick={() => onChange(null)}
          className={`flex items-center justify-between rounded-xl border px-3 py-2 text-left transition ${
            value === null
              ? "border-accent bg-accent-soft text-accent"
              : "border-hairline text-muted hover:border-faint"
          }`}
        >
          <span className="text-sm">自动（系统默认）</span>
          {value === null && <span className="text-accent">✓</span>}
        </button>
        {options.map((m) => (
          <button
            key={m.value}
            onClick={() => onChange(m.value)}
            className={`flex items-center justify-between rounded-xl border px-3 py-2 text-left transition ${
              value === m.value
                ? "border-accent bg-accent-soft text-accent"
                : "border-hairline text-muted hover:border-faint"
            }`}
          >
            <span>
              <span className="block text-sm text-ink">{m.label}</span>
              {m.desc && <span className="block text-xs text-faint">{m.desc}</span>}
            </span>
            {value === m.value && <span className="text-accent">✓</span>}
          </button>
        ))}
      </div>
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
  const customized = prefs.imageModel !== null || prefs.videoModel !== null;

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
        title="生成模型偏好"
      >
        <SettingsIcon width={14} height={14} />
        {customized ? "自定义模型" : "自动"}
        <span className="text-xs text-faint">▾</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-40 mb-2 flex w-72 flex-col gap-4 rounded-2xl border border-hairline bg-surface p-4 shadow-xl animate-pop">
          <ModelGroup
            label="生图模型"
            value={prefs.imageModel}
            options={IMAGE_MODELS}
            onChange={(v) => onChange({ ...prefs, imageModel: v })}
          />
          <ModelGroup
            label="生视频模型"
            value={prefs.videoModel}
            options={MODELS}
            onChange={(v) => onChange({ ...prefs, videoModel: v })}
          />
          <p className="text-xs text-faint">
            偏好仅作用于新创建的 Agent 会话；「自动」使用系统默认模型。
          </p>
        </div>
      )}
    </div>
  );
}
