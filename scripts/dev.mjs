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

import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_RESTARTS = 5;
const STABLE_MS = 60_000;
const PORTS = [3000, 3001, 3002];
const READY_TIMEOUT_MS = 120_000;
const WINDOWS_CTRL_C_EXIT = 0xc000013a; // 3221225786：控制台 Ctrl+C，不是服务崩溃
const APP_URL = "http://localhost:3000";
const HEALTH_TARGETS = [
  { name: "api", url: "http://127.0.0.1:3001/api/health" },
  { name: "worker", url: "http://127.0.0.1:3002/health" },
  { name: "web", url: "http://127.0.0.1:3000/" },
];

/** 仓库根绝对路径（匹配进程命令行时锚定用，防误杀其他项目进程） */
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
/** 命令行里可能出现的仓库路径形态（反斜杠/正斜杠，统一小写比较） */
const ROOT_KEYS = [
  REPO_ROOT.toLowerCase(),
  REPO_ROOT.toLowerCase().replace(/\\/g, "/"),
];

// 同步 sleep（主线程 Atomics.wait，避免引入额外依赖）
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 命令行是否含本仓库路径（大小写/斜杠形态不敏感） */
function hasRepoRoot(cmdline) {
  const s = (cmdline || "").toLowerCase();
  return ROOT_KEYS.some((k) => s.includes(k));
}

/**
 * 枚举本机进程（PowerShell CIM + JSON 输出，一次调用供接管/清扫共用）。
 * 全量枚举而非只取 node.exe：dev.mjs 的子孙链中间隔着 cmd.exe 壳
 * （spawn shell:true 产生），爬祖先链确认归属时不能被 cmd.exe 断掉。
 * 杀进程时才按进程名收窄（node.exe），不会误伤枚举进程自身。
 */
function listAllProcesses() {
  if (process.platform !== "win32") return [];
  const ps =
    "Get-CimInstance Win32_Process " +
    "| Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress";
  const out = spawnSync("powershell", ["-NoProfile", "-Command", ps], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).stdout;
  try {
    const data = JSON.parse(out || "[]");
    return Array.isArray(data) ? data : [data];
  } catch {
    return [];
  }
}

/**
 * 单实例接管：发现其他「本仓库的 dev.mjs」在运行 → 整树 taskkill 后再启动，
 * 绝不让两套栈并存（真实事故：主代理测试栈没杀干净，用户双击 .bat 起第二套，
 * 两套互相按端口清理对方进程，web 连续崩溃 5 次全栈停摆）。
 * dev.mjs 常以相对路径启动（node scripts/dev.mjs，命令行不含仓库路径），
 * 此时用其后代进程佐证：后代 node 命令行含仓库路径即判定为本仓库的栈；
 * 其他项目同名的 dev.mjs 一律不碰。
 */
function takeoverExistingDevStack(procs) {
  const parentOf = new Map(procs.map((p) => [p.ProcessId, p.ParentProcessId]));
  const isOurs = (pid) => {
    const own = procs.find((p) => p.ProcessId === pid);
    if (own && hasRepoRoot(own.CommandLine)) return true; // 命令行直接含仓库路径
    // 后代 node 进程命令行含仓库路径，且祖先链能回到该 dev.mjs → 本仓库的栈
    for (const p of procs) {
      if (!hasRepoRoot(p.CommandLine)) continue;
      const seen = new Set(); // 防御：pid 复用导致祖先链成环时死循环
      let cur = p.ProcessId;
      while (cur && !seen.has(cur)) {
        if (cur === pid) return true;
        seen.add(cur);
        cur = parentOf.get(cur);
      }
    }
    return false;
  };
  let killed = 0;
  for (const p of procs) {
    const cmd = p.CommandLine || "";
    if (p.ProcessId === process.pid || !/dev\.mjs/i.test(cmd)) continue;
    if (!isOurs(p.ProcessId)) {
      // 无法确认归属的相对路径 dev.mjs：跳过但留痕（其他项目可能也叫 dev.mjs）
      if (!/dev\.mjs/i.test(REPO_ROOT) && !hasRepoRoot(cmd)) {
        console.log(`[dev] 发现疑似 dev.mjs 进程（PID ${p.ProcessId}），归属无法确认，跳过`);
      }
      continue;
    }
    console.log(`[dev] 检测到已在运行的 dev 栈（PID ${p.ProcessId}），自动接管`);
    spawnSync("taskkill", ["/PID", String(p.ProcessId), "/T", "/F"], {
      stdio: "ignore",
    });
    killed++;
  }
  if (killed) sleepSync(2000); // 等进程树真正退出
}

/**
 * 孤儿栈进程清扫：老栈被 //F 强杀（无清理机会）后，api/worker 的 tsx watch、
 * web 的 next dev 等孙子进程会残留——它们不都监听端口（worker 无端口），
 * freePorts 按端口抓不到，必须按命令行特征抓：
 * 命令行含本仓库绝对路径 + 栈特征（apps\api|worker|web / @luminaflow / next / tsx）。
 * 锚定仓库绝对路径，用户的 IDE、其他项目的 next dev 不会被误伤；
 * 自身与自身已 spawn 的子进程排除在外。
 */
function sweepOrphanStackProcesses(procs) {
  const MARKERS = [
    "apps\\api",
    "apps/api",
    "apps\\worker",
    "apps/worker",
    "apps\\web",
    "apps/web",
    "@luminaflow",
    "next\\dist",
    "next/dist",
    "tsx\\dist",
    "tsx/dist",
    "src\\main.ts",
    "src/main.ts",
  ];
  let killed = 0;
  for (const p of procs) {
    if (p.ProcessId === process.pid) continue;
    if ((p.Name || "").toLowerCase() !== "node.exe") continue; // 只杀 node 进程
    const cmd = (p.CommandLine || "").toLowerCase();
    if (!hasRepoRoot(cmd)) continue;
    if (!MARKERS.some((m) => cmd.includes(m))) continue;
    console.log(`[dev] 清理孤儿栈进程 PID ${p.ProcessId}`);
    spawnSync("taskkill", ["/PID", String(p.ProcessId), "/T", "/F"], {
      stdio: "ignore",
    });
    killed++;
  }
  if (killed) {
    console.log(`[dev] 孤儿栈进程清扫完成（${killed} 个）`);
    sleepSync(2000); // 等进程真正退出、端口释放
  }
}

// 启动前两道保险：先接管在跑的旧 dev 栈，再清扫强杀残留的孤儿栈进程
const procs = listAllProcesses();
takeoverExistingDevStack(procs);
sweepOrphanStackProcesses(procs);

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
  {
    name: "api",
    cwd: path.join(REPO_ROOT, "apps", "api"),
    args: [path.join(REPO_ROOT, "apps", "api", "node_modules", "tsx", "dist", "cli.mjs"), "watch", "src/main.ts"],
  },
  {
    name: "worker",
    cwd: path.join(REPO_ROOT, "apps", "worker"),
    args: [path.join(REPO_ROOT, "apps", "worker", "node_modules", "tsx", "dist", "cli.mjs"), "watch", "src/main.ts"],
  },
  {
    name: "web",
    cwd: path.join(REPO_ROOT, "apps", "web"),
    args: [path.join(REPO_ROOT, "apps", "web", "node_modules", "next", "dist", "bin", "next"), "dev"],
  },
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

/** 等服务真正可用，而不是仅确认子进程已经拉起。 */
async function waitForHealthy({ name, url }) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastError = "尚未响应";
  while (!stopping && Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(5000),
      });
      await response.text(); // 消费响应体，避免连接资源残留
      if (response.ok) {
        console.log(`[dev] ${name} 健康检查通过（${url}）`);
        return true;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!stopping) {
    console.error(
      `[dev] ${name} 健康检查未在 ${READY_TIMEOUT_MS / 1000}s 内通过（${lastError}），不自动打开浏览器`
    );
  }
  return false;
}

function openBrowser(url) {
  // Windows 经 cmd start 立即返回；macOS/Linux 使用对应的系统 opener。
  const child =
    process.platform === "win32"
      ? spawn(`start "" "${url}"`, {
          shell: true,
          detached: true,
          stdio: "ignore",
        })
      : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
          detached: true,
          stdio: "ignore",
        });
  child.on("error", (error) => {
    console.error(`[dev] 浏览器自动打开失败：${error.message}，请手动访问 ${url}`);
  });
  child.unref();
}

async function openBrowserWhenReady() {
  console.log("[dev] 等待 api、worker、web 健康检查通过后自动打开浏览器...");
  const results = await Promise.all(HEALTH_TARGETS.map(waitForHealthy));
  if (stopping || !results.every(Boolean)) return;
  console.log(`[dev] 全部服务已就绪，打开 ${APP_URL}`);
  openBrowser(APP_URL);
}

// 直接以当前 Node 启动 Next/tsx CLI，不经过 pnpm.cmd / cmd 壳；
// 否则控制台关闭时每个壳都会询问 Terminate batch job，且关闭退出码会被误判成崩溃。
function start({ name, cwd, args }, state) {
  const child = spawn(process.execPath, args, { cwd, stdio: "inherit" });
  liveChildren.add(child);
  state.startedAt = Date.now();
  child.on("exit", (code) => {
    liveChildren.delete(child);
    if (stopping) return;
    if (
      code === 0 ||
      code === null ||
      (process.platform === "win32" && code === WINDOWS_CTRL_C_EXIT)
    ) {
      console.log(`[dev] ${name} 收到退出信号，停止全部进程`);
      stopAll(0);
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
      start({ name, cwd, args }, state);
    }, delay);
  });
  return child;
}

for (const p of processes) start(p, { restarts: 0, startedAt: Date.now() });
void openBrowserWhenReady();

// Windows 关闭控制台窗口会发 SIGHUP，Ctrl+C 发 SIGINT，Ctrl+Break 发 SIGBREAK；
// 统一同步杀进程树，不等子 shell 弹出 Terminate batch job，也不把关闭信号当作崩溃重启。
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));
process.on("SIGHUP", () => stopAll(0));
process.on("SIGBREAK", () => stopAll(0));
