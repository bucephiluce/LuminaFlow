// agent 基础模块单测：skills/llm/context/sessions，全部 fake 注入，不触真实 MySQL/OSS/网络。

import assert from "node:assert/strict";
import { test } from "node:test";
import { AIMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import type OSS from "ali-oss";
import type { DbPool } from "../src/db";
import {
  deleteSkill,
  invalidateSkillsCache,
  isValidSkillSlug,
  listSkills,
  parseSkillMd,
  readSkill,
  validateAndUploadSkill,
} from "../src/agent/skills";
import {
  estimateTextTokens,
  sanitizeAgentText,
  shouldCompress,
  summarizeMessages,
} from "../src/agent/llm";
import { buildAgentContext } from "../src/agent/context";
import {
  acquireSessionRun,
  mergeSessionContext,
  recordAgentToolCall,
  recoverAgentSession,
  rowToAgentSession,
  type AgentMessageRecord,
  type AgentSessionInternal,
  type AgentSessionRow,
} from "../src/agent/sessions";
import type { AppConfig } from "../src/config";

const FAKE_CONFIG = {
  agent: { model: "m", baseUrl: "http://x", contextMaxTokens: 8000, timeoutMs: 1000 },
} as AppConfig;

const SKILL_MD = `---
name: 短剧脚本
description: 把点子变成分镜短剧脚本
---
# 流程
先聊需求，再出剧本。`;

/* ==================== skills：parseSkillMd / isValidSkillSlug ==================== */

test("parseSkillMd 正常解析 frontmatter + 正文", () => {
  const parsed = parseSkillMd(SKILL_MD);
  assert.equal(parsed.name, "短剧脚本");
  assert.equal(parsed.description, "把点子变成分镜短剧脚本");
  assert.match(parsed.body, /先聊需求/);
});

test("parseSkillMd 缺 description / 无 frontmatter 抛中文错误", () => {
  assert.throws(() => parseSkillMd("---\nname: 只有名字\n---\n正文"), /缺少 name 或 description/);
  assert.throws(() => parseSkillMd("# 没有 frontmatter"), /缺少 frontmatter/);
});

test("isValidSkillSlug 边界（含路径穿越拒绝）", () => {
  assert.equal(isValidSkillSlug("drama-script-01"), true);
  assert.equal(isValidSkillSlug("a"), true);
  assert.equal(isValidSkillSlug("a".repeat(64)), true);
  assert.equal(isValidSkillSlug("a".repeat(65)), false);
  assert.equal(isValidSkillSlug(""), false);
  assert.equal(isValidSkillSlug("UPPER"), false);
  assert.equal(isValidSkillSlug("../etc"), false);
  assert.equal(isValidSkillSlug(".."), false);
  assert.equal(isValidSkillSlug("a/b"), false);
  assert.equal(isValidSkillSlug(123), false);
});

/* ==================== skills：listSkills / readSkill / validateAndUploadSkill（fake oss） ==================== */

function makeSkillOss(files: Record<string, string | Error>): OSS {
  return {
    list: async () => ({
      prefixes: Object.keys(files).map((slug) => `skills/${slug}/`),
      objects: [],
    }),
    get: async (key: string) => {
      const slug = key.replace(/^skills\//, "").replace(/\/SKILL\.md$/, "");
      const v = files[slug];
      if (v instanceof Error) throw v;
      if (v === undefined) {
        const e = new Error("NoSuchKey") as Error & { code: string };
        e.code = "NoSuchKey";
        throw e;
      }
      return { content: Buffer.from(v, "utf8") };
    },
    put: async () => ({}),
  } as unknown as OSS;
}

test("listSkills：单个坏 skill 跳过不毁列表；60s 内第二次走缓存", async () => {
  invalidateSkillsCache();
  let listCalls = 0;
  const oss = makeSkillOss({
    good: SKILL_MD,
    bad: "没有 frontmatter",
  });
  const origList = oss.list.bind(oss);
  oss.list = (async (...args: unknown[]) => {
    listCalls++;
    return (origList as (...a: unknown[]) => unknown)(...args);
  }) as OSS["list"];

  const skills = await listSkills(oss);
  assert.deepEqual(skills, [
    { slug: "good", name: "短剧脚本", description: "把点子变成分镜短剧脚本" },
  ]);
  await listSkills(oss); // 缓存命中，不再列 OSS
  assert.equal(listCalls, 1);
  invalidateSkillsCache();
});

test("readSkill：不存在 → null；非法 slug 抛错", async () => {
  const oss = makeSkillOss({ good: SKILL_MD });
  const detail = await readSkill(oss, "good");
  assert.equal(detail?.slug, "good");
  assert.match(detail!.body, /先聊需求/);
  assert.equal(await readSkill(oss, "missing"), null);
  await assert.rejects(() => readSkill(oss, "../bad"), /非法的 skill 标识/);
});

test("validateAndUploadSkill：恰含一个根级 SKILL.md + 拒绝路径穿越", async () => {
  const puts: string[] = [];
  const oss = {
    put: async (key: string) => {
      puts.push(key);
      return {};
    },
  } as unknown as OSS;

  // 正常：SKILL.md 大小写容错 + 子目录文件
  const slug = await validateAndUploadSkill(oss, "new-skill", [
    { name: "skill.MD", content: SKILL_MD },
    { name: "scripts/helper.sh", content: "echo hi" },
  ]);
  assert.equal(slug, "new-skill");
  assert.deepEqual(puts, ["skills/new-skill/skill.MD", "skills/new-skill/scripts/helper.sh"]);

  // 缺根级 SKILL.md
  await assert.rejects(
    () => validateAndUploadSkill(oss, "s", [{ name: "docs/readme.md", content: "x" }]),
    /恰含一个根级 SKILL\.md/
  );
  // 路径穿越文件名
  await assert.rejects(
    () =>
      validateAndUploadSkill(oss, "s", [
        { name: "SKILL.md", content: SKILL_MD },
        { name: "../evil.txt", content: "x" },
      ]),
    /非法的文件名/
  );
  // 坏 frontmatter
  await assert.rejects(
    () => validateAndUploadSkill(oss, "s", [{ name: "SKILL.md", content: "坏" }]),
    /frontmatter/
  );
});

/* ==================== llm：estimateTextTokens / shouldCompress / summarizeMessages ==================== */

test("estimateTextTokens：中文按字计、英文按 4 字符计", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("你好世界"), 4); // 4 个汉字 ≈ 4 token
  assert.equal(estimateTextTokens("abcd"), 1); // 4 个英文字符 ≈ 1 token
  assert.equal(estimateTextTokens("你好 ab"), 3); // 2 汉字 + (2 英文 + 1 空格)/4 向上取整
});

test("shouldCompress：超 contextMaxTokens 触发", () => {
  assert.equal(shouldCompress(8001, FAKE_CONFIG), true);
  assert.equal(shouldCompress(8000, FAKE_CONFIG), false);
});

test("sanitizeAgentText：剥特殊 token 与栅栏碎片，正常文本不受影响", () => {
  // deepseek 偶发的特殊 token 垃圾（生产实测样本）
  assert.equal(sanitizeAgentText("<｜begin▁of▁sentence｜>##煤"), "##煤");
  // 半角特殊 token
  assert.equal(sanitizeAgentText("<|im_start|>你好<|im_end|>"), "你好");
  // 反引号栅栏碎片 + trim
  assert.equal(sanitizeAgentText("  ```剧本如下```  "), "剧本如下");
  // 全垃圾 → 空串（调用方给兜底文案）
  assert.equal(sanitizeAgentText("<｜end▁of▁sentence｜>```"), "");
  // 正常中英文/单个反引号不受影响
  assert.equal(sanitizeAgentText("好的，剧本如下：`分镜一`"), "好的，剧本如下：`分镜一`");
});

test("summarizeMessages：旧摘要 + 待压缩消息拼入 prompt，返回新摘要", async () => {
  let captured: unknown[] = [];
  const fakeModel = {
    invoke: async (messages: unknown[]) => {
      captured = messages;
      return new AIMessage("新摘要：用户要做古装短剧");
    },
  };
  const out = await summarizeMessages(fakeModel, {
    summary: "旧摘要",
    messages: [
      { role: "user", content: "我想做短剧" },
      { role: "assistant", content: "好的" },
    ],
  });
  assert.equal(out, "新摘要：用户要做古装短剧");
  const human = captured[1] as HumanMessage;
  const text = human.content as string;
  assert.match(text, /旧摘要/);
  assert.match(text, /我想做短剧/);
});

/* ==================== context：buildAgentContext ==================== */

function makeSession(over: Partial<AgentSessionInternal> = {}): AgentSessionInternal {
  return {
    id: 1,
    userId: 7,
    title: "t",
    skillSlug: "s",
    stage: "collecting",
    status: "active",
    running: false,
    modelPrefs: null,
    context: {},
    summary: null,
    summaryUpTo: null,
    error: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

function makeMsg(over: Partial<AgentMessageRecord> = {}): AgentMessageRecord {
  return {
    id: 1,
    sessionId: 1,
    role: "user",
    kind: "text",
    content: "你好",
    payload: null,
    tokenUsage: null,
    status: "done",
    createdAt: 0,
    ...over,
  };
}

test("buildAgentContext：摘要紧接 system 之后；summary_up_to 之前的消息被截断", () => {
  const signCalls: string[] = [];
  const { messages } = buildAgentContext({
    session: makeSession({
      summary: "此前聊过古装题材",
      summaryUpTo: 2,
      context: { script: { scenes: 3 } },
    }),
    skillBody: null,
    messages: [
      makeMsg({ id: 1, content: "旧消息-不应出现" }),
      makeMsg({ id: 2, role: "assistant", content: "旧回复-不应出现" }),
      makeMsg({ id: 3, content: "新消息" }),
    ],
    deps: { signUrl: (k) => (signCalls.push(k), `signed://${k}`) },
  });
  // system + 摘要 + 1 条新消息
  assert.equal(messages.length, 3);
  assert.ok(messages[0] instanceof SystemMessage);
  assert.match(messages[0].content as string, /短剧制作助理/); // 无 skill 用默认提示
  assert.match(messages[0].content as string, /已确认的流程产物/);
  assert.match(messages[1].content as string, /此前对话摘要/);
  assert.match(messages[2].content as string, /新消息/);
  assert.deepEqual(signCalls, []);
});

test("buildAgentContext：用户附件转 image_url 多模态块（signUrl 注入）；tool 行跳过", () => {
  const signCalls: string[] = [];
  const { messages, estimatedTokens } = buildAgentContext({
    session: makeSession(),
    skillBody: "自定义 skill 正文",
    messages: [
      makeMsg({
        id: 1,
        content: "参考这张图",
        payload: { attachments: ["assets/images/7/a.png"] },
      }),
      makeMsg({ id: 2, role: "tool", content: "工具结果-应跳过" }),
      makeMsg({ id: 3, role: "assistant", content: "收到" }),
    ],
    deps: { signUrl: (k) => (signCalls.push(k), `signed://${k}`) },
  });
  // system + user(多模态) + assistant（tool 行被跳过）
  assert.equal(messages.length, 3);
  assert.match(messages[0].content as string, /自定义 skill 正文/);
  const user = messages[1] as HumanMessage;
  assert.ok(Array.isArray(user.content));
  const blocks = user.content as { type: string; image_url?: { url: string } }[];
  assert.equal(blocks[0].type, "text");
  assert.equal(blocks[1].type, "image_url");
  assert.equal(blocks[1].image_url?.url, "signed://assets/images/7/a.png");
  assert.deepEqual(signCalls, ["assets/images/7/a.png"]);
  assert.ok(estimatedTokens > 0);
});

/* ==================== sessions：行映射 / 条件更新 / 留痕（fake db） ==================== */

function makeFakeDb(
  handler: (sql: string, args: unknown[]) => unknown
): { db: DbPool; calls: { sql: string; args: unknown[] }[] } {
  const calls: { sql: string; args: unknown[] }[] = [];
  const db = {
    query: async (sql: string, args: unknown[]) => {
      calls.push({ sql, args });
      return [handler(sql, args), []];
    },
  } as unknown as DbPool;
  return { db, calls };
}

function makeSessionRow(over: Partial<AgentSessionRow> = {}): AgentSessionRow {
  return {
    id: 1,
    user_id: 7,
    title: "新会话",
    skill_slug: null,
    stage: "collecting",
    status: "active",
    running: 0,
    model_prefs: null,
    context: null,
    summary: null,
    summary_up_to: null,
    error: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...over,
  };
}

test("rowToAgentSession：JSON 列容错（string/对象/null/坏 JSON），running 转 boolean", () => {
  const fromString = rowToAgentSession(
    makeSessionRow({ model_prefs: '{"imageModel":"gpt-image-2-vip"}', running: 1 })
  );
  assert.deepEqual(fromString.modelPrefs, { imageModel: "gpt-image-2-vip" });
  assert.equal(fromString.running, true);

  const fromObject = rowToAgentSession(
    makeSessionRow({ model_prefs: { videoModel: "wan3.0-video" }, running: 0 })
  );
  assert.deepEqual(fromObject.modelPrefs, { videoModel: "wan3.0-video" });
  assert.equal(fromObject.running, false);

  assert.equal(rowToAgentSession(makeSessionRow()).modelPrefs, null);
  assert.equal(
    rowToAgentSession(makeSessionRow({ model_prefs: "{坏json" })).modelPrefs,
    null
  );
});

test("acquireSessionRun：条件 UPDATE（running=0 且 active 才抢到）", async () => {
  // 抢到
  const won = makeFakeDb(() => ({ affectedRows: 1 }));
  assert.equal(await acquireSessionRun(won.db, 9), true);
  assert.match(won.calls[0].sql, /SET running = 1/);
  assert.match(won.calls[0].sql, /running = 0 AND status = 'active'/);
  assert.deepEqual(won.calls[0].args, [9]);

  // 没抢到（已有 run 在执行）
  const lost = makeFakeDb(() => ({ affectedRows: 0 }));
  assert.equal(await acquireSessionRun(lost.db, 9), false);
});

test("mergeSessionContext：读出 → 浅合并 → 写回", async () => {
  const { db, calls } = makeFakeDb((sql) =>
    sql.startsWith("SELECT") ? [{ context: '{"a":1,"b":2}' }] : {}
  );
  await mergeSessionContext(db, 5, { b: 3, c: 4 });
  const update = calls.find((c) => c.sql.startsWith("UPDATE"))!;
  assert.equal(update.args[0], '{"a":1,"b":3,"c":4}');
  assert.equal(update.args[1], 5);
});

test("recordAgentToolCall：成功/失败留痕，output 截断后仍是合法 JSON", async () => {
  const { db, calls } = makeFakeDb(() => ({}));
  await recordAgentToolCall(db, {
    sessionId: 3,
    tool: "create_image_tasks",
    input: { items: 2 },
    output: "x".repeat(5000),
    status: "succeeded",
  });
  const insert = calls.find((c) => c.sql.includes("agent_tool_calls"))!;
  const args = insert.args as (string | number | null)[];
  assert.equal(args[0], 3);
  assert.equal(args[2], "create_image_tasks");
  // 超长纯文本：截断后包成 JSON 字符串（合法 JSON，MySQL JSON 列不拒）
  const truncated = args[4] as string;
  assert.equal(JSON.parse(truncated), "x".repeat(4096));
  assert.equal(args[5], "succeeded");

  await recordAgentToolCall(db, {
    sessionId: 3,
    tool: "read_asset",
    status: "failed",
    error: "越权",
  });
  const failArgs = calls[1].args as (string | number | null)[];
  assert.equal(failArgs[5], "failed");
  assert.equal(failArgs[6], "越权");
});

test("recordAgentToolCall：三种 output 输入都写成合法 JSON（坑：纯中文文案曾致 3140 全丢）", async () => {
  const { db, calls } = makeFakeDb(() => ({}));
  // 纯中文文案（propose 工具返回值）：包成 JSON 字符串
  await recordAgentToolCall(db, {
    sessionId: 1,
    tool: "propose_script",
    output: "提案已生成并展示给用户，等待用户确认（确认前不要创建任何生成任务）",
    status: "succeeded",
  });
  // 已是 JSON 的字符串（create_image_tasks 返回值）：原样保留
  await recordAgentToolCall(db, {
    sessionId: 1,
    tool: "create_image_tasks",
    output: '{"recordIds":[100,101]}',
    status: "succeeded",
  });
  // 对象：stringify
  await recordAgentToolCall(db, {
    sessionId: 1,
    tool: "list_skills",
    output: { skills: [{ slug: "s1" }] },
    status: "succeeded",
  });
  const outputs = calls.map((c) => (c.args as unknown[])[4] as string);
  assert.equal(
    JSON.parse(outputs[0]),
    "提案已生成并展示给用户，等待用户确认（确认前不要创建任何生成任务）"
  );
  assert.equal(outputs[1], '{"recordIds":[100,101]}'); // 原样保留不二次转义
  assert.deepEqual(JSON.parse(outputs[1]), { recordIds: [100, 101] });
  assert.deepEqual(JSON.parse(outputs[2]), { skills: [{ slug: "s1" }] });
  // 三个值都是合法 JSON
  for (const o of outputs) JSON.parse(o);
});

test("deleteSkill：slug 校验 / 分页列出全部对象删除 / 缓存失效", async () => {
  invalidateSkillsCache();
  const deleted: string[][] = [];
  let listCalls = 0;
  const oss = {
    // 分页：第一页带 nextMarker，第二页收尾
    list: async (q: { marker?: string; prefix?: string }) => {
      if (q.prefix === "skills/del/") listCalls++; // 只计 del 的分页次数
      if (q.prefix === "skills/del/") {
        if (!q.marker) {
          return {
            objects: [{ name: "skills/del/SKILL.md" }],
            nextMarker: "skills/del/SKILL.md",
          };
        }
        return { objects: [{ name: "skills/del/scripts/a.sh" }], nextMarker: null };
      }
      return { prefixes: [], objects: [] };
    },
    get: async () => ({
      content: Buffer.from("---\nname: n\ndescription: d\n---\n正文", "utf8"),
    }),
    deleteMulti: async (keys: string[]) => {
      deleted.push(keys);
      return {};
    },
  } as unknown as OSS;

  // slug 非法抛中文错误
  await assert.rejects(() => deleteSkill(oss, "../bad"), /非法的 skill 标识/);
  // 不存在（无任何对象）→ false
  assert.equal(await deleteSkill(oss, "ghost"), false);
  // 正常删除：两页对象一批删完（分页兜底走到了第二页）
  assert.equal(await deleteSkill(oss, "del"), true);
  assert.equal(listCalls, 2); // nextMarker 分页生效
  assert.deepEqual(deleted, [["skills/del/SKILL.md", "skills/del/scripts/a.sh"]]);
});

test("deleteSkill 后 listSkills 缓存失效（重新列 OSS）", async () => {
  invalidateSkillsCache();
  let listCalls = 0;
  const oss = {
    list: async (q: { prefix?: string }) => {
      listCalls++;
      if (q.prefix === "skills/s1/") {
        return { objects: [{ name: "skills/s1/SKILL.md" }] };
      }
      return { prefixes: ["skills/s1/"], objects: [] };
    },
    get: async () => ({
      content: Buffer.from("---\nname: n\ndescription: d\n---\n正文", "utf8"),
    }),
    deleteMulti: async () => ({}),
  } as unknown as OSS;
  await listSkills(oss); // 缓存填充
  await listSkills(oss); // 命中缓存
  assert.equal(listCalls, 1);
  await deleteSkill(oss, "s1"); // 失效
  await listSkills(oss); // 重新列
  assert.ok(listCalls >= 2);
  invalidateSkillsCache();
});

test("buildAgentContext：附件「编号↔key」映射注入文本通道（模型可对齐 referenceAssetKeys），image_url 块不变", () => {
  const { messages } = buildAgentContext({
    session: makeSession(),
    skillBody: null,
    messages: [
      makeMsg({
        id: 1,
        content: "图1 做参考，生成图2 的续集",
        payload: {
          attachments: [
            { label: "图1", key: "assets/images/7/a.png" },
            { label: "图2", key: "assets/images/7/b.png" },
          ],
        },
      }),
    ],
    deps: { signUrl: (k) => `signed://${k}` },
  });
  const user = messages[1] as HumanMessage;
  const blocks = user.content as { type: string; text?: string; image_url?: { url: string } }[];
  // 文本块携带编号↔key 映射（与用户 prompt 里的「图N」标记同源）
  assert.match(
    blocks[0].text ?? "",
    /附件图片：图1 = assets\/images\/7\/a\.png；图2 = assets\/images\/7\/b\.png/
  );
  // 多模态块不受影响
  assert.equal(blocks[1].image_url?.url, "signed://assets/images/7/a.png");
  assert.equal(blocks[2].image_url?.url, "signed://assets/images/7/b.png");
});

test("buildAgentContext：早期消息的裸 string 附件按顺序兜底编号", () => {
  const { messages } = buildAgentContext({
    session: makeSession(),
    skillBody: null,
    messages: [
      makeMsg({
        id: 1,
        content: "参考",
        payload: { attachments: ["assets/images/7/old.png"] },
      }),
    ],
    deps: { signUrl: (k) => `signed://${k}` },
  });
  const blocks = (messages[1] as HumanMessage).content as { text?: string }[];
  assert.match(blocks[0].text ?? "", /图1 = assets\/images\/7\/old\.png/);
});

test("系统提示词分区：默认角色 + 跳步规则（用户指令优先）+ 偏好区 + 工具约定都在 system 里", () => {
  const { messages } = buildAgentContext({
    session: makeSession({
      modelPrefs: { videoRatio: "16:9", videoResolution: "720P", videoModel: "wan3.0-video-prime" },
    }),
    skillBody: null,
    messages: [makeMsg({ id: 1, content: "开始" })],
    deps: { signUrl: (k) => `signed://${k}` },
  });
  const systemText = messages[0].content as string;
  assert.match(systemText, /【角色与目标】/);
  assert.match(systemText, /短剧制作助理/);
  assert.match(systemText, /【工作流阶段与跳步规则】/);
  assert.match(systemText, /真实指令优先/); // 跳步规则关键句
  assert.match(systemText, /直接出视频.*直达视频计划/);
  assert.match(systemText, /流程结束双轨制/); // 需求 1：范围限定收尾规则
  assert.match(systemText, /语义表达到即可，不要套固定句式/); // 收尾只要求语义，不锁话术
  assert.match(systemText, /多步骤依赖/); // 串联指令拆解原则
  assert.match(systemText, /下游步骤的参考资产必须引用上游步骤的产物/); // 下游引用上游产物
  assert.match(systemText, /禁止拿原始附件顶替/); // 新图≠原图
  assert.match(systemText, /只能规划不能创建任务/); // 上游未完成下游不建任务
  assert.match(systemText, /禁止无视用户的明确意图/); // 明确指令直接执行
  assert.match(systemText, /不从固定清单里出选项/); // 提问不出预设选项
  assert.match(systemText, /上限 30 秒/); // 需求 2：Wan3.0 时长上限
  assert.match(systemText, /多个镜头\/分镜/); // 单视频内可多镜头（本轮措辞澄清）
  assert.match(systemText, /上限以内一律只建 1 个视频任务/); // 当前模型单次上限内不分段
  assert.match(systemText, /不再追问/);
  assert.match(systemText, /【用户生成偏好】/);
  assert.match(systemText, /wan3\.0-video-prime/); // 偏好注入
  assert.match(systemText, /16:9/);
  assert.match(systemText, /720P/);
  assert.match(systemText, /【附件编号映射】/);
  assert.match(systemText, /【生成能力边界】/); // 生图双工具分工声明
  assert.match(systemText, /create_image_tasks（文生图）/);
  assert.match(systemText, /edit_image_tasks（图生图\/改图）/);
  assert.match(systemText, /改\/换\/修\/保留\/基于 → edit_image_tasks/); // 选择依据
  assert.match(systemText, /参考图数量上限 5 张是当前 GPT Image 系列模型的限制/); // 「5 张」写成当前限制
  assert.match(systemText, /以工具参数校验报错为准/);
  assert.match(systemText, /没提供任何图片素材时/); // 图生图语义但无素材的处置
  assert.match(systemText, /暂不支持首尾帧模式/); // 视频侧能力边界（按工具实际能力）
  assert.match(systemText, /【工具使用约定】/);
  assert.match(systemText, /【当前阶段】/);
});

test("用户生成偏好未设置时注入「全部自动（系统默认）」", () => {
  const { messages } = buildAgentContext({
    session: makeSession(),
    skillBody: null,
    messages: [makeMsg({ id: 1, content: "开始" })],
    deps: { signUrl: (k) => `signed://${k}` },
  });
  assert.match(messages[0].content as string, /未设置（全部自动，系统默认/);
});

test("buildAgentContext：选了技能的会话，上下文含技能正文（确定性强注入，不靠模型自觉调 read_skill）", () => {
  const { messages } = buildAgentContext({
    session: makeSession({ skillSlug: "drama" }),
    skillBody: "# 短剧技能\n先出分镜，每镜必须有冲突。",
    messages: [makeMsg({ id: 1, content: "开始" })],
    deps: { signUrl: (k) => `signed://${k}` },
  });
  const systemText = messages[0].content as string;
  assert.match(systemText, /每镜必须有冲突/); // SKILL.md 正文在 system 里
  assert.match(systemText, /referenceAssetKeys/); // 附件映射说明常驻（有 skill 时也不丢）
});

test("buildAgentContext：skill 正文超 8k 字符截断并注明", () => {
  const { messages } = buildAgentContext({
    session: makeSession({ skillSlug: "big" }),
    skillBody: "长".repeat(9000),
    messages: [makeMsg({ id: 1, content: "开始" })],
    deps: { signUrl: (k) => `signed://${k}` },
  });
  const systemText = messages[0].content as string;
  assert.match(systemText, /技能正文过长，已截断/);
  assert.ok(systemText.length < 9000 + 2000); // 截断后正文 8k + 各分区固定开销（能力边界等）
});

test("recoverAgentSession：条件 UPDATE（仅 failed 才恢复）", async () => {
  // failed → 恢复成功
  const won = makeFakeDb(() => ({ affectedRows: 1 }));
  assert.equal(await recoverAgentSession(won.db, 9), true);
  assert.match(won.calls[0].sql, /SET status = 'active', error = NULL/);
  assert.match(won.calls[0].sql, /status = 'failed'/);
  assert.deepEqual(won.calls[0].args, [9]);

  // 非 failed（active/done）→ 不恢复（并发/重复事件安全）
  const lost = makeFakeDb(() => ({ affectedRows: 0 }));
  assert.equal(await recoverAgentSession(lost.db, 9), false);
});
