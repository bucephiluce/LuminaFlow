// 测试共享工具：fake 作业控制面、静默 logger、任务工厂。
// 全部测试不依赖真实 Redis/MySQL/OSS/网络——processor 依赖的都是窄函数接口，
// 测试注入记录调用的 fake 实现即可真实跑通处理逻辑。

import type { GenerationTask } from "@luminaflow/contracts";
import type { JobControl, WorkerLogger } from "../src/common";

/** 静默 logger（child 返回自身） */
export const nullLogger: WorkerLogger = {
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
};

export interface FakeJobState<T> {
  /** moveToDelayed 收到的目标时间戳（null = 未调用） */
  delayedTo: number | null;
  /** updateData 最后一次写入的载荷 */
  updated: T | null;
}

/** 构造 fake 作业：记录 moveToDelayed / updateData 调用 */
export function fakeJob<T>(data: T, attemptsMade = 0): {
  job: JobControl<T>;
  state: FakeJobState<T>;
} {
  const state: FakeJobState<T> = { delayedTo: null, updated: null };
  const job: JobControl<T> = {
    data,
    attemptsMade,
    token: "test-token",
    async moveToDelayed(ts: number) {
      state.delayedTo = ts;
    },
    async updateData(d: T) {
      state.updated = d;
      job.data = d;
    },
  };
  return { job, state };
}

/** 生成任务工厂（缺省为视频 queued 任务） */
export function makeTask(over: Partial<GenerationTask> = {}): GenerationTask {
  return {
    id: "1",
    userId: 7,
    conversationId: 3,
    creationType: "video",
    provider: "wan30",
    status: "queued",
    params: {
      mode: "text",
      prompt: "一只猫",
      media: [],
      model: "wan3.0-video",
      resolution: "720P",
      ratio: "16:9",
      duration: 5,
      audio: false,
      promptExtend: false,
      watermark: false,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}

/** 调用记录器：包装实现并记录每次调用的参数 */
export function spy<Args extends unknown[], R>(
  impl: (...args: Args) => R
): { fn: (...args: Args) => R; calls: Args[] } {
  const calls: Args[] = [];
  return {
    calls,
    fn: (...args: Args): R => {
      calls.push(args);
      return impl(...args);
    },
  };
}

/** recordAttempt 的调用载荷（测试断言用） */
export interface AttemptCall {
  recordId: number;
  kind: string;
  status: "succeeded" | "failed";
  error?: string;
  meta?: Record<string, unknown>;
}
