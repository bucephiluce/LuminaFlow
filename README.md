# LuminaFlow

> **独立开发的开源项目：AI 短剧创作 Agent + 多模态图片／视频生成工作台。**
>
> 把需求对话、剧本确认、素材生成、任务调度和资产交付串成一条可确认、可追踪、可恢复的业务流程。

**作者：王哲瑜｜独立设计、开发与开源整理**

**岗位方向：FDE（前沿部署工程师）／解决方案工程师／AI 应用工程**

`Next.js 16` · `React 19` · `Fastify 5` · `BullMQ 5` · `LangChain` · `MySQL` · `Redis` · `OSS` · `TypeScript Strict`

## 30 秒看懂项目

这个项目重点不只是调用模型 API，而是把 AI 生成能力做成可交互、可管理、可交付的业务系统：支持图片／视频生成、短剧制作 Agent、多轮确认、素材与产物管理，以及异常恢复和权限隔离。

| 业务／交付问题 | 项目中的实现 | 对应能力 |
| --- | --- | --- |
| 创作需求需要多轮澄清，关键步骤不能直接由模型擅自执行 | **8 态 Agent 状态机 + 10 个工具 + 结构化人工确认**；状态推进由 Worker 确定性处理，不信任 LLM 文本 | 需求分析、业务流程设计、人机协同 |
| 图片与视频模型协议不同，后续还要扩展供应商 | **Provider 抽象 + 注册表**，接入 Wan3.0、HappyWan、Kling 4.5 Preview、PixVerse V7、GPT Image 系列与 Nano Banana 3，并提供 Mock Provider | 技术选型、系统集成、扩展设计 |
| 生成任务耗时长，可能遇到超时、崩溃、重复投递和重复计费 | **MySQL 事务发件箱 + BullMQ + 条件更新 + 确定性 Job ID + 启动恢复**；未知提交状态转人工重试，不盲目重复计费 | 稳定性设计、成本意识、异常处理 |
| 素材和生成产物涉及用户数据与访问权限 | OSS 按用户隔离目录、资产归属校验、签名 URL、浏览器直传；关键操作留痕 | 数据边界、安全设计、问题追踪 |
| 开发、验收和部署需要可重复 | pnpm monorepo、统一环境变量、版本化数据库迁移、健康检查、三进程启动与 Mock 验收 | 部署交付、环境治理、可维护性 |

## Agent 业务闭环

```mermaid
flowchart LR
    A[需求对话] --> B[剧本确认]
    B --> C[资产提示词确认]
    C --> D[批量生图]
    D --> E[选定资产]
    E --> F[视频计划确认]
    F --> G[批量生视频]
    G --> H[交付]
```

**关键设计：**支持图片附件、多模态上下文、会话级模型偏好、滚动摘要记忆和技能包；剧本、资产提示词、选定资产与视频计划均需结构化确认。每次工具调用写入审计记录，生成任务与 Agent 会话关联。

## 值得招聘方查看的源码

- **Agent 工作流与工具调用：**[Agent 工具定义](packages/server/src/agent/tools.ts)、[会话执行与状态推进](apps/worker/src/processors/agentRun.ts)。
- **任务可靠性与恢复：**[事务发件箱](packages/server/src/outbox.ts)、[Worker 启动恢复](apps/worker/src/recover.ts)。
- **多模型扩展：**[Provider 注册表](packages/server/src/providers/registry.ts)，真实供应商与 Mock 可整体替换。
- **资产安全与上传：**[OSS 签名及归属校验](packages/server/src/oss.ts)、[上传凭证与资产登记](apps/api/src/routes/uploads.ts)。

## 可验证的工程质量

- **25 个测试文件、247 条 `node:test` 测试定义**，覆盖认证与权限、Agent 工具与状态推进、任务调度、恢复、媒体处理等；运行 `pnpm test` 可验证。
- 单测通过 fake 依赖隔离 MySQL、Redis、OSS、模型与 LLM；Mock Provider 支持无真实计费的功能验收。
- TypeScript Strict，提供 `pnpm build`、`pnpm lint`、`pnpm typecheck`、`pnpm test` 统一验收命令。

> **项目边界：**通用工作流目前是“基础设施 + Mock 样例”，不宣称已实现通用工作流引擎；真实供应商链路仍需在上线前进行小流量验证。详见[已知限制](#已知限制)。

**快速入口：**[本地启动](#本地开发) · [架构总览](#架构总览) · [完整功能](#功能) · [测试与验收](#测试与验收) · [已知限制](#已知限制)

---

> 以下为完整技术文档，供代码评审、部署与二次开发使用。维护者请先读 [AGENTS.md](AGENTS.md)：工作流、约定与已踩过的坑都在那里。

## 架构总览

pnpm monorepo（pnpm@11.21.0 固定，Node >= 24，TypeScript strict），三个进程 + 两个共享包：

```
浏览器 ──同源──> apps/web (Next.js, :3000) ──rewrites /api/*──> apps/api (Fastify, :3001)
                                                                   │  ├─ MySQL（generation_records / outbox_events / ...）
                                                                   │  ├─ Redis（登录限流）
                                                                   │  └─ OSS（签名 URL / 上传凭证）
                       apps/worker (BullMQ 消费进程, 健康检查 :3002) ── MySQL + Redis + OSS + 模型供应商
```

| 包 | 职责 |
| --- | --- |
| `apps/web`（@luminaflow/web） | Next.js 16 + React 19 + Tailwind v4。只含页面/组件/登录守卫 middleware（仅 cookie 存在性检查），**无任何 Route Handler 与服务端 lib**；经 `next.config.ts` rewrites 把同源 `/api/*` 代理到 Fastify（目标 `API_INTERNAL_URL`，默认 `http://127.0.0.1:3001`，生产由部署平台注入） |
| `apps/api`（@luminaflow/api） | Fastify 5 + TypeBox（@fastify/type-provider-typebox 5.x + @sinclair/typebox 0.34.x）。认证/授权/业务校验/全部业务接口/上传凭证/资产访问/工作流接口。**不写队列**：任务创建走事务发件箱 |
| `apps/worker`（@luminaflow/worker） | BullMQ 5 + Redis 消费进程：视频 submit→延迟 poll→transfer、图片同步长请求、发件箱派发器（3s 重复作业）、Mock 工作流执行、启动恢复、优雅退出 |
| `packages/contracts`（@luminaflow/contracts） | TypeBox Schema + 共享类型 + 任务载荷契约（JobPayload / QUEUE_NAMES / makeJobId）。浏览器安全纯 TS（web 目前仍用自带 `src/lib/types.ts`，形状一致） |
| `packages/server`（@luminaflow/server） | 仅服务端的 config/db/oss/auth/redis/inflight/rateLimit/outbox/tasks/uploads/logger/providers，全部工厂函数，import 无副作用 |

依赖方向：web → api；api → MySQL + Redis + OSS；worker → MySQL + Redis + OSS + 模型供应商。三个进程都需要 `.env`。

## 功能

- 登录认证：用户名/密码登录（httpOnly 会话 cookie，7 天，生产环境 secure），未登录访问一律跳转 /login（API 返回 401）；**登录防爆破限流**（IP+username 连续失败 5 次锁 15 分钟，Redis 计数、跨实例共享；Redis 不可用时登录接口 fail-closed 返回 503）；**注册接口默认关闭**（`OPEN_REGISTER`）
- 左侧固定窄导航（✨ 生成 / 🗂 资产）+ 生成页内**二级对话栏**（w-56，可收起）：「开启创作」+「新对话」按钮 + 最近对话列表（封面小图 + 标题，点击切换，悬停删除，底部退出登录）
- 对话体系：生成记录按对话分组；默认进入「默认创作」；对话仍叫「新对话」时自动用首条 prompt 前 6 字命名，封面自动取最新成功记录
- 创作类型（工具栏切换）：**视频生成**（默认 HappyWan-Prime 优速版 happywan-prime / 16:9，可选 HappyWan 标准版 happywan、Wan3.0-Video-Prime 高速版与 Wan3.0-Video 标准版、Kling 4.5 Preview `kling/kling-v4.5-preview-video-generation`、PixVerse V7 参考生视频 `pixverse/pixverse-v7-r2v`；均共用百炼 key）/ **图片生成**（默认 GPT Image 2.6 Web，$0.03/次；可选 Nano Banana 3、2.6 Flare/Sunburst VIP、2.5 三线路、上一代 GPT Image 2 VIP）
- 视频生成模式（工具栏切换；Wan3.0 / HappyWan 为全能模式+首尾帧，Kling 4.5 为文生视频+首尾帧，PixVerse V7 仅全能模式/参考生视频）：
  - **全能模式**：Wan3.0 参考图 ≤10、参考视频 ≤5、参考音频 ≤5、文档 `file` ≤1、网页链接 `link` ≤1（file 与 link 互斥）；HappyWan 参考图 ≤50、参考视频 ≤10、参考音频 ≤10，不支持文档/网页链接。**Wan3.0 / HappyWan 零素材只填 prompt 也可提交（即文生视频）**；**PixVerse V7** 参考图 ≤30、参考视频 ≤5、参考音频 ≤5，不支持文档/网页链接（界面隐藏「文件/链接」入口），**必须至少上传 1 个参考素材且 prompt 必填非空**。prompt 中可用「图1」「视频1」「音频1」按同类素材顺序引用（@ 按钮或输入 @ 触发，输入 @ 时列表紧跟光标位置弹出（点 @ 按钮时锚定按钮上方），输入框内内嵌缩略图渲染）
  - **文生视频**（Kling 4.5 单列模式；切到 Kling 时自动从全能模式切到文生视频并保留原素材草稿）：纯提示词生成，必须填 prompt
  - **首尾帧**：首帧图必传 + 尾帧图可选（Kling 4.5 仅传首帧即首帧生视频，首帧+尾帧为双帧生视频）
  - **参数差异**：Wan3.0 时长 2-30 秒，21:9 走 `adaptive` + prompt 声明，支持智能改写与 seed；HappyWan 时长 2-45 秒、原生 21:9，提交固定 `reference_task_type=auto`，不传智能改写与 seed；两者均支持 480P/720P/1080P、声音、水印与 -1 智能时长。**Kling 4.5** 时长 3-45 秒整数（**不支持 -1 智能时长**）、原生支持 21:9/16:9/9:16/1:1/4:3/3:4，分辨率仅 **480P（样片）/ 1080P（正片）**（默认 1080P，不支持 720P），**固定有声**（无声音开关），不支持智能改写与 seed，支持水印。**PixVerse V7** 时长 **3-60 秒整数**（不支持智能时长，缺省 5 秒），分辨率 **480P/720P/1080P/2K**（默认 720P），比例支持自适应 `adaptive`（映射上游 `auto`）及 `16:9`/`21:9`/`9:16`/`1:1`/`4:3`/`3:4`/**`3:2`**/**`2:3`**（纯音频参考不支持自适应比例），支持声音开关（有声/无声同价）、水印与 seed（-1~2147483647），不支持智能改写
- 图片生成：默认模型 gpt-image-2.6-web；format 弹层尺寸区为 **1K/2K/4K 三排 × 10 比例共 30 档分辨率直选**（另有「自动 auto」，默认 1536×1024），**选中值直接作为 API 的 size 参数提交**、数量 1-4；两个 2.5 VIP 支持 low/medium/high/xhigh/max 五档质量（默认 high），其他图片线路为 low/medium/high；2.6 新增 **complexity（low/medium/high，默认 high）**、输出格式与 GIF 帧数/每帧时长：2.6 Web 支持 PNG/JPEG/WebP/GIF/SVG，2.6 VIP 支持 PNG/GIF（不支持 xhigh/max/SVG）；VIP 与 2.5 Web 的 PNG 可选透明背景（2.5 三线路均已实测）；**参考图 ≤5 张（有参考图走图生图 /images/edits，无则文生图 /images/generations）**，prompt 中可用「图1」~「图5」按参考图顺序引用（@ 按钮或键入 @ 触发，**multipart 中 image 文件顺序与编号一致：图1=第 1 张参考图**）；2.6 Web 文生图支持 GIF/SVG，图生图编辑支持 GIF（SVG 编辑上游明确拒绝），VIP GIF 尺寸限 816×816、1024×768、768×1024
- **Nano Banana 3**：模型 `gemini-nano-banana-3`，使用 LaoZhang `default` 分组与 Gemini 原生 `generateContent`；支持 1K/2K/4K/8K、14 种比例、最多 14 张参考图、minimal/medium/high 思考级别、透明/不透明背景、3-6 层位图拆解与分层 SVG。SVG 保存可编辑 SVG + PNG 预览；位图分层保存重绘背景 + 全部透明 PNG 图层，卡片与详情支持多产物查看和逐张下载。默认 JPEG，**不提供 GIF 选项**（实测 GIF 请求 HTTP 200 但无图片）
- 素材体系（自有阿里云 OSS，按用户隔离目录）：上传为**浏览器直连 OSS**（POST Policy 直传，文件流量不过服务器）：前端取 `/api/uploads/policy` 凭证后经签名 multipart POST 直传 bucket，完成后 `/api/uploads/complete` 登记；芯片带上传进度、可删除取消、并发上限 3（key 规则 `assets/<images|videos|audios|docs>/<userId>/<原名>-<yyyymmdd>-<随机8位>.<ext>`，前端按 policy 的 maxMB 预检大小）；预览签名 URL 1 小时、提交生成时现签 6 小时（签名结果带缓存 + 300s 窗口对齐，轮询期间与跨实例 URL 稳定）；可从资产库复用素材不重复上传；任务记录的 media 只存 OSS key；生成产物上传 `assets/generated/<videos|images>/<userId>/`，DB 只存 key、响应层现签 6 小时签名 URL
- 资产库页（/assets）：类型 tab + 排序，按日期分组，缩略图/首帧/图标卡，悬停删除，点击预览；图片/视频 tab 同列上传素材与生成产物（产物带「生成」徽标）；列表按用户过滤；**单资产下载**（卡片角落按钮，走签名 URL 直连）与**多选打包下载**（多选模式勾选，跨 tab 保留选择，≤50 个走 `/api/assets/download-zip` 流式 zip）
- composer：固定视口底部（渐变衬底），工具栏含创作类型/模型/模式/比例+分辨率+数量+时长组合控件/@ 引用/⚙ 高级参数（含声音开关）
- **短剧制作 Agent**（创作类型第三项「Agent 模式」）：对话式多轮工作流——选 skill（可选）→ 对话补齐需求 → 剧本确认 → 资产提示词确认 → 批量生图 → 选定资产 → 视频计划确认 → 批量生视频 → 交付。LLM 用阿里云百炼 **deepseek-v4.1-flash**（OpenAI 兼容协议，多模态图文输入；`AGENT_LLM_MODEL` 可换，key 复用 `DASHSCOPE_API_KEY`），function calling 驱动 10 个工具（读资产/技能/建生图（文生图 create_image_tasks + 图生图 edit_image_tasks 两工具）生视频任务/查任务状态/三类结构化提案），每次调用留痕 `agent_tool_calls`。图生图 edit_image_tasks 必传 `referenceAssetKeys` 参考图（附件编号映射里的 OSS key，1-5 张逐个过 `isOwnAssetKey` 归属校验，走图生图 edits 端点）；文生图 create_image_tasks 无参考图参数（走 generations 端点）。会话状态机 8 态（collecting → script_review → asset_prompts_review → image_generating → asset_select → video_review → video_generating → delivered），存 MySQL `agent_sessions`；**结构化确认（剧本/提示词/选资产/视频计划）由 worker 做确定性迁移，不信任 LLM 文本**。支持消息带图片附件（多模态上下文）、会话级模型偏好（自动/指定生图生视频模型）、超长上下文记忆压缩（滚动摘要）；Agent 会话并入左侧「最近」列表；**skill 体系**：平台级提示词包存 OSS `skills/<slug>/SKILL.md`（frontmatter `name`/`description` + 正文工作流程），生成页「技能」弹层选择/搜索，admin 可页面上传（单 SKILL.md 或整个目录），也可直接 OSS 控制台上传
- 历史卡片：MP4 懒加载播放（进入视口才挂载 src、离开自动暂停，省 OSS 流量）、参数徽标、状态实时更新、失败错误展示、删除、悬停下载；**failed / submit_unknown 任务带「重试」按钮**（`POST /api/generations/:id/retry`，会重新计费）；**Kling 480P 样片卡片带「转为正片」按钮**（`POST /api/generations/:id/convert-draft`，新建 1080P 独立计费任务）
- 服务端任务调度：**BullMQ + Redis 是唯一调度入口**（旧的 globalThis 内存队列已删除）。任务持久化在 MySQL `generation_records` 表；创建走**事务发件箱**（generation_records + outbox_events 同事务），worker 发件箱派发器入队消费；**并发两层限流**：worker 本地 concurrency（视频 5 / 图片 10）+ Redis 信号量做供应商侧全局在途上限（视频 10 / 图片 50，多 worker 实例共享）；成功后立即把产物转存自有 OSS（`assets/generated/<videos|images>/<userId>/<随机32位>.<mp4|png|jpg|webp|gif|svg>`，图片拿到 b64 立即落盘、不驻留内存，扩展名按文件头识别）；**worker 重启自动恢复**：视频 queued/running 任务补作业续跑，图片 running 任务标记 `submit_unknown` 等人工重试（**不再自动重新计费**）
- 前端每 4 秒轮询 `GET /api/generations?conversationId=` 刷新状态（页面隐藏时暂停、重新可见立即刷新；无活跃任务时降频约 30s；任务列表服务端 LIMIT 200）

### Nano Banana 3 使用注意

- **价格**：1K/2K/4K/8K 每张分别为 $0.025/$0.035/$0.07/$0.20，生成与编辑同价。页面「生成数量」会创建多个独立计费请求。
- **位图分层按张计费**：拆几层就返回几张图并逐张收费；1K 拆 3 层为 $0.075。第 1 张是整体重绘的不透明背景，其余为透明 PNG 位图，不是矢量层；原图未移动的像素也可能变化。
- **分层 SVG**：返回可编辑 SVG（文字为 `<text>`、元素按 `<g>` 分组）及 PNG 预览，预览不另外收费；一次按 1K $0.025 计费。只能单轮请求，不开放搜索工具。
- **GIF 不受支持**：文档没有原生 GIF 参数；实测明确要求 GIF 时返回 HTTP 200 但无图片。需要 GIF 请改用 GPT Image 2.6 Web / VIP。
- **HTTP 200 即扣费**：上游即使没返回图片也会收费；非 200 不收费。客户端超时不等于失败，重发前必须先看老张调用日志，避免重复扣费。
- **透明背景提示词**：选择透明 PNG 后，不要在提示词中写「棋盘格 / checkerboard」或白色、黑色、纯色背景；要确保不透明可选择「不透明」。
- **耗时与文件大小**：普通 1K 约 7-13 秒，分层约 35-60 秒，分层 SVG 约 20-80 秒；8K 响应可能达 60-75MB，客户端与代理需保留 300 秒超时和足够带宽。
- **内容标识**：Google 官方渠道输出带 SynthID 水印和 C2PA 内容凭证。

### Kling 4.5 Preview 使用注意

- **价格与计费**：480P 样片 0.4 元/秒、1080P 正片 1.5 元/秒，按成功生成的视频时长计费（上游 `usage.credits_consumed` 数值实测即人民币金额：3 秒 480P 为 1.2、3 秒 1080P 正片为 4.5；参数校验失败/审核失败不产出视频不计费）。固定生成有声视频。
- **样片转正片（480P 样片 → 1080P 正片）**：选 480P 分辨率先出低价样片试错，样片任务成功且上游返回样片 ID（`output.id`，落库 `sample_id` 列）后，历史卡片出现「**转为正片**」按钮。点击后弹确认（提示按 `时长 × 1.5 元/秒` 计费），调用 `POST /api/generations/:id/convert-draft` 在**同会话新建独立任务**（`resolution=1080P`、`draft_id` 列记源样片 ID，卡片详情显示「1080P（样片转正）」），原样片保留。**上游硬性规则**：设了 `input.draft_id` 后禁止再传 `input.prompt` / `input.media` / `parameters.duration` / `parameters.aspect_ratio`（全部沿用样片），`parameters.resolution` 必须为 `"1080p"`，`watermark` 可传。样片成功后 **14 天内可多次转为正片**，每次转正都是独立任务、分别计费（接口支持可选 `count` 1–4，默认 1）。`0006_kling_draft.sql` 迁移新增 `draft_id` / `sample_id` 两列，`pnpm db:migrate` 幂等应用。
- **分辨率参数映射**：4.5 分辨率走 `parameters.resolution`（`"480p"`/`"1080p"` 小写，provider 由 `480P`/`1080P` 转换），不能传 `mode: "std"`（上游明确报错改用 `resolution`），也不支持 `4k`/`720p`；provider 不传 `mode` 字段。
- **参数异步校验**：非法参数（如 duration 超界、非法 aspect_ratio）在 `submit` 时也返回 HTTP 200 + `task_id`（PENDING），约 0.5s 后由 `poll` 返回 `FAILED` + `InvalidParameter`；本地任务判 `failed` 并把上游 message 展示在卡片上。
- **素材与图像限制**：`input.media.type` 仅支持 `first_frame` / `last_frame`（各最多 1 张），不支持 `refer` / `middle_frame` / `reference_image` / 主体 / 视频输入，也不传 `shot_type` / `multi_prompt` / `negative_prompt`。帧图要求 JPG/JPEG/PNG、宽和高 ≥300px、宽高比 2:5~5:2、≤30MB（未做前端预检，不符合时由上游报错展示）。输入内容需过可灵风控——实测人像生成图触发了 `Failure to pass the risk control system` 判 failed，纯风景图正常通过。Agent `create_video_tasks` 的 `referenceAssetKeys` 对 Kling 映射为第 1 张首帧、第 2 张尾帧（>2 张报错），默认清晰度 1080P、默认时长 5s。
- **接口探测安全（防误扣费）**：参数虽异步校验且参数失败不计费，但 **DashScope cancel 仅支持 PENDING，任务一旦进入 RUNNING 就取消不了、会真实计费**。用真实接口探测参数组合时必须在请求里保留一个必错毒针参数兜底——实测可靠的毒针是 `input.shot_type: "customize"`，它会先于模型级素材组合/prompt 检查报参数错。
- **样片链路实现位置**：样片 ID 取 poll `output.id`（provider 做 `output.id || taskId` 兜底），经 `PollResult.sampleId` → `VideoTransferJob.sampleId` → `succeedTransfer(..., sampleId)` 在转存终态写入 `sample_id`；转正入参 `draftId` 存 `draft_id` 列并由 `rowToTask` 还原（retry 自动沿用）。
- **限流与耗时**：上游 RPS 5、并发 10（同一百炼 API Key 下可灵图像和视频模型共享最多 10 个并发额度，走统一的 `VIDEO_PROVIDER_MAX_INFLIGHT` 信号量兜底）；实测 3 秒 480P 文生/首帧端到端约 2 分钟完成。

### PixVerse V7 参考生视频使用注意

- **模型与计费**：`pixverse/pixverse-v7-r2v`（provider 注册名 `pixverse`），复用 `DASHSCOPE_API_KEY` / `DASHSCOPE_BASE_URL`（`dashscope.aliyuncs.com` 直连即可，无需 WorkspaceId）。单价按输出分辨率计、**有声与无声同价**：480P **0.235**、720P **0.469**、1080P **0.939**、2K **1.76** 元/秒。**传参考视频时参考视频也按秒计费**：计费时长 = 所有参考视频实际时长之和（各段向上取整至整数秒）+ 输出视频时长（上游 `usage.duration` 即总计费秒数，另分列 `input_video_duration` / `output_video_duration`）；参考图与参考音频不额外计费；失败请求不产生费用。上游限流 RPM 300、同时处理中任务并发 **5（共享）**（超额任务在上游排队）。
- **素材限制（上游硬规则）**：参考图 JPG/PNG/WEBP、单张 ≤10MB、宽高 ≤10000px（≤30 张）；参考视频 MP4/MOV、单边 ≤1920px、单个 ≤50MB、每段 3–30 秒且所有参考视频累计 ≤30 秒（≤5 段）；参考音频 MP3/M4A/WAV、单个 ≤15MB、每段 3–30 秒且累计 ≤30 秒（**≤5 段**，音频数量上限文档未写、实测第 6 段被拒）。单文件格式/大小由上游校验报错透传（前端预检数量：图 30/视频 5/音频 5）。
- **协议映射与校验时机**：素材类型 `reference_image`/`reference_video`/`reference_audio` → `image_url`/`video_url`/`audio_url`，**不传 `ref_name`**（v7 直接用自然语言/「图1」描述素材即可，避免 `ref_name` ≤30 字、全局唯一且与 prompt 中 `@ref_name` 一一对应的约束）。分辨率 `parameters.resolution` 大写直传；比例参数名是 **`aspect_ratio`**（不是 Wan 的 `ratio`），内部 `adaptive` 映射上游 `auto`（**纯音频参考传 `auto` 会报 `aspect_ratio has an unsupported value`，API 层已 400 拦截**；多段参考视频 `auto` 可用）；`duration` 只传 **3–60 JSON 整数**（`"auto"` 字符串、`-1`、小数均报 `must be a JSON number`，无智能时长）；`parameters.audio` 可开关声音；`seed` 可选 `-1`~`2147483647`（`-1` 为随机）；不传 `prompt_extend`/`size`/`mode`。`ResolutionSchema` 的 `"2K"` 与 `RatioSchema` 的 `"3:2"`/`"2:3"` 为 PixVerse 引入——非 PixVerse 模型在 API 白名单层分别回落 `720P` / `16:9`。参数错误在异步校验阶段返回（submit 200 + `task_id`，约 0.3s 后 poll 到 `FAILED` + `InvalidParameter`，透传 `output.message` 展示在卡片，不计费）。产物 `output.video_url` 在 `media.pixverseai.cn`，可直接 GET 下载。
- **接口探测安全（防误扣费）**：任务 submit 后**约 0.06s 就进 RUNNING**，DashScope cancel 基本必回 400 `UnsupportedOperation`，**探测绝不可指望 cancel 止损**。零成本探测用**一个必 404 的图片 URL 作毒针**（上游前置拉取检查报 `The media URL returned an unsuccessful response` 必失败、不计费）测其他参数组合；submit 突发连发约 10 个会触发 HTTP 429，**探测间隔 ≥1.5s**。
- **产物与 Agent**：成功后 `output.video_url` 为 MP4 地址，沿用统一 `video.transfer` 转存自有 OSS 流程；不支持 Kling 的样片转正（无「转为正片」按钮）。Agent 偏好面板可选 PixVerse V7（清晰度支持 2K），`create_video_tasks` 在 PixVerse 偏好下强制 `referenceAssetKeys` 传 1–30 张参考图（映射 `reference_image`，空列表报错自纠）、非法时长回落 5 秒；`regenerate-video` 支持 3–60 秒与 `2K`/`3:2`/`2:3` 参数沿用。
- **实测验证**：已真实跑通 480P / 3 秒 / 有声参考图任务全链路（API → outbox → BullMQ → submit/poll → 转存 OSS，约 55 秒成功）；2 段参考视频 + `auto` 比例实测成功输出 `540*720` MP4（`audio=false`，`usage.duration=13` = 参考视频 10s + 输出 3s）；API 层零素材、无 prompt、`text`/`frames` 模式、`duration: -1`、小写分辨率、`file`/`link`、超数量上限、纯音频 `adaptive`、越界 `seed` 等 400 拦截均已验证。

## 技术栈

- **web**：Next.js 16（App Router）+ React 19 + Tailwind CSS v4，无重型组件库
- **api**：Fastify 5 + TypeBox（@fastify/type-provider-typebox 5.x + @sinclair/typebox 0.34.x）+ @fastify/cookie / formbody / multipart
- **worker**：BullMQ 5 + ioredis
- **共享**：packages/contracts（TypeBox 契约，浏览器安全）、packages/server（mysql2 / ali-oss / ioredis / bullmq / pino / dotenv / langchain 1.x（Agent 工具调用循环）+ @langchain/openai，全工厂函数）
- **存储**：MySQL（RDS）持久层、自有 OSS 存素材与产物、Redis 做队列/在途信号量/登录限流

## 配置（环境变量）

**唯一配置来源是环境变量**：进程 env > 仓库根 `.env`（dotenv 不覆盖已存在的进程变量）；生产由部署平台直接注入。

```bash
cp .env.example .env   # .env.example 入库（占位符 + 中文说明）；.env 真实配置（gitignore，严禁提交）
```

- 加载逻辑在 `packages/server/src/config.ts`：从本文件向上找 `pnpm-workspace.yaml` 定位仓库根（不依赖 cwd），`LUMINAFLOW_ENV_FILE` 可覆盖 .env 路径；启动校验缺失项**只报变量名、不打印值**。
- 服务端密钥（DB/Redis/OSS/模型/SESSION_SECRET）一律无 `NEXT_PUBLIC_` 前缀；web 不需要任何浏览器可见配置（同源代理）。

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE` | MySQL 连接信息 | 必填（port 默认 3306） |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_USERNAME` / `REDIS_PASSWORD` / `REDIS_TLS` / `REDIS_KEY_PREFIX` | Redis 连接与键前缀 | host/password 必填；port 6379；前缀 `luminaflow` |
| `OSS_ACCESS_KEY_ID` / `OSS_ACCESS_KEY_SECRET` / `OSS_REGION` / `OSS_BUCKET` | 自有 OSS 凭据与 Bucket | 必填 |
| `DASHSCOPE_API_KEY` / `DASHSCOPE_BASE_URL` | 阿里云百炼 Wan3.0 / HappyWan / Kling / PixVerse（共用同一 key） | 必填（mock 模式除外） |
| `LAOZHANG_API_KEY` / `LAOZHANG_BASE_URL` | LaoZhang gpt-image 系列 / Nano Banana 3（令牌使用 `default` 分组） | 必填（mock 模式除外） |
| `ENABLE_MOCK_PROVIDER` | true 时 provider 替换为 mock（不发起真实计费请求，验收/测试用），两个模型 key 可缺省 | `false` |
| `SESSION_SECRET` | 会话 HMAC 签名密钥（64 位随机 hex） | 必填 |
| `OPEN_REGISTER` | 是否开放注册接口 `POST /api/auth/register` | `false` |
| `VIDEO_PROVIDER_MAX_INFLIGHT` / `IMAGE_PROVIDER_MAX_INFLIGHT` | 供应商侧全局在途上限（跨 worker 实例，Redis 信号量） | `10` / `50` |
| `WORKER_VIDEO_CONCURRENCY` / `WORKER_IMAGE_CONCURRENCY` | 单 worker 进程的视频/图片队列消费并发 | `5` / `10` |
| `WORKER_AGENT_CONCURRENCY` | 单 worker 进程的 Agent 队列消费并发（LLM 长调用，宜小） | `3` |
| `AGENT_LLM_MODEL` / `AGENT_LLM_BASE_URL` | Agent LLM 模型与 OpenAI 兼容端点（**key 复用 `DASHSCOPE_API_KEY`**；多模态图文输入，不支持视频） | `deepseek-v4.1-flash` / 百炼 compatible-mode |
| `AGENT_CONTEXT_MAX_TOKENS` | 会话上下文估算超此阈值触发记忆压缩（滚动摘要） | `8000` |
| `AGENT_LLM_TIMEOUT_MS` | 单次 LLM 调用超时毫秒 | `120000` |
| `API_PORT` / `API_HOST` / `API_INTERNAL_URL` | API 监听与内网地址（web rewrites 目标、worker/脚本回调用） | `3001` / `0.0.0.0` / `http://127.0.0.1:3001` |
| `WORKER_HEALTH_PORT` | worker 健康检查端口（`GET /health` 返回各队列 waiting/active 计数） | `3002` |
| `LOG_LEVEL` / `NODE_ENV` | 日志级别 / 运行环境 | `info` / `development` |

**Redis 要求**：`maxmemory-policy noeviction`（禁止淘汰队列键，否则任务会丢）；建议开启 AOF 持久化（降低崩溃丢任务窗口）。

> 注：当前使用阿里云 Redis 公网端点（`r-...pd.redis.rds.aliyuncs.com`，Redis 7.0）开发/生产直连，maxmemory-policy 已在控制台设置为 `noeviction`（该参数实测 `CONFIG SET` 不生效，只能控制台改）。

## 启动方式

### 本地开发

```bash
npm install -g pnpm@11.21.0  # 首次：全局安装项目固定版本的 pnpm（未安装会无法启动服务）
pnpm install
cp .env.example .env  # 首次：填写真实配置（含 Redis 连接；当前用阿里云公网实例）
pnpm db:migrate       # 首次：建库建表 + 版本化迁移 + 种子 admin
pnpm dev              # 一键拉起 api(:3001) + worker(:3002 健康检查) + web(:3000)，任一退出全部退出
```

打开 http://localhost:3000。默认账号：`admin` / `luminaflow`（迁移脚本种入，生产环境请登录后尽快改密或替换）。

### 生产

```bash
pnpm build
# 部署平台注入全部环境变量（含 API_INTERNAL_URL 指向 api 实例）
pnpm --filter @luminaflow/api start
pnpm --filter @luminaflow/worker start
pnpm --filter @luminaflow/web start    # 需先 build；rewrites 目标取 API_INTERNAL_URL
```

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 开发三进程（scripts/dev.mjs） |
| `pnpm build` / `pnpm lint` / `pnpm typecheck` / `pnpm test` | 构建 / 静态检查 / 类型检查 / 单测（验收须全绿） |
| `pnpm db:migrate` | 版本化数据库迁移（幂等） |

## 任务调度（BullMQ + 事务发件箱）

- **创建任务**：API 在一个事务里写 `generation_records`（status=queued）+ `outbox_events`（generation.dispatch）；worker 的**发件箱派发器**（BullMQ 重复作业，3s 一拍）把 pending 事件入队到 `generation-video` / `generation-image` 队列。Redis 不可用时事件保持 pending（`GET /api/health` 的 `outboxPending` 可见），恢复后自动补偿；投递失败 attempts>=20 置 failed，需人工介入（查 last_error 修复后改回 pending）。
- **视频任务三个作业**（共用 `generation-video` 队列，确定性 jobId 去重）：
  1. `video.submit`（attempts:1）：占不到供应商槽则延迟 5s 重排（不占执行槽）；提交成功写 provider_task_id 并入队 poll；
  2. `video.poll`：每 10s 自循环延迟重排（等待期不占 worker 槽）；30 分钟超龄 / 连续 20 次 poll 失败判死；成功后入队 transfer；
  3. `video.transfer`（attempts:3，指数退避）：下载远端产物转存自有 OSS。
- **图片任务单作业** `image.run`（attempts:1）：同步长请求（gpt-image 系列 / Nano Banana 3），拿到 b64 经 onImageReady/onImagesReady **立即落 OSS 并释放内存**；多图产物 keys 写入 image_assets，主图仍写 video_path。attempts:1 意味着 worker 崩溃即 stalled 判死转 `submit_unknown`，**不自动重新计费**（远端是否已受理无法确认）。
- **错误分类**：提交时收到 HTTP 响应 → `failed`；无响应（超时/断连/进程崩溃）→ `submit_unknown`（结果未知/待人工，**禁止盲目重新计费**，上游 DashScope/LaoZhang 均不支持幂等键）；查询/下载/转存可安全重试。
- **幂等设计**：状态推进用条件 UPDATE（赢了才推进/释放槽）、确定性 jobId 重复投递被 BullMQ 去重、转存后条件 UPDATE 失败则删孤儿对象。不宣称恰好一次，靠「至少一次 + 消费端幂等」。
- **人工重试**：`POST /api/generations/:id/retry`（failed / submit_unknown → queued + 新发件箱事件，**会重新计费**，前端卡片有「重试」按钮）。
- **启动恢复**：worker 启动时视频 queued 补 submit 作业、视频 running 补 poll 作业（无 provider_task_id 的残缺状态置 submit_unknown）、图片 running → submit_unknown、workflow running 补当前步骤作业；同时 `reconcileFromDb` 按库中 running 计数重置全局在途信号量（崩溃泄漏自愈）。web/api 重启不影响 worker。
- **执行留痕**：`task_attempts` 表记录提交/失败/转存尝试与 provider_task_id、远端状态、可获取的费用信息等 meta；业务历史在 MySQL，不靠 Redis 保留策略。

## 数据库设计

迁移：`pnpm db:migrate`（`node scripts/db-migrate.mjs`，幂等）——连接信息取进程 env > 仓库根 .env；建库（utf8mb4）→ 按文件名顺序应用 `scripts/migrations/*.sql`（`_migrations` 表记录已应用项，重复执行跳过）→ 种入 admin 用户与其「默认创作」对话。

- `0001_init.sql`：原有三张表（users / conversations / generation_records，IF NOT EXISTS，存量库无副作用）
- `0002_refactor.sql`：outbox_events / task_attempts / workflow_definitions / workflow_runs / workflow_step_runs + mock 工作流定义种子
- `0003_agent.sql`：agent_sessions / agent_messages / agent_tool_calls（Agent 功能）；generation_records 加 `agent_session_id` 列，`conversation_id` 放宽为可空（Agent 任务不属于普通对话）
- `0004_gpt_image_26.sql`：generation_records 加图片输出格式、complexity、GIF 帧数/帧时长、背景参数列（重试/重新编辑可完整还原）
- `0005_nano_banana_3.sql`：加 Nano Banana 3 原生比例、位图分层数量与多图片产物 JSON 列（image_aspect_ratio / image_layer_count / image_assets）
- `0006_kling_draft.sql`：加 Kling 样片转正 `draft_id`（转正源样片 ID）与 `sample_id`（产出样片 ID）两列
- 老 MySQL 5.7 注意：utf8mb4 单键最长 767 字节，主键/唯一键 VARCHAR 上限 191（`_migrations.name` 等已按此设计）

### 关系图（文字版）

```
users 1 ──── n conversations 1 ──── n generation_records
（ conversations.user_id → users.id，ON DELETE CASCADE ）
（ generation_records.conversation_id → conversations.id，ON DELETE CASCADE；0003 起可空 ）
users 1 ──── n agent_sessions 1 ──── n agent_messages / agent_tool_calls（ON DELETE CASCADE）
agent_sessions 1 ──── n generation_records（agent_session_id 关联，无外键）
generation_records 1 ──── n task_attempts        outbox_events（独立，payload 指向记录/运行/会话）
workflow_definitions 1 ──── n workflow_runs 1 ──── n workflow_step_runs（ON DELETE CASCADE）
```

### users — 用户

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | BIGINT UNSIGNED PK AI | 用户 id |
| username | VARCHAR(64) UNIQUE NOT NULL | 登录名 |
| password_hash | VARCHAR(255) NULL | scrypt 哈希（`salt:hash` hex，非明文） |
| nickname | VARCHAR(64) NOT NULL DEFAULT '' | 昵称 |
| avatar_url | VARCHAR(512) NULL | 头像 |
| created_at / updated_at | DATETIME | 创建/更新时间（自动维护） |

### conversations — 对话（创作会话）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | BIGINT UNSIGNED PK AI | 对话 id |
| user_id | BIGINT UNSIGNED NOT NULL FK | 所属用户（→ users.id，级联删除） |
| title | VARCHAR(255) NOT NULL DEFAULT '新对话' | 标题（首条生成后自动命名） |
| cover_url | VARCHAR(512) NULL | 封面（最新成功记录的视频路径） |
| created_at / updated_at | DATETIME | 创建/更新时间 |
| 索引 | INDEX(user_id, updated_at) | 按用户查最近对话 |

### generation_records — 生成记录（任务持久层）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | BIGINT UNSIGNED PK AI | 任务 id（自增，前后端均以字符串使用） |
| conversation_id | BIGINT UNSIGNED **NULL** FK | 所属对话（→ conversations.id，级联删除；**0003 起可空：Agent 创建的任务不属于普通对话**） |
| agent_session_id | BIGINT UNSIGNED NULL | 所属 Agent 会话（0003 新增，无外键；普通对话任务为 NULL） |
| user_id | BIGINT UNSIGNED NOT NULL | 所属用户（冗余便于按人过滤） |
| creation_type | VARCHAR(32) NOT NULL DEFAULT 'video' | 创作类型（video/image） |
| provider | VARCHAR(32) NOT NULL DEFAULT 'wan30' | provider 注册名 |
| mode | VARCHAR(16) NOT NULL | 生成模式（reference/frames/text） |
| prompt | MEDIUMTEXT NULL | 提示词 |
| media | JSON NULL | 素材数组（存 OSS key / link url，不存临时 URL） |
| model | VARCHAR(64) NOT NULL | 模型（wan3.0-video / -prime、happywan / -prime、kling/kling-v4.5-preview-video-generation、pixverse/pixverse-v7-r2v、gpt-image 系列、gemini-nano-banana-3） |
| ratio / resolution | VARCHAR(16) / VARCHAR(8) | 宽高比 / 分辨率（PixVerse 另支持 `3:2`/`2:3` 与 `2K`；**图片任务复用这两列存 imageSize / imageQuality**，免表结构变更） |
| duration | INT NOT NULL | 时长（Wan3.0 2-30、HappyWan 2-45 且 -1 智能；Kling 4.5 为 3-45 整数、PixVerse V7 为 3-60 整数，后两者无智能时长） |
| audio / prompt_extend / watermark | TINYINT(1) | 声音 / 智能改写 / 水印 |
| seed | INT NULL | 随机种子 |
| image_output_format / image_complexity | VARCHAR(16) NULL | 图片输出格式（png/jpeg/webp/gif/svg）/ 2.6 规划力度（0004 新增） |
| image_frame_count / image_frame_duration_ms | INT NULL | GIF 帧数 / 每帧时长毫秒（0004 新增） |
| image_background | VARCHAR(16) NULL | 图片背景（auto/transparent/opaque；透明仅 PNG） |
| image_aspect_ratio / image_layer_count | VARCHAR(16) / INT NULL | Nano Banana 3 原生比例 / 位图分层数（0005 新增） |
| image_assets | JSON NULL | 多图片产物 OSS keys（含主图；SVG+预览或全部分层，0005 新增） |
| draft_id / sample_id | VARCHAR(64) NULL | Kling 样片转正（0006 新增）：`draft_id` 为转正任务使用的源样片 ID（`input.draft_id`，retry 沿用）；`sample_id` 为样片任务产出的样片 ID（`output.id`） |
| status | VARCHAR(16) NOT NULL DEFAULT 'queued' | queued/running/succeeded/failed/**submit_unknown** |
| provider_task_id | VARCHAR(64) NULL | 百炼远端任务 id |
| video_path | VARCHAR(512) NULL | 产物 OSS key（assets/generated/&lt;videos&#124;images&gt;/&lt;userId&gt;/&lt;随机32位&gt;.&lt;mp4&#124;png&#124;jpg&#124;webp&#124;gif&#124;svg&gt;） |
| error | VARCHAR(1024) NULL | 失败原因 |
| created_at / updated_at | DATETIME | 创建/更新时间 |
| 索引 | INDEX(conversation_id, created_at)、INDEX(status) | 按对话查记录 / 启动恢复未完成 |

### outbox_events — 事务发件箱（0002 新增）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | BIGINT UNSIGNED PK AI | 事件 id |
| event_type | VARCHAR(64) NOT NULL | generation.dispatch / workflow.start |
| payload | JSON NOT NULL | 如 `{recordId}` / `{runId}` |
| status | VARCHAR(16) NOT NULL DEFAULT 'pending' | pending/dispatched/failed（attempts>=20 置 failed，人工介入） |
| attempts / last_error | INT / VARCHAR(1024) | 投递尝试次数 / 最近错误 |
| created_at / dispatched_at | DATETIME | 创建 / 派发时间 |
| 索引 | INDEX(status, id) | 派发器按 id 序扫 pending |

### task_attempts — 任务执行尝试记录（0002 新增）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | BIGINT UNSIGNED PK AI | 记录 id |
| record_id | BIGINT UNSIGNED NOT NULL | 所属生成记录（索引） |
| kind | VARCHAR(32) NOT NULL | video.submit / video.poll / video.transfer / image.run / workflow.step |
| attempt / status / error | INT / VARCHAR(16) / VARCHAR(1024) | 第几次 / succeeded/failed / 错误 |
| meta | JSON NULL | provider_task_id、远端状态、可获取的费用信息等 |
| created_at / finished_at | DATETIME | 起止时间 |

### workflow_definitions / workflow_runs / workflow_step_runs — 工作流（0002 新增）

- **workflow_definitions**：定义版本表。`name + version` 唯一（UNIQUE KEY），`definition` JSON 为该版本完整定义快照（步骤列表）。
- **workflow_runs**：运行实例。`definition_id / definition_version` 冗余 + **`definition_snapshot` 存启动时定义快照**（编辑草稿/发新版本不影响运行中实例）；`status`（running/succeeded/failed）、`input` / `output` JSON、INDEX(status)。
- **workflow_step_runs**：步骤执行记录。`run_id + step_key` 唯一（UNIQUE KEY，级联删除），`seq` 顺序号，`status`（pending/running/succeeded/failed/skipped）、`attempts`、`input` / `output` / `error`。

### agent_sessions / agent_messages / agent_tool_calls — Agent 会话（0003 新增）

- **agent_sessions**：Agent 制作流程会话。`stage` 状态机 8 态（collecting/script_review/asset_prompts_review/image_generating/asset_select/video_review/video_generating/delivered），`status`（active/failed/done）；`running` 为**会话级互斥标志**（同一会话同时只有一个 agent.run 在执行，条件 UPDATE 抢锁）；`model_prefs` 会话级生图/生视频模型偏好（NULL=系统默认）；`context` JSON 累积已确认流程产物（剧本/资产提示词/选定资产/视频计划 + LLM 提案 draft）；`summary` + `summary_up_to` 是记忆压缩的滚动摘要与其覆盖到的消息 id；INDEX(user_id, updated_at)。
- **agent_messages**：会话消息全量（短期记忆，LLM 上下文由 worker 从此装配）。`role`（user/assistant/tool）、`kind`（text/proposal/task_status/error）、`payload` JSON 富内容（提案 JSON、任务 id 列表、附件 key）、`token_usage` JSON（assistant 行的 token 用量）、`status`（pending/done/failed）；FK → agent_sessions 级联删除，INDEX(session_id, id)。
- **agent_tool_calls**：工具调用审计（权限校验后的每次工具执行成功/失败都留痕）。`tool`、`input` / `output` JSON（output 摘要化 ≤4KB，不存大段内容/base64）、`status`（succeeded/failed）、`error`、`message_id`（触发它的 assistant 消息，可空）。

## API

所有 API 由 **Fastify（apps/api，:3001）** 提供；浏览器走 web 的同源 `/api/*` 代理（rewrites → `API_INTERNAL_URL`），cookie 随请求自动携带。除 `/api/auth/*` 与 `/api/health` 外均需登录，未登录返回 401。

### 认证

- `POST /api/auth/login` — `{username, password}`，成功种 httpOnly cookie `lf_session`
- `POST /api/auth/logout` — 清除会话
- `POST /api/auth/register` — `{username, password, nickname?}` 预留注册接口（用户名 2-32 位、密码 6-64 位，重名 409；UI 不暴露入口；**默认关闭返回 404，`OPEN_REGISTER=true` 才开放**）
- `GET /api/auth/me` — 当前用户

### 对话

- `GET /api/conversations` — 当前用户对话（updated_at 倒序）
- `POST /api/conversations` — 新建（`{title?}`）
- `PATCH /api/conversations/[id]` — 改标题/封面 `{title?, coverUrl?}`
- `DELETE /api/conversations/[id]` — 删除对话，生成记录级联删除，OSS 产物对象一并清理（**对话内还有 queued/running 任务时返回 400 拒绝**）

### 生成 / 素材 / 资产

- `POST /api/generations` — body 必填 `conversationId`，其余同前（creationType/mode/prompt/mediaIds/model/ratio/resolution/duration/audio/count/seed/promptExtend/watermark；**creationType=image 时用 imageSize/imageQuality/imageOutputFormat/imageComplexity/imageFrameCount/imageFrameDurationMs/imageBackground，素材仅 reference_image 且 ≤5 张**）。**事务写 generation_records + outbox_events，不直接入队**
- `GET /api/generations?conversationId=` — 当前用户任务（可按对话过滤）+ 队列概览（OSS key 现签 6 小时签名 URL 下发）
- `POST /api/generations/[id]/retry` — 人工重试（**新增**）：仅 failed / submit_unknown 可重试，置 queued + 新发件箱事件（条件 UPDATE 防并发重试）；**会重新计费**
- `POST /api/generations/[id]/convert-draft` — Kling 480P 样片转 1080P 正片（body 可空或 `{ count?: 1-4 }`）：校验源任务属本人且为成功态 Kling 480P 样片（有 `sample_id`、非转正产物），以源 `sample_id` 作 `input.draft_id` 新建独立 1080P 任务（提示词/素材/时长/比例沿用样片），**每次转正独立计费**
- `DELETE /api/generations/[id]` — 删除任务（限本人、**限终态 succeeded/failed/submit_unknown**，生成中返回 400）及产物 OSS 对象
- `GET /api/uploads/policy?kind=image|audio|video|doc[&name=文件名]` — 签发 OSS PostObject 直传凭证（5 分钟有效）：node:crypto 手写 policy + HMAC-SHA1 签名，返回 `{host, OSSAccessKeyId, policy, signature, prefix, key, kind, maxMB}`；host 强制公网 endpoint（配置 region 为内网地址时自动去 `-internal` 后缀）
- `POST /api/uploads/complete` — 浏览器 PostObject 直传 OSS 成功后登记资产，body `{key, size, lastModified?}`；校验登录 + key 归本人素材目录 + 扩展名过 detectKind，返回 `AssetObject`（含 1h 签名 url）。**不做 oss.put**
- `POST /api/uploads` — 旧的服务端中转上传（multipart → oss.put），**保留作回退路径，前端不再调用**
- `GET /api/assets?kind=` / `DELETE /api/assets` — 资产列表（按用户过滤，图片/视频含生成产物）/ 删除（嵌套用户目录限本人；**历史扁平遗留文件仅 admin 可删**）
- `POST /api/assets/sign` — 批量重签 1 小时预览 URL（body `{keys: string[]}`，仅本人资产）；query **`download=1&name=<文件名>`** 时签名带 `Content-Disposition: attachment`，前端 `<a>` 点击直连下载——链接导航不走 CORS，bucket 无需配 CORS
- `GET /api/assets/download?key=&name=` — 代理下载（同源流式转发 + attachment，仅本人资产；**保留作回退/特殊场景**——正常下载用 sign 的 `download=1` 直连签名，文件流量不过服务器）
- `POST /api/assets/download-zip` — 打包下载（body `{keys, name?}`，JSON 或 form-urlencoded；仅本人资产、任一 key 不过整体 400、上限 50；**手写最小流式 ZIP**：store 模式 + data descriptor，CRC32 边下边算不整读内存；前端用隐藏 iframe 表单提交避免 fetch blob 占内存）

### 健康检查与工作流（新增）

- `GET /api/health` — 探活（公开路径）：`{ok, db, redis, outboxPending}`，任一依赖 down 时状态码 503（响应形状不变）。**注意：经 web 代理访问会被 middleware 401（无 cookie 时），监控应直连 API :3001 或带 cookie**
- `POST /api/workflows/mock/runs` — 创建 mock-two-step 工作流运行 `{input?}`（事务：workflow_runs + 预建步骤 + outbox_events），返回运行视图（201）
- `GET /api/workflows/runs/[id]` — 查询运行视图（run 本体 + 各步骤状态）
- worker 自身健康检查：`GET http://<worker>:3002/health`（各队列 waiting/active 计数）

### Agent 会话与技能（新增）

- `POST /api/agent/sessions` — 新建 Agent 会话 `{skillSlug?, modelPrefs?}`（skill 不存在 / 模型偏好非法 400），201 返回会话
- `GET /api/agent/sessions` — 当前用户 Agent 会话列表（updated_at 倒序，LIMIT 100）
- `GET /api/agent/sessions/[id]` — 会话详情 `{session, messages, tasks}`（tasks 为本会话关联的生图/生视频任务，产物 URL 响应层现签 6 小时；前端 3s 轮询）
- `POST /api/agent/sessions/[id]/messages` — 用户发言 `{content, attachments?}`（content ≤20000 字；attachments 为本人 OSS 图片 key，进多模态上下文；非 active 会话 400）。**事务落 user 消息 + outbox `agent.run` 事件，由 worker 异步驱动 LLM 循环**，201 返回 `{messageId}`
- `POST /api/agent/sessions/[id]/confirm` — 结构化确认 `{action, selectedAssetKeys?, note?}`：action 与当前 stage 必须对应（confirm_script→script_review、confirm_asset_prompts→asset_prompts_review、select_assets→asset_select、confirm_video→video_review，不匹配 400）；同样走「消息 + agent.run」事务
- `GET /api/skills` — 平台技能列表（slug/name/description，存 OSS `skills/<slug>/SKILL.md`）
- `POST /api/skills/upload` — 上传/覆盖技能（multipart，**仅 admin**）：slug 字段 + 文件 1-20 个（单文件 ≤1MB），必须恰含一个根级 SKILL.md；**目录上传时相对路径走文件 part 的 fieldname 传递**（busboy 会把 filename 归一为 basename）

## 工作流（骨架 + Mock 样例）

本轮只落地工作流基础设施与最小验证样例，**不是通用工作流引擎**：

- 表结构：workflow_definitions（name+version 唯一，definition 为版本快照）/ workflow_runs（存 definition_snapshot，编辑草稿/新版本不影响运行实例）/ workflow_step_runs（run_id+step_key 唯一，级联删除）。
- Mock 工作流 `mock-two-step`：`POST /api/workflows/mock/runs {input}` → stepA（trim + 截断 100 字）→ stepB（依赖 stepA.output，缺失则整个 run failed「步骤依赖未满足」）→ 结果存 run.output；`GET /api/workflows/runs/:id` 查 run+steps。用途是验证**步骤依赖 / 持久化 / 失败边界**三件事；`workflow.step` 作业 `attempts: 2`（backoff 3s）。
- 业务边界约定（短剧方向，后续迭代的架构基础）：项目/剧集/镜头/资产版本/生成任务的边界划分；画布节点引用业务 ID（布局与执行状态分离，React Flow 为方向）；Agent 经「有鉴权 + Schema + 调用记录」的工具接口访问能力。本轮仅落骨架与 Mock，不实现产品页面。

## 目录结构

```
apps/
├── web/                            # @luminaflow/web — Next.js 前端（无 Route Handler）
│   └── src/
│       ├── middleware.ts           # 登录守卫（仅 cookie 存在性检查；验签在 api 侧）
│       ├── app/                    # page.tsx（生成页）/ login / assets / Sidebar / globals.css
│       ├── components/             # LazyVideo.tsx / icons.tsx / agent/（AgentPanel / AgentComposer / SkillPicker / PreferencePanel）
│       └── lib/                    # types.ts / agentTypes.ts / models.ts / promptText.ts / composerStore.ts
├── api/                            # @luminaflow/api — Fastify 业务接口
│   └── src/
│       ├── main.ts                 # 入口：组装真实依赖 → buildApp → listen → 优雅退出
│       ├── app.ts                  # 应用工厂（空 JSON body 容忍、统一错误脱敏、x-request-id）
│       ├── plugins/auth.ts         # Origin 防护 + 会话解析钩子
│       └── routes/                 # auth / conversations / generations(含 retry) / uploads / assets / health / workflows / agent / skills
├── worker/                         # @luminaflow/worker — BullMQ 消费进程
│   └── src/
│       ├── main.ts                 # 入口：装配依赖 → 注册 Worker → 恢复扫描 → outbox 重复作业 → 健康检查
│       ├── queues.ts               # Queue/Worker 工厂与作业选项（jobId 幂等键、attempts/退避）
│       ├── recover.ts              # 启动恢复扫描（视频续跑 / 图片 submit_unknown / 工作流补作业）
│       ├── processors/             # videoSubmit / videoPoll / videoTransfer / imageRun / outboxDispatch / workflowStep / agentRun / agentProgress
│       ├── db.ts / media.ts / health.ts / common.ts
packages/
├── contracts/src/index.ts          # @luminaflow/contracts — TypeBox Schema + 共享类型 + JobPayload/QUEUE_NAMES/makeJobId
└── server/src/                     # @luminaflow/server — 仅服务端共享模块（全工厂函数，import 无副作用）
    ├── config.ts                   # .env 加载 + 校验（向上找 pnpm-workspace.yaml 定位根）
    ├── db.ts / redis.ts / oss.ts   # 连接池 / Redis / OSS 客户端 + signUrl（缓存 + 300s 窗口对齐）+ isOwnAssetKey
    ├── auth.ts                     # scrypt 密码哈希 + HMAC 会话签发/校验
    ├── inflight.ts                 # 供应商侧全局在途信号量（Redis Lua）+ reconcileFromDb
    ├── rateLimit.ts                # 登录限流（Redis 计数，fail-closed）
    ├── outbox.ts / tasks.ts / uploads.ts / logger.ts
    ├── agent/                      # Agent 服务端基础：sessions/skills/llm/context/tools(10 个工具)/loop(工具调用循环)
    └── providers/                  # 接口 types / 注册表 registry / wan30（视频）/ gptImage2（图片）/ mock
scripts/
├── db-migrate.mjs                  # 版本化迁移（_migrations 表，幂等）+ 种子 admin
├── migrations/                     # 0001_init.sql / 0002_refactor.sql
├── dev.mjs                         # 开发三进程一键启动
└── test-prompt-text.mjs            # promptText 单测（路径已改 apps/web）
.env.example                        # 环境变量模板（入库）
.env                                # 真实配置（gitignore）
```

## 如何新增一个 provider（接生图 / 其他视频模型）

1. 在 `packages/server/src/providers/` 下新建文件，实现 `GenerationProvider` 接口（`submit(input) -> {taskId}`、`poll(taskId) -> {status, videoUrl?, imageBase64?, error?}`；同步接口还需 `cancel(taskId)`）。
2. 在 `packages/server/src/providers/registry.ts` 中注册。
3. 队列调度、轮询、签名 URL、产物转存 OSS、前端历史流全部复用；创作类型用 `generation_records.creation_type` 字段区分。

> 同步接口（非异步任务）的接法参考 `gptImage2.ts`：submit 启动请求后立即返回本地 taskId，
> poll 非阻塞查询内存中的结局。拿到 b64 后调用 worker 注入的 `onImageReady` 回调**立即转存 OSS
> 并释放 base64 内存**，poll 返回 OSS key。注意行为约定：worker 崩溃/重启后进行中的同步请求
> 结局随进程消亡，任务转 `submit_unknown` 等人工重试（**不自动重新计费**）。

## 测试与验收

- 单测 **278 个**（packages/server 107 / apps/api 90 / apps/worker 81，共 27 个测试文件）：`pnpm test`，node:test + tsx，**不依赖真实 DB/Redis/OSS/模型/LLM**（fake 依赖注入）。
- `pnpm build` + `pnpm lint` + `pnpm typecheck` 必须零错误。
- 集成验证用 Mock Provider：`.env` 设 `ENABLE_MOCK_PROVIDER=true`，provider 替换为 mock，不发起真实计费请求。
- 旧 `scripts/test-prompt-text.mjs` 保留可用（prompt 提取纯函数单测）。

## 新旧切换（从 Next 单工程升级）

1. **停旧版 Next 服务**：旧内存队列随之消失，不存在双执行方；进行中的同步图片请求被中断（对应任务后续按 submit_unknown 处理）。
2. 按 `.env.example` 准备 `.env`（旧 JSON 配置项一一对应，**Redis 等新增项需手工补填**）；`pnpm db:migrate`（幂等，存量库无副作用）。
3. 启动新 api + worker + web。worker 恢复逻辑自动接管：queued/running 视频任务补作业续跑；running 图片任务标记 `submit_unknown` 等人工重试。
4. 历史数据库行、OSS key、资产归属规则（含历史扁平文件仅 admin 可删）全部兼容，无需数据迁移。

## 已知限制

- **真实供应商验证范围**：HappyWan 标准版已实测 480P/2 秒成功，Prime 已经用户真实生成验证；Kling 4.5 Preview 已实测 480P/3 秒文生视频与首帧生视频成功（API → outbox → BullMQ → submit/poll → 转存 OSS → 签名 GET 播放），已实测 480P/3 秒样片经 `convert-draft` 转为 **1920×1080** 正片成功（上游 `usage.SR="1080"`、转存 OSS 播放正常），并验证风控失败原因透传及参数 400 拦截；PixVerse V7（`pixverse/pixverse-v7-r2v`）已实测 480P/3 秒有声参考图任务全链路成功（转存 OSS）与 2 段参考视频 + `auto` 比例生成成功，参数非法异步失败及 API 400 拦截已验证；Nano Banana 3 已实测分层 SVG（SVG+PNG）、3 层位图（JPEG 背景+2 张透明 PNG）及 GIF 空响应。Wan3.0 / LaoZhang GPT Image 上线前仍需按实际线路小流量验证
- **行为变更**：同步图片请求被 worker 重启/崩溃中断后，任务转 `submit_unknown` 等人工重试（旧版是自动重新入队重提、会重新计费）；submit_unknown 不自动处理
- running 视频任务兜底：超 30 分钟未完成或连续 20 次轮询失败自动置 failed（释放并发槽）
- Wan3.0 的 21:9 为变通实现：UI/DB 记 21:9，submit 时转 `adaptive` 并在 prompt 开头注入「【生成比例】21:9」（见 `packages/server/src/providers/wan30.ts`）；HappyWan、Kling 4.5 与 PixVerse 原生支持 21:9（PixVerse 参数名为 `aspect_ratio` 直接透传 `21:9`）
- 会话 cookie 为自签 HMAC（无服务端会话表），签发后到期前无法单独吊销；改 SESSION_SECRET 可全部失效
- 注册接口 `POST /api/auth/register` 默认关闭（`OPEN_REGISTER`，预留未暴露 UI）
- **登录限流 fail-closed**：Redis 不可用时登录接口返回 503（宁可短暂不可用，也不放开防爆破）
- API 错误响应统一脱敏：500 级记日志原文，响应只给通用文案（不透出 OSS/MySQL/Redis 内部细节）
- 素材签名预览 URL 1 小时过期，页面停留过久缩略图可能失效（前端 ResignImg onError 自动重签一次兜底）
- 资产列表 `max-keys=1000` 未分页
- worker 优雅退出等待在途作业最长 60s（图片同步长请求），超时强退（中断任务按 stalled 判死转 submit_unknown）
- 参考视频/音频「总时长 ≤15s」、图片尺寸/宽高比限制未做服务端预校验，不符合时由百炼在生成阶段报错并展示在卡片上
