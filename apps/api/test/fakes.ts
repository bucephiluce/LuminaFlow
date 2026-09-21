// 测试 fake 依赖：内存 stub，不触真实 DB/Redis/OSS。
// 默认鉴权行为：verifySession 用真实实现（测试 secret），getUserById 恒返回测试用户。

import type { SessionUser } from "@luminaflow/contracts";
import {
  createLogger,
  signSession,
  verifySession as realVerifySession,
  type AppConfig,
  type DbPool,
} from "@luminaflow/server";
import type { AppDeps, OssClient, RedisClient } from "../src/deps";

export const TEST_SECRET = "test-session-secret";

export const TEST_USER: SessionUser = {
  id: 7,
  username: "tester",
  nickname: "Tester",
  avatarUrl: null,
};

/** 测试 secret 签发的合法会话 cookie 值 */
export function validSessionCookie(userId = TEST_USER.id): string {
  return signSession(TEST_SECRET, userId);
}

const fakeConfig = {
  sessionSecret: TEST_SECRET,
  nodeEnv: "development",
  openRegister: false,
  redis: { keyPrefix: "luminaflow" },
  api: { port: 0, host: "127.0.0.1", internalUrl: "" },
  videoProviderMaxInflight: 10,
  imageProviderMaxInflight: 50,
} as unknown as AppConfig;

/** 默认 fake db：任何查询返回空结果集；用 overrides.db 覆盖具体行为 */
const fakeDb = {
  query: async () => [[], []],
  getConnection: async () => {
    throw new Error("fake db 不支持事务（getConnection 未 stub）");
  },
} as unknown as DbPool;

export function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    config: fakeConfig,
    db: fakeDb,
    oss: {} as OssClient,
    signUrl: (key) => `https://signed.example/${key}`,
    redis: {
      ping: async () => "PONG",
      ttl: async () => -1,
    } as unknown as RedisClient,
    loginLimiter: {
      isLocked: async () => false,
      recordFailure: async () => 1,
      clear: async () => {},
    },
    providers: {
      get: () => {
        throw new Error("fake providers：未注册");
      },
      list: () => [],
    },
    logger: createLogger("api-test", "silent"),
    verifySession: (token) => realVerifySession(TEST_SECRET, token),
    getUserById: async (userId) =>
      userId === TEST_USER.id ? TEST_USER : null,
    ...overrides,
  };
}
