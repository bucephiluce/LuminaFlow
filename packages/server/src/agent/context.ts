// Agent 上下文装配：会话状态 + 消息表 → 发给 LLM 的消息数组。
// 结构：system（skill 正文/默认提示 + stage 说明 + 已确认产物摘要）
//   → （可选）此前对话摘要 → summary_up_to 之后的原文消息。
// 签名 URL 由调用方注入（deps.signUrl），本模块不 import OSS 逻辑（工厂注入纪律）。

import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import type { AgentStage } from "@luminaflow/contracts";
import type { SignUrlFn } from "../oss";
import { estimateTextTokens } from "./llm";
import type { AgentMessageRecord, AgentSessionInternal } from "./sessions";

/** 无 skill 时的默认系统提示：短剧制作助理，引导 剧本→资产→视频 流程 */
export const DEFAULT_AGENT_SYSTEM_PROMPT = [
  "你是「短剧制作助理」，引导用户完成短剧/图片/视频创作。",
  "默认流程（仅在用户意图不明确时引导）：",
  "1. 收集需求：通过对话补齐题材、风格、时长、角色等信息；",
  "2. 出剧本：生成分镜剧本，等待用户确认（用户可提出修改）；",
  "3. 出资产提示词：为每个所需图片资产写生成提示词，等待用户确认；",
  "4. 创建生图任务：确认后用 create_image_tasks 批量创建；",
  "5. 选资产：图片生成完成后引导用户从产物中选定每个资产的最终图；",
  "6. 出视频计划：为每个分镜写视频提示词 + 参考资产 + 参数，等待用户确认；",
  "7. 创建生视频任务：确认后用 create_video_tasks 创建，全部完成后交付。",
  "用户的真实指令优先于默认流程，允许按需裁剪/跳过：",
  "- 只要图片：出资产提示词 → 确认后生图 → 生成完成即提示可交付；",
  "- 跳过生图（用户已有图或直接文生视频）：可直接出视频计划，参考资产用用户附件或已有资产的 key；",
  "- 只要视频：信息足够即可直接出视频计划。",
  "每一步确认前不要擅自创建生成任务（会产生真实计费）。回答使用中文，简洁专业。",
].join("\n");

/**
 * 附件编号映射说明（无论有无 skill 都注入 system）：用户消息里「（附件图片：图N = key）」
 * 给出引用编号与 OSS key 的映射——prompt 文本中的「图N」标记与 propose_video_plan 的
 * referenceAssetKeys 引用均以此映射为准。
 */
const ATTACHMENT_MAP_NOTE =
  "用户消息里「（附件图片：图N = key）」给出引用编号与 OSS key 的映射——prompt 文本中的「图N」标记与 propose_video_plan 的 referenceAssetKeys 引用均以此映射为准，不要反问用户索要 key。";

/** skill 正文注入上限（字符）：超长截断保护，防个别巨大 SKILL.md 灌爆上下文 */
const SKILL_BODY_MAX_CHARS = 8000;

/** 各 stage 的当前阶段说明（注入 system，约束模型行为） */
const STAGE_HINTS: Record<AgentStage, string> = {
  collecting:
    "当前阶段：收集需求。通过对话补齐剧本所需信息，信息足够后主动给出剧本。",
  script_review:
    "当前阶段：剧本待用户确认。等待确认或修改意见，确认前不要创建任何生成任务。",
  asset_prompts_review:
    "当前阶段：资产提示词待用户确认。确认后再用 create_image_tasks 创建生图任务。",
  image_generating:
    "当前阶段：图片生成中。可用 get_task_status 查询进度，全部到终态后引导用户选资产。",
  asset_select:
    "当前阶段：等待用户选定资产。展示本会话已生成的图片资产供用户挑选。",
  video_review:
    "当前阶段：视频计划（提示词+参考资产+参数）待用户确认。确认后再创建生视频任务。",
  video_generating:
    "当前阶段：视频生成中。可查询进度，全部到终态后进入交付。",
  delivered: "当前阶段：已交付。协助用户总结成果，或开启新的修改轮次。",
};

/** 图片附件的固定 token 估值（启发式：视觉 token 量级估算，不精确） */
const IMAGE_TOKEN_ESTIMATE = 1024;

export interface BuildAgentContextInput {
  session: AgentSessionInternal;
  /** 会话消息（本函数按 session.summaryUpTo 截断，只取之后的） */
  messages: AgentMessageRecord[];
  /** skill 正文（无 skill 传 null，用默认系统提示） */
  skillBody: string | null;
  deps: { signUrl: SignUrlFn };
}

export interface AgentContextResult {
  messages: BaseMessage[];
  estimatedTokens: number;
}

/** 用户消息 payload 中的附件（OSS 图片，进多模态上下文 + 编号映射）。
 *  兼容两种存储形状：{label, key}（现行，带引用编号）/ 裸 string key（早期消息） */
function extractAttachments(payload: unknown): { label: string; key: string }[] {
  if (
    payload &&
    typeof payload === "object" &&
    Array.isArray((payload as { attachments?: unknown }).attachments)
  ) {
    const out: { label: string; key: string }[] = [];
    for (const [i, a] of (
      payload as { attachments: unknown[] }
    ).attachments.entries()) {
      if (typeof a === "string" && a.startsWith("assets/")) {
        out.push({ label: `图${i + 1}`, key: a }); // 旧消息无编号，按顺序兜底
      } else if (
        a &&
        typeof a === "object" &&
        typeof (a as { key?: unknown }).key === "string" &&
        (a as { key: string }).key.startsWith("assets/")
      ) {
        out.push({
          label:
            typeof (a as { label?: unknown }).label === "string"
              ? (a as { label: string }).label
              : `图${i + 1}`,
          key: (a as { key: string }).key,
        });
      }
    }
    return out;
  }
  return [];
}

/**
 * 装配发给 LLM 的消息数组。
 * - role=tool 的行直接跳过（简单方案：工具结果已由 assistant 消息旁白覆盖，不再回灌）。
 * - 用户消息的附件（payload.attachments 图片 key）经 deps.signUrl 签名后转 image_url 内容块
 *   （多模态图文输入，LLM 可直接看图；签名 URL 生成走注入，本函数不碰 OSS）。
 */
export function buildAgentContext(
  input: BuildAgentContextInput
): AgentContextResult {
  const { session, skillBody, deps } = input;
  let tokens = 0;

  // system：skill 正文（确定性注入——选了技能的会话每轮上下文都带 SKILL.md 正文，
  // 不靠模型自觉调 read_skill；超长截断保护）或默认提示 + 附件映射说明 + stage 说明 + 已确认产物摘要
  let skillText = skillBody?.trim() || DEFAULT_AGENT_SYSTEM_PROMPT;
  if (skillBody && skillText.length > SKILL_BODY_MAX_CHARS) {
    skillText =
      skillText.slice(0, SKILL_BODY_MAX_CHARS) + "\n（技能正文过长，已截断）";
  }
  const sysParts = [skillText, ATTACHMENT_MAP_NOTE];
  sysParts.push(STAGE_HINTS[session.stage] ?? "");
  const contextJson = JSON.stringify(session.context);
  if (contextJson !== "{}") {
    sysParts.push(`【已确认的流程产物】\n${contextJson.slice(0, 4000)}`);
  }
  const systemText = sysParts.join("\n\n");
  tokens += estimateTextTokens(systemText);

  const messages: BaseMessage[] = [new SystemMessage(systemText)];

  // 滚动摘要：紧接 system 之后
  if (session.summary) {
    const summaryText = `【此前对话摘要】\n${session.summary}`;
    tokens += estimateTextTokens(summaryText);
    messages.push(new SystemMessage(summaryText));
  }

  // summary_up_to 之后的原文消息
  const upTo = session.summaryUpTo ?? 0;
  for (const m of input.messages) {
    if (m.id <= upTo) continue; // 已被摘要覆盖
    if (m.role === "user") {
      const attachments = extractAttachments(m.payload);
      tokens += estimateTextTokens(m.content) + attachments.length * IMAGE_TOKEN_ESTIMATE;
      if (attachments.length > 0) {
        // 附件除多模态 image_url 块外，「编号 ↔ OSS key」映射必须进文本通道——
        // 否则模型无法在 propose_video_plan.referenceAssetKeys 里引用（生产实测：
        // 模型反问用户要 key / 多附件时分不清谁是谁）。prompt 文本中的「图N」
        // 引用标记（用户 @ 药丸）与此映射同源。
        const mapping = attachments
          .map((a) => `${a.label} = ${a.key}`)
          .join("；");
        const textWithKeys = `${m.content}\n（附件图片：${mapping}）`;
        messages.push(
          new HumanMessage({
            content: [
              { type: "text", text: textWithKeys },
              ...attachments.map((a) => ({
                type: "image_url" as const,
                image_url: { url: deps.signUrl(a.key) },
              })),
            ],
          })
        );
        tokens += estimateTextTokens(textWithKeys) - estimateTextTokens(m.content);
      } else {
        messages.push(new HumanMessage(m.content));
      }
    } else if (m.role === "assistant") {
      tokens += estimateTextTokens(m.content);
      messages.push(new AIMessage(m.content));
    }
    // role=tool：跳过（见函数注释）
  }

  return { messages, estimatedTokens: tokens };
}
