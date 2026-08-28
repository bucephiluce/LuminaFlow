import { randomBytes } from "crypto";
import type {
  CreationType,
  GenerationParams,
  GenerationTask,
  ImageQuality,
  ImageSize,
  MediaRef,
  QueueStats,
  TaskStatus,
} from "@/lib/types";
import { getProvider } from "@/lib/providers/registry";
import type { SubmitInput } from "@/lib/providers/types";
import { getOss, signUrl } from "@/lib/oss";
import { getDb } from "@/lib/db";
import { getConfig } from "@/lib/config";

/** 生成产物在 OSS 的目录（video → assets/generated/videos，image → assets/generated/images） */
function generatedDir(type: "video" | "image"): string {
  return `assets/generated/${type === "video" ? "videos" : "images"}`;
}

// 并发按创作类型拆池：video 池与 image 池独立计 running、独立限流
const MAX_VIDEO_CONCURRENCY = Math.max(
  1,
  Number(getConfig().maxConcurrency) || 10
);
const MAX_IMAGE_CONCURRENCY = Math.max(
  1,
  Number(getConfig().imageMaxConcurrency) || 50
);
const TICK_MS = 4_000; // worker 循环节拍
// 单个任务的轮询间隔：10 并发下串行轮询，总 RPS ≈ 1，远低于远端 20 RPS 上限
const POLL_INTERVAL_MS = 10_000;
// 任务兜底：超过 30 分钟未完成、或连续 20 次轮询失败，置为 failed 释放并发槽
const MAX_TASK_AGE_MS = 30 * 60_000;
const MAX_POLL_FAILURES = 20;

/** generation_records 行结构（仅本文件使用的字段） */
interface TaskRow {
  id: number;
  user_id: number;
  conversation_id: number;
  creation_type: string;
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
  const creationType: CreationType =
    row.creation_type === "image" ? "image" : "video";
  // 图片任务复用 ratio/resolution 列存 imageSize/imageQuality（免表结构变更），读出时还原
  const isImage = creationType === "image";
  return {
    id: String(row.id),
    userId: row.user_id,
    conversationId: row.conversation_id,
    creationType,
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
      ratio: isImage ? "adaptive" : row.ratio,
      resolution: isImage ? "720P" : row.resolution,
      duration: row.duration,
      audio: !!row.audio,
      promptExtend: !!row.prompt_extend,
      watermark: !!row.watermark,
      seed: row.seed ?? undefined,
      ...(isImage
        ? {
            imageSize: row.ratio as ImageSize,
            imageQuality: row.resolution as ImageQuality,
          }
        : {}),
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
        // 图片任务是同步长请求，没有远端 taskId 可续传：
        // running 的一律重置为 queued 重新提交（会重新发起一次计费请求）；
        // queued 的无需处理，tick 会按创建时间自然接管
        if (task.creationType === "image" && task.status === "running") {
          task.status = "queued";
          task.providerTaskId = undefined;
          task.error = undefined;
          this.persist(task);
        }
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
    creationType: CreationType,
    providerName: string,
    params: GenerationParams,
    count: number
  ): Promise<GenerationTask[]> {
    const db = getDb();
    const created: GenerationTask[] = [];
    // 图片任务复用 ratio/resolution 列存 imageSize/imageQuality（免表结构变更）
    const isImage = creationType === "image";
    for (let i = 0; i < count; i++) {
      const [r] = await db.query(
        `INSERT INTO generation_records
         (conversation_id, user_id, creation_type, provider, mode, prompt, media,
          model, ratio, resolution, duration, audio, prompt_extend, watermark, seed, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued')`,
        [
          conversationId,
          userId,
          creationType,
          providerName,
          params.mode,
          params.prompt ?? null,
          JSON.stringify(params.media),
          params.model,
          isImage ? (params.imageSize ?? "1536x1024") : params.ratio,
          isImage ? (params.imageQuality ?? "high") : params.resolution,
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
        conversationId,
        creationType,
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

  /** 查询任务（库为准）：按用户过滤，可选按对话过滤，新→旧（LIMIT 防历史无界全量返回） */
  async listTasks(
    userId: number,
    conversationId?: number
  ): Promise<GenerationTask[]> {
    const sql = conversationId
      ? "SELECT * FROM generation_records WHERE user_id = ? AND conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 200"
      : "SELECT * FROM generation_records WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 200";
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
    // 两池合并展示（video + image 上限之和）
    return {
      running,
      queued,
      maxConcurrency: MAX_VIDEO_CONCURRENCY + MAX_IMAGE_CONCURRENCY,
    };
  }

  /** 取消 provider 侧进行中的请求（仅实现了 cancel 的 provider 有效，如 gptImage2 中止同步 fetch） */
  private cancelRemote(task: GenerationTask) {
    if (!task.providerTaskId) return;
    try {
      getProvider(task.provider).cancel?.(task.providerTaskId);
    } catch {
      // provider 未注册等异常不影响主流程
    }
  }

  /**
   * 删除任务（限本人）及产物 OSS 对象。
   * 仅终态（succeeded/failed）可删：queued/running 返回 "active"（生成中禁止删除，
   * 避免已计费任务被误删；cancelRemote 保留给兜底判死路径，此处不再触达进行中任务）。
   */
  async removeTask(
    id: string,
    userId: number
  ): Promise<"deleted" | "not_found" | "active"> {
    const db = getDb();
    const [rows] = await db.query(
      "SELECT video_path, status FROM generation_records WHERE id = ? AND user_id = ?",
      [Number(id), userId]
    );
    const row = (rows as { video_path: string | null; status: TaskStatus }[])[0];
    if (!row) return "not_found";
    if (row.status === "queued" || row.status === "running") return "active";
    await db.query(
      "DELETE FROM generation_records WHERE id = ? AND user_id = ?",
      [Number(id), userId]
    );
    const task = this.tasks.get(id);
    if (task) this.cancelRemote(task); // 防御：终态任务正常已无进行中请求，no-op
    this.tasks.delete(id);
    if (row.video_path?.startsWith("assets/")) {
      // OSS 产物对象（assets/generated/...）
      await getOss()
        .delete(row.video_path)
        .catch(() => {});
    }
    return "deleted";
  }

  /**
   * 驱逐指定对话的内存任务（删除对话时调用）。
   * queued 任务不再被提交；已提交远端的 running 任务无法取消（百炼无 cancel API，
   * 计费在 submit 时已发生），本地停止跟进、产物不再转存，避免成为孤儿对象。
   */
  evictConversation(conversationId: number): number {
    let n = 0;
    for (const [id, task] of this.tasks) {
      if (task.conversationId === conversationId) {
        this.cancelRemote(task); // 中止进行中的同步请求，释放 provider 内存
        this.tasks.delete(id);
        n++;
      }
    }
    return n;
  }

  private update(task: GenerationTask, patch: Partial<GenerationTask>) {
    Object.assign(task, patch, { updatedAt: Date.now() });
    this.persist(task);
  }

  /** worker 主循环：提交排队任务（按类型分池限流）+ 轮询进行中任务 */
  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let videoRunning = 0;
      let imageRunning = 0;
      for (const t of this.tasks.values()) {
        if (t.status !== "running") continue;
        if (t.creationType === "image") imageRunning++;
        else videoRunning++;
      }
      let videoSlots = MAX_VIDEO_CONCURRENCY - videoRunning;
      let imageSlots = MAX_IMAGE_CONCURRENCY - imageRunning;

      // 1. 有空位则提交排队任务（先提交创建最早的；两池互不占槽，跳过满池类型继续看后面的）
      const queued = [...this.tasks.values()]
        .filter((t) => t.status === "queued")
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const task of queued) {
        if (task.creationType === "image") {
          if (imageSlots <= 0) continue;
          imageSlots--;
        } else {
          if (videoSlots <= 0) continue;
          videoSlots--;
        }
        await this.submitTask(task);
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
    // 删除/驱逐竞态：tick 快照后任务可能已被移除，不再提交（避免已删任务被计费）
    if (this.tasks.get(task.id) !== task) return;
    try {
      const provider = getProvider(task.provider);
      // 任务里 media 存 OSS key，提交时现签 6 小时签名 URL（百炼需在有效期内取到）
      const input: SubmitInput = {
        ...task.params,
        media: task.params.media.map((m) => ({
          type: m.type,
          url: m.key ? signUrl(m.key, 21600) : (m.url ?? ""),
        })),
        // 图片任务：拿到 b64 立即转存 OSS 并释放内存（转存失败即任务失败；
        // 回调内做删除竞态检查，已删任务不落盘，避免产物成为孤儿对象）
        ...(task.creationType === "image"
          ? {
              onImageReady: async (b64: string): Promise<string> => {
                if (this.tasks.get(task.id) !== task) {
                  throw new Error("任务已删除，产物不再转存");
                }
                try {
                  return await this.saveImage(task, b64);
                } catch (err) {
                  throw new Error(
                    `产物转存失败：${err instanceof Error ? err.message : String(err)}`
                  );
                }
              },
            }
          : {}),
      };
      const { taskId } = await provider.submit(input);
      // submit 期间任务被删除：远端已提交（计费已发生，无法取消），本地不再跟进
      if (this.tasks.get(task.id) !== task) return;
      this.update(task, {
        providerTaskId: taskId,
        status: "running",
        remoteStatus: "PENDING",
        lastPollAt: Date.now(),
      });
    } catch (err) {
      if (this.tasks.get(task.id) !== task) return;
      this.update(task, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async pollTask(task: GenerationTask) {
    if (this.tasks.get(task.id) !== task) return; // 已被删除/驱逐
    if (!task.providerTaskId) return;
    // 兜底超时：远端任务永远不完结时置 failed，释放并发槽
    if (Date.now() - task.createdAt > MAX_TASK_AGE_MS) {
      this.cancelRemote(task); // 中止进行中的同步请求
      this.update(task, {
        status: "failed",
        error: "任务超时（超过 30 分钟未完成）",
      });
      return;
    }
    task.lastPollAt = Date.now(); // 轮询节奏仅内存态，不落库
    try {
      const provider = getProvider(task.provider);
      const result = await provider.poll(task.providerTaskId);
      task.pollFailures = 0; // 查询成功，连续失败计数清零
      if (result.status === "running") {
        // remoteStatus 无变化时不写库：否则每次 poll 都刷 updated_at（写放大，
        // 且 updatedAt 变化会让前端签名 URL 相关的刷新判断失效）
        if (task.remoteStatus !== "RUNNING") {
          this.update(task, { remoteStatus: "RUNNING" });
        }
      } else if (result.status === "failed") {
        this.update(task, {
          status: "failed",
          remoteStatus: "FAILED",
          error: result.error ?? "生成失败",
        });
      } else if (result.imagePath) {
        // 图片产物已在生成完成时经 onImageReady 落 OSS，直接引用 key
        if (this.tasks.get(task.id) !== task) return;
        this.update(task, {
          status: "succeeded",
          remoteStatus: "SUCCEEDED",
          videoPath: result.imagePath,
        });
      } else if (result.videoUrl || result.imageBase64) {
        // 轮询期间任务被删除：不再转存，避免产物成为孤儿对象
        if (this.tasks.get(task.id) !== task) return;
        // 成功后立即转存到自有 OSS（远端链接仅 24 小时有效；图片 base64 直接解码上传）
        try {
          const key = result.imageBase64
            ? await this.saveImage(task, result.imageBase64)
            : await this.saveVideo(task, result.videoUrl!);
          this.update(task, {
            status: "succeeded",
            remoteStatus: "SUCCEEDED",
            videoPath: key,
          });
        } catch (err) {
          this.update(task, {
            status: "failed",
            error: `产物转存失败：${
              err instanceof Error ? err.message : String(err)
            }`,
          });
        }
      } else {
        this.update(task, {
          status: "failed",
          error: "任务成功但未返回产物",
        });
      }
    } catch (err) {
      // 查询本身失败（网络抖动、远端任务消亡等）：累计连续失败，超限置 failed
      const failures = (task.pollFailures ?? 0) + 1;
      task.pollFailures = failures;
      const message = err instanceof Error ? err.message : String(err);
      if (failures >= MAX_POLL_FAILURES) {
        this.cancelRemote(task); // 中止进行中的同步请求
        this.update(task, {
          status: "failed",
          error: `连续 ${failures} 次查询失败，任务终止：${message}`,
        });
      } else {
        // 瞬态失败只记内存：落库会让 running 任务详情挂上误导性错误行（抖动自愈后不消）
        task.error = message;
      }
    }
  }

  /**
   * 下载远端视频并上传 OSS（按用户隔离 + 32 位随机码命名防遍历：
   * assets/generated/videos/<userId>/<rand32>.mp4），返回 OSS key。
   * 网络抖动常见，失败按 2s/4s 退避重试 3 次再判死。
   */
  private async saveVideo(task: GenerationTask, url: string): Promise<string> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) {
          await res.text().catch(() => ""); // 消费响应体，undici 连接归还池
          throw new Error(`HTTP ${res.status}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        const rand = randomBytes(16).toString("hex"); // 32 位随机码
        const key = `${generatedDir("video")}/${task.userId}/${rand}.mp4`;
        await getOss().put(key, buf);
        return key;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, attempt * 2000));
        }
      }
    }
    throw lastErr;
  }

  /**
   * 图片产物（base64）解码并上传 OSS：assets/generated/images/<userId>/<rand32>.png。
   * b64 可能带 data:image/png;base64, 前缀（解码前去除），并补齐 = padding。
   * OSS 写失败按 2s/4s 退避重试 3 次再判死（与 saveVideo 一致）。
   */
  private async saveImage(task: GenerationTask, b64: string): Promise<string> {
    let raw = b64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
    raw = raw.replace(/\s/g, "");
    const pad = raw.length % 4;
    if (pad) raw += "=".repeat(4 - pad);
    const buf = Buffer.from(raw, "base64");
    if (buf.length === 0) throw new Error("图片 base64 解码为空");
    const rand = randomBytes(16).toString("hex"); // 32 位随机码
    const key = `${generatedDir("image")}/${task.userId}/${rand}.png`;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await getOss().put(key, buf);
        return key;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, attempt * 2000));
        }
      }
    }
    throw lastErr;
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
