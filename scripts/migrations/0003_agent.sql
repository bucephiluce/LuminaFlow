-- 0003_agent.sql —— Agent 功能
-- agent_sessions：Agent 制作流程会话（运行实例，stage 状态机 + 记忆压缩滚动摘要）
-- agent_messages：会话消息（短期记忆全量，LLM 上下文由 Worker 从此装配）
-- agent_tool_calls：工具调用审计（权限校验后的每次工具执行留痕）
-- generation_records：关联 Agent 会话；conversation_id 放宽为可空（Agent 任务不属于普通对话）

CREATE TABLE IF NOT EXISTS agent_sessions (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(255) NOT NULL DEFAULT '新会话',
  skill_slug VARCHAR(128) NULL,              -- 选中的 skill（可空，纯对话）
  stage VARCHAR(32) NOT NULL DEFAULT 'collecting', -- collecting/script_review/asset_prompts_review/
                                                   -- image_generating/asset_select/video_review/
                                                   -- video_generating/delivered
  status VARCHAR(16) NOT NULL DEFAULT 'active',    -- active/failed/done
  running TINYINT(1) NOT NULL DEFAULT 0,     -- 会话级互斥：同一会话同时只有一个 agent.run 在执行
  model_prefs JSON NULL,                     -- { imageModel?, videoModel? }，NULL=自动（系统默认）
  context JSON NULL,                         -- 流程产物累积：确认后的剧本/资产提示词/选定资产/视频参数
  summary TEXT NULL,                         -- 记忆压缩：滚动摘要（超阈值时用同一 LLM 压缩生成）
  summary_up_to BIGINT UNSIGNED NULL,        -- 摘要已覆盖到的消息 id（之后的消息保留原文进上下文）
  error VARCHAR(1024) NULL,                  -- status=failed 时的挂起原因（脱敏文案）
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_agent_sessions_user (user_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_messages (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  session_id BIGINT UNSIGNED NOT NULL,
  role VARCHAR(16) NOT NULL,                 -- user/assistant/tool
  kind VARCHAR(32) NOT NULL DEFAULT 'text',  -- text/proposal/task_status/error
  content TEXT NOT NULL,                     -- 纯文本（LLM 上下文 + UI 文本展示）
  payload JSON NULL,                         -- 富内容：剧本 JSON、提示词数组、任务 id 列表、附件 key
  token_usage JSON NULL,                     -- assistant 行的 token 用量 {promptTokens, completionTokens}
  status VARCHAR(16) NOT NULL DEFAULT 'done', -- pending(LLM 执行中占位)/done/failed
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_agent_msg_session (session_id, id),
  FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_tool_calls (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  session_id BIGINT UNSIGNED NOT NULL,
  message_id BIGINT UNSIGNED NULL,           -- 触发它的 assistant 消息
  tool VARCHAR(64) NOT NULL,
  input JSON NULL,
  output JSON NULL,                          -- 摘要化存储（如任务 id 列表），不存大段内容/base64
  status VARCHAR(16) NOT NULL,               -- succeeded/failed
  error VARCHAR(1024) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  INDEX idx_agent_tool_session (session_id),
  FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Agent 创建的生图/生视频任务关联会话：资产确认列本会话产物、终态钩子按它投 agent.progress。
-- conversation_id 放宽为可空（原 NOT NULL + FK 保留，非空时仍约束到 conversations）
ALTER TABLE generation_records
  MODIFY conversation_id BIGINT UNSIGNED NULL,
  ADD COLUMN agent_session_id BIGINT UNSIGNED NULL,
  ADD INDEX idx_gen_agent_session (agent_session_id);
