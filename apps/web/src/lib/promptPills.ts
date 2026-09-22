// contentEditable 素材药丸的共享 DOM 机制：普通模式 composer（page.tsx）与
// AgentComposer 共用——编号规则（图N/视频N/音频N）、药丸节点结构、编辑器重建。
// 提取的文本由 lib/promptText.ts 的 extractPromptText 还原为「图N」标记
//（改提取逻辑必跑 scripts/test-prompt-text.mjs；本文件只负责 DOM 侧，两边保持一致）。

import type { ComposerChip } from "./composerStore";
import { KIND_SVG } from "@/components/icons";

/** 素材编号前缀（与 API 引用规则一致） */
export const KIND_LABEL = { image: "图", video: "视频", audio: "音频" } as const;

/** 药丸节点的基础 class（内嵌于 contentEditable，contenteditable=false） */
export const PILL_CLS =
  "mx-[0.2em] inline-flex h-[1.5em] items-center gap-[0.25em] whitespace-nowrap rounded-md border border-accent/25 bg-accent-soft px-[0.15em] align-[-0.3em]";

/** 引用标记正则（图N/视频N/音频N），提取/重建共用 */
export const REF_TOKEN_RE = /(图\d+|视频\d+|音频\d+)/g;

/** 素材芯片的引用编号：同类素材按加入顺序编号（图1/视频1/音频1）；doc/link 无编号 */
export function labelOfChips(chips: ComposerChip[], chip: ComposerChip): string | null {
  if (chip.kind === "doc" || chip.kind === "link") return null;
  const same = chips.filter((c) => c.kind === chip.kind);
  const idx = same.findIndex((c) => c.key === chip.key) + 1;
  return `${KIND_LABEL[chip.kind]}${idx}`;
}

/** 用 DOM API 填充药丸内容（缩略图 + 流光紫编号文字），供创建与刷新复用 */
export function updatePillContent(
  el: HTMLElement,
  chip: ComposerChip,
  label: string
) {
  el.textContent = "";
  const thumb = document.createElement("span");
  thumb.className =
    "inline-block h-[1.2em] w-[1.2em] shrink-0 overflow-hidden rounded border border-hairline bg-paper text-center text-[0.9em] leading-[1.2em] text-faint";
  if (chip.kind === "image" && chip.record) {
    const img = document.createElement("img");
    img.src = chip.record.url;
    img.alt = label;
    img.className = "h-full w-full object-cover";
    thumb.appendChild(img);
  } else if (chip.status === "uploading") {
    // 上传中：小加载圈（DOM 场景无法用 React 组件）
    thumb.innerHTML =
      '<span class="inline-block h-[0.9em] w-[0.9em] animate-spin rounded-full border border-faint border-t-accent"></span>';
  } else {
    thumb.innerHTML = KIND_SVG[chip.kind] ?? KIND_SVG.image;
  }
  const text = document.createElement("span");
  text.className = "text-[0.92em] font-medium leading-none text-accent";
  text.textContent = label;
  el.append(thumb, text);
}

/** 创建药丸节点（data-token 供文本提取，contenteditable=false 原子删除） */
export function makePill(chip: ComposerChip, label: string): HTMLElement {
  const el = document.createElement("span");
  el.contentEditable = "false";
  el.dataset.token = label;
  el.className = PILL_CLS;
  updatePillContent(el, chip, label);
  return el;
}

/** 用快照文本 + 芯片重建编辑器内容（引用标记重新变回药丸节点；素材已删则退化为纯文本标记） */
export function rebuildEditor(
  editor: HTMLElement,
  text: string,
  chips: ComposerChip[]
) {
  const map = new Map<string, ComposerChip>();
  for (const c of chips) {
    // 用传入的芯片数组计算编号（而非闭包状态），重新编辑场景才正确
    const l = labelOfChips(chips, c);
    if (l) map.set(l, c);
  }
  editor.textContent = "";
  text.split("\n").forEach((line, li) => {
    if (li > 0) editor.appendChild(document.createElement("br"));
    let last = 0;
    const re = new RegExp(REF_TOKEN_RE.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) {
        editor.appendChild(document.createTextNode(line.slice(last, m.index)));
      }
      const chip = map.get(m[0]);
      // 素材还在 → 药丸；已不在 → 保留纯文本标记
      editor.appendChild(
        chip ? makePill(chip, m[0]) : document.createTextNode(m[0])
      );
      last = m.index + m[0].length;
    }
    if (last < line.length) {
      editor.appendChild(document.createTextNode(line.slice(last)));
    }
  });
}
