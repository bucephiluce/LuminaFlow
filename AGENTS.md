# LuminaFlow 维护指南（给 AI / 人类维护者）

> 功能清单、数据库设计、API 一览见 [README.md](README.md)。本文件只写「接手维护必须知道的」：工作流、约定、坑。
> 改动了本文涉及的约定/结构时，请同步更新本文与 README。

## 项目速览

- pnpm monorepo（pnpm@11.21.0 固定，Node >= 24，TS strict）：`apps/web`（Next.js 16 + React 19 + Tailwind v4，纯前端）+ `apps/api`（Fastify 5 + TypeBox，全部业务接口）+ `apps/worker`（BullMQ 5 + Redis 消费进程）+ `packages/contracts`（TypeBox 契约，浏览器安全）+ `packages/server`（服务端共享模块，全工厂函数）。
- 业务：AI 视频/图片生成工作台。视频：Wan3.0、HappyWan、Kling 4.5 Preview（`kling/kling-v4.5-preview-video-generation`，provider `kling`）、PixVerse V7（`pixverse/pixverse-v7-r2v`，provider `pixverse`），均走百炼异步任务 API、共用 `DASHSCOPE_API_KEY`；图片：LaoZhang gpt-image 2/2.5/2.6 系列（OpenAI images 同步长请求，默认 `gpt-image-2.6-web`）与 Nano Banana 3（`gemini-nano-banana-3`，default 分组，Gemini 原生 generateContent）。各模型参数档位、比例/时长/分辨率限制与价格见 README「功能」及各「使用注意」。
- 存储：MySQL（RDS）持久层；素材与产物存自有 OSS；Redis 做队列/在途信号量/登录限流。
- 端口：web 3000 / api 3001 / worker 健康检查 3002。浏览器只访问 web，经 rewrites 同源代理到 api（目标取 `API_INTERNAL_URL`）。
- 启动：`pnpm dev`；验收门禁：`pnpm build` + `pnpm lint` + `pnpm typecheck` + `pnpm test` 必须零错误。
- 登录账号：`admin` / `luminaflow`（`pnpm db:migrate` 种入）。

## 工作约定

- 代码注释、commit message 用中文，密度与风格跟周边代码一致。
- 每轮需求验收（build + lint + typecheck + test + 必要的人工/接口验证）后提交一个 commit，用户已授权，不用每次询问。
- 改后端逻辑（packages/server、apps/api、apps/worker）后，确认 api/worker 已重启（dev 下 tsx watch 自动重启）再做运行时验证；手动起的 worker 会在监听健康端口前跑 `recoverOnStartup`，同机已有栈时绝不起第二个 worker（见坑 22）。
- 共享模块纪律：**没有万能 utils 包**；`packages/contracts` 禁止 import Node 内置模块/DB/OSS SDK（浏览器安全，eslint 未强制、靠人工遵守）；`packages/server` 全部工厂函数，import 不启动 worker/定时器/迁移、不读文件（`getConfig()` 首次调用才加载 `.env`）。

## 已知坑（都踩过，勿重复）

### 仍然有效（继承自旧架构）

1. **dev server globalThis 缓存已废弃**：api/worker 是独立进程，不存在单工程 globalThis 单例缓存问题。
2. **Git Bash 里 curl 发中文按 GBK 乱码**：测 API 用 `node -e 'fetch(...)'` 代替 curl。
3. **签名 URL 必须走 `signUrl` 缓存**：`signUrl`（`packages/server/src/oss.ts` 的 `createSignUrl`）进程内缓存 + 过期时间向上对齐 300s 窗口，保证跨实例同窗口签名一致；每次重签会让前端 4s 轮询反复全量下载视频。验证签名产物用 **GET 不用 HEAD**（签的是 GET，HEAD 会被 OSS 判签名不符返回 403）。
4. **视频必须懒加载**：历史卡片、对话封面、资产网格一律用 `apps/web/src/components/LazyVideo.tsx`，不裸写 `<video src>`；生成图片直接用 `<img>`（加 eslint-disable 注释，同现有写法）。
5. **21:9 按模型区分**：Wan3.0 ratio 仅支持 adaptive/16:9/4:3/1:1/3:4/9:16，传 21:9 报 InvalidParameter——`wan30.ts` submit 转成 `adaptive` 并在 prompt 开头注入「【生成比例】21:9」。HappyWan、Kling 4.5、PixVerse 原生支持 21:9 直接透传（PixVerse 参数名是 `aspect_ratio`，`adaptive` 映射 `auto`），不套用 Wan3.0 注入。
6. **middleware 只做存在性检查**：`apps/web/src/middleware.ts` 只查会话 cookie 存在性，验签在 API 侧 `verifySession`（所有受保护 API 都过它）。
7. **下载走签名 URL 直连**：bucket 无 CORS 不影响 `<a>` 导航下载——`/api/assets/sign?download=1&name=...` 带 `response-content-disposition: attachment` 由 OSS 直接附件响应（前端统一用此方式；`/api/assets/download` 仅作回退，打包 zip 走 `/api/assets/download-zip`）。CORS 只在 fetch 读取 / 浏览器直传时需要。
8. **生成中任务禁删**：queued/running 单删与对话级联删后端均拒（400），只有终态（succeeded/failed/submit_unknown）可删；submit_unknown 推荐「人工重试」（`POST /api/generations/:id/retry`），确认不要后也可删。
9. **running 任务不刷 updated_at**：库中无 remote_status 列；`video.poll` 等待期延迟重排不写库、瞬态 poll 失败只记日志与 `task_attempts` 不落 `error`（代码注释里的「旧坑 9」指此设计）。
10. **错误响应脱敏边界**：`apps/api/src/app.ts` errorHandler 对 4xx 给具体文案、5xx 记日志原文而响应只给「操作失败，请稍后重试」。此规则只管 API 即时响应；**任务执行失败原因**（`generation_records.error` 里的供应商 message，无堆栈无密钥）在任务卡片、Agent 挂起横幅、`agent.progress` 中直接展示，不做二次脱敏（`agentProgress.ts` 注释引用本条）。
11. **缩略图签名走批量**：Home 层收集可见任务 media key 一次 POST `/api/assets/sign`（signMap 透传 TaskCard → MediaThumbs），不逐个请求；预览图过期靠 `ResignImg` onError 对每 key 重签一次兜底。签名走 `signUrl`（坑 3）。
12. **浏览器直传 OSS（Post Policy）硬规矩**（代码注释引用本条编号）：① 浏览器用**公网 endpoint**——拼直传 host 去掉 `OSS_REGION` 里的 `-internal`（`apps/api/src/routes/uploads.ts` 已处理）；② policy 用 `node:crypto` 手写 base64(JSON) + HMAC-SHA1(accessKeySecret)，**不是** ali-oss SDK 签名；③ multipart 字段顺序固定 key→OSSAccessKeyId→policy→Signature→success_action_status→**file（必须最后）**；④ `success_action_status=200`（xhr.onload 按 200 判成功）；⑤ 凭证 5 分钟过期，403 提示重试；芯片删除经 `uploadXhrs` Map abort，排队任务凭 `uploadCancelled` 放弃。

### 新增（服务化重构后）

13. **BullMQ v5 自定义 jobId 禁含冒号**：分隔符用 `-`（`makeJobId`：`vsub-<id>` / `vpoll-<id>` / `vtr-<id>` / `img-<id>` / `wf-<runId>-<stepKey>`）。jobId 即幂等键，重复投递被去重。
14. **Fastify 空 body / 可选 body schema 两个坑**：① 空 JSON body 默认 400，`apps/api/src/app.ts` 已自定义 content type parser 容忍空 body，别改回默认 parser；② **路由别给可选 body 挂 `Type.Optional(Type.Object(...))` schema**（空 body 被 AJV 判 400）——学 `retry` 不声明 body schema，handler 内读 `request.body?.count`（`convert-draft` 同此写法）。
15. **图片任务中断语义是 `submit_unknown` 人工重试**：同步长请求发出后无法确认上游是否受理（无幂等键），禁止重启自动重提（会重复计费）。代码与文案统一用此语义。
16. **经 web 代理访问 `/api/health` 会被 middleware 401**（无 cookie 时）：探活直连 API `:3001` 或带 cookie；worker 健康检查是独立的 `:3002/health`。
17. **Origin 防护认 `x-forwarded-host`**：Next rewrite 会把 `Host` 改写成 `127.0.0.1:3001`，原始 Host 在 `x-forwarded-host`；`apps/api/src/plugins/auth.ts` 已优先比 `x-forwarded-host`，别改回只比 `Host`（否则同源写操作全 403）。`localhost` 与 `127.0.0.1` 不同源，本地验证地址与 Origin 统一用 `localhost`。
18. **Windows 控制台中文日志乱码**：`scripts/dev.mjs` 和 `.bat` 已 `chcp 65001`；绕过它们单独启动应用且控制台是 GBK 时需先手动 `chcp 65001`。
19. **busboy 把 multipart filename 归一为 basename**：目录上传相对路径必须走**文件 part 的 fieldname** 传递——`/api/skills/upload` 契约为「fieldname=相对路径，fieldname 为 `file` 时回落 filename」，前端 FormData 与新增多文件端点都按此办理。
20. **Agent 不用 LangChain 图与 checkpointer**（代码注释引用本条）：记忆在 MySQL，`createAgent`/`summarizationMiddleware` 强耦合自家 checkpointer 且难测。工具循环用 `packages/server/src/agent/loop.ts` 窄接口 `ToolCallingChatModel`（bindTools→invoke，可注入 fake），滚动摘要在 `agent/llm.ts` 手写，`agent/context.ts` 纯字符串拼装。
21. **Agent 会话锁（running 标志）生命期**：互斥靠 `acquireSessionRun` 条件 UPDATE（`running=0` 且 `status='active'` 才抢得到），抢不到 `moveToDelayed` 5s 重排；worker 启动 recover 一律 `running=0` 清零。处理器**必须先查会话状态再抢锁**（否则 failed/done 会话的 job 无限重排）。已知理论窗口：`create_*_tasks` 后、收尾落库前崩溃重跑可能重复建任务（收尾按库状态推进缓解；严格防重需 run 级去重键）。
22. **多实例 / Mock 隔离验证的共享面**：① `REDIS_KEY_PREFIX` 只隔离 BullMQ 键，`outbox_events` 是 MySQL 共享表——**任何在跑 worker 都会抢走 pending 事件**到它的命名空间执行（可能真调计费接口）。并行验证必须先停掉其他 worker；同机已有 dev 栈时直接复用（tsx watch 已热加载），不要再起临时 worker（它还会先跑 `recoverOnStartup` 把 running 图片任务置 submit_unknown）。② 脚本用 dotenv 正式加载 `.env`，不手动解析（引号密码会 WRONGPASS）。
23. **Windows Turbopack 崩溃与 `scripts/dev.mjs` 进程治理**（`dev.mjs` 注释引用本条）：Turbopack 原生崩溃（exit 3221226505 / 0xC0000409）先 `rm -rf apps/web/.next` 再启动。`dev.mjs` 已内置：① 子进程异常退出自动拉起（最多 5 次指数退避、稳定 60s 重置），按进程树 taskkill；② 启动前清 3000/3001/3002 残留监听进程（防 next dev 端口被占静默改 3001 撞 API）；③ 单实例接管：发现命令行含本仓库绝对路径的其他 `dev.mjs` 整树接管，并按命令行特征（仓库绝对路径 + apps\api/worker/web / `@luminaflow` / `next` / `tsx`）清扫孤儿栈。**改匹配逻辑时必须锚定仓库绝对路径**，匹配不到的相对路径 `dev.mjs` 只跳过并留痕，不误伤外部进程；也别绕过 `dev.mjs` 用 `taskkill //F` 强杀。
24. **会话失效跳登录**：`apps/web/src/components/AuthRedirect.tsx` 在根布局拦截 `window.fetch` 的 401 跳 `/login`（登录页除外）。数据请求直接靠它，但**别在登录页发会 401 的请求**。
25. **Nano Banana 3 的 HTTP 200 空图也扣费**：上游 200 即收费（GIF 请求实测即 200 空图），provider 必须判失败并提示先查老张调用日志、**不得自动重提**；该模型不开放 GIF。分层按返回张数收费，SVG+PNG 预览只收一次；多图 keys 全量写 `image_assets`，删任务/对话/Agent 会话时一并清理 OSS。
26. **Kling 4.5（`kling/kling-v4.5-preview-video-generation`）硬约束**（完整协议/价格/链路见 README「Kling 4.5 Preview 使用注意」，改参数或探测前必读）：分辨率 `parameters.resolution` 传小写 `"480p"`/`"1080p"`（由内部 `480P`/`1080P` 映射，无 720P/4k，禁传 `mode:"std"`）；时长 3–45 整数秒、固定有声（audio 传 true），不支持 `prompt_extend`/`seed`；`input.media.type` 仅 `first_frame`/`last_frame`（各 ≤1，不认 `reference_image`），不传 `shot_type`/`multi_prompt`/`mode`；**参数异步校验（submit 200、poll 才报 `FAILED`）且进 RUNNING 后不可取消——接口探测必须带必错毒针 `input.shot_type: "customize"`**。样片转正设 `input.draft_id` 后**禁传** `input.prompt`/`input.media`/`parameters.duration`/`parameters.aspect_ratio`，`resolution` 必须 `"1080p"`。Agent `referenceAssetKeys` 映射第 1 张首帧、第 2 张尾帧（>2 报错）。
27. **PixVerse V7（`pixverse/pixverse-v7-r2v`）硬约束**（完整协议/计费/素材规格见 README「PixVerse V7 参考生视频使用注意」，改参数或探测前必读）：仅支持 `mode="reference"`，上游强制 ≥1 个参考素材且 `prompt` 非空（API 拒绝 text/frames/零素材/`file`/`link`）；参考图 ≤30、视频 ≤5（累计 ≤30s）、音频 ≤5（实测上限）。比例走 `aspect_ratio`（内部 `adaptive`→`auto`，纯音频参考禁用 `auto`），`resolution` 大写 `480P/720P/1080P/2K`，`duration` 仅 3–60 JSON 整数（无智能时长，`"auto"`/`-1` 均报错）；不传 `ref_name`/`prompt_extend`/`size`/`mode`。`ResolutionSchema` 的 `"2K"` 与 `RatioSchema` 的 `"3:2"`/`"2:3"` 在非 PixVerse 模型 API 白名单层分别回落 `720P`/`16:9`。**submit 后 ~0.06s 即 RUNNING、cancel 必败——零成本探测只能用必 404 图片 URL 作毒针且间隔 ≥1.5s（防 429）**。计费时长 = 参考视频各段向上取整之和 + 输出时长（`usage.duration`）。

## UI 规范

- 配色只用 `apps/web/src/app/globals.css` `@theme` 里的语义色（paper/surface/ink/muted/faint/hairline/accent*/success*/danger*），不用 `gray-`/`blue-`/`violet-` 等原始色值类（eslint 未强制，靠人工遵守）。
- 光谱渐变（`.spectrum` / `.spectrum-text` / `.spectrum-border`）只用于三处：字标、composer 光晕描边、提交按钮。
- 图标统一用 `apps/web/src/components/icons.tsx` 的线性图标，不用 emoji；DOM API 场景（contentEditable 药丸）用其中的 `KIND_SVG` 字符串。
- 圆角：卡片/弹层 `rounded-2xl`，胶囊按钮 `rounded-full`，素材芯片 `rounded-xl`（composer 28px 是特例）；机器数据（队列数、耗时、尺寸）用 `font-mono`，拉丁字标用 `.font-display`。

## 架构关键点

- **BullMQ + Redis 是唯一调度入口**：任务状态机/编排以 `apps/worker/src/main.ts` + `apps/worker/src/processors/` 为准；API 只写 MySQL 发件箱（`dispatchGenerationTx`），不直接碰队列。持久层是 `generation_records`（状态含 `submit_unknown`），执行留痕在 `task_attempts`（外键列 `record_id`、无级联删除，清测试数据需手动先删）。
- **OSS 目录按用户隔离**：上传 `assets/<images|videos|audios|docs>/<userId>/`；产物 `assets/generated/<videos|images>/<userId>/<32位随机>.<ext>`（`randomBytes(16)` 命名防遍历）。访问控制一律过 `isOwnAssetKey`（`packages/server/src/oss.ts`）——**新增签名/删除/引用接口都必须过它**。多用户前的历史扁平 key（`assets/<dir>/<file>`）所有人可见（兼容保留），但**仅 admin 可删**。输出文件扩展名按真实文件头识别（`apps/worker/src/media.ts`），不固定 `.png`。
- **provider 抽象**：`packages/server/src/providers/`（`types.ts` / `registry.ts` / 视频 `wan30.ts`·`happywan.ts`·`kling.ts`·`pixverse.ts` / 图片 `gptImage2.ts`·`nanoBanana3.ts` / `mock.ts`）。视频任务经 `videoProviderForModel`、图片经 `imageProviderForModel` 选 provider（普通建单、Agent 建单/再生都走它们）；`ENABLE_MOCK_PROVIDER=true` 整体替换为 mock（prompt 含 `[mock-fail:原因]` 时 poll 判死透传原因）。同步接口 provider 按 `gptImage2` 模式：submit 返回本地 taskId，poll 非阻塞查结局，拿到 b64 经 `onImageReady` / `onImagesReady` 立即落 OSS 释放内存（回调内查删除竞态，转存失败即失败并清已存图层），实现 `cancel(taskId)` 与 pending 定期清扫。图片 `imageSize`/`imageQuality` 复用 `ratio`/`resolution` 两列（`packages/server/src/outbox.ts` 双向映射，`rowToTask` 图片读出 `resolution` 恒置 `"720P"`），format 弹层尺寸直传 `WxH`（`auto` 或每维 256–8192）不经 prompt 传递。
- **并发两层限流**：worker 本地 concurrency + Redis Lua 信号量全局在途上限（实现与槽位生命期见下方「任务调度」）。
- **登录**：scrypt 密码哈希 + HMAC cookie（`lf_session`，7 天，生产 secure）；登录限流 IP+username 连续失败 5 次锁 15 分钟，**Redis 计数且 fail-closed**（Redis 挂登录返回 503）。注册接口 `POST /api/auth/register` 默认关闭（`OPEN_REGISTER` 开启才可用）。
- **prompt 编辑器与草稿**：`apps/web/src/app/page.tsx` 的 contentEditable 非受控富文本，药丸为内嵌节点（data-token）；文本提取用纯函数 `apps/web/src/lib/promptText.ts`（改它必跑 `scripts/test-prompt-text.mjs`）。创作区快照在 `composerStore.ts`（模块级单例，F5 丢失）；草稿 `draftStore`（模块级 Map）按目标分存——普通模式键 `c<convId>-video|image`（无草稿时继承兼容投影：保留文本、图片目标只留图片芯片），Agent 键 `a<sessionId>`/`a-new`；切走保存、切来恢复，杜绝草稿串会话。
- **Agent（短剧制作）**：MySQL 三表（`agent_sessions` 8 态 stage + `running` 锁 + `context` + `summary`/`summary_up_to` / `agent_messages` / `agent_tool_calls`），写路径只走 `postAgentMessageTx`（事务：user 消息 + outbox `agent.run`），**API 不调 LLM**。worker `agentRun.ts`：先查状态再抢锁 → 确认动作 context 前置迁移 → 自管理滚动摘要 + 工具循环（`loop.ts`）→ **按工具明细与 context 变化确定性收尾推进 stage**（不信 LLM 文本）；`agent.progress` 由各生成处理器的 `onTerminal` 点位触发（jobId `aprog` 前缀幂等）做条件 stage 迁移。LLM 为百炼 `deepseek-v4.1-flash`（复用 `DASHSCOPE_API_KEY`）；工具在 `packages/server/src/agent/tools.ts`（生图拆 `create_image_tasks` + 图生图 `edit_image_tasks` 必传 1–5 张 `referenceAssetKeys`、视频 `create_video_tasks` 等），全部 `recordAgentToolCall` 留痕。**工具规则优先写 `tools.ts` 的 `.describe`**——`packages/server/test/agent.test.ts` 卡 `systemText.length < 11000`，别往 `context.ts` 常驻段堆长句。**提示词只写原则与边界、不写固定话术/选项清单**（示例须标注为示例）；下游步骤引用上游产物新 key，上游未完成只规划不建任务。Agent 任务 `conversation_id=null` + `agent_session_id` 关联会话。

## 任务调度（重点）

- **发件箱派发**：API 单事务写 `generation_records` + `outbox_events`；worker 派发器（Job Scheduler 3s 一拍串行扫表）把 pending 事件投到 `generation-video` / `generation-image`（workflow.start 投 workflow 首步骤）。Redis 挂时保持 pending（`GET /api/health` 的 `outboxPending` 可见）恢复后补偿；投递 `attempts>=20` 置 failed，人工修 `last_error` 后手工改回 pending。
- **视频三个作业**（共用 `generation-video` 队列保证同 recordId 有序）：`video.submit`（attempts:1，占不到槽延迟 5s 重排不占执行槽）→ 写 `provider_task_id`、置 running、入队 poll；`video.poll`（每 10s 同 jobId `moveToDelayed` 自循环，不占槽；30 分钟超龄 / 连续 20 次失败判死）→ 入队 transfer；`video.transfer`（attempts:3、指数退避 2s 起）转存 OSS。图片单作业 `image.run`（attempts:1），崩溃 stalled 由 failed 事件置 `submit_unknown`，**不自动重新计费**。
- **并发两层**：① worker 本地 concurrency（`WORKER_VIDEO_CONCURRENCY=5` / `WORKER_IMAGE_CONCURRENCY=10`）；② Redis Lua 信号量（`VIDEO_PROVIDER_MAX_INFLIGHT=10` / `IMAGE_PROVIDER_MAX_INFLIGHT=50`，`packages/server/src/inflight.ts`），启动 `reconcileFromDb` 按库中 running 重置。槽位：submit 获取 → 终态释放（succeeded 转交 transfer 结束释放）。
- **错误分类**：submit 收到 HTTP 响应 → `failed`；无响应（超时/断连/崩溃）→ `submit_unknown`（禁止盲目重新计费）；查询/下载/转存可安全重试。
- **幂等与恢复**：状态推进全用条件 UPDATE、jobId 去重、转存后条件 UPDATE 失败删孤儿 OSS、worker failed 事件兜底置终态并释放槽（不宣称恰好一次）。人工重试 `POST /api/generations/:id/retry`（failed/submit_unknown → queued + 新 outbox 事件，**会重新计费**）。启动恢复 `apps/worker/src/recover.ts`（注册 Worker 前执行）：video queued 补 submit、video running 有 provider_task_id 补 poll（无则置 submit_unknown）、image running → `submit_unknown`、workflow running 补首个非终态步骤。
- **优雅退出**：api 停收请求再关 Redis/DB（10s 兜底强退）；worker 先 pause 停接新作业、等在途完成（最多 60s）再关连接。

## 配置体系

- **唯一来源是环境变量**：进程 env > 根 `.env`（dotenv 不覆盖已有变量），加载在 `packages/server/src/config.ts`——从文件目录向上找 `pnpm-workspace.yaml` 定位仓库根（不依赖 cwd，`LUMINAFLOW_ENV_FILE` 可覆盖 `.env` 路径），`getConfig()` 缓存 + 启动校验（缺项只报变量名、不打印值）。
- `.env.example` 入库（仅占位符），`.env` 在 gitignore；服务端密钥不加 `NEXT_PUBLIC_` 前缀。
- **Redis 要求 `maxmemory-policy noeviction`**（当前阿里云公网实例已配置：该参数 `CONFIG SET` 不生效，只能控制台改，256MB 规格注意监控内存）；业务键与 BullMQ prefix 都带 `REDIS_KEY_PREFIX`（默认 `luminaflow`）。

## 数据库与迁移

- `pnpm db:migrate`（`scripts/db-migrate.mjs`）：连接取 env > `.env` → 建库 → 按文件名顺序应用 `scripts/migrations/NNNN_*.sql`（`_migrations` 表记录跳过，MySQL DDL 无事务，失败即停修复后重跑跳过已成功项）→ 种子 admin。表结构说明见 README「数据库设计」。
- **不改已应用的迁移文件，新增一律写下一个 `NNNN_xxx.sql`**；老 MySQL 5.7 utf8mb4 单键上限 767 字节，主键/唯一键 `VARCHAR` ≤ **191**。

## 工作流骨架与业务边界约定

- 骨架与 Mock 样例见 README「工作流（骨架 + Mock 样例）」（表结构、`mock-two-step` 步骤依赖、`workflow.step` attempts:2/backoff 3s）；它只验证依赖/持久化/失败边界，**不是通用工作流引擎**，本轮不做产品页面。

## 脚本

- `pnpm dev` → `scripts/dev.mjs`：一键拉起三进程（直接 `process.execPath` 起 Next/tsx CLI 不经 pnpm/cmd 壳，SIGINT 等按进程树清理，崩溃治理见坑 23）。
- `scripts/test-prompt-text.mjs`：prompt 提取纯函数单测（见「架构关键点」prompt 编辑器条）。

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
