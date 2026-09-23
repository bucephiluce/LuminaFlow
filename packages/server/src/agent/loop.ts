// Agent 工具调用循环：手写 model.bindTools + invoke 的 function-calling 循环。
//
// 为什么不用 langchain 的 createAgent（ReactAgent/LangGraph）：
// 1) 我们的会话记忆在 MySQL（agent_messages + 滚动摘要），不需要 LangGraph 的
//    checkpointer/subgraph 能力，createAgent 的图编排对本场景是纯负担；
// 2) 收尾要按「工具调用明细」确定性推进 stage（不信任 LLM 文本），createAgent
//    只回消息数组，还得反解 ToolMessage，手写循环天然拿到每次调用的 name/input/output；
// 3) createAgent 要求真实 BaseChatModel 实例，单测无法注入脚本化 fake；
//    本循环只依赖窄接口 ToolCallingChatModel（bindTools → invoke），测试可完全脚本化。
// 语义与 createAgent 的默认循环一致：模型出 tool_calls → 逐个执行回 ToolMessage →
// 直到模型输出纯文本或迭代用尽。

import {
  ToolMessage,
  type AIMessage,
  type AIMessageChunk,
  type BaseMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { messageContentToText } from "./llm";

/** 可绑工具的 chat model 窄接口（ChatOpenAI 结构上满足；测试注入脚本化 fake）。
 *  stream 可选：有则用流式逐 chunk 产出文本增量（配合 onDelta 做 SSE 转发），
 *  没有则降级为 invoke 整段（行为与旧版一致） */
export interface ToolCallingChatModel {
  bindTools(tools: StructuredToolInterface[]): {
    invoke(messages: BaseMessage[]): Promise<AIMessage>;
    stream?(messages: BaseMessage[]): Promise<AsyncIterable<AIMessageChunk>>;
  };
}

/** 一次成功执行的工具调用明细（worker 收尾据此确定性推进 stage） */
export interface ExecutedToolCall {
  name: string;
  input: unknown;
  output: string; // 工具返回的文本（本项目的工具均返回 JSON 字符串）
}

export interface AgentLoopResult {
  /** 最后一轮模型的纯文本输出（迭代用尽时可能为空串） */
  finalText: string;
  toolCalls: ExecutedToolCall[];
  /** 各轮累加的 token 用量（usage_metadata.input/output_tokens） */
  usage: { promptTokens: number; completionTokens: number };
  iterations: number;
}

/** 单轮 tool_calls 数量上限（防模型一次刷出异常多的调用） */
const MAX_CALLS_PER_TURN = 8;

function accumulateUsage(
  usage: { promptTokens: number; completionTokens: number },
  msg: AIMessage
): void {
  const meta = msg.usage_metadata as
    | { input_tokens?: number; output_tokens?: number }
    | undefined;
  usage.promptTokens += meta?.input_tokens ?? 0;
  usage.completionTokens += meta?.output_tokens ?? 0;
}

/**
 * 单次模型调用：有 stream 能力且给了 onDelta 就走流式（逐 chunk 累计 + 增量回调），
 * 否则 invoke 整段。流式的 chunk 经 concat 合并后与普通 AIMessage 同构
 * （tool_calls 在 chunk 构造时由 tool_call_chunks collapse 合并，语义与 invoke 一致）。
 */
async function callModel(
  bound: {
    invoke(messages: BaseMessage[]): Promise<AIMessage>;
    stream?(messages: BaseMessage[]): Promise<AsyncIterable<AIMessageChunk>>;
  },
  messages: BaseMessage[],
  onDelta?: (delta: string) => void
): Promise<AIMessage> {
  if (onDelta && typeof bound.stream === "function") {
    const stream = await bound.stream(messages);
    let acc: AIMessageChunk | null = null;
    for await (const chunk of stream) {
      // content 可能是 string 或内容块数组；文本增量原样透传给订阅方
      const text = messageContentToText(chunk.content);
      if (text) onDelta(text);
      acc = acc === null ? chunk : (acc.concat(chunk) as AIMessageChunk);
    }
    if (!acc) {
      // 空流（异常但容错）：降级整段调用
      return bound.invoke(messages);
    }
    // 累计 chunk 与 AIMessage 结构兼容（同字段：content/tool_calls/usage_metadata）
    return acc as unknown as AIMessage;
  }
  return bound.invoke(messages);
}

/**
 * 跑工具调用循环：直到模型输出纯文本（无 tool_calls）或迭代用尽。
 * 工具异常不向上抛：以 {error} JSON 回给模型让其自行纠正（与 tools.ts 的 run 包装同语义，
 * 这里兜的是 zod 入参解析失败等 tool.invoke 层级异常）。
 */
export async function runAgentToolLoop(
  model: ToolCallingChatModel,
  input: {
    messages: BaseMessage[];
    tools: StructuredToolInterface[];
    /** 最大迭代轮数（默认 8；一轮 = 一次模型调用 + 其 tool_calls 执行） */
    maxIterations?: number;
    /** 文本增量回调（流式输出用；模型无 stream 能力时静默不生效，不影响结果） */
    onDelta?: (delta: string) => void;
  }
): Promise<AgentLoopResult> {
  const bound = model.bindTools(input.tools);
  const messages = [...input.messages];
  const toolCalls: ExecutedToolCall[] = [];
  const usage = { promptTokens: 0, completionTokens: 0 };
  const maxIterations = input.maxIterations ?? 8;

  for (let i = 0; i < maxIterations; i++) {
    const res = await callModel(bound, messages, input.onDelta);
    accumulateUsage(usage, res);
    messages.push(res);

    const calls = (res.tool_calls ?? []).slice(0, MAX_CALLS_PER_TURN);
    if (calls.length === 0) {
      return {
        finalText: messageContentToText(res.content).trim(),
        toolCalls,
        usage,
        iterations: i + 1,
      };
    }

    for (const call of calls) {
      const t = input.tools.find((x) => x.name === call.name);
      let output: string;
      if (!t) {
        output = JSON.stringify({ error: `未知工具：${call.name}` });
      } else {
        try {
          const out = await t.invoke(call.args);
          output = typeof out === "string" ? out : JSON.stringify(out);
        } catch (err) {
          output = JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      toolCalls.push({ name: call.name, input: call.args, output });
      messages.push(
        new ToolMessage({
          content: output,
          tool_call_id: call.id ?? `${call.name}-${i}`,
          name: call.name,
        })
      );
    }
  }

  // 迭代用尽：把最后一轮文本（若有）交出去，由调用方决定文案
  const last = messages.at(-1);
  return {
    finalText: last ? messageContentToText(last.content).trim() : "",
    toolCalls,
    usage,
    iterations: maxIterations,
  };
}
