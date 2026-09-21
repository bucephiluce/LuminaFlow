// 上传路由：GET /api/uploads/policy（OSS PostObject 直传凭证）、
// POST /api/uploads/complete（直传登记）、POST /api/uploads（multipart 中转回退），
// 移植自旧 src/app/api/uploads/*/route.ts。policy/complete 主体逻辑已在
// @luminaflow/server 的 uploads.ts 工厂化，这里只做 HTTP 适配与校验文案对齐。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  AssetObjectSchema,
  CompleteUploadBodySchema,
  ErrorResponseSchema,
  PolicyResponseSchema,
  type AssetObject,
  type UploadKind,
} from "@luminaflow/contracts";
import {
  createUploadPolicy,
  detectKind,
  isAssetKey,
  isOwnAssetKey,
  KIND_DIR,
  RULES,
  saveUpload,
} from "@luminaflow/server";
import type { AppDeps } from "../deps";

const PolicyQuerySchemaLoose = Type.Object({
  kind: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
});

export function uploadRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { config, oss, signUrl } = deps;

  return async (app) => {
    /**
     * GET /api/uploads/policy?kind=image|audio|video|doc[&name=文件名]
     * 签发 OSS PostObject 直传凭证（5 分钟有效），浏览器拿凭证后 multipart POST 直传 OSS，
     * 文件流量不过服务器。kind 不用 Schema 强校验，保留旧实现的具体错误文案。
     */
    app.get(
      "/api/uploads/policy",
      {
        schema: {
          querystring: PolicyQuerySchemaLoose,
          response: {
            200: PolicyResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const kind = request.query.kind as UploadKind | undefined;
        if (!kind || !(kind in RULES)) {
          return reply
            .code(400)
            .send({ error: "非法的素材类型 kind（image/audio/video/doc）" });
        }
        const result = createUploadPolicy(config, {
          kind,
          name: request.query.name,
          userId: request.currentUser!.id,
        });
        return reply.send(result);
      }
    );

    /**
     * POST /api/uploads/complete — 浏览器 PostObject 直传 OSS 成功后登记资产。
     * body：{key, size, lastModified?}。校验：登录 + key 归本人素材目录
     * （assets/<dir>/<userId>/，历史扁平文件不允许登记）+ 扩展名过 detectKind 且与目录一致。
     */
    app.post(
      "/api/uploads/complete",
      {
        schema: {
          body: CompleteUploadBodySchema,
          response: {
            201: AssetObjectSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const { key, size, lastModified } = request.body;
        if (!isAssetKey(key) || !isOwnAssetKey(key, user.id)) {
          return reply
            .code(400)
            .send({ error: "只能登记本人素材目录下的上传结果" });
        }

        const ext = key.split(".").pop()!.toLowerCase();
        const kind = detectKind(ext);
        // key 必须是本人素材目录 assets/<dir>/<userId>/ 且目录与类型一致
        // （历史扁平文件 isOwnAssetKey 也放行，但直传登记不接受）
        if (!kind || !key.startsWith(`assets/${KIND_DIR[kind]}/${user.id}/`)) {
          return reply
            .code(400)
            .send({ error: "只能登记本人素材目录下的上传结果" });
        }

        if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
          return reply.code(400).send({ error: "缺少合法的 size" });
        }

        const record: AssetObject = {
          key,
          kind,
          name: key.split("/").pop() ?? key,
          size,
          lastModified: lastModified || new Date().toISOString(),
          url: signUrl(key, 3600), // 1 小时签名预览 URL（坑 3：一律走 signUrl 缓存）
        };
        return reply.code(201).send(record);
      }
    );

    /**
     * POST /api/uploads — multipart 上传图片/音频/视频/文档到自有 OSS（直传前的旧链路，保留作回退）。
     * 表单字段：file（必选）。大小上限按 RULES（最大 100MB，app 层 multipart limits 统一收口）。
     */
    app.post(
      "/api/uploads",
      {
        schema: {
          response: {
            201: AssetObjectSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const ct = request.headers["content-type"] ?? "";
        if (!ct.includes("multipart/form-data")) {
          return reply
            .code(400)
            .send({ error: "请求必须是 multipart/form-data" });
        }
        const data = await request.file();
        if (!data || data.fieldname !== "file") {
          return reply.code(400).send({ error: "缺少文件字段 file" });
        }
        try {
          // 整读进内存再转 File（回退路径，与旧 saveUpload 的 Buffer 整读语义一致）；
          // 超过 multipart limits.fileSize 时 toBuffer 抛错，走统一失败文案。
          // new Uint8Array(buf) 拷贝一份独立 ArrayBuffer（Node File 类型不收 Buffer 的 ArrayBufferLike）
          const buf = await data.toBuffer();
          const file = new File([new Uint8Array(buf)], data.filename);
          const record = await saveUpload(oss, signUrl, file, user.id);
          return reply.code(201).send(record);
        } catch (err) {
          request.log.error(err, "上传失败");
          return reply.code(400).send({ error: "上传失败，请稍后重试" });
        }
      }
    );
  };
}
