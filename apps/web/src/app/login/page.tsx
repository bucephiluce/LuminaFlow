"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

export default function LoginPage() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  // 浏览器/密码管理器的 autofill 可能不触发 React change，直接读 DOM 对齐真实值。
  const syncCredentials = useCallback(() => {
    const form = formRef.current;
    if (!form) return;
    const data = new FormData(form);
    const nextUsername = String(data.get("username") ?? "");
    const nextPassword = String(data.get("password") ?? "");
    setUsername((current) => (current === nextUsername ? current : nextUsername));
    setPassword((current) => (current === nextPassword ? current : nextPassword));
  }, []);

  useEffect(() => {
    // 密码管理器可能在任意时机填充；登录页停留期间低频同步，卸载时停止。
    const frame = window.requestAnimationFrame(syncCredentials);
    const interval = window.setInterval(syncCredentials, 250);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearInterval(interval);
    };
  }, [syncCredentials]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const form = formRef.current;
    if (!form || loading) return;
    syncCredentials();
    const data = new FormData(form);
    const submittedUsername = String(data.get("username") ?? "");
    const submittedPassword = String(data.get("password") ?? "");
    if (!submittedUsername.trim() || !submittedPassword) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: submittedUsername.trim(),
          password: submittedPassword,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "登录失败");
      } else {
        router.push("/");
      }
    } catch {
      setError("网络错误，请重试");
    } finally {
      setLoading(false);
    }
  }

  const inputCls =
    "w-full rounded-xl border border-hairline bg-paper px-3 py-2.5 text-sm text-ink transition placeholder:text-faint focus:border-accent focus:bg-surface focus:outline-none";

  return (
    <div className="flex min-h-screen items-center justify-center bg-paper">
      {/* 光谱描边卡片，与主站 composer 光晕同属签名元素 */}
      <div className="spectrum-border w-96 rounded-[28px] p-[1.5px] shadow-[0_8px_40px_-12px_rgba(124,99,242,0.25)]">
        <div className="rounded-[27px] bg-surface p-8">
          <h1 className="mb-1 text-center">
            <span className="spectrum-text font-display text-3xl">
              LuminaFlow
            </span>
          </h1>
          <p className="mb-6 text-center text-sm text-faint">
            登录后开始你的视频创作
          </p>
          <form
            ref={formRef}
            onSubmit={(e) => void handleSubmit(e)}
            onFocusCapture={syncCredentials}
            onPointerEnter={syncCredentials}
            className="flex flex-col gap-3"
          >
            <input
              name="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="用户名"
              autoComplete="username"
              required
              className={inputCls}
            />
            <input
              name="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="密码"
              autoComplete="current-password"
              required
              className={inputCls}
            />
            {error && <p className="text-sm text-danger">{error}</p>}
            <button
              type="submit"
              disabled={loading || !username.trim() || !password}
              className="mt-1 rounded-xl bg-accent py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-accent/90 active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-accent-soft disabled:text-accent/50 disabled:shadow-none"
            >
              {loading ? "登录中…" : "登录"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
