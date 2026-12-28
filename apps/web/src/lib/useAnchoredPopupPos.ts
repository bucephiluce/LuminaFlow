// 光标/按钮跟随弹层的定位 hook：portal + fixed 场景通用（如 @ 引用素材列表）。
// 在 useLayoutEffect 内直接写 DOM style（不经 state，避免级联渲染），并监听滚动/缩放实时跟随；
// JSX 侧 style 固定写 left:0, top:0, visibility:"hidden" 作为首帧初值，React 重渲染不会因 style diff 覆盖实测坐标。

"use client";

import { useLayoutEffect, type RefObject } from "react";

export interface PopupAnchorRect {
  left: number;
  top: number;
  bottom: number;
}

/**
 * 计算弹层 fixed 左上角坐标：
 * - prefer="below"（键入 @ 触发）：优先放锚点下方，下方空间不足且上方更宽裕时翻到上方；
 * - prefer="above"（工具栏按钮触发）：优先放按钮上方，上方不够且下方更宽裕时翻到下方；
 * - 水平以锚点左缘对齐并夹在视口内（两侧留 margin），垂直兜底夹在视口内。
 */
export function computeAnchoredPopupPosition(
  anchor: PopupAnchorRect,
  popSize: { width: number; height: number },
  viewport: { width: number; height: number },
  prefer: "above" | "below",
  gap = 6
): { left: number; top: number } {
  const margin = 8;
  const left = Math.max(
    margin,
    Math.min(anchor.left, viewport.width - popSize.width - margin)
  );
  const spaceAbove = anchor.top - margin;
  const spaceBelow = viewport.height - anchor.bottom - margin;
  const placeBelow =
    prefer === "below"
      ? spaceBelow >= popSize.height || spaceBelow >= spaceAbove
      : !(spaceAbove >= popSize.height || spaceAbove >= spaceBelow);
  const desiredTop = placeBelow
    ? anchor.bottom + gap
    : anchor.top - popSize.height - gap;
  const maxTop = Math.max(margin, viewport.height - popSize.height - margin);
  const top = Math.max(margin, Math.min(desiredTop, maxTop));
  return { left, top };
}

/** 取 Text 节点指定字符的屏幕矩形（如刚键入的「@」）；失效时回落当前选区折叠光标矩形 */
export function charAnchorRect(
  node: Text | undefined | null,
  offset: number
): PopupAnchorRect | null {
  if (
    node &&
    node.parentNode &&
    offset >= 0 &&
    offset + 1 <= (node.textContent?.length ?? 0)
  ) {
    const r = document.createRange();
    r.setStart(node, offset);
    r.setEnd(node, offset + 1);
    let rect = r.getBoundingClientRect();
    if (rect.height === 0) {
      r.collapse(false);
      rect = r.getBoundingClientRect();
    }
    if (rect.height > 0 || rect.width > 0) {
      return { left: rect.left, top: rect.top, bottom: rect.bottom };
    }
  }
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const r = sel.getRangeAt(0).cloneRange();
    r.collapse(true);
    const rect = r.getBoundingClientRect();
    if (rect.height > 0 || rect.width > 0 || rect.top > 0 || rect.left > 0) {
      return { left: rect.left, top: rect.top, bottom: rect.bottom };
    }
  }
  return null;
}

/**
 * 弹层打开期间跟随锚点位置：挂载后首帧绘制前完成测量定位并置为可见，
 * 并监听捕获阶段 scroll（含编辑器内部滚动）与 window resize 实时重测。
 */
export function useAnchoredPopupPos({
  open,
  prefer,
  popRef,
  markRef,
  buttonRef,
  fallbackRect,
}: {
  open: boolean;
  prefer: "above" | "below";
  popRef: RefObject<HTMLDivElement | null>;
  markRef?: RefObject<{ node: Text; offset: number } | null>;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  fallbackRect?: PopupAnchorRect | null;
}): void {
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const pop = popRef.current;
      if (!pop) return;
      let anchor: PopupAnchorRect | null = null;
      if (prefer === "below") {
        const mark = markRef?.current;
        anchor =
          (mark
            ? charAnchorRect(mark.node, mark.offset)
            : charAnchorRect(null, 0)) ??
          fallbackRect ??
          null;
      } else if (buttonRef?.current) {
        const b = buttonRef.current.getBoundingClientRect();
        anchor = { left: b.left, top: b.top, bottom: b.bottom };
      }
      if (!anchor) return;
      const next = computeAnchoredPopupPosition(
        anchor,
        { width: pop.offsetWidth || 288, height: pop.offsetHeight || 256 },
        { width: window.innerWidth, height: window.innerHeight },
        prefer
      );
      pop.style.left = `${next.left}px`;
      pop.style.top = `${next.top}px`;
      pop.style.visibility = "visible";
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, prefer, popRef, markRef, buttonRef, fallbackRect]);
}
