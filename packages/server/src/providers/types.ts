import type { GenerationParams, MediaInput } from "@luminaflow/contracts";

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
  /** 多图产物就绪回调（Nano Banana 3 分层 / SVG+预览）：一次性转存全部图片并释放内存 */
  onImagesReady?: (imagesBase64: string[]) => Promise<string[]>;
}

export interface SubmitResult {
  taskId: string; // 远端任务 id
}

export type PollStatus = "running" | "succeeded" | "failed";

/**
 * 失败分类（worker 据此区分 failed 与 submit_unknown）：
 * - http：请求已送达且收到 HTTP 响应（4xx/5xx、参数非法）→ 确定未被受理，置 failed
 * - network：无响应（fetch 超时/断连）→ 远端可能已受理计费，置 submit_unknown 禁自动重试
 * - local：本地处理错误（产物转存失败、结局丢失等）→ 与远端计费无关，置 failed
 */
export type PollErrorKind = "http" | "network" | "local";

export interface PollResult {
  status: PollStatus;
  videoUrl?: string; // SUCCEEDED 时的远端视频地址（有效期有限，需尽快下载）
  sampleId?: string; // SUCCEEDED 时的样片 ID（Kling output.id，供后续 draft_id 转 1080P 正片）
  imageBase64?: string; // SUCCEEDED 时的图片产物 base64（未注入 onImageReady 时的兜底，队列解码转存 OSS）
  imagePath?: string; // SUCCEEDED 时图片产物已落 OSS 的 key（经 onImageReady 回调转存，队列直接引用）
  imagePaths?: string[]; // 多图产物已落 OSS 的 keys（经 onImagesReady 回调转存）
  imagesBase64?: string[]; // 未注入 onImagesReady 时的多图兜底
  error?: string; // 失败原因
  errorKind?: PollErrorKind; // 失败分类；缺省按 http/local 处理（置 failed）
}

/**
 * 带 HTTP 状态码的错误：表示「请求已送达且收到响应」。
 * worker 的 submit 错误分类依据——HttpResponseError → failed；
 * 其他错误（fetch 超时/网络错误，无响应）→ submit_unknown。
 */
export class HttpResponseError extends Error {
  readonly httpStatus: number;
  constructor(message: string, httpStatus: number) {
    super(message);
    this.name = "HttpResponseError";
    this.httpStatus = httpStatus;
  }
}

/** 判定错误是否代表「已收到 HTTP 响应」（容错：instanceof + 鸭子类型双判） */
export function hasHttpResponse(err: unknown): boolean {
  return (
    err instanceof HttpResponseError ||
    (typeof err === "object" &&
      err !== null &&
      typeof (err as { httpStatus?: unknown }).httpStatus === "number")
  );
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
   * 仅同步接口 provider（gptImage2）需要实现；异步任务 provider（wan30/happywan）不实现
   */
  cancel?(taskId: string): void;
}
