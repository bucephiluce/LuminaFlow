// Provider 注册表（工厂版）：旧实现模块级注册 + getConfig 读取，
// 迁移后由调用方显式创建；mock 模式整体替换真实实现。

import type { AppConfig } from "../config";
import { createGptImage2Provider } from "./gptImage2";
import { createHappyWanProvider } from "./happywan";
import { createKlingProvider } from "./kling";
import { createMockImageProvider, createMockVideoProvider } from "./mock";
import { createNanoBanana3Provider } from "./nanoBanana3";
import { createPixverseProvider } from "./pixverse";
import type { GenerationProvider } from "./types";
import { createWan30Provider } from "./wan30";

/** 当前默认使用的 provider（视频生成） */
export const DEFAULT_PROVIDER = "wan30";

/** HappyWan 视频生成 provider */
export const HAPPY_WAN_PROVIDER = "happywan";

/** Kling 视频生成 provider */
export const KLING_PROVIDER = "kling";

/** PixVerse 视频生成 provider */
export const PIXVERSE_PROVIDER = "pixverse";

/** 图片生成 provider（creationType=image 时使用） */
export const IMAGE_PROVIDER = "gptImage2";
export const NANO_BANANA_PROVIDER = "nanoBanana3";

export function imageProviderForModel(model: string): string {
  return model === "gemini-nano-banana-3" ? NANO_BANANA_PROVIDER : IMAGE_PROVIDER;
}

/** 按视频模型选择 provider；模型白名单由 API 路由与 Agent 会话入口校验 */
export function videoProviderForModel(model: string): string {
  if (model.startsWith("kling/")) return KLING_PROVIDER;
  if (model.startsWith("pixverse/")) return PIXVERSE_PROVIDER;
  return model.startsWith("happywan") ? HAPPY_WAN_PROVIDER : DEFAULT_PROVIDER;
}

export interface ProviderRegistry {
  get(name: string): GenerationProvider;
  list(): GenerationProvider[];
}

/**
 * 创建注册表：默认注册 wan30 + happywan + kling + pixverse + gptImage2 + nanoBanana3。
 * config.enableMockProvider 时用 mock 实现以相同名字替换注册（不发起真实请求，仅验收/测试）。
 */
export function createProviderRegistry(
  config: AppConfig,
  logger?: { warn: (msg: string) => void }
): ProviderRegistry {
  const providers = new Map<string, GenerationProvider>();

  if (config.enableMockProvider) {
    logger?.warn(
      "[providers] ENABLE_MOCK_PROVIDER=true：wan30/happywan/kling/pixverse/gptImage2/nanoBanana3 已替换为 mock 实现，不发起真实请求"
    );
    providers.set(DEFAULT_PROVIDER, createMockVideoProvider());
    providers.set(HAPPY_WAN_PROVIDER, createMockVideoProvider(HAPPY_WAN_PROVIDER));
    providers.set(KLING_PROVIDER, createMockVideoProvider(KLING_PROVIDER));
    providers.set(PIXVERSE_PROVIDER, createMockVideoProvider(PIXVERSE_PROVIDER));
    providers.set(IMAGE_PROVIDER, createMockImageProvider());
    providers.set(NANO_BANANA_PROVIDER, createMockImageProvider(NANO_BANANA_PROVIDER));
  } else {
    providers.set(DEFAULT_PROVIDER, createWan30Provider(config));
    providers.set(HAPPY_WAN_PROVIDER, createHappyWanProvider(config));
    providers.set(KLING_PROVIDER, createKlingProvider(config));
    providers.set(PIXVERSE_PROVIDER, createPixverseProvider(config));
    providers.set(IMAGE_PROVIDER, createGptImage2Provider(config));
    providers.set(NANO_BANANA_PROVIDER, createNanoBanana3Provider(config));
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
