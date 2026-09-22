// 技能选择器：composer「技能」按钮弹层（搜索 + 列表 + 上传入口）与上传弹窗。
// 弹层开关闭合沿用 page.tsx 的 data-pop 模式（容器内点击不关，点容器外关）。
"use client";

import { useEffect, useRef, useState } from "react";
import type { AgentSkill } from "@/lib/agentTypes";
import { BookIcon, CloseIcon, FolderIcon, TrashIcon, UploadIcon } from "@/components/icons";

/** slug 规则（与后端 isValidSkillSlug 一致：小写字母/数字/连字符，1-64 位） */
const SLUG_RE = /^[a-z0-9-]{1,64}$/;

/**
 * 技能列表模块级缓存：首次打开面板拉一次，之后不再因打开面板/切会话/轮询重复请求；
 * 仅上传/删除成功后失效重拉（服务端 listSkills 的 60s 缓存同理，上传/删除走 invalidateSkillsCache）。
 */
let skillsCache: AgentSkill[] | null = null;

/** 当前用户是否 admin（模块级缓存；后端以 username === "admin" 判定，/api/auth/me 透出 username） */
let adminCache: boolean | null = null;
async function fetchIsAdmin(): Promise<boolean> {
  if (adminCache !== null) return adminCache;
  try {
    const res = await fetch("/api/auth/me", { cache: "no-store" });
    const data = await res.json().catch(() => null);
    adminCache = res.ok && data?.user?.username === "admin";
  } catch {
    return false; // 网络异常不缓存，下次再试
  }
  return adminCache;
}

interface UploadDialogProps {
  onClose(): void;
  onUploaded(skill: AgentSkill): void;
  onToast(msg: string): void;
}

/** 上传技能弹窗：单 SKILL.md 或整个目录（目录内相对路径经文件 part 的 fieldname 传给后端） */
function SkillUploadDialog({ onClose, onUploaded, onToast }: UploadDialogProps) {
  const [slug, setSlug] = useState("");
  const [files, setFiles] = useState<{ path: string; file: File }[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const singleRef = useRef<HTMLInputElement>(null);
  const dirRef = useRef<HTMLInputElement>(null);

  function pickSingle(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    // 单文件：fieldname 用 "file"，后端回落 filename（SKILL.md）
    setFiles([{ path: "file", file: f }]);
    setError("");
  }

  function pickDir(e: React.ChangeEvent<HTMLInputElement>) {
    const list = Array.from(e.target.files ?? []);
    if (list.length === 0) return;
    // webkitRelativePath 形如 <目录名>/<相对路径>：去掉首段目录名，使 SKILL.md 位于根级
    const picked = list.map((f) => ({
      path: (f.webkitRelativePath || f.name).split("/").slice(1).join("/"),
      file: f,
    }));
    setFiles(picked);
    // 目录名是合法 slug 时预填；中文等非法目录名留空由用户手填
    const dirName = (list[0].webkitRelativePath || "").split("/")[0] ?? "";
    if (!slug && SLUG_RE.test(dirName)) setSlug(dirName);
    setError("");
  }

  async function submit() {
    const trimmed = slug.trim();
    if (!SLUG_RE.test(trimmed)) {
      setError("请填写技能标识（小写字母/数字/连字符，1-64 位）");
      return;
    }
    if (files.length === 0) {
      setError("请选择 SKILL.md 文件或包含它的目录");
      return;
    }
    // 前端预检：恰含一个根级 SKILL.md（后端同款校验兜底，预检为了早报错）
    const rootSkill = files.filter((f) => f.path.toLowerCase() === "skill.md");
    if (rootSkill.length !== 1 && files[0]?.path !== "file") {
      setError("目录下必须恰含一个根级 SKILL.md 文件");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const form = new FormData();
      form.append("slug", trimmed);
      // 关键：busboy 会把 filename 归一为 basename，相对路径必须走文件 part 的
      // fieldname 传递（fieldname 为 "file" 时后端回落 filename）
      for (const f of files) form.append(f.path, f.file, f.file.name);
      const res = await fetch("/api/skills/upload", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "上传失败，请稍后重试");
        return;
      }
      onToast("技能上传成功");
      onUploaded({ slug: data.slug, name: trimmed, description: "" });
    } catch {
      setError("网络错误，上传失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/20"
      onClick={onClose}
    >
      <div
        className="w-96 rounded-2xl bg-surface p-5 shadow-2xl animate-pop"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-ink">上传技能</h3>
          <button onClick={onClose} className="text-faint hover:text-muted">
            <CloseIcon width={14} height={14} />
          </button>
        </div>
        <label className="block text-xs font-medium text-muted">
          技能标识（slug）
          <input
            value={slug}
            onChange={(e) => {
              setSlug(e.target.value);
              setError("");
            }}
            placeholder="小写字母/数字/连字符，如 drama-script"
            className="mt-1.5 w-full rounded-lg border border-hairline px-2 py-1.5 text-sm font-normal text-ink focus:border-accent focus:outline-none"
          />
        </label>
        <div className="mt-3 flex gap-2">
          <button
            onClick={() => singleRef.current?.click()}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-dashed border-hairline py-2.5 text-xs text-muted transition hover:border-accent/50 hover:text-accent"
          >
            <UploadIcon width={14} height={14} /> 选择 SKILL.md
          </button>
          <button
            onClick={() => dirRef.current?.click()}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-dashed border-hairline py-2.5 text-xs text-muted transition hover:border-accent/50 hover:text-accent"
          >
            <FolderIcon width={14} height={14} /> 选择技能目录
          </button>
        </div>
        {files.length > 0 && (
          <p className="mt-2 text-xs text-faint">
            已选 {files.length} 个文件：{files[0].file.name}
            {files.length > 1 ? ` 等` : ""}
          </p>
        )}
        {error && <p className="mt-2 text-xs text-danger">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-full px-4 py-1.5 text-sm text-muted hover:bg-paper"
          >
            取消
          </button>
          <button
            onClick={() => void submit()}
            disabled={busy}
            className="rounded-full bg-ink px-4 py-1.5 text-sm text-surface hover:bg-ink/85 disabled:opacity-40"
          >
            {busy ? "上传中…" : "上传"}
          </button>
        </div>
        {/* 目录选择：webkitdirectory 非标准属性，TS 类型里没有，展开注入 */}
        <input
          ref={singleRef}
          type="file"
          accept=".md"
          className="hidden"
          onChange={pickSingle}
        />
        <input
          ref={dirRef}
          type="file"
          className="hidden"
          onChange={pickDir}
          {...({ webkitdirectory: "true" } as object)}
        />
      </div>
    </div>
  );
}

export default function SkillPicker({
  selected,
  onSelect,
  onToast,
  open,
  onOpenChange,
}: {
  selected: AgentSkill | null;
  onSelect(skill: AgentSkill | null): void;
  onToast(msg: string): void;
  /** 受控开闭（按钮入口与输入框「/」快捷键共用同一面板，行为一致） */
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const [skills, setSkills] = useState<AgentSkill[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  // 键盘导航高亮下标：序列 = 过滤后技能列表 + 末尾「上传技能」项（admin 删除按钮不进序列）
  const [activeIndex, setActiveIndex] = useState(0);
  // hover 同步高亮的门槛：弹层向上展开，打开瞬间鼠标常恰好悬停在靠下的行上，
  // onMouseEnter 会抢走默认高亮（第一项）——鼠标真正移动后才受理 hover 同步
  const hoverReadyRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const uploadItemRef = useRef<HTMLButtonElement>(null);

  /** 拉列表：有模块级缓存直接用；force 时失效重拉（上传/删除成功后调用） */
  async function load(force = false) {
    if (!force && skillsCache) {
      setSkills(skillsCache);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/skills", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onToast(data.error ?? "技能列表加载失败");
        return;
      }
      skillsCache = (data.skills as AgentSkill[]) ?? [];
      setSkills(skillsCache);
    } catch {
      onToast("网络错误，技能列表加载失败");
    } finally {
      setLoading(false);
    }
  }

  /** 删除技能（仅 admin 可见入口；破坏性操作有 confirm） */
  async function removeSkill(skill: AgentSkill) {
    if (!window.confirm(`确定删除技能「${skill.name}」吗？`)) return;
    try {
      const res = await fetch(`/api/skills/${skill.slug}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onToast(data.error ?? "删除技能失败");
        return;
      }
      onToast("技能已删除");
      // 删的是当前选中技能则摘掉芯片
      if (selected?.slug === skill.slug) onSelect(null);
      skillsCache = null;
      await load(true);
    } catch {
      onToast("网络错误，删除技能失败");
    }
  }

  /** 开闭收口：高亮重置放在「关闭」侧——「/」快捷键入口直接调 onOpenChange(true)
   *  不经本函数，打开侧重置盖不住它；而关闭路径（Esc/点外部/Enter）都经这里，
   *  关闭即重置可保证两个入口下次打开都从首项开始 */
  function handleOpenChange(next: boolean) {
    if (!next) setActiveIndex(0);
    else hoverReadyRef.current = false; // 打开时重置 hover 门槛（默认高亮第一项）
    onOpenChange(next);
  }

  // 打开面板 → 缓存为空则加载 + admin 判定。两个打开入口（「技能」按钮 / 输入框「/」）
  // 都体现为受控 open 变 true，挂监听比分别挂加载更不易漏（/ 路径曾漏加载显示空列表）。
  // setTimeout 避开 effect 体内同步 setState（react-hooks/set-state-in-effect 规则）。
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      if (!skillsCache) void load();
      void fetchIsAdmin().then(setIsAdmin);
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // data-pop 模式：点容器外关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-skill-pop]")) {
        handleOpenChange(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, onOpenChange]);

  const filtered = skills.filter(
    (s) =>
      !search.trim() ||
      s.name.includes(search.trim()) ||
      s.description.includes(search.trim()) ||
      s.slug.includes(search.trim())
  );

  // 键盘导航：面板打开期间挂 document keydown（capture 阶段）——
  // 焦点在 textarea（「/」唤起）或搜索框（按钮唤起）都生效；preventDefault 防
  // 方向键移动 textarea 光标、Enter 在 textarea 换行/搜索框默认行为。到顶/到底停住不循环。
  useEffect(() => {
    if (!open) return;
    const last = filtered.length; // 末尾「上传技能」项的下标
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) =>
          Math.min(last, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))
        );
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const s = filtered[activeIndex];
        handleOpenChange(false);
        if (s) {
          onSelect(s); // 技能项：选中挂载芯片并关面板
        } else {
          setUploadOpen(true); // 上传项：打开上传弹窗
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        handleOpenChange(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, filtered, activeIndex]);

  // 高亮项滚入视野（长列表防看不见；末尾上传项在列表容器外，单独处理）
  useEffect(() => {
    if (!open) return;
    const el =
      activeIndex < filtered.length
        ? (listRef.current?.children[activeIndex] as HTMLElement | undefined)
        : uploadItemRef.current;
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open, filtered.length]);

  return (
    <div className="relative" data-skill-pop>
      <button
        onClick={() => handleOpenChange(!open)} // 加载/admin 判定在 open 监听里统一做
        className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-surface px-3 py-1.5 text-sm text-muted transition hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
        title="选择技能"
      >
        <BookIcon width={14} height={14} />
        {selected ? selected.name : "技能"}
        <span className="text-xs text-faint">▾</span>
      </button>
      {open && (
        <div
          className="absolute bottom-full left-0 z-40 mb-2 w-80 overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xl animate-pop"
          onMouseMove={() => {
            hoverReadyRef.current = true; // 面板内鼠标真正移动后才受理 hover 同步高亮
          }}
        >
          <div className="border-b border-hairline p-2">
            <input
              autoFocus
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setActiveIndex(0); // 过滤变化时高亮重置到首项
              }}
              placeholder="搜索技能名称或描述…"
              className="w-full rounded-lg bg-paper px-2.5 py-1.5 text-sm text-ink focus:outline-none"
            />
          </div>
          {/* 取消技能入口：仅当前有选中技能时显示（在列表容器外，不占键盘序列/滚动索引） */}
          {selected && (
            <button
              onClick={() => {
                onSelect(null);
                handleOpenChange(false);
              }}
              className="flex w-full items-center gap-2 border-b border-hairline px-3 py-2 text-left text-sm text-danger transition hover:bg-danger-soft"
            >
              <CloseIcon width={14} height={14} />
              不使用技能（当前：{selected.name}）
            </button>
          )}
          <div ref={listRef} className="max-h-64 overflow-y-auto py-1">
            {loading ? (
              <p className="px-3 py-3 text-sm text-faint">加载中…</p>
            ) : filtered.length === 0 ? (
              <p className="px-3 py-3 text-sm text-faint">
                {skills.length === 0 ? "暂无技能，可点击下方上传" : "没有匹配的技能"}
              </p>
            ) : (
              filtered.map((s, i) => (
                <div
                  key={s.slug}
                  className={`flex items-center gap-1 transition hover:bg-accent-soft ${
                    i === activeIndex ? "bg-accent-soft" : "" // 键盘高亮与 hover 同态
                  }`}
                >
                  <button
                    onMouseEnter={() => {
                      // 鼠标移动前不受理（防打开瞬间悬停项抢高亮），移动后与键盘序列同步
                      if (hoverReadyRef.current) setActiveIndex(i);
                    }}
                    onClick={() => {
                      onSelect(s);
                      handleOpenChange(false);
                    }}
                    className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between">
                        <span className="truncate text-sm text-ink">{s.name}</span>
                        {selected?.slug === s.slug && (
                          <span className="text-accent">✓</span>
                        )}
                      </span>
                      <span className="block truncate text-xs text-faint">
                        {s.description}
                      </span>
                    </span>
                  </button>
                  {/* 删除入口仅 admin（与后端 DELETE /api/skills/:slug 的判定一致） */}
                  {isAdmin && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation(); // 不触发选中
                        void removeSkill(s);
                      }}
                      title={`删除技能 ${s.name}`}
                      className="mr-2 shrink-0 rounded-md p-1 text-faint transition hover:bg-danger-soft hover:text-danger"
                    >
                      <TrashIcon width={14} height={14} />
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
          <button
            ref={uploadItemRef}
            onMouseEnter={() => {
              if (hoverReadyRef.current) setActiveIndex(filtered.length);
            }}
            onClick={() => {
              handleOpenChange(false);
              setUploadOpen(true);
            }}
            className={`flex w-full items-center gap-2 border-t border-hairline px-3 py-2.5 text-sm text-muted transition hover:bg-accent-soft hover:text-accent ${
              activeIndex === filtered.length ? "bg-accent-soft text-accent" : ""
            }`}
          >
            <UploadIcon width={14} height={14} /> 上传技能
          </button>
        </div>
      )}
      {uploadOpen && (
        <SkillUploadDialog
          onClose={() => setUploadOpen(false)}
          onToast={onToast}
          onUploaded={(skill) => {
            setUploadOpen(false);
            // 上传成功：失效缓存重拉，并选中列表里的真实条目（名称/描述以列表为准）
            skillsCache = null;
            void load(true).then(() => {
              const fresh = skillsCache?.find((s) => s.slug === skill.slug);
              onSelect(fresh ?? skill);
            });
          }}
        />
      )}
    </div>
  );
}
