// agent.run 处理器：消费 agent 队列的用户消息/确认动作事件，跑 LLM 工具循环并推进会话。
//
// 状态推进原则：确定性的部分（确认动作的 context 迁移、stage 推进、消息落库）全部由
// 本处理器按「工具调用明细 + context 变化」决定，不信任 LLM 文本；LLM 只负责产出
// 文本与调用工具（提案/创建任务的实际副作用都在工具里有审计留痕）。
//
// 会话互斥：acquireSessionRun 抢锁，同一会话同时只有一个 run；抢不到延迟 5s 重排
// （moveToDelayed，不占执行槽）。抢锁 SQL 要求 status='active'，故抢锁前先查会话——
// failed/done 会话直接完成 job，否则会无限重排。
//
// 记忆压缩：装配估算超 contextMaxTokens 时，把最老一批（保留近 10 条原文）经
// summarize 压成滚动摘要写回，再重新装配（见 packages/server/src/agent/llm.ts 头部注释）。
//
// 异常处理：LLM/工具循环异常抛给 BullMQ 重试（attempts:3，指数退避）；重试会重跑
// 整轮 LLM（重复 token 成本可接受——不产生计费生成，任务创建工具在去重保护前不会
// 重复执行：重试时上一轮已成功的工具副作用会留在 context/记录里，收尾按库中状态推进）。
// attempts 用尽：挂起会话（脱敏文案）+ error 消息，等用户新建会话。

import { SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type {
  AgentConfirmBody,
  AgentStage,
  GenerationParams,
} from "@luminaflow/contracts";
import type {
  AgentLoopResult,
  AgentMessageRecord,
  AgentSessionInternal,
} from "@luminaflow/server";
import { buildAgentContext } from "@luminaflow/server";
import {
  AGENT_RUN_MAX_ATTEMPTS,
  errMsg,
  redispatchLater,
  RESCHEDULE_DELAY_MS,
  type JobControl,
  type WorkerLogger,
} from "../common";

/** appendMessage 的入参形状（与 sessions.ts appendAgentMessage 对齐） */
export interface AgentAppendInput {
  sessionId: number;
  role: "user" | "assistant" | "tool";
  kind?: "text" | "proposal" | "task_status" | "error";
  content: string;
  payload?: unknown;
  tokenUsage?: { promptTokens?: number; completionTokens?: number } | null;
}

export interface AgentRunDeps {
  getSession(sessionId: number): Promise<AgentSessionInternal | null>;
  acquire(sessionId: number): Promise<boolean>;
  release(sessionId: number): Promise<void>;
  listMessages(sessionId: number): Promise<AgentMessageRecord[]>;
  /** 读 skill 正文；无 skill/读取失败传 null（用默认系统提示） */
  readSkillBody(slug: string): Promise<string | null>;
  signUrl(key: string): string;
  appendMessage(input: AgentAppendInput): Promise<number>;
  mergeContext(sessionId: number, patch: Record<string, unknown>): Promise<void>;
  updateStage(sessionId: number, stage: AgentStage): Promise<void>;
  failSession(sessionId: number, error: string): Promise<void>;
  updateSummary(sessionId: number, summary: string, upToMessageId: number): Promise<void>;
  /** 构造本会话的工具集（main.ts 里桥接 buildAgentTools；测试可注入真实工具+fake 基础设施） */
  makeTools(input: {
    userId: number;
    sessionId: number;
    imageModel: GenerationParams["model"];
    videoModel: GenerationParams["model"];
  }): StructuredToolInterface[];
  /** 跑 LLM 工具循环（main.ts 里桥接 runAgentToolLoop + createAgentChatModel；测试脚本化 fake） */
  runLoop(input: {
    messages: BaseMessage[];
    tools: StructuredToolInterface[];
  }): Promise<AgentLoopResult>;
  /** 记忆压缩（main.ts 里桥接 summarizeMessages） */
  summarize(input: {
    summary: string | null;
    messages: { role: string; content: string }[];
  }): Promise<string>;
  contextMaxTokens: number;
  /** 系统默认模型（会话 model_prefs 缺省时用；取自 generations 路由白名单默认值） */
  defaultImageModel: GenerationParams["model"];
  defaultVideoModel: GenerationParams["model"];
  logger: WorkerLogger;
}

/** 确认动作 → 前置迁移规则（API 已校验 action↔stage，这里是执行侧的确定性迁移） */
const CONFIRM_FLOW: Record<
  AgentConfirmBody["action"],
  {
    stage: AgentStage;
    /** draft 应有的 type；null = 不依赖 draft（select_assets 用 payload 的 keys） */
    draftType: string | null;
    /** 确认产物写入 context 的键 */
    target: string;
    hint: string;
  }
> = {
  confirm_script: {
    stage: "script_review",
    draftType: "script",
    target: "script",
    hint: "用户已确认剧本。请据此生成全部所需图片资产的提示词，并调用 propose_asset_prompts 提交（不要创建生成任务）。",
  },
  confirm_asset_prompts: {
    stage: "asset_prompts_review",
    draftType: "asset_prompts",
    target: "assetPrompts",
    hint: "用户已确认资产提示词。请按原样调用 create_image_tasks 批量创建生图任务（不要修改提示词内容）。",
  },
  select_assets: {
    stage: "asset_select",
    draftType: null,
    target: "selectedAssets",
    hint: "用户已选定用于视频生成的资产。请据此为每个分镜生成视频计划（提示词+参考资产+参数），并调用 propose_video_plan 提交（不要创建生成任务）。",
  },
  confirm_video: {
    stage: "video_review",
    draftType: "video_plan",
    target: "videoPlan",
    hint: "用户已确认视频计划。请按原样调用 create_video_tasks 批量创建视频生成任务。",
  },
};

/** draft.type → 待确认 stage */
const DRAFT_REVIEW_STAGE: Record<string, AgentStage> = {
  script: "script_review",
  asset_prompts: "asset_prompts_review",
  video_plan: "video_review",
};

/** 从 trigger 消息 payload 提取确认动作（无则 null） */
function extractAction(payload: unknown): AgentConfirmBody["action"] | null {
  const action = (payload as { action?: unknown } | null)?.action;
  return typeof action === "string" && action in CONFIRM_FLOW
    ? (action as AgentConfirmBody["action"])
    : null;
}

/** 工具输出 JSON 里的 recordIds（create_*_tasks 成功标志；失败输出是 {error}） */
function parseRecordIds(output: string): number[] | null {
  try {
    const v = JSON.parse(output) as { recordIds?: unknown };
    return Array.isArray(v.recordIds) && v.recordIds.length > 0
      ? (v.recordIds as number[])
      : null;
  } catch {
    return null;
  }
}

export function createAgentRunProcessor(deps: AgentRunDeps) {
  return async function process(job: JobControl<{ sessionId: number; triggerMessageId: number }>): Promise<void> {
    const { sessionId, triggerMessageId } = job.data;
    const log = deps.logger.child({ job: "agent.run", sessionId, triggerMessageId });

    // failed/done 会话直接完成 job（抢锁 SQL 要求 active，不先拦会无限重排）
    const loaded = await deps.getSession(sessionId);
    if (!loaded || loaded.status !== "active") {
      log.info({ status: loaded?.status ?? null }, "[agent.run] 会话非 active，丢弃");
      return;
    }
    let session: AgentSessionInternal = loaded;

    // 会话级互斥：抢不到延迟重排（不占执行槽）；重排前再确认会话还活着
    if (!(await deps.acquire(sessionId))) {
      const cur = await deps.getSession(sessionId);
      if (!cur || cur.status !== "active") {
        log.info("[agent.run] 等锁期间会话已终态，丢弃");
        return;
      }
      log.info("[agent.run] 会话已有 run 在执行，延迟重排");
      await redispatchLater(job, RESCHEDULE_DELAY_MS); // 不返回（抛 DelayedError）
    }

    try {
      const [messages, skillBody] = await Promise.all([
        deps.listMessages(sessionId),
        session.skillSlug
          ? deps.readSkillBody(session.skillSlug).catch(() => null)
          : Promise.resolve(null),
      ]);
      const trigger = messages.find((m) => m.id === triggerMessageId) ?? null;

      // ── 确认动作：先做确定性的 context 迁移（在装配前做，产物摘要能及时进 system） ──
      let confirmHint: string | null = null;
      const action = extractAction(trigger?.payload);
      if (action) {
        const flow = CONFIRM_FLOW[action];
        if (session.stage !== flow.stage) {
          // API 已按 stage 拦过；走到这多为重复/乱序投递——跳过迁移按普通消息处理
          log.warn(
            { action, stage: session.stage },
            "[agent.run] 确认动作与当前阶段不符，跳过前置迁移"
          );
        } else {
          const draft = session.context.draft as
            | { type?: string; data?: unknown }
            | null
            | undefined;
          let patch: Record<string, unknown>;
          if (flow.draftType === null) {
            const keys = (trigger?.payload as { selectedAssetKeys?: unknown })
              ?.selectedAssetKeys;
            patch = { [flow.target]: Array.isArray(keys) ? keys : [] };
          } else {
            if (!draft || draft.type !== flow.draftType) {
              // 数据不一致（draft 缺失/类型不符）：挂起等人工，不硬猜
              await deps.appendMessage({
                sessionId,
                role: "assistant",
                kind: "error",
                content: "会话数据不一致（缺少待确认的提案），已挂起，请新建会话重试",
              });
              await deps.failSession(sessionId, "确认动作缺少对应的待确认提案");
              log.warn({ action, draft: draft?.type ?? null }, "[agent.run] 确认时 draft 缺失/类型不符，会话挂起");
              return;
            }
            patch = { [flow.target]: draft.data, draft: null };
          }
          await deps.mergeContext(sessionId, patch);
          // 本地副本同步合并（mergeContext 只写库，装配用的是内存中的 session）
          session = { ...session, context: { ...session.context, ...patch } };
          confirmHint = flow.hint;
        }
      }

      // ── 上下文装配（必要时先记忆压缩：旧摘要+最老一批 → 新摘要，保留近 10 条原文） ──
      let built = buildAgentContext({
        session,
        messages,
        skillBody,
        deps: { signUrl: deps.signUrl },
      });
      if (built.estimatedTokens > deps.contextMaxTokens) {
        const compressible = messages.filter(
          (m) => m.id > (session.summaryUpTo ?? 0) && m.role !== "tool"
        );
        if (compressible.length > 10) {
          const toCompress = compressible.slice(0, -10);
          const summary = await deps.summarize({
            summary: session.summary,
            messages: toCompress.map((m) => ({ role: m.role, content: m.content })),
          });
          const upTo = toCompress.at(-1)!.id;
          await deps.updateSummary(sessionId, summary, upTo);
          session = { ...session, summary, summaryUpTo: upTo };
          built = buildAgentContext({
            session,
            messages,
            skillBody,
            deps: { signUrl: deps.signUrl },
          });
          log.info({ upTo }, "[agent.run] 上下文超限，已压缩记忆");
        }
      }

      // 确认提示追加到 system 之后（位置 1，在摘要/原文消息之前）
      const llmMessages = [...built.messages];
      if (confirmHint) llmMessages.splice(1, 0, new SystemMessage(confirmHint));

      // ── LLM 工具循环 ──
      const tools = deps.makeTools({
        userId: session.userId,
        sessionId,
        imageModel: session.modelPrefs?.imageModel
          ? (session.modelPrefs.imageModel as GenerationParams["model"])
          : deps.defaultImageModel,
        videoModel: session.modelPrefs?.videoModel
          ? (session.modelPrefs.videoModel as GenerationParams["model"])
          : deps.defaultVideoModel,
      });
      const result = await deps.runLoop({ messages: llmMessages, tools });

      // ── 确定性收尾（按工具明细 + context 变化推进，不信任 LLM 文本） ──
      const usage = {
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
      };
      const after = await deps.getSession(sessionId);
      const newDraft = after?.context.draft as
        | { type?: string; data?: Record<string, unknown> }
        | null
        | undefined;
      if (newDraft?.type && DRAFT_REVIEW_STAGE[newDraft.type]) {
        // 新提案落地 → 对应 *_review 阶段 + proposal 消息（payload 对齐 contracts 提案形状）
        const stage = DRAFT_REVIEW_STAGE[newDraft.type];
        await deps.updateStage(sessionId, stage);
        const items = (newDraft.data?.scenes ?? newDraft.data?.items) as
          | unknown[]
          | undefined;
        await deps.appendMessage({
          sessionId,
          role: "assistant",
          kind: "proposal",
          content:
            result.finalText ||
            `已生成提案（${Array.isArray(items) ? items.length : 0} 项），请确认`,
          payload: { type: newDraft.type, ...(newDraft.data ?? {}) },
          tokenUsage: usage,
        });
        log.info({ stage }, "[agent.run] 提案已生成，待用户确认");
        return;
      }

      const imageCall = result.toolCalls.find(
        (c) => c.name === "create_image_tasks" && parseRecordIds(c.output)
      );
      const videoCall = result.toolCalls.find(
        (c) => c.name === "create_video_tasks" && parseRecordIds(c.output)
      );
      if (imageCall) {
        const recordIds = parseRecordIds(imageCall.output)!;
        await deps.updateStage(sessionId, "image_generating");
        await deps.appendMessage({
          sessionId,
          role: "assistant",
          kind: "task_status",
          content: `已创建 ${recordIds.length} 个生图任务，生成中…`,
          payload: { recordIds },
          tokenUsage: usage,
        });
        log.info({ recordIds }, "[agent.run] 生图任务已创建");
        return;
      }
      if (videoCall) {
        const recordIds = parseRecordIds(videoCall.output)!;
        await deps.updateStage(sessionId, "video_generating");
        await deps.appendMessage({
          sessionId,
          role: "assistant",
          kind: "task_status",
          content: `已创建 ${recordIds.length} 个视频生成任务，生成中…`,
          payload: { recordIds },
          tokenUsage: usage,
        });
        log.info({ recordIds }, "[agent.run] 视频任务已创建");
        return;
      }

      // 无提案无任务：普通文本回复
      await deps.appendMessage({
        sessionId,
        role: "assistant",
        kind: "text",
        content: result.finalText || "（没有可回复的内容）",
        tokenUsage: usage,
      });
    } catch (err) {
      const message = errMsg(err);
      if (job.attemptsMade + 1 >= AGENT_RUN_MAX_ATTEMPTS) {
        // 重试用尽：挂起会话等人工（原文只进日志，响应脱敏）
        await deps
          .appendMessage({
            sessionId,
            role: "assistant",
            kind: "error",
            content: "Agent 执行失败，请新建会话重试",
          })
          .catch(() => {});
        await deps.failSession(sessionId, "Agent 执行失败，请新建会话重试").catch(() => {});
        log.error({ err: message }, "[agent.run] 重试用尽，会话挂起");
        return;
      }
      log.warn({ err: message, attempt: job.attemptsMade + 1 }, "[agent.run] 执行异常，交 BullMQ 重试");
      throw err;
    } finally {
      await deps.release(sessionId).catch(() => {});
    }
  };
}
