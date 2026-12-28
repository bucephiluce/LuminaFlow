// Agent 会话路由：sessions CRUD / 发消息 / 结构化确认。
// 全部需登录（鉴权钩子罩住），归属校验走 getOwnAgentSession（非本人 404，文案对齐「对话不存在」）。
// 写路径（messages/confirm）不做 LLM 调用：只落 user 消息 + outbox agent.run 事件
// （postAgentMessageTx 事务），由 worker 消费后驱动会话；API 保持无状态快速响应。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  AgentConfirmBodySchema,
  AgentMessageAcceptedResponseSchema,
  AgentSessionDetailResponseSchema,
  AgentSessionResponseSchema,
  AgentSessionsResponseSchema,
  CreateAgentSessionBodySchema,
  ErrorResponseSchema,
  OkResponseSchema,
  PostAgentMessageBodySchema,
  RegenerateImageBodySchema,
  RegenerateImageResponseSchema,
  RegenerateVideoBodySchema,
  RegenerateVideoResponseSchema,
  type AgentConfirmBody,
  type AgentSession,
  type AgentStage,
  type GenerationParams,
} from "@luminaflow/contracts";
import {
  createAgentSession,
  createRedis,
  dispatchGenerationTx,
  getOwnAgentSession,
  getTaskById,
  imageProviderForModel,
  isAssetKey,
  isOwnAssetKey,
  isValidSkillSlug,
  listAgentMessages,
  listAgentSessions,
  listSessionTasks,
  postAgentMessageTx,
  readSkill,
  reopenSessionForVideoRegen,
  videoProviderForModel,
  type AgentSessionInternal,
} from "@luminaflow/server";
import type { AppDeps } from "../deps";

const IdParamsSchema = Type.Object({ id: Type.String() });

/**
 * 模型白名单：与 routes/generations.ts 的 MODELS/IMAGE_MODELS 一致
 * （provider 注册表不暴露模型清单，会话级偏好复用同一份白名单）。
 */
const VIDEO_MODELS = [
  "wan3.0-video",
  "wan3.0-video-prime",
  "happywan",
  "happywan-prime",
  "kling/kling-v4.5-preview-video-generation",
  "pixverse/pixverse-v7-r2v",
];
const IMAGE_MODELS = [
  "gpt-image-2-vip",
  "gpt-image-2.5-web",
  "gpt-image-2.5-flare-vip",
  "gpt-image-2.5-sunburst-vip",
  "gpt-image-2.6-web",
  "gpt-image-2.6-flare-vip",
  "gpt-image-2.6-sunburst-vip",
  "gemini-nano-banana-3",
];

/** 确认动作 → 要求的当前 stage（不匹配 400） */
const CONFIRM_STAGE: Record<AgentConfirmBody["action"], AgentStage> = {
  confirm_script: "script_review",
  confirm_asset_prompts: "asset_prompts_review",
  select_assets: "asset_select",
  confirm_video: "video_review",
  finish_with_images: "asset_select", // 只要图片到此交付（与选资产同阶段）
};

/** 各确认动作的默认用户消息文案（note 为空时用） */
const CONFIRM_DEFAULT_TEXT: Record<AgentConfirmBody["action"], string> = {
  confirm_script: "确认剧本",
  confirm_asset_prompts: "确认资产提示词",
  select_assets: "确认选定资产",
  confirm_video: "确认视频计划",
  finish_with_images: "只要图片，到此交付",
};

/** 内部视图 → API 视图（剥离 context/summary/summaryUpTo/userId） */
function toApiSession(s: AgentSessionInternal): AgentSession {
  return {
    id: s.id,
    title: s.title,
    skillSlug: s.skillSlug,
    stage: s.stage,
    status: s.status,
    running: s.running,
    modelPrefs: s.modelPrefs,
    error: s.error,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function agentRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { db, oss, signUrl } = deps;

  return async (app) => {
    /** POST /api/agent/sessions — 新建 Agent 会话（可选绑定 skill 与模型偏好） */
    app.post(
      "/api/agent/sessions",
      {
        schema: {
          body: CreateAgentSessionBodySchema,
          response: {
            201: AgentSessionResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const { skillSlug, modelPrefs } = request.body;

        // skill 存在性校验（slug 非法/文件缺失/坏 frontmatter 统一按「技能不存在」处理）
        if (skillSlug) {
          if (!isValidSkillSlug(skillSlug)) {
            return reply.code(400).send({ error: "技能不存在" });
          }
          const skill = await readSkill(oss, skillSlug).catch(() => null);
          if (!skill) {
            return reply.code(400).send({ error: "技能不存在" });
          }
        }

        // 模型偏好白名单（非空才校验；空=自动走系统默认）
        if (
          modelPrefs?.imageModel &&
          !IMAGE_MODELS.includes(modelPrefs.imageModel)
        ) {
          return reply.code(400).send({ error: "非法的图片模型" });
        }
        if (
          modelPrefs?.videoModel &&
          !VIDEO_MODELS.includes(modelPrefs.videoModel)
        ) {
          return reply.code(400).send({ error: "非法的视频模型" });
        }

        const session = await createAgentSession(db, {
          userId: user.id,
          skillSlug: skillSlug ?? null,
          modelPrefs: modelPrefs ?? null,
        });
        return reply.code(201).send({ session: toApiSession(session) });
      }
    );

    /** GET /api/agent/sessions — 当前用户的会话列表（updated_at 倒序） */
    app.get(
      "/api/agent/sessions",
      {
        schema: {
          response: {
            200: AgentSessionsResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const sessions = await listAgentSessions(db, request.currentUser!.id);
        return reply.send({ sessions });
      }
    );

    /** GET /api/agent/sessions/:id — 会话 + 消息 + 本会话生成任务（产物 URL 响应层现签） */
    app.get(
      "/api/agent/sessions/:id",
      {
        schema: {
          params: IdParamsSchema,
          response: {
            200: AgentSessionDetailResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的会话 id" });
        }
        const session = await getOwnAgentSession(db, id, user.id);
        if (!session) {
          return reply.code(404).send({ error: "会话不存在" });
        }
        const [messages, tasks] = await Promise.all([
          listAgentMessages(db, id),
          listSessionTasks(db, id),
        ]);
        // videoPath 存 OSS key，响应层现签 6 小时签名 URL（同 generations.ts GET；signUrl 缓存保稳定，坑 3）
        for (const t of tasks) {
          if (t.videoPath && isAssetKey(t.videoPath)) {
            t.videoKey = t.videoPath;
            t.videoPath = signUrl(t.videoPath, 21600);
          }
          if (t.imagePaths?.length) {
            const keys = t.imagePaths.filter(isAssetKey);
            t.imageKeys = keys;
            t.imagePaths = keys.map((key) => signUrl(key, 21600));
          }
        }
        return reply.send({
          session: toApiSession(session),
          messages: messages.map((m) => ({
            id: m.id,
            sessionId: m.sessionId,
            role: m.role,
            kind: m.kind,
            content: m.content,
            ...(m.payload !== null && m.payload !== undefined
              ? { payload: m.payload }
              : {}),
            status: m.status,
            createdAt: m.createdAt,
          })),
          tasks,
        });
      }
    );

    /** POST /api/agent/sessions/:id/messages — 用户发言：落消息 + 派发 agent.run（事务） */
    app.post(
      "/api/agent/sessions/:id/messages",
      {
        schema: {
          params: IdParamsSchema,
          body: PostAgentMessageBodySchema,
          response: {
            201: AgentMessageAcceptedResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的会话 id" });
        }
        const session = await getOwnAgentSession(db, id, user.id);
        if (!session) {
          return reply.code(404).send({ error: "会话不存在" });
        }
        // 只有 active 会话可继续对话（挂起/已交付的会话留档，重启 = 新建会话）
        if (session.status === "failed") {
          return reply.code(400).send({ error: "会话已挂起，请新建会话" });
        }
        if (session.status !== "active") {
          return reply.code(400).send({ error: "会话已交付完成，请新建会话" });
        }

        const content = request.body.content.trim();
        if (!content) {
          return reply.code(400).send({ error: "消息内容不能为空" });
        }
        if (content.length > 20000) {
          return reply.code(400).send({ error: "消息内容不能超过 20000 字符" });
        }
        // 附件（OSS 图片：{label 引用编号, key}）逐个过归属校验
        const attachments = request.body.attachments ?? [];
        for (const a of attachments) {
          if (!isOwnAssetKey(a.key, user.id)) {
            return reply
              .code(400)
              .send({ error: `非法的附件 key：${String(a.key)}` });
          }
        }

        // 偏好/技能热更新：携带即同步进会话（同事务），下一轮 run 的上下文即生效
        const { modelPrefs, skillSlug, clearSkill } = request.body;
        if (modelPrefs) {
          if (
            modelPrefs.imageModel &&
            !IMAGE_MODELS.includes(modelPrefs.imageModel)
          ) {
            return reply.code(400).send({ error: "非法的图片模型" });
          }
          if (
            modelPrefs.videoModel &&
            !VIDEO_MODELS.includes(modelPrefs.videoModel)
          ) {
            return reply.code(400).send({ error: "非法的视频模型" });
          }
        }
        if (skillSlug !== undefined) {
          if (!isValidSkillSlug(skillSlug)) {
            return reply.code(400).send({ error: "技能不存在" });
          }
          const skill = await readSkill(oss, skillSlug).catch(() => null);
          if (!skill) {
            return reply.code(400).send({ error: "技能不存在" });
          }
        }
        if (clearSkill && skillSlug !== undefined) {
          return reply
            .code(400)
            .send({ error: "skillSlug 与 clearSkill 不能同时携带" });
        }
        // 仅值变化才写库（防写放大）：浅比较 model_prefs（JSON 字段序一致由写入方保证）
        const sync: {
          modelPrefs?: typeof modelPrefs | null;
          skillSlug?: string | null;
        } = {};
        if (modelPrefs !== undefined) {
          const cur = JSON.stringify(session.modelPrefs ?? null);
          const next = JSON.stringify(modelPrefs ?? null);
          if (cur !== next) sync.modelPrefs = modelPrefs;
        }
        if (clearSkill) {
          if (session.skillSlug !== null) sync.skillSlug = null;
        } else if (skillSlug !== undefined && skillSlug !== session.skillSlug) {
          sync.skillSlug = skillSlug;
        }

        const messageId = await postAgentMessageTx(db, {
          sessionId: id,
          content,
          setTitle: true, // 首条 user 消息自动命名会话（前 10 字）；confirm 不命名
          ...(attachments.length > 0 ? { payload: { attachments } } : {}),
          ...(Object.keys(sync).length > 0 ? { sync } : {}),
        });
        return reply.code(201).send({ messageId });
      }
    );

    /** POST /api/agent/sessions/:id/confirm — 结构化确认动作（剧本/资产提示词/选资产/视频计划） */
    app.post(
      "/api/agent/sessions/:id/confirm",
      {
        schema: {
          params: IdParamsSchema,
          body: AgentConfirmBodySchema,
          response: {
            201: AgentMessageAcceptedResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的会话 id" });
        }
        const session = await getOwnAgentSession(db, id, user.id);
        if (!session) {
          return reply.code(404).send({ error: "会话不存在" });
        }
        if (session.status === "failed") {
          return reply.code(400).send({ error: "会话已挂起，请新建会话" });
        }
        if (session.status !== "active") {
          return reply.code(400).send({ error: "会话已交付完成，请新建会话" });
        }

        // 动作与当前 stage 必须对应（防前端乱序/重复提交打乱状态机）
        const { action, selectedAssetKeys, note } = request.body;
        if (CONFIRM_STAGE[action] !== session.stage) {
          return reply.code(400).send({ error: "当前阶段不支持该操作" });
        }
        // 选资产动作：keys 必填且逐个过归属校验（写进消息 payload，worker 据此落定选定资产）
        if (action === "select_assets") {
          if (!selectedAssetKeys || selectedAssetKeys.length === 0) {
            return reply.code(400).send({ error: "请选择要用于视频生成的资产" });
          }
          for (const key of selectedAssetKeys) {
            if (!isOwnAssetKey(key, user.id)) {
              return reply
                .code(400)
                .send({ error: `非法的资产 key：${String(key)}` });
            }
          }
        }

        const trimmedNote = note?.trim();
        const messageId = await postAgentMessageTx(db, {
          sessionId: id,
          content: trimmedNote || CONFIRM_DEFAULT_TEXT[action],
          payload: {
            action,
            ...(selectedAssetKeys ? { selectedAssetKeys } : {}),
            ...(trimmedNote ? { note: trimmedNote } : {}),
          },
        });
        return reply.code(201).send({ messageId });
      }
    );

    /**
     * POST /api/agent/sessions/:id/regenerate-image — 选资产环节「不满意重新生成」。
     * 确定性直达（不经 LLM 轮，省 token 且行为可预期）：沿用原任务的模型/尺寸/质量/参考图，
     * 只换提示词，在同会话创建新图片任务；worker 终态钩子投 agent.progress，
     * asset_select 阶段的 progress 会落 task_status 消息（Agent 后续轮次上下文可见，不错位）。
     */
    app.post(
      "/api/agent/sessions/:id/regenerate-image",
      {
        schema: {
          params: IdParamsSchema,
          body: RegenerateImageBodySchema,
          response: {
            201: RegenerateImageResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的会话 id" });
        }
        const session = await getOwnAgentSession(db, id, user.id);
        if (!session) {
          return reply.code(404).send({ error: "会话不存在" });
        }
        // 仅选资产环节开放再生（其他阶段任务的调整走对话让 Agent 处理）
        if (session.status !== "active" || session.stage !== "asset_select") {
          return reply
            .code(400)
            .send({ error: "仅选定资产环节可以重新生成图片" });
        }
        const prompt = request.body.prompt.trim();
        if (!prompt) {
          return reply.code(400).send({ error: "提示词不能为空" });
        }
        if (prompt.length > 20000) {
          return reply.code(400).send({ error: "提示词不能超过 20000 字符" });
        }
        const recordId = Number(request.body.recordId);
        if (!Number.isInteger(recordId) || recordId <= 0) {
          return reply.code(400).send({ error: "非法的任务 id" });
        }
        const origin = await getTaskById(db, recordId);
        if (!origin || origin.agentSessionId !== id || origin.userId !== user.id) {
          return reply.code(404).send({ error: "任务不存在" });
        }
        if (origin.creationType !== "image") {
          return reply.code(400).send({ error: "只能重新生成图片任务" });
        }
        // 仅终态任务可作再生底本（进行中的任务提示词未定论，避免与在途生成混淆）
        if (
          origin.status !== "succeeded" &&
          origin.status !== "failed" &&
          origin.status !== "submit_unknown"
        ) {
          return reply
            .code(400)
            .send({ error: "任务还在生成中，完成后再重新生成" });
        }
        // 参数沿用原任务（模型/尺寸/质量/参考图/seed），只换提示词
        const params: GenerationParams = {
          ...origin.params,
          prompt,
          media: origin.params.media.map((m) => ({ ...m })),
        };
        const recordIds = await dispatchGenerationTx(db, {
          userId: user.id,
          conversationId: null,
          agentSessionId: id,
          creationType: "image",
          provider: imageProviderForModel(params.model),
          params,
          count: 1,
        });
        return reply.code(201).send({ recordId: recordIds[0] });
      }
    );

    /**
     * POST /api/agent/sessions/:id/regenerate-video — 交付成果区「不满意重新生成」（视频）。
     * 确定性直达（不经 LLM 轮）：沿用原任务的模型/时长/比例/清晰度/参考图/seed，只换提示词。
     * 与图片再生的关键差异：会话此时通常 done/delivered——提交后 reopen 为 active + video_generating，
     * 新任务终态后 agent.progress 按既有 video_generating → delivered 路径重新交付（markDone + 消息）。
     */
    app.post(
      "/api/agent/sessions/:id/regenerate-video",
      {
        schema: {
          params: IdParamsSchema,
          body: RegenerateVideoBodySchema,
          response: {
            201: RegenerateVideoResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的会话 id" });
        }
        const session = await getOwnAgentSession(db, id, user.id);
        if (!session) {
          return reply.code(404).send({ error: "会话不存在" });
        }
        // 仅交付阶段开放视频再生（其他阶段的视频调整走对话让 Agent 处理）；
        // failed 会话走「重试任务恢复」既有路径，不在此重开
        if (session.stage !== "delivered" || session.status === "failed") {
          return reply
            .code(400)
            .send({ error: "仅交付完成后可以重新生成视频" });
        }
        const prompt = request.body.prompt.trim();
        if (!prompt) {
          return reply.code(400).send({ error: "提示词不能为空" });
        }
        if (prompt.length > 20000) {
          return reply.code(400).send({ error: "提示词不能超过 20000 字符" });
        }
        const recordId = Number(request.body.recordId);
        if (!Number.isInteger(recordId) || recordId <= 0) {
          return reply.code(400).send({ error: "非法的任务 id" });
        }
        const origin = await getTaskById(db, recordId);
        if (!origin || origin.agentSessionId !== id || origin.userId !== user.id) {
          return reply.code(404).send({ error: "任务不存在" });
        }
        if (origin.creationType !== "video") {
          return reply.code(400).send({ error: "只能重新生成视频任务" });
        }
        if (
          origin.status !== "succeeded" &&
          origin.status !== "failed" &&
          origin.status !== "submit_unknown"
        ) {
          return reply
            .code(400)
            .send({ error: "任务还在生成中，完成后再重新生成" });
        }
        // 参数沿用原任务（模型/参考图/seed 等），只换提示词；
        // 时长/比例/清晰度按 generations 路由口径兜底校验（数据来自本库，正常必合法）
        const p = origin.params;
        const isKling = p.model.startsWith("kling/");
        const isPixVerse = p.model.startsWith("pixverse/");
        const duration = p.duration;
        const maxDuration = isKling || p.model.startsWith("happywan") ? 45 : isPixVerse ? 60 : 30;
        const durationValid = isKling || isPixVerse
          ? Number.isInteger(duration) && duration >= 3 && duration <= maxDuration
          : Number.isInteger(duration) &&
            duration !== 0 &&
            duration >= -1 &&
            duration <= maxDuration &&
            duration !== 1;
        if (!durationValid) {
          return reply
            .code(400)
            .send({ error: "原任务的时长参数非法，无法沿用再生" });
        }
        const RATIOS = ["adaptive", "16:9", "21:9", "9:16", "1:1", "4:3", "3:4"];
        const PIXVERSE_RATIOS = [...RATIOS, "3:2", "2:3"];
        const RESOLUTIONS = ["480P", "720P", "1080P"];
        const PIXVERSE_RESOLUTIONS = ["480P", "720P", "1080P", "2K"];
        const params: GenerationParams = {
          ...p,
          prompt,
          media: p.media.map((m) => ({ ...m })),
          ratio: (isPixVerse ? PIXVERSE_RATIOS : RATIOS).includes(p.ratio)
            ? p.ratio
            : isKling || isPixVerse
              ? "16:9"
              : "adaptive",
          resolution: isKling
            ? p.resolution === "480P" || p.resolution === "1080P"
              ? p.resolution
              : "1080P"
            : isPixVerse
              ? PIXVERSE_RESOLUTIONS.includes(p.resolution)
                ? p.resolution
                : "720P"
              : RESOLUTIONS.includes(p.resolution)
                ? p.resolution
                : "720P",
          audio: isKling ? true : p.audio,
        };
        const recordIds = await dispatchGenerationTx(db, {
          userId: user.id,
          conversationId: null,
          agentSessionId: id,
          creationType: "video",
          provider: videoProviderForModel(params.model),
          params,
          count: 1,
        });
        // done/delivered → active + video_generating（条件 UPDATE，stage 已变则任务已建但会话不重开——
        // 极端竞态，任务仍可在历史里跟进）
        await reopenSessionForVideoRegen(db, id);
        return reply.code(201).send({ recordId: recordIds[0] });
      }
    );

    /**
     * DELETE /api/agent/sessions/:id — 删除会话：agent_messages/agent_tool_calls 经 FK 级联删除，
     * 关联的 generation_records 终态任务一并删除并清理其 OSS 产物（写法对齐 conversations.ts DELETE）。
     * 会话内有 queued/running（生成中）或 submit_unknown（计费状态未知）任务时 400 拒绝——
     * 已计费或计费未知的任务不允许被抹掉（submit_unknown 请先人工重试或在生成历史里单独删除）。
     */
    app.delete(
      "/api/agent/sessions/:id",
      {
        schema: {
          params: IdParamsSchema,
          response: {
            200: OkResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的会话 id" });
        }
        if (!(await getOwnAgentSession(db, id, user.id))) {
          return reply.code(404).send({ error: "会话不存在" });
        }

        // 进行中（queued/running）与结果未知（submit_unknown）的任务都拒绝删除
        const [activeRows] = await db.query(
          "SELECT COUNT(*) AS n FROM generation_records WHERE agent_session_id = ? AND status IN ('queued','running','submit_unknown')",
          [id]
        );
        const active = Number((activeRows as { n: number }[])[0]?.n ?? 0);
        if (active > 0) {
          return reply.code(400).send({
            error: `会话内还有 ${active} 个任务在生成中或结果未知，处理完成后才能删除`,
          });
        }

        // 先清理终态任务的 OSS 产物对象，再删记录与会话（级联删消息/工具留痕）
        const [rows] = await db.query(
          "SELECT video_path, image_assets FROM generation_records WHERE agent_session_id = ? AND video_path IS NOT NULL",
          [id]
        );
        for (const row of rows as { video_path: string; image_assets?: string | string[] | null }[]) {
          const extra = row.image_assets
            ? typeof row.image_assets === "string"
              ? (JSON.parse(row.image_assets) as string[])
              : row.image_assets
            : [];
          for (const key of new Set([row.video_path, ...extra])) {
            if (key.startsWith("assets/")) await oss.delete(key).catch(() => {});
          }
        }
        await db.query(
          "DELETE FROM generation_records WHERE agent_session_id = ?",
          [id]
        );
        await db.query(
          "DELETE FROM agent_sessions WHERE id = ? AND user_id = ?",
          [id, user.id]
        );
        return reply.send({ ok: true as const });
      }
    );

    /**
     * GET /api/agent/sessions/:id/stream — Agent 回复流式输出（SSE）。
     * worker 把 LLM 文本增量发布到 Redis 频道 agent:stream:<id>，本端点订阅转发。
     * 仅增强通道：最终内容以 DB 落库为准（轮询兜底）；订阅失败/Redis 不可用时
     * 返回 error 事件并关闭，前端静默降级轮询。
     */
    app.get(
      "/api/agent/sessions/:id/stream",
      {
        schema: {
          params: IdParamsSchema,
          response: { "4xx": ErrorResponseSchema, "5xx": ErrorResponseSchema },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的会话 id" });
        }
        const session = await getOwnAgentSession(db, id, user.id);
        if (!session) {
          return reply.code(404).send({ error: "会话不存在" });
        }

        // hijack 后完全接管 raw socket（SSE 不走 Fastify 序列化）
        reply.hijack();
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          // no-transform：禁止 Next rewrites 代理对 SSE 做 gzip（实测代理 gzip 缓冲
          // 会攒住小 chunk 不吐，浏览器 fetch/EventSource 读不到中间增量）
          "cache-control": "no-store, no-transform",
          connection: "keep-alive",
          // 经 Next rewrites 代理时禁用缓冲（流式实时性的关键）
          "x-accel-buffering": "no",
        });
        reply.raw.write("retry: 3000\n\n");

        // 订阅连接必须独立（ioredis subscriber 模式下不能跑其他命令；
        // 与登录限流共用的 redis 连接不能拿来订阅）
        const sub = deps.createRedisSubscriber
          ? deps.createRedisSubscriber()
          : createRedis(deps.config);
        const channel = `${deps.config.redis.keyPrefix}:agent:stream:${id}`;
        const heartbeat = setInterval(() => {
          reply.raw.write(": ping\n\n");
        }, 15000);
        const cleanup = () => {
          clearInterval(heartbeat);
          sub.removeAllListeners();
          sub.disconnect();
        };
        request.raw.on("close", cleanup);

        sub.subscribe(channel, (err) => {
          if (err) {
            request.log.warn({ err }, "[agent-stream] Redis 订阅失败，降级轮询");
            reply.raw.write(`event: error\ndata: {"reason":"subscribe_failed"}\n\n`);
            reply.raw.end();
            cleanup();
            return;
          }
          // 订阅就绪后再发一条注释，避免前端误判连接失败
          reply.raw.write(": subscribed\n\n");
        });
        sub.on("message", (_ch: string, message: string) => {
          reply.raw.write(`data: ${message}\n\n`);
        });
        sub.on("error", (err: unknown) => {
          request.log.warn({ err }, "[agent-stream] Redis 订阅连接错误");
          reply.raw.end();
          cleanup();
        });
        return reply;
      }
    );
  };
}
