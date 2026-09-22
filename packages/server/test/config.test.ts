// config 单测：不依赖真实 .env（LUMINAFLOW_ENV_FILE 指向临时目录构造的文件）。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getConfig, resetConfigCacheForTest } from "../src/config";

/** 本测试涉及的全部环境变量（每个用例前后清空，防运行环境污染） */
const ENV_KEYS = [
  "LUMINAFLOW_ENV_FILE",
  "MYSQL_HOST", "MYSQL_PORT", "MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_DATABASE",
  "REDIS_HOST", "REDIS_PORT", "REDIS_USERNAME", "REDIS_PASSWORD", "REDIS_TLS", "REDIS_KEY_PREFIX",
  "OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET", "OSS_REGION", "OSS_BUCKET",
  "DASHSCOPE_API_KEY", "DASHSCOPE_BASE_URL", "LAOZHANG_API_KEY", "LAOZHANG_BASE_URL",
  "SESSION_SECRET", "OPEN_REGISTER", "ENABLE_MOCK_PROVIDER",
  "AGENT_LLM_MODEL", "AGENT_LLM_BASE_URL", "AGENT_CONTEXT_MAX_TOKENS",
  "AGENT_LLM_TIMEOUT_MS", "WORKER_AGENT_CONCURRENCY",
];

const saved = new Map<string, string | undefined>();

function clearEnv() {
  for (const k of ENV_KEYS) {
    if (!saved.has(k)) saved.set(k, process.env[k]);
    delete process.env[k];
  }
  resetConfigCacheForTest();
}

function restoreEnv() {
  for (const k of ENV_KEYS) {
    const v = saved.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  saved.clear();
  resetConfigCacheForTest();
}

function writeEnvFile(vars: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-config-test-"));
  const file = path.join(dir, ".env");
  fs.writeFileSync(
    file,
    Object.entries(vars)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")
  );
  return file;
}

/** 一组齐全且合法的必需变量（值含辨识度，用于断言不泄漏） */
const FULL_ENV: Record<string, string> = {
  MYSQL_HOST: "mysql-host-from-file",
  MYSQL_USER: "lumina",
  MYSQL_PASSWORD: "secret-mysql-pw-9f8e7d",
  MYSQL_DATABASE: "luminaflow",
  REDIS_HOST: "redis-host-from-file",
  REDIS_PASSWORD: "secret-redis-pw-1a2b3c",
  OSS_ACCESS_KEY_ID: "LTAI-fake-key-id",
  OSS_ACCESS_KEY_SECRET: "secret-oss-ak-7x7x7x",
  OSS_REGION: "oss-cn-beijing",
  OSS_BUCKET: "lf-bucket",
  DASHSCOPE_API_KEY: "sk-dashscope-fake",
  LAOZHANG_API_KEY: "sk-laozhang-fake",
  SESSION_SECRET: "secret-session-64hex",
};

test("缺失必需变量：报错列出变量名，且不包含任何已设值", () => {
  clearEnv();
  try {
    // 只设一部分（含密钥类值），其余缺失
    const envFile = writeEnvFile({
      MYSQL_PASSWORD: FULL_ENV.MYSQL_PASSWORD,
      OSS_ACCESS_KEY_SECRET: FULL_ENV.OSS_ACCESS_KEY_SECRET,
    });
    process.env.LUMINAFLOW_ENV_FILE = envFile;
    assert.throws(
      () => getConfig(),
      (err: Error) => {
        assert.match(err.message, /配置缺失/);
        // 列出的缺失变量名
        for (const name of ["MYSQL_HOST", "REDIS_HOST", "SESSION_SECRET", "DASHSCOPE_API_KEY"]) {
          assert.ok(err.message.includes(name), `错误信息应包含变量名 ${name}`);
        }
        // 绝不包含任何已设值
        assert.ok(!err.message.includes(FULL_ENV.MYSQL_PASSWORD), "不得泄漏 MYSQL_PASSWORD 值");
        assert.ok(!err.message.includes(FULL_ENV.OSS_ACCESS_KEY_SECRET), "不得泄漏 OSS secret 值");
        return true;
      }
    );
  } finally {
    restoreEnv();
  }
});

test("进程环境变量优先于 .env（dotenv 不覆盖已有 env）", () => {
  clearEnv();
  try {
    const envFile = writeEnvFile({ ...FULL_ENV, MYSQL_HOST: "host-from-file" });
    process.env.LUMINAFLOW_ENV_FILE = envFile;
    process.env.MYSQL_HOST = "host-from-process";
    const cfg = getConfig();
    assert.equal(cfg.mysql.host, "host-from-process");
    assert.equal(cfg.redis.host, "redis-host-from-file"); // 其余取自 .env
    assert.equal(cfg.mysql.port, 3306); // 默认值
  } finally {
    restoreEnv();
  }
});

test("ENABLE_MOCK_PROVIDER=true 时免模型 key", () => {
  clearEnv();
  try {
    const { DASHSCOPE_API_KEY, LAOZHANG_API_KEY, ...noModelKeys } = FULL_ENV;
    const envFile = writeEnvFile({
      ...noModelKeys,
      ENABLE_MOCK_PROVIDER: "true",
    });
    process.env.LUMINAFLOW_ENV_FILE = envFile;
    const cfg = getConfig();
    assert.equal(cfg.enableMockProvider, true);
    assert.equal(cfg.dashscope.apiKey, "");
    assert.equal(cfg.laozhang.apiKey, "");
  } finally {
    restoreEnv();
  }
});

test("布尔/数字解析容错：非法值回落默认", () => {
  clearEnv();
  try {
    const envFile = writeEnvFile({
      ...FULL_ENV,
      MYSQL_PORT: "not-a-number",
      REDIS_TLS: "yes",
      OPEN_REGISTER: "1",
    });
    process.env.LUMINAFLOW_ENV_FILE = envFile;
    const cfg = getConfig();
    assert.equal(cfg.mysql.port, 3306);
    assert.equal(cfg.redis.tls, true);
    assert.equal(cfg.openRegister, true);
  } finally {
    restoreEnv();
  }
});

test("Agent 配置默认值：模型/端点/压缩阈值 250000/超时", () => {
  clearEnv();
  try {
    const envFile = writeEnvFile({ ...FULL_ENV, ENABLE_MOCK_PROVIDER: "true" });
    process.env.LUMINAFLOW_ENV_FILE = envFile;
    const cfg = getConfig();
    assert.equal(cfg.agent.model, "deepseek-v4.1-flash");
    // deepseek/qwen 系列 1M 上下文，默认 250k 留约 4 倍余量给输出与工具结果
    assert.equal(cfg.agent.contextMaxTokens, 250000);
    assert.equal(cfg.agent.timeoutMs, 120000);
    assert.equal(cfg.workerAgentConcurrency, 3);
  } finally {
    restoreEnv();
  }
});
