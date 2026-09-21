// 健康检查：GET /api/health（公开路径，探活用）。
// db ping + redis ping + outbox 待派发计数；任一依赖 down 时状态码 503（响应形状不变）。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { HealthResponseSchema } from "@luminaflow/contracts";
import type { AppDeps } from "../deps";

export function healthRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { db, redis } = deps;

  return async (app) => {
    app.get(
      "/api/health",
      {
        schema: {
          response: { 200: HealthResponseSchema, 503: HealthResponseSchema },
        },
      },
      async (request, reply) => {
        let dbUp = true;
        let outboxPending = 0;
        try {
          await db.query("SELECT 1");
          const [rows] = await db.query(
            "SELECT COUNT(*) AS n FROM outbox_events WHERE status = 'pending'"
          );
          outboxPending = Number((rows as { n: number }[])[0]?.n ?? 0);
        } catch (err) {
          dbUp = false;
          request.log.warn(err, "健康检查：db 不可用");
        }

        let redisUp = true;
        try {
          await redis.ping();
        } catch (err) {
          redisUp = false;
          request.log.warn(err, "健康检查：redis 不可用");
        }

        const ok = dbUp && redisUp;
        return reply.code(ok ? 200 : 503).send({
          ok,
          db: dbUp ? "up" : "down",
          redis: redisUp ? "up" : "down",
          outboxPending,
        });
      }
    );
  };
}
