"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { FolderIcon, LogoutIcon, SparkIcon } from "@/components/icons";

const NAV = [
  { href: "/", icon: SparkIcon, label: "生成" },
  { href: "/assets", icon: FolderIcon, label: "资产" },
];

/** 左侧固定窄导航（生成 / 资产），底部为退出登录（登录页不显示） */
export default function Sidebar() {
  const pathname = usePathname();
  const router = useRouter();

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  }

  return (
    <aside className="fixed left-0 top-0 z-40 flex h-full w-16 flex-col items-center border-r border-hairline bg-surface py-4">
      <Link
        href="/"
        className="spectrum mb-8 flex h-9 w-9 items-center justify-center rounded-xl text-sm font-bold text-white shadow-sm"
        title="LuminaFlow"
      >
        L
      </Link>
      <nav className="flex flex-col items-center gap-1">
        {NAV.map((item) => {
          const active = pathname === item.href;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`flex w-14 flex-col items-center gap-1 rounded-xl py-2 transition ${
                active
                  ? "bg-accent-soft text-accent"
                  : "text-faint hover:bg-paper hover:text-muted"
              }`}
            >
              <item.icon width={18} height={18} />
              <span className="text-[10px] font-medium">{item.label}</span>
            </Link>
          );
        })}
      </nav>
      {pathname !== "/login" && (
        <button
          onClick={() => void handleLogout()}
          title="退出登录"
          className="mt-auto flex w-14 flex-col items-center gap-1 rounded-xl py-2 text-faint transition hover:bg-danger-soft hover:text-danger"
        >
          <LogoutIcon width={18} height={18} />
          <span className="text-[10px] font-medium">退出</span>
        </button>
      )}
    </aside>
  );
}
