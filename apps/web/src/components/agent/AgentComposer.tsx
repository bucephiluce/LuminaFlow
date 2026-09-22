// Agent 模式 composer（布局对齐参考 UI）：
// 首行 = 方形「+」附件块（上传图片/从资产库选择）+ 图片缩略图（hover 显 ×）；
// 文本输入区为行内容器——技能芯片在文本最前（选中时显示），textarea 跟随其后；
// 底部工具行 = 创作类型切换（accent）→ 自动（偏好）→ 技能 → @（资产库）→ 圆形发送。
// 发送逻辑（建会话/发消息）在 AgentPanel，经 props.onSend 调用；成功才清空输入。
// 草稿与附件快照进 composerStore（就地切换创作类型不丢输入）。
// Agent 附件 MVP 仅支持图片（多模态上下文只注入图片；视频/音频不入口，如需后续扩展）。
"use client";

import { useEffect, useRef, useState } from "react";
import type { AssetObject } from "@/lib/types";
import type { AgentModelPrefs, AgentSkill } from "@/lib/agentTypes";
import { composerStore, type ComposerChip } from "@/lib/composerStore";
import { extractPromptText } from "@/lib/promptText";
import { labelOfChips, makePill, rebuildEditor, updatePillContent } from "@/lib/promptPills";
import { CREATION_TYPES } from "@/lib/models";
import SkillPicker from "./SkillPicker";
import PreferencePanel, { type AgentPrefs } from "./PreferencePanel";
import {
  ArrowUpIcon,
  BotIcon,
  CloseIcon,
  FolderIcon,
  ImageIcon,
  PlusIcon,
  UploadIcon,
  VideoIcon,
  WarningIcon,
} from "@/components/icons";

/** 发送载荷（AgentPanel.send 的入参） */
export interface AgentSendInput {
  text: string;
  /** 图片附件：引用编号（图1…，与 prompt 文本中的「图N」标记对应）+ OSS key */
  attachments: { label: string; key: string }[];
  skillSlug: string | null;
  modelPrefs: AgentModelPrefs | null;
}

/** 附件芯片（复用 ComposerChip 结构，快照直通；Agent MVP 恒为 image） */
type AttachChip = ComposerChip;

let chipSeq = 0;

/** 菜单单项（对齐 page.tsx MenuItem 的样式） */
function MenuItem({
  icon,
  label,
  desc,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  desc: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="flex w-full items-start gap-2.5 px-3 py-2 text-left transition hover:bg-accent-soft"
    >
      <span className="mt-0.5 text-faint">{icon}</span>
      <span className="flex-1">
        <span className="block text-sm text-ink">{label}</span>
        <span className="block text-xs text-faint">{desc}</span>
      </span>
    </button>
  );
}

export default function AgentComposer({
  skill,
  onSkillChange,
  prefs,
  onPrefsChange,
  onSend,
  onToast,
  onSwitchCreationType,
}: {
  skill: AgentSkill | null;
  onSkillChange(skill: AgentSkill | null): void;
  prefs: AgentPrefs;
  onPrefsChange(next: AgentPrefs): void;
  /** 返回 true 表示发送成功（清空输入）；失败保留内容 */
  onSend(input: AgentSendInput): Promise<boolean>;
  onToast(msg: string): void;
  /** 创作类型切换（Agent 模式的切回视频/图片入口，回调到 page.tsx 的 switchCreationType） */
  onSwitchCreationType(next: string): void;
}) {
  // 草稿与附件从模块级快照恢复（就地切换创作类型/切页不丢）
  const snap = composerStore.snapshot;
  const [text, setText] = useState(snap?.agentDraftText ?? "");
  const [chips, setChips] = useState<AttachChip[]>(snap?.agentChips ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mediaPop, setMediaPop] = useState(false);
  // 技能面板开闭（按钮入口与输入框「/」快捷键共用同一受控面板）
  const [skillPopOpen, setSkillPopOpen] = useState(false);
  // 创作类型切换弹层
  const [ctypePop, setCtypePop] = useState(false);
  // 资产库选择弹层（MVP 仅图片）
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerAssets, setPickerAssets] = useState<AssetObject[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState("");
  const [pickerSelected, setPickerSelected] = useState<Set<string>>(new Set());
  const fileRef = useRef<HTMLInputElement>(null);
  // 附件直传 xhr 登记：芯片移除时 abort（对齐坑 12 的取消语义）
  const xhrs = useRef(new Map<string, XMLHttpRequest>());

  // ── @ 素材引用（与普通模式同一套机制，药丸/编号/键盘逻辑共享 lib/promptPills） ──
  // contentEditable 富文本编辑器（非受控：onInput 提取纯文本写 text state）
  const editorRef = useRef<HTMLDivElement>(null);
  // 编辑器内最后一次选区（点弹层按钮失焦后恢复插入位置用）
  const savedRangeRef = useRef<Range | null>(null);
  // 键入 @ 触发弹层时记录的 @ 字符位置（确认后用药丸替换）
  const atMarkRef = useRef<{ node: Text; offset: number } | null>(null);
  const atPendingRef = useRef(false); // beforeinput 标记：下一次 input 捕获 @ 位置
  const atTypedRef = useRef(false); // 弹层是否由「键入 @」触发（决定选择后是否替换掉该 @）
  const [refOpen, setRefOpen] = useState(false); // @ 引用弹层
  const [atIndex, setAtIndex] = useState(0); // 弹层键盘导航高亮
  // hover 同步高亮的门槛：弹层打开瞬间鼠标往往恰好悬停在某项上（向上展开时多落在
  // 最后一项），onMouseEnter 会把默认高亮（第一项）抢走——实测 bug。鼠标真正移动后
  // 才接受 hover 同步（普通模式/SkillPicker 同约定：打开默认第一项）。
  const hoverReadyRef = useRef(false);
  const atListRef = useRef<HTMLDivElement>(null);

  /** 芯片引用编号（Agent 附件全是图片 → 图1/图2…，规则与普通模式一致） */
  function chipLabel(chip: AttachChip): string | null {
    return labelOfChips(chips, chip);
  }
  /** 可被 @ 引用的附件（有编号的图片芯片） */
  const referenceableChips = chips.filter((c) => chipLabel(c) !== null);

  /** 从编辑器 DOM 同步纯文本到 text state（药丸 → data-token，「图N」标记不丢） */
  function syncPrompt() {
    const editor = editorRef.current;
    if (!editor) return;
    setText(extractPromptText(editor));
  }

  // 草稿/附件合并写快照（仅 ready 附件入快照；Home 的聚合写会透传保留这两个字段）
  useEffect(() => {
    composerStore.snapshot = {
      ...(composerStore.snapshot ?? {}),
      agentDraftText: text,
      agentChips: chips.filter((c) => c.status === "ready"),
    } as NonNullable<typeof composerStore.snapshot>;
  }, [text, chips]);

  // 卸载时中止全部在途上传
  useEffect(() => {
    const map = xhrs.current;
    return () => {
      for (const xhr of map.values()) xhr.abort();
      map.clear();
    };
  }, []);

  // 挂载时：从快照重建编辑器内容（「图N」标记重新变回药丸）；chipSeq 推到已用最大编号之后
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    if (editorRef.current && snap?.agentDraftText) {
      rebuildEditor(editorRef.current, snap.agentDraftText, chips);
    }
    let max = 0;
    for (const c of chips) {
      const m = c.key.match(/^a(\d+)$/);
      if (m) max = Math.max(max, Number(m[1]));
    }
    chipSeq = Math.max(chipSeq, max);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 附件变化时同步药丸（与普通模式一致）：存在的刷新内容（上传完成等），已删除的退化为纯文本标记
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const map = new Map<string, AttachChip>();
    for (const c of chips) {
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
  }, [chips]);

  // 编辑器 beforeinput：只在真实键入单个「@」时触发引用弹层（粘贴/输入法组合态不触发）
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const onBeforeInput = (e: Event) => {
      const ie = e as InputEvent;
      if (ie.inputType === "insertText" && ie.data === "@") {
        atTypedRef.current = true;
        atPendingRef.current = true;
        setAtIndex(0);
        hoverReadyRef.current = false; // 弹层重开：鼠标移动前不受理 hover 抢高亮
        setRefOpen(true);
      }
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, []);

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

  // @ 弹层高亮项自动滚入视野
  useEffect(() => {
    if (!refOpen) return;
    (atListRef.current?.children[atIndex] as HTMLElement | undefined)?.scrollIntoView({
      block: "nearest",
    });
  }, [atIndex, refOpen]);

  // @ 弹层：点容器外关闭（编辑器在容器内，键入/选区不关闭，同普通模式 data-pop 语义）
  useEffect(() => {
    if (!refOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-agent-ref-pop]")) {
        setRefOpen(false);
        atTypedRef.current = false;
        atMarkRef.current = null;
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [refOpen]);

  /** 把引用药丸插入编辑器；若由键入 @ 触发则替换掉该 @，光标落在药丸右侧（同普通模式 insertRef） */
  function insertRef(label: string) {
    const editor = editorRef.current;
    const chip = chips.find((c) => chipLabel(c) === label);
    if (!editor || !chip) {
      setRefOpen(false);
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
    if (!pill.nextSibling) pill.after(document.createTextNode(" "));
    // 光标落到药丸右侧
    const sel = window.getSelection();
    const after = document.createRange();
    after.setStartAfter(pill.nextSibling ?? pill);
    after.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(after);

    atTypedRef.current = false;
    atMarkRef.current = null;
    setRefOpen(false);
    syncPrompt();
    editor.focus();
  }

  // 「+ 参考媒体」弹层：点容器外关闭（data-pop 模式）
  useEffect(() => {
    if (!mediaPop) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-agent-media-pop]")) {
        setMediaPop(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [mediaPop]);

  // 创作类型弹层：点容器外关闭（同上模式）
  useEffect(() => {
    if (!ctypePop) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-agent-ctype-pop]")) {
        setCtypePop(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [ctypePop]);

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
      const chip: AttachChip = {
        key: `a${++chipSeq}`,
        kind: "image",
        status: "uploading",
      };
      setChips((list) => [...list, chip]);
      void uploadOne(file, chip);
    }
    if (skipped > 0) setError(`已跳过 ${skipped} 个非图片文件（Agent 附件目前仅支持图片）`);
    else setError("");
    e.target.value = "";
  }

  /** 打开资产库选择（仅图片；复用已上传资产不重复上传） */
  async function openPicker() {
    setMediaPop(false);
    setPickerOpen(true);
    setPickerSelected(new Set());
    setPickerLoading(true);
    setPickerError("");
    try {
      const res = await fetch("/api/assets?kind=image", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "加载失败");
      setPickerAssets(data.objects as AssetObject[]);
    } catch (err) {
      setPickerAssets([]);
      setPickerError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickerLoading(false);
    }
  }

  function confirmPicker() {
    const chosen = pickerAssets.filter((a) => pickerSelected.has(a.key));
    setChips((list) => [
      ...list,
      // 已在附件里的资产不重复添加（按 OSS key 去重）
      ...chosen
        .filter((a) => !list.some((c) => c.record?.key === a.key))
        .map((a) => ({
          key: `a${++chipSeq}`,
          kind: "image" as const,
          status: "ready" as const,
          record: a,
        })),
    ]);
    setPickerOpen(false);
  }

  function removeChip(key: string) {
    xhrs.current.get(key)?.abort();
    xhrs.current.delete(key);
    setChips((list) => list.filter((c) => c.key !== key));
  }

  const anyUploading = chips.some((c) => c.status === "uploading");
  // 发送禁用：空文本且无就绪附件（参考 UI 规范）；busy/上传中始终禁用
  const readyCount = chips.filter((c) => c.status === "ready").length;
  const sendDisabled = busy || anyUploading || (!text.trim() && readyCount === 0);

  async function handleSend() {
    // 文本为空但有附件时发占位文案（后端 content 非空约束；模型结合图片理解意图）
    const trimmed = text.trim() || "（见附件图片）";
    if (busy || anyUploading || (!text.trim() && readyCount === 0)) return;
    setBusy(true);
    setError("");
    const ok = await onSend({
      text: trimmed,
      // 附件带引用编号提交（图N ↔ OSS key 映射，服务端装配 LLM 上下文时用）
      attachments: chips
        .filter((c) => c.status === "ready" && c.record)
        .map((c) => ({ label: chipLabel(c)!, key: c.record!.key })),
      skillSlug: skill?.slug ?? null,
      // 偏好全字段透传（null 字段不下发；全 null 时传 null=自动）
      modelPrefs: Object.values(prefs).some((v) => v !== null)
        ? (Object.fromEntries(
            Object.entries(prefs).filter(([, v]) => v !== null)
          ) as AgentModelPrefs)
        : null,
    });
    setBusy(false);
    if (ok) {
      if (editorRef.current) editorRef.current.innerHTML = "";
      setText("");
      setChips([]);
    } else {
      setError("发送失败，请重试");
    }
  }

  return (
    <div>
      {/* 首行：方形「+」附件块（弹上传菜单）→ 已上传图片缩略图（hover 显 ×） */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="relative" data-agent-media-pop>
          <button
            onClick={() => setMediaPop((v) => !v)}
            title="添加参考图片"
            className="flex h-14 w-14 items-center justify-center rounded-xl border border-hairline bg-paper text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
          >
            <PlusIcon width={18} height={18} />
          </button>
          {mediaPop && (
            <div className="absolute left-0 top-full z-40 mt-2 w-64 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
              <MenuItem
                icon={<UploadIcon width={16} height={16} />}
                label="上传图片"
                desc="可多选 · 图片会进入 Agent 的多模态上下文"
                onClick={() => {
                  setMediaPop(false);
                  fileRef.current?.click();
                }}
              />
              <div className="mx-2 my-1 border-t border-hairline" />
              <MenuItem
                icon={<FolderIcon width={16} height={16} />}
                label="从资产库选择"
                desc="复用已上传的图片"
                onClick={() => void openPicker()}
              />
            </div>
          )}
        </div>
        {chips.map((chip) => (
          <div
            key={chip.key}
            className="group relative flex h-14 w-14 items-center justify-center overflow-hidden rounded-xl border border-hairline bg-paper animate-pop"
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
            {/* hover 才显示移除 ×（对齐参考 UI） */}
            <button
              onClick={() => removeChip(chip.key)}
              className="absolute right-0 top-0 rounded-bl-md bg-ink/60 px-1 py-0.5 text-white opacity-0 transition hover:bg-ink/80 group-hover:opacity-100"
            >
              <CloseIcon width={10} height={10} />
            </button>
          </div>
        ))}
      </div>

      {/* 文本输入区（行内容器：技能芯片在文本最前、与首行文字平齐，编辑器跟随其后）。
          编辑器是 contentEditable 非受控富文本：@ 引用药丸内嵌（与普通模式同一套机制） */}
      <div className="relative flex items-start gap-2 px-1 py-1" data-agent-ref-pop>
        {skill && (
          <span className="mt-[3px] inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-accent/25 bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent">
            {skill.name}
            <button
              onClick={() => onSkillChange(null)}
              title="移除技能"
              className="text-accent/60 hover:text-accent"
            >
              <CloseIcon width={10} height={10} />
            </button>
          </span>
        )}
        <div
          ref={editorRef}
          contentEditable
          suppressContentEditableWarning
          data-placeholder="和 Agent 一起创作：描述你的短剧想法，@ 引用附件图片，或敲「/」选择技能"
          className="max-h-40 min-h-[4.5rem] min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words py-0.5 text-[15px] leading-6 text-ink focus:outline-none"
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
                    atMarkRef.current = { node: tn, offset: r.startOffset - 1 };
                  }
                }
              }
            }
            // @ 被退格删除或被其他输入改变时：关闭弹层并清除触发状态
            if (refOpen && atTypedRef.current) {
              const mark = atMarkRef.current;
              if (
                !mark ||
                !mark.node.parentNode ||
                mark.node.textContent?.[mark.offset] !== "@"
              ) {
                atTypedRef.current = false;
                atMarkRef.current = null;
                setRefOpen(false);
              }
            }
            syncPrompt();
          }}
          onPaste={(e) => {
            // 只插入纯文本：不触发 @ 弹层、不带入 HTML
            e.preventDefault();
            const t = e.clipboardData.getData("text/plain");
            if (t) document.execCommand("insertText", false, t);
          }}
          onKeyDown={(e) => {
            // @ 弹层打开时：↑↓ 移动高亮 / Enter 确认 / Esc 关闭（同普通模式）
            if (refOpen) {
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
                setRefOpen(false);
                return;
              }
            }
            // 「/」唤起技能面板：仅输入框为空时（防正文误触），输入法组合态不触发，
            // preventDefault 保证 / 字符不留入文本
            if (e.key === "/" && text === "" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              setSkillPopOpen(true);
              return;
            }
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        {/* @ 引用弹层：列出当前附件芯片（图N 编号），点击/Enter 插入药丸 */}
        {refOpen && (
          <div className="absolute bottom-full left-0 z-40 mb-2 w-64 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
            {referenceableChips.length === 0 ? (
              <p className="px-3 py-3 text-sm text-faint">
                请先添加附件图片（左上角 +）
              </p>
            ) : (
              <div
                ref={atListRef}
                className="max-h-64 overflow-y-auto"
                onMouseMove={() => {
                  hoverReadyRef.current = true; // 鼠标真正移动后才受理 hover 同步高亮
                }}
              >
                {referenceableChips.map((chip, i) => (
                  <button
                    key={chip.key}
                    onMouseEnter={() => {
                      if (hoverReadyRef.current) setAtIndex(i);
                    }}
                    onClick={() => insertRef(chipLabel(chip)!)}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left transition ${
                      i === atIndex
                        ? "bg-accent-soft text-accent"
                        : "hover:bg-accent-soft/60"
                    }`}
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-md border border-hairline bg-paper">
                      {chip.status === "ready" && chip.record ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={chip.record.url}
                          alt={chip.record.name}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <span className="h-4 w-4 animate-spin rounded-full border border-faint border-t-accent" />
                      )}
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
          </div>
        )}
      </div>

      {/* 底部工具行：创作类型切换 → 自动（偏好）→ 技能 → @ 资产库 → 最右圆形发送 */}
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <div className="relative" data-agent-ctype-pop>
          <button
            onClick={() => setCtypePop((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-full px-2 py-1.5 text-sm font-medium text-accent transition hover:bg-accent-soft"
            title="切换创作类型"
          >
            <BotIcon width={14} height={14} />
            Agent 模式
            <span className="text-xs text-accent/60">▾</span>
          </button>
          {ctypePop && (
            <div className="absolute bottom-full left-0 z-40 mb-2 w-40 overflow-hidden rounded-2xl border border-hairline bg-surface py-1 shadow-xl animate-pop">
              {CREATION_TYPES.map((c) => (
                <button
                  key={c.value}
                  onClick={() => {
                    setCtypePop(false);
                    onSwitchCreationType(c.value);
                  }}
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
                  {c.value === "agent" && (
                    <span className="ml-auto text-accent">✓</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
        <PreferencePanel prefs={prefs} onChange={onPrefsChange} />
        <SkillPicker
          selected={skill}
          onSelect={onSkillChange}
          onToast={onToast}
          open={skillPopOpen}
          onOpenChange={setSkillPopOpen}
        />
        {/* @ 唤起「引用素材」弹层（当前附件芯片，图N 编号；资产库加图走左上角 +）。
            按钮与弹层同挂 data-agent-ref-pop 标记（点按钮不算「外部点击」） */}
        <button
          data-agent-ref-pop
          onClick={() => {
            atTypedRef.current = false; // 按钮触发：不替换字符，插入选区/末尾
            setAtIndex(0);
            hoverReadyRef.current = false; // 同上：鼠标移动前不受理 hover 抢高亮
            setRefOpen((v) => !v);
          }}
          className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 py-1.5 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
          title="引用附件素材"
        >
          @
        </button>
        <div className="ml-auto flex items-center gap-1.5">
          <button
            onClick={() => void handleSend()}
            disabled={sendDisabled}
            title={anyUploading ? "附件上传中…" : "发送（Ctrl+Enter）"}
            className="spectrum flex h-10 w-10 items-center justify-center rounded-full text-white shadow-md shadow-accent/30 transition hover:scale-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:scale-100"
          >
            <ArrowUpIcon width={18} height={18} />
          </button>
        </div>
      </div>
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}

      {/* 资产库选择弹层（仅图片；结构对齐 page.tsx 选择器的精简版） */}
      {pickerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20">
          <div className="flex max-h-[80vh] w-[36rem] flex-col rounded-2xl bg-surface p-5 shadow-2xl animate-pop">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink">从资产库选择图片</h3>
              <button
                onClick={() => setPickerOpen(false)}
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
                  暂无图片资产
                </div>
              ) : (
                <div className="grid grid-cols-4 gap-2">
                  {pickerAssets.map((a) => {
                    const selected = pickerSelected.has(a.key);
                    return (
                      <button
                        key={a.key}
                        onClick={() =>
                          setPickerSelected((prev) => {
                            const next = new Set(prev);
                            if (next.has(a.key)) next.delete(a.key);
                            else next.add(a.key);
                            return next;
                          })
                        }
                        className={`relative flex aspect-square items-center justify-center overflow-hidden rounded-lg border-2 bg-paper transition ${
                          selected
                            ? "border-accent"
                            : "border-transparent hover:border-faint"
                        }`}
                        title={a.name}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={a.url}
                          alt={a.name}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                        {selected && (
                          <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-xs text-white">
                            ✓
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="mt-4 flex items-center justify-between">
              <span className="text-xs text-faint">
                已选 {pickerSelected.size} 项
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => setPickerOpen(false)}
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
