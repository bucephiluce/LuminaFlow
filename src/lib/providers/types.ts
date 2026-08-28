import type { GenerationParams, MediaInput } from "@/lib/types";

/**
 * submit 入参：与任务参数相同，但 media 已解析为签名 URL（MediaInput[]）。
 * 后续生图模型可扩展为自己的 input 类型。
 */
export interface SubmitInput extends Omit<GenerationParams, "media"> {
  media: MediaInput[];
  /**
   * 图片产物就绪回调（仅图片任务由队列注入）：拿到 b64 立即转存 OSS 并返回 key，
   * provider 侧随后即可释放 base64 内存；抛错按生成失败处理
   */
  onImageReady?: (imageBase64: string) => Promise<string>;
}

export interface SubmitResult {
  taskId: string; // 远端任务 id
}

export type PollStatus = "running" | "succeeded" | "failed";

export interface PollResult {
  status: PollStatus;
  videoUrl?: string; // SUCCEEDED 时的远端视频地址（有效期有限，需尽快下载）
  imageBase64?: string; // SUCCEEDED 时的图片产物 base64（未注入 onImageReady 时的兜底，队列解码转存 OSS）
  imagePath?: string; // SUCCEEDED 时图片产物已落 OSS 的 key（经 onImageReady 回调转存，队列直接引用）
  error?: string; // 失败原因
}

/**
 * 生成模型 Provider 统一接口。
 * 新增模型（生图 / 其他视频模型）时实现该接口，并在 registry.ts 注册即可。
 */
export interface GenerationProvider {
  /** 注册名，唯一 */
  readonly name: string;
  /** 展示名（用于前端徽标） */
  readonly label: string;
  /** 提交一个生成任务，返回远端任务 id；失败时抛错 */
  submit(input: SubmitInput): Promise<SubmitResult>;
  /** 查询远端任务状态；失败时抛错或返回 failed */
  poll(taskId: string): Promise<PollResult>;
  /**
   * 取消一个进行中的任务（可选）：中止请求并释放内存。
   * 仅同步接口 provider（gptImage2）需要实现；异步任务 provider（wan30）不实现
   */
  cancel?(taskId: string): void;
}
