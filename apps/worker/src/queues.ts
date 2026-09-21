// BullMQ Queue / Worker 工厂与作业选项。
// 连接选项统一走 @luminaflow/server 的 createRedisOptions（含 maxRetriesPerRequest:null，
// BullMQ 硬性要求），prefix 用 queuePrefix(config)（所有队列键落在业务命名空间下）。

import { Queue, Worker, type Job, type JobsOptions, type Processor } from "bullmq";
import {
  makeJobId,
  QUEUE_NAMES,
  type ImageRunJob,
  type VideoPollJob,
  type VideoSubmitJob,
  type VideoTransferJob,
  type WorkflowStepJob,
} from "@luminaflow/contracts";
import {
  createRedisOptions,
  queuePrefix,
  type AppConfig,
} from "@luminaflow/server";

/* ==================== 作业选项（jobId 即幂等键，重复派发被 BullMQ 去重） ==================== */

export function videoSubmitJobOpts(recordId: number): JobsOptions {
  return {
    jobId: makeJobId("vsub", recordId),
    attempts: 1, // submit 不可自动重试（远端可能已受理计费），失败走 failed/submit_unknown
    removeOnComplete: true,
  };
}

export function videoPollJobOpts(recordId: number, delayMs = 10_000): JobsOptions {
  return {
    jobId: makeJobId("vpoll", recordId),
    attempts: 3, // 兜底：stalled/意外异常可重跑（poll 幂等）；瞬态 poll 失败走 moveToDelayed 不占 attempts
    backoff: { type: "exponential", delay: 2_000 },
    delay: delayMs,
    removeOnComplete: true,
  };
}

export function videoTransferJobOpts(recordId: number): JobsOptions {
  return {
    jobId: makeJobId("vtr", recordId),
    attempts: 3, // 对应旧 saveVideo 的 3 次重试，退避 2s/4s 由 BullMQ 承担
    backoff: { type: "exponential", delay: 2_000 },
    removeOnComplete: true,
  };
}

export function imageRunJobOpts(recordId: number): JobsOptions {
  return {
    jobId: makeJobId("img", recordId),
    attempts: 1, // stalled 即失败：同步长请求结果未知，不可自动重提（重新计费）
    removeOnComplete: true,
  };
}

export function workflowStepJobOpts(runId: number, stepKey: string): JobsOptions {
  return {
    jobId: makeJobId("wf", runId, stepKey),
    attempts: 2,
    backoff: { type: "fixed", delay: 3_000 },
    removeOnComplete: true,
  };
}

/* ==================== Queue 工厂 ==================== */

export interface WorkerQueues {
  video: Queue<VideoSubmitJob | VideoPollJob | VideoTransferJob>;
  image: Queue<ImageRunJob>;
  workflow: Queue<WorkflowStepJob>;
  outbox: Queue;
}

export function createQueues(config: AppConfig): WorkerQueues {
  const connection = createRedisOptions(config);
  const prefix = queuePrefix(config);
  return {
    video: new Queue(QUEUE_NAMES.video, { connection, prefix }),
    image: new Queue(QUEUE_NAMES.image, { connection, prefix }),
    workflow: new Queue(QUEUE_NAMES.workflow, { connection, prefix }),
    outbox: new Queue(QUEUE_NAMES.outbox, { connection, prefix }),
  };
}

export async function closeQueues(queues: WorkerQueues): Promise<void> {
  await Promise.all([
    queues.video.close(),
    queues.image.close(),
    queues.workflow.close(),
    queues.outbox.close(),
  ]);
}

/* ==================== Worker 工厂 ==================== */

export interface WorkerHandlers {
  /** video 队列路由：按 job.name 分发 video.submit / video.poll / video.transfer */
  video: Processor<VideoSubmitJob | VideoPollJob | VideoTransferJob>;
  image: Processor<ImageRunJob>;
  workflow: Processor<WorkflowStepJob>;
  outbox: Processor;
}

export interface WorkerSet {
  video: Worker;
  image: Worker;
  workflow: Worker;
  outbox: Worker;
  all(): Worker[];
}

export function createWorkers(config: AppConfig, handlers: WorkerHandlers): WorkerSet {
  const connection = createRedisOptions(config);
  const prefix = queuePrefix(config);
  const video = new Worker(QUEUE_NAMES.video, handlers.video, {
    connection,
    prefix,
    concurrency: config.workerVideoConcurrency,
  });
  const image = new Worker(QUEUE_NAMES.image, handlers.image, {
    connection,
    prefix,
    concurrency: config.workerImageConcurrency,
  });
  const workflow = new Worker(QUEUE_NAMES.workflow, handlers.workflow, {
    connection,
    prefix,
    concurrency: 5,
  });
  const outbox = new Worker(QUEUE_NAMES.outbox, handlers.outbox, {
    connection,
    prefix,
    concurrency: 1, // 派发器串行扫表即可，repeat 3s 一拍
  });
  return {
    video,
    image,
    workflow,
    outbox,
    all: () => [video, image, workflow, outbox],
  };
}

/** outbox 重复派发作业注册（BullMQ v5 Job Scheduler；schedulerId 固定，重复调用幂等更新） */
export async function registerOutboxRepeater(queues: WorkerQueues): Promise<void> {
  await queues.outbox.upsertJobScheduler(
    "outbox-dispatch",
    { every: 3_000 },
    { name: "dispatch", data: {}, opts: { removeOnComplete: true } }
  );
}

/** 提取作业载荷里的 recordId（failed 事件兜底用） */
export function jobRecordId(
  job: Job | undefined
): number | undefined {
  const d = job?.data as { recordId?: unknown } | undefined;
  return typeof d?.recordId === "number" ? d.recordId : undefined;
}
