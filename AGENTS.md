# LuminaFlow 维护指南（给 AI / 人类维护者）

> 功能清单、数据库设计、API 一览见 [README.md](README.md)。本文件只写「接手维护必须知道的」：工作流、约定、坑。
> 改动了本文涉及的约定/结构时，请同步更新本文与 README。

## 项目速览

- pnpm monorepo（pnpm@11.21.0 固定，Node >= 24，TS strict）：`apps/web`（Next.js 16 + React 19 + Tailwind v4，纯前端）+ `apps/api`（Fastify 5 + TypeBox，全部业务接口）+ `apps/worker`（BullMQ 5 + Redis 消费进程）+ `packages/contracts`（TypeBox 契约，浏览器安全）+ `packages/server`（仅服务端共享模块，全工厂函数、import 无副作用）。
- 业务：AI 视频/图片生成工作台。视频接入阿里云百炼 Wan3.0、HappyWan 与 Kling 4.5 Preview（共用 DASHSCOPE_API_KEY / DashScope 异步任务 API，默认 happywan-prime / 16:9；HappyWan 可选 happywan / happywan-prime，原生 21:9、2-45 秒；Kling 模型为 `kling/kling-v4.5-preview-video-generation`，provider 名 `kling`，仅文生/首帧/首尾帧、480P/1080P、3-45 整数秒、固定有声、原生 21:9；PixVerse 模型为 `pixverse/pixverse-v7-r2v`，provider 名 `pixverse`，参考生视频（仅全能参考、必传 ≥1 个参考素材+prompt，图≤30/视频≤5/音频≤5，480P-2K、3-60 整数秒））；图片接入 LaoZhang gpt-image 系列与 Nano Banana 3（gemini-nano-banana-3，default 分组，Gemini 原生 generateContent，支持 1K-8K、透明 PNG、位图分层、分层 SVG，不支持 GIF）；gpt-image 系列（gpt-image-2-vip / 2.5 web、flare-vip、sunburst-vip / 2.6 web、flare-vip、sunburst-vip，OpenAI images 协议，同步长请求，默认 gpt-image-2.6-web；两个 2.5 -vip 模型支持 low/medium/high/xhigh/max 五档质量，其余 low/medium/high，默认 high）；2.6 新增 complexity、GIF、透明 PNG 参数，2.6 Web 另开放 JPEG/WebP/SVG，VIP 不开放 SVG；2.5 的 Flare VIP / Sunburst VIP / Web 三线路均已实测支持透明 PNG；MySQL（RDS）做持久层；素材与生成产物存自有 OSS；Redis 做队列/在途信号量/登录限流。
- 端口：web 3000 / api 3001 / worker 健康检查 3002。浏览器只访问 web，经 rewrites 同源代理到 api。
- 启动：`pnpm dev`（三进程一键拉起）；验收：`pnpm build` + `pnpm lint` + `pnpm typecheck` + `pnpm test` 必须零错误。
- 配置**只有环境变量**（进程 env > 根 `.env`），加载在 `packages/server/src/config.ts`。旧 `luminaflow.config.json` 体系已随迁移完成一并删除。
- 登录账号：`admin` / `luminaflow`（`pnpm db:migrate` 种入）。

## 工作约定

- 代码注释、commit message 用中文，密度与风格跟周边代码一致。
- 每轮需求验收（build + lint + typecheck + test + 必要的人工/接口验证）后提交一个 commit，用户已授权，不用每次询问。
- 改了后端逻辑（packages/server、apps/api、apps/worker）后，必须确认 api/worker 进程已重启再做运行时验证（dev 下 tsx watch 会自动重启；异常时手动重启对应进程）。旧坑 1 的 globalThis HMR 缓存问题已随架构消失，不用再杀 :3000。
- 共享模块纪律：**没有万能 utils 包**；packages/contracts 禁止 import Node 内置模块/DB/OSS SDK（浏览器安全）；packages/server 全部工厂函数，import 不启动 worker/定时器/迁移、不读文件（getConfig() 首次调用才加载 .env）。

## 已知坑（都踩过，勿重复）

### 仍然有效（继承自旧架构）

1. ~~dev server 的 globalThis 缓存~~：**已不再适用**。旧单工程的 globalThis 单例队列/oss/db 已删除，api/worker 是独立进程。
2. **Git Bash 里 curl 发中文会按 GBK 编码乱码**：测 API 用 `node -e 'fetch(...)'` 代替 curl。
3. **签名 URL 必须稳定**：`signUrl`（`packages/server/src/oss.ts` 的 `createSignUrl`）进程内缓存 + **绝对过期时间向上对齐 300s 窗口**——同一窗口内任何实例对同一 key 签出的 URL 完全一致（跨实例稳定，api/worker 多进程不抖动）。任何「每次请求生成新签名 URL」的改动都会让前端 4s 轮询把每个视频反复全量下载——这是真实发生过的 OSS 流量事故。**新增签名场景必须走 `signUrl`**。
4. **视频必须懒加载**：历史卡片、对话封面、资产网格一律用 `apps/web/src/components/LazyVideo.tsx`（进入视口才挂 src，离开自动暂停），不要裸写 `<video src>`。生成图片直接用 `<img>`（加 eslint-disable 注释，同现有写法）。
5. **21:9 要按模型区分**：Wan3.0 ratio 官方仅支持 adaptive/16:9/4:3/1:1/3:4/9:16，直接传 21:9 会报 InvalidParameter，provider submit 时转成 `adaptive` 并在 prompt 开头注入「【生成比例】21:9」（`packages/server/src/providers/wan30.ts`）；HappyWan、Kling 4.5 与 PixVerse V7 原生支持 21:9，不能套用 Wan3.0 的 prompt 注入（注意 PixVerse 的比例参数名是 `aspect_ratio` 而非 `ratio`，且内部 `adaptive` 要映射成上游 `auto`）。
6. ~~Edge middleware 不能读配置文件~~：**已不再适用**（web 已无服务端 lib、无配置文件可读）。但约束仍在：`apps/web/src/middleware.ts` 只做会话 cookie 存在性检查，验签在 api 侧 `verifySession`（所有受保护 API 都过它）。
7. **下载走「签名 URL 直连」，bucket 无 CORS 也不影响**：历史误判是「浏览器 fetch 签名 URL 被 CORS 拦」（bucket 未配 CORS，`access-control-allow-origin` 缺失、预检 403，原 fetch blob 方案因此整体失效）。但 **`<a>` 链接点击/导航不走 CORS**——`/api/assets/sign?download=1&name=...` 预签名时带 `response-content-disposition: attachment`，OSS 直接以附件响应、浏览器弹保存框，文件流量不过服务器。`GET /api/assets/download` 流式代理保留作回退/特殊场景，前端不再引用。CORS 只在 **fetch 读取 / 浏览器直连上传**时才需要。打包 zip 因需服务端组装仍走 `/api/assets/download-zip`。
8. **生成中任务禁删**：queued/running 任务单删（400）与对话级联删（400）都被后端拒绝，只有终态（succeeded/failed/submit_unknown）可删——已计费或计费状态未知的进行中任务不允许被抹掉；submit_unknown 的推荐处置是「人工重试」（`POST /api/generations/:id/retry`），也允许确认不要后删除。
9. ~~running 任务的 updated_at 别乱刷~~：**由设计天然满足**。库里没有 remote_status 列；video.poll 等待期走延迟重排不写库，瞬态 poll 失败只记日志与 task_attempts 不落库 error，不会刷新 running 任务的 updated_at。
10. **错误响应脱敏**：Fastify 统一 errorHandler（`apps/api/src/app.ts`）：4xx 业务校验给具体文案，5xx 记日志原文、响应只给「操作失败，请稍后重试」，不把 OSS/MySQL/Redis 内部错误透给前端。**边界补充**：这条只管 API 响应层的即时错误；**任务执行层面的失败原因**（`generation_records.error` 里的供应商原文：上游饱和/参数非法/内容审核/超时等，worker 落库时已是 message 级、无堆栈无密钥）是对用户有用的信息——任务卡片、Agent 挂起横幅、agent.progress 消息都直接展示，不做二次脱敏。
11. **缩略图签名统一走批量**：历史卡片素材图由 Home 层收集所有可见任务的 media key 一次 POST `/api/assets/sign`（signMap 透传 TaskCard → MediaThumbs），不各自请求；预览图 1h 过期靠 `ResignImg` 的 onError 对该 key 重签一次兜底（每 key 只试一次防 404 循环）。签名一律走 `signUrl` 缓存（坑 3）。
12. **浏览器直传 OSS（Post Policy）的几条硬规矩**：① 浏览器必须走**公网 endpoint**——配置里的 `OSS_REGION` 可能是内网地址（`oss-cn-beijing-internal`，内网免流量但浏览器不可达），拼直传 host 时去掉 `-internal` 后缀（`apps/api/src/routes/uploads.ts` 已处理）；② ali-oss Node SDK 没有干净的 postPolicy API，policy 是 `node:crypto` 手写：base64(policy JSON) + HMAC-SHA1(accessKeySecret)，**不是** SDK 的签名；③ multipart 字段顺序固定 key→OSSAccessKeyId→policy→Signature→success_action_status→**file，file 必须最后**；④ `success_action_status=200` 让 OSS 以 200 空响应返回（默认 204 无 body，xhr.onload 里按 200 判断）；⑤ 凭证 5 分钟过期，xhr 403 即提示重试；芯片删除经 `uploadXhrs` Map abort（effect 统一同步 refChips/首尾帧槽位的存活集合），排队的上传凭 `uploadCancelled` 集合放弃。

### 新增（服务化重构后）

13. **BullMQ v5 禁止自定义 jobId 含冒号**：分隔符用 `-`（`makeJobId`：`vsub-<id>` / `vpoll-<id>` / `vtr-<id>` / `img-<id>` / `wf-<runId>-<stepKey>`）。jobId 即幂等键，重复派发被 BullMQ 去重。
14. **Fastify 对空 JSON body 默认 400**：`apps/api/src/app.ts` 已自定义 content type parser 容忍空 body（对齐旧 Next 行为——retry/logout 等无负载 POST 不报 400），别改回默认 parser。
15. **图片任务中断行为变更**：旧版「重启自动重提（重新计费）」已改为「`submit_unknown` 人工重试」——同步长请求发出后无法确认远端是否已受理（上游不支持幂等键），自动重提可能重复计费。写相关文档/文案/代码时用新语义。
16. **经 web 代理访问 `/api/health` 会被 middleware 401**（无 cookie 时）：监控/探活应直连 API :3001 或带 cookie；worker 健康检查是独立的 :3002 `/health`。
17. **Origin 防护必须认 `x-forwarded-host`**：Next rewrite 代理会把 `Host` 改写成上游地址（`127.0.0.1:3001`），原始 Host 在 `x-forwarded-host`——若直接拿 `Host` 与浏览器 `Origin` 比较，同源请求会全部 403（真实踩过：登录后一切变更类操作静默失败）。`apps/api/src/plugins/auth.ts` 已按 `x-forwarded-host` 优先比较。注意 `localhost` 与 `127.0.0.1` 是不同源，本地验证时访问地址与 Origin 要统一用 `localhost`。
18. **Windows 控制台中文日志乱码**：cmd/PowerShell 默认 GBK 代码页，pino 的 UTF-8 中文日志渲染为「鍒剧墖」式乱码。`scripts/dev.mjs` 启动时已自动 `chcp 65001`（.bat 里也有，双保险）；若绕过这两个入口单独启动某个应用且控制台是 GBK，需先手动 `chcp 65001`。
19. **busboy 把 multipart filename 归一为 basename**：目录上传（webkitdirectory）时文件 part 的 filename 会被剥掉路径（`@fastify/busboy/lib/utils/basename.js`），相对路径必须改走**文件 part 的 fieldname** 传递——`/api/skills/upload` 的契约即「fieldname=相对路径，fieldname 为 "file" 时回落 filename」，前端构造 FormData 与新增任何多文件上传端点都按此办理。
20. **LangChain 1.x 的 createAgent / summarizationMiddleware 强耦合自家 checkpointer**：createAgent 要真实 BaseChatModel 实例（单测无法注入脚本化 fake）且只回消息数组（收尾要工具调用明细还得反解）；summarizationMiddleware 压缩的是 agent 图内内存状态。项目记忆在 MySQL，不要 checkpointer——工具调用循环用 `packages/server/src/agent/loop.ts` 手写的窄接口版（`ToolCallingChatModel` = bindTools→invoke，可 fake），滚动摘要在 `agent/llm.ts` 手写同语义。接 LangChain 新能力前先核对这一约束。
21. **Agent 会话锁（running 标志）的生命期**：互斥靠 `acquireSessionRun` 条件 UPDATE（running=0 且 status='active' 才抢得到），抢不到 moveToDelayed 5s 重排；**worker 启动时 recover 一律 `running=0` 清零**（崩溃遗留锁），中断的 agent.run 由 BullMQ stalled 重投——重跑只有 LLM token 成本，不产生计费生成。已知理论窗口：agent.run 在「create_*_tasks 已执行、收尾未落库」时崩溃重跑可能重复建任务（收尾按库中状态推进只能缓解不能根除；如需严格防重，给工具加 run 级去重键）。注意抢锁 SQL 要求 active——处理器必须先查会话状态再抢锁，否则 failed/done 会话的 job 会无限重排。
22. **Mock 隔离验证的两道泄漏**：① `REDIS_KEY_PREFIX` 只能隔离 BullMQ 队列键，`outbox_events` 是 MySQL 共享表——**任何在跑的 worker（含用户的 dev stack）的派发器都会抢走事件**并投到自己的命名空间执行（真实踩过：隔离 mock 实例的视频任务被真实 worker 抢走，真调了 DashScope）。多实例并行验证必须先停掉其他 worker。② 手动解析 .env 会吞掉 dotenv 的引号语义（密码带引号时 WRONGPASS），脚本一律用 dotenv 正式加载。
23. **Windows 上 Turbopack 偶发原生崩溃（exit 3221226505 / 0xC0000409）**：属 Next/Turbopack 已知的 Windows 原生层崩溃，不可复现时先 `rm -rf apps/web/.next` 清缓存再启动。`scripts/dev.mjs` 已做两层兜底：① 子进程异常退出自动拉起（最多 5 次、指数退避、稳定运行 60s 重置计数），不再「一个进程崩溃拖死整套栈」，停止时按进程树 taskkill；② **启动前清理 3000/3001/3002 上的残留监听进程**——强杀/直接关控制台会留孤儿 node 占端口，而 next dev 端口被占会静默改用 3001（恰好是 API 端口，真实踩过：web 起在 3001、API 起不来、重启循环放大）。③ **单实例接管 + 孤儿栈清扫**（真实事故：dev.mjs 被 `taskkill //F` 强杀后残留不监听端口的 api/worker tsx 孤儿，第二套栈起来后两套互相按端口清理对方进程，web 连续崩溃 5 次全栈停摆）：启动时枚举进程——发现其他本仓库 dev.mjs（命令行含仓库路径，或其后代 node 命令行含仓库路径佐证）→ 打印「检测到已在运行的 dev 栈（PID xxx），自动接管」并整树 taskkill；再按命令行特征（含仓库绝对路径 + apps\api/worker/web / @luminaflow / next / tsx 标记）清扫残留栈子进程。匹配锚定仓库绝对路径，其他项目的 dev.mjs / next dev / 用户 IDE 不会被误伤；归属无法确认的相对路径 dev.mjs 只跳过并留痕。
24. **会话失效时页面必须跳登录**：proxy 只做 cookie 存在性检查，cookie 过期/换 SESSION_SECRET 后页面照渲染、数据接口全 401（表现为历史会话为空、资产页报错）。`apps/web/src/components/AuthRedirect.tsx` 在根布局全局拦截 `window.fetch` 的 401 跳 `/login`（登录页自身除外）。新增数据请求无需各自处理 401，但**不要在登录页发会 401 的请求**。
25. **Nano Banana 3 的 HTTP 200 空图也扣费**：老张文档明确上游 200 即收费（实测 GIF 请求即 200 空图），provider 必须判失败并提示先查调用日志，不得自动重提；该模型不提供 GIF 选项。分层按返回张数收费，SVG+PNG 预览只收一次；多图 keys 全量写 image_assets，删除任务/对话/Agent 会话时必须一并清理。
26. **Kling 4.5（`kling/kling-v4.5-preview-video-generation`）协议特殊性**：① 分辨率用 `parameters.resolution`（`"480p"`/`"1080p"` 小写，provider 由 `480P`/`1080P` 映射），**不能传 `mode: "std"`**（上游报错要求改用 `resolution`），不支持 720P/4k；② **参数异步校验**：非法 mode/duration/aspect_ratio 在 submit 时也返回 200 + task_id，约 0.5s 后 poll 才返回 `FAILED` + `InvalidParameter`（参数阶段失败不计费）；**用真实接口探测参数时必须保留一个必错参数兜底**（实测可靠的后期毒针是 `input.shot_type: "customize"`，它会先于模型级素材组合/prompt 检查必报错）——一旦进入 RUNNING 就取消不了（DashScope cancel 仅支持 PENDING），会真实计费；③ 时长仅 3-45 整数秒（拒绝 -1），固定有声（audio 传 true），不支持 prompt_extend/seed；④ `input.media.type` 只认 `first_frame`/`last_frame`（各 ≤1），不认 `reference_image`/`refer`/`middle_frame`，且 `shot_type`/`multi_prompt`/`mode` 均不传；⑤ Agent `create_video_tasks` 的 `referenceAssetKeys` 对 Kling 映射为第 1 张首帧、第 2 张尾帧（>2 张工具报错），默认清晰度 1080P、默认时长 5s；⑥ 输入素材过可灵内容风控，人像图可能报 `Failure to pass the risk control system`（判 failed 并原文展示，不计费）；⑦ **样片转正片（`draft_id`）**：设了 `input.draft_id` 后上游**禁传** `input.prompt`/`input.media`/`parameters.duration`/`parameters.aspect_ratio`（全由样片决定），`parameters.resolution` 必须 `"1080p"`，`watermark` 可传；样片 ID 取 poll `output.id`（provider 做 `output.id || taskId` 兜底），经 `PollResult.sampleId` → `VideoTransferJob.sampleId` → `succeedTransfer(..., sampleId)` 在转存终态写入 `sample_id` 列；转正入参 `draftId` 存 `draft_id` 列并由 `rowToTask` 还原（retry 自动沿用）；入口 `POST /api/generations/:id/convert-draft`（**坑：Fastify 路由别给可选 body 挂 `Type.Optional(Type.Object(...))` schema——空 body 会被 AJV 判 400；学 retry 不在 schema 声明 body，handler 内读 `request.body?.count`**）；另注意手动起临时 worker 会在绑健康端口前跑 `recoverOnStartup`（把库里 running 图片任务置 submit_unknown），同机验证若 3001/3002 已有栈在跑绝不能再起第二个 worker，直接复用现有栈（`tsx watch` 已热加载最新代码）。
27. **PixVerse V7（`pixverse/pixverse-v7-r2v`）参考生视频协议特殊性（全部真实接口实测）**：① provider `pixverse.ts`（`name: "pixverse"`），`videoProviderForModel` 按 `pixverse/` 前缀分流，registry 的 mock/真实两套都已注册；② **参考生视频非文生**：上游强制 `input.media` 至少 1 个元素（`Provide at least one reference in 'input.media'`）且 `prompt` 必填非空（≤20000 字），API 仅放行 `mode="reference"`，拒绝 text/frames/零素材/无 prompt/`file`/`link`；`reference_image`/`reference_video`/`reference_audio` 映射为上游 `image_url`/`video_url`/`audio_url`（图 ≤30、视频 ≤5、**音频上限文档没写但实测 ≤5**，第 6 段报 `Provide at most '5' audio references`），不传 `ref_name`（v7 支持自然语言/「图1」引用素材，避免 ref_name ≤30 字、全局唯一及与 `@ref_name` 一一对应的约束），也不传 `prompt_extend`/`size`/`mode`/`ratio`；③ 参数名与取值：`resolution` 大写直传 `480P/720P/1080P/2K`（`ResolutionSchema` 已加 `"2K"`，非 PixVerse 模型的 API 白名单仍把 `2K` 回落 `720P`）；比例走 `parameters.aspect_ratio`，内部 `adaptive` 映射 `auto`，`RatioSchema` 已加 `"3:2"`/`"2:3"`（非 PixVerse 模型仍回落 `16:9`）；`auto` 在**纯音频参考**时上游报 `aspect_ratio has an unsupported value`（API 已 400 拦截），多段参考视频 `auto` 实测可用；`duration` **网关强制 3-60 的 JSON 整数**——文档写的 `"auto"` 字符串、`-1` 和小数全部报 `must be a JSON number`，无智能时长（前端隐藏智能时长开关）；`seed` 实测 `-1`~`2147483647` 合法（`-1` 为随机，`2147483648` 报 `must be a JSON number`）；`audio` 可开关（有声无声同价）；④ **计费含参考视频时长**：480P 0.235 / 720P 0.469 / 1080P 0.939 / 2K 1.76 元/秒；`usage.duration` 是总计费秒数 = `input_video_duration`（参考视频各段向上取整求和）+ `output_video_duration`，参考图/音频不计费、失败不计费；上游 RPM 300、并发 **5（共享）**，统一走 `video` 信号量（默认 10，超额任务在上游排队不会失败）；⑤ **异步校验与不可取消**：网关校验顺序 `audio 类型 → resolution → media 项/数量/非空/ref_name → duration → aspect_ratio`，参数非法约 0.3s 在 poll 返回 `FAILED + InvalidParameter`（透传 `output.message`），poll 成功返回 `output.video_url`（`media.pixverseai.cn` 可直接 GET，无 `sampleId`、不出现 Kling 转正按钮）；**任务 submit 后约 0.06s 就进 RUNNING，DashScope cancel 基本必回 400 `UnsupportedOperation`，探测参数绝不可指望 cancel 止损**！安全零成本探测方法：用一个必 404 的图片 URL（前置拉取检查报 `The media URL returned an unsuccessful response` 必失败、不计费）作兜底毒针测其他参数组合；注意 submit 突发连发约 10 个会触发 HTTP 429，探测间隔 ≥1.5s；⑥ **测试开销预算**：`packages/server/test/agent.test.ts` 有 `systemText.length < 11000` 的 skill 截断断言（系统提示词固定开销已 ~2900 字），给 PixVerse 写工具规则优先写进 `tools.ts` 的 `.describe`（`referenceAssetKeys` schema 上限已放宽为 `.max(30)`，非 PixVerse 模型在运行时仍卡 ≤10 张；PixVerse 空参考报错、上限 30 张），别往 `context.ts` 常驻段落堆长句；图片任务复用 `resolution` 列存 `imageQuality` 不受 `"2K"` 入联合类型影响（`rowToTask` 图片读出恒置 `"720P"`）；⑦ 验证签名视频产物用 **GET** 不要用 HEAD（`signUrl` 默认签 GET，HEAD 会被 OSS 判签名不符 403）。

## UI 规范

- 配色只用 `apps/web/src/app/globals.css` `@theme` 里的语义色（paper/surface/ink/muted/faint/hairline/accent*/success*/danger*），禁止新引入 gray-/blue-/violet- 等原始色值类。
- 光谱渐变（`.spectrum` / `.spectrum-text` / `.spectrum-border`）是签名元素，只用于三处：字标、composer 光晕描边、提交按钮。
- 图标统一用 `apps/web/src/components/icons.tsx` 的线性图标，禁止 emoji；DOM API 场景（contentEditable 药丸）用其中的 `KIND_SVG` 字符串。
- 圆角：卡片/弹层 rounded-2xl，胶囊按钮 rounded-full，素材芯片 rounded-xl，composer 28px 是特例。
- 机器数据（队列数、耗时、文件尺寸）用 `font-mono`；拉丁字标用 `.font-display`（斜体衬线）。

## 架构关键点

- **BullMQ + Redis 是唯一调度入口**：旧的 globalThis 内存队列已删除。任务状态机/作业编排以 `apps/worker/src/main.ts` + `apps/worker/src/processors/` 为准；API 不碰队列（只写发件箱）。
- **任务持久层是 MySQL `generation_records` 表**，状态含 queued/running/succeeded/failed/**submit_unknown**；重启恢复见下方「任务调度」。执行留痕在 `task_attempts` 表（可放 provider_task_id、费用信息 meta），业务历史在 MySQL，不靠 Redis 保留策略。
- **OSS 目录按用户隔离**：上传 `assets/<images|videos|audios|docs>/<userId>/`；生成产物 `assets/generated/<videos|images>/<userId>/<随机32位>.<ext>`。访问控制靠 `isOwnAssetKey`（`packages/server/src/oss.ts`）——**新增任何资产相关接口（签名/删除/引用）都必须过这个校验**。多用户改造前的历史扁平文件（`assets/<dir>/<file>`）对所有用户可见（刻意保留的兼容），但**删除权限仅 admin**。
- **生成产物命名用 32 位随机码**（`randomBytes(16)`），不用顺序 id，防遍历。
- **prompt 编辑器是 contentEditable 非受控富文本**（`apps/web/src/app/page.tsx`），素材药丸是真实内嵌节点（data-token）；文本提取用纯函数 `apps/web/src/lib/promptText.ts`（单测 `scripts/test-prompt-text.mjs`，改提取逻辑必跑）。
- **创作区状态快照** `apps/web/src/lib/composerStore.ts`（模块级单例）：切到资产页再回来状态保留，F5 丢失是已知行为。**草稿按切换目标分存**（同文件 `draftStore`，模块级 Map）：普通模式键 `c<convId>-video|image`（视频/图片分草稿，切模式不再丢非图素材与首尾帧；同会话切模式目标无草稿时继承兼容投影——文本保留、图片目标只留图片芯片）、Agent 键 `a<sessionId>`/`a-new`（AgentComposer 按 draftKey 自存自取，merge effect 实时写本键）；切走保存、切来恢复、无草稿回空白，杜绝草稿串会话。
- **provider 抽象**：`packages/server/src/providers/`（接口 types.ts / 注册表 registry.ts / wan30.ts、happywan.ts、kling.ts、pixverse.ts 视频 / gptImage2.ts、nanoBanana3.ts 图片 / mock.ts）。新增生图或其他视频模型按 README「如何新增一个 provider」执行；`generation_records.creation_type` 区分 video/image，视频任务经 `videoProviderForModel`、图片任务经 `imageProviderForModel` 按模型选择 provider（普通建单与 Agent 建单/再生都要走它们）。**四个约定**：① 同步接口（如 LaoZhang）按 gptImage2 模式接——submit 启动请求即返回本地 taskId，poll 非阻塞查询结局；拿到 b64 经 worker 注入的 `onImageReady`（单图）/ `onImagesReady`（Nano 多图）回调**立即落 OSS 并释放内存**（回调内做删除竞态检查，转存失败即任务失败并清理已保存图层），poll 返回 OSS key(s)；同步接口 provider 还要实现 `cancel(taskId)`（中止 fetch + 清内存；pending entry 超时未取走会被定期 sweep 清扫）；② 图片任务的 imageSize/imageQuality 复用 `ratio`/`resolution` 两列落库（`packages/server/src/outbox.ts` 里双向映射，免表结构变更），2.6 的输出格式/complexity/GIF/背景参数由 0004 独立列持久化，Nano 的比例/位图分层/多图 keys 由 0005 的 image_aspect_ratio/image_layer_count/image_assets 持久化；③ **尺寸直选**：format 弹层尺寸区（1K/2K/4K 三排 × 10 比例共 30 档 + auto）选中值直接作为 imageSize（×→x）传给 API——route 校验为 auto 或每维 256-8192 的任意 WxH，gpt-image 系列实测任意尺寸精确返回；不再经 prompt 文本标记传递尺寸；④ **输出格式按真实文件头命名**（png/jpg/webp/gif/svg，`apps/worker/src/media.ts`），不得固定写 `.png`；2.6 Web 的 generations 开放 GIF/SVG，edits 仅开放 GIF（SVG 编辑上游返回 generations only），VIP GIF 尺寸与帧数上限在 API 层先校验。
- **并发两层限流**（见下方「任务调度」）：worker 本地 concurrency + Redis 信号量供应商侧全局在途上限；`ENABLE_MOCK_PROVIDER=true` 时 provider 注册表整体替换为 mock（验收/测试用，不发起真实计费请求）。mock 支持**指定失败注入**：prompt 含 `[mock-fail:原因]` 时 poll 判死并透传该原因（验证失败原因展示链路用）。
- **登录**：scrypt 密码哈希 + 自签 HMAC cookie（`lf_session`，7 天，生产 secure）；登录限流 IP+username 连续失败 5 次锁 15 分钟，**Redis 计数（跨实例共享）且 fail-closed**——Redis 挂则登录 503，宁可短暂不可用也不放开防爆破。注册接口 `POST /api/auth/register` 已预留但 UI 未暴露，**默认关闭**（`OPEN_REGISTER`，开了才可用）。
- **Agent（短剧制作）**：会话存 MySQL 三表（agent_sessions 状态机 8 态 stage + running 互斥标志 + context 产物累积 + summary 滚动摘要 / agent_messages 全量消息 / agent_tool_calls 工具审计），写路径（messages/confirm）只走 `postAgentMessageTx`（事务：user 消息 + outbox `agent.run` 事件），**API 不调 LLM**。worker 侧：`agent.run` 处理器（`apps/worker/src/processors/agentRun.ts`）做 抢会话锁 → 确认动作的确定性 context 前置迁移（draft 缺失即挂起）→ 装配/记忆压缩 → LLM 工具循环 → **确定性收尾**（按工具调用明细 + context 变化推进 stage，不信任 LLM 文本）；`agent.progress` 处理器由生成任务终态钩子触发（imageRun/videoSubmit/videoPoll/videoTransfer 四处理器共 14 处 `onTerminal` 点位，aprog jobId 幂等），条件 stage 迁移判赢推进 image_generating→asset_select / video_generating→delivered。LLM 是百炼 deepseek-v4.1-flash（key 复用 DASHSCOPE_API_KEY）；工具 10 个（`packages/server/src/agent/tools.ts`：生图拆文生图 create_image_tasks + 图生图 edit_image_tasks（必传 referenceAssetKeys，1-5 张归属校验），另含 3 个结构化提案工具，draft 落 context 待确认）全部经 `recordAgentToolCall` 留痕。**记忆压缩是自管理滚动摘要**（旧摘要+最老一批→同一 LLM→新摘要落 summary/summary_up_to），不用 LangChain summarizationMiddleware——它强耦合自家 checkpointer，与我们「MySQL 消息表 + 自管理摘要」不兼容。**提示词规则写法约定**：系统提示词各分区与技能正文只写「做什么/边界是什么」的原则，不写「怎么说/给什么选项」的固定话术与选项清单（示例须标注为示例）——写死的话术会让 Agent 无视用户明确意图、套模板回复（真实踩过：用户说「臀部改得有弧度」，Agent 反问「换背景/改姿态/调光影选哪个」）。串联指令靠「多步骤依赖」原则约束：下游步骤引用上游产物的新 key，禁止拿原始附件顶替未产出的产物，上游未完成下游只能规划不能建任务。**Agent 创建的生成任务 conversation_id=null + agent_session_id 关联会话**（dispatchGenerationTx 已扩展，0003 起 conversation_id 可空）。

## 任务调度（重点）

- **创建任务**：API 在一个事务里写 `generation_records` + `outbox_events`（`dispatchGenerationTx`，packages/server/src/outbox.ts）；worker 的**发件箱派发器**（BullMQ Job Scheduler 重复作业，3s 一拍，串行扫表）把 pending 事件入队到 `generation-video` / `generation-image` 队列（workflow.start 事件入队 workflow 队列首步骤）。Redis 不可用时事件保持 pending（`GET /api/health` 的 `outboxPending` 可见），恢复后自动补偿；投递失败 attempts>=20 置 failed，**人工介入**（查 last_error 修复后手工改回 pending）。
- **视频任务三个作业**（共用 `generation-video` 队列，保证同 recordId 的作业有序）：
  - `video.submit`（attempts:1，占不到供应商槽则延迟 5s 重排不占执行槽）→ 成功写 provider_task_id、置 running、入队 poll；
  - `video.poll`（每 10s `moveToDelayed` 自循环重排，同 jobId，等待期不占 worker 槽；30 分钟超龄 / 连续 20 次 poll 失败判死；poll 瞬态失败不落库）→ 成功入队 transfer；
  - `video.transfer`（attempts:3，指数退避 2s 起）：下载远端产物转存自有 OSS。
- **图片任务单作业** `image.run`（attempts:1）：同步长请求一体执行（submit + 等结局 + 转存）。attempts:1 意味着 worker 崩溃即 stalled，failed 事件兜底置 `submit_unknown`，**不自动重新计费**。
- **并发两层**：① Worker 本地 concurrency（`WORKER_VIDEO_CONCURRENCY=5` / `WORKER_IMAGE_CONCURRENCY=10`）；② **Redis Lua 信号量做供应商侧全局在途上限**（`VIDEO_PROVIDER_MAX_INFLIGHT=10` / `IMAGE_PROVIDER_MAX_INFLIGHT=50`，`packages/server/src/inflight.ts`）——多 worker 实例共享不放大；启动时 `reconcileFromDb` 按库中 running 计数重置信号量（崩溃泄漏自愈）。槽位生命期：submit 获取 → 终态释放（succeeded 时转交 transfer，transfer 结束释放）。
- **错误分类**：提交时收到 HTTP 响应 → `failed`；无响应（超时/断连/进程崩溃）→ `submit_unknown`（结果未知/待人工，**禁止盲目重新计费**，上游 DashScope/LaoZhang 均不支持幂等键）；查询/下载/转存可安全重试。
- **幂等设计**：状态推进全部条件 UPDATE（赢了才推进/释放槽）、确定性 jobId 重复投递丢弃、转存后条件 UPDATE 失败删孤儿对象、worker failed 事件兜底收口（stalled/attempts 用尽时条件 UPDATE 置终态 + 释放槽）。不宣称恰好一次。
- **人工重试**：`POST /api/generations/:id/retry`（failed/submit_unknown → queued + 新发件箱事件，条件 UPDATE 防并发重试，**会重新计费**，前端卡片有「重试」按钮）。
- **启动恢复**（`apps/worker/src/recover.ts`，注册 Worker 前执行）：video queued 补 submit 作业、video running 有 provider_task_id 补 poll 作业（无则置 submit_unknown「状态残缺」）、image running → submit_unknown、workflow running 补第一个非终态步骤作业；submit_unknown 不自动处理（等人工 retry）。web/api 重启不影响 worker。
- **优雅退出**：api 先停收请求再关 Redis/DB（10s 兜底强退）；worker 先 pause 停接新作业、等在途完成（图片长请求最多 60s）再关队列/DB/Redis/健康检查。

## 配置体系（重点）

- **唯一配置来源：环境变量**。进程 env > 仓库根 `.env`（dotenv 不覆盖已存在变量）；生产由部署平台直接注入。`.env.example` 是模板（入库，只有占位符 + 中文说明）；`.env` 真实配置（gitignore）。旧 `luminaflow.config.json` 体系已完成迁移并删除。
- 加载在 `packages/server/src/config.ts`：从本文件目录向上找 `pnpm-workspace.yaml` 定位仓库根（**不依赖 cwd**，api/worker/脚本启动目录可不同），`LUMINAFLOW_ENV_FILE` 可覆盖 .env 路径；`getConfig()` 缓存 + 启动校验，缺失项**只报变量名不打印值**（防密钥进日志）。
- 服务端密钥（DB/Redis/OSS/模型/SESSION_SECRET）一律无 `NEXT_PUBLIC_` 前缀；web 不需要任何浏览器可见配置（同源代理，rewrites 目标取 `API_INTERNAL_URL`）。
- **Redis 要求**：`maxmemory-policy noeviction`（禁止淘汰队列键，否则任务会丢）、建议 AOF；所有业务键带 `REDIS_KEY_PREFIX`（默认 `luminaflow`）命名空间前缀，BullMQ prefix 同前缀。
- 当前用阿里云 Redis **公网端点**（`r-...pd.redis.rds.aliyuncs.com`，Redis 7.0）开发/生产直连，maxmemory-policy 已在控制台设置为 `noeviction`（该参数实测 `CONFIG SET` 不生效，只能控制台改）。实例规格 256MB，任务量增长后注意内存监控与升配。

## 数据库与迁移

- **版本化迁移**：`pnpm db:migrate`（`node scripts/db-migrate.mjs`）——连接信息取进程 env > 根 .env；建库 → 按文件名顺序应用 `scripts/migrations/*.sql`（`_migrations` 表记录已应用项，重复执行跳过；MySQL DDL 无事务，失败即中止、修复后重跑跳过已成功文件）→ 种子 admin（幂等）。全程不打印敏感值。
- `0001_init.sql` = 原有三表（users/conversations/generation_records，IF NOT EXISTS，存量库无副作用）；`0002_refactor.sql` = outbox_events / task_attempts / workflow_definitions / workflow_runs / workflow_step_runs + mock 工作流定义种子；`0003_agent.sql` = Agent 三表与任务会话关联；`0004_gpt_image_26.sql` = 2.6 图片输出/规划/GIF/背景参数列；`0005_nano_banana_3.sql` = Nano 原生比例/位图分层/多图片产物列；`0006_kling_draft.sql` = Kling 样片转正 `draft_id`/`sample_id` 列。表结构说明见 README「数据库设计」。
- 老 MySQL 5.7 注意：utf8mb4 单键最长 767 字节，主键/唯一键 VARCHAR 上限 **191**。
- 新增表 = 新写一个 `NNNN_xxx.sql` 迁移文件，**不要改已应用的文件**（_migrations 已记录的不会再跑）。

## 工作流骨架与业务边界约定

- 表设计：workflow_definitions（`name+version` 唯一，definition 为版本快照）/ workflow_runs（存 `definition_snapshot`，编辑草稿/新版本不影响运行实例）/ workflow_step_runs（`run_id+step_key` 唯一，级联删除）。
- Mock 工作流 `mock-two-step`：`POST /api/workflows/mock/runs {input}` → stepA（trim + 截断 100 字）→ stepB（依赖 stepA.output，缺失则 run failed「步骤依赖未满足」）→ 结果存 run.output；`GET /api/workflows/runs/:id` 查 run+steps。**明确：这是验证步骤依赖/持久化/失败边界的最小样例，不是通用工作流引擎**；workflow.step 作业 attempts:2（backoff 3s）。
- 业务边界约定（短剧方向，后续迭代基础）：项目/剧集/镜头/资产版本/生成任务的边界；画布节点引用业务 ID（布局与执行状态分离，React Flow 为方向）；Agent 经「有鉴权 + Schema + 调用记录」的工具接口访问能力。本轮仅落骨架与 Mock，**不实现产品页面**。

## 脚本

- `scripts/db-migrate.mjs`：版本化迁移 + 种子 admin（幂等）。
- `scripts/dev.mjs`：一键拉起 api/worker/web 三进程，任一退出全部退出。直接以 `process.execPath` 启动 Next/tsx CLI，不经过 pnpm/cmd 壳；SIGINT/SIGHUP/SIGBREAK 统一按进程树清理，Windows 控制台 Ctrl+C 退出码不进入崩溃重启。`.bat` 用 `start /b` 让 cmd 宿主退出，避免关闭时出现 `Terminate batch job`。
- `scripts/test-prompt-text.mjs`：prompt 提取纯函数单测（路径已改 `apps/web/src/lib/promptText.ts`）。
- 一次性历史脚本（旧 migrate.mjs / migrate-videos-to-oss / randomize-generated-names / rescue-failed-videos / migrate-env）已随旧配置体系一并删除，需要时从 git 历史（f2c6a05 之前）找回。

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
