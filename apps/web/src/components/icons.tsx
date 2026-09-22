import type { SVGProps } from "react";

/**
 * 全站统一线性图标（24 视框、currentColor 描边），替代 emoji。
 * React 场景直接用组件；DOM API 场景（contentEditable 药丸）用底部 KIND_SVG 字符串。
 */

type P = SVGProps<SVGSVGElement>;

function base(props?: P): P {
  return {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true",
    ...props,
  };
}

export const SparkIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 3l2.1 5.9L20 11l-5.9 2.1L12 19l-2.1-5.9L4 11l5.9-2.1L12 3z" />
  </svg>
);

export const FolderIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M3.5 7a2 2 0 012-2h4l2 2.5h7a2 2 0 012 2V17a2 2 0 01-2 2h-13a2 2 0 01-2-2V7z" />
  </svg>
);

export const ImageIcon = (p: P) => (
  <svg {...base(p)}>
    <rect x="3.5" y="5" width="17" height="14" rx="2" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="M20.5 15.5L16 11l-7.5 7.5" />
  </svg>
);

export const VideoIcon = (p: P) => (
  <svg {...base(p)}>
    <rect x="3" y="6.5" width="13" height="11" rx="2" />
    <path d="M16 10.5l5-2.7v8.4l-5-2.7" />
  </svg>
);

export const AudioIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M9 17.5V6l10-2.2v11.7" />
    <circle cx="6.5" cy="17.5" r="2.5" />
    <circle cx="16.5" cy="15.5" r="2.5" />
  </svg>
);

export const DocIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M7 3.5h6.5L18 8v11a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 016 19V5a1.5 1.5 0 011-1.5z" />
    <path d="M13.5 3.5V8H18" />
  </svg>
);

export const LinkIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M10 14.5a4 4 0 005.7 0l2.8-2.8a4 4 0 00-5.7-5.7l-1.4 1.4" />
    <path d="M14 9.5a4 4 0 00-5.7 0l-2.8 2.8a4 4 0 005.7 5.7l1.4-1.4" />
  </svg>
);

export const PaperclipIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M8.5 12.5l5.8-5.8a2.6 2.6 0 013.7 3.7l-6.8 6.8a4.4 4.4 0 01-6.2-6.2l6.3-6.3" />
  </svg>
);

export const UploadIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 15.5v-11m0 0l-4 4m4-4l4 4" />
    <path d="M4.5 19.5h15" />
  </svg>
);

export const DownloadIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 4.5v11m0 0l-4-4m4 4l4-4" />
    <path d="M4.5 19.5h15" />
  </svg>
);

export const PlusIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);

export const CloseIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
  </svg>
);

export const ArrowUpIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 19V5m0 0l-6 6m6-6l6 6" />
  </svg>
);

export const SettingsIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M4 8h9M17.5 8H20M4 16h3M11.5 16H20" />
    <circle cx="14.5" cy="8" r="2.3" />
    <circle cx="8.5" cy="16" r="2.3" />
  </svg>
);

export const TrashIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M4.5 7h15M9.5 7V5a1 1 0 011-1h3a1 1 0 011 1v2M6.5 7l.9 12a1.5 1.5 0 001.5 1.4h6.2a1.5 1.5 0 001.5-1.4l.9-12" />
  </svg>
);

export const LogoutIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M14 8V6.5A2.5 2.5 0 0011.5 4h-5A2.5 2.5 0 004 6.5v11A2.5 2.5 0 006.5 20h5a2.5 2.5 0 002.5-2.5V16" />
    <path d="M9.5 12H21m0 0l-3.5-3.5M21 12l-3.5 3.5" />
  </svg>
);

/** 双尖括号：收起对话栏（«） */
export const CollapseIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M11 6l-6 6 6 6M17.5 6l-6 6 6 6" />
  </svg>
);

/** 双尖括号：展开对话栏（»） */
export const ExpandIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M13 6l6 6-6 6M6.5 6l6 6-6 6" />
  </svg>
);

export const WarningIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 4.5L21 19.5H3L12 4.5z" />
    <path d="M12 10v4.5M12 17.2v.3" />
  </svg>
);

export const InfoIcon = (p: P) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 11v5M12 7.5v.3" />
  </svg>
);

export const FilmIcon = (p: P) => (
  <svg {...base(p)}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M7.5 5v14M16.5 5v14M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21" />
  </svg>
);

export const ClockIcon = (p: P) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </svg>
);

/** 机器人：Agent 模式标识/会话占位图 */
export const BotIcon = (p: P) => (
  <svg {...base(p)}>
    <rect x="4.5" y="8" width="15" height="11" rx="2.5" />
    <path d="M12 8V4.5M12 4.5h.01" />
    <path d="M9 12.5v.3M15 12.5v.3M9.5 16h5" />
  </svg>
);

/** 书本：技能（skill）入口 */
export const BookIcon = (p: P) => (
  <svg {...base(p)}>
    <path d="M4.5 5.5A2 2 0 016.5 3.5H19.5v15H7a2.5 2.5 0 00-2.5 2.5V5.5z" />
    <path d="M4.5 18.5A2.5 2.5 0 017 16h12.5" />
  </svg>
);

/* ===== DOM API 场景用 SVG 字符串（contentEditable 药丸无法用 React 组件） ===== */

const SVG_ATTRS =
  'width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';

/** 素材类型 → 内联 SVG 字符串（配合 thumb 的 text-* 颜色继承） */
export const KIND_SVG: Record<string, string> = {
  image: `<svg ${SVG_ATTRS}><rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 15.5L16 11l-7.5 7.5"/></svg>`,
  video: `<svg ${SVG_ATTRS}><rect x="3" y="6.5" width="13" height="11" rx="2"/><path d="M16 10.5l5-2.7v8.4l-5-2.7"/></svg>`,
  audio: `<svg ${SVG_ATTRS}><path d="M9 17.5V6l10-2.2v11.7"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/></svg>`,
};

/** 关闭 ×（DOM API 场景用，如 Agent 编辑区的技能胶囊） */
export const CLOSE_SVG = `<svg ${SVG_ATTRS}><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>`;
