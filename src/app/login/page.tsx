"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function LoginPage() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: username.trim(), password }),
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
    "w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2.5 text-sm text-gray-800 focus:border-violet-400 focus:outline-none";

  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50">
      {/* 渐变描边卡片，与主站 composer 风格一致 */}
      <div className="w-96 rounded-[28px] bg-gradient-to-r from-cyan-200/70 via-violet-100 to-purple-200/70 p-[1.5px] shadow-[0_8px_40px_-12px_rgba(139,92,246,0.25)]">
        <div className="rounded-[27px] bg-white p-8">
          <h1 className="mb-1 text-center text-2xl font-bold">
            <span className="bg-gradient-to-r from-blue-500 to-violet-500 bg-clip-text text-transparent">
              LuminaFlow
            </span>
          </h1>
          <p className="mb-6 text-center text-sm text-gray-400">
            登录后开始你的视频创作
          </p>
          <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="用户名"
              autoComplete="username"
              className={inputCls}
            />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="密码"
              autoComplete="current-password"
              className={inputCls}
            />
            {error && <p className="text-sm text-red-600">{error}</p>}
            <button
              type="submit"
              disabled={loading || !username.trim() || !password}
              className="mt-1 rounded-xl bg-black py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800 disabled:cursor-not-allowed disabled:bg-gray-300"
            >
              {loading ? "登录中…" : "登录"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
