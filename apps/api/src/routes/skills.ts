// 技能（skill）路由：GET /api/skills 列表、POST /api/skills/upload 上传（仅 admin）。
// skill 是平台级资源（OSS skills/<slug>/），列表对所有登录用户可见，上传收紧为管理员。
// 上传走 multipart：单 SKILL.md 或多文件（目录上传，filename 保留相对路径定位根级 SKILL.md）。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  ErrorResponseSchema,
  OkResponseSchema,
  SkillListResponseSchema,
  SkillUploadResponseSchema,
} from "@luminaflow/contracts";
import {
  deleteSkill,
  isValidSkillSlug,
  listSkills,
  validateAndUploadSkill,
} from "@luminaflow/server";
import type { AppDeps } from "../deps";

/** 单个 skill 文件上限（skill 都是小文本；multipart 全局 files 上限 20 见 app.ts） */
const SKILL_FILE_MAX_BYTES = 1024 * 1024;
const SKILL_MAX_FILES = 20;

export function skillRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { oss } = deps;

  return async (app) => {
    /** GET /api/skills — 平台可用技能列表（slug/name/description） */
    app.get(
      "/api/skills",
      {
        schema: {
          response: {
            200: SkillListResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (_request, reply) => {
        const skills = await listSkills(oss);
        return reply.send({ skills });
      }
    );

    /**
     * POST /api/skills/upload — 上传/覆盖一个 skill（仅 admin）。
     * 表单字段：slug（必填，小写字母/数字/连字符）；文件 1-20 个，
     * 必须恰含一个根级 SKILL.md。校验失败 400 给具体文案，不落任何文件。
     */
    app.post(
      "/api/skills/upload",
      {
        schema: {
          response: {
            200: SkillUploadResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const user = request.currentUser!;
        // admin 判断对齐 assets.ts（历史扁平资产删除同款）
        if (user.username !== "admin") {
          return reply.code(403).send({ error: "仅管理员可上传技能" });
        }
        const ct = request.headers["content-type"] ?? "";
        if (!ct.includes("multipart/form-data")) {
          return reply
            .code(400)
            .send({ error: "请求必须是 multipart/form-data" });
        }

        // 逐个 part 收集（fields 与 files 顺序不定，先全收再校验；文件都是小文本，内存可承受）
        let slug = "";
        const files: { name: string; content: Buffer }[] = [];
        for await (const part of request.parts()) {
          if (part.type === "file") {
            if (files.length >= SKILL_MAX_FILES) {
              return reply
                .code(400)
                .send({ error: `文件最多 ${SKILL_MAX_FILES} 个` });
            }
            // 相对路径定位：busboy 会把 filename 归一为 basename（路径被剥掉），
            // 目录上传场景前端把相对路径放进文件 part 的 fieldname；
            // fieldname 为通用的 "file" 时回落 filename（单文件上传）
            const name =
              part.fieldname === "file"
                ? (part.filename ?? "")
                : part.fieldname;
            const content = await part.toBuffer();
            if (content.length === 0) {
              return reply.code(400).send({ error: `文件内容为空：${name}` });
            }
            if (content.length > SKILL_FILE_MAX_BYTES) {
              return reply
                .code(400)
                .send({ error: `单个文件不能超过 1MB：${name}` });
            }
            files.push({ name, content });
          } else if (part.fieldname === "slug" && typeof part.value === "string") {
            slug = part.value.trim();
          }
        }

        if (!slug) {
          return reply.code(400).send({ error: "缺少 slug 字段" });
        }
        if (!isValidSkillSlug(slug)) {
          return reply.code(400).send({ error: "非法的 skill 标识" });
        }
        if (files.length === 0) {
          return reply.code(400).send({ error: "没有上传任何文件" });
        }

        try {
          await validateAndUploadSkill(oss, slug, files);
        } catch (err) {
          // validateAndUploadSkill 的校验错误都是具体中文文案，直接 400 透出
          const message = err instanceof Error ? err.message : String(err);
          return reply.code(400).send({ error: message });
        }
        return reply.send({ ok: true as const, slug });
      }
    );

    /** DELETE /api/skills/:slug — 删除技能（仅 admin；OSS skills/<slug>/ 下全部对象一并删除） */
    app.delete(
      "/api/skills/:slug",
      {
        schema: {
          params: Type.Object({ slug: Type.String() }),
          response: {
            200: OkResponseSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        // admin 判断对齐 upload（username === "admin"）
        if (request.currentUser!.username !== "admin") {
          return reply.code(403).send({ error: "仅管理员可删除技能" });
        }
        const slug = request.params.slug;
        if (!isValidSkillSlug(slug)) {
          return reply.code(400).send({ error: "非法的 skill 标识" });
        }
        const deleted = await deleteSkill(oss, slug);
        if (!deleted) {
          return reply.code(404).send({ error: "技能不存在" });
        }
        return reply.send({ ok: true as const });
      }
    );
  };
}
