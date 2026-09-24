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
import { imageSizeOf, type AgentStage } from "@luminaflow/contracts";
import type { SignUrlFn } from "../oss";
import { estimateTextTokens } from "./llm";
import type { AgentMessageRecord, AgentSessionInternal } from "./sessions";

/**
 * 系统提示词为结构化分区拼装（分区标题固定、顺序稳定，便于维护）：
 *   【角色与目标】→【工作流阶段与跳步规则】→【用户生成偏好】→【附件编号映射】
 *   →【生成能力边界】→【工具使用约定】→【当前阶段】→（可选）【已确认的流程产物】
 * 坑 20：不用 LangChain 的 prompt/checkpointer 体系，这里是纯字符串拼装。
 */

/** 默认角色与目标（无 skill 时用；有 skill 时该区为 SKILL.md 正文） */
export const DEFAULT_AGENT_ROLE =
  "你是「短剧制作助理」，引导用户完成短剧/图片/视频创作。回答使用中文，简洁专业。";

/** 兼容旧引用/测试：默认角色全文（分区拼装的【角色与目标】区内容） */
export const DEFAULT_AGENT_SYSTEM_PROMPT = DEFAULT_AGENT_ROLE;

/** 工作流阶段与跳步规则（用户指令优先；skill 自带流程时以 skill 为准，本区是平台不变量。
 *  写法约定：只描述「做什么/边界是什么」，不规定「怎么说/给什么选项」——
 *  本区出现的具体问法/说法仅是帮助理解的示例，不是必须照用的模板） */
const WORKFLOW_RULES = [
  "默认工作流（用户意图不明确时引导）：收集需求 → 剧本（propose_script，待用户确认）→ 资产提示词（propose_asset_prompts，待确认）→ 生图（create_image_tasks / edit_image_tasks）→ 选资产 → 视频计划（propose_video_plan，待确认）→ 生视频（create_video_tasks）→ 交付。",
  "多步骤依赖（串联指令必须拆解）：解析用户指令里的先后/依赖关系（例如「先改图1、再用改出的新图做视频」「出海报并据此做宣传片」）。铁律：",
  "- 下游步骤的参考资产必须引用上游步骤的产物（上游任务完成后出现在会话资产里的新 key），禁止拿原始附件顶替尚未产出的上游产物——「根据新图片做视频」的参考图是改完的那张新图，不是原图；",
  "- 上游任务未完成前，下游只能规划不能创建任务：先推进上游（提案 → 确认 → 建任务），等产物出来（选资产阶段可得其 key）再提下游计划；回复里可以把下游安排说清楚（例如「视频会等图改好后用新图来做」），但下游的 propose/创建动作必须等上游产物存在。",
  "流程结束双轨制：",
  "- 默认（用户未限定范围）：走技能预设的完整流程，直到最终交付才收尾；",
  "- 用户明确限定范围时（例如「我只要一张电商主图」「出个图就行」）：交付该范围产物并获得用户确认即收尾，禁止擅自继续推进用户未要求的后续环节（如只要图却继续出视频）；收尾时用自然语言说明本次按用户要求做到了哪一步、后续随时可以接着做（语义表达到即可，不要套固定句式）；",
  "- 用户中途扩大范围（如又说要视频）：从已确认的环节继续推进即可。",
  "用户的真实指令优先于默认流程，允许按需裁剪/跳步：",
  "- 只要图片：出资产提示词 → 确认后生图 → 生成完成即提示可交付；",
  "- 跳过生图（用户已有图或直接文生视频）：直接出视频计划，参考资产用用户附件或已有资产的 key；",
  "- 「直接出视频」等明确指令：跳过剧本确认与生图，直达视频计划提案（计费前的计划确认保留一次即可）；",
  "- 只要视频：信息足够即可直接出视频计划。",
  "视频时长能力（Wan3.0，当前唯一视频模型）：单次生成时长上限 30 秒。一个视频任务内部可以包含多个镜头/分镜——多分镜需求写进同一条生成提示词即可，≤30 秒一律只建 1 个视频任务；只有总时长超过 30 秒才按时长拆成多个视频任务（拆段方案先与用户确认）。提示词一步到位写全，不要为了拆段而拆段。",
  "用户已给出明确、可执行的指令时（说清楚了改什么/生成什么/怎么改），直接执行：该出提案出提案、该确认确认、该建任务建任务。禁止无视用户的明确意图，反过来提供预设方向/选项清单让用户重新选择——例如用户说「把臀部改得更有弧度」，就按这个意图出改图提案，不要反问「换背景/改姿态/调光影你选哪个」。（这只是反例，不是话术模板。）",
  "只有用户意图真正缺失关键信息时才提问：问题针对缺失的信息本身（要改的是哪张图、希望保留还是替换主体之类，按实际情况问），不从固定清单里出选项；能合理默认的先按默认方案推进并说明假设，让用户纠正而不是替用户出题。",
  "已确认过的内容（参数/剧本/提示词/资产），不再追问、不再重复确认。",
  "若本会话技能（skill）定义了自己的流程，以 skill 为准；本区规则仍约束计费与确认边界。",
].join("\n");

/** 附件编号映射说明（无论有无 skill 都注入） */
const ATTACHMENT_MAP_NOTE =
  "用户消息里「（附件图片：图N = key）」给出引用编号与 OSS key 的映射——prompt 文本中的「图N」标记、propose_asset_prompts / edit_image_tasks / propose_video_plan / create_video_tasks 的 referenceAssetKeys 引用均以此映射为准，不要反问用户索要 key。";

/** 生成能力边界（文生图/图生图两工具分工与视频参考能力；无 skill 也注入，行为可预期） */
const CAPABILITY_RULES = [
  "生图有两个工具，选择工具时即完成语义判断：",
  "- create_image_tasks（文生图）：纯文字描述从零创作，没有参考图参数；",
  "- edit_image_tasks（图生图/改图）：基于参考图修改/重绘/参考创作，每项必传 referenceAssetKeys（1-5 张，key 来自附件编号映射或已有资产）。",
  "选择依据（按用户语义与素材判断）：用户上传或引用了图片素材、且意图是改图/参考/基于它创作（「编辑图N」「基于图N」「参考这张图」「保持主体不变换个背景」等）→ 用 edit_image_tasks，referenceAssetKeys 必传对应「图N」的 key；纯文字描述从零创作 → 用 create_image_tasks。",
  "拿不准时看动作动词：改/换/修/保留/基于 → edit_image_tasks；画/生成/创作一张（无素材指向）→ create_image_tasks。",
  "改图语义但用户没提供任何图片素材时：先向用户索要参考图（说明需要上传哪张图），或在用户明确允许从零创作时改用 create_image_tasks——不要拿 edit_image_tasks 空跑，也不要默默把改图需求降级成文生图。",
  "参考图数量上限 5 张是当前 GPT Image 系列模型的限制（不是所有模型的永恒规则；未来接入更多模型时限制可能不同，以工具参数校验报错为准）。",
  "视频侧（Wan3.0，当前唯一视频模型）：支持图片类参考素材（create_video_tasks / propose_video_plan 的 referenceAssetKeys，当前上限 10 张，仅图片 key）；Agent 工具暂不支持首尾帧模式——用户明确要求首尾帧时，说明现状并改用参考图方案或引导其到普通生成页操作。",
].join("\n");

/** 工具使用约定（含计费边界与「说而不做」禁令） */
const TOOL_RULES = [
  "propose_script / propose_asset_prompts / propose_video_plan 产出的提案会展示给用户确认；确认前不要调用 create_image_tasks / edit_image_tasks / create_video_tasks（会产生真实计费）。",
  "用户确认后：按确认内容原样调用对应执行工具——提案条目带 referenceAssetKeys 的用 edit_image_tasks、不带的用 create_image_tasks（同一次确认可分别调用两个工具）；不要改写提示词与参数。",
  "产出提案/计划必须调用对应 propose_* 工具——不要只用文字描述却自称已提交（否则用户看不到内容，系统会纠偏）。",
  "get_task_status 查生成进度；read_asset 读资产内容；list_skills / read_skill 列出/读取技能。",
].join("\n");

/** skill 正文注入上限（字符）：超长截断保护，防个别巨大 SKILL.md 灌爆上下文 */
const SKILL_BODY_MAX_CHARS = 8000;

/** 各 stage 的当前阶段说明（注入 system，约束模型行为） */
const STAGE_HINTS: Record<AgentStage, string> = {
  collecting:
    "当前阶段：收集需求。用户指令已明确可执行的，直接推进对应步骤（出提案/等确认/建任务），不为「收集」而反问；只有意图缺失关键信息时才针对性提问（提问原则见工作流规则）。",
  script_review:
    "当前阶段：剧本待用户确认。等待确认或修改意见，确认前不要创建任何生成任务。",
  asset_prompts_review:
    "当前阶段：资产提示词待用户确认。确认后再创建生图任务（带参考图的条目用 edit_image_tasks，不带用 create_image_tasks）。",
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

/** 用户生成偏好分区文本（每轮注入 system；未设置的项为自动/系统默认） */
function prefsTextOf(prefs: AgentSessionInternal["modelPrefs"]): string {
  const lines: string[] = [];
  if (prefs?.imageModel) lines.push(`生图模型：${prefs.imageModel}`);
  if (prefs?.imageRatio || prefs?.imageQuality) {
    const size = imageSizeOf(prefs.imageRatio, prefs.imageQuality);
    lines.push(
      `图片尺寸偏好：${prefs.imageRatio ?? "自动"} / ${prefs.imageQuality ?? "自动"}${size ? `（imageSize=${size}）` : ""}`
    );
  }
  if (prefs?.videoModel) lines.push(`生视频模型：${prefs.videoModel}`);
  if (prefs?.videoRatio) lines.push(`视频比例：${prefs.videoRatio}`);
  if (prefs?.videoResolution) lines.push(`视频清晰度：${prefs.videoResolution}`);
  if (lines.length === 0) {
    return "未设置（全部自动，系统默认：生图 gpt-image-2-vip / 生视频 wan3.0-video / 视频 720P）。";
  }
  lines.push("未列出的项为自动（系统默认）。以上是用户已确认的生成偏好，不要再追问这些参数。");
  return lines.join("\n");
}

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

  // system 结构化分区拼装（分区标题固定、顺序稳定）：
  // 角色与目标（skill 正文确定性注入——选了技能的会话每轮上下文都带 SKILL.md 正文，
  // 不靠模型自觉调 read_skill；超长截断保护）→ 工作流与跳步规则 → 用户生成偏好
  //（每轮注入，已确认的参数不再追问）→ 附件编号映射 → 生成能力边界 → 工具约定 → 当前阶段 → 已确认产物
  let roleText = skillBody?.trim() || DEFAULT_AGENT_ROLE;
  if (skillBody && roleText.length > SKILL_BODY_MAX_CHARS) {
    roleText =
      roleText.slice(0, SKILL_BODY_MAX_CHARS) + "\n（技能正文过长，已截断）";
  }
  const sysParts = [
    `【角色与目标】
${roleText}`,
    `【工作流阶段与跳步规则】
${WORKFLOW_RULES}`,
    `【用户生成偏好】
${prefsTextOf(session.modelPrefs)}`,
    `【附件编号映射】
${ATTACHMENT_MAP_NOTE}`,
    `【生成能力边界】
${CAPABILITY_RULES}`,
    `【工具使用约定】
${TOOL_RULES}`,
    `【当前阶段】
${STAGE_HINTS[session.stage] ?? session.stage}`,
  ];
  const contextJson = JSON.stringify(session.context);
  if (contextJson !== "{}") {
    sysParts.push(`【已确认的流程产物】
${contextJson.slice(0, 4000)}`);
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
