// runAgentToolLoop 流式输出单测：stream 路径（逐 chunk 增量 + 合并语义）与 invoke 降级路径。

import assert from "node:assert/strict";
import { test } from "node:test";
import { AIMessageChunk } from "@langchain/core/messages";
import { runAgentToolLoop, type ToolCallingChatModel } from "../src/agent/loop";

/** 造一个 AIMessageChunk（content 为文本，可带 tool_call_chunks） */
function chunk(
  text: string,
  toolCallChunks?: {
    name?: string;
    args?: string;
    id?: string;
    index?: number;
    type?: "tool_call_chunk";
  }[]
): AIMessageChunk {
  return new AIMessageChunk({
    content: text,
    tool_call_chunks: toolCallChunks ?? [],
  });
}

/** stream 每轮返回下一轮 chunks（turn++ 在每次 stream 调用时） */
function makeSequencedStreamModel(turns: AIMessageChunk[][]): ToolCallingChatModel {
  let i = 0;
  return {
    bindTools: () => ({
      stream: async () =>
        (async function* () {
          const my = turns[Math.min(i, turns.length - 1)];
          i++;
          for (const c of my) yield c;
        })(),
      invoke: async () => {
        throw new Error("stream 路径不应走到 invoke");
      },
    }),
  };
}

test("stream：逐 chunk 触发 onDelta，文本合并为 finalText", async () => {
  const deltas: string[] = [];
  const model = makeSequencedStreamModel([
    [chunk("你好"), chunk("，我是"), chunk(" Agent"), chunk("")],
  ]);
  const res = await runAgentToolLoop(model, {
    messages: [],
    tools: [],
    onDelta: (d) => deltas.push(d),
  });
  assert.deepEqual(deltas, ["你好", "，我是", " Agent"]); // 空 chunk 不透传
  assert.equal(res.finalText, "你好，我是 Agent");
  assert.equal(res.iterations, 1);
});

test("stream：tool_call_chunks 合并为 tool_calls 并执行工具", async () => {
  const deltas: string[] = [];
  const model = makeSequencedStreamModel([
    [
      // 一个工具调用被拆成两个 chunk（name/args 分片），合并后应能识别执行
      chunk("", [
        { id: "call_1", index: 0, type: "tool_call_chunk", name: "my_tool" },
      ]),
      chunk("", [
        { id: "call_1", index: 0, type: "tool_call_chunk", args: '{"x":1}' },
      ]),
    ],
    [chunk("已完成")],
  ]);
  let toolInput: unknown = null;
  const fakeTool = {
    name: "my_tool",
    invoke: async (input: unknown) => {
      toolInput = input;
      return "ok";
    },
    lc: 1,
    description: "fake",
    schema: undefined,
  };
  const res = await runAgentToolLoop(model, {
    messages: [],
    // 用结构化最小 fake（StructuredToolInterface 鸭子类型：name + invoke）
    tools: [fakeTool as never],
    onDelta: (d) => deltas.push(d),
  });
  assert.deepEqual(toolInput, { x: 1 }); // 分片 args 合并解析成功
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, "my_tool");
  assert.equal(res.toolCalls[0].output, "ok");
  assert.equal(res.finalText, "已完成");
  assert.equal(res.iterations, 2);
  assert.deepEqual(deltas, ["已完成"]);
});

test("stream：usage_metadata 随 chunk 累计", async () => {
  const c1 = chunk("你");
  c1.usage_metadata = { input_tokens: 100, output_tokens: 1, total_tokens: 101 };
  const c2 = chunk("好");
  c2.usage_metadata = { input_tokens: 0, output_tokens: 1, total_tokens: 1 };
  const res = await runAgentToolLoop(makeSequencedStreamModel([[c1, c2]]), {
    messages: [],
    tools: [],
    onDelta: () => {},
  });
  assert.equal(res.usage.promptTokens, 100);
  assert.equal(res.usage.completionTokens, 2);
});

test("降级：模型无 stream 能力时走 invoke 整段，onDelta 不触发", async () => {
  const deltas: string[] = [];
  const model: ToolCallingChatModel = {
    bindTools: () => ({
      invoke: async () => new AIMessageChunk({ content: "整段回复" }),
      // 无 stream
    }),
  };
  const res = await runAgentToolLoop(model, {
    messages: [],
    tools: [],
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(res.finalText, "整段回复");
  assert.deepEqual(deltas, []); // 降级路径不产生增量（前端轮询兜底）
});

test("stream：空流降级为 invoke 兜底", async () => {
  const model: ToolCallingChatModel = {
    bindTools: () => ({
      stream: async () =>
        (async function* () {
          // 空流
        })(),
      invoke: async () => new AIMessageChunk({ content: "兜底文本" }),
    }),
  };
  const res = await runAgentToolLoop(model, {
    messages: [],
    tools: [],
    onDelta: () => {},
  });
  assert.equal(res.finalText, "兜底文本");
});
