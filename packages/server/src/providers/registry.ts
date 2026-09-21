// Provider 注册表（工厂版）：旧实现模块级注册 + getConfig 读取，
// 迁移后由调用方显式创建；mock 模式整体替换真实实现。

import type { AppConfig } from "../config";
import { createGptImage2Provider } from "./gptImage2";
import { createMockImageProvider, createMockVideoProvider } from "./mock";
import type { GenerationProvider } from "./types";
import { createWan30Provider } from "./wan30";

/** 当前默认使用的 provider（视频生成） */
export const DEFAULT_PROVIDER = "wan30";

/** 图片生成 provider（creationType=image 时使用） */
export const IMAGE_PROVIDER = "gptImage2";

export interface ProviderRegistry {
  get(name: string): GenerationProvider;
  list(): GenerationProvider[];
}

/**
 * 创建注册表：默认注册 wan30 + gptImage2。
 * config.enableMockProvider 时用 mock 实现以相同名字替换注册（不发起真实请求，仅验收/测试）。
 */
export function createProviderRegistry(
  config: AppConfig,
  logger?: { warn: (msg: string) => void }
): ProviderRegistry {
  const providers = new Map<string, GenerationProvider>();

  if (config.enableMockProvider) {
    logger?.warn(
      "[providers] ENABLE_MOCK_PROVIDER=true：wan30/gptImage2 已替换为 mock 实现，不发起真实请求"
    );
    providers.set(DEFAULT_PROVIDER, createMockVideoProvider());
    providers.set(IMAGE_PROVIDER, createMockImageProvider());
  } else {
    providers.set(DEFAULT_PROVIDER, createWan30Provider(config));
    providers.set(IMAGE_PROVIDER, createGptImage2Provider(config));
  }

  return {
    get(name) {
      const p = providers.get(name);
      if (!p) throw new Error(`未注册的 provider：${name}`);
      return p;
    },
    list() {
      return [...providers.values()];
    },
  };
}
