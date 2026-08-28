"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { AssetObject, UploadKind } from "@/lib/types";
import LazyVideo from "@/components/LazyVideo";
import {
  AudioIcon,
  DocIcon,
  FolderIcon,
  ImageIcon,
  VideoIcon,
} from "@/components/icons";

/** 签名预览图（1h 过期兜底）：加载失败时对该 key 重签一次换新 URL（每 key 只试一次，防 404 循环） */
function ResignImg({
  assetKey,
  url,
  alt,
  className,
}: {
  assetKey: string;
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
        if (tried.current) return;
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

const KIND_TABS: { value: UploadKind; label: string; icon: typeof ImageIcon }[] =
  [
    { value: "image", label: "图片", icon: ImageIcon },
    { value: "video", label: "视频", icon: VideoIcon },
    { value: "audio", label: "音频", icon: AudioIcon },
    { value: "doc", label: "文档", icon: DocIcon },
  ];

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 按「x月x日」分组（lastModified 降序输入） */
function groupByDate(list: AssetObject[]): [string, AssetObject[]][] {
  const groups = new Map<string, AssetObject[]>();
  for (const a of list) {
    const d = new Date(a.lastModified);
    const label = `${d.getMonth() + 1}月${d.getDate()}日`;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(a);
  }
  return [...groups.entries()];
}

function AssetThumb({ asset }: { asset: AssetObject }) {
  if (asset.kind === "image") {
    return (
      <ResignImg
        assetKey={asset.key}
        url={asset.url}
        alt={asset.name}
        className="h-full w-full object-cover"
      />
    );
  }
  if (asset.kind === "video") {
    return (
      <LazyVideo
        src={asset.url}
        muted
        playsInline
        className="h-full w-full object-cover"
      />
    );
  }
  const Icon = asset.kind === "audio" ? AudioIcon : DocIcon;
  return <Icon width={28} height={28} className="text-faint" />;
}

export default function AssetsPage() {
  const [kind, setKind] = useState<UploadKind>("image");
  const [order, setOrder] = useState<"desc" | "asc">("desc");
  const [objects, setObjects] = useState<AssetObject[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<AssetObject | null>(null);

  const load = useCallback(async (k: UploadKind) => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/assets?kind=${k}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "加载失败");
      setObjects(data.objects as AssetObject[]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void load(kind), 0);
    return () => clearTimeout(t);
  }, [kind, load]);

  const sorted = useMemo(
    () =>
      order === "desc"
        ? objects
        : [...objects].sort((a, b) =>
            a.lastModified.localeCompare(b.lastModified)
          ),
    [objects, order]
  );

  async function handleDelete(asset: AssetObject) {
    if (!window.confirm(`确定删除「${asset.name}」吗？`)) return;
    const res = await fetch("/api/assets", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: asset.key }),
    });
    if (res.ok) {
      setObjects((list) => list.filter((a) => a.key !== asset.key));
      setPreview(null);
    } else {
      const data = await res.json().catch(() => ({}));
      window.alert(data.error ?? "删除失败");
    }
  }

  return (
    <div className="min-h-screen bg-paper">
      <header className="sticky top-0 z-30 border-b border-hairline bg-paper/80 backdrop-blur">
        <div className="mx-auto flex h-12 max-w-5xl items-center justify-between px-6">
          <span className="text-sm font-semibold text-ink">资产库</span>
          <div className="flex items-center gap-2">
            {/* 类型筛选 */}
            <div className="flex rounded-full border border-hairline bg-surface p-0.5">
              {KIND_TABS.map((t) => (
                <button
                  key={t.value}
                  onClick={() => setKind(t.value)}
                  className={`flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition ${
                    kind === t.value
                      ? "bg-accent-soft text-accent"
                      : "text-muted hover:text-ink"
                  }`}
                >
                  <t.icon width={13} height={13} />
                  {t.label}
                </button>
              ))}
            </div>
            {/* 排序 */}
            <select
              value={order}
              onChange={(e) => setOrder(e.target.value as "desc" | "asc")}
              className="rounded-full border border-hairline bg-surface px-2.5 py-1 text-xs text-muted focus:border-accent focus:outline-none"
            >
              <option value="desc">最新优先</option>
              <option value="asc">最早优先</option>
            </select>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-6">
        {loading ? (
          <div className="flex h-64 items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-hairline border-t-accent" />
          </div>
        ) : error ? (
          <div className="flex h-64 items-center justify-center">
            <div className="flex w-96 flex-col items-center gap-2 rounded-2xl border border-hairline bg-surface p-8 text-center shadow-sm">
              <FolderIcon width={32} height={32} className="text-faint" />
              <p className="text-sm font-semibold text-ink">
                资产库暂时不可用
              </p>
              <p className="text-xs break-all text-faint">{error}</p>
              <p className="text-xs text-muted">
                请检查 OSS bucket 名称与 AccessKey 权限，详见 README
              </p>
              <button
                onClick={() => void load(kind)}
                className="mt-2 rounded-full bg-ink px-4 py-1.5 text-sm text-surface transition hover:bg-ink/85"
              >
                重试
              </button>
            </div>
          </div>
        ) : objects.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-3">
            <FolderIcon width={40} height={40} className="text-hairline" />
            <p className="text-sm text-muted">还没有资产</p>
            <Link
              href="/"
              className="rounded-full border border-hairline bg-surface px-3.5 py-1.5 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
            >
              去生成页上传素材
            </Link>
          </div>
        ) : (
          groupByDate(sorted).map(([date, list]) => (
            <section key={date} className="mb-6">
              <h2 className="mb-2 text-xs font-semibold text-muted">{date}</h2>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
                {list.map((a) => (
                  <div
                    key={a.key}
                    className="group cursor-pointer overflow-hidden rounded-2xl border border-hairline bg-surface shadow-sm transition hover:shadow-md"
                    onClick={() => setPreview(a)}
                  >
                    <div className="relative flex aspect-square items-center justify-center bg-paper">
                      <AssetThumb asset={a} />
                      {a.generated && (
                        <span className="absolute left-1.5 top-1.5 rounded-full bg-accent-soft/90 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          生成
                        </span>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(a);
                        }}
                        className="absolute right-1.5 top-1.5 rounded-md bg-surface/90 px-1.5 py-0.5 text-xs text-danger opacity-0 shadow transition group-hover:opacity-100"
                      >
                        删除
                      </button>
                    </div>
                    <div className="px-2 py-1.5">
                      <p className="truncate text-xs text-ink/80" title={a.name}>
                        {a.name}
                      </p>
                      <p className="font-mono text-[10px] text-faint">
                        {formatSize(a.size)}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))
        )}
      </main>

      {/* 放大预览弹层 */}
      {preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
          onClick={() => setPreview(null)}
        >
          <div
            className="max-h-full max-w-3xl"
            onClick={(e) => e.stopPropagation()}
          >
            {preview.kind === "image" && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={preview.url}
                alt={preview.name}
                className="max-h-[80vh] rounded-2xl object-contain"
              />
            )}
            {preview.kind === "video" && (
              <video
                src={preview.url}
                controls
                autoPlay
                className="max-h-[80vh] rounded-2xl"
              />
            )}
            {preview.kind === "audio" && (
              <div className="rounded-2xl bg-surface p-6">
                <p className="mb-3 flex items-center gap-2 text-sm text-ink">
                  <AudioIcon width={16} height={16} className="text-faint" />
                  {preview.name}
                </p>
                <audio src={preview.url} controls autoPlay className="w-80" />
              </div>
            )}
            {preview.kind === "doc" && (
              <div className="rounded-2xl bg-surface p-6 text-center">
                <DocIcon
                  width={40}
                  height={40}
                  className="mx-auto text-faint"
                />
                <p className="mt-2 text-sm text-ink">{preview.name}</p>
                <a
                  href={preview.url}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-3 inline-block rounded-full bg-ink px-4 py-1.5 text-sm text-surface transition hover:bg-ink/85"
                >
                  打开 / 下载
                </a>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
