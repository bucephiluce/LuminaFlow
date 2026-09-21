import type { NextConfig } from "next";

// Fastify API 的内网地址：开发默认本机 3001；生产由部署平台注入 API_INTERNAL_URL
const apiInternalUrl =
  process.env.API_INTERNAL_URL ?? "http://127.0.0.1:3001";

const nextConfig: NextConfig = {
  // 隐藏左下角 Next 开发指示器（遮挡界面、无实际用途）
  devIndicators: false,
  // 浏览器统一走同源 /api 访问 Fastify（开发/生产同一套路径）：
  // Next 服务端代理转发，cookie 随请求自动携带，会话校验在 Fastify 侧完成
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${apiInternalUrl}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
