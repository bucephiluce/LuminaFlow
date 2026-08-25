# LuminaFlow

AI 视频生成工作台（对标百炼 Wan3.0 体验页 / 即梦风格）。当前接入 **通义万相 Wan3.0 视频生成**（阿里云百炼 / DashScope），架构上通过 provider 抽象 + 注册表支持后续接入生图模型和其他视频生成模型。

## 功能

- 左侧固定窄导航：**✨ 生成**（主工作台）/ **🗂 资产**（素材资产库）
- 生成页：hero 渐变标题 → composer 大圆角卡片（渐变描边光晕）→ 生成历史卡片网格
- 两种生成模式（工具栏切换，对应 Wan3.0 多模态输入的互斥规则）：
  - **全能模式**：参考图 ≤10、参考视频 ≤5、参考音频 ≤5、文档 `file` ≤1、网页链接 `link` ≤1（file 与 link 互斥），prompt 中可用「图1」「视频1」「音频1」按同类素材顺序引用；**零素材只填 prompt 也可提交（即文生视频）**
  - **首尾帧**：首帧图必传 + 尾帧图可选
- 模型选择（工具栏）：**Wan3.0-Video（标准版）/ Wan3.0-Video-Prime（高速版）**
- 素材体系（自有阿里云 OSS）：
  - 上传入口：「＋ 参考媒体」（图片/视频/音频）与「文件/链接」（文档/网页链接）双入口；图片 jpg/png/bmp/webp ≤20MB、音频 wav/mp3 ≤15MB、视频 mp4/mov ≤100MB、文档 docx/doc/xlsx/xls/pptx/ppt/pdf/txt/key/pages/numbers/md ≤100MB
  - 上传直接 put 到自有 bucket，key 规则 `assets/<images|videos|audios|docs>/<yyyymmdd>-<随机8位>.<ext>`；前端预览与百炼取图都走**签名 URL**（预览 1 小时，提交生成时现签 6 小时）
  - **从资产库选择**：上传菜单与首尾帧槽位均可打开资产选择器，复用已上传素材（不经重复上传，media 直接用 OSS key）
  - 任务记录的 media 只存 OSS key（不存临时 URL），服务重启恢复不受影响
- 资产库页（/assets）：图片/视频/音频/文档四个 tab + 最新/最早排序，按日期分组网格展示（图片缩略图、视频首帧、音频/文档图标卡），显示文件名与大小，悬停删除（confirm），点击放大预览（图/视频/音频弹层播放）
- composer 工具栏：模式切换｜模型选择｜分辨率（默认 720P）｜宽高比（默认自动）｜自绘时长选择器（2-30s + 可点击刻度 + 智能时长档）｜声音开关（默认开启）｜⚙ 高级参数（seed / 数量 1-4 / prompt_extend 默认关闭 / watermark）｜黑色圆形提交按钮
- 历史卡片：本地 MP4 播放、模型/模式/参数徽标、状态实时更新、失败错误展示、删除、悬停下载
- 服务端任务队列：内存队列 + `data/tasks.json` 持久化，并发上限默认 **10**（单任务轮询间隔 10s，串行轮询总 RPS ≈ 1，远低于 DashScope 20 RPS 上限）；成功后立即下载远端视频到本地 `public/videos/`（链接仅 24 小时有效）；重启后自动恢复未完成任务
- 前端每 4 秒轮询 `GET /api/generations` 刷新状态

## 技术栈

Next.js（App Router）+ TypeScript + Tailwind CSS + ali-oss（自有 OSS SDK），全栈单工程，无重型组件库。

## 环境变量

复制 `.env.example` 为 `.env.local` 并填写：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `DASHSCOPE_API_KEY` | 阿里云百炼 API Key（**仅服务端使用**） | 必填 |
| `DASHSCOPE_BASE_URL` | DashScope 服务地址 | `https://dashscope.aliyuncs.com` |
| `MAX_CONCURRENCY` | 生成任务并发上限 | `10` |
| `OSS_ACCESS_KEY_ID` | 自有 OSS AccessKeyId（**仅服务端使用**） | 必填 |
| `OSS_ACCESS_KEY_SECRET` | 自有 OSS AccessKeySecret（**仅服务端使用**） | 必填 |
| `OSS_REGION` | OSS 地域，如 `oss-cn-beijing` | 必填 |
| `OSS_BUCKET` | OSS Bucket 名 | 必填 |

## 启动方式

```bash
npm install
npm run dev    # 开发服务器 http://localhost:3000
npm run build  # 生产构建
npm start      # 生产运行
```

## API

### `POST /api/generations` — 提交生成

```jsonc
{
  "mode": "reference | frames | text", // reference 零素材即文生视频；非法值按 reference 处理
  "prompt": "可选（与素材至少一项）",
  "mediaIds": [
    { "key": "assets/images/20260824-ab12cd34.png", "type": "first_frame | last_frame | reference_image | reference_video | reference_audio | file" },
    { "type": "link", "url": "https://example.com" } // link 直接带公网 URL
  ],
  "model": "wan3.0-video | wan3.0-video-prime",
  "ratio": "adaptive | 16:9 | 9:16 | 1:1 | 4:3 | 3:4",
  "resolution": "480P | 720P | 1080P",
  "duration": 5,          // 2-30 整数，-1 为智能时长
  "audio": true,          // 默认 true
  "count": 1,             // 1-4
  "seed": 123,            // 可选
  "promptExtend": false,  // 默认 false
  "watermark": false
}
```

素材以自有 OSS 的 **key** 传递（限 `assets/` 前缀），任务记录只存 key；worker 提交到百炼时现签 **6 小时**签名 URL 组装 `input.media`。校验规则与 Wan3.0 一致：首尾帧与其余类型互斥、file 与 link 互斥（各 ≤1）、reference_image ≤10 / reference_video ≤5 / reference_audio ≤5、frames 模式必传首帧、prompt 与 media 必填其一。

### `GET /api/generations` — 全部任务（新→旧）+ 队列概览

### `DELETE /api/generations/[id]` — 删除任务及本地视频（不影响 OSS 素材）

### `POST /api/uploads` — 上传素材到自有 OSS

multipart/form-data，字段 `file`。返回 `{key, kind, name, size, lastModified, url}`（url 为 1 小时签名预览 URL）。key 规则：`assets/<images|videos|audios|docs>/<yyyymmdd>-<随机8位>.<ext>`。

### `GET /api/assets?kind=image|video|audio|doc` — 列出资产

返回 `{objects: [{key, kind, name, size, lastModified, url（签名1h）}]}`，按 lastModified 倒序。

### `DELETE /api/assets` — 删除资产

body `{key}`（限 `assets/` 前缀），删除 OSS 对象。

## 目录结构

```
src/
├── app/
│   ├── page.tsx                     # 生成页（hero + composer + 历史流 + 资产选择器）
│   ├── assets/page.tsx              # 资产库页
│   ├── Sidebar.tsx                  # 左侧导航（生成/资产，usePathname 高亮）
│   ├── layout.tsx / globals.css     # 布局与全局样式
│   └── api/
│       ├── generations/...          # GET 列表 / POST 创建 / DELETE 删除
│       ├── uploads/route.ts         # POST 上传素材 → 自有 OSS
│       └── assets/route.ts          # GET 列出 / DELETE 删除 OSS 资产
├── lib/
│   ├── types.ts                     # 前后端共享类型（MediaRef 存 key、AssetObject）
│   ├── queue.ts                     # 任务队列 + 持久化 + 轮询 worker（submit 时现签 6h URL）
│   ├── oss.ts                       # ali-oss 客户端单例 + signUrl + key 校验
│   ├── uploads.ts                   # 上传校验 + OSS put + 类型目录映射
│   └── providers/                   # provider 抽象 + 注册表 + wan30 实现
data/tasks.json                      # 任务持久化（运行时生成）
public/videos/                       # 生成视频的本地存储
```

## 如何新增一个 provider（接生图 / 其他视频模型）

1. 在 `src/lib/providers/` 下新建文件，实现 `GenerationProvider` 接口（`submit(input) -> {taskId}`、`poll(taskId) -> {status, videoUrl?, error?}`）。
2. 在 `src/lib/providers/registry.ts` 中注册。
3. 队列、轮询、签名 URL 解析、视频落盘、前端历史流全部复用。

> 接入生图模型时，可在 `src/lib/providers/types.ts` 将 `SubmitInput` 扩展为联合类型，并把产物类型（视频/图片）加入任务记录。

## 已知限制

- 素材签名预览 URL 1 小时过期：资产页/选择器每次打开都会重新签名，但长时间停留在页面后缩略图可能失效（刷新即可）
- 参考视频/音频「总时长 ≤15s」、图片尺寸/宽高比限制未做服务端预校验，不符合时由百炼在生成阶段报错并展示在卡片上
- 任务存储为内存 + JSON 文件，单进程部署；生成的视频仍在本地 `public/videos/`（未迁移 OSS），多实例部署需换共享存储
- 资产列表 `max-keys=1000`，超出未分页
- 无登录与多用户隔离（OSS 删除接口仅限 `assets/` 前缀，但未做身份鉴别）
