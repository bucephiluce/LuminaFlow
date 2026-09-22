// 素材药丸的悬停放大预览 + 签名图重签（普通模式 composer 与 AgentComposer 共用）。
// 从 page.tsx 抽出，行为不变。
"use client";

import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ComposerChip } from "@/lib/composerStore";
import { AudioIcon, VideoIcon } from "@/components/icons";

/** 签名预览图（1h 过期兜底）：加载失败时对该 key 重签一次换新 URL（每 key 只试一次，防 404 循环） */
export function ResignImg({
  assetKey,
  url,
  alt,
  className,
}: {
  assetKey?: string;
  url: string;
  alt: string;
  className?: string;
}) {
  const [fresh, setFresh] = useState<string | null>(null);
  const tried = useRef(false);
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={fresh ?? url}
      alt={alt}
      loading="lazy"
      className={className}
      onError={() => {
        if (tried.current || !assetKey) return;
        tried.current = true;
        fetch("/api/assets/sign", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ keys: [assetKey] }),
        })
          .then((r) => r.json())
          .then((d) => {
            const u = d.urls?.[assetKey];
            if (u) setFresh(u);
          })
          .catch(() => {});
      }}
    />
  );
}

/** 药丸悬停大预览（portal + fixed 定位，不被编辑器 overflow 裁剪） */
export function PillPreview({
  chip,
  label,
  anchor,
}: {
  chip: ComposerChip;
  label: string;
  anchor: { left: number; bottom: number };
}) {
  const width = 208; // w-52
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
  return createPortal(
    <span
      style={{ position: "fixed", left, bottom: anchor.bottom, zIndex: 100 }}
      className="pointer-events-none block w-52"
    >
      <span className="block overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xl">
        {chip.kind === "image" && chip.record ? (
          <ResignImg
            assetKey={chip.record.key}
            url={chip.record.url}
            alt={label}
            className="w-full object-contain"
          />
        ) : chip.kind === "video" && chip.record ? (
          <video
            src={chip.record.url}
            preload="metadata"
            muted
            className="w-full object-contain"
          />
        ) : (
          <span className="flex flex-col items-center gap-1 p-4">
            <span className="text-faint">
              {chip.kind === "audio" ? (
                <AudioIcon width={28} height={28} />
              ) : (
                <VideoIcon width={28} height={28} />
              )}
            </span>
            <span className="w-full truncate text-center text-xs text-muted">
              {chip.record?.name ?? label}
            </span>
          </span>
        )}
      </span>
    </span>,
    document.body
  );
}
