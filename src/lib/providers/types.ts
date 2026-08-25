import type { GenerationParams, MediaInput } from "@/lib/types";

/**
 * submit 入参：与任务参数相同，但 media 已解析为签名 URL（MediaInput[]）。
 * 后续生图模型可扩展为自己的 input 类型。
 */
export interface SubmitInput extends Omit<GenerationParams, "media"> {
  media: MediaInput[];
}

export interface SubmitResult {
  taskId: string; // 远端任务 id
}

export type PollStatus = "running" | "succeeded" | "failed";

export interface PollResult {
  status: PollStatus;
  videoUrl?: string; // SUCCEEDED 时的远端视频地址（有效期有限，需尽快下载）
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
}
