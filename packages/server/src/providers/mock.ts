// Mock provider：仅验收/测试用，不发起任何真实请求。
// ENABLE_MOCK_PROVIDER=true 时由 registry 以相同名字（wan30 / gpt-image-2）替换真实实现。
//
// 无状态设计（worker 重启可恢复）：
// taskId 编码提交时间戳（mock-v-<epochMs>-<rand> / mock-i-<epochMs>-<rand>），
// poll 直接从 taskId 解析已等待时长决定结局，不依赖进程内状态。
// 图片的 onImageReady 回调只能挂在提交时的进程内（重启即丢失）：
// 丢失时 poll 退化为返回 imageBase64，由 worker 自行解码转存 OSS，链路仍正确。

import { randomBytes } from "node:crypto";
import type {
  GenerationProvider,
  PollResult,
  SubmitInput,
  SubmitResult,
} from "./types";

/** 视频 mock：提交后 <5s 返回 running，否则 succeeded */
const VIDEO_RUNNING_MS = 5_000;
/** 图片 mock：提交后 <2s 返回 running，否则 succeeded */
const IMAGE_RUNNING_MS = 2_000;

/** 最小 MP4（ftyp + free box，32 字节）：不可播放，仅供产物转存链路真实走通 */
const MOCK_MP4_BASE64 =
  "AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29tAAAACGZyZWU=";
/** Node fetch 支持 data: URL，转存链路（fetch → Buffer → oss.put）可真实走通 */
export const MOCK_VIDEO_DATA_URL = `data:video/mp4;base64,${MOCK_MP4_BASE64}`;

/** 1x1 透明 PNG（70 字节） */
export const MOCK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** 从 taskId 解析提交时间戳；非法 taskId 返回 null */
function parseSubmittedAt(taskId: string, prefix: string): number | null {
  const m = new RegExp(`^${prefix}-(\\d+)-[0-9a-f]+$`).exec(taskId);
  return m ? Number(m[1]) : null;
}

export function createMockVideoProvider(): GenerationProvider {
  return {
    name: "wan30", // 与真实实现同名，registry 整体替换
    label: "Mock 视频（验收用）",

    async submit(_input: SubmitInput): Promise<SubmitResult> {
      return {
        taskId: `mock-v-${Date.now()}-${randomBytes(6).toString("hex")}`,
      };
    },

    async poll(taskId: string): Promise<PollResult> {
      const at = parseSubmittedAt(taskId, "mock-v");
      if (at === null) {
        return { status: "failed", error: `非法的 mock taskId：${taskId}` };
      }
      if (Date.now() - at < VIDEO_RUNNING_MS) return { status: "running" };
      return { status: "succeeded", videoUrl: MOCK_VIDEO_DATA_URL };
    },
  };
}

export function createMockImageProvider(): GenerationProvider {
  // submit 时注入的 onImageReady 回调（进程内；重启丢失后 poll 退化返回 imageBase64）
  const callbacks = new Map<string, (b64: string) => Promise<string>>();

  return {
    name: "gptImage2", // 与真实实现同名，registry 整体替换
    label: "Mock 图片（验收用）",

    async submit(input: SubmitInput): Promise<SubmitResult> {
      const taskId = `mock-i-${Date.now()}-${randomBytes(6).toString("hex")}`;
      if (input.onImageReady) callbacks.set(taskId, input.onImageReady);
      return { taskId };
    },

    async poll(taskId: string): Promise<PollResult> {
      const at = parseSubmittedAt(taskId, "mock-i");
      if (at === null) {
        return { status: "failed", error: `非法的 mock taskId：${taskId}` };
      }
      if (Date.now() - at < IMAGE_RUNNING_MS) return { status: "running" };
      const onImageReady = callbacks.get(taskId);
      callbacks.delete(taskId); // 结局只取一次
      if (onImageReady) {
        try {
          const key = await onImageReady(MOCK_PNG_BASE64);
          return { status: "succeeded", imagePath: key };
        } catch (err) {
          return {
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return { status: "succeeded", imageBase64: MOCK_PNG_BASE64 };
    },

    cancel(taskId: string): void {
      callbacks.delete(taskId);
    },
  };
}
