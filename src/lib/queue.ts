import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import type {
  GenerationParams,
  GenerationTask,
  QueueStats,
} from "@/lib/types";
import { getProvider } from "@/lib/providers/registry";
import type { SubmitInput } from "@/lib/providers/types";
import { signUrl } from "@/lib/oss";

const DATA_DIR = path.join(process.cwd(), "data");
const TASKS_FILE = path.join(DATA_DIR, "tasks.json");
const VIDEOS_DIR = path.join(process.cwd(), "public", "videos");

const MAX_CONCURRENCY = Math.max(
  1,
  Number(process.env.MAX_CONCURRENCY) || 10
);
const TICK_MS = 4_000; // worker 循环节拍
// 单个任务的轮询间隔：10 并发下串行轮询，总 RPS ≈ 1，远低于远端 20 RPS 上限
const POLL_INTERVAL_MS = 10_000;

/**
 * 任务队列管理器：内存队列 + JSON 文件持久化 + 轮询 worker。
 * 通过 globalThis 持有单例，避免 dev 模式 HMR 产生多个 worker。
 */
class QueueManager {
  private tasks = new Map<string, GenerationTask>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private loaded = false;

  /** 初始化：加载持久化任务、启动 worker（幂等） */
  async init() {
    if (this.loaded) return;
    this.loaded = true;
    await this.loadFromDisk();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    // 启动后立即跑一拍，尽快恢复未完成任务
    void this.tick();
  }

  private async loadFromDisk() {
    try {
      const raw = await fs.readFile(TASKS_FILE, "utf-8");
      const list = JSON.parse(raw) as GenerationTask[];
      for (const t of list) {
        // 重启后恢复：running 状态的任务继续轮询（providerTaskId 仍在）
        this.tasks.set(t.id, t);
      }
    } catch {
      // 文件不存在或损坏：从空队列开始
    }
  }

  private async saveToDisk() {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const list = [...this.tasks.values()].sort(
      (a, b) => b.createdAt - a.createdAt
    );
    await fs.writeFile(TASKS_FILE, JSON.stringify(list, null, 2), "utf-8");
  }

  /** 创建 N 个任务并入队 */
  async createTasks(
    providerName: string,
    params: GenerationParams,
    count: number
  ): Promise<GenerationTask[]> {
    const created: GenerationTask[] = [];
    for (let i = 0; i < count; i++) {
      const now = Date.now();
      const task: GenerationTask = {
        id: randomUUID(),
        provider: providerName,
        status: "queued",
        params,
        createdAt: now,
        updatedAt: now,
      };
      this.tasks.set(task.id, task);
      created.push(task);
    }
    await this.saveToDisk();
    return created;
  }

  listTasks(): GenerationTask[] {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  stats(): QueueStats {
    let running = 0;
    let queued = 0;
    for (const t of this.tasks.values()) {
      if (t.status === "running") running++;
      else if (t.status === "queued") queued++;
    }
    return { running, queued, maxConcurrency: MAX_CONCURRENCY };
  }

  /** 删除任务及本地视频文件 */
  async removeTask(id: string): Promise<boolean> {
    const task = this.tasks.get(id);
    if (!task) return false;
    this.tasks.delete(id);
    if (task.videoPath) {
      const file = path.join(
        VIDEOS_DIR,
        path.basename(task.videoPath) // 防路径穿越，只取文件名
      );
      await fs.unlink(file).catch(() => {});
    }
    await this.saveToDisk();
    return true;
  }

  private update(task: GenerationTask, patch: Partial<GenerationTask>) {
    Object.assign(task, patch, { updatedAt: Date.now() });
  }

  /** worker 主循环：提交排队任务（受并发上限约束）+ 轮询进行中任务 */
  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const { running } = this.stats();
      let slots = MAX_CONCURRENCY - running;

      // 1. 有空位则提交排队任务
      if (slots > 0) {
        const queued = this.listTasks().filter((t) => t.status === "queued");
        for (const task of queued.reverse()) {
          // reverse：先提交创建最早的
          if (slots-- <= 0) break;
          await this.submitTask(task);
        }
      }

      // 2. 串行轮询进行中的任务（合并节奏，避免打爆远端 RPS）
      const active = this.listTasks().filter((t) => t.status === "running");
      for (const task of active) {
        if (
          task.lastPollAt &&
          Date.now() - task.lastPollAt < POLL_INTERVAL_MS
        ) {
          continue;
        }
        await this.pollTask(task);
      }

      await this.saveToDisk();
    } finally {
      this.ticking = false;
    }
  }

  private async submitTask(task: GenerationTask) {
    try {
      const provider = getProvider(task.provider);
      // 任务里 media 存 OSS key，提交时现签 6 小时签名 URL（百炼需在有效期内取到）
      const input: SubmitInput = {
        ...task.params,
        media: task.params.media.map((m) => ({
          type: m.type,
          url: m.key ? signUrl(m.key, 21600) : (m.url ?? ""),
        })),
      };
      const { taskId } = await provider.submit(input);
      this.update(task, {
        providerTaskId: taskId,
        status: "running",
        remoteStatus: "PENDING",
        lastPollAt: Date.now(),
      });
    } catch (err) {
      this.update(task, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async pollTask(task: GenerationTask) {
    if (!task.providerTaskId) return;
    this.update(task, { lastPollAt: Date.now() });
    try {
      const provider = getProvider(task.provider);
      const result = await provider.poll(task.providerTaskId);
      if (result.status === "running") {
        this.update(task, { remoteStatus: "RUNNING" });
      } else if (result.status === "failed") {
        this.update(task, {
          status: "failed",
          remoteStatus: "FAILED",
          error: result.error ?? "生成失败",
        });
      } else if (result.videoUrl) {
        // 成功后立即下载到本地（远端链接仅 24 小时有效）
        try {
          const localPath = await this.downloadVideo(task.id, result.videoUrl);
          this.update(task, {
            status: "succeeded",
            remoteStatus: "SUCCEEDED",
            videoPath: localPath,
          });
        } catch (err) {
          this.update(task, {
            status: "failed",
            error: `视频下载失败：${
              err instanceof Error ? err.message : String(err)
            }`,
          });
        }
      } else {
        this.update(task, {
          status: "failed",
          error: "任务成功但未返回视频地址",
        });
      }
    } catch (err) {
      // 查询本身失败（网络抖动等）：先记录错误，任务保持 running 等待下次轮询
      this.update(task, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 下载远端视频到 public/videos/<taskId>.mp4，返回可访问路径 */
  private async downloadVideo(taskId: string, url: string): Promise<string> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.mkdir(VIDEOS_DIR, { recursive: true });
    await fs.writeFile(path.join(VIDEOS_DIR, `${taskId}.mp4`), buf);
    return `/videos/${taskId}.mp4`;
  }
}

// globalThis 单例，dev 模式热更新时不重复创建
const globalKey = "__lumina_flow_queue__";
const g = globalThis as unknown as Record<string, QueueManager | undefined>;

export function getQueue(): QueueManager {
  if (!g[globalKey]) {
    g[globalKey] = new QueueManager();
  }
  const q = g[globalKey]!;
  void q.init();
  return q;
}
