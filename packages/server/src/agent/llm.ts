// Agent LLM 接入：阿里云百炼 deepseek-v4.1-flash（OpenAI 兼容协议，已实测支持 function calling
// 与 token usage 返回）。LangChain 1.x ChatOpenAI 工厂 + 记忆压缩（滚动摘要）。
//
// 记忆压缩为何不用 langchain 的 summarizationMiddleware：
// 该中间件压缩的是 agent 图内的内存消息状态（需配合 LangChain checkpointer 持久化），
// 而本会话记忆存在 MySQL（agent_messages 全量 + agent_sessions.summary/summary_up_to 滚动摘要），
// 由 worker 自行装配上下文。故按同样语义手写：旧摘要 + 待压缩消息 → 调同一 chat model → 新摘要，
// 由调用方经 updateSessionSummary 落库。触发判断（shouldCompress）与装配（context.ts）也都在我方。

import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { AppConfig } from "../config";

/** 供压缩/测试注入的最小模型接口（ChatOpenAI 结构上满足） */
export interface AgentChatModel {
  invoke(messages: BaseMessage[]): Promise<BaseMessage>;
}

/** 创建 Agent 用 chat model（工厂函数，无 import 副作用；apiKey 复用 dashscope） */
export function createAgentChatModel(config: AppConfig): ChatOpenAI {
  return new ChatOpenAI({
    model: config.agent.model,
    apiKey: config.dashscope.apiKey,
    configuration: { baseURL: config.agent.baseUrl },
    timeout: config.agent.timeoutMs,
  });
}

/**
 * 粗略 token 估算（无 tokenizer 依赖的启发式）：
 * 中文/CJK 标点按约 1 字 ≈ 1 token，其余字符（英文/数字）按约 4 字符 ≈ 1 token。
 * 只用于「是否触发压缩」的阈值判断，不做精确计费。
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[一-鿿㐀-䶿豈-﫿　-〿＀-￯]/g) ?? []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

/** 估算总量超阈值即触发记忆压缩 */
export function shouldCompress(totalTokens: number, config: AppConfig): boolean {
  return totalTokens > config.agent.contextMaxTokens;
}

/**
 * 清洗模型输出文本：剥掉 `<｜...｜>` / `<|...|>` 特殊 token（deepseek 偶发输出
 * `<｜begin▁of▁sentence｜>##煤` 这类垃圾）与残余反引号栅栏碎片，trim。
 * 清洗后可能为空串——调用方需给兜底文案，不要把垃圾/空文本原样落库。
 */
export function sanitizeAgentText(text: string): string {
  return text
    .replace(/<｜[^｜]*｜>/g, "") // 全角特殊 token（<｜begin▁of▁sentence｜> 等）
    .replace(/<\|[^|]*\|>/g, "") // 半角特殊 token（<|im_start|> 等）
    .replace(/`{2,}/g, "") // 残余反引号栅栏碎片（``` 等）
    .trim();
}

/** 提取 BaseMessage 的文本内容（多模态块只取 text 块） */
export function messageContentToText(content: BaseMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b) => (b as { type?: string }).type === "text")
    .map((b) => (b as { text?: string }).text ?? "")
    .join("");
}

const COMPRESS_SYSTEM = [
  "你是对话记忆压缩器。把对话压缩成一段滚动摘要，必须保留：",
  "1) 用户的原始需求（题材/风格/时长/角色等）；",
  "2) 已确认的决策（剧本定稿、资产提示词定稿、选定的资产、视频参数）；",
  "3) 剧本/提示词的关键结论（可缩写但不丢分镜与编号）；",
  "4) 关键约束（尺寸、数量、比例、模型偏好）与未完成的待办。",
  "丢弃寒暄与过程性闲聊。直接输出摘要正文（中文，500 字以内），不要加标题与解释。",
].join("\n");

/**
 * 生成新滚动摘要：旧摘要 + 待压缩消息 → 新摘要（不落库，调用方写 updateSessionSummary）。
 * 摘要本身也经同一 LLM 生成（与对话同模型，保证术语/风格一致）。
 */
export async function summarizeMessages(
  model: AgentChatModel,
  input: {
    summary: string | null;
    messages: { role: string; content: string }[];
  }
): Promise<string> {
  const dialogue = input.messages
    .map((m) => `【${m.role}】${m.content}`)
    .join("\n\n");
  const res = await model.invoke([
    new SystemMessage(COMPRESS_SYSTEM),
    new HumanMessage(
      `【已有摘要】\n${input.summary ?? "（无）"}\n\n【待压缩的对话】\n${dialogue}\n\n请输出新的滚动摘要。`
    ),
  ]);
  return messageContentToText(res.content).trim();
}
