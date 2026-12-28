// Worker 入口：装配配置/DB/Redis/OSS/provider/在途信号量，注册 BullMQ Worker，
// 启动恢复扫描 + 发件箱重复派发 + 健康检查，处理优雅退出。
//
// 启动顺序（依赖方向）：
//   getConfig → logger → db pool → redis → oss/signUrl → providerRegistry →
//   inflightLimiter → reconcileFromDb（自愈崩溃泄漏）→ 恢复扫描 → 注册 Worker →
//   outbox 重复作业 → 健康检查 HTTP。
//
// Redis 可用性：BullMQ Worker 本身依赖 Redis——Redis 挂掉时 Worker 报错并自动
// 重连，进程不会静默退化为内存执行（本就无内存队列）；发件箱里的 pending 事件
// 保持待派发，恢复后由 outbox 派发器自动补偿。

import type { Job } from "bullmq";
import {
  acquireSessionRun,
  appendAgentMessage,
  buildAgentTools,
  closeDbPool,
  createAgentChatModel,
  createDbPool,
  createInflightLimiter,
  createLogger,
  createOssClient,
  createProviderRegistry,
  createRedis,
  createSignUrl,
  failAgentSession,
  failTask,
  fetchPendingOutbox,
  getAgentSession,
  getConfig,
  getTaskById,
  recoverAgentSession,
  listAgentMessages,
  listSessionTasks,
  markOutboxDispatched,
  markOutboxFailed,
  markRunning,
  markSessionDone,
  markSubmitUnknown,
  mergeSessionContext,
  readSkill,
  releaseSessionRun,
  runAgentToolLoop,
  succeedTransfer,
  summarizeMessages,
  transitionSessionStage,
  updateSessionStage,
  updateSessionSummary,
  type DbPool,
  type InflightLimiter,
} from "@luminaflow/server";
import type { WorkerLogger } from "./common";
import { errMsg, MEDIA_SIGN_EXPIRES_S, sleep } from "./common";
import {
  ensureStepRunning,
  bumpStepAttempts,
  failStepRun,
  failWorkflowRun,
  getStepRun,
  getWorkflowRun,
  insertTaskAttempt,
  succeedStepRun,
  succeedWorkflowRun,
} from "./db";
import { startHealthServer } from "./health";
import { createMediaStore } from "./media";
import {
  createImageRunProcessor,
  type ImageRunDeps,
} from "./processors/imageRun";
import {
  createAgentProgressProcessor,
  type AgentProgressDeps,
} from "./processors/agentProgress";
import {
  createAgentRunProcessor,
  type AgentRunDeps,
} from "./processors/agentRun";
import {
  createOutboxDispatchProcessor,
  type OutboxDispatchDeps,
} from "./processors/outboxDispatch";
import {
  createVideoPollProcessor,
  type VideoPollDeps,
} from "./processors/videoPoll";
import {
  createVideoSubmitProcessor,
  type VideoSubmitDeps,
} from "./processors/videoSubmit";
import {
  createVideoTransferProcessor,
  type VideoTransferDeps,
} from "./processors/videoTransfer";
import {
  createWorkflowStepProcessor,
  type WorkflowStepDeps,
} from "./processors/workflowStep";
import {
  closeQueues,
  createQueues,
  createWorkers,
  agentProgressJobOpts,
  agentRunJobOpts,
  imageRunJobOpts,
  jobRecordId,
  registerOutboxRepeater,
  videoPollJobOpts,
  videoSubmitJobOpts,
  videoTransferJobOpts,
  workflowStepJobOpts,
  type WorkerQueues,
  type WorkerSet,
} from "./queues";
import { INTERRUPTED_MESSAGE, recoverOnStartup } from "./recover";

/** 优雅退出等待在途作业的上限：图片同步长请求最多等 60s 后强退 */
const SHUTDOWN_TIMEOUT_MS = 60_000;

/** stalled / 意外终败兜底：attempts 用尽的作业在 failed 事件里收口任务状态并释放槽位 */
function attachFailureFallback(
  workers: WorkerSet,
  deps: { db: DbPool; limiter: InflightLimiter; logger: WorkerLogger }
): void {
  const { db, limiter, logger } = deps;

  const settle = async (
    job: Job | undefined,
    err: Error,
    kind: "video" | "image"
  ) => {
    const recordId = jobRecordId(job);
    if (recordId === undefined || !job) return;
    const log = logger.child({ taskId: recordId, jobName: job.name, jobId: job.id });
    try {
      if (job.name === "video.submit" || job.name === "image.run") {
        // attempts:1 的作业走到 failed 事件 = stalled（Worker 重启中断）或意外异常：
        // 提交结果未知（可能已受理计费），置 submit_unknown 等人工核实。
        // 条件 UPDATE 赢了才释放槽（processor 已正常处理的不会命中，恰好一次）
        const won = await markSubmitUnknown(db, recordId, INTERRUPTED_MESSAGE);
        if (won) await limiter.release(kind);
        log.warn({ err: errMsg(err) }, "[fallback] 作业异常终止，任务置 submit_unknown");
      } else if (job.name === "video.transfer" && job.attemptsMade >= 3) {
        // 兜底：processor 内已处理正常终败（不抛错），这里是意外异常路径
        const won = await failTask(db, recordId, `产物转存失败：${errMsg(err)}`);
        if (won) await limiter.release("video");
        log.warn({ err: errMsg(err) }, "[fallback] 转存作业终败，任务置 failed");
      } else if (job.name === "video.poll" && job.attemptsMade >= 3) {
        const won = await failTask(db, recordId, `轮询异常终止：${errMsg(err)}`);
        if (won) await limiter.release("video");
        log.warn({ err: errMsg(err) }, "[fallback] 轮询作业终败，任务置 failed");
      }
    } catch (settleErr) {
      log.error({ err: errMsg(settleErr) }, "[fallback] 终态收口失败");
    }
  };

  workers.video.on("failed", (job, err) => void settle(job, err, "video"));
  workers.image.on("failed", (job, err) => void settle(job, err, "image"));
  workers.video.on("error", (err) =>
    logger.error({ err: errMsg(err) }, "[worker] 视频队列 Worker 错误（Redis 连接将自动重试）")
  );
  workers.image.on("error", (err) =>
    logger.error({ err: errMsg(err) }, "[worker] 图片队列 Worker 错误（Redis 连接将自动重试）")
  );
  // agent.run 的终败收口在 processor 内做（attempts 用尽挂起会话），这里只接 Worker 级错误
  workers.agent.on("error", (err) =>
    logger.error({ err: errMsg(err) }, "[worker] Agent 队列 Worker 错误（Redis 连接将自动重试）")
  );
}

async function main(): Promise<void> {
  const config = getConfig();
  const logger = createLogger("worker", config.logLevel);
  logger.info("[main] worker 启动中");

  // ── 基础设施 ──
  const db = createDbPool(config);
  const redis = createRedis(config);
  const oss = createOssClient(config);
  const signUrl = createSignUrl(oss);
  const providers = createProviderRegistry(config, logger);
  const limiter = createInflightLimiter(redis, config);
  const mediaStore = createMediaStore(oss);

  // gptImage2 结局清扫：provider 实例定期 sweep（超时未取走的 entry 中止清除）
  const sweepTimer = setInterval(() => {
    for (const p of providers.list()) {
      (p as { sweep?: () => void }).sweep?.();
    }
  }, 60_000);
  sweepTimer.unref();

  // ── 崩溃泄漏自愈：以库里 running 实际计数重置全局在途信号量 ──
  const counts = await limiter.reconcileFromDb(db);
  logger.info({ counts }, "[main] 在途信号量已按库中 running 计数重置");

  // ── 队列与处理器装配 ──
  const queues: WorkerQueues = createQueues(config);

  const enqueueVideoSubmit = (recordId: number) =>
    queues.video
      .add("video.submit", { recordId }, videoSubmitJobOpts(recordId))
      .then(() => {});
  const enqueueVideoPoll = (recordId: number) =>
    queues.video
      .add("video.poll", { recordId, pollCount: 0 }, videoPollJobOpts(recordId))
      .then(() => {});
  const enqueueImageRun = (recordId: number) =>
    queues.image
      .add("image.run", { recordId }, imageRunJobOpts(recordId))
      .then(() => {});
  const enqueueWorkflowStep = (runId: number, stepKey: string) =>
    queues.workflow
      .add("workflow.step", { runId, stepKey }, workflowStepJobOpts(runId, stepKey))
      .then(() => {});
  const enqueueAgentRun = (sessionId: number, triggerMessageId: number) =>
    queues.agent
      .add("agent.run", { sessionId, triggerMessageId }, agentRunJobOpts(sessionId, triggerMessageId))
      .then(() => {});

  /**
   * Agent 终态钩子（四个生成任务处理器共用）：任务到终态且 agent_session_id 非空时
   * 投 agent.progress（jobId aprog-<sessionId>-<recordId> 幂等，重复投递被 BullMQ 去重）。
   * 投递失败只记日志：任务本身已终态，下次 worker 重启的恢复扫描不覆盖此钩子——
   * 故这里失败时告警级别，需人工排查（极端情况：会话停在 *_generating 可人工 fail）。
   */
  const onAgentTerminal = (
    task: { id: string; agentSessionId?: number | null },
    outcome: "succeeded" | "failed" | "submit_unknown"
  ) =>
    task.agentSessionId
      ? queues.agent
          .add(
            "agent.progress",
            { sessionId: task.agentSessionId, recordId: Number(task.id) },
            agentProgressJobOpts(task.agentSessionId, Number(task.id), outcome)
          )
          .then(() => {})
          .catch((err) =>
            logger.warn(
              { err: errMsg(err), recordId: task.id, sessionId: task.agentSessionId },
              "[main] agent.progress 投递失败"
            )
          )
      : Promise.resolve();

  const recordAttempt = (input: {
    recordId: number;
    kind: string;
    status: "succeeded" | "failed";
    error?: string;
    meta?: Record<string, unknown>;
  }) => insertTaskAttempt(db, input);

  const videoSubmitDeps: VideoSubmitDeps = {
    getTask: (id) => getTaskById(db, id),
    acquire: () => limiter.acquire("video"),
    release: () => limiter.release("video"),
    submit: (name, input) => providers.get(name).submit(input),
    signMedia: (key) => signUrl(key, MEDIA_SIGN_EXPIRES_S),
    markRunning: (id, tid) => markRunning(db, id, tid),
    failTask: (id, error) => failTask(db, id, error),
    markSubmitUnknown: (id, error) => markSubmitUnknown(db, id, error),
    recordAttempt,
    enqueuePoll: enqueueVideoPoll,
    onTerminal: onAgentTerminal,
    logger,
  };

  const videoPollDeps: VideoPollDeps = {
    getTask: (id) => getTaskById(db, id),
    release: () => limiter.release("video"),
    poll: (name, tid) => providers.get(name).poll(tid),
    failTask: (id, error) => failTask(db, id, error),
    recordAttempt,
    enqueueTransfer: (recordId, videoUrl, sampleId) =>
      queues.video
        .add(
          "video.transfer",
          { recordId, videoUrl, ...(sampleId ? { sampleId } : {}) },
          videoTransferJobOpts(recordId)
        )
        .then(() => {}),
    onTerminal: onAgentTerminal,
    logger,
  };

  const videoTransferDeps: VideoTransferDeps = {
    getTask: (id) => getTaskById(db, id),
    release: () => limiter.release("video"),
    saveVideo: (userId, url) => mediaStore.saveVideo(userId, url),
    deleteObject: (key) => oss.delete(key).then(() => {}),
    succeedTransfer: (id, key, sampleId) =>
      succeedTransfer(db, id, key, undefined, sampleId),
    failTask: (id, error) => failTask(db, id, error),
    recordAttempt,
    onTerminal: onAgentTerminal,
    logger,
  };

  const imageRunDeps: ImageRunDeps = {
    getTask: (id) => getTaskById(db, id),
    acquire: () => limiter.acquire("image"),
    release: () => limiter.release("image"),
    submit: (name, input) => providers.get(name).submit(input),
    poll: (name, tid) => providers.get(name).poll(tid),
    cancel: (name, tid) => providers.get(name).cancel?.(tid),
    signMedia: (key) => signUrl(key, MEDIA_SIGN_EXPIRES_S),
    markRunning: (id, tid) => markRunning(db, id, tid),
    succeedTransfer: (id, key, imagePaths) => succeedTransfer(db, id, key, imagePaths),
    failTask: (id, error) => failTask(db, id, error),
    markSubmitUnknown: (id, error) => markSubmitUnknown(db, id, error),
    saveImage: (userId, b64) => mediaStore.saveImage(userId, b64),
    deleteObject: (key) => oss.delete(key).then(() => {}),
    recordAttempt,
    onTerminal: onAgentTerminal,
    sleep,
    logger,
  };

  const outboxDeps: OutboxDispatchDeps = {
    fetchPending: (limit) => fetchPendingOutbox(db, limit),
    markDispatched: (id) => markOutboxDispatched(db, id),
    markFailed: (id, error) => markOutboxFailed(db, id, error),
    getTaskType: async (id) => (await getTaskById(db, id))?.creationType ?? null,
    enqueueVideoSubmit,
    enqueueImageRun,
    getWorkflowFirstStep: async (runId) =>
      (await getWorkflowRun(db, runId))?.steps[0]?.key ?? null,
    enqueueWorkflowStep,
    enqueueAgentRun,
    logger,
  };

  const workflowDeps: WorkflowStepDeps = {
    getRun: (runId) => getWorkflowRun(db, runId),
    getStepRun: (runId, stepKey) => getStepRun(db, runId, stepKey),
    ensureStepRunning: (runId, stepKey, seq) =>
      ensureStepRunning(db, runId, stepKey, seq),
    succeedStep: (runId, stepKey, output) =>
      succeedStepRun(db, runId, stepKey, output),
    failStep: (runId, stepKey, error) => failStepRun(db, runId, stepKey, error),
    bumpStepAttempts: (runId, stepKey, error) =>
      bumpStepAttempts(db, runId, stepKey, error),
    succeedRun: (runId, output) => succeedWorkflowRun(db, runId, output),
    failRun: (runId, error) => failWorkflowRun(db, runId, error),
    enqueueStep: enqueueWorkflowStep,
    logger,
  };

  // Agent 执行侧：LLM 工具循环（agent.run）+ 生成终态推进（agent.progress）。
  // 系统默认模型与 generations 路由白名单默认值一致。
  const agentRunDeps: AgentRunDeps = {
    getSession: (id) => getAgentSession(db, id),
    acquire: (id) => acquireSessionRun(db, id),
    release: (id) => releaseSessionRun(db, id),
    listMessages: (id) => listAgentMessages(db, id),
    listTasks: (id) => listSessionTasks(db, id),
    readSkillBody: async (slug) => (await readSkill(oss, slug))?.body ?? null,
    signUrl: (key) => signUrl(key),
    appendMessage: (input) => appendAgentMessage(db, input),
    mergeContext: (id, patch) => mergeSessionContext(db, id, patch),
    updateStage: (id, stage) => updateSessionStage(db, id, stage),
    failSession: (id, error) => failAgentSession(db, id, error),
    markDone: (id) => markSessionDone(db, id),
    updateSummary: (id, summary, upTo) => updateSessionSummary(db, id, summary, upTo),
    makeTools: (input) =>
      buildAgentTools({ db, oss, signUrl, config, logger, ...input }),
    // 每轮新建 chat model 实例（工厂无副作用；单次 run 内 bindTools 复用）
    runLoop: (input) => runAgentToolLoop(createAgentChatModel(config), input),
    summarize: (input) => summarizeMessages(createAgentChatModel(config), input),
    // 流式输出：文本增量发布到 Redis 频道（API SSE 端点订阅转发给浏览器；
    // 发布失败只记日志——流式是增强通道，DB 轮询是兜底，不能拖垮 run）
    publishDelta: (sessionId, delta) => {
      redis
        .publish(
          `${config.redis.keyPrefix}:agent:stream:${sessionId}`,
          JSON.stringify({ d: delta })
        )
        .catch((err) =>
          logger.warn({ err: errMsg(err) }, "[agent] 流式增量发布失败（忽略，轮询兜底）")
        );
    },
    publishDone: (sessionId) => {
      redis
        .publish(
          `${config.redis.keyPrefix}:agent:stream:${sessionId}`,
          JSON.stringify({ done: true })
        )
        .catch(() => {});
    },
    contextMaxTokens: config.agent.contextMaxTokens,
    defaultImageModel: "gpt-image-2.6-web",
    defaultVideoModel: "happywan-prime",
    logger,
  };

  const agentProgressDeps: AgentProgressDeps = {
    getSession: (id) => getAgentSession(db, id),
    getRecord: async (id) => {
      const t = await getTaskById(db, id);
      return t ? { creationType: t.creationType } : null;
    },
    listTasks: (id) => listSessionTasks(db, id),
    transitionStage: (id, from, to) => transitionSessionStage(db, id, from, to),
    markDone: (id) => markSessionDone(db, id),
    failSession: (id, error) => failAgentSession(db, id, error),
    recoverSession: (id) => recoverAgentSession(db, id),
    appendMessage: (input) => appendAgentMessage(db, input),
    logger,
  };

  const videoSubmit = createVideoSubmitProcessor(videoSubmitDeps);
  const videoPoll = createVideoPollProcessor(videoPollDeps);
  const videoTransfer = createVideoTransferProcessor(videoTransferDeps);
  const imageRun = createImageRunProcessor(imageRunDeps);
  const workflowStep = createWorkflowStepProcessor(workflowDeps);
  const outboxDispatch = createOutboxDispatchProcessor(outboxDeps);
  const agentRun = createAgentRunProcessor(agentRunDeps);
  const agentProgress = createAgentProgressProcessor(agentProgressDeps);

  const workers = createWorkers(config, {
    // video 队列按作业名路由（三类作业共用一条队列，保证同 recordId 的作业有序资源域）
    video: async (job) => {
      if (job.name === "video.submit") {
        return videoSubmit(job as never);
      }
      if (job.name === "video.poll") {
        return videoPoll(job as never);
      }
      if (job.name === "video.transfer") {
        return videoTransfer(job as never);
      }
      throw new Error(`未知的视频队列作业名：${job.name}`);
    },
    image: async (job) => imageRun(job as never),
    workflow: async (job) => workflowStep(job as never),
    outbox: async (job) => outboxDispatch(job as never),
    // agent 队列按作业名路由（agent.run 驱动 LLM 循环 / agent.progress 终态推进 stage）
    agent: async (job) => {
      if (job.name === "agent.run") return agentRun(job as never);
      if (job.name === "agent.progress") return agentProgress(job as never);
      throw new Error(`未知的 Agent 队列作业名：${job.name}`);
    },
  });
  attachFailureFallback(workers, { db, limiter, logger });

  // ── 启动恢复扫描（注册 Worker 前执行，确保重启期间堆积的任务先接上） ──
  await recoverOnStartup({
    db,
    enqueueVideoSubmit,
    enqueueVideoPoll,
    enqueueImageRun,
    enqueueWorkflowStep,
    markSubmitUnknown: (id, error) => markSubmitUnknown(db, id, error),
    logger,
  });

  // ── outbox 重复派发作业（3s 一拍，幂等注册） ──
  await registerOutboxRepeater(queues);

  // ── 健康检查 ──
  const countsOf = async (q: {
    getJobCounts(...types: string[]): Promise<{ [index: string]: number }>;
  }) => {
    const c = await q.getJobCounts("waiting", "active");
    return { waiting: c.waiting ?? 0, active: c.active ?? 0 };
  };
  const healthServer = startHealthServer({
    port: config.workerHealthPort,
    logger,
    getQueueCounts: async () => ({
      [queues.video.name]: await countsOf(queues.video),
      [queues.image.name]: await countsOf(queues.image),
      [queues.workflow.name]: await countsOf(queues.workflow),
      [queues.outbox.name]: await countsOf(queues.outbox),
      [queues.agent.name]: await countsOf(queues.agent),
    }),
  });

  logger.info(
    {
      videoConcurrency: config.workerVideoConcurrency,
      imageConcurrency: config.workerImageConcurrency,
      healthPort: config.workerHealthPort,
    },
    "[main] worker 已就绪"
  );

  // ── 优雅退出：先停接新作业 → 等在途完成（图像长请求最多 60s）→ 关队列/DB/Redis/HTTP ──
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      logger.info({ signal }, "[main] 收到退出信号，开始优雅退出");
      clearInterval(sweepTimer);
      await Promise.all(workers.all().map((w) => w.pause())).catch(() => {});
      logger.info("[main] 已停止接收新作业，等待在途作业完成");
      const closed = Promise.all(workers.all().map((w) => w.close())).then(() => true);
      const timedOut = sleep(SHUTDOWN_TIMEOUT_MS).then(() => false);
      if (!(await Promise.race([closed, timedOut]))) {
        logger.warn("[main] 等待在途作业超时（60s），强制退出");
      }
      await closeQueues(queues).catch(() => {});
      healthServer.close();
      await closeDbPool(db).catch(() => {});
      redis.disconnect();
      logger.info("[main] 退出完成");
      process.exit(0);
    })().catch((err) => {
      logger.error({ err: errMsg(err) }, "[main] 优雅退出异常，强制退出");
      process.exit(1);
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  // 启动期致命错误（配置缺失/DB 不可达等）：打日志退出，由进程管理器拉起
  console.error("[main] 启动失败：", err);
  process.exit(1);
});
