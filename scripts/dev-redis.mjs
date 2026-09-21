#!/usr/bin/env node
// 本地开发 Redis 启动助手：
// 1) 优先使用 .local-redis/ 下的 Windows 原生 Redis（下载方式见 README「本地基础设施」）
// 2) 否则提示 Docker 方案
// 生产环境不需要本脚本——Redis 由部署平台/云服务提供（见 README「部署」）。
import { existsSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, ".local-redis");

let serverExe = null;
if (existsSync(dir)) {
  for (const sub of readdirSync(dir)) {
    const candidate = path.join(dir, sub, "redis-server.exe");
    if (existsSync(candidate)) {
      serverExe = candidate;
      break;
    }
  }
}

if (!serverExe) {
  console.error(`未找到本地 Redis（${dir}）。任选其一：
  a) Windows 原生版：下载 https://github.com/redis-windows/redis-windows/releases 的 msys2 zip，
     解压到 .local-redis/ 目录后重跑本命令；
  b) Docker：docker run -d --name luminaflow-redis -p 6379:6379 redis:7 \\
       redis-server --requirepass localdev --maxmemory-policy noeviction --appendonly yes`);
  process.exit(1);
}

console.log("启动本地 Redis（127.0.0.1:6379，noeviction + AOF）...");
const child = spawn(
  serverExe,
  [
    "--port", "6379",
    "--requirepass", "localdev",
    "--maxmemory-policy", "noeviction",
    "--appendonly", "yes",
    "--dir", path.dirname(serverExe),
  ],
  { stdio: "inherit" }
);
child.on("exit", (code) => process.exit(code ?? 0));
