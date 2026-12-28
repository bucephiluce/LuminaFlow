// Agent 模式 composer（布局对齐参考 UI）：
// 首行 = 方形「+」附件块（上传图片/从资产库选择）+ 图片缩略图（hover 显 ×）；
// 文本输入区为行内容器——技能芯片在文本最前（选中时显示），textarea 跟随其后；
// 底部工具行 = 创作类型切换（accent）→ 自动（偏好）→ 技能 → @（资产库）→ 圆形发送。
// 发送逻辑（建会话/发消息）在 AgentPanel，经 props.onSend 调用；成功才清空输入。
// 草稿与附件快照进 composerStore（就地切换创作类型不丢输入）。
// Agent 附件 MVP 仅支持图片（多模态上下文只注入图片；视频/音频不入口，如需后续扩展）。
"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AssetObject } from "@/lib/types";
import {
  charAnchorRect,
  useAnchoredPopupPos,
  type PopupAnchorRect,
} from "@/lib/useAnchoredPopupPos";
import type { AgentModelPrefs, AgentSkill } from "@/lib/agentTypes";
import { composerStore, draftStore, type ComposerChip } from "@/lib/composerStore";
import { extractPromptText } from "@/lib/promptText";
import { labelOfChips, makePill, rebuildEditor, updatePillContent } from "@/lib/promptPills";
import { PillPreview } from "@/components/PillPreview";
import { CREATION_TYPES } from "@/lib/models";
import SkillPicker from "./SkillPicker";
import PreferencePanel, { type AgentPrefs } from "./PreferencePanel";
import {
  ArrowUpIcon,
  BotIcon,
  CloseIcon,
  CLOSE_SVG,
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
  /** 显式取消当前会话的技能（与 skillSlug 互斥） */
  clearSkill?: boolean;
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
  hasSession,
  sessionSkillSlug,
  onSessionSkillSynced,
  locked,
  draftKey,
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
  /** 是否有进行中的会话（有：技能跟随会话，不显示胶囊；变更经消息热更新同步） */
  hasSession: boolean;
  /** 当前会话落库的 skillSlug（会话态「技能」按钮显示它；由 AgentPanel 加载后回显） */
  sessionSkillSlug: string | null;
  /** 技能热更新成功发送后回写（page.tsx 更新 sessionSkillSlug 显示） */
  onSessionSkillSynced(slug: string | null): void;
  /** 会话运行中锁定输入（AgentPanel 上报 running；开场态恒 false 不锁） */
  locked: boolean;
  /** 草稿键（a<sessionId> / a-new）：切会话/切模式时按它分存草稿，回串丢失都靠它隔离 */
  draftKey: string;
}) {
  // 草稿与附件恢复：draftStore 本键存稿优先（merge effect 对当前键实时写，永远最新）；
  // 无存稿时全局快照属于本键（首次进入）用快照，否则空白开场
  const snap = composerStore.snapshot;
  const sessionIdOfKey = draftKey === "a-new" ? null : Number(draftKey.slice(1));
  const snapBelongs =
    (snap?.currentAgentSessionId ?? null) === sessionIdOfKey;
  const storedDraft = draftStore.drafts.get(draftKey);
  const initText =
    storedDraft?.agentDraftText ??
    (snapBelongs ? snap?.agentDraftText : "") ??
    "";
  const initChips =
    storedDraft?.agentChips ?? (snapBelongs ? snap?.agentChips : []) ?? [];
  const [text, setText] = useState(initText);
  const [chips, setChips] = useState<AttachChip[]>(initChips);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mediaPop, setMediaPop] = useState(false);
  // 技能面板开闭（按钮入口与输入框「/」快捷键共用同一受控面板）
  const [skillPopOpen, setSkillPopOpen] = useState(false);
  // 会话态技能覆盖项：null=跟随会话落库值；{slug} 待下条消息热更新；{slug:null} 待取消技能
  const [skillOverride, setSkillOverride] = useState<{ slug: string | null } | null>(null);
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
  const atButtonRef = useRef<HTMLButtonElement>(null);
  const atPopRef = useRef<HTMLDivElement>(null);
  const [atTrigger, setAtTrigger] = useState<"typed" | "button">("button");
  const [atCaretRect, setAtCaretRect] = useState<PopupAnchorRect | null>(null);
  useAnchoredPopupPos({
    open: refOpen,
    prefer: atTrigger === "typed" ? "below" : "above",
    popRef: atPopRef,
    markRef: atMarkRef,
    buttonRef: atButtonRef,
    fallbackRect: atCaretRect,
  });
  // 「/」唤起技能面板：与 @ 同机制（beforeinput 捕获位置，选中后删掉该 / 字符）
  // 切换会话（落库技能变化）时清掉待同步的覆盖项（避免串到另一个会话）；
  // 用「渲染期派生状态」模式（React 官方推荐，替代 effect 内同步 setState）
  const [prevSessionSkill, setPrevSessionSkill] = useState(sessionSkillSlug);
  if (prevSessionSkill !== sessionSkillSlug) {
    setPrevSessionSkill(sessionSkillSlug);
    setSkillOverride(null);
  }
  const slashMarkRef = useRef<{ node: Text; offset: number } | null>(null);
  const slashPendingRef = useRef(false);
  const slashTypedRef = useRef(false); // 面板由键入「/」触发（关闭/选中时删掉该字符）
  // 选中技能后聚焦编辑器并把光标落到胶囊右侧（在 skill effect 插入胶囊后执行）
  const focusAfterCapsuleRef = useRef(false);
  // 会话/模式切换（draftKey 变化）：保存旧键草稿、恢复目标键草稿（无则空白），
  // 编辑器内容在下方 effect 重建（渲染期派生状态模式，同 prevSessionSkill；
  // rebuild 用 state 计数触发——lint 禁止渲染期写 ref）
  const [prevDraftKey, setPrevDraftKey] = useState(draftKey);
  const [rebuildTick, setRebuildTick] = useState(0);
  if (prevDraftKey !== draftKey) {
    setPrevDraftKey(draftKey);
    const d = draftStore.drafts.get(draftKey);
    setText(d?.agentDraftText ?? "");
    setChips(d?.agentChips ?? []);
    setRebuildTick((t) => t + 1);
  }
  // 药丸悬停大预览（与普通模式 PillPreview 一致）
  const [pillPreview, setPillPreview] = useState<{
    chip: AttachChip;
    label: string;
    anchor: { left: number; bottom: number };
  } | null>(null);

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

  // 草稿/附件合并写快照 + draftStore 本键（仅 ready 附件入快照；Home 的聚合写会透传保留这两个字段）。
  // draftStore[draftKey] 随每次输入保持最新——切资产页来回、切会话/切模式回来都以它为准恢复。
  useEffect(() => {
    const merged = {
      ...(composerStore.snapshot ?? {}),
      agentDraftText: text,
      agentChips: chips.filter((c) => c.status === "ready"),
    } as NonNullable<typeof composerStore.snapshot>;
    composerStore.snapshot = merged;
    draftStore.drafts.set(draftKey, merged);
  }, [text, chips, draftKey]);

  // 卸载时中止全部在途上传
  useEffect(() => {
    const map = xhrs.current;
    return () => {
      for (const xhr of map.values()) xhr.abort();
      map.clear();
    };
  }, []);

  // 挂载时：从草稿重建编辑器内容（「图N」标记重新变回药丸）；chipSeq 推到已用最大编号之后
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    if (editorRef.current && initText) {
      rebuildEditor(editorRef.current, initText, initChips);
    }
    let max = 0;
    for (const c of initChips) {
      const m = c.key.match(/^a(\d+)$/);
      if (m) max = Math.max(max, Number(m[1]));
    }
    chipSeq = Math.max(chipSeq, max);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // draftKey 切换后重建编辑器内容（药丸按目标草稿的 chips 还原；
  // 技能胶囊由下方 syncSkillCapsule effect 补插——本 effect 声明在前先执行）
  useEffect(() => {
    if (rebuildTick === 0) return;
    const editor = editorRef.current;
    if (!editor) return;
    const d = draftStore.drafts.get(draftKey);
    rebuildEditor(editor, d?.agentDraftText ?? "", d?.agentChips ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebuildTick]);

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

  // 编辑器 beforeinput：只在真实键入单个「@」/「/」时触发对应弹层（粘贴/输入法组合态不触发）。
  // 「/」与 @ 同机制：先让字符落进编辑器，onInput 捕获位置，选中技能后删掉该字符。
  // 注意：技能面板不能在 beforeinput 阶段同步打开——面板搜索框 autoFocus 会抢焦点，
  // 浏览器随后把「/」投递到搜索框而非编辑器（Chrome headless 实测）。故此处只打标记，
  // 开面板挪到 onInput（字符已落定）之后。
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const onBeforeInput = (e: Event) => {
      const ie = e as InputEvent;
      if (ie.inputType !== "insertText") return;
      if (ie.data === "@") {
        atTypedRef.current = true;
        atPendingRef.current = true;
        atMarkRef.current = null;
        setAtTrigger("typed");
        setAtCaretRect(null);
        setAtIndex(0);
        hoverReadyRef.current = false; // 弹层重开：鼠标移动前不受理 hover 抢高亮
        setRefOpen(true); // @ 弹层无搜索框不抢焦点，可以同步打开
      } else if (ie.data === "/") {
        slashTypedRef.current = true;
        slashPendingRef.current = true; // 开面板在 onInput 里做（见下）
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

  /* ── 技能胶囊（编辑区行首内联元素，会话级状态不是文本内容） ──
     DOM 节点带 data-no-extract：extractPromptText 提取时整个跳过（不混进 prompt 文本）。
     纯 DOM API 管理（与 @ 药丸一致），不进 React 渲染树（编辑器是非受控 contentEditable）。 */

  /** 创建技能胶囊节点（名称 + × 移除；× 是 DOM 场景，用 icons.tsx 的 CLOSE_SVG 字符串） */
  function makeSkillCapsule(s: AgentSkill): HTMLElement {
    const el = document.createElement("span");
    el.contentEditable = "false";
    el.dataset.noExtract = ""; // 提取 prompt 时跳过
    el.dataset.skillCapsule = s.slug; // 删除检测/去重用
    el.className =
      "mr-[0.2em] inline-flex h-[1.5em] items-center gap-[0.3em] whitespace-nowrap rounded-xl border border-accent/25 bg-accent-soft px-[0.4em] align-[-0.3em]";
    const name = document.createElement("span");
    name.className = "text-[0.92em] font-medium leading-none text-accent";
    name.textContent = s.name;
    const close = document.createElement("span");
    close.className = "cursor-pointer text-accent/60 hover:text-accent";
    close.innerHTML = CLOSE_SVG;
    close.title = "移除技能";
    close.addEventListener("mousedown", (e) => {
      e.preventDefault(); // 不抢编辑器焦点
      onSkillChange(null); // state 变更经 syncSkillCapsule effect 移除节点
    });
    el.append(name, close);
    return el;
  }

  /** 同步技能胶囊：仅开场态（无会话）显示——skill 非空时胶囊在编辑区行首（且是唯一一个）。
   *  有会话时技能跟随会话落库值（skill_slug），不显示胶囊（变更经消息热更新同步）。
   *  选中技能后（focusAfterCapsuleRef）聚焦编辑器并把光标落到胶囊右侧 */
  function syncSkillCapsule() {
    const editor = editorRef.current;
    if (!editor) return;
    const existing = editor.querySelector(
      "[data-skill-capsule]"
    ) as HTMLElement | null;
    if (!skill || hasSession) {
      existing?.remove();
      return;
    }
    if (!existing || existing.dataset.skillCapsule !== skill.slug) {
      existing?.remove();
      const capsule = makeSkillCapsule(skill);
      editor.insertBefore(capsule, editor.firstChild);
      // 胶囊后无内容时补空格，便于继续输入
      if (!capsule.nextSibling) capsule.after(document.createTextNode(" "));
    }
    if (focusAfterCapsuleRef.current) {
      focusAfterCapsuleRef.current = false;
      const capsule = editor.querySelector("[data-skill-capsule]");
      editor.focus();
      const after = capsule?.nextSibling ?? capsule;
      if (after) {
        const range = document.createRange();
        range.setStartAfter(after); // 光标落在胶囊（及其后空格）右侧
        range.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    }
  }

  // skill/hasSession 变化 → 同步胶囊（含快照恢复：page.tsx 从 composerStore 恢复 agentSkill 后传入）
  useEffect(() => {
    syncSkillCapsule();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skill, hasSession]);

  /** 删掉键入触发技能面板的那个「/」字符（触发字符不是内容；选中/关闭面板都删） */
  function removeSlashChar() {
    slashTypedRef.current = false;
    const mark = slashMarkRef.current;
    slashMarkRef.current = null;
    if (
      mark &&
      mark.node.parentNode &&
      mark.node.textContent?.[mark.offset] === "/"
    ) {
      mark.node.textContent =
        mark.node.textContent.slice(0, mark.offset) +
        mark.node.textContent.slice(mark.offset + 1);
    }
    syncPrompt();
  }

  /** 技能面板开闭收口（包装后传给 SkillPicker）：关闭时清理触发字符「/」 */
  function handleSkillPopChange(open: boolean) {
    setSkillPopOpen(open);
    if (!open && slashTypedRef.current) removeSlashChar();
  }

  /** 选中技能（按钮面板与「/」路径同一收口）：替换掉触发字符「/」。
   *  无会话：进 capsule（新建会话时随首条消息落定）；有会话：记为覆盖项，随下条消息热更新 */
  function handleSkillSelect(s: AgentSkill | null) {
    if (slashTypedRef.current) removeSlashChar();
    if (hasSession) {
      // 会话态：技能跟随会话，不进编辑器胶囊；与落库值相同则不产生覆盖
      const slug = s?.slug ?? null;
      setSkillOverride(slug === sessionSkillSlug ? null : { slug });
    } else {
      focusAfterCapsuleRef.current = !!s; // syncSkillCapsule 里执行聚焦
      onSkillChange(s);
    }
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
  // 发送禁用：prompt（extractPromptText 提取的纯文本，药丸/胶囊不计入）trim 后为空即禁用——
  // 只有明确的提示词文本才可发送；技能胶囊、@附件药丸、附件芯片都不算文本。
  // locked（会话 running）期间一并禁用（问题 4：运行中锁定输入）
  const sendDisabled = locked || busy || anyUploading || !text.trim();
  /** 编辑区是否有技能胶囊（仅开场态显示；会话态技能跟随会话不显示胶囊） */
  const hasSkillCapsule = !!skill && !hasSession;
  // 清空禁用：编辑区无文本且无技能胶囊（附件芯片不算可清空内容，与普通模式一致）
  const clearDisabled = !text.trim() && !hasSkillCapsule;

  /** 清空编辑区全部内容（文本 + 技能胶囊 + @ 药丸），并清除技能选择（等同删除技能胶囊）；
   *  附件芯片保留（对齐普通模式 clearPrompt：素材芯片与参数不动） */
  function clearEditor() {
    if (editorRef.current) editorRef.current.innerHTML = "";
    setText("");
    savedRangeRef.current = null;
    onSkillChange(null); // 等同删除技能胶囊（开场态选中态清除）
    setSkillOverride(null); // 会话态待同步覆盖项一并重置（不回显在按钮上）
    editorRef.current?.focus();
  }

  async function handleSend() {
    const trimmed = text.trim();
    if (!trimmed || busy || anyUploading) return;
    setBusy(true);
    setError("");
    const ok = await onSend({
      text: trimmed,
      // 附件带引用编号提交（图N ↔ OSS key 映射，服务端装配 LLM 上下文时用）
      attachments: chips
        .filter((c) => c.status === "ready" && c.record)
        .map((c) => ({ label: chipLabel(c)!, key: c.record!.key })),
      // 技能：开场态用 composer 选中值（建会话时落定）；会话态用覆盖项（热更新）
      skillSlug: hasSession
        ? (skillOverride?.slug ?? null)
        : (skill?.slug ?? null),
      // 会话态显式取消技能
      clearSkill: hasSession && skillOverride?.slug === null,
      // 偏好全字段透传（null 字段不下发；全 null 时传 null=自动）；
      // 会话态每条消息都携带，服务端仅值变化才写库（热更新，下轮上下文生效）
      modelPrefs: Object.values(prefs).some((v) => v !== null)
        ? (Object.fromEntries(
            Object.entries(prefs).filter(([, v]) => v !== null)
          ) as AgentModelPrefs)
        : hasSession
          ? {}
          : null, // 会话态全自动也要携带（服务端据此把已有偏好清回自动）
    });
    setBusy(false);
    if (ok) {
      if (editorRef.current) editorRef.current.innerHTML = "";
      setText("");
      setChips([]);
      // 开场态发送成功（新会话已带 skillSlug 创建）→ 清胶囊；会话态覆盖项已同步落库
      if (hasSession) {
        if (skillOverride) onSessionSkillSynced(skillOverride.slug);
        setSkillOverride(null);
      } else {
        onSkillChange(null);
      }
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

      {/* 文本输入区。编辑器是 contentEditable 非受控富文本：@ 引用药丸与技能胶囊
          都是编辑区内的真实内嵌节点（技能胶囊由 syncSkillCapsule 用 DOM API 维护在行首，
          带 data-no-extract 不进 prompt 文本；普通 React 子节点会被非受控 DOM 覆盖故不写在 JSX 里）。
          locked（会话 running）时编辑器只读并给轻提示（问题 4） */}
      <div className="relative flex items-start gap-2 px-1 py-1" data-agent-ref-pop>
        <div
          ref={editorRef}
          contentEditable={!locked}
          suppressContentEditableWarning
          data-placeholder="和 Agent 一起创作：描述你的短剧想法，@ 引用附件图片，或敲「/」选择技能"
          aria-readonly={locked}
          className={`h-[11.5rem] max-h-[11.5rem] min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words py-0.5 text-[15px] leading-6 text-ink focus:outline-none ${
            locked ? "cursor-not-allowed select-none opacity-60" : ""
          }`}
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
                    setAtCaretRect(charAnchorRect(tn, r.startOffset - 1));
                  }
                }
              }
            }
            // 键入「/」同理：记录位置（选中技能后删掉该字符）。
            // 捕获完位置后才打开技能面板（beforeinput 阶段同步打开会被面板搜索框
            // autoFocus 抢焦点，「/」会被投递到搜索框——实测 bug）
            if (slashPendingRef.current) {
              slashPendingRef.current = false;
              const sel = window.getSelection();
              if (sel && sel.rangeCount > 0) {
                const r = sel.getRangeAt(0);
                if (
                  r.startContainer.nodeType === Node.TEXT_NODE &&
                  r.startOffset > 0
                ) {
                  const tn = r.startContainer as Text;
                  if (tn.textContent?.[r.startOffset - 1] === "/") {
                    slashMarkRef.current = { node: tn, offset: r.startOffset - 1 };
                  }
                }
              }
              setSkillPopOpen(true); // 技能列表加载由 SkillPicker 的 open 监听统一做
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
            // 技能胶囊被退格删掉（contentEditable 原子删除）→ 同步清空技能选择
            if (
              skill &&
              !editorRef.current?.querySelector("[data-skill-capsule]")
            ) {
              onSkillChange(null);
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
                atTypedRef.current = false;
                atMarkRef.current = null;
                setRefOpen(false);
                return;
              }
            }
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void handleSend();
            }
          }}
          onMouseOver={(e) => {
            // 药丸悬停大预览（事件委托，同普通模式；技能胶囊无 data-token 不触发）
            const pill = (e.target as HTMLElement).closest?.("[data-token]");
            if (!pill) return;
            const label = (pill as HTMLElement).dataset.token!;
            const chip = chips.find((c) => chipLabel(c) === label);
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
        {/* @ 引用弹层：列出当前附件芯片（图N 编号），点击/Enter 插入药丸；
            portal 到 body + fixed 跟随键入 @ 的光标位置（点工具栏 @ 按钮时锚定按钮上方），不被编辑器 overflow 裁剪 */}
        {refOpen &&
          createPortal(
            <div
              ref={atPopRef}
              data-agent-ref-pop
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
            </div>,
            document.body
          )}
      </div>

      {/* 药丸悬停大预览（与普通模式同款 PillPreview，portal 不被编辑器裁剪） */}
      {pillPreview && (
        <PillPreview
          chip={pillPreview.chip}
          label={pillPreview.label}
          anchor={pillPreview.anchor}
        />
      )}

      {/* 底部工具行：创作类型切换 → 自动（偏好）→ 技能 → @ 资产库 → 最右圆形发送 */}
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        {locked && (
          // 运行中锁定轻提示（问题 4；解锁由轮询拿到 running=false 后自动消失）；
          // 带当前会话技能名（无技能则不显示技能段）
          <span className="inline-flex items-center gap-1.5 text-xs text-faint">
            <span className="h-1.5 w-1.5 animate-ping rounded-full bg-accent" />
            Agent 运行中{sessionSkillSlug ? ` · 技能：${sessionSkillSlug}` : ""}
            ，完成后可继续输入
          </span>
        )}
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
          selected={
            hasSession
              ? // 会话态：显示覆盖项（待同步）或落库技能（slug 即展示名）
                skillOverride
                ? skillOverride.slug
                  ? { slug: skillOverride.slug, name: skillOverride.slug, description: "" }
                  : null
                : sessionSkillSlug
                  ? { slug: sessionSkillSlug, name: sessionSkillSlug, description: "" }
                  : null
              : skill
          }
          onSelect={handleSkillSelect}
          onToast={onToast}
          open={skillPopOpen}
          onOpenChange={handleSkillPopChange}
        />
        {/* @ 唤起「引用素材」弹层（当前附件芯片，图N 编号；资产库加图走左上角 +）。
            按钮与弹层同挂 data-agent-ref-pop 标记（点按钮不算「外部点击」） */}
        <button
          ref={atButtonRef}
          data-agent-ref-pop
          onClick={() => {
            atTypedRef.current = false; // 按钮触发：不替换字符，插入选区/末尾
            atMarkRef.current = null;
            setAtTrigger("button");
            setAtCaretRect(null);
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
          {/* 清空编辑区（文本 + 技能胶囊 + @ 药丸；附件芯片保留，对齐普通模式清空按钮） */}
          <button
            onClick={clearEditor}
            disabled={clearDisabled}
            className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 py-1.5 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent text-xs disabled:cursor-not-allowed disabled:opacity-40"
          >
            清空
          </button>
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
