"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { AssetObject, UploadKind } from "@/lib/types";
import LazyVideo from "@/components/LazyVideo";

const KIND_TABS: { value: UploadKind; label: string; icon: string }[] = [
  { value: "image", label: "图片", icon: "🖼️" },
  { value: "video", label: "视频", icon: "🎬" },
  { value: "audio", label: "音频", icon: "🎵" },
  { value: "doc", label: "文档", icon: "📄" },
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
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={asset.url}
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
  return (
    <span className="text-3xl">{asset.kind === "audio" ? "🎵" : "📄"}</span>
  );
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
    <div className="min-h-screen bg-gray-50">
      <header className="sticky top-0 z-30 border-b border-gray-100 bg-white/80 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-2.5">
          <span className="text-base font-bold tracking-tight text-gray-900">
            资产库
          </span>
          <div className="flex items-center gap-2">
            {/* 类型筛选 */}
            <div className="flex rounded-full bg-gray-100 p-0.5">
              {KIND_TABS.map((t) => (
                <button
                  key={t.value}
                  onClick={() => setKind(t.value)}
                  className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                    kind === t.value
                      ? "bg-white text-gray-900 shadow-sm"
                      : "text-gray-500 hover:text-gray-700"
                  }`}
                >
                  {t.icon} {t.label}
                </button>
              ))}
            </div>
            {/* 排序 */}
            <select
              value={order}
              onChange={(e) => setOrder(e.target.value as "desc" | "asc")}
              className="rounded-full border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-600 focus:outline-none"
            >
              <option value="desc">最新优先</option>
              <option value="asc">最早优先</option>
            </select>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-6">
        {loading ? (
          <div className="flex h-64 items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-gray-300 border-t-blue-500" />
          </div>
        ) : error ? (
          <div className="flex h-64 items-center justify-center">
            <div className="flex w-96 flex-col items-center gap-2 rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-sm">
              <span className="text-3xl">🗂</span>
              <p className="text-sm font-semibold text-gray-800">
                资产库暂时不可用
              </p>
              <p className="text-xs break-all text-gray-400">{error}</p>
              <p className="text-xs text-gray-500">
                请检查 OSS bucket 名称与 AccessKey 权限，详见 README
              </p>
              <button
                onClick={() => void load(kind)}
                className="mt-2 rounded-full bg-black px-4 py-1.5 text-sm text-white hover:bg-gray-800"
              >
                重试
              </button>
            </div>
          </div>
        ) : objects.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-gray-400">
            <span className="text-4xl">🗂</span>
            <p className="text-sm">还没有资产，去生成页上传素材吧</p>
          </div>
        ) : (
          groupByDate(sorted).map(([date, list]) => (
            <section key={date} className="mb-6">
              <h2 className="mb-2 text-sm font-semibold text-gray-500">
                {date}
              </h2>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
                {list.map((a) => (
                  <div
                    key={a.key}
                    className="group cursor-pointer overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm transition hover:shadow-md"
                    onClick={() => setPreview(a)}
                  >
                    <div className="relative flex aspect-square items-center justify-center bg-gray-100">
                      <AssetThumb asset={a} />
                      {a.generated && (
                        <span className="absolute left-1.5 top-1.5 rounded-full bg-blue-100/90 px-1.5 py-0.5 text-[10px] font-medium text-blue-600">
                          生成
                        </span>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(a);
                        }}
                        className="absolute right-1.5 top-1.5 rounded-md bg-white/90 px-1.5 py-0.5 text-xs text-red-600 opacity-0 shadow transition group-hover:opacity-100"
                      >
                        删除
                      </button>
                    </div>
                    <div className="px-2 py-1.5">
                      <p className="truncate text-xs text-gray-700" title={a.name}>
                        {a.name}
                      </p>
                      <p className="text-[10px] text-gray-400">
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
                className="max-h-[80vh] rounded-xl object-contain"
              />
            )}
            {preview.kind === "video" && (
              <video
                src={preview.url}
                controls
                autoPlay
                className="max-h-[80vh] rounded-xl"
              />
            )}
            {preview.kind === "audio" && (
              <div className="rounded-xl bg-white p-6">
                <p className="mb-3 text-sm text-gray-700">🎵 {preview.name}</p>
                <audio src={preview.url} controls autoPlay className="w-80" />
              </div>
            )}
            {preview.kind === "doc" && (
              <div className="rounded-xl bg-white p-6 text-center">
                <span className="text-4xl">📄</span>
                <p className="mt-2 text-sm text-gray-700">{preview.name}</p>
                <a
                  href={preview.url}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-3 inline-block rounded-full bg-black px-4 py-1.5 text-sm text-white"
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
