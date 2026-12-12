// 对话路由：GET/POST /api/conversations、PATCH/DELETE /api/conversations/:id，
// 移植自旧 src/app/api/conversations[/[id]]/route.ts。
// DELETE 差异：旧实现先调 queue.evictConversation 驱逐内存任务；调度迁至 worker 后
// API 不再持有队列——这里只删库 + OSS 产物；进行中的远端任务由 worker 的 poll/transfer
// 在处理前查库发现记录已删即放弃跟进（worker 侧实现）。删除前的 queued/running
// 检查（400 拒绝）不变，正常路径下不会留下孤儿任务。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  ConversationResponseSchema,
  ConversationsResponseSchema,
  CreateConversationBodySchema,
  ErrorResponseSchema,
  OkResponseSchema,
  PatchConversationBodySchema,
  type Conversation,
} from "@luminaflow/contracts";
import { resignAssetUrl } from "@luminaflow/server";
import type { AppDeps } from "../deps";

interface ConvRow {
  id: number;
  title: string;
  cover_url: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const IdParamsSchema = Type.Object({ id: Type.String() });

export function conversationRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { db, oss, signUrl } = deps;

  function rowToConversation(row: ConvRow): Conversation {
    return {
      id: row.id,
      title: row.title,
      coverUrl: resignAssetUrl(signUrl, row.cover_url), // OSS 封面去 query 存储，响应层重签
      createdAt: new Date(row.created_at).getTime(),
      updatedAt: new Date(row.updated_at).getTime(),
    };
  }

  /** 校验对话归属，返回行或 null */
  async function findOwnConversation(id: number, userId: number) {
    const [rows] = await db.query(
      "SELECT * FROM conversations WHERE id = ? AND user_id = ?",
      [id, userId]
    );
    return (rows as ConvRow[])[0] ?? null;
  }

  return async (app) => {
    /** GET /api/conversations — 当前用户的对话（updated_at 倒序） */
    app.get(
      "/api/conversations",
      {
        schema: {
          response: {
            200: ConversationsResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const [rows] = await db.query(
          "SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 100",
          [request.currentUser!.id]
        );
        return reply.send({
          conversations: (rows as ConvRow[]).map(rowToConversation),
        });
      }
    );

    /** POST /api/conversations — 新建对话，返回记录 */
    app.post(
      "/api/conversations",
      {
        schema: {
          body: CreateConversationBodySchema,
          response: {
            201: ConversationResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        let title = "新对话";
        if (request.body.title?.trim()) {
          title = request.body.title.trim().slice(0, 255);
        }
        const [r] = await db.query(
          "INSERT INTO conversations (user_id, title) VALUES (?, ?)",
          [request.currentUser!.id, title]
        );
        const id = (r as { insertId: number }).insertId;
        const [rows] = await db.query(
          "SELECT * FROM conversations WHERE id = ?",
          [id]
        );
        return reply
          .code(201)
          .send({ conversation: rowToConversation((rows as ConvRow[])[0]) });
      }
    );

    /** PATCH /api/conversations/:id — 改标题/封面 {title?, coverUrl?} */
    app.patch(
      "/api/conversations/:id",
      {
        schema: {
          params: IdParamsSchema,
          body: PatchConversationBodySchema,
          response: {
            200: ConversationResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的对话 id" });
        }
        if (!(await findOwnConversation(id, user.id))) {
          return reply.code(404).send({ error: "对话不存在" });
        }

        const sets: string[] = [];
        const args: unknown[] = [];
        if (typeof request.body.title === "string" && request.body.title.trim()) {
          sets.push("title = ?");
          args.push(request.body.title.trim().slice(0, 255));
        }
        if (typeof request.body.coverUrl === "string") {
          sets.push("cover_url = ?");
          args.push(request.body.coverUrl.slice(0, 512));
        }
        if (sets.length === 0) {
          return reply.code(400).send({ error: "没有需要更新的字段" });
        }
        args.push(id);
        await db.query(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`, args);
        const row = await findOwnConversation(id, user.id);
        return reply.send({ conversation: rowToConversation(row!) });
      }
    );

    /** DELETE /api/conversations/:id — 删除对话、级联删除生成记录，并清理产物 OSS 对象。
     *  对话内还有 queued/running 任务时拒绝删除（生成中禁止删除，与单任务删除同一规则）。
     *  旧实现的 queue.evictConversation（驱逐内存任务）不再存在：队列入库后由 worker 消费，
     *  进行中的远端任务由 worker 在处理前查库发现记录已删即放弃跟进。 */
    app.delete(
      "/api/conversations/:id",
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
          return reply.code(400).send({ error: "非法的对话 id" });
        }
        if (!(await findOwnConversation(id, user.id))) {
          return reply.code(404).send({ error: "对话不存在" });
        }

        // 有进行中任务：拒绝删除（级联删会把已计费任务连同记录一起抹掉）
        const [activeRows] = await db.query(
          "SELECT COUNT(*) AS n FROM generation_records WHERE conversation_id = ? AND status IN ('queued','running')",
          [id]
        );
        const active = Number((activeRows as { n: number }[])[0]?.n ?? 0);
        if (active > 0) {
          return reply.code(400).send({
            error: `对话内还有 ${active} 个任务在生成中，完成后才能删除`,
          });
        }

        // 先取该对话所有产物的 OSS key 并删除对象
        const [rows] = await db.query(
          "SELECT video_path, image_assets FROM generation_records WHERE conversation_id = ? AND video_path IS NOT NULL",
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
        // generation_records 有 ON DELETE CASCADE，随对话一并删除
        await db.query(
          "DELETE FROM conversations WHERE id = ? AND user_id = ?",
          [id, user.id]
        );
        return reply.send({ ok: true as const });
      }
    );
  };
}
