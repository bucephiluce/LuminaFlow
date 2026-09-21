// worker 共享基础设施：作业控制面抽象、并发槽收口、常量。

import { DelayedError } from "bullmq";
import type { InflightKind } from "@luminaflow/server";

/* ==================== 常量（语义对齐旧 src/lib/queue.ts） ==================== */

/** acquire 不到槽位时的延迟重排间隔（不占执行槽空转） */
export const RESCHEDULE_DELAY_MS = 5_000;
/** 视频轮询间隔：10s（旧实现 POLL_INTERVAL_MS，串行轮询总 RPS ≈ 1，远低于远端 20 RPS 上限） */
export const VIDEO_POLL_INTERVAL_MS = 10_000;
/** 任务兜底：超过 30 分钟未完成置 failed 释放并发槽（旧 MAX_TASK_AGE_MS） */
export const MAX_TASK_AGE_MS = 30 * 60_000;
/** 连续轮询失败上限（旧 MAX_POLL_FAILURES；连续计数靠 job 载荷，成功归零） */
export const MAX_POLL_FAILURES = 20;
/** 图片同步长请求的非阻塞 poll 间隔 */
export const IMAGE_POLL_INTERVAL_MS = 2_000;
/** 图片任务兜底超龄（同步请求 5min 超时 + 5 张参考图下载余量，对齐 provider 15min 清扫上限） */
export const IMAGE_RUN_MAX_MS = 15 * 60_000;
/** video.transfer 最大尝试次数（与 queues.ts 的 attempts:3 一致；2s/4s 退避由 BullMQ 承担） */
export const VIDEO_TRANSFER_MAX_ATTEMPTS = 3;
/** workflow.step 最大尝试次数（与 queues.ts 的 attempts:2 一致） */
export const WORKFLOW_STEP_MAX_ATTEMPTS = 2;
/** agent.run 最大尝试次数（与 queues.ts 的 attempts:3 一致；用尽后挂起会话等人工） */
export const AGENT_RUN_MAX_ATTEMPTS = 3;

/** media key 签名 URL 有效期：6 小时（百炼需在有效期内取到素材，与旧实现一致） */
export const MEDIA_SIGN_EXPIRES_S = 21600;

/* ==================== 作业控制面 ==================== */

/**
 * processor 依赖的最小作业控制面（BullMQ Job 结构兼容；测试用 fake 注入）。
 * 只声明真正用到的成员，processor 单测不必构造完整 BullMQ Job。
 */
export interface JobControl<T> {
  data: T;
  attemptsMade: number;
  token?: string;
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
  updateData(data: T): Promise<void>;
}

/**
 * 延迟重排当前作业（同 jobId 原位延迟，不占执行槽空转）。
 * 为什么不能 queue.add 同 jobId 重排：当前作业还处于 active 状态，BullMQ 的
 * jobId 去重会让 add 直接返回现有作业而不新建延迟作业；moveToDelayed +
 * DelayedError 是把「正在执行的作业」放回延迟队列的标准模式，jobId 不变、
 * attemptsMade 不增加，重复派发去重语义保持。
 */
export async function redispatchLater<T>(
  job: JobControl<T>,
  delayMs: number,
  data?: T
): Promise<never> {
  if (data !== undefined) await job.updateData(data);
  await job.moveToDelayed(Date.now() + delayMs, job.token);
  throw new DelayedError();
}

/* ==================== 并发槽收口 ==================== */

export interface SlotReleaser {
  release(kind: InflightKind): Promise<void>;
}

/**
 * 并发槽守卫：acquire 之后每个终态路径恰好 release 一次。
 * 视频任务的槽由 submit acquire 后经 poll → transfer 逐级转交，谁走到终态谁
 * release；SlotGuard 保证同一 processor 内重复经过 release 点时只释放一次。
 */
export class SlotGuard {
  private released = false;

  constructor(
    private readonly limiter: SlotReleaser,
    private readonly kind: InflightKind
  ) {}

  async releaseOnce(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.limiter.release(this.kind);
  }
}

/** 错误消息提取（unknown → string） */
export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * worker 侧最小日志接口（结构兼容 pino Logger，但不依赖 pino 包——
 * pino 是 @luminaflow/server 的依赖，worker 直接 import 属于幽灵依赖）。
 * 所有 processor/基础设施只依赖本接口，测试可注入静默 fake。
 */
export type LogFn = {
  (obj: Record<string, unknown>, msg?: string): void;
  (msg: string): void;
};

export interface WorkerLogger {
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  child(bindings: Record<string, unknown>): WorkerLogger;
}
