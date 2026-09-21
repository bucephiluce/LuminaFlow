// Fastify 应用工厂：可注入 deps（main.ts 组装真实依赖，测试注入内存 fake）。
// 鉴权/Origin 防护钩子直接挂根实例（见 plugins/auth.ts 注释），路由按域拆分注册。

import { randomUUID } from "node:crypto";
import Fastify, { type FastifyError } from "fastify";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { RULES } from "@luminaflow/server";
import type { AppDeps } from "./deps";
import { registerAuthHooks } from "./plugins/auth";
import { authRoutes } from "./routes/auth";
import { conversationRoutes } from "./routes/conversations";
import { generationRoutes } from "./routes/generations";
import { uploadRoutes } from "./routes/uploads";
import { assetRoutes } from "./routes/assets";
import { healthRoutes } from "./routes/health";
import { workflowRoutes } from "./routes/workflows";
import { agentRoutes } from "./routes/agent";
import { skillRoutes } from "./routes/skills";

/** 上传大小上限取 RULES 各类型的最大值（当前 100MB），仅作用于 multipart 中转回退路由 */
const MULTIPART_MAX_BYTES =
  Math.max(...Object.values(RULES).map((r) => r.maxMB)) * 1024 * 1024;

export async function buildApp(deps: AppDeps) {
  const app = Fastify({
    loggerInstance: deps.logger,
    // 请求 id：沿用上游 x-request-id，否则随机生成
    genReqId: (req) => {
      const h = req.headers["x-request-id"];
      return typeof h === "string" && h ? h : randomUUID();
    },
    // JSON body 上限 1MB（对齐旧 Next 默认约 1MB）；multipart 由 @fastify/multipart 单独限制
    bodyLimit: 1024 * 1024,
  }).withTypeProvider<TypeBoxTypeProvider>();

  await app.register(cookie);
  await app.register(formbody); // download-zip 兼容 form-urlencoded 表单提交
  await app.register(multipart, {
    // fileSize 上限按素材最大值（uploads 回退路由）；files 放宽到 20 供 skill 多文件上传
    //（@fastify/multipart 经 fastify-plugin 包装，重复注册会去重，limits 只能全局一份；
    //  skill 路由内另自限 1MB/文件）
    limits: { fileSize: MULTIPART_MAX_BYTES, files: 20 },
  });

  // JSON 解析：空 body 容忍为 {}（对齐旧 Next 行为——无负载 POST 如 retry/logout 不报 400）；
  // 非法 JSON 仍抛 FST_ERR_CTP_INVALID_JSON_BODY，由 errorHandler 翻成「请求体必须是 JSON」
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => {
      if (body === "") return done(null, {});
      try {
        done(null, JSON.parse(body as string));
      } catch {
        const err = new Error("请求体必须是 JSON") as Error & {
          statusCode: number;
          code: string;
        };
        err.statusCode = 400;
        err.code = "FST_ERR_CTP_INVALID_JSON_BODY";
        done(err);
      }
    }
  );

  // 每个请求回带 x-request-id（排障串联日志用）
  app.addHook("onSend", async (request, reply) => {
    void reply.header("x-request-id", request.id);
  });

  // 统一错误脱敏：业务校验错误（statusCode<500）返回原文案；
  // 500 级记日志原文，响应只给通用文案，不把 OSS/MySQL/Redis 内部错误透给前端
  app.setErrorHandler((err: FastifyError, request, reply) => {
    const status = err.statusCode ?? 500;
    if (status < 500) {
      // Fastify 框架级 4xx 统一翻成中文文案（JSON 解析失败 / Schema 校验失败），
      // 业务代码主动抛出的 4xx 保留原文案（与旧实现一致）
      if (
        err.code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
        err.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
      ) {
        return reply.code(400).send({ error: "请求体必须是 JSON" });
      }
      if (err.validation) {
        return reply.code(400).send({ error: "请求参数不合法" });
      }
      return reply.code(status).send({ error: err.message });
    }
    request.log.error(err);
    return reply.code(500).send({ error: "操作失败，请稍后重试" });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: "接口不存在" });
  });

  // Origin 防护 + 会话解析（挂根实例，罩住全部路由）。
  // 类型上 withTypeProvider 后的实例与默认 FastifyInstance 泛型不兼容，运行时完全等价，收窄断言
  registerAuthHooks(app as unknown as Parameters<typeof registerAuthHooks>[0], deps);

  await app.register(authRoutes(deps));
  await app.register(conversationRoutes(deps));
  await app.register(generationRoutes(deps));
  await app.register(uploadRoutes(deps));
  await app.register(assetRoutes(deps));
  await app.register(healthRoutes(deps));
  await app.register(workflowRoutes(deps));
  await app.register(agentRoutes(deps));
  await app.register(skillRoutes(deps));

  return app;
}
