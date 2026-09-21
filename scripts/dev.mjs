#!/usr/bin/env node
// 开发环境一键启动：按数组顺序拉起 api / worker / web，任一退出则全部退出。
// 各进程独立管理自己的连接与优雅退出（见 apps/api、apps/worker 的 main.ts）。
import { spawn, spawnSync } from "node:child_process";

// Windows 控制台默认 GBK 代码页，日志里的 UTF-8 中文会渲染成乱码；
// 启动前把当前控制台切到 UTF-8（chcp 作用于整个控制台会话，对后续子进程生效）。
// 直接 pnpm dev 或未走 .bat 启动时也能生效（.bat 里的 chcp 是双保险）
if (process.platform === "win32") {
  spawnSync("chcp.com", ["65001"], { stdio: "ignore" });
}

const processes = [
  { name: "api", cmd: "pnpm --filter @luminaflow/api dev" },
  { name: "worker", cmd: "pnpm --filter @luminaflow/worker dev" },
  { name: "web", cmd: "pnpm --filter @luminaflow/web dev" },
];

// Windows 下 pnpm 是 .cmd，spawn 必须走 shell（Node 安全限制），否则报 EINVAL
const children = processes.map(({ name, cmd }) => {
  const child = spawn(cmd, { stdio: "inherit", shell: true });
  child.on("exit", (code) => {
    console.log(`[dev] ${name} 已退出（code=${code}），停止全部进程`);
    process.exit(code ?? 0);
  });
  return child;
});

const shutdown = () => {
  for (const child of children) child.kill();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
