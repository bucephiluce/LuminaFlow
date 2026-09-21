// 资产路由：GET /api/assets、DELETE /api/assets、POST /api/assets/sign、
// GET /api/assets/download、POST /api/assets/download-zip，
// 移植自旧 src/app/api/assets/*/route.ts（列表/归属/删除规则逐条保留）。
// download-zip 用 reply.hijack() + reply.raw 流式写出，绕过 Fastify 序列化
// （zip 可能上百 MB，与旧 NextResponse(web stream) 语义一致）。

import { once } from "node:events";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  AssetListResponseSchema,
  DeleteAssetBodySchema,
  ErrorResponseSchema,
  OkResponseSchema,
  SignAssetsBodySchema,
  SignAssetsResponseSchema,
  type AssetObject,
  type UploadKind,
} from "@luminaflow/contracts";
import { isOwnAssetKey, KIND_DIR } from "@luminaflow/server";
import type { AppDeps } from "../deps";
import { createZipStream } from "../lib/zipStream";

const KINDS: UploadKind[] = ["image", "video", "audio", "doc"];

/** 单次打包数量上限 */
const MAX_KEYS = 50;

const ListQuerySchema = Type.Object({
  kind: Type.Optional(Type.String()),
});
const SignQuerySchema = Type.Object({
  download: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
});
const DownloadQuerySchema = Type.Object({
  key: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
});

export function assetRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { oss, signUrl } = deps;
  const zipStream = createZipStream(oss);

  return async (app) => {
    /** GET /api/assets?kind=image|video|audio|doc — 列出自有 OSS 中对应类型的素材（新→旧；图片/视频含生成产物） */
    app.get(
      "/api/assets",
      {
        schema: {
          querystring: ListQuerySchema,
          response: {
            200: AssetListResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const kind = request.query.kind as UploadKind;
        if (!KINDS.includes(kind)) {
          return reply
            .code(400)
            .send({ error: "kind 必须是 image|video|audio|doc" });
        }
        try {
          // 多用户隔离：只列自己用户目录下的文件；assets/<dir>/ 顶层的历史扁平文件
          // （多用户改造前上传的）用 delimiter 列出，对所有用户可见。
          // 图片/视频额外列出 assets/generated/ 下的生成产物（带 generated 标记）。
          const dir = KIND_DIR[kind];
          const specs: { prefix: string; generated: boolean; flat?: boolean }[] = [
            { prefix: `assets/${dir}/${user.id}/`, generated: false },
            { prefix: `assets/${dir}/`, generated: false, flat: true },
          ];
          if (kind === "image" || kind === "video") {
            specs.push({
              prefix: `assets/generated/${dir}/${user.id}/`,
              generated: true,
            });
          }
          const lists = await Promise.all(
            specs.map(async ({ prefix, generated, flat }) => {
              const result = await oss.list(
                {
                  prefix,
                  "max-keys": 1000,
                  ...(flat ? { delimiter: "/" } : {}),
                },
                {}
              );
              return (result.objects ?? [])
                .filter((o) => o.name && !o.name.endsWith("/"))
                .map(
                  (o): AssetObject => ({
                    key: o.name,
                    kind,
                    name: o.name.split("/").pop() ?? o.name,
                    size: o.size,
                    lastModified: o.lastModified,
                    url: signUrl(o.name, 3600), // 1 小时签名预览 URL
                    ...(generated ? { generated: true } : {}),
                  })
                );
            })
          );
          const objects = lists
            .flat()
            .sort((a, b) => b.lastModified.localeCompare(a.lastModified));
          return reply.send({ objects });
        } catch (err) {
          request.log.error(err, "资产列表失败");
          return reply.code(500).send({ error: "加载失败，请稍后重试" });
        }
      }
    );

    /** DELETE /api/assets — body {key}，删除 OSS 对象（嵌套用户目录限本人；历史扁平文件仅 admin） */
    app.delete(
      "/api/assets",
      {
        schema: {
          body: DeleteAssetBodySchema,
          response: {
            200: OkResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const key = request.body.key;
        // 多用户改造前的扁平遗留文件（assets/<dir>/<file>）对所有用户可见，
        // 但删除权限收紧为仅 admin；嵌套用户目录维持 isOwnAssetKey 归属校验
        const isFlatLegacy = /^assets\/(?:images|videos|audios|docs)\/[^/]+$/.test(
          key
        );
        if (isFlatLegacy) {
          if (user.username !== "admin") {
            return reply
              .code(403)
              .send({ error: "历史遗留文件仅管理员可删除" });
          }
        } else if (!isOwnAssetKey(key, user.id)) {
          return reply.code(400).send({ error: "非法的资产 key" });
        }
        try {
          await oss.delete(key);
          return reply.send({ ok: true as const });
        } catch (err) {
          request.log.error(err, "资产删除失败");
          return reply.code(500).send({ error: "操作失败，请稍后重试" });
        }
      }
    );

    /**
     * POST /api/assets/sign — body {keys: string[]}，批量重签 1 小时预览 URL。
     * query `download=1&name=<文件名>`：签名带 `Content-Disposition: attachment`（OSS 预签名响应头），
     * 前端 <a> 点击直连下载——链接导航不走 CORS，bucket 无需配 CORS（fetch/上传直连才需要）。
     */
    app.post(
      "/api/assets/sign",
      {
        schema: {
          querystring: SignQuerySchema,
          body: SignAssetsBodySchema,
          response: {
            200: SignAssetsResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const keys = request.body.keys;
        const download = request.query.download === "1";
        // 下载文件名：剥路径/特殊字符、限长，与 download 代理同款 sanitize；中文用 filename* 编码
        const rawName = request.query.name ?? "download";
        const filename =
          rawName.replace(/[/\\?#%]/g, "_").slice(0, 128) || "download";
        const disposition = download
          ? `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
          : undefined;
        const urls: Record<string, string> = {};
        for (const k of keys) {
          if (isOwnAssetKey(k, user.id)) urls[k] = signUrl(k, 3600, disposition);
        }
        return reply.send({ urls });
      }
    );

    /**
     * GET /api/assets/download?key=&name= — 服务端代理下载（流式转发，不整读内存），保留作回退。
     * 归属校验与 /api/assets/sign 一致（isOwnAssetKey，限本人资产）。
     */
    app.get(
      "/api/assets/download",
      {
        schema: {
          querystring: DownloadQuerySchema,
          response: { "4xx": ErrorResponseSchema, "5xx": ErrorResponseSchema },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        const key = request.query.key;
        if (!isOwnAssetKey(key, user.id)) {
          return reply.code(400).send({ error: "非法的资产 key" });
        }
        // 下载文件名：query name 优先（剥掉路径/特殊字符），否则取 key 最后一段
        const raw = request.query.name ?? key.split("/").pop()!;
        const filename = raw.replace(/[/\\?#%]/g, "_").slice(0, 128) || "download";
        try {
          const result = await oss.getStream(key);
          const resHeaders = result.res.headers as Record<
            string,
            string | undefined
          >;
          void reply
            .header(
              "Content-Type",
              resHeaders["content-type"] ?? "application/octet-stream"
            )
            .header(
              "Content-Disposition",
              `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
            )
            .header("Cache-Control", "no-store");
          const len = resHeaders["content-length"];
          if (len) void reply.header("Content-Length", String(len));
          // Node Readable 直接交给 Fastify 流式回写，边下边转，大文件不占内存
          return reply.send(result.stream);
        } catch (err) {
          request.log.error(err, "代理下载失败");
          return reply.code(404).send({ error: "下载失败，请稍后重试" });
        }
      }
    );

    /**
     * POST /api/assets/download-zip — body {keys: string[], name?}（JSON 或 form-urlencoded）。
     * 流式打包本人资产为 zip 下载；每个 key 过 isOwnAssetKey，任一不过整体 400；上限 50 个。
     * 前端用隐藏 iframe 表单 POST（form-urlencoded）：zip 可能上百 MB，fetch blob 会整读进 JS 内存。
     */
    app.post(
      "/api/assets/download-zip",
      {
        schema: {
          response: { "4xx": ErrorResponseSchema, "5xx": ErrorResponseSchema },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;

        // 两种 body：JSON（keys 为数组）或 form-urlencoded（keys 为 JSON 字符串，
        // 前端 iframe 表单提交）；@fastify/formbody 已把 urlencoded 解析为对象
        let keys: unknown;
        let name: unknown;
        const ct = request.headers["content-type"] ?? "";
        if (ct.includes("application/json")) {
          const body = request.body as Record<string, unknown> | undefined;
          keys = body?.keys;
          name = body?.name;
        } else {
          const form = request.body as Record<string, unknown> | undefined;
          try {
            keys = JSON.parse(String(form?.keys ?? "[]"));
          } catch {
            keys = [];
          }
          name = form?.name;
        }

        if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_KEYS) {
          return reply
            .code(400)
            .send({ error: `keys 需为 1-${MAX_KEYS} 个资产 key` });
        }
        for (const k of keys) {
          if (!isOwnAssetKey(k, user.id)) {
            return reply
              .code(400)
              .send({ error: `非法的资产 key：${String(k)}` });
          }
        }

        const d = new Date();
        const pad = (n: number) => String(n).padStart(2, "0");
        let filename =
          typeof name === "string" && name.trim()
            ? name.trim()
            : `assets-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.zip`;
        filename = filename.replace(/[/\\?#%]/g, "_").slice(0, 128);
        if (!filename.toLowerCase().endsWith(".zip")) filename += ".zip";

        // hijack 后完全接管 raw socket：流式写 zip 字节，绕过 Fastify 序列化/Content-Length
        reply.hijack();
        reply.raw.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "Cache-Control": "no-store",
        });
        try {
          for await (const chunk of zipStream(keys as string[])) {
            // 背压：write 返回 false 时等 drain，防大文件把内核缓冲打爆
            if (!reply.raw.write(chunk)) await once(reply.raw, "drain");
          }
        } catch (err) {
          // 拉流中途失败：已发出的半个 zip 无法修复，直接断流（客户端表现为下载失败，重试即可）
          request.log.error(err, "zip 打包中途失败");
        }
        reply.raw.end();
        return reply;
      }
    );
  };
}
