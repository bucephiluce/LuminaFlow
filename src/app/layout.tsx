import type { Metadata } from "next";
import "./globals.css";
import Sidebar from "./Sidebar";

export const metadata: Metadata = {
  title: "LuminaFlow",
  description: "AI 视频生成工作台",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      <body className="min-h-full">
        <Sidebar />
        <div className="pl-16">{children}</div>
      </body>
    </html>
  );
}
