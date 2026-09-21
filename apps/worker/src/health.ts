// 健康检查 HTTP 服务：GET /health 返回 {ok, queues: 各队列 waiting/active 计数}。
// 仅用 node:http，零依赖；供容器/进程管理器探活。

import http from "node:http";
import type { WorkerLogger } from "./common";

export interface QueueCounts {
  waiting: number;
  active: number;
}

export interface HealthDeps {
  port: number;
  logger: WorkerLogger;
  getQueueCounts: () => Promise<Record<string, QueueCounts>>;
}

export function startHealthServer(deps: HealthDeps): http.Server {
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/health") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    deps
      .getQueueCounts()
      .then((queues) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, queues }));
      })
      .catch((err) => {
        deps.logger.warn({ err }, "[health] 采集队列计数失败");
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
      });
  });
  server.listen(deps.port, () => {
    deps.logger.info({ port: deps.port }, "[health] 健康检查服务已启动");
  });
  return server;
}
