#!/usr/bin/env node
// 开发环境一键启动：按数组顺序拉起 api / worker / web。
// 子进程正常退出（code 0）→ 停止全部；异常崩溃 → 自动拉起（最多 5 次、
// 指数退避，稳定运行 60s 后重置计数）——Windows 上 Turbopack 偶发原生崩溃
// （exit 3221226505 / 0xC0000409，见 AGENTS.md 坑 23），不能把整套栈拖死。
// 各进程独立管理自己的连接与优雅退出（见 apps/api、apps/worker 的 main.ts）。
import { spawn, spawnSync } from "node:child_process";

// Windows 控制台默认 GBK 代码页，日志里的 UTF-8 中文会渲染成乱码；
// 启动前把当前控制台切到 UTF-8（chcp 作用于整个控制台会话，对后续子进程生效）。
// 直接 pnpm dev 或未走 .bat 启动时也能生效（.bat 里的 chcp 是双保险）
if (process.platform === "win32") {
  spawnSync("chcp.com", ["65001"], { stdio: "ignore" });
}

const MAX_RESTARTS = 5;
const STABLE_MS = 60_000;
const PORTS = [3000, 3001, 3002];

// 同步 sleep（主线程 Atomics.wait，避免引入额外依赖）
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 启动前清理占用我方端口的残留进程：上次异常退出（强杀/控制台直接关）会留下
// 孤儿 node 占着 3000/3001/3002，next dev 端口被占会静默改用 3001——那正是
// API 的端口，会把整套栈搅乱。宁可启动慢一点也要先清干净。
// 注意：不仅启动时要清——子进程崩溃时它的壳（cmd/pnpm）死了，但 next/tsx 孙子
// 进程可能存活继续占端口（真实踩过），所以每次重启、停止前也都要清。
function freePorts() {
  if (process.platform !== "win32") return;
  const out = spawnSync("netstat", ["-ano"], { encoding: "utf8" }).stdout || "";
  const pids = new Set();
  for (const line of out.split("\n")) {
    const m = line.match(/TCP\s+\S+?:(3000|3001|3002)\s+\S+\s+LISTENING\s+(\d+)/);
    if (m) pids.add(m[2]);
  }
  for (const pid of pids) {
    console.log(`[dev] 端口被残留的进程占用，清理 PID ${pid}`);
    spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { stdio: "ignore" });
  }
  if (pids.size) sleepSync(2000); // 等端口真正释放
}
freePorts();

const processes = [
  { name: "api", cmd: "pnpm --filter @luminaflow/api dev" },
  { name: "worker", cmd: "pnpm --filter @luminaflow/worker dev" },
  { name: "web", cmd: "pnpm --filter @luminaflow/web dev" },
];

let stopping = false;
const liveChildren = new Set();

function killTree(child) {
  // Windows 下 child 是 cmd.exe 壳，child.kill() 杀不到 node 孙子进程，必须 /T 杀整棵树
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill();
  }
}

function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const child of liveChildren) killTree(child);
  // 壳死了孙子可能还活着，按端口再清一遍（taskkill 是 spawnSync 同步完成，直接退出即可）
  freePorts();
  process.exit(code);
}

// Windows 下 pnpm 是 .cmd，spawn 必须走 shell（Node 安全限制），否则报 EINVAL
function start({ name, cmd }, state) {
  const child = spawn(cmd, { stdio: "inherit", shell: true });
  liveChildren.add(child);
  state.startedAt = Date.now();
  child.on("exit", (code) => {
    liveChildren.delete(child);
    if (stopping) return;
    if (code === 0 || code === null) {
      console.log(`[dev] ${name} 正常退出，停止全部进程`);
      stopAll(code ?? 0);
      return;
    }
    if (Date.now() - state.startedAt > STABLE_MS) state.restarts = 0; // 稳定运行过则重置
    state.restarts += 1;
    if (state.restarts > MAX_RESTARTS) {
      console.error(`[dev] ${name} 连续崩溃 ${MAX_RESTARTS} 次（最近 code=${code}），停止全部进程`);
      stopAll(code ?? 1);
      return;
    }
    const delay = Math.min(2000 * state.restarts, 10000);
    console.warn(`[dev] ${name} 异常退出（code=${code}），${delay / 1000}s 后自动重启（第 ${state.restarts}/${MAX_RESTARTS} 次）`);
    setTimeout(() => {
      if (stopping) return;
      freePorts(); // 崩溃进程的孙子可能还占着端口，先清再起
      start({ name, cmd }, state);
    }, delay);
  });
  return child;
}

for (const p of processes) start(p, { restarts: 0, startedAt: Date.now() });

// 退出时由控制台关闭连带终止子进程（stdio inherit + shell 场景下 kill 信号不可靠，
// 且子进程都是监听端口的常驻服务，随窗口关闭即释放）。
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));
