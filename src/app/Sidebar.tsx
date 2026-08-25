"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const NAV = [
  { href: "/", icon: "✨", label: "生成" },
  { href: "/assets", icon: "🗂", label: "资产" },
];

/** 左侧固定窄导航（生成 / 资产） */
export default function Sidebar() {
  const pathname = usePathname();
  return (
    <aside className="fixed left-0 top-0 z-40 flex h-full w-16 flex-col items-center border-r border-gray-100 bg-white py-4">
      <Link
        href="/"
        className="mb-6 flex h-9 w-9 items-center justify-center rounded-xl bg-black text-sm font-bold text-white"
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
                  ? "bg-gray-100 text-gray-900"
                  : "text-gray-400 hover:bg-gray-50 hover:text-gray-600"
              }`}
            >
              <span className="text-lg">{item.icon}</span>
              <span className="text-[10px] font-medium">{item.label}</span>
            </Link>
          );
        })}
      </nav>
      <div className="mt-auto text-[10px] text-gray-300">LuminaFlow</div>
    </aside>
  );
}
