// 工作流路由（Mock 两步）：POST /api/workflows/mock/runs、GET /api/workflows/runs/:id。
// 新增能力（旧单工程无）：创建运行走事务——workflow_runs（存定义快照）+
// 预建各步骤 workflow_step_runs(pending) + outbox_events('workflow.start')，
// 由发件箱 worker 投递 BullMQ 后驱动步骤执行。表结构见 scripts/migrations/0002_refactor.sql。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "@sinclair/typebox";
import {
  CreateMockRunBodySchema,
  ErrorResponseSchema,
  WorkflowRunViewSchema,
  type WorkflowRunStatus,
  type WorkflowRunView,
  type WorkflowStepStatus,
} from "@luminaflow/contracts";
import type { AppDeps } from "../deps";

const IdParamsSchema = Type.Object({ id: Type.String() });

interface DefRow {
  id: number;
  name: string;
  version: number;
  definition: string | { steps?: { key: string }[] };
}

interface RunRow {
  id: number;
  status: WorkflowRunStatus;
  input: string | null;
  output: string | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface StepRow {
  step_key: string;
  status: WorkflowStepStatus;
  attempts: number;
  error: string | null;
  finished_at: Date | string | null;
}

function toMs(d: Date | string): number {
  return d instanceof Date ? d.getTime() : new Date(d).getTime();
}

/** JSON 列读出：mysql2 会自动 parse JSON 列，但兼容字符串形态（如 TEXT 存 JSON） */
function parseJsonColumn<T>(v: unknown): T | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return v as T; // 本身就是要存的字符串
    }
  }
  return v as T;
}

function toRunView(run: RunRow, steps: StepRow[]): WorkflowRunView {
  return {
    run: {
      id: run.id,
      status: run.status,
      // input/output 列存的是「字符串的 JSON 编码」（JSON.stringify(string)），读出还原
      input: parseJsonColumn<string>(run.input),
      output: parseJsonColumn<string>(run.output),
      error: run.error ?? undefined,
      createdAt: toMs(run.created_at),
      updatedAt: toMs(run.updated_at),
    },
    steps: steps.map((s) => ({
      stepKey: s.step_key,
      status: s.status,
      attempts: s.attempts,
      error: s.error ?? undefined,
      finishedAt: s.finished_at ? toMs(s.finished_at) : undefined,
    })),
  };
}

export function workflowRoutes(deps: AppDeps): FastifyPluginAsyncTypebox {
  const { db } = deps;

  return async (app) => {
    /**
     * POST /api/workflows/mock/runs {input?} — 创建 mock-two-step(v1) 工作流运行。
     * 事务：INSERT workflow_runs（definition_snapshot 存启动时定义快照，后续改定义不影响运行中实例）
     * + 按定义预建两个 workflow_step_runs(pending) + INSERT outbox_events('workflow.start', {runId})。
     */
    app.post(
      "/api/workflows/mock/runs",
      {
        schema: {
          body: CreateMockRunBodySchema,
          response: {
            201: WorkflowRunViewSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const [defRows] = await db.query(
          "SELECT * FROM workflow_definitions WHERE name = ? AND version = ?",
          ["mock-two-step", 1]
        );
        const def = (defRows as DefRow[])[0];
        if (!def) {
          // 种子由迁移脚本写入；缺失属部署问题，记日志走 500 脱敏
          request.log.error("mock 工作流定义缺失：mock-two-step v1（迁移脚本未执行？）");
          return reply.code(500).send({ error: "操作失败，请稍后重试" });
        }
        const definition = parseJsonColumn<{ steps?: { key: string }[] }>(
          def.definition
        );
        const steps = Array.isArray(definition?.steps) ? definition.steps : [];
        const snapshot =
          typeof def.definition === "string"
            ? def.definition
            : JSON.stringify(def.definition);
        // input 列是 JSON 类型：把用户输入字符串做 JSON 编码后存入（读出时还原）
        const inputJson =
          request.body.input !== undefined
            ? JSON.stringify(request.body.input)
            : null;

        const conn = await db.getConnection();
        let runId: number;
        try {
          await conn.beginTransaction();
          const [r] = await conn.query(
            `INSERT INTO workflow_runs
             (definition_id, definition_version, definition_snapshot, name, status, input)
             VALUES (?,?,?,?,'running',?)`,
            [def.id, def.version, snapshot, def.name, inputJson]
          );
          runId = (r as { insertId: number }).insertId;
          // 预建步骤运行记录（mock 定义固定两步：stepA → stepB 依赖 stepA），UNIQUE(run_id,step_key) 防重
          for (let i = 0; i < steps.length; i++) {
            await conn.query(
              `INSERT INTO workflow_step_runs (run_id, step_key, seq, status)
               VALUES (?,?,?,'pending')`,
              [runId, steps[i].key, i + 1]
            );
          }
          await conn.query(
            `INSERT INTO outbox_events (event_type, payload) VALUES ('workflow.start', ?)`,
            [JSON.stringify({ runId })]
          );
          await conn.commit();
        } catch (err) {
          await conn.rollback().catch(() => {});
          throw err; // 交统一 errorHandler 脱敏
        } finally {
          conn.release();
        }

        const [runRows] = await db.query(
          "SELECT * FROM workflow_runs WHERE id = ?",
          [runId]
        );
        const [stepRows] = await db.query(
          "SELECT * FROM workflow_step_runs WHERE run_id = ? ORDER BY seq",
          [runId]
        );
        return reply
          .code(201)
          .send(
            toRunView(
              (runRows as RunRow[])[0],
              stepRows as StepRow[]
            )
          );
      }
    );

    /** GET /api/workflows/runs/:id — 运行视图（run 本体 + 各步骤状态） */
    app.get(
      "/api/workflows/runs/:id",
      {
        schema: {
          params: IdParamsSchema,
          response: {
            200: WorkflowRunViewSchema,
            "4xx": ErrorResponseSchema,
            "5xx": ErrorResponseSchema,
          },
        },
      },
      async (request, reply) => {
        const id = Number(request.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return reply.code(400).send({ error: "非法的运行 id" });
        }
        const [runRows] = await db.query(
          "SELECT * FROM workflow_runs WHERE id = ?",
          [id]
        );
        const run = (runRows as RunRow[])[0];
        if (!run) {
          return reply.code(404).send({ error: "运行不存在" });
        }
        const [stepRows] = await db.query(
          "SELECT * FROM workflow_step_runs WHERE run_id = ? ORDER BY seq",
          [id]
        );
        return reply.send(toRunView(run, stepRows as StepRow[]));
      }
    );
  };
}
