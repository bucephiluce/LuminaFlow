-- 0002_refactor.sql —— 服务化重构新增表
-- outbox_events：事务发件箱（业务写入与任务入队的一致性保障，Redis 不可用时待派发事件可查询、可自动补偿）
-- task_attempts：任务执行尝试记录（提交/轮询失败/转存等，含供应商请求标识与可获取的费用信息 meta）
-- workflow_definitions / workflow_runs / workflow_step_runs：工作流定义版本、运行实例（含定义快照）、步骤执行记录

CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  event_type VARCHAR(64) NOT NULL,
  payload JSON NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending/dispatched/failed
  attempts INT NOT NULL DEFAULT 0,
  last_error VARCHAR(1024) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  dispatched_at DATETIME NULL,
  INDEX idx_outbox_status (status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_attempts (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  record_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(32) NOT NULL, -- video.submit / video.poll / video.transfer / image.run / workflow.step
  attempt INT NOT NULL DEFAULT 1,
  status VARCHAR(16) NOT NULL, -- succeeded/failed
  error VARCHAR(1024) NULL,
  meta JSON NULL, -- provider_task_id、远端状态、可获取的费用信息等
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  INDEX idx_attempts_record (record_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workflow_definitions (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(64) NOT NULL,
  version INT NOT NULL,
  definition JSON NOT NULL, -- 该版本的完整定义（步骤列表）
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_wf_def (name, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workflow_runs (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  definition_id BIGINT UNSIGNED NOT NULL,
  definition_version INT NOT NULL,
  definition_snapshot JSON NOT NULL, -- 启动时的定义快照：编辑草稿/新版本不影响运行中实例
  name VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'running', -- running/succeeded/failed
  input JSON NULL,
  output JSON NULL,
  error VARCHAR(1024) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  INDEX idx_wf_runs_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workflow_step_runs (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  run_id BIGINT UNSIGNED NOT NULL,
  step_key VARCHAR(64) NOT NULL,
  seq INT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending', -- pending/running/succeeded/failed/skipped
  input JSON NULL,
  output JSON NULL,
  error VARCHAR(1024) NULL,
  attempts INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  UNIQUE KEY uk_wf_step (run_id, step_key),
  FOREIGN KEY (run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Mock 两步工作流定义种子（幂等）：stepA 归一化输入 → stepB 依赖 stepA 输出组装结果
INSERT INTO workflow_definitions (name, version, definition)
SELECT 'mock-two-step', 1, JSON_OBJECT(
  'steps', JSON_ARRAY(
    JSON_OBJECT('key', 'stepA', 'type', 'mock-normalize'),
    JSON_OBJECT('key', 'stepB', 'type', 'mock-compose', 'dependsOn', JSON_ARRAY('stepA'))
  )
)
WHERE NOT EXISTS (
  SELECT 1 FROM workflow_definitions WHERE name = 'mock-two-step' AND version = 1
);
