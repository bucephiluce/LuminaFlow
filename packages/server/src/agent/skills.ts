// Agent skill 存取：skill 是平台级资源，存 OSS `skills/<slug>/SKILL.md`（无归属校验）。
// frontmatter 手写最小解析（只支持简单 key: value 行，不引 yaml 依赖）。

import type OSS from "ali-oss";
import type { AgentSkill } from "@luminaflow/contracts";

export interface ParsedSkill {
  name: string;
  description: string;
  body: string;
}

export interface SkillDetail extends ParsedSkill {
  slug: string;
}

/** slug 规则：小写字母/数字/连字符，1-64 位（不含 `.`，天然防路径穿越） */
export function isValidSkillSlug(slug: unknown): slug is string {
  return typeof slug === "string" && /^[a-z0-9-]{1,64}$/.test(slug);
}

/**
 * 解析 SKILL.md：`---\nname: xxx\ndescription: xxx\n---\n正文`。
 * 缺 frontmatter 或缺 name/description 抛中文错误（调用方决定跳过或报错）。
 */
export function parseSkillMd(text: string): ParsedSkill {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text.trimStart());
  if (!m) {
    throw new Error("SKILL.md 缺少 frontmatter（--- 包裹的 name/description 头）");
  }
  const fields: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  if (!fields.name || !fields.description) {
    throw new Error("SKILL.md 的 frontmatter 缺少 name 或 description 字段");
  }
  return { name: fields.name, description: fields.description, body: m[2].trim() };
}

/** 进程内列表缓存（60s）：skill 变化频率极低，避免每次对话都全量列 OSS；写法参考 oss.ts signUrl 缓存 */
let skillsCache: { at: number; skills: AgentSkill[] } | null = null;
const SKILLS_CACHE_TTL_MS = 60_000;

/** 清除列表缓存（上传新 skill 后主动失效；测试也用） */
export function invalidateSkillsCache(): void {
  skillsCache = null;
}

/** 列出 skills/ 下全部 skill（frontmatter 视图）；单个坏 skill 跳过不毁列表 */
export async function listSkills(oss: OSS): Promise<AgentSkill[]> {
  if (skillsCache && Date.now() - skillsCache.at < SKILLS_CACHE_TTL_MS) {
    return skillsCache.skills;
  }
  // prefix + delimiter 拿「目录」（CommonPrefixes）
  const res = await oss.list({ prefix: "skills/", delimiter: "/", "max-keys": 1000 }, {});
  const skills: AgentSkill[] = [];
  for (const prefix of res.prefixes ?? []) {
    const slug = prefix.replace(/^skills\//, "").replace(/\/$/, "");
    if (!isValidSkillSlug(slug)) continue;
    try {
      const r = await oss.get(`skills/${slug}/SKILL.md`);
      const parsed = parseSkillMd(r.content.toString("utf8"));
      skills.push({ slug, name: parsed.name, description: parsed.description });
    } catch {
      continue; // 坏 skill（缺文件/坏 frontmatter）跳过
    }
  }
  skills.sort((a, b) => a.slug.localeCompare(b.slug));
  skillsCache = { at: Date.now(), skills };
  return skills;
}

/** 读单个 skill 全文；slug 非法抛中文错误；不存在 → null */
export async function readSkill(
  oss: OSS,
  slug: string
): Promise<SkillDetail | null> {
  if (!isValidSkillSlug(slug)) {
    throw new Error(`非法的 skill 标识：${String(slug)}`);
  }
  let content: Buffer;
  try {
    const r = await oss.get(`skills/${slug}/SKILL.md`);
    content = r.content as Buffer;
  } catch (err) {
    // 对象不存在 → null；其余错误（网络/权限）继续抛
    const e = err as { code?: string; status?: number };
    if (e.code === "NoSuchKey" || e.status === 404) return null;
    throw err;
  }
  const parsed = parseSkillMd(content.toString("utf8"));
  return { slug, ...parsed };
}

/** 文件名安全检查：拒绝绝对路径与 .. 穿越（上传目的地固定为 skills/<slug>/ 下） */
function isSafeSkillFileName(name: string): boolean {
  if (!name || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  if (name.includes("\\")) return false;
  return !name.split("/").some((seg) => seg === "" || seg === "..");
}

/**
 * 校验并上传 skill：必须恰含一个根级 SKILL.md（文件名大小写容错）且 frontmatter 合法，
 * 全部文件写到 skills/<slug>/ 下。校验失败抛中文错误，不落任何文件。
 */
export async function validateAndUploadSkill(
  oss: OSS,
  slug: string,
  files: { name: string; content: Buffer | string }[]
): Promise<string> {
  if (!isValidSkillSlug(slug)) {
    throw new Error(`非法的 skill 标识：${String(slug)}`);
  }
  for (const f of files) {
    if (!isSafeSkillFileName(f.name)) {
      throw new Error(`非法的文件名：${f.name}`);
    }
  }
  const rootSkill = files.filter((f) => f.name.toLowerCase() === "skill.md");
  if (rootSkill.length !== 1) {
    throw new Error("skill 包必须恰含一个根级 SKILL.md 文件");
  }
  // 先验 frontmatter，全部通过再上传（不留半截 skill）
  parseSkillMd(
    Buffer.isBuffer(rootSkill[0].content)
      ? rootSkill[0].content.toString("utf8")
      : rootSkill[0].content
  );
  for (const f of files) {
    await oss.put(
      `skills/${slug}/${f.name}`,
      Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8")
    );
  }
  invalidateSkillsCache(); // 新 skill 立即可见（等 60s TTL 自然过期也可，主动清更直观）
  return slug;
}

/**
 * 删除 skill：删掉 skills/<slug>/ 下全部对象（list 分页兜底，防对象数超单页 1000）。
 * 返回是否确有删除（无任何对象 → false，路由层翻成 404）。slug 非法抛中文错误。
 */
export async function deleteSkill(oss: OSS, slug: string): Promise<boolean> {
  if (!isValidSkillSlug(slug)) {
    throw new Error(`非法的 skill 标识：${String(slug)}`);
  }
  const keys: string[] = [];
  let marker: string | undefined;
  do {
    const res = await oss.list(
      {
        prefix: `skills/${slug}/`,
        "max-keys": 1000,
        ...(marker ? { marker } : {}),
      },
      {}
    );
    for (const o of res.objects ?? []) {
      if (o.name && !o.name.endsWith("/")) keys.push(o.name);
    }
    marker = res.nextMarker ?? undefined;
  } while (marker);
  if (keys.length === 0) return false;
  // 分批删除（deleteMulti 单次上限 1000；skill 都是小文本，正常一轮就完）
  for (let i = 0; i < keys.length; i += 1000) {
    await oss.deleteMulti(keys.slice(i, i + 1000), {});
  }
  invalidateSkillsCache(); // 删除后列表立即可见（上传同规）
  return true;
}
