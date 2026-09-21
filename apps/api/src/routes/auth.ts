// 认证路由：login/logout/me/register，移植自旧 src/app/api/auth/*/route.ts。
// 差异：登录限流由进程内 Map 迁为 createLoginRateLimiter(redis)（共享存储，多实例生效）；
// Redis 不可用时限流器抛错 → 503（fail-closed：宁可登录暂不可用，也不放开暴力破解防护）。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import {
  ErrorResponseSchema,
  LoginBodySchema,
  LoginResponseSchema,
  MeResponseSchema,
  OkResponseSchema,
  RegisterBodySchema,
  RegisterResponseSchema,
} from "@luminaflow/contracts";
import {
  hashPassword,
  SESSION_COOKIE,
  signSession,
  verifyPassword,
} from "@luminaflow/server";
import type { AppDeps } from "../deps";

/** 与旧实现一致：x-forwarded-for 首段（无则 unknown） */
function clientIp(headers: Record<string, unknown>): string {
  const xff = headers["x-forwarded-for"];
  return typeof xff === "string"
    ? (xff.split(",")[0]?.trim() ?? "unknown")
    : "unknown";
}

export function authRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { config, db, redis, loginLimiter } = deps;
  // 与 packages/server/src/rateLimit.ts 的 keyOf 保持一致（查锁定剩余 TTL 用）
  const limiterKey = (ip: string, username: string) =>
    `${config.redis.keyPrefix}:login:${ip}:${username}`;

  return async (app) => {
    /** POST /api/auth/login — {username, password}，成功种 httpOnly 会话 cookie */
    app.post(
      "/api/auth/login",
      {
        schema: {
          body: LoginBodySchema,
          response: {
            200: LoginResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const username = request.body.username.trim();
        const password = request.body.password;
        if (!username || !password) {
          return reply.code(400).send({ error: "请输入用户名和密码" });
        }

        // 限流检查：锁定期内（无论密码对错）一律拒绝。
        // 限流器依赖 Redis：调用抛错即 Redis 不可用，fail-closed 返回 503
        try {
          if (await loginLimiter.isLocked(clientIp(request.headers), username)) {
            // 锁剩余 TTL 换算分钟（同旧文案）；TTL 查询失败兜底 15 分钟
            let minutes = 15;
            try {
              const ttl = await redis.ttl(
                limiterKey(clientIp(request.headers), username)
              );
              if (ttl > 0) minutes = Math.max(1, Math.ceil(ttl / 60));
            } catch {
              /* 兜底文案即可 */
            }
            return reply.code(429).send({
              error: `失败次数过多，已锁定，请 ${minutes} 分钟后再试`,
            });
          }
        } catch (err) {
          request.log.error(err, "登录限流检查失败（Redis 不可用）");
          return reply
            .code(503)
            .send({ error: "服务暂时不可用，请稍后重试" });
        }

        const [rows] = await db.query(
          "SELECT id, username, nickname, password_hash FROM users WHERE username = ?",
          [username]
        );
        const user = (
          rows as { id: number; username: string; password_hash: string | null }[]
        )[0];
        if (
          !user ||
          !user.password_hash ||
          !verifyPassword(password, user.password_hash)
        ) {
          // 失败计数（文案不区分用户不存在/密码错）；Redis 不可用同样 fail-closed
          try {
            await loginLimiter.recordFailure(
              clientIp(request.headers),
              username
            );
          } catch (err) {
            request.log.error(err, "登录失败计数写入失败（Redis 不可用）");
            return reply
              .code(503)
              .send({ error: "服务暂时不可用，请稍后重试" });
          }
          return reply.code(401).send({ error: "用户名或密码错误" });
        }

        // 登录成功清除失败记录
        try {
          await loginLimiter.clear(clientIp(request.headers), username);
        } catch (err) {
          request.log.error(err, "登录限流记录清除失败（Redis 不可用）");
          return reply
            .code(503)
            .send({ error: "服务暂时不可用，请稍后重试" });
        }

        void reply.setCookie(
          SESSION_COOKIE.name,
          signSession(config.sessionSecret, user.id),
          {
            httpOnly: true,
            sameSite: "lax",
            secure: config.nodeEnv === "production", // 生产仅 https 下发
            maxAge: SESSION_COOKIE.maxAge,
            path: "/",
          }
        );
        return reply.send({ user: { id: user.id, username: user.username } });
      }
    );

    /** POST /api/auth/logout — 清除会话 cookie（公开路径：无论会话是否有效都成功，同旧实现） */
    app.post(
      "/api/auth/logout",
      { schema: { response: { 200: OkResponseSchema } } },
      async (_request, reply) => {
        void reply.clearCookie(SESSION_COOKIE.name, { path: "/" });
        return reply.send({ ok: true as const });
      }
    );

    /** GET /api/auth/me — 当前登录用户（鉴权钩子已保证 currentUser 非空） */
    app.get(
      "/api/auth/me",
      {
        schema: {
          response: { 200: MeResponseSchema, "5xx": ErrorResponseSchema },
        },
      },
      async (request, reply) => {
        return reply.send({ user: request.currentUser! });
      }
    );

    /**
     * POST /api/auth/register — {username, password, nickname?}
     * 预留接口（UI 不暴露入口）：创建用户并返回 id。
     * 默认关闭（OPEN_REGISTER=false），防无防护批量刷库。
     */
    app.post(
      "/api/auth/register",
      {
        schema: {
          body: RegisterBodySchema,
          response: {
            201: RegisterResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        if (!config.openRegister) {
          return reply.code(404).send({ error: "不存在" });
        }
        const username = request.body.username.trim();
        const password = request.body.password;
        const nickname = request.body.nickname?.trim() ?? "";

        if (!/^\w{2,32}$/.test(username)) {
          return reply
            .code(400)
            .send({ error: "用户名需为 2-32 位字母/数字/下划线" });
        }
        if (password.length < 6 || password.length > 64) {
          return reply.code(400).send({ error: "密码需为 6-64 位" });
        }

        const [exist] = await db.query(
          "SELECT id FROM users WHERE username = ?",
          [username]
        );
        if ((exist as unknown[]).length > 0) {
          return reply.code(409).send({ error: "用户名已被占用" });
        }

        const [r] = await db.query(
          "INSERT INTO users (username, password_hash, nickname) VALUES (?, ?, ?)",
          [username, hashPassword(password), nickname]
        );
        const userId = (r as { insertId: number }).insertId;

        // 顺手为新用户建一个「默认创作」对话，与迁移脚本行为一致
        await db.query(
          "INSERT INTO conversations (user_id, title) VALUES (?, ?)",
          [userId, "默认创作"]
        );

        return reply.code(201).send({ id: userId, username });
      }
    );
  };
}
