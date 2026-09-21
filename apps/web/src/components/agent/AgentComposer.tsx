// Agent 模式 composer：消息输入（textarea）+ 图片附件（OSS 直传）+ 技能/偏好/发送。
// 发送逻辑（建会话/发消息）在 AgentPanel，经 props.onSend 调用；成功才清空输入。
"use client";

import { useEffect, useRef, useState } from "react";
import type { AssetObject } from "@/lib/types";
import type { AgentSkill } from "@/lib/agentTypes";
import SkillPicker from "./SkillPicker";
import PreferencePanel, { type AgentPrefs } from "./PreferencePanel";
import {
  ArrowUpIcon,
  BookIcon,
  CloseIcon,
  ImageIcon,
  PlusIcon,
  WarningIcon,
} from "@/components/icons";

/** 发送载荷（AgentPanel.send 的入参） */
export interface AgentSendInput {
  text: string;
  attachmentKeys: string[];
  skillSlug: string | null;
  modelPrefs: { imageModel?: string; videoModel?: string } | null;
}

/** 一枚附件芯片（MVP 仅图片；结构与 page.tsx 素材芯片对齐的精简版） */
interface AttachChip {
  key: string; // 本地临时 key
  status: "uploading" | "ready" | "error";
  progress?: number;
  record?: AssetObject;
  error?: string;
}

let chipSeq = 0;

export default function AgentComposer({
  skill,
  onSkillChange,
  prefs,
  onPrefsChange,
  onSend,
  onToast,
}: {
  skill: AgentSkill | null;
  onSkillChange(skill: AgentSkill | null): void;
  prefs: AgentPrefs;
  onPrefsChange(next: AgentPrefs): void;
  /** 返回 true 表示发送成功（清空输入）；失败保留内容 */
  onSend(input: AgentSendInput): Promise<boolean>;
  onToast(msg: string): void;
}) {
  const [text, setText] = useState("");
  const [chips, setChips] = useState<AttachChip[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // 附件直传 xhr 登记：芯片移除时 abort（对齐坑 12 的取消语义）
  const xhrs = useRef(new Map<string, XMLHttpRequest>());

  // 卸载时中止全部在途上传
  useEffect(() => {
    const map = xhrs.current;
    return () => {
      for (const xhr of map.values()) xhr.abort();
      map.clear();
    };
  }, []);

  /** 浏览器直连 OSS 上传（POST Policy 三步：取凭证 → xhr 直传 → 登记；字段顺序与坑 12 一致） */
  async function uploadOne(file: File, chip: AttachChip) {
    const place = (updater: (c: AttachChip) => AttachChip) =>
      setChips((list) =>
        list.map((c) => (c.key === chip.key ? updater(c) : c))
      );
    try {
      const pres = await fetch(
        `/api/uploads/policy?kind=image&name=${encodeURIComponent(file.name)}`,
        { cache: "no-store" }
      );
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
      if (file.size > policy.maxMB * 1024 * 1024) {
        throw new Error(`图片超过大小限制（最大 ${policy.maxMB}MB）`);
      }
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhrs.current.set(chip.key, xhr);
        const form = new FormData();
        // PostObject 字段顺序固定：key → 凭证 → success_action_status → file（file 必须最后）
        form.append("key", policy.key);
        form.append("OSSAccessKeyId", policy.OSSAccessKeyId);
        form.append("policy", policy.policy);
        form.append("Signature", policy.signature);
        form.append("success_action_status", "200");
        form.append("file", file);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            place((c) => ({
              ...c,
              progress: Math.round((e.loaded / e.total) * 100),
            }));
          }
        };
        xhr.onload = () => {
          xhrs.current.delete(chip.key);
          if (xhr.status === 200) return resolve();
          if (xhr.status === 403) return reject(new Error("上传凭证已过期，请重试"));
          reject(new Error(`上传失败（OSS 返回 ${xhr.status}）`));
        };
        xhr.onerror = () => {
          xhrs.current.delete(chip.key);
          reject(new Error("网络错误，上传失败"));
        };
        xhr.onabort = () => {
          xhrs.current.delete(chip.key);
          reject(new Error("已取消"));
        };
        xhr.open("POST", policy.host);
        xhr.send(form);
      });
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
      place((c) => ({
        ...c,
        status: "ready",
        progress: undefined,
        record: cdata as AssetObject,
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "已取消") return; // 芯片已被移除，静默
      place((c) => ({ ...c, status: "error", error: message }));
    }
  }

  function pickImages(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    let skipped = 0;
    for (const file of files) {
      if (!file.type.startsWith("image/")) {
        skipped++;
        continue;
      }
      const chip: AttachChip = { key: `a${++chipSeq}`, status: "uploading" };
      setChips((list) => [...list, chip]);
      void uploadOne(file, chip);
    }
    if (skipped > 0) setError(`已跳过 ${skipped} 个非图片文件（Agent 附件目前仅支持图片）`);
    else setError("");
    e.target.value = "";
  }

  function removeChip(key: string) {
    xhrs.current.get(key)?.abort();
    xhrs.current.delete(key);
    setChips((list) => list.filter((c) => c.key !== key));
  }

  const anyUploading = chips.some((c) => c.status === "uploading");

  async function handleSend() {
    const trimmed = text.trim();
    if (!trimmed || busy || anyUploading) return;
    setBusy(true);
    setError("");
    const ok = await onSend({
      text: trimmed,
      attachmentKeys: chips
        .filter((c) => c.status === "ready" && c.record)
        .map((c) => c.record!.key),
      skillSlug: skill?.slug ?? null,
      modelPrefs:
        prefs.imageModel || prefs.videoModel
          ? {
              ...(prefs.imageModel ? { imageModel: prefs.imageModel } : {}),
              ...(prefs.videoModel ? { videoModel: prefs.videoModel } : {}),
            }
          : null,
    });
    setBusy(false);
    if (ok) {
      setText("");
      setChips([]);
    } else {
      setError("发送失败，请重试");
    }
  }

  return (
    <div>
      {/* 技能芯片（选中后挂 composer，可移除） */}
      {skill && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-xl border border-accent/25 bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent">
            <BookIcon width={12} height={12} />
            {skill.name}
            <button
              onClick={() => onSkillChange(null)}
              title="移除技能"
              className="text-accent/60 hover:text-accent"
            >
              <CloseIcon width={10} height={10} />
            </button>
          </span>
        </div>
      )}

      {/* 附件芯片区（MVP 仅图片，随消息作为 attachments 提交） */}
      {chips.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          {chips.map((chip) => (
            <div
              key={chip.key}
              className="relative flex h-14 w-14 items-center justify-center overflow-hidden rounded-xl border border-hairline bg-paper animate-pop"
              title={chip.record?.name ?? chip.error}
            >
              {chip.status === "uploading" ? (
                <span className="font-mono text-[10px] text-muted">
                  {chip.progress ?? 0}%
                </span>
              ) : chip.status === "error" ? (
                <WarningIcon width={18} height={18} className="text-danger" />
              ) : chip.record ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={chip.record.url}
                  alt={chip.record.name}
                  className="h-full w-full object-cover"
                />
              ) : null}
              <button
                onClick={() => removeChip(chip.key)}
                className="absolute right-0 top-0 rounded-bl-md bg-ink/60 px-1 py-0.5 text-white hover:bg-ink/80"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 消息输入（纯文本；Agent 上下文的多模态靠附件，不走药丸引用） */}
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void handleSend();
          }
        }}
        placeholder="和 Agent 一起创作：描述你的短剧想法，或点「技能」选择工作流"
        rows={3}
        className="max-h-40 w-full resize-none overflow-y-auto whitespace-pre-wrap break-words bg-transparent px-1 py-2 text-[15px] leading-6 text-ink placeholder:text-faint focus:outline-none"
      />

      {/* 工具栏：技能 → 偏好 → 附件 → 发送 */}
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <SkillPicker selected={skill} onSelect={onSkillChange} onToast={onToast} />
        <PreferencePanel prefs={prefs} onChange={onPrefsChange} />
        <button
          onClick={() => fileRef.current?.click()}
          className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 py-1.5 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
          title="添加图片附件"
        >
          <PlusIcon width={14} height={14} />
          <ImageIcon width={14} height={14} />
          图片
        </button>
        <div className="ml-auto flex items-center gap-1.5">
          <button
            onClick={() => void handleSend()}
            disabled={!text.trim() || busy || anyUploading}
            title={anyUploading ? "附件上传中…" : "发送（Ctrl+Enter）"}
            className="spectrum flex h-10 w-10 items-center justify-center rounded-full text-white shadow-md shadow-accent/30 transition hover:scale-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:scale-100"
          >
            <ArrowUpIcon width={18} height={18} />
          </button>
        </div>
      </div>
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={pickImages}
      />
    </div>
  );
}
