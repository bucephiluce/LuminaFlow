// BullMQ Queue / Worker 工厂与作业选项。
// 连接选项统一走 @luminaflow/server 的 createRedisOptions（含 maxRetriesPerRequest:null，
// BullMQ 硬性要求），prefix 用 queuePrefix(config)（所有队列键落在业务命名空间下）。

import { Queue, Worker, type Job, type JobsOptions, type Processor } from "bullmq";
import {
  makeJobId,
  QUEUE_NAMES,
  type AgentProgressJob,
  type AgentRunJob,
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

/** agent.run：用户消息/确认动作驱动一轮 LLM 工具循环（attempts:3，用尽挂起会话等人工） */
export function agentRunJobOpts(sessionId: number, triggerMessageId: number): JobsOptions {
  return {
    jobId: makeJobId("arun", sessionId, triggerMessageId),
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
    removeOnComplete: true,
  };
}

/**
 * agent.progress：生成任务终态推进会话 stage（条件迁移保幂等，重试安全）。
 * jobId 带结局：同一记录「失败→重试→成功」会到两个不同终态（failed/succeeded），
 * 是两次不同事件必须各入队一次（生产实测：不含结局时重试成功事件被 jobId 去重吞掉）；
 * 同结局的重复终态（如同一记录重复 failed）仍被去重（幂等语义保留）。
 */
export function agentProgressJobOpts(
  sessionId: number,
  recordId: number,
  outcome: "succeeded" | "failed" | "submit_unknown"
): JobsOptions {
  return {
    // jobId 直接拼（makeJobId 的 aprog 只收两个 id，不含结局段）
    jobId: `aprog-${sessionId}-${recordId}-${outcome}`,
    attempts: 3,
    backoff: { type: "exponential", delay: 2_000 },
    removeOnComplete: true,
  };
}

/* ==================== Queue 工厂 ==================== */

export interface WorkerQueues {
  video: Queue<VideoSubmitJob | VideoPollJob | VideoTransferJob>;
  image: Queue<ImageRunJob>;
  workflow: Queue<WorkflowStepJob>;
  outbox: Queue;
  agent: Queue<AgentRunJob | AgentProgressJob>;
}

export function createQueues(config: AppConfig): WorkerQueues {
  const connection = createRedisOptions(config);
  const prefix = queuePrefix(config);
  return {
    video: new Queue(QUEUE_NAMES.video, { connection, prefix }),
    image: new Queue(QUEUE_NAMES.image, { connection, prefix }),
    workflow: new Queue(QUEUE_NAMES.workflow, { connection, prefix }),
    outbox: new Queue(QUEUE_NAMES.outbox, { connection, prefix }),
    agent: new Queue(QUEUE_NAMES.agent, { connection, prefix }),
  };
}

export async function closeQueues(queues: WorkerQueues): Promise<void> {
  await Promise.all([
    queues.video.close(),
    queues.image.close(),
    queues.workflow.close(),
    queues.outbox.close(),
    queues.agent.close(),
  ]);
}

/* ==================== Worker 工厂 ==================== */

export interface WorkerHandlers {
  /** video 队列路由：按 job.name 分发 video.submit / video.poll / video.transfer */
  video: Processor<VideoSubmitJob | VideoPollJob | VideoTransferJob>;
  image: Processor<ImageRunJob>;
  workflow: Processor<WorkflowStepJob>;
  outbox: Processor;
  /** agent 队列路由：按 job.name 分发 agent.run / agent.progress */
  agent: Processor<AgentRunJob | AgentProgressJob>;
}

export interface WorkerSet {
  video: Worker;
  image: Worker;
  workflow: Worker;
  outbox: Worker;
  agent: Worker;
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
  const agent = new Worker(QUEUE_NAMES.agent, handlers.agent, {
    connection,
    prefix,
    concurrency: config.workerAgentConcurrency,
  });
  return {
    video,
    image,
    workflow,
    outbox,
    agent,
    all: () => [video, image, workflow, outbox, agent],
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
