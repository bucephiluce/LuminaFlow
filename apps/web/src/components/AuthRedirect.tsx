"use client";

// 会话失效兜底跳转：proxy（原 middleware）只做 cookie 存在性检查，验签在 API 侧。
// cookie 过期/换密钥后页面照常渲染、数据接口却全部 401（表现为历史会话为空、
// 资产页报错），这里全局拦截 window.fetch 的 401 响应并跳回登录页自愈。
// 登录页自身除外（登录失败的 401 是密码错误，不该跳转）。
import { useEffect } from "react";

export default function AuthRedirect() {
  useEffect(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const res = await original(...args);
      if (res.status === 401 && !window.location.pathname.startsWith("/login")) {
        // 刻意用整页跳转而非 router.push：会话已失效，顺手重置全部客户端状态
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.href = "/login";
      }
      return res;
    };
    return () => {
      window.fetch = original;
    };
  }, []);
  return null;
}
