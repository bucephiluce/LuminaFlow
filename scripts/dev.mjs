#!/usr/bin/env node
// 开发环境一键启动：按数组顺序拉起各子进程，任一退出则全部退出。
// 后续阶段在此数组中追加 api / worker。
import { spawn } from "node:child_process";

const processes = [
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
