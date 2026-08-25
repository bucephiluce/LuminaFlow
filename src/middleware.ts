import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const COOKIE_NAME = "lf_session";

/**
 * 登录守卫（Edge 运行时，无法 fs 读配置文件）：
 * 这里只做「会话 cookie 是否存在」的轻量检查决定跳转/401；
 * 签名真伪由 Node 侧 getCurrentUser（src/lib/auth.ts）严格校验，
 * 所有受保护 API 均经过 getCurrentUser，安全不降级。
 */
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // 放行：登录页、认证 API、Next 内部资源与公开静态文件
  if (
    pathname.startsWith("/login") ||
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/videos/") ||
    pathname === "/favicon.ico"
  ) {
    return NextResponse.next();
  }

  if (!req.cookies.get(COOKIE_NAME)?.value) {
    // API 路由返回 401 JSON，页面重定向到 /login
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "未登录" }, { status: 401 });
    }
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
