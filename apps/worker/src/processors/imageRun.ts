// image.run 处理器：对应旧 queue.ts 的 submitTask + pollTask（图片分支，一体执行）。
// 语义迁移要点：
// - gptImage2 是「同步长请求包装的非阻塞 poll」：submit 启动请求即返回本地 taskId，
//   结局在 provider 进程内存里，poll 只是查内存。因此本作业 submit 后必须留在原地
//   每 2s 查一次直到结局——期间持续持有 Worker 执行槽。这与视频的「延迟 10s 重新
//   入队轮询」有本质差异：视频结局在远端（任何进程可查），图片结局在本进程内存
//   （离开本作业就取不到，重启即丢，故恢复扫描把 image running 一律置 submit_unknown）。
// - onImageReady：拿到 b64 先查库任务仍 queued/running 才转存 OSS（删除竞态检查，
//   已删任务不落盘，防孤儿对象）；转存失败即任务失败（经 provider 包装为 failed 结局）。
// - 错误分类：errorKind === "network"（无响应，可能已计费）→ submit_unknown；
//   http/local → failed。submit 阶段抛错同理（hasHttpResponse 判定）。

import type { GenerationTask, ImageRunJob } from "@luminaflow/contracts";
import {
  hasHttpResponse,
  type PollResult,
  type SubmitInput,
  type SubmitResult,
} from "@luminaflow/server";
import type { WorkerLogger } from "../common";
import {
  errMsg,
  IMAGE_POLL_INTERVAL_MS,
  IMAGE_RUN_MAX_MS,
  redispatchLater,
  RESCHEDULE_DELAY_MS,
  SlotGuard,
  type JobControl,
} from "../common";

export interface ImageRunDeps {
  getTask(recordId: number): Promise<GenerationTask | null>;
  acquire(): Promise<boolean>;
  release(): Promise<void>;
  submit(providerName: string, input: SubmitInput): Promise<SubmitResult>;
  poll(providerName: string, taskId: string): Promise<PollResult>;
  cancel(providerName: string, taskId: string): void;
  signMedia(key: string): string;
  markRunning(recordId: number, providerTaskId: string): Promise<boolean>;
  succeedTransfer(recordId: number, key: string, imagePaths?: string[]): Promise<boolean>;
  failTask(recordId: number, error: string): Promise<boolean>;
  markSubmitUnknown(recordId: number, error: string): Promise<boolean>;
  saveImage(userId: number, b64: string): Promise<string>;
  deleteObject(key: string): Promise<void>;
  recordAttempt(input: {
    recordId: number;
    kind: string;
    status: "succeeded" | "failed";
    error?: string;
    meta?: Record<string, unknown>;
  }): Promise<void>;
  /**
   * Agent 终态钩子：本处理器把任务推进到终态（succeeded/failed/submit_unknown）
   * 且条件 UPDATE 判赢后调用。main 注入「投 agent.progress」；task.agentSessionId
   * 为空时 main 侧为 no-op，这里无条件上报。
   */
  onTerminal?(task: GenerationTask, outcome: "succeeded" | "failed" | "submit_unknown"): Promise<void>;
  sleep(ms: number): Promise<void>;
  logger: WorkerLogger;
}

export function createImageRunProcessor(deps: ImageRunDeps) {
  return async function process(job: JobControl<ImageRunJob>): Promise<void> {
    const { recordId } = job.data;
    const log = deps.logger.child({ taskId: recordId, job: "image.run" });

    const task = await deps.getTask(recordId);
    if (!task || task.status !== "queued") {
      log.info({ status: task?.status ?? null }, "[image.run] 任务非 queued，丢弃");
      return;
    }

    if (!(await deps.acquire())) {
      log.info("[image.run] 无可用在途槽，延迟重排");
      await redispatchLater(job, RESCHEDULE_DELAY_MS); // 不返回
    }

    const slot = new SlotGuard({ release: () => deps.release() }, "image");
    try {
      const input: SubmitInput = {
        ...task.params,
        media: task.params.media.map((m) => ({
          type: m.type,
          url: m.key ? deps.signMedia(m.key) : (m.url ?? ""),
        })),
        // 拿到 b64 立即转存 OSS 并释放内存（转存失败即任务失败）；
        // 回调内做删除竞态检查：任务已删/已离开跃迁态则不落盘，防孤儿对象
        onImageReady: async (b64: string): Promise<string> => {
          const cur = await deps.getTask(recordId);
          if (!cur || (cur.status !== "queued" && cur.status !== "running")) {
            throw new Error("任务已删除，产物不再转存");
          }
          try {
            return await deps.saveImage(task.userId, b64);
          } catch (err) {
            throw new Error(`产物转存失败：${errMsg(err)}`);
          }
        },
        onImagesReady: async (images: string[]): Promise<string[]> => {
          const cur = await deps.getTask(recordId);
          if (!cur || (cur.status !== "queued" && cur.status !== "running")) {
            throw new Error("任务已删除，产物不再转存");
          }
          const keys: string[] = [];
          try {
            for (const image of images) keys.push(await deps.saveImage(task.userId, image));
            return keys;
          } catch (err) {
            await Promise.all(keys.map((key) => deps.deleteObject(key).catch(() => {})));
            throw new Error(`产物转存失败：${errMsg(err)}`);
          }
        },
      };

      const { taskId } = await deps.submit(task.provider, input);

      const won = await deps.markRunning(recordId, taskId);
      if (!won) {
        // submit 期间任务被删/状态已变：中止进行中的同步请求（防结局滞留内存），不再跟进
        deps.cancel(task.provider, taskId);
        await deps.recordAttempt({
          recordId,
          kind: "image.run",
          status: "succeeded",
          meta: { provider_task_id: taskId, orphaned: true },
        });
        log.warn("[image.run] submit 成功但任务已变更，已中止远端请求");
        await slot.releaseOnce();
        return;
      }

      // 同步长请求的非阻塞 poll：每 2s 查一次结局，期间持续持有 Worker 槽（见文件头注释）
      const deadline = Date.now() + IMAGE_RUN_MAX_MS;
      for (;;) {
        await deps.sleep(IMAGE_POLL_INTERVAL_MS);
        const result = await deps.poll(task.provider, taskId);

        if (result.status === "running") {
          if (Date.now() > deadline) {
            // 兜底超时：中止请求、判死释放槽（对齐旧 30 分钟兜底语义，图片给 15 分钟）
            deps.cancel(task.provider, taskId);
            const error = "任务超时（超过 15 分钟未完成）";
            if (await deps.failTask(recordId, error)) await deps.onTerminal?.(task, "failed");
            await deps.recordAttempt({ recordId, kind: "image.run", status: "failed", error });
            log.warn("[image.run] 任务超龄，置 failed");
            await slot.releaseOnce();
            return;
          }
          continue;
        }

        if (result.status === "failed") {
          const error = result.error ?? "生成失败";
          if (result.errorKind === "network") {
            // 无响应（超时/断连）：可能已受理计费，禁止自动重试
            if (await deps.markSubmitUnknown(recordId, `提交结果未知：${error}`)) {
              await deps.onTerminal?.(task, "submit_unknown");
            }
          } else {
            // http（收到响应）/ local（本地转存失败等）：确定判死
            if (await deps.failTask(recordId, error)) await deps.onTerminal?.(task, "failed");
          }
          await deps.recordAttempt({ recordId, kind: "image.run", status: "failed", error });
          log.warn({ error, errorKind: result.errorKind }, "[image.run] 生成失败");
          await slot.releaseOnce();
          return;
        }

        // succeeded：单图/多图均先落 OSS；imageBase64/imagesBase64 是回调缺失兜底
        const keys = result.imagePaths
          ? [...result.imagePaths]
          : result.imagePath
            ? [result.imagePath]
            : [];
        const images = result.imagesBase64 ??
          (result.imageBase64 ? [result.imageBase64] : []);
        if (keys.length === 0 && images.length > 0) {
          try {
            for (const image of images) keys.push(await deps.saveImage(task.userId, image));
          } catch (err) {
            await Promise.all(keys.map((key) => deps.deleteObject(key).catch(() => {})));
            const error = `产物转存失败：${errMsg(err)}`;
            if (await deps.failTask(recordId, error)) await deps.onTerminal?.(task, "failed");
            await deps.recordAttempt({ recordId, kind: "image.run", status: "failed", error });
            await slot.releaseOnce();
            return;
          }
        }
        const key = keys[0];
        if (!key) {
          const error = "任务成功但未返回产物";
          if (await deps.failTask(recordId, error)) await deps.onTerminal?.(task, "failed");
          await deps.recordAttempt({ recordId, kind: "image.run", status: "failed", error });
          await slot.releaseOnce();
          return;
        }
        const ok = await deps.succeedTransfer(recordId, key, keys);
        if (!ok) {
          // 条件 UPDATE 0 行：任务已删/已终态——删除全部孤儿对象
          await Promise.all(keys.map((item) => deps.deleteObject(item).catch(() => {})));
          await deps.recordAttempt({
            recordId,
            kind: "image.run",
            status: "succeeded",
            meta: { key, keys, orphaned: true },
          });
          log.warn("[image.run] 任务已变更，已清理孤儿对象");
          await slot.releaseOnce();
          return;
        }
        await deps.recordAttempt({
          recordId,
          kind: "image.run",
          status: "succeeded",
          meta: { key, keys },
        });
        log.info({ key, count: keys.length }, "[image.run] 生成成功");
        await deps.onTerminal?.(task, "succeeded"); // succeedTransfer 已判赢（上面 ok=true）
        await slot.releaseOnce();
        return;
      }
    } catch (err) {
      const message = errMsg(err);
      if (hasHttpResponse(err)) {
        if (await deps.failTask(recordId, `提交失败：${message}`)) {
          await deps.onTerminal?.(task, "failed");
        }
      } else {
        if (await deps.markSubmitUnknown(recordId, `提交结果未知：${message}`)) {
          await deps.onTerminal?.(task, "submit_unknown");
        }
      }
      await deps.recordAttempt({ recordId, kind: "image.run", status: "failed", error: message });
      log.warn({ err: message }, "[image.run] 执行失败");
      await slot.releaseOnce();
    }
  };
}
