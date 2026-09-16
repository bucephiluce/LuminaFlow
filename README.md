# LuminaFlow

AI 视频/图片生成工作台（对标百炼 Wan3.0 体验页 / 即梦风格）。当前接入 **通义万相 Wan3.0 视频生成**（阿里云百炼 / DashScope）与 **GPT Image 系列图片生成**（LaoZhang 聚合 API，OpenAI images 协议；gpt-image-2-vip / gpt-image-2.5-web / gpt-image-2.5-flare-vip / gpt-image-2.5-sunburst-vip 四模型接口一致），架构上通过 provider 抽象 + 注册表支持后续接入更多生图/视频模型。

> 维护者请先读 [AGENTS.md](AGENTS.md)：工作流、约定与已踩过的坑都在那里。

## 功能

- 登录认证：用户名/密码登录（httpOnly 会话 cookie，7 天，生产环境 secure），未登录访问一律跳转 /login（API 返回 401）；**登录防爆破限流**（IP+username 连续失败 5 次锁 15 分钟，内存滑动窗口）；**注册接口默认关闭**（`openRegister`）
- 左侧固定窄导航（✨ 生成 / 🗂 资产）+ 生成页内**二级对话栏**（w-56，可收起）：「开启创作」+「新对话」按钮 + 最近对话列表（封面小图 + 标题，点击切换，悬停删除，底部退出登录）
- 对话体系：生成记录按对话分组；默认进入「默认创作」；对话仍叫「新对话」时自动用首条 prompt 前 6 字命名，封面自动取最新成功记录
- 创作类型（工具栏切换）：**视频生成**（Wan3.0-Video 标准版 / Wan3.0-Video-Prime 高速版）/ **图片生成**（GPT Image 2 VIP 默认，$0.03/次；GPT Image 2.5 Web；2.5 Flare/Sunburst 上游暂不可用）
- 视频生成两种模式（工具栏切换，对应 Wan3.0 多模态输入的互斥规则）：
  - **全能模式**：参考图 ≤10、参考视频 ≤5、参考音频 ≤5、文档 `file` ≤1、网页链接 `link` ≤1（file 与 link 互斥），prompt 中可用「图1」「视频1」「音频1」按同类素材顺序引用（@ 按钮或输入 @ 触发，输入框内内嵌缩略图渲染）；**零素材只填 prompt 也可提交（即文生视频）**
  - **首尾帧**：首帧图必传 + 尾帧图可选
- 图片生成：format 弹层尺寸区为 **1K/2K/4K 三排 × 10 比例共 30 档分辨率直选**（另有「自动 auto」，默认 1536×1024），**选中值直接作为 API 的 size 参数提交**（gpt-image 系列实测接受任意 WxH 精确返回，route 校验放宽为 auto 或每维 256-8192 的任意 WxH）、质量 low/medium/high（默认 high）、数量 1-4；**参考图 ≤5 张（有参考图走图生图 /images/edits，无则文生图 /images/generations）**，prompt 中可用「图1」~「图5」按参考图顺序引用（@ 按钮或键入 @ 触发，**multipart 中 image 文件顺序与编号一致：图1=第 1 张参考图**），产物为 PNG
- 素材体系（自有阿里云 OSS，按用户隔离目录）：上传为**浏览器直连 OSS**（POST Policy 直传，文件流量不过服务器）：前端取 `/api/uploads/policy` 凭证后经签名 multipart POST 直传 bucket，完成后 `/api/uploads/complete` 登记；芯片带上传进度、可删除取消、并发上限 3（key 规则 `assets/<images|videos|audios|docs>/<userId>/<原名>-<yyyymmdd>-<随机8位>.<ext>`，前端按 policy 的 maxMB 预检大小）；预览签名 URL 1 小时、提交生成时现签 6 小时（签名结果带缓存，轮询期间 URL 稳定）；可从资产库复用素材不重复上传；任务记录的 media 只存 OSS key；生成产物上传 `assets/generated/<videos|images>/<userId>/`，DB 只存 key、响应层现签 6 小时签名 URL
- 资产库页（/assets）：类型 tab + 排序，按日期分组，缩略图/首帧/图标卡，悬停删除，点击预览；图片/视频 tab 同列上传素材与生成产物（产物带「生成」徽标）；列表按用户过滤；**单资产下载**（卡片角落按钮，走 `/api/assets/download` 代理）与**多选打包下载**（多选模式勾选，跨 tab 保留选择，≤50 个走 `/api/assets/download-zip` 流式 zip）
- composer：固定视口底部（渐变衬底），工具栏含创作类型/模型/模式/比例+分辨率+数量+时长组合控件/@ 引用/⚙ 高级参数（含声音开关）
- 历史卡片：MP4 懒加载播放（进入视口才挂载 src、离开自动暂停，省 OSS 流量）、参数徽标、状态实时更新、失败错误展示、删除、悬停下载
- 服务端任务队列：**并发按创作类型拆池**——video 池上限默认 **10**、image 池默认 **50**（单任务轮询间隔 10s，互不占槽）；**任务持久化在 MySQL `generation_records` 表**（原 `data/tasks.json` 方案已废弃）；成功后立即把产物转存到自有 OSS（`assets/generated/<videos|images>/<userId>/<随机32位>.<mp4|png>`，图片任务是拿到 b64 立即落盘、不驻留内存）；重启后从库中恢复 queued/running 任务继续流程（**图片任务无远端 taskId 可续传：running 的一律重新入队重提，会重新发起一次计费请求**）
- 前端每 4 秒轮询 `GET /api/generations?conversationId=` 刷新状态（页面隐藏时暂停、重新可见立即刷新；无活跃任务时降频约 30s；任务列表服务端 LIMIT 200）

## 技术栈

Next.js（App Router）+ TypeScript + Tailwind CSS + mysql2 + ali-oss，全栈单工程，无重型组件库。

## 资源配置（luminaflow.config.json）

所有可配置项集中在项目根的 **`luminaflow.config.json`**（真实配置，已加入 .gitignore 不入库）。从模板复制并填写：

```bash
cp luminaflow.config.example.json luminaflow.config.json
```

> `.env.local` / `.env.example` 已弃用并移除，配置一律以 `luminaflow.config.json` 为准。
> 配置文件路径可用环境变量 **`LUMINAFLOW_CONFIG`** 覆盖（默认 `<项目根>/luminaflow.config.json`），脚本与服务端共用。
> 服务端启动时同步读取并缓存（`src/lib/config.ts`），文件缺失或 JSON 损坏会抛出明确错误。

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| `dashscope.apiKey` | 阿里云百炼 API Key（**仅服务端使用**） | 必填 |
| `dashscope.baseUrl` | DashScope 服务地址 | `https://dashscope.aliyuncs.com` |
| `laozhang.apiKey` | LaoZhang 聚合 API Key（gpt-image-2-vip 图片生成，**仅服务端使用**） | 必填 |
| `laozhang.baseUrl` | LaoZhang 服务地址 | `https://api2.laozhang.ai/v1` |
| `oss.accessKeyId` / `oss.accessKeySecret` | 自有 OSS 凭据（**仅服务端使用**） | 必填 |
| `oss.region` / `oss.bucket` | OSS 地域与 Bucket | 必填 |
| `mysql.host` / `mysql.port` / `mysql.user` / `mysql.password` / `mysql.database` | MySQL 连接信息（**仅服务端使用**） | port 默认 `3306` |
| `sessionSecret` | 会话 HMAC 签名密钥（随机 32 位 hex） | 必填 |
| `maxConcurrency` | 视频生成任务并发上限 | `10` |
| `imageMaxConcurrency` | 图片生成任务并发上限（与视频池独立） | `50` |
| `openRegister` | 是否开放注册接口 `POST /api/auth/register` | `false` |

> 注意：`src/middleware.ts` 运行在 Edge 运行时，不读配置文件，仅做会话 cookie 存在性检查；签名真伪由 Node 侧 `getCurrentUser` 严格校验（所有受保护 API 均经过它）。

## 启动方式

```bash
npm install
node scripts/migrate.mjs   # 首次：建库建表 + 种子 admin
npm run dev                # 开发服务器 http://localhost:3000
npm run build              # 生产构建
npm start                  # 生产运行
```

默认账号：`admin` / `luminaflow`（迁移脚本种入，生产环境请登录后尽快改密或替换）。

## 数据库设计

迁移脚本 `scripts/migrate.mjs`（幂等，可重复执行）：建库（utf8mb4）→ 建三张表 → 种入 admin 用户与其「默认创作」对话，全程打印执行结果。

### 关系图（文字版）

```
users 1 ──── n conversations 1 ──── n generation_records
（ conversations.user_id → users.id，ON DELETE CASCADE ）
（ generation_records.conversation_id → conversations.id，ON DELETE CASCADE ）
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
| conversation_id | BIGINT UNSIGNED NOT NULL FK | 所属对话（→ conversations.id，级联删除） |
| user_id | BIGINT UNSIGNED NOT NULL | 所属用户（冗余便于按人过滤） |
| creation_type | VARCHAR(32) NOT NULL DEFAULT 'video' | 创作类型（预留：video/image…） |
| provider | VARCHAR(32) NOT NULL DEFAULT 'wan30' | provider 注册名 |
| mode | VARCHAR(16) NOT NULL | 生成模式（reference/frames/text） |
| prompt | MEDIUMTEXT NULL | 提示词 |
| media | JSON NULL | 素材数组（存 OSS key / link url，不存临时 URL） |
| model | VARCHAR(64) NOT NULL | 模型（wan3.0-video / -prime / gpt-image-2-vip） |
| ratio / resolution | VARCHAR(16) / VARCHAR(8) | 宽高比 / 分辨率（**图片任务复用这两列存 imageSize / imageQuality**，免表结构变更） |
| duration | INT NOT NULL | 时长（2-30，-1 智能） |
| audio / prompt_extend / watermark | TINYINT(1) | 声音 / 智能改写 / 水印 |
| seed | INT NULL | 随机种子 |
| status | VARCHAR(16) NOT NULL DEFAULT 'queued' | queued/running/succeeded/failed |
| provider_task_id | VARCHAR(64) NULL | 百炼远端任务 id |
| video_path | VARCHAR(512) NULL | 产物 OSS key（assets/generated/&lt;videos&#124;images&gt;/&lt;userId&gt;/&lt;随机32位&gt;.&lt;mp4&#124;png&gt;） |
| error | VARCHAR(1024) NULL | 失败原因 |
| created_at / updated_at | DATETIME | 创建/更新时间 |
| 索引 | INDEX(conversation_id, created_at)、INDEX(status) | 按对话查记录 / 启动恢复未完成 |

## API

所有 API（除 `/api/auth/*`）均需登录；未登录返回 401。

### 认证

- `POST /api/auth/login` — `{username, password}`，成功种 httpOnly cookie `lf_session`
- `POST /api/auth/logout` — 清除会话
- `POST /api/auth/register` — `{username, password, nickname?}` 预留注册接口（用户名 2-32 位、密码 6-64 位，重名 409；UI 不暴露入口；**默认关闭返回 404，`openRegister: true` 才开放**）
- `GET /api/auth/me` — 当前用户

### 对话

- `GET /api/conversations` — 当前用户对话（updated_at 倒序）
- `POST /api/conversations` — 新建（`{title?}`）
- `PATCH /api/conversations/[id]` — 改标题/封面 `{title?, coverUrl?}`
- `DELETE /api/conversations/[id]` — 删除对话，生成记录级联删除，OSS 产物对象一并清理（**对话内还有 queued/running 任务时返回 400 拒绝**）

### 生成 / 素材 / 资产

- `POST /api/generations` — body 增加必填 `conversationId`，其余同前（creationType/mode/prompt/mediaIds/model/ratio/resolution/duration/audio/count/seed/promptExtend/watermark；**creationType=image 时用 imageSize/imageQuality，素材仅 reference_image 且 ≤5 张**，duration 等视频参数忽略）
- `GET /api/generations?conversationId=` — 当前用户任务（可按对话过滤）+ 队列概览（OSS key 现签 6 小时签名 URL 下发）
- `DELETE /api/generations/[id]` — 删除任务（限本人、**限终态 succeeded/failed**，生成中返回 400）及产物 OSS 对象
- `GET /api/uploads/policy?kind=image|audio|video|doc[&name=文件名]` — 签发 OSS PostObject 直传凭证（5 分钟有效）：node:crypto 手写 policy + HMAC-SHA1 签名，返回 `{host, OSSAccessKeyId, policy, signature, prefix, key, kind, maxMB}`；host 强制公网 endpoint（配置 region 为内网地址时自动去 `-internal` 后缀）
- `POST /api/uploads/complete` — 浏览器 PostObject 直传 OSS 成功后登记资产，body `{key, size, lastModified?}`；校验登录 + key 归本人素材目录（`assets/<dir>/<userId>/`，历史扁平文件不允许登记）+ 扩展名过 detectKind，返回 `AssetObject`（含 1h 签名 url）。**不做 oss.put**（文件已由浏览器直传）
- `POST /api/uploads` — 旧的服务端中转上传（multipart → Buffer 整读 → oss.put），**保留作回退路径，前端不再调用**
- 前端上传链路：取 policy → `XMLHttpRequest` multipart POST 直传 OSS（字段顺序 key→OSSAccessKeyId→policy→Signature→success_action_status→**file 必须最后**；`xhr.upload.onprogress` 驱动芯片进度条）→ complete 回写芯片；并发上限 3（超出排队），芯片被删除时 abort 并清理；前端按 policy 的 maxMB 预检大小（`content-length-range` 是硬兜底）
- `GET /api/assets?kind=` / `DELETE /api/assets` — 资产列表（按用户过滤，图片/视频含生成产物）/ 删除（嵌套用户目录限本人；**历史扁平遗留文件仅 admin 可删**）
- `POST /api/assets/sign` — 批量重签 1 小时预览 URL（body `{keys: string[]}`，仅本人资产）；query **`download=1&name=<文件名>`** 时签名带 `Content-Disposition: attachment`（OSS 预签名响应头），前端 `<a>` 点击直连下载——链接导航不走 CORS，bucket 无需配 CORS
- `GET /api/assets/download?key=&name=` — 代理下载（同源流式转发 + `Content-Disposition: attachment`，仅本人资产；**当前前端不走它，保留作回退/特殊场景**——正常下载用 sign 的 `download=1` 直连签名，文件流量不过服务器）
- `POST /api/assets/download-zip` — 打包下载（body `{keys, name?}`，JSON 或 form-urlencoded；仅本人资产、任一 key 不过整体 400、上限 50；**手写最小流式 ZIP**：store 模式 + data descriptor，CRC32 边下边算不整读内存；前端用隐藏 iframe 表单提交避免 fetch blob 占内存）

## 目录结构

```
src/
├── middleware.ts                  # 登录守卫（未登录跳 /login，API 401）
├── components/
│   └── LazyVideo.tsx              # 懒加载视频（进视口才挂 src、出视口暂停，省 OSS 流量）
├── app/
│   ├── page.tsx                   # 生成页（对话栏 + hero + composer + 历史流）
│   ├── login/page.tsx             # 登录页
│   ├── assets/page.tsx            # 资产库页
│   ├── Sidebar.tsx                # 左侧一级导航（生成/资产）
│   └── api/
│       ├── auth/                  # login / logout / register / me
│       ├── conversations/...      # 对话 CRUD
│       ├── generations/...        # 任务列表 / 创建 / 删除（限本人）
│       ├── uploads/route.ts       # 上传素材 → 自有 OSS（旧中转链路，保留作回退；前端直传不再调用）
│       ├── uploads/policy/route.ts    # 签发 PostObject 直传凭证（浏览器直连 OSS）
│       ├── uploads/complete/route.ts  # 直传完成后登记资产（校验本人目录归属）
│       └── assets/...             # OSS 资产列表 / 删除 / 批量重签（sign/）
├── lib/
│   ├── config.ts                  # luminaflow.config.json 读取 + 缓存（LUMINAFLOW_CONFIG 可覆盖路径）
│   ├── db.ts                      # mysql2 连接池单例
│   ├── auth.ts                    # scrypt 密码哈希 + HMAC 会话签发/校验 + getCurrentUser
│   ├── queue.ts                   # 任务队列（MySQL 持久层）+ 轮询 worker
│   ├── oss.ts                     # OSS 客户端 + signUrl（带缓存）+ isOwnAssetKey 归属校验
│   ├── uploads.ts                 # 上传规则（RULES 白名单/大小/key 生成）+ PostObject 凭证逻辑共用的工具 + 旧中转 saveUpload（回退）
│   ├── promptText.ts              # contentEditable prompt 纯文本提取（纯函数）
│   ├── composerStore.ts           # 创作区状态快照（模块级，切页保留 / F5 丢失）
│   └── providers/                 # provider 抽象 + 注册表 + wan30（视频）/ gptImage2（图片）实现
scripts/migrate.mjs                # 数据库迁移脚本（幂等）
scripts/migrate-videos-to-oss.mjs  # 历史本地视频迁移到 OSS（已执行，留档）
scripts/randomize-generated-names.mjs # 产物顺序名改随机码（已执行，留档）
scripts/test-prompt-text.mjs       # promptText 单测
luminaflow.config.json             # 真实资源配置（.gitignore，不入库）
luminaflow.config.example.json     # 配置模板（提交进 git）
```

## 如何新增一个 provider（接生图 / 其他视频模型）

1. 在 `src/lib/providers/` 下新建文件，实现 `GenerationProvider` 接口（`submit(input) -> {taskId}`、`poll(taskId) -> {status, videoUrl?, imageBase64?, error?}`）。
2. 在 `src/lib/providers/registry.ts` 中注册。
3. 队列、轮询、签名 URL 解析、产物转存 OSS、前端历史流全部复用；创作类型用 `generation_records.creation_type` 字段区分。

> 同步接口（非异步任务）的接法参考 `gptImage2.ts`：submit 启动请求后立即返回本地 taskId，
> poll 非阻塞查询内存中的结局（未完结返回 running）。拿到 b64 后调用队列注入的
> `onImageReady` 回调**立即转存 OSS 并释放 base64 内存**，poll 返回 `imagePath`（OSS key）；
> 未注入回调时兜底返回 `imageBase64` 由队列转存。服务重启后由队列 `recover()` 把 running 的
> 图片任务重置为 queued 重新提交（同步接口无远端 taskId 可续传，**会重新计费**）。
> 同步接口 provider 还应实现可选的 `cancel(taskId)`：任务被删除/驱逐/兜底判死时队列会调用，
> 用于中止进行中的 fetch 并释放内存结局（异步任务 provider 无需实现）。

## 已知限制

- 单进程内存 worker：任务终态在库中，但轮询循环在单进程内；多实例部署需把 worker 外置（或加分布式锁）
- running 任务兜底：超 30 分钟未完成或连续 20 次轮询失败自动置 failed（释放并发槽）
- gpt-image-2-vip 是同步长请求（30s~2min+，fetch 超时 5 分钟）：生成完成即落 OSS（b64 不驻留内存）；但**服务重启会打断进行中的请求**，`recover()` 将 running 图片任务重新入队重提——任务不丢，但被中断的任务会**重新产生一次计费**
- 21:9 比例为变通实现：UI/DB 记 21:9，submit 时转 `adaptive` 并在 prompt 开头注入「【生成比例】21:9」（见 `src/lib/providers/wan30.ts`），新增非官方比例照此办理
- 会话 cookie 为自签 HMAC（无服务端会话表），签发后到期前无法单独吊销；改 SESSION_SECRET 可全部失效
- 注册接口 `POST /api/auth/register` 默认关闭（`openRegister`，预留未暴露 UI）；登录限流为单进程内存实现（多实例部署不共享计数，需外置限流）
- API 错误响应统一脱敏：catch 块 console.error 记原文，响应只给通用文案（不透出 OSS/MySQL 内部细节）
- 素材签名预览 URL 1 小时过期，页面停留过久缩略图可能失效（刷新重签）
- 资产列表 `max-keys=1000` 未分页
- 参考视频/音频「总时长 ≤15s」、图片尺寸/宽高比限制未做服务端预校验，不符合时由百炼在生成阶段报错并展示在卡片上
