// Agent 工具集：6 个 LangChain tool（zod 定义输入 schema，langchain@1.5 的 tool() API：
// tool(fn, { name, description, schema })，schema 接受 zod v3/v4 object）。
// 每次执行（成功/失败）都经 recordAgentToolCall 留痕到 agent_tool_calls 审计表。
// 归属/参数规则与 apps/api/src/routes/generations.ts 一致：素材 key 过 isOwnAssetKey、
// 白名单外参数容错回落默认（LLM 工具参数不可靠，容错优于报错）。

import { tool } from "langchain";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";
import type OSS from "ali-oss";
import type {
  GenerationParams,
  ImageQuality,
  ImageSize,
  MediaRef,
} from "@luminaflow/contracts";
import { imageSizeOf } from "@luminaflow/contracts";
import type { AppConfig } from "../config";
import type { DbPool } from "../db";
import { isOwnAssetKey, type SignUrlFn } from "../oss";
import {
  imageProviderForModel,
  videoProviderForModel,
} from "../providers/registry";
import { dispatchGenerationTx } from "../outbox";
import { rowToTask, type TaskRow } from "../tasks";
import { listSkills, readSkill } from "./skills";
import { mergeSessionContext, recordAgentToolCall } from "./sessions";

export interface AgentToolDeps {
  db: DbPool;
  oss: OSS;
  signUrl: SignUrlFn;
  config: AppConfig;
  userId: number;
  sessionId: number;
  /**
   * 会话生成偏好（worker 从 session.model_prefs 透传，模型字段已填系统默认）。
   * 尺寸/比例类字段缺省时工具内兜底：imageRatio+imageQuality（1K/2K/4K 档）经
   * contracts 的 imageSizeOf 换算 imageSize；videoRatio/videoResolution 直接作为
   * ratio/resolution 的默认值。优先级：item 指定 > prefs > 系统默认。
   */
  modelPrefs: {
    imageModel: GenerationParams["model"];
    videoModel: GenerationParams["model"];
    imageRatio?: string | null;
    imageQuality?: string | null;
    videoRatio?: string | null;
    videoResolution?: string | null;
  };
  /** 留痕失败只告警不毁工具调用（可选） */
  logger?: { warn: (msg: string) => void };
}

/* ---- 与 generations 路由一致的参数白名单/容错规则（不改 apps/api，故此处复刻） ---- */
const VIDEO_RATIOS = ["adaptive", "16:9", "21:9", "9:16", "1:1", "4:3", "3:4"] as const;
const VIDEO_RESOLUTIONS = ["480P", "720P", "1080P"] as const;
const PIXVERSE_VIDEO_RATIOS = [...VIDEO_RATIOS, "3:2", "2:3"] as const;
const PIXVERSE_VIDEO_RESOLUTIONS = [...VIDEO_RESOLUTIONS, "2K"] as const;
const IMAGE_QUALITIES: ImageQuality[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * 图片尺寸校验（规则同 routes/generations.ts 的 parseImageSize）：
 * auto 或任意 WxH，硬性约束：最大边 ≤3840、宽高都是 16 的倍数、
 * 长边:短边 ≤3:1、总像素 655,360~8,294,400。非法 → null（调用方回落默认）。
 */
function parseImageSize(v: unknown): ImageSize | null {
  if (v === "auto") return "auto";
  if (typeof v === "string") {
    const m = /^(\d{3,4})x(\d{3,4})$/.exec(v);
    if (m) {
      const w = Number(m[1]);
      const h = Number(m[2]);
      const long = Math.max(w, h);
      const short = Math.min(w, h);
      const pixels = w * h;
      if (
        long <= 3840 &&
        w % 16 === 0 &&
        h % 16 === 0 &&
        long <= short * 3 &&
        pixels >= 655360 &&
        pixels <= 8294400
      ) {
        return v as ImageSize;
      }
    }
  }
  return null;
}

const TEXT_EXTS = new Set(["txt", "md", "json"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
/** 文本资产读取上限（字符数，防把整本书灌进上下文） */
const TEXT_READ_LIMIT = 32 * 1024;

function extOf(key: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(key);
  return m ? m[1].toLowerCase() : "";
}

/** 构建 10 个 Agent 工具（工厂函数，全部依赖显式注入） */
export function buildAgentTools(deps: AgentToolDeps): StructuredToolInterface[] {
  const { db, oss, signUrl, userId, sessionId } = deps;

  /**
   * 执行包装：统一 try/catch + 留痕。错误以 JSON 文本回给模型（让其自行纠正），
   * 不向上抛（避免单个工具失败中断整轮 agent.run）。留痕失败只告警。
   */
  async function run(
    name: string,
    input: unknown,
    fn: () => Promise<unknown>
  ): Promise<string> {
    try {
      const output = await fn();
      const text = typeof output === "string" ? output : JSON.stringify(output);
      await recordAgentToolCall(db, {
        sessionId,
        tool: name,
        input,
        status: "succeeded",
        output: text,
      }).catch((e) => deps.logger?.warn(`[agent] 工具留痕失败（${name}）：${String(e)}`));
      return text;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await recordAgentToolCall(db, {
        sessionId,
        tool: name,
        input,
        status: "failed",
        error: message,
      }).catch((e) => deps.logger?.warn(`[agent] 工具留痕失败（${name}）：${String(e)}`));
      return JSON.stringify({ error: message });
    }
  }

  const readAssetTool = tool(
    async ({ key }) =>
      run("read_asset", { key }, async () => {
        if (!isOwnAssetKey(key, userId)) {
          throw new Error("无权读取该资产（key 不属于当前用户）");
        }
        const ext = extOf(key);
        if (TEXT_EXTS.has(ext)) {
          const r = await oss.get(key);
          let text = (r.content as Buffer).toString("utf8");
          let truncated = false;
          if (text.length > TEXT_READ_LIMIT) {
            text = text.slice(0, TEXT_READ_LIMIT);
            truncated = true;
          }
          return { type: "text", content: text, truncated };
        }
        if (IMAGE_EXTS.has(ext)) {
          // 工具结果走文本通道，模型实际看不到图；图片理解靠用户消息附件的多模态注入。
          // 这里只返回签名 URL 供模型转述/引用（约 1 小时有效）。
          return {
            type: "image",
            url: signUrl(key),
            note: "签名图片 URL（约 1 小时有效）。你无法通过本工具查看图片内容，需要理解图片时请用户在消息中以附件发送。",
          };
        }
        throw new Error(`不支持的资产类型（.${ext || "?"}），仅支持 txt/md/json 文本与常见图片`);
      }),
    {
      name: "read_asset",
      description:
        "读取当前用户的一个 OSS 资产。文本类（.txt/.md/.json）返回内容（≤32KB 截断）；图片类返回签名 URL（注意：本工具走文本通道，你看不到图片内容，需要理解图片时请用户在消息中以附件发送）。",
      schema: z.object({
        key: z.string().describe("OSS 资产 key，如 assets/images/<userId>/xxx.png"),
      }),
    }
  );

  const listSkillsTool = tool(
    async () => run("list_skills", {}, async () => ({ skills: await listSkills(oss) })),
    {
      name: "list_skills",
      description: "列出平台可用的制作技能（skill）：slug/名称/描述。",
      schema: z.object({}),
    }
  );

  const readSkillTool = tool(
    async ({ slug }) =>
      run("read_skill", { slug }, async () => {
        const skill = await readSkill(oss, slug);
        if (!skill) throw new Error(`skill 不存在：${slug}`);
        return skill;
      }),
    {
      name: "read_skill",
      description: "读取某个 skill 的完整说明（工作流程与产出要求）。",
      schema: z.object({ slug: z.string().describe("skill 标识（小写字母/数字/连字符）") }),
    }
  );

  /** 生图任务建单共用逻辑（文生图/图生图两工具只差 media 来源与 schema）。
   *  referenceAssetKeys 缺省 → 文生图（media=[]）；传数组 → 图生图（逐个过归属校验转 MediaRef）。
   *  返回工具输出 JSON 字符串（同 run 约定） */
  async function createImageTasks(
    toolName: "create_image_tasks" | "edit_image_tasks",
    items: {
      prompt: string;
      referenceAssetKeys?: string[];
      imageSize?: string;
      imageQuality?: string;
    }[]
  ): Promise<string> {
    return run(toolName, { items }, async () => {
      const recordIds: number[] = [];
      for (const item of items) {
        const prompt = item.prompt.trim();
        if (!prompt) throw new Error("prompt 不能为空");
        if (prompt.length > 20000) throw new Error("prompt 不能超过 20000 字符");
        // 参考图逐个过归属校验（同 create_video_tasks / generations 路由规则）
        const media: MediaRef[] = (item.referenceAssetKeys ?? []).map((key) => {
          if (!isOwnAssetKey(key, userId)) {
            throw new Error(`非法的素材 key：${key}`);
          }
          return { type: "reference_image" as const, key };
        });
        // 默认值链：item 指定 > 会话 prefs；Nano Banana 3 使用 1K-4K 档位（Agent 不默认开放 8K）
        const isNanoBanana = deps.modelPrefs.imageModel === "gemini-nano-banana-3";
        const prefsSize = imageSizeOf(
          deps.modelPrefs.imageRatio,
          deps.modelPrefs.imageQuality
        ) as ImageSize | null;
        const nanoSizes = ["1K", "2K", "4K"];
        const imageSize = isNanoBanana
          ? nanoSizes.includes(item.imageSize ?? "")
            ? (item.imageSize as ImageSize)
            : nanoSizes.includes(deps.modelPrefs.imageQuality ?? "")
              ? (deps.modelPrefs.imageQuality as ImageSize)
              : "1K"
          : parseImageSize(item.imageSize) ?? prefsSize ?? "1536x1024";
        const supportsFiveQualities =
          deps.modelPrefs.imageModel === "gpt-image-2.5-flare-vip" ||
          deps.modelPrefs.imageModel === "gpt-image-2.5-sunburst-vip";
        const requestedQuality = item.imageQuality as ImageQuality;
        const imageQuality =
          IMAGE_QUALITIES.includes(requestedQuality) &&
          (supportsFiveQualities || !["xhigh", "max"].includes(requestedQuality))
            ? requestedQuality
            : "high";
        const params: GenerationParams = {
          mode: "reference",
          prompt,
          media,
          model: deps.modelPrefs.imageModel,
          resolution: "720P", // 图片任务占位（列复用存 imageQuality）
          ratio: "adaptive", // 图片任务占位（列复用存 imageSize）
          duration: -1,
          audio: false,
          promptExtend: false,
          watermark: false,
          imageSize,
          imageQuality,
          ...(isNanoBanana
            ? {
                imageOutputFormat: "jpeg" as const,
                imageComplexity: "medium" as const,
                imageBackground: "auto" as const,
                imageAspectRatio:
                  deps.modelPrefs.imageRatio && deps.modelPrefs.imageRatio !== "auto"
                    ? (deps.modelPrefs.imageRatio as GenerationParams["imageAspectRatio"])
                    : "1:1",
              }
            : {}),
        };
        const ids = await dispatchGenerationTx(db, {
          userId,
          conversationId: null, // Agent 任务不属于普通对话
          agentSessionId: sessionId,
          creationType: "image",
          provider: imageProviderForModel(params.model),
          params,
          count: 1,
        });
        recordIds.push(...ids);
      }
      return { recordIds };
    });
  }

  const imageSizeQualityFields = {
    imageSize: z
      .string()
      .optional()
      .describe("尺寸，如 1536x1024 或 auto；非法值回落默认"),
    imageQuality: z
      .string()
      .optional()
      .describe("质量：low/medium/high；两个 2.5 VIP 模型另有 xhigh/max，默认 high"),
  };

  const createImageTasksTool = tool(
    async ({ items }) => createImageTasks("create_image_tasks", items),
    {
      name: "create_image_tasks",
      description:
        "文生图：批量创建纯文字描述的图片生成任务（1-8 个），没有任何参考图参数。仅在用户已确认资产提示词后调用（会产生真实计费）。选择条件：纯文字从零创作、用户没有上传/引用图片素材或明确要求不基于任何图。只要需求涉及「基于/参考/编辑某张图」，一律改用 edit_image_tasks。返回任务 id 列表。",
      schema: z.object({
        items: z
          .array(
            z.object({
              prompt: z.string().min(1).describe("图片生成提示词"),
              ...imageSizeQualityFields,
            })
          )
          .min(1)
          .max(8),
      }),
    }
  );

  const editImageTasksTool = tool(
    async ({ items }) => createImageTasks("edit_image_tasks", items),
    {
      name: "edit_image_tasks",
      description:
        "图生图/改图：批量创建基于参考图的图片生成任务（1-8 个），每项必须带 referenceAssetKeys。仅在用户已确认资产提示词后调用（会产生真实计费）。选择条件：用户上传或引用了图片素材，且意图是改图/换背景/修复/保留主体再创作/参考它生成（「编辑图N」「基于图N」「参考这张图」等）。纯文字从零创作用 create_image_tasks。返回任务 id 列表。",
      schema: z.object({
        items: z
          .array(
            z.object({
              prompt: z.string().min(1).describe("图片生成提示词"),
              referenceAssetKeys: z
                .array(z.string())
                .min(1)
                .max(5)
                .describe(
                  "参考图片的 OSS key 列表（1-5 张，须属当前用户，key 来自附件编号映射或已有资产；5 张是当前 GPT Image 系列模型的限制，未来接入更多模型时以校验报错为准）"
                ),
              ...imageSizeQualityFields,
            })
          )
          .min(1)
          .max(8),
      }),
    }
  );

  const createVideoTasksTool = tool(
    async ({ items }) =>
      run("create_video_tasks", { items }, async () => {
        const recordIds: number[] = [];
        for (const item of items) {
          const prompt = item.prompt.trim();
          if (!prompt) throw new Error("prompt 不能为空");
          if (prompt.length > 20000) throw new Error("prompt 不能超过 20000 字符");
          const videoModel = deps.modelPrefs.videoModel;
          const isKling = videoModel.startsWith("kling/");
          const isPixVerse = videoModel.startsWith("pixverse/");
          const refKeys = item.referenceAssetKeys ?? [];
          // Kling 4.5 无全能参考：参考图按首帧（第 1 张）/尾帧（第 2 张）映射
          if (isKling && refKeys.length > 2) {
            throw new Error(
              `Kling 4.5 仅支持文生/首帧/首尾帧，参考图最多 2 张（当前 ${refKeys.length} 张），请精简后再创建`
            );
          }
          // PixVerse V7 为参考生视频：至少 1 张参考图、最多 30 张；其余模型上限 10 张
          if (isPixVerse && refKeys.length === 0) {
            throw new Error(
              "PixVerse V7 为参考生视频模型，至少需要 1 张参考图（referenceAssetKeys 不能为空）"
            );
          }
          const refImageLimit = isPixVerse ? 30 : 10;
          if (!isKling && refKeys.length > refImageLimit) {
            throw new Error(
              `${isPixVerse ? "PixVerse V7 " : ""}参考图最多 ${refImageLimit} 张（当前 ${refKeys.length} 张），请精简后再创建`
            );
          }
          // 参考资产逐个过归属校验（同 generations 路由 mediaIds 处理），转 MediaRef
          const media: MediaRef[] = refKeys.map((key, i) => {
            if (!isOwnAssetKey(key, userId)) {
              throw new Error(`非法的素材 key：${key}`);
            }
            return {
              type: isKling
                ? i === 0
                  ? ("first_frame" as const)
                  : ("last_frame" as const)
                : ("reference_image" as const),
              key,
            };
          });
          // 默认值链：item 指定 > 会话 prefs > 系统默认（16:9 / 720P；Kling 1080P / 5 秒）
          const ratioPool: readonly string[] = isPixVerse
            ? PIXVERSE_VIDEO_RATIOS
            : VIDEO_RATIOS;
          const ratio = ratioPool.includes(item.ratio ?? "")
            ? (item.ratio as GenerationParams["ratio"])
            : ratioPool.includes(deps.modelPrefs.videoRatio ?? "")
              ? (deps.modelPrefs.videoRatio as GenerationParams["ratio"])
              : "16:9";
          const resPool: readonly string[] = isPixVerse
            ? PIXVERSE_VIDEO_RESOLUTIONS
            : VIDEO_RESOLUTIONS;
          const rawResolution = resPool.includes(item.resolution ?? "")
            ? (item.resolution as GenerationParams["resolution"])
            : resPool.includes(deps.modelPrefs.videoResolution ?? "")
              ? (deps.modelPrefs.videoResolution as GenerationParams["resolution"])
              : undefined;
          const resolution: GenerationParams["resolution"] = isKling
            ? rawResolution === "480P" || rawResolution === "1080P"
              ? rawResolution
              : "1080P"
            : (rawResolution ?? "720P"); // 自动时视频默认 720P（Kling 不支持 720P，默认 1080P）
          // 时长容错：Wan3.0 为 2-30 秒，HappyWan 为 2-45 秒；非法回落智能时长
          // Kling 4.5（3-45）与 PixVerse V7（3-60）为整数秒且无智能时长，非法/未指定回落 5 秒
          const d = item.duration;
          const maxDuration =
            isKling || videoModel.startsWith("happywan") ? 45 : isPixVerse ? 60 : 30;
          const duration = isKling || isPixVerse
            ? d !== undefined && Number.isInteger(d) && d >= 3 && d <= maxDuration
              ? d
              : 5
            : d !== undefined &&
                Number.isInteger(d) &&
                ((d >= 2 && d <= maxDuration) || d === -1)
              ? d
              : -1;
          const params: GenerationParams = {
            mode: isKling
              ? media.length > 0
                ? "frames"
                : "text"
              : media.length > 0
                ? "reference"
                : "text",
            prompt,
            media,
            model: videoModel,
            resolution,
            ratio,
            duration,
            audio: isKling ? true : (item.audio ?? true),
            promptExtend: false,
            watermark: false,
          };
          const ids = await dispatchGenerationTx(db, {
            userId,
            conversationId: null,
            agentSessionId: sessionId,
            creationType: "video",
            provider: videoProviderForModel(params.model),
            params,
            count: 1,
          });
          recordIds.push(...ids);
        }
        return { recordIds };
      }),
    {
      name: "create_video_tasks",
      description:
        "批量创建视频生成任务（1-4 个）。仅在用户已确认视频计划后调用（会产生真实计费）。参考资产必须是当前用户的 OSS 图片 key。返回任务 id 列表。",
      schema: z.object({
        items: z
          .array(
            z.object({
              prompt: z.string().min(1).describe("视频生成提示词"),
              referenceAssetKeys: z
                .array(z.string())
                .max(30)
                .optional()
                .describe("参考图片的 OSS key 列表（须属当前用户；Kling 4.5 最多 2 张按顺序作首帧/尾帧、不传为文生；PixVerse V7 必传 1-30 张作参考图；其余模型最多 10 张）"),
              ratio: z.string().optional().describe("比例：16:9/9:16/1:1/4:3/3:4/21:9/adaptive（PixVerse 另支持 3:2/2:3）"),
              resolution: z.string().optional().describe("清晰度：480P/720P/1080P（Kling 4.5 仅 480P/1080P；PixVerse 另支持 2K）"),
              duration: z.number().optional().describe("时长秒数 2-30（HappyWan 为 2-45），或 -1 智能时长；Kling 4.5 仅 3-45 整数秒、PixVerse V7 仅 3-60 整数秒（均无智能时长）"),
              audio: z.boolean().optional().describe("是否含音轨，默认 true（Kling 4.5 固定有声）"),
            })
          )
          .min(1)
          .max(4),
      }),
    }
  );

  const getTaskStatusTool = tool(    async ({ recordIds }) =>
      run("get_task_status", { recordIds }, async () => {
        // 只查属于本 session 的任务（他人/其他会话的一律不可见）
        const ids = [...new Set(recordIds)];
        const placeholders = ids.map(() => "?").join(",");
        const [rows] = await db.query(
          `SELECT * FROM generation_records WHERE id IN (${placeholders}) AND agent_session_id = ?`,
          [...ids, sessionId]
        );
        const tasks = (rows as TaskRow[]).map(rowToTask).map((t) => ({
          id: Number(t.id),
          creationType: t.creationType,
          status: t.status,
          videoKey: t.videoPath,
          error: t.error,
        }));
        return { tasks };
      }),
    {
      name: "get_task_status",
      description: "查询本会话创建的生图/生视频任务状态（queued/running/succeeded/failed/submit_unknown）。",
      schema: z.object({
        recordIds: z.array(z.number().int().positive()).min(1).max(50),
      }),
    }
  );

  /* ---- 提案工具：LLM 的结构化产出经 function calling 落地（draft 存 session context，待用户确认） ---- */

  /** 存 draft 到会话 context（worker 收尾时据此推进 stage 并写 proposal 消息） */
  async function saveDraft(type: string, data: unknown): Promise<string> {
    await mergeSessionContext(db, sessionId, { draft: { type, data } });
    return "提案已生成并展示给用户，等待用户确认（确认前不要创建任何生成任务）";
  }

  const proposeScriptTool = tool(
    async ({ scenes }) =>
      run("propose_script", { scenes }, () => saveDraft("script", { scenes })),
    {
      name: "propose_script",
      description:
        "提交分镜剧本提案（收集需求阶段完成后调用）。剧本会展示给用户确认，确认后才进入资产提示词阶段。",
      schema: z.object({
        scenes: z
          .array(
            z.object({
              no: z.number().int().positive().describe("分镜序号"),
              title: z.string().min(1).describe("分镜标题"),
              description: z.string().min(1).describe("画面/剧情描述"),
            })
          )
          .min(1)
          .max(50),
      }),
    }
  );

  const proposeAssetPromptsTool = tool(
    async ({ items }) =>
      run("propose_asset_prompts", { items }, async () => {
        // 参考资产逐个过归属校验（同 create_image_tasks 的规则，提案与执行同口径）
        for (const item of items) {
          for (const key of item.referenceAssetKeys ?? []) {
            if (!isOwnAssetKey(key, userId)) {
              throw new Error(`非法的素材 key：${key}`);
            }
          }
        }
        return saveDraft("asset_prompts", { items });
      }),
    {
      name: "propose_asset_prompts",
      description:
        "提交资产提示词提案（剧本确认后调用）。每个资产一条生图提示词，展示给用户确认后才可创建生图任务。改图/图生图资产在 referenceAssetKeys 里带上参考图 key（确认后原样透传给 edit_image_tasks）；纯文字创作的资产不带（确认后走 create_image_tasks 文生图）。提案与执行保持一致：带参考图的条目不会按文生图执行。",
      schema: z.object({
        items: z
          .array(
            z.object({
              key: z.string().min(1).describe("资产编号，如 asset-1（后续选定/引用用）"),
              purpose: z.string().min(1).describe("用途说明，如「主图-角色正面」"),
              prompt: z.string().min(1).describe("图片生成提示词"),
              referenceAssetKeys: z
                .array(z.string())
                .max(5)
                .optional()
                .describe("参考图片的 OSS key 列表（须属当前用户，最多 5 张；改图/图生图必传）"),
              imageSize: z.string().optional().describe("尺寸，如 1536x1024 或 auto"),
            })
          )
          .min(1)
          .max(20),
      }),
    }
  );

  const proposeVideoPlanTool = tool(
    async ({ items }) =>
      run("propose_video_plan", { items }, async () => {
        // 参考资产逐个过归属校验（同 create_video_tasks 的规则）
        for (const item of items) {
          for (const key of item.referenceAssetKeys) {
            if (!isOwnAssetKey(key, userId)) {
              throw new Error(`非法的素材 key：${key}`);
            }
          }
        }
        return saveDraft("video_plan", { items });
      }),
    {
      name: "propose_video_plan",
      description:
        "提交视频计划提案（用户选定资产后调用）：每个分镜的提示词+参考资产+生成参数，展示给用户确认后才可创建视频任务。参考资产必须是当前用户的 OSS 图片 key。",
      schema: z.object({
        items: z
          .array(
            z.object({
              key: z.string().min(1).describe("分镜编号，如 scene-1"),
              prompt: z.string().min(1).describe("视频生成提示词"),
              referenceAssetKeys: z
                .array(z.string())
                .max(30)
                .describe("参考图片的 OSS key 列表（须属当前用户；Kling 4.5 最多 2 张作首帧/尾帧、纯文生镜头传空数组；PixVerse V7 必传 1-30 张）"),
              ratio: z.string().optional().describe("比例：16:9/9:16/1:1/4:3/3:4/21:9/adaptive（PixVerse 另支持 3:2/2:3）"),
              resolution: z.string().optional().describe("清晰度：480P/720P/1080P（Kling 4.5 仅 480P/1080P；PixVerse 另支持 2K）"),
              duration: z.number().optional().describe("时长秒数 2-30（HappyWan 为 2-45），或 -1 智能时长；Kling 4.5 仅 3-45 整数秒、PixVerse V7 仅 3-60 整数秒"),
              audio: z.boolean().optional().describe("是否含音轨，默认 true（Kling 4.5 固定有声）"),
            })
          )
          .min(1)
          .max(20),
      }),
    }
  );

  return [
    readAssetTool,
    listSkillsTool,
    readSkillTool,
    createImageTasksTool,
    editImageTasksTool,
    createVideoTasksTool,
    getTaskStatusTool,
    proposeScriptTool,
    proposeAssetPromptsTool,
    proposeVideoPlanTool,
  ];
}
