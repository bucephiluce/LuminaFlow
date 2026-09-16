# LuminaFlow 维护指南（给 AI / 人类维护者）

> 功能清单、数据库设计、API 一览见 [README.md](README.md)。本文件只写「接手维护必须知道的」：工作流、约定、坑。
> 改动了本文涉及的约定/结构时，请同步更新本文与 README。

## 项目速览

- Next.js 16（App Router）+ React 19 + TS + Tailwind v4 全栈单工程，无重型组件库。
- 业务：AI 视频/图片生成工作台。视频接入阿里云百炼 Wan3.0（DashScope 异步任务 API）；图片接入 LaoZhang gpt-image 系列（gpt-image-2-vip / gpt-image-2.5-web / gpt-image-2.5-flare-vip / gpt-image-2.5-sunburst-vip，OpenAI images 协议，同步长请求，接口一致仅模型名不同，默认 gpt-image-2-vip；2.5 的 -vip 渠道上游容量不足暂不可用，老张公告恢复后可调回默认）；MySQL（RDS）做持久层；素材与生成产物存自有 OSS。
- 启动：`npm run dev`（3000 端口）；验收：`npm run build` + `npm run lint` 必须零错误。
- 配置集中在根目录 `luminaflow.config.json`（gitignored，模板为 `.example.json`），读取封装在 `src/lib/config.ts`。**不要新建 .env 文件**。
- 登录账号：`admin` / `luminaflow`（`scripts/migrate.mjs` 种入）。

## 工作约定

- 代码注释、commit message 用中文，密度与风格跟周边代码一致。
- 每轮需求验收（build + lint + 必要的人工/接口验证）后提交一个 commit，用户已授权，不用每次询问。
- 改了后端逻辑（queue / providers / api / lib）后，必须重启 dev server 再做运行时验证（见坑 1）。

## 已知坑（都踩过，勿重复）

1. **dev server 的 globalThis 缓存**：`queue.ts` / `oss.ts` / `db.ts` 都是 globalThis 单例，HMR 后旧代码残留。改后端后测试异常，先 `netstat -ano | grep :3000` 找 PID 用 `taskkill //PID <pid> //F` 杀掉重启再判断，别误判为代码错误。
2. **Git Bash 里 curl 发中文会按 GBK 编码乱码**：测 API 用 `node -e 'fetch(...)'` 代替 curl。
3. **签名 URL 必须稳定**：`signUrl`（`src/lib/oss.ts`）带缓存，同一 key 临过期前返回同一 URL。任何「每次请求生成新签名 URL」的改动都会让前端 4s 轮询把每个视频反复全量下载——这是真实发生过的 OSS 流量事故。**新增签名场景必须走 `signUrl`**。
4. **视频必须懒加载**：历史卡片、对话封面、资产网格一律用 `src/components/LazyVideo.tsx`（进入视口才挂 src，离开自动暂停），不要裸写 `<video src>`。生成图片直接用 `<img>`（加 eslint-disable 注释，同现有写法）。
5. **21:9 等非官方比例是变通实现**：Wan3.0 ratio 官方仅支持 adaptive/16:9/4:3/1:1/3:4/9:16，直接传 21:9 会报 InvalidParameter。现在的做法：UI/DB 记 "21:9"，provider submit 时转成 `adaptive` 并在 prompt 开头注入「【生成比例】21:9」（`src/lib/providers/wan30.ts`）。新增比例照此办理。
6. **Edge middleware 不能读配置文件**：`src/middleware.ts` 只做会话 cookie 存在性检查，验签在 Node 侧 `getCurrentUser`（所有受保护 API 都过它）。
7. **下载走「签名 URL 直连」，bucket 无 CORS 也不影响**：历史误判是「浏览器 fetch 签名 URL 被 CORS 拦」（bucket 未配 CORS，`access-control-allow-origin` 缺失、预检 403，原 fetch blob 方案因此整体失效）。但 **`<a>` 链接点击/导航不走 CORS**——`/api/assets/sign?download=1&name=...` 预签名时带 `response-content-disposition: attachment`，OSS 直接以附件响应、浏览器弹保存框，文件流量不过服务器。`GET /api/assets/download` 流式代理保留作回退/特殊场景，前端不再引用。CORS 只在 **fetch 读取 / 浏览器直连上传**时才需要。打包 zip 因需服务端组装仍走 `/api/assets/download-zip`。
8. **生成中任务禁删**：queued/running 任务单删（400）与对话级联删（400）都被后端拒绝，只有终态可删——已计费的进行中任务不允许被抹掉；`cancel()` 只留给兜底判死路径，删除路径不再触达进行中任务。
9. **running 任务的 updated_at 别乱刷**：queue poll 时 remoteStatus 无变化不写库（写放大，且前端按 `id:status:updatedAt` 计算轮询签名、相同则跳过 setTasks 重渲染）；瞬态 poll 失败（网络抖动）只写内存 `task.error` 不落库，自愈后 running 任务详情不挂误导性错误行。
10. **错误响应脱敏**：API 的 catch 一律 `console.error` 记原文、响应只给通用文案（「操作失败，请稍后重试」类），不把 OSS/MySQL 内部错误透给前端；业务校验类 400（参数非法、越权）仍给具体文案。
11. **缩略图签名统一走批量**：历史卡片素材图由 Home 层收集所有可见任务的 media key 一次 POST `/api/assets/sign`（signMap 透传 TaskCard → MediaThumbs），不各自请求；预览图 1h 过期靠 `ResignImg` 的 onError 对该 key 重签一次兜底（每 key 只试一次防 404 循环）。签名一律走 `signUrl` 缓存（坑 3）。
12. **浏览器直传 OSS（Post Policy）的几条硬规矩**：① 浏览器必须走**公网 endpoint**——配置里的 `oss.region` 可能是内网地址（`oss-cn-beijing-internal`，内网免流量但浏览器不可达），拼直传 host 时去掉 `-internal` 后缀（`src/app/api/uploads/policy/route.ts` 已处理）；② ali-oss Node SDK 没有干净的 postPolicy API，policy 是 `node:crypto` 手写：base64(policy JSON) + HMAC-SHA1(accessKeySecret)，**不是** SDK 的签名；③ multipart 字段顺序固定 key→OSSAccessKeyId→policy→Signature→success_action_status→**file，file 必须最后**；④ `success_action_status=200` 让 OSS 以 200 空响应返回（默认 204 无 body，xhr.onload 里按 200 判断）；⑤ 凭证 5 分钟过期，xhr 403 即提示重试；芯片删除经 `uploadXhrs` Map abort（effect 统一同步 refChips/首尾帧槽位的存活集合），排队的上传凭 `uploadCancelled` 集合放弃。

## UI 规范

- 配色只用 `src/app/globals.css` `@theme` 里的语义色（paper/surface/ink/muted/faint/hairline/accent*/success*/danger*），禁止新引入 gray-/blue-/violet- 等原始色值类。
- 光谱渐变（`.spectrum` / `.spectrum-text` / `.spectrum-border`）是签名元素，只用于三处：字标、composer 光晕描边、提交按钮。
- 图标统一用 `src/components/icons.tsx` 的线性图标，禁止 emoji；DOM API 场景（contentEditable 药丸）用其中的 `KIND_SVG` 字符串。
- 圆角：卡片/弹层 rounded-2xl，胶囊按钮 rounded-full，素材芯片 rounded-xl，composer 28px 是特例。
- 机器数据（队列数、耗时、文件尺寸）用 `font-mono`；拉丁字标用 `.font-display`（斜体衬线）。

## 架构关键点

- **任务持久层是 MySQL `generation_records` 表**，内存 Map 只持有跃任务（queued/running）；重启后从库恢复。任务状态机改动以 `src/lib/queue.ts` 为准。
- **OSS 目录按用户隔离**：上传 `assets/<images|videos|audios|docs>/<userId>/`；生成产物 `assets/generated/<videos|images>/<userId>/<随机32位>.<ext>`。访问控制靠 `isOwnAssetKey`（`src/lib/oss.ts`）——**新增任何资产相关接口（签名/删除/引用）都必须过这个校验**。多用户改造前的历史扁平文件（`assets/<dir>/<file>`）对所有用户可见（刻意保留的兼容），但**删除权限仅 admin**。
- **生成产物命名用 32 位随机码**（`randomBytes(16)`），不用顺序 id，防遍历。
- **prompt 编辑器是 contentEditable 非受控富文本**（`src/app/page.tsx`），素材药丸是真实内嵌节点（data-token）；文本提取用纯函数 `src/lib/promptText.ts`（单测 `scripts/test-prompt-text.mjs`，改提取逻辑必跑）。
- **创作区状态快照** `src/lib/composerStore.ts`（模块级单例）：切到资产页再回来状态保留，F5 丢失是已知行为。
- **provider 抽象**：`src/lib/providers/`（接口 types.ts / 注册表 registry.ts / wan30.ts 视频 / gptImage2.ts 图片）。新增生图或其他视频模型按 README「如何新增一个 provider」执行；`generation_records.creation_type` 区分 video/image。**两个约定**：① 同步接口（如 LaoZhang）按 gptImage2 模式接——submit 启动请求即返回本地 taskId，poll 非阻塞查询结局；拿到 b64 经队列注入的 `onImageReady` 回调**立即落 OSS 并释放内存**（回调内做删除竞态检查，转存失败即任务失败），poll 返回 OSS key；`recover()` 把重启前 running 的图片任务重置为 queued 重提（**重新计费**，注释与 README 已写明）；同步接口 provider 还要实现 `cancel(taskId)`（中止 fetch + 清内存，queue 在任务删除/驱逐/兜底判死时调用；pending entry 超 15 分钟未取走也会被 poll 顺手清扫）；② 图片任务的 imageSize/imageQuality 复用 `ratio`/`resolution` 两列落库（queue.ts 里双向映射，免表结构变更）；③ **尺寸直选**：format 弹层尺寸区（1K/2K/4K 三排 × 10 比例共 30 档 + auto）选中值直接作为 imageSize（×→x）传给 API——route 校验为 auto 或每维 256-8192 的任意 WxH，gpt-image 系列实测任意尺寸精确返回；不再经 prompt 文本标记传递尺寸。
- **并发按创作类型拆池**：queue.ts 的 tick() 对 video/image 分别计 running、分别限流（`maxConcurrency`=10 / `imageMaxConcurrency`=50），互不占槽；stats() 返回两池合并值供前端展示。
- **登录**：scrypt 密码哈希 + 自签 HMAC cookie（`lf_session`，7 天，生产 secure）；登录接口内存限流（IP+username 连续失败 5 次锁 15 分钟）。注册接口 `POST /api/auth/register` 已预留但 UI 未暴露，**默认关闭**（`luminaflow.config.json` 的 `openRegister`，开了才可用）。

## 脚本

- `scripts/migrate.mjs`：建库建表 + 种子 admin（幂等）。
- `scripts/migrate-videos-to-oss.mjs`、`scripts/randomize-generated-names.mjs`：一次性历史数据迁移，**已执行完毕**，仅留档勿重复跑（幂等，跑了也无害）。
- `scripts/test-prompt-text.mjs`：prompt 提取纯函数单测。

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
