import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // ali-oss 依赖链（urllib）含可选的惰性 require('proxy-agent')，
  // 打包时会解析失败；标记为外部包，运行时由 Node 原生 require 加载
  serverExternalPackages: ["ali-oss"],
};

export default nextConfig;
