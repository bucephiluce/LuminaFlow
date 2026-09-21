// 鉴权与来源防护钩子。
// 以普通 setup 函数（而非 encapsulated 插件）挂在根实例上：仓库未引入 fastify-plugin，
// 若用 register 封装，钩子只对插件自身上下文生效，罩不住后续注册的兄弟路由插件。
//
// 两个 onRequest 钩子（按注册顺序执行）：
// 1. Origin 防护：变更类请求（非 GET/HEAD/OPTIONS）若带 Origin 头且其 host 与请求
//    Host 不一致 → 403。会话 cookie 是 SameSite=Lax（跨站 POST 本就不会带 cookie），
//    这里是对 Lax 之外的补充（如旧浏览器/非浏览器客户端伪造跨站调用）。
//    经反向代理（Next.js rewrite 等）时 Host 会被改写成上游地址，代理会带上
//    x-forwarded-host 记录原始 Host，比较时优先取它，否则同源请求会被误拦。
// 2. 会话解析：排除公开路径后，解析 lf_session → verifySession → getUserById，
//    挂 request.currentUser；任一环节无效 → 401 {error:"未登录"}（同旧 getCurrentUser 语义）。

import type { FastifyInstance } from "fastify";
import type { SessionUser } from "@luminaflow/contracts";
import { SESSION_COOKIE } from "@luminaflow/server";
import type { AppDeps } from "../deps";

declare module "fastify" {
  interface FastifyRequest {
    /** 当前登录用户（鉴权钩子写入；受保护路由内必非 null） */
    currentUser: SessionUser | null;
  }
}

/** 公开路径（不做会话校验）：
 *  login/register 是登录入口；health 给探活用；
 *  logout 旧实现无论会话是否有效都返回 {ok:true} 并清 cookie（过期会话也能正常登出），保持该行为 */
const PUBLIC_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/logout",
  "/api/health",
]);

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function registerAuthHooks(app: FastifyInstance, deps: AppDeps): void {
  app.decorateRequest("currentUser", null);

  // 1. Origin 防护
  app.addHook("onRequest", async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    const origin = request.headers.origin;
    if (!origin) return; // 非浏览器客户端不带 Origin，由 SameSite=Lax + 会话校验兜底
    // 两边都过 URL 归一化再比较：URL 会省略默认端口（http:80/https:443），
    // Host 头却可能带 ":80"，直接比字符串会把同源请求误判为跨站。
    // 经代理时 Host 是上游地址，真实 Host 在 x-forwarded-host（多值取第一个）
    const fwd = request.headers["x-forwarded-host"];
    const hostHeader =
      (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim() ||
      request.headers.host;
    let originHost: string;
    let requestHost: string;
    try {
      originHost = new URL(origin).host;
      requestHost = new URL(`http://${hostHeader}`).host;
    } catch {
      return reply.code(403).send({ error: "非法的请求来源" });
    }
    if (originHost !== requestHost) {
      return reply.code(403).send({ error: "非法的请求来源" });
    }
  });

  // 2. 会话解析
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0];
    if (PUBLIC_PATHS.has(path)) return;
    const token = request.cookies[SESSION_COOKIE.name];
    const sess = token ? deps.verifySession(token) : null;
    const user = sess ? await deps.getUserById(sess.userId) : null;
    if (!user) {
      return reply.code(401).send({ error: "未登录" });
    }
    request.currentUser = user;
  });
}
