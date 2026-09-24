// Agent 主面板：会话消息流 + 各 stage 的确认操作区 + 轮询。
// 数据流：GET /api/agent/sessions/:id（session + messages + tasks）3s 轮询
// （run 进行中 / 有进行中任务 / 等待 assistant 回复时满频，稳定后降频 8 拍一次）。
// 发送/确认是写操作：成功后立即 load 一次，后续靠轮询跟进 worker 产出。
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { GenerationTask } from "@/lib/types";
import type {
  AgentMessage,
  AgentSession,
  AgentSessionDetail,
  AgentSkill,
  AssetPromptsProposal,
  ProposalPayload,
  ScriptProposal,
  VideoPlanProposal,
} from "@/lib/agentTypes";
import type { AgentSendInput } from "./AgentComposer";
import LazyVideo from "@/components/LazyVideo";
import {
  BotIcon,
  CloseIcon,
  DownloadIcon,
  ExpandIcon,
  ImageIcon,
  VideoIcon,
  WarningIcon,
} from "@/components/icons";

const STAGE_TEXT: Record<string, string> = {
  collecting: "需求沟通中",
  script_review: "剧本待确认",
  asset_prompts_review: "资产提示词待确认",
  image_generating: "图片生成中",
  asset_select: "待选定资产",
  video_review: "视频计划待确认",
  video_generating: "视频生成中",
  delivered: "已交付",
};

/** 耗时格式化（机器数据 font-mono 用）：42s / 3m12s / 1h2m3s */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${m}m${s}s`;
  return `${m}m${s}s`;
}

/**
 * 每条 assistant 消息的「本轮耗时」：该消息与其触发用户消息（最近一条 id 更小的 user 消息）
 * 的 createdAt 差值。没有前置 user 消息（异常数据）返回 null 不显示。
 */
function roundDurationOf(
  messages: AgentMessage[],
  assistant: AgentMessage
): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.id >= assistant.id) continue;
    if (m.role === "user") return assistant.createdAt - m.createdAt;
  }
  return null;
}

/** 任务状态小徽标（配色对齐 page.tsx 的 StatusBadge） */
function MiniStatus({ status }: { status: GenerationTask["status"] }) {
  const text =
    status === "succeeded"
      ? "成功"
      : status === "failed"
        ? "失败"
        : status === "submit_unknown"
          ? "结果未知"
          : status === "running"
            ? "生成中"
            : "排队中";
  const color =
    status === "succeeded"
      ? "bg-success-soft text-success"
      : status === "failed" || status === "submit_unknown"
        ? "bg-danger-soft text-danger"
        : "bg-accent-soft text-accent";
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${color}`}>
      {text}
    </span>
  );
}

/** 下载产物：<a> 直连 OSS 预签名附件 URL（导航不走 CORS；与 page.tsx 同一实现） */
function downloadAsset(key: string, filename: string) {
  const a = document.createElement("a");
  a.href = `/api/assets/sign?key=${encodeURIComponent(key)}&download=1&name=${encodeURIComponent(filename)}`;
  a.click();
}

/** 提案卡片：script 分镜列表 / asset_prompts 提示词 / video_plan 计划（机器数据 font-mono） */
function ProposalCard({
  payload,
  signMap,
}: {
  payload: ProposalPayload;
  signMap: Record<string, string>;
}) {
  if (payload.type === "script") {
    const p = payload as ScriptProposal;
    return (
      <div className="mt-2 flex flex-col gap-2">
        {p.scenes.map((s) => (
          <div key={s.no} className="rounded-xl bg-paper p-3">
            <p className="text-sm font-medium text-ink">
              <span className="mr-1.5 font-mono text-xs text-faint">#{s.no}</span>
              {s.title}
            </p>
            <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-muted">
              {s.description}
            </p>
          </div>
        ))}
      </div>
    );
  }
  if (payload.type === "asset_prompts") {
    const p = payload as AssetPromptsProposal;
    return (
      <div className="mt-2 flex flex-col gap-2">
        {p.items.map((it) => (
          <div key={it.key} className="rounded-xl bg-paper p-3">
            <p className="text-sm font-medium text-ink">
              {it.purpose}
              <span className="ml-2 font-mono text-xs text-faint">{it.key}</span>
              {it.imageSize && (
                <span className="ml-2 font-mono text-xs text-faint">{it.imageSize}</span>
              )}
            </p>
            <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-muted">
              {it.prompt}
            </p>
            {it.referenceAssetKeys && it.referenceAssetKeys.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {it.referenceAssetKeys.map((key) =>
                  signMap[key] ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={key}
                      src={signMap[key]}
                      alt=""
                      loading="lazy"
                      className="h-12 w-12 rounded-md border border-hairline object-cover"
                    />
                  ) : (
                    <span
                      key={key}
                      className="flex h-12 w-12 items-center justify-center rounded-md border border-hairline text-faint"
                    >
                      <ImageIcon width={16} height={16} />
                    </span>
                  )
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }
  const p = payload as VideoPlanProposal;
  return (
    <div className="mt-2 flex flex-col gap-2">
      {p.items.map((it) => (
        <div key={it.key} className="rounded-xl bg-paper p-3">
          <p className="text-sm font-medium text-ink">
            <span className="font-mono text-xs text-faint">{it.key}</span>
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-muted">
            {it.prompt}
          </p>
          {it.referenceAssetKeys.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {it.referenceAssetKeys.map((key) =>
                signMap[key] ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    key={key}
                    src={signMap[key]}
                    alt=""
                    loading="lazy"
                    className="h-12 w-12 rounded-md border border-hairline object-cover"
                  />
                ) : (
                  <span
                    key={key}
                    className="flex h-12 w-12 items-center justify-center rounded-md border border-hairline text-faint"
                  >
                    <ImageIcon width={16} height={16} />
                  </span>
                )
              )}
            </div>
          )}
          <p className="mt-2 font-mono text-xs text-faint">
            {[
              it.ratio,
              it.resolution,
              it.duration !== undefined
                ? it.duration === -1
                  ? "智能时长"
                  : `${it.duration}s`
                : null,
              it.audio === undefined ? null : it.audio ? "含音轨" : "无音轨",
            ]
              .filter(Boolean)
              .join(" · ") || "默认参数"}
          </p>
        </div>
      ))}
    </div>
  );
}

/** task_status 消息关联的生成任务迷你卡片（缩略图 + 状态 + 失败重试） */
function MiniTaskCard({
  task,
  onRetry,
}: {
  task: GenerationTask;
  onRetry(id: string): void;
}) {
  const isImage = task.creationType === "image";
  return (
    <div className="flex items-center gap-2.5 rounded-xl border border-hairline bg-surface p-2">
      <span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-paper text-faint">
        {task.status === "succeeded" && task.videoPath ? (
          isImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={task.videoPath}
              alt=""
              loading="lazy"
              className="h-full w-full object-cover"
            />
          ) : (
            <LazyVideo
              src={task.videoPath}
              muted
              playsInline
              className="h-full w-full object-cover"
            />
          )
        ) : task.status === "failed" || task.status === "submit_unknown" ? (
          <WarningIcon width={18} height={18} className="text-danger" />
        ) : (
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-faint border-t-accent" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs text-muted" title={task.params.prompt}>
          {task.params.prompt ?? "（无提示词）"}
        </span>
        <span className="mt-0.5 flex items-center gap-2">
          <MiniStatus status={task.status} />
          {(task.status === "failed" || task.status === "submit_unknown") && (
            <button
              onClick={() => onRetry(task.id)}
              title="重新提交该任务（会重新计费）"
              className="text-xs text-accent hover:underline"
            >
              重试
            </button>
          )}
        </span>
        {/* 失败原因：任务 error 是供应商/业务原文（上游饱和/审核/参数等），对用户决策有用 */}
        {(task.status === "failed" || task.status === "submit_unknown") &&
          task.error && (
            <span
              className="mt-0.5 block text-xs leading-4 text-danger"
              title={task.error}
              style={{
                display: "-webkit-box",
                WebkitLineClamp: 2,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              }}
            >
              {task.error}
            </span>
          )}
      </span>
      {isImage ? (
        <ImageIcon width={14} height={14} className="shrink-0 text-faint" />
      ) : (
        <VideoIcon width={14} height={14} className="shrink-0 text-faint" />
      )}
    </div>
  );
}

export default function AgentPanel({
  sessionId,
  skill,
  onToast,
  onSessionCreated,
  onSessionsChanged,
  onNewSession,
  registerSend,
  onSessionLoaded,
  onRunningChange,
}: {
  sessionId: number | null;
  /** 当前 composer 选中的技能（开场态提示与首条消息创建会话用） */
  skill: AgentSkill | null;
  onToast(msg: string): void;
  /** 首条消息创建会话后回传 id（由 page.tsx 记入状态与快照） */
  onSessionCreated(id: number): void;
  /** 会话列表有变化（新建会话）时刷新左侧栏 */
  onSessionsChanged(): void;
  /** failed 横幅「新建会话」：清空当前会话回到开场态 */
  onNewSession(): void;
  /** 注册/注销发送方法（AgentComposer 经 page.tsx 桥调用） */
  registerSend(fn: ((input: AgentSendInput) => Promise<boolean>) | null): void;
  /** 会话详情首次加载后回传 session（page.tsx 据此回显落库的 skillSlug/modelPrefs 到 composer） */
  onSessionLoaded(session: AgentSession): void;
  /** 会话 running 状态变化上报（composer 锁定/解锁；轮询 3s 内生效） */
  onRunningChange(running: boolean): void;
}) {
  const [detail, setDetail] = useState<AgentSessionDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [signMap, setSignMap] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmBusy, setConfirmBusy] = useState(false);
  // 图片放大预览（lightbox：asset_select 网格与交付图共用）
  const [preview, setPreview] = useState<{
    url: string;
    downloadKey?: string;
    name: string;
  } | null>(null);
  // 选资产环节「重新生成」的内联编辑区（taskId + 预填的原提示词 + 任务类型决定端点）
  const [regen, setRegen] = useState<{
    taskId: string;
    prompt: string;
    kind: "image" | "video";
  } | null>(null);
  const [regenBusy, setRegenBusy] = useState(false);
  // 等待 assistant 回复（刚发送完满频轮询；出现新 assistant 消息后解除）
  const [pendingReply, setPendingReply] = useState(false);
  // 流式回复文本（EventSource 增量累积；DB 落库回复到达后清空，以 DB 为准）
  const [streamText, setStreamText] = useState("");
  const streamRef = useRef<EventSource | null>(null);
  const sentMaxId = useRef(0);
  const pendingSince = useRef(0); // 等回复看门狗的起始时间（防 run 崩溃无回复时永久满频轮询）
  const loadedNotifiedRef = useRef(false); // onSessionLoaded 只回传一次（重挂载重置）
  const lastTitleRef = useRef<string | null>(null); // 上次见到的会话标题（变化才刷新列表）
  const lastRunningRef = useRef<boolean | null>(null); // 上次上报的 running（变化才上报）
  const seq = useRef(0);

  /** 关闭流式订阅（切会话/运行结束/出错都走这里；轮询兜底不受影响） */
  const closeStream = useCallback(() => {
    streamRef.current?.close();
    streamRef.current = null;
  }, []);

  const load = useCallback(async () => {
    if (!sessionId) return;
    const s = ++seq.current;
    try {
      const res = await fetch(`/api/agent/sessions/${sessionId}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => null);
      if (s !== seq.current) return; // 已有更新的请求，本响应作废
      if (!res.ok) {
        setLoadError(data?.error ?? "会话加载失败");
        return;
      }
      const next = data as AgentSessionDetail;
      setDetail(next);
      setLoadError("");
      // running 状态变化上报（composer 锁定/解锁用；开场态不锁，仅会话态生效）
      if (lastRunningRef.current !== next.session.running) {
        lastRunningRef.current = next.session.running;
        onRunningChange(next.session.running);
      }
      // 首次加载回传 session（page.tsx 回显落库的 skillSlug/modelPrefs 到 composer）
      if (!loadedNotifiedRef.current) {
        loadedNotifiedRef.current = true;
        onSessionLoaded(next.session);
      }
      // 标题变化（首条消息后的自动命名落库）→ 刷新左侧会话列表（命名 bug 修复：
      // 列表此前只在挂载时拉取，运行中命名的标题拿不到）
      if (lastTitleRef.current !== next.session.title) {
        lastTitleRef.current = next.session.title;
        onSessionsChanged();
      }
      if (
        next.messages.some(
          (m) => m.role === "assistant" && m.id > sentMaxId.current
        )
      ) {
        setPendingReply(false);
        setStreamText(""); // 落库回复到达 → 清空流式缓冲（以 DB 为准）
      }
    } catch {
      // 网络异常静默，下一轮再试
    }
  }, [sessionId, onSessionLoaded, onRunningChange, onSessionsChanged]);

  // 切换会话由 page.tsx 传 key={sessionId} 重挂载（全部本地状态自然重置）；
  // 首次加载走 setTimeout（对齐 page.tsx 首屏模式，避免 effect 体内同步 setState 级联渲染）
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);

  // 流式输出：会话 run 进行中（running 或刚发送等回复）时订阅 SSE 增量；
  // done/error 关闭后由轮询兜底（Redis/代理任一环节不可用都静默降级，不报错）
  useEffect(() => {
    const active =
      !!sessionId && (pendingReply || detail?.session.running === true);
    if (!active) {
      closeStream();
      return;
    }
    if (streamRef.current) return; // 已连接，不重复订阅
    const es = new EventSource(`/api/agent/sessions/${sessionId}/stream`);
    streamRef.current = es;
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data) as { d?: string; done?: boolean };
        if (data.done) {
          closeStream();
          return;
        }
        if (typeof data.d === "string" && data.d) {
          setStreamText((t) => t + data.d);
        }
      } catch {
        // 非 JSON 心跳/注释帧，忽略
      }
    };
    es.addEventListener("error", () => closeStream()); // 服务端显式 error 事件（订阅失败降级）
    es.onerror = () => closeStream(); // 连接级错误（Redis 不可用/代理断开 → 轮询兜底）
    return () => closeStream();
  }, [sessionId, pendingReply, detail?.session.running, closeStream]);

  // 轮询：活跃（run 进行中 / 有进行中任务 / 等回复 / 挂载宽限期）每 3s；稳定后降频 8 拍（≈24s）。
  // 「思考中」不盲信 session.running（库中 running 标志可能因 worker 异常滞留为 1，
  // 实测出现过 run 已结束但 running 未复位 → 指示器永不消失）：已有新 assistant 回复
  // 覆盖最后一条 user 消息即视为本轮 run 已落定，不再显示思考中、也不再因此满频轮询。
  const msgs = detail?.messages ?? [];
  const lastUserId = msgs.reduce(
    (max, m) => (m.role === "user" ? Math.max(m.id, max) : max),
    0
  );
  const hasFreshReply =
    lastUserId > 0 &&
    msgs.some((m) => m.role === "assistant" && m.id > lastUserId);
  const thinking = !!detail && detail.session.running && !hasFreshReply;
  // 指示器 = 刚发送等回复（pendingReply）或 run 在进行中（thinking）。
  // pendingReply 必须算进去：新建会话的首条消息会触发 key 重挂载、panel 状态重置，
  // 此时 run 刚经发件箱派发、session.running 还没置位，只靠 running 会漏掉这段空窗。
  const showThinking = pendingReply || thinking;
  const activeRef = useRef(true);
  // 挂载宽限期：新建/切换会话后的 90s 内保持满频（发件箱派发 + LLM 首轮的完整窗口），
  // 否则首轮 load 看到「未在跑 + 无任务」会立即降频，run 完成时页面不刷新（实测 bug）。
  // 宽限期判定放在轮询 tick 里（mountedAt 是 ref，effect 体内调 Date.now() 会触发 purity 规则）
  const mountedAt = useRef(0); // 0 = 未初始化（purity 规则禁止 render 期 Date.now()）
  useEffect(() => {
    if (mountedAt.current === 0) mountedAt.current = Date.now();
  }, []);
  useEffect(() => {
    activeRef.current =
      pendingReply ||
      thinking ||
      (detail?.tasks.some(
        (t) => t.status === "queued" || t.status === "running"
      ) ??
        true);
  });
  const pendingReplyRef = useRef(false);
  useEffect(() => {
    pendingReplyRef.current = pendingReply;
  }, [pendingReply]);
  useEffect(() => {
    if (!sessionId) return;
    let idle = 0;
    const timer = setInterval(() => {
      if (document.hidden) return;
      // 等回复看门狗：run 崩溃无 assistant 回复时 120s 后降为低频轮询（不永久满频）
      if (pendingReplyRef.current && Date.now() - pendingSince.current > 120_000) {
        setPendingReply(false);
      }
      // 挂载宽限期内（新建/切换会话 90s）无条件满频
      const inGrace = Date.now() - mountedAt.current < 90_000;
      if (inGrace || activeRef.current) {
        idle = 0;
        void load();
      } else if (++idle >= 8) {
        idle = 0;
        void load();
      }
    }, 3000);
    const onVisible = () => {
      if (!document.hidden) {
        idle = 0;
        void load();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, sessionId]);

  // 消息里的 OSS 图片 key（用户附件 + 视频计划参考图）批量签名（对齐坑 11：一次 POST 批量签）
  useEffect(() => {
    if (!detail) return;
    const keys = new Set<string>();
    for (const m of detail.messages) {
      const p = m.payload as
        | { attachments?: unknown; items?: { referenceAssetKeys?: unknown }[] }
        | undefined;
      if (Array.isArray(p?.attachments)) {
        for (const a of p.attachments) {
          // 兼容两种形状：{label, key}（现行）/ 裸 string key（早期消息）
          if (typeof a === "string") keys.add(a);
          else if (a && typeof a === "object" && typeof (a as { key?: unknown }).key === "string") {
            keys.add((a as { key: string }).key);
          }
        }
      }
      if (Array.isArray(p?.items)) {
        for (const it of p.items) {
          if (Array.isArray(it.referenceAssetKeys)) {
            for (const k of it.referenceAssetKeys) {
              if (typeof k === "string") keys.add(k);
            }
          }
        }
      }
    }
    const missing = [...keys].filter((k) => !signMap[k]);
    if (missing.length === 0) return;
    fetch("/api/assets/sign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: missing }),
    })
      .then((r) => r.json())
      .then((d) => setSignMap((prev) => ({ ...prev, ...(d.urls ?? {}) })))
      .catch(() => {});
  }, [detail, signMap]);

  /** 发送（供 AgentComposer 经桥调用）：无会话/会话非 active 时先建会话再发；
   *  已有会话时每条消息携带当前偏好做热更新（服务端仅值变化才写库），技能变更同理 */
  const send = useCallback(
    async (input: AgentSendInput): Promise<boolean> => {
      try {
        let sid = sessionId;
        const isNewSession = !sid || !detail || detail.session.status !== "active";
        if (isNewSession) {
          const res = await fetch("/api/agent/sessions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(input.skillSlug ? { skillSlug: input.skillSlug } : {}),
              ...(input.modelPrefs ? { modelPrefs: input.modelPrefs } : {}),
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            onToast(data.error ?? "创建会话失败");
            return false;
          }
          sid = data.session.id as number;
          onSessionCreated(sid);
          onSessionsChanged();
        }
        const mres = await fetch(`/api/agent/sessions/${sid}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: input.text,
            ...(input.attachments.length > 0
              ? { attachments: input.attachments }
              : {}),
            // 已有会话：偏好/技能热更新（新建会话已在上面落定，不再携带）
            ...(!isNewSession
              ? {
                  ...(input.modelPrefs ? { modelPrefs: input.modelPrefs } : {}),
                  ...(input.skillSlug ? { skillSlug: input.skillSlug } : {}),
                  ...(input.clearSkill ? { clearSkill: true } : {}),
                }
              : {}),
          }),
        });
        const mdata = await mres.json().catch(() => ({}));
        if (!mres.ok) {
          onToast(mdata.error ?? "发送失败");
          return false;
        }
        sentMaxId.current = mdata.messageId as number;
        pendingSince.current = Date.now();
        setPendingReply(true);
        // 立即拉一次（用户消息可见），assistant 回复靠轮询跟进
        await load();
        return true;
      } catch {
        onToast("网络错误，发送失败");
        return false;
      }
    },
    [sessionId, detail, load, onToast, onSessionCreated, onSessionsChanged]
  );

  useEffect(() => {
    registerSend(send);
    return () => registerSend(null);
  }, [registerSend, send]);

  /** 结构化确认（剧本/提示词/选资产/视频计划）：后端按 stage 校验，失败文案直接 toast */
  async function confirm(action: string, selectedAssetKeys?: string[]) {
    if (!sessionId || confirmBusy) return;
    setConfirmBusy(true);
    try {
      const res = await fetch(`/api/agent/sessions/${sessionId}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          ...(selectedAssetKeys ? { selectedAssetKeys } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onToast(data.error ?? "操作失败");
        return;
      }
      sentMaxId.current = data.messageId as number;
      pendingSince.current = Date.now();
      setPendingReply(true);
      setSelected(new Set());
      await load();
    } catch {
      onToast("网络错误，操作失败");
    } finally {
      setConfirmBusy(false);
    }
  }

  /** 重试失败/结果未知的生成任务（会重新计费；后端置 queued 重新派发） */
  async function retryTask(id: string) {
    const res = await fetch(`/api/generations/${id}/retry`, { method: "POST" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      onToast(data.error ?? "重试失败");
      return;
    }
    onToast("已重新提交");
    await load();
  }

  /** 「重新生成」提交（图片=选资产环节 / 视频=交付成果区）：确定性直达 API（不经 LLM 轮），
   *  模型/尺寸（时长/比例/清晰度）/质量/参考图由后端沿用原任务参数，这里只发新提示词 */
  async function submitRegenerate() {
    if (!regen || !sessionId || regenBusy) return;
    const prompt = regen.prompt.trim();
    if (!prompt) return; // 空提示词禁提交（按钮已 disable，双保险）
    setRegenBusy(true);
    try {
      const res = await fetch(
        `/api/agent/sessions/${sessionId}/regenerate-${regen.kind}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ recordId: Number(regen.taskId), prompt }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onToast(data.error ?? "重新生成提交失败");
        return;
      }
      onToast(
        regen.kind === "image"
          ? "已提交重新生成，新图完成后会出现在网格里"
          : "已提交重新生成，新视频完成后会更新交付成果"
      );
      setRegen(null);
      await load();
    } finally {
      setRegenBusy(false);
    }
  }

  /* ==================== 渲染 ==================== */

  /** 「重新生成」内联编辑区（图片/视频共用）：只改提示词，其余参数由后端沿用原任务 */
  function renderRegenEditor() {
    if (!regen) return null;
    return (
      <div className="mb-3 rounded-xl border border-accent/40 bg-paper p-3">
        <p className="mb-2 text-xs font-medium text-muted">
          {regen.kind === "image"
            ? "调整提示词重新生成（模型/尺寸/质量/参考图沿用原图参数，会真实计费）"
            : "调整提示词重新生成（模型/时长/比例/清晰度/参考图沿用原视频参数，会真实计费）"}
        </p>
        <textarea
          value={regen.prompt}
          onChange={(e) =>
            setRegen((r) => (r ? { ...r, prompt: e.target.value } : r))
          }
          rows={4}
          maxLength={20000}
          className="w-full resize-y rounded-xl border border-hairline bg-surface px-2.5 py-2 text-sm leading-6 text-ink focus:border-accent focus:outline-none"
        />
        <div className="mt-2 flex items-center justify-between">
          <span className="font-mono text-[11px] text-faint">
            {regen.prompt.length}/20000
          </span>
          <div className="flex gap-2">
            <button
              onClick={() => setRegen(null)}
              className="rounded-full px-3 py-1.5 text-xs text-muted transition hover:bg-surface"
            >
              取消
            </button>
            <button
              onClick={() => void submitRegenerate()}
              disabled={!regen.prompt.trim() || regenBusy}
              className="rounded-full bg-accent px-4 py-1.5 text-xs font-medium text-white transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {regenBusy ? "提交中…" : "提交重新生成"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 开场态：无会话
  if (!sessionId) {
    return (
      <main className="mx-auto w-full max-w-5xl px-6 pb-[340px]">
        <div className="mt-16 flex flex-col items-center gap-3 text-center">
          <BotIcon width={40} height={40} className="text-faint" />
          <h2 className="text-lg font-semibold text-ink">Agent 短剧制作</h2>
          <p className="max-w-md text-sm leading-6 text-muted">
            描述你的短剧想法，Agent 会陪你走完
            剧本 → 资产提示词 → 生图 → 选定资产 → 视频计划 → 生视频
            的完整流程。也可以在下方「技能」里选择一个工作流。
          </p>
          {skill && (
            <p className="text-xs text-faint">
              当前技能：{skill.name}（将随首条消息创建会话）
            </p>
          )}
        </div>
      </main>
    );
  }

  if (loadError && !detail) {
    return (
      <main className="mx-auto w-full max-w-5xl px-6 pb-[340px]">
        <div className="mt-16 flex flex-col items-center gap-2 text-center">
          <WarningIcon width={28} height={28} className="text-danger" />
          <p className="text-sm text-danger">{loadError}</p>
        </div>
      </main>
    );
  }

  if (!detail) {
    return (
      <main className="mx-auto w-full max-w-5xl px-6 pb-[340px]">
        <div className="mt-16 flex justify-center">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-faint border-t-accent" />
        </div>
      </main>
    );
  }

  const { session, messages, tasks } = detail;
  // 标题：无 PATCH 端点，MVP 仅前端显示态——「新会话」时用首条用户消息前 6 字，不落库
  const firstUserMsg = messages.find((m) => m.role === "user")?.content ?? "";
  const displayTitle =
    session.title === "新会话" && firstUserMsg
      ? firstUserMsg.slice(0, 6)
      : session.title;
  const imageTasks = tasks.filter((t) => t.creationType === "image");
  const videoTasks = tasks.filter((t) => t.creationType === "video");
  const selectableImages = imageTasks.filter(
    (t) => t.status === "succeeded" && t.videoKey
  );
  const doneCount = (list: GenerationTask[]) =>
    list.filter((t) => t.status !== "queued" && t.status !== "running").length;

  return (
    /* 外壳与任务流容器完全一致（max-w-5xl/px-6/pb-[340px]），内容列收窄居中保持对话可读性 */
    <main className="mx-auto w-full max-w-5xl px-6 pb-[340px]">
      <div className="mx-auto max-w-3xl">
      {/* 会话头：标题 + stage 标签 +（done 时）总耗时 */}
      <div className="mt-8 flex items-center gap-2">
        <h2 className="text-base font-semibold text-ink">{displayTitle}</h2>
        <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">
          {STAGE_TEXT[session.stage] ?? session.stage}
        </span>
        {session.status === "done" && (
          // 总耗时：会话创建 → 交付完成（updated_at 在 markDone 时落定）
          <span
            className="font-mono text-xs text-faint"
            title={`创建于 ${new Date(session.createdAt).toLocaleString("zh-CN", { hour12: false })}`}
          >
            总耗时 {formatDuration(session.updatedAt - session.createdAt)}
          </span>
        )}
        {showThinking && (
          <span className="flex items-center gap-1 text-xs text-muted">
            <span className="h-1.5 w-1.5 animate-ping rounded-full bg-accent" />
            Agent 运行中{session.skillSlug ? ` · 技能：${session.skillSlug}` : ""}
          </span>
        )}
      </div>

      {/* failed 横幅 */}
      {session.status === "failed" && (
        <div className="mt-4 flex items-center justify-between rounded-2xl bg-danger-soft p-4">
          <span className="flex items-center gap-2 text-sm text-danger">
            <WarningIcon width={16} height={16} />
            会话已挂起{session.error ? `：${session.error}` : ""}
          </span>
          <button
            onClick={onNewSession}
            className="rounded-full bg-danger px-3 py-1.5 text-xs text-white transition hover:opacity-90"
          >
            新建会话
          </button>
        </div>
      )}

      {/* 消息流 */}
      <div className="mt-4 flex flex-col gap-4">
        {messages.map((m) => {
          if (m.role === "user") {
            // 附件：{label, key}（现行，带引用编号角标）/ 裸 string（早期消息）
            const attachments = (
              (m.payload as { attachments?: (string | { label?: string; key: string })[] } | undefined)
                ?.attachments ?? []
            ).map((a) =>
              typeof a === "string" ? { label: null, key: a } : { label: a.label ?? null, key: a.key }
            );
            return (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-sm leading-6 text-surface">
                  <p className="whitespace-pre-wrap break-words">{m.content}</p>
                  {attachments.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {attachments.map((a) => (
                        <span key={a.key} className="relative inline-block">
                          {signMap[a.key] ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={signMap[a.key]}
                              alt=""
                              loading="lazy"
                              className="h-14 w-14 rounded-lg object-cover"
                            />
                          ) : (
                            <span className="flex h-14 w-14 items-center justify-center rounded-lg bg-surface/10">
                              <ImageIcon width={16} height={16} />
                            </span>
                          )}
                          {/* 引用编号角标（与 prompt 文本里的「图N」对应） */}
                          {a.label && (
                            <span className="absolute bottom-0 left-0 rounded-tr-md bg-ink/60 px-1 text-[10px] text-white">
                              {a.label}
                            </span>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          }
          if (m.role !== "assistant") return null; // tool 行不在 UI 展示
          if (m.kind === "error") {
            return (
              <div key={m.id} className="flex">
                <div className="flex max-w-[85%] items-start gap-2 rounded-2xl bg-danger-soft px-4 py-2.5 text-sm leading-6 text-danger">
                  <WarningIcon width={16} height={16} className="mt-1 shrink-0" />
                  <p className="whitespace-pre-wrap break-words">{m.content}</p>
                </div>
              </div>
            );
          }
          const recordIds =
            m.kind === "task_status"
              ? (((m.payload as { recordIds?: number[] } | undefined)
                  ?.recordIds ?? []) as number[])
              : [];
          const linkedTasks = recordIds
            .map((id) => tasks.find((t) => Number(t.id) === id))
            .filter((t): t is GenerationTask => !!t);
          // 本轮耗时：用户消息发出 → 该轮回复完成（createdAt 差值；user→assistant 同一轮）
          const roundMs = roundDurationOf(messages, m);
          return (
            <div key={m.id} className="flex">
              <div className="max-w-[85%] rounded-2xl rounded-bl-md border border-hairline bg-surface px-4 py-2.5 text-sm leading-6 text-ink">
                <p className="whitespace-pre-wrap break-words">{m.content}</p>
                {m.kind === "proposal" && m.payload ? (
                  <ProposalCard
                    payload={m.payload as ProposalPayload}
                    signMap={signMap}
                  />
                ) : null}
                {linkedTasks.length > 0 && (
                  <div className="mt-2 flex flex-col gap-2">
                    {linkedTasks.map((t) => (
                      <MiniTaskCard
                        key={t.id}
                        task={t}
                        onRetry={(id) => void retryTask(id)}
                      />
                    ))}
                  </div>
                )}
                {roundMs !== null && roundMs >= 1000 && (
                  // 本轮耗时（<1s 不显示，避免秒回场景噪声）
                  <p className="mt-1 text-right font-mono text-[11px] leading-none text-faint">
                    本轮 {formatDuration(roundMs)}
                  </p>
                )}
              </div>
            </div>
          );
        })}
        {/* 流式回复气泡：增量文本实时渲染（打字光标 accent；落库回复到达后由正式消息替换） */}
        {streamText && !hasFreshReply && (
          <div className="flex">
            <div className="max-w-[85%] rounded-2xl rounded-bl-md border border-hairline bg-surface px-4 py-2.5 text-sm leading-6 text-ink">
              <p className="whitespace-pre-wrap break-words">
                {streamText}
                <span className="ml-0.5 inline-block h-4 w-[2px] animate-pulse bg-accent align-[-0.2em]" />
              </p>
            </div>
          </div>
        )}
        {showThinking && !streamText && (
          <div className="flex">
            <div className="flex items-center gap-2 rounded-2xl rounded-bl-md border border-hairline bg-surface px-4 py-2.5 text-sm text-muted">
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-faint border-t-accent" />
              Agent 运行中{session.skillSlug ? ` · 技能：${session.skillSlug}` : ""}…
            </div>
          </div>
        )}
      </div>

      {/* stage 操作区（确认动作经 POST confirm，后端按 stage 校验） */}
      {session.status === "active" && (
        <div className="mt-6">
          {session.stage === "script_review" && (
            <button
              onClick={() => void confirm("confirm_script")}
              disabled={confirmBusy || showThinking}
              className="w-full rounded-2xl bg-ink py-3 text-sm text-surface transition hover:bg-ink/85 disabled:opacity-40"
            >
              确认剧本，继续生成资产提示词
            </button>
          )}
          {session.stage === "asset_prompts_review" && (
            <button
              onClick={() => void confirm("confirm_asset_prompts")}
              disabled={confirmBusy || showThinking}
              className="w-full rounded-2xl bg-ink py-3 text-sm text-surface transition hover:bg-ink/85 disabled:opacity-40"
            >
              确认提示词，开始生成图片（会真实计费）
            </button>
          )}
          {session.stage === "asset_select" && (
            <div className="rounded-2xl border border-hairline bg-surface p-4">
              <p className="mb-3 text-sm font-medium text-ink">
                选定用于视频生成的资产（已选{" "}
                <span className="font-mono">{selected.size}</span> 项）
              </p>
              {selectableImages.length === 0 ? (
                <p className="text-sm text-faint">还没有可用的成功图片</p>
              ) : (
                <div className="mb-3 grid grid-cols-4 gap-2">
                  {selectableImages.map((t) => {
                    const key = t.videoKey!;
                    const isSel = selected.has(key);
                    return (
                      <div
                        key={t.id}
                        className={`group relative aspect-square overflow-hidden rounded-xl border-2 transition ${
                          isSel
                            ? "border-accent"
                            : "border-transparent hover:border-faint"
                        }`}
                      >
                        {/* 点图 = 勾选/取消（选择语义保持不变） */}
                        <button
                          onClick={() =>
                            setSelected((prev) => {
                              const next = new Set(prev);
                              if (next.has(key)) next.delete(key);
                              else next.add(key);
                              return next;
                            })
                          }
                          className="h-full w-full"
                          title={t.params.prompt}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={t.videoPath}
                            alt=""
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        </button>
                        {isSel && (
                          <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-xs text-white">
                            ✓
                          </span>
                        )}
                        {/* 放大预览（hover 出现，不触发勾选） */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreview({
                              url: t.videoPath!,
                              downloadKey: t.videoKey,
                              name: `${t.id}.png`,
                            });
                          }}
                          title="放大预览"
                          className="absolute left-1 top-1 hidden rounded-md bg-ink/60 p-1 text-white transition hover:bg-ink/80 group-hover:block"
                        >
                          <ExpandIcon width={12} height={12} />
                        </button>
                        {/* 重新生成：展开内联编辑区（预填该图当时的提示词） */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setRegen({
                              taskId: t.id,
                              prompt: t.params.prompt ?? "",
                              kind: "image",
                            });
                          }}
                          title="调整提示词重新生成"
                          className="absolute bottom-1 right-1 hidden rounded-md bg-ink/60 px-1.5 py-0.5 text-[10px] text-white transition hover:bg-ink/80 group-hover:block"
                        >
                          重新生成
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {/* 重新生成内联编辑区（图片/视频共享渲染） */}
              {renderRegenEditor()}
              {/* 未成功的图片任务（含再生任务的生成中/失败）：复用任务卡与失败原因展示 */}
              {imageTasks.some((t) => t.status !== "succeeded") && (
                <div className="mb-3 flex flex-col gap-2">
                  {imageTasks
                    .filter((t) => t.status !== "succeeded")
                    .map((t) => (
                      <MiniTaskCard
                        key={t.id}
                        task={t}
                        onRetry={(id) => void retryTask(id)}
                      />
                    ))}
                </div>
              )}
              <button
                onClick={() => void confirm("select_assets", [...selected])}
                disabled={
                  selected.size === 0 ||
                  confirmBusy ||
                  showThinking ||
                  imageTasks.some(
                    (t) => t.status === "queued" || t.status === "running"
                  )
                }
                className="w-full rounded-2xl bg-ink py-3 text-sm text-surface transition hover:bg-ink/85 disabled:opacity-40"
              >
                选定资产并继续
              </button>
              {/* 有图片在跑时不让推进（再生任务不会被漏掉） */}
              {imageTasks.some(
                (t) => t.status === "queued" || t.status === "running"
              ) && (
                <p className="mt-1.5 text-center text-xs text-faint">
                  有图片正在生成，全部完成后才能继续
                </p>
              )}
              {/* 只要图片的收尾路径（次要按钮，样式弱于主按钮）：worker 侧确定性交付，不跑 LLM */}
              <button
                onClick={() => void confirm("finish_with_images")}
                disabled={confirmBusy || showThinking}
                className="mt-2 w-full rounded-2xl border border-hairline bg-surface py-2.5 text-sm text-muted transition hover:border-accent/50 hover:text-accent disabled:opacity-40"
              >
                只要图片，到此交付
              </button>
            </div>
          )}
          {session.stage === "video_review" && (
            <button
              onClick={() => void confirm("confirm_video")}
              disabled={confirmBusy || showThinking}
              className="w-full rounded-2xl bg-ink py-3 text-sm text-surface transition hover:bg-ink/85 disabled:opacity-40"
            >
              确认生成视频（会真实计费）
            </button>
          )}
          {(session.stage === "image_generating" ||
            session.stage === "video_generating") && (
            <div className="flex items-center justify-center gap-2 rounded-2xl border border-hairline bg-surface py-3 text-sm text-muted">
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-faint border-t-accent" />
              {session.stage === "image_generating" ? "图片" : "视频"}生成中
              <span className="font-mono text-xs">
                {doneCount(
                  session.stage === "image_generating" ? imageTasks : videoTasks
                )}
                /
                {
                  (session.stage === "image_generating" ? imageTasks : videoTasks)
                    .length
                }
              </span>
              ，完成后自动进入下一步
            </div>
          )}
        </div>
      )}

      {/* delivered：成果展示（视频 + 图片-only 交付的图片资产） */}
      {session.stage === "delivered" &&
        (videoTasks.some((t) => t.status === "succeeded") ||
          imageTasks.some((t) => t.status === "succeeded")) && (
          <div className="mt-6">
            <h3 className="mb-3 text-sm font-semibold text-muted">交付成果</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {imageTasks
                .filter((t) => t.status === "succeeded" && t.videoPath)
                .map((t) => (
                  <div
                    key={t.id}
                    className="overflow-hidden rounded-2xl border border-hairline bg-surface"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={t.videoPath!}
                      alt={t.params.prompt ?? "图片"}
                      className="w-full bg-black object-contain"
                    />
                    <div className="flex items-center justify-between px-3 py-2">
                      <span
                        className="truncate text-xs text-muted"
                        title={t.params.prompt}
                      >
                        {t.params.prompt ?? "图片"}
                      </span>
                      {t.videoKey && (
                        <button
                          onClick={() =>
                            downloadAsset(t.videoKey!, `${t.id}.png`)
                          }
                          className="shrink-0 text-xs text-accent hover:underline"
                        >
                          下载
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              {videoTasks
                .filter((t) => t.status === "succeeded" && t.videoPath)
                .map((t) => (
                  <div
                    key={t.id}
                    className="overflow-hidden rounded-2xl border border-hairline bg-surface"
                  >
                    <LazyVideo
                      src={t.videoPath!}
                      controls
                      className="aspect-video w-full bg-black object-contain"
                    />
                    <div className="flex items-center justify-between px-3 py-2">
                      <span
                        className="truncate text-xs text-muted"
                        title={t.params.prompt}
                      >
                        {t.params.prompt ?? "视频"}
                      </span>
                      <span className="flex shrink-0 items-center gap-3">
                        {/* 重新生成：预填该视频当时的提示词，提交后会话回到视频生成中 */}
                        <button
                          onClick={() =>
                            setRegen({
                              taskId: t.id,
                              prompt: t.params.prompt ?? "",
                              kind: "video",
                            })
                          }
                          className="text-xs text-accent hover:underline"
                        >
                          重新生成
                        </button>
                        {t.videoKey && (
                          <button
                            onClick={() =>
                              downloadAsset(t.videoKey!, `${t.id}.mp4`)
                            }
                            className="text-xs text-accent hover:underline"
                          >
                            下载
                          </button>
                        )}
                      </span>
                    </div>
                  </div>
                ))}
            </div>
            {/* 视频重新生成的内联编辑区（与图片共享渲染） */}
            <div className="mt-3">{renderRegenEditor()}</div>
          </div>
        )}

      {/* 图片放大预览（lightbox：大图 + 下载 + 关闭；点遮罩或 × 关闭） */}
      {preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
          onClick={() => setPreview(null)}
        >
          <div
            className="relative flex max-h-full items-center justify-center"
            onClick={(e) => e.stopPropagation()}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={preview.url}
              alt=""
              className="max-h-[82vh] max-w-full rounded-2xl bg-black object-contain shadow-2xl"
            />
            <div className="absolute right-2 top-2 flex gap-1.5">
              {preview.downloadKey && (
                <button
                  onClick={() =>
                    downloadAsset(preview.downloadKey!, preview.name)
                  }
                  title="下载"
                  className="rounded-full bg-surface/90 p-2 text-ink transition hover:bg-surface"
                >
                  <DownloadIcon width={14} height={14} />
                </button>
              )}
              <button
                onClick={() => setPreview(null)}
                title="关闭"
                className="rounded-full bg-surface/90 p-2 text-ink transition hover:bg-surface"
              >
                <CloseIcon width={14} height={14} />
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </main>
  );
}
