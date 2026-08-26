import { promises as fs } from "fs";
import path from "path";
import type {
  GenerationParams,
  GenerationTask,
  MediaRef,
  QueueStats,
  TaskStatus,
} from "@/lib/types";
import { getProvider } from "@/lib/providers/registry";
import type { SubmitInput } from "@/lib/providers/types";
import { getOss, signUrl } from "@/lib/oss";
import { getDb } from "@/lib/db";
import { getConfig } from "@/lib/config";

const VIDEOS_DIR = path.join(process.cwd(), "public", "videos");

/** 生成产物在 OSS 的目录（video → assets/generated/videos，为后续生图预留 images） */
function generatedDir(type: "video" | "image"): string {
  return `assets/generated/${type === "video" ? "videos" : "images"}`;
}

const MAX_CONCURRENCY = Math.max(
  1,
  Number(getConfig().maxConcurrency) || 10
);
const TICK_MS = 4_000; // worker 循环节拍
// 单个任务的轮询间隔：10 并发下串行轮询，总 RPS ≈ 1，远低于远端 20 RPS 上限
const POLL_INTERVAL_MS = 10_000;

/** generation_records 行结构（仅本文件使用的字段） */
interface TaskRow {
  id: number;
  user_id: number;
  provider: string;
  provider_task_id: string | null;
  status: TaskStatus;
  mode: GenerationParams["mode"];
  prompt: string | null;
  media: string | MediaRef[] | null;
  model: GenerationParams["model"];
  ratio: GenerationParams["ratio"];
  resolution: GenerationParams["resolution"];
  duration: number;
  audio: number;
  prompt_extend: number;
  watermark: number;
  seed: number | null;
  video_path: string | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toMs(d: Date | string): number {
  return d instanceof Date ? d.getTime() : new Date(d).getTime();
}

function rowToTask(row: TaskRow): GenerationTask {
  return {
    id: String(row.id),
    userId: row.user_id,
    provider: row.provider,
    providerTaskId: row.provider_task_id ?? undefined,
    status: row.status,
    params: {
      mode: row.mode,
      prompt: row.prompt ?? undefined,
      media:
        typeof row.media === "string"
          ? (JSON.parse(row.media) as MediaRef[])
          : (row.media ?? []),
      model: row.model,
      ratio: row.ratio,
      resolution: row.resolution,
      duration: row.duration,
      audio: !!row.audio,
      promptExtend: !!row.prompt_extend,
      watermark: !!row.watermark,
      seed: row.seed ?? undefined,
    },
    videoPath: row.video_path ?? undefined,
    error: row.error ?? undefined,
    createdAt: toMs(row.created_at),
    updatedAt: toMs(row.updated_at),
  };
}

/**
 * 任务队列管理器：内存持有活跃任务（worker 用），MySQL generation_records 为持久层。
 * 通过 globalThis 持有单例，避免 dev 模式 HMR 产生多个 worker。
 */
class QueueManager {
  private tasks = new Map<string, GenerationTask>(); // 仅活跃任务（queued/running）
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private loaded = false;

  /** 初始化：从库恢复未完成任务、启动 worker（幂等） */
  async init() {
    if (this.loaded) return;
    this.loaded = true;
    await this.recover();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    // 启动后立即跑一拍，尽快恢复未完成任务
    void this.tick();
  }

  /** 重启恢复：queued/running 记录重建内存任务继续流程（provider_task_id 仍在） */
  private async recover() {
    try {
      const [rows] = await getDb().query(
        "SELECT * FROM generation_records WHERE status IN ('queued','running')"
      );
      for (const row of rows as TaskRow[]) {
        const task = rowToTask(row);
        this.tasks.set(task.id, task);
      }
    } catch (err) {
      console.error("[queue] 恢复未完成任务失败：", err);
    }
  }

  /** 状态写回数据库（fire-and-forget，不让 worker 阻塞在 IO 上） */
  private persist(task: GenerationTask) {
    void getDb()
      .query(
        `UPDATE generation_records
         SET status=?, provider_task_id=?, video_path=?, error=? WHERE id=?`,
        [
          task.status,
          task.providerTaskId ?? null,
          task.videoPath ?? null,
          task.error ?? null,
          Number(task.id),
        ]
      )
      .catch((err) => console.error("[queue] 写回任务状态失败：", err));
  }

  /** 创建 N 个任务并入队（INSERT 落库，id 用自增 id） */
  async createTasks(
    userId: number,
    conversationId: number,
    providerName: string,
    params: GenerationParams,
    count: number
  ): Promise<GenerationTask[]> {
    const db = getDb();
    const created: GenerationTask[] = [];
    for (let i = 0; i < count; i++) {
      const [r] = await db.query(
        `INSERT INTO generation_records
         (conversation_id, user_id, creation_type, provider, mode, prompt, media,
          model, ratio, resolution, duration, audio, prompt_extend, watermark, seed, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued')`,
        [
          conversationId,
          userId,
          "video",
          providerName,
          params.mode,
          params.prompt ?? null,
          JSON.stringify(params.media),
          params.model,
          params.ratio,
          params.resolution,
          params.duration,
          params.audio ? 1 : 0,
          params.promptExtend ? 1 : 0,
          params.watermark ? 1 : 0,
          params.seed ?? null,
        ]
      );
      const id = (r as { insertId: number }).insertId;
      const now = Date.now();
      const task: GenerationTask = {
        id: String(id),
        userId,
        provider: providerName,
        status: "queued",
        params,
        createdAt: now,
        updatedAt: now,
      };
      this.tasks.set(task.id, task);
      created.push(task);
    }
    // 触动对话的 updated_at，让对话列表按最近活动排序
    await db
      .query("UPDATE conversations SET updated_at = NOW() WHERE id = ?", [
        conversationId,
      ])
      .catch(() => {});
    return created;
  }

  /** 查询任务（库为准）：按用户过滤，可选按对话过滤，新→旧 */
  async listTasks(
    userId: number,
    conversationId?: number
  ): Promise<GenerationTask[]> {
    const sql = conversationId
      ? "SELECT * FROM generation_records WHERE user_id = ? AND conversation_id = ? ORDER BY created_at DESC, id DESC"
      : "SELECT * FROM generation_records WHERE user_id = ? ORDER BY created_at DESC, id DESC";
    const args = conversationId ? [userId, conversationId] : [userId];
    const [rows] = await getDb().query(sql, args);
    return (rows as TaskRow[]).map(rowToTask);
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

  /** 删除任务（限本人）及产物（OSS 对象或历史本地文件） */
  async removeTask(id: string, userId: number): Promise<boolean> {
    const db = getDb();
    const [rows] = await db.query(
      "SELECT video_path FROM generation_records WHERE id = ? AND user_id = ?",
      [Number(id), userId]
    );
    const row = (rows as { video_path: string | null }[])[0];
    if (!row) return false;
    await db.query(
      "DELETE FROM generation_records WHERE id = ? AND user_id = ?",
      [Number(id), userId]
    );
    this.tasks.delete(id);
    if (row.video_path?.startsWith("assets/")) {
      // OSS 产物对象（assets/generated/...）
      await getOss()
        .delete(row.video_path)
        .catch(() => {});
    } else if (row.video_path?.startsWith("/videos/")) {
      // 历史本地文件（迁移前的旧数据）
      const file = path.join(
        VIDEOS_DIR,
        path.basename(row.video_path) // 防路径穿越，只取文件名
      );
      await fs.unlink(file).catch(() => {});
    }
    return true;
  }

  private update(task: GenerationTask, patch: Partial<GenerationTask>) {
    Object.assign(task, patch, { updatedAt: Date.now() });
    this.persist(task);
  }

  /** worker 主循环：提交排队任务（受并发上限约束）+ 轮询进行中任务 */
  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const { running } = this.stats();
      let slots = MAX_CONCURRENCY - running;

      // 1. 有空位则提交排队任务（先提交创建最早的）
      if (slots > 0) {
        const queued = [...this.tasks.values()]
          .filter((t) => t.status === "queued")
          .sort((a, b) => a.createdAt - b.createdAt);
        for (const task of queued) {
          if (slots-- <= 0) break;
          await this.submitTask(task);
        }
      }

      // 2. 串行轮询进行中的任务（合并节奏，避免打爆远端 RPS）
      const active = [...this.tasks.values()].filter(
        (t) => t.status === "running"
      );
      for (const task of active) {
        if (
          task.lastPollAt &&
          Date.now() - task.lastPollAt < POLL_INTERVAL_MS
        ) {
          continue;
        }
        await this.pollTask(task);
      }

      // 3. 清理内存中已完结的任务（库里有终态记录，内存无需保留）
      for (const [id, task] of this.tasks) {
        if (task.status === "succeeded" || task.status === "failed") {
          this.tasks.delete(id);
        }
      }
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
    task.lastPollAt = Date.now(); // 轮询节奏仅内存态，不落库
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
        // 成功后立即转存到自有 OSS（远端链接仅 24 小时有效）
        try {
          const key = await this.saveVideo(task, result.videoUrl);
          this.update(task, {
            status: "succeeded",
            remoteStatus: "SUCCEEDED",
            videoPath: key,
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

  /** 下载远端视频并上传 OSS（按用户隔离：assets/generated/videos/<userId>/<taskId>.mp4），返回 OSS key */
  private async saveVideo(task: GenerationTask, url: string): Promise<string> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const key = `${generatedDir("video")}/${task.userId}/${task.id}.mp4`;
    await getOss().put(key, buf);
    return key;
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
