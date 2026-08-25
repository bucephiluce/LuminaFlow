import type { GenerationProvider } from "./types";
import { wan30Provider } from "./wan30";

/**
 * Provider 注册表。
 * 后续接入生图模型或其他视频模型：实现 GenerationProvider 后在此注册，
 * 并在创建任务时通过 provider 名称取用。
 */
const providers = new Map<string, GenerationProvider>();

export function registerProvider(provider: GenerationProvider) {
  providers.set(provider.name, provider);
}

export function getProvider(name: string): GenerationProvider {
  const p = providers.get(name);
  if (!p) throw new Error(`未注册的 provider：${name}`);
  return p;
}

export function listProviders(): GenerationProvider[] {
  return [...providers.values()];
}

// 内置 provider 注册
registerProvider(wan30Provider);

/** 当前默认使用的 provider（后续可在请求参数中指定） */
export const DEFAULT_PROVIDER = wan30Provider.name;
