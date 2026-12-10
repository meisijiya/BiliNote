<div align="center">

<img src="public/logo-tile.png" alt="BiliNote logo" width="96" />

# BiliNote

**把 Bilibili 视频变成带时间锚点的课程、对话与知识笔记**

一个 Local-first、BYOK 的开源浏览器扩展。优先读取视频已有字幕；无字幕时可由用户选择语音转写，再用自己的模型完成课程分析与随看随问，把 Markdown 笔记保存在本地或同步到自己的知识库。

[![License](https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square)](LICENSE)
[![WXT](https://img.shields.io/badge/framework-WXT-ff7a1a?style=flat-square)](https://wxt.dev/)
[![TypeScript](https://img.shields.io/badge/language-TypeScript-3178c6?style=flat-square)](https://www.typescriptlang.org/)
[![Manifest](https://img.shields.io/badge/manifest-MV3-4285f4?style=flat-square)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Release](https://img.shields.io/github/v/release/meisijiya/BiliNote?include_prereleases&style=flat-square&label=release&color=8b5cf6)](https://github.com/meisijiya/BiliNote/releases)
[![GitHub Stars](https://img.shields.io/github/stars/meisijiya/BiliNote?style=flat-square&color=10b981)](https://github.com/meisijiya/BiliNote/stargazers)

**简体中文** · [English](README.en.md)

[项目赞助商：Token小铺](https://api.zgonline.top/) · [免费语音转写 API：Groq](https://groq.com/)

[工作原理](#工作原理) · [系统架构](#系统架构) · [核心流程](#核心流程) · [赞助支持](#赞助支持) · [数据与隐私](#数据与隐私) · [快速开始](#快速开始) · [参与贡献](#参与贡献)

</div>

> [!IMPORTANT]
> BiliNote 默认读取 Bilibili 已提供的字幕，不会自动下载或上传媒体。只有无字幕且用户点击“使用语音转写（Beta）”时，扩展才会临时拉取当前分 P 的最低码率 DASH 音轨；无 DASH 时可能回退到 MP4 混流，并把该文件发送到用户配置的 STT 服务（OpenAI 兼容端点或阿里云百炼）。Phase 1 仅支持单文件，暂不支持分段转写；不同厂商的时长 / 体积上限见设置页说明。

> [!NOTE]
> 本文档对应 `v0.3.0` 与当前 `main`。`v0.3.0` 把笔记落到用户选择的本地目录（Markdown + frontmatter + 可选可视化块 sidecar），新增笔记页全页阅读、外部文件变化处理、历史版本查看/恢复/清空，并修正手动同步对正文变更的判定与 Notion 映射更新；当前仍是 pre-alpha，建议开发者和早期用户试用。

## BiliNote 是什么

BiliNote 把视频学习拆成四个连续界面，并让同一份本地课程数据贯穿其中：

| 界面 | 作用 |
| --- | --- |
| **课程** | 识别当前视频与分 P，读取已有字幕或按需语音转写，生成课程大纲、分段总结、重点、拓展知识与注意事项 |
| **对话** | 冻结当前播放位置，用附近字幕、课程结构和笔记摘录回答问题；完整回答可写入课程笔记 |
| **笔记** | 编辑和预览 Markdown，保留时间戳，并把本地笔记同步到所选知识库；底层会保留最近版本 |
| **我的** | 从只增不删的本地学习事件表计算统计、连续天数、活动热力图与课程进度 |

项目没有托管业务后端。视频上下文、笔记、分析缓存和问答记录保存在浏览器；模型调用、语音转写和知识库同步从扩展直接发往用户配置的服务。

## 赞助支持

- **项目赞助商**：[Token小铺 AI API Gateway](https://api.zgonline.top/)
- **免费语音转写 API**：[Groq](https://groq.com/) 的 GroqCloud 提供可免费开始的 Free tier，并兼容 BiliNote 当前使用的 `/audio/transcriptions` 协议；额度、限速、价格和模型可用性以 Groq 当前政策为准。

BiliNote 不内置共享 API Key，也不会默认把请求发往赞助商或 Groq。模型与语音转写服务都由用户主动配置、授权和承担相应服务条款。

## 工作原理

```mermaid
flowchart LR
    Video["Bilibili 视频页"] --> Context["视频 / 分 P / 播放位置"]
    Context --> Subtitle{"有可用字幕？"}
    Subtitle -->|"有"| Analyze["Map-Reduce 课程分析"]
    Subtitle -->|"无，用户选择"| Audio["临时拉取最低码率音轨"]
    Audio --> STT["OpenAI-compatible / Bailian STT"]
    STT --> Analyze
    Analyze --> Course["大纲 / 分段 / 重点 / 时间锚点"]
    Course -->|"用户存为笔记"| Note["本地 Markdown 笔记"]
    Context --> Chat["课程上下文问答"]
    Course --> Chat
    Chat -->|"完整回答，可撤销"| Note
    Note --> Local[("IndexedDB")]
    Note -->|"可选单向同步"| Connector["知识库连接器"]
    Local --> Profile["本地学习统计"]
```

核心原则：

- **Local-first**：本地笔记是 source of truth，外部知识库是可重建的派生产物；
- **BYOK**：模型与 STT API Key、知识库令牌和写入目标由用户配置；
- **Context-aware**：分析、问答、笔记都绑定 `bvid + cid`，时间锚点能跳回对应画面；
- **Adapter-based**：Notion、ima、MCP 与本地 Markdown 都实现同一写入接口，不进入核心笔记模型；
- **Auditable**：权限、存储、网络目的地和失败路径都能从源码追踪。

## 系统架构

```mermaid
flowchart LR
    Page["Bilibili Video Page"] <--> Content["Content Script<br/>context · playback · seek"]

    subgraph Extension["BiliNote · Manifest V3"]
        Panel["Side Panel<br/>Course · Chat · Notes · Profile"]
        Options["Options<br/>models · connectors · privacy"]
        Worker["Background Service Worker<br/>routing · orchestration · queues"]
        Dexie[("IndexedDB / Dexie")]
        ChromeStore[("chrome.storage")]

        Panel <--> Worker
        Options <--> Worker
        Panel <--> Dexie
        Options <--> Dexie
        Worker <--> Dexie
        Options <--> ChromeStore
        Worker <--> ChromeStore
    end

    Content <--> Worker
    Worker <--> Bili["Bilibili APIs<br/>view · WBI · subtitles · danmaku · playurl"]
    Worker -->|"无字幕且用户选择"| AudioCDN["Bilibili Audio CDN<br/>temporary audio"]
    AudioCDN -->|"音频字节"| Worker
    Worker -->|"音频"| STT["STT 服务<br/>OpenAI 兼容 / 百炼"]
    Worker <--> LLM["OpenAI-compatible LLM<br/>Chat Completions · SSE"]
    Worker <--> Sync["Active Connector Router"]
    Sync --> Notion["Notion API"]
    Sync --> Ima["ima OpenAPI"]
    Sync --> Yuque["Yuque OpenAPI"]
    Sync --> MCP["Remote MCP"]
    Sync --> Obsidian["Obsidian Local REST API"]
    Obsidian --> Vault["Obsidian / Markdown Vault"]
    Sync --> Bridge["Local Bridge（legacy）"]
    Bridge --> Vault
    Bridge --> Stdio["stdio MCP Server"]
```

### 运行边界

| 边界 | 责任 | 不负责 |
| --- | --- | --- |
| [`entrypoints/content.ts`](entrypoints/content.ts) | 识别 Bilibili SPA 路由、返回当前播放时间、执行同 P 或跨 P 跳转 | 跨域请求、模型调用、数据持久化 |
| [`entrypoints/sidepanel/`](entrypoints/sidepanel/) | 四个用户工作区、流式进度、Markdown 编辑与学习统计 | 持有长任务、直接调用第三方 API |
| [`entrypoints/options/`](entrypoints/options/) | 模型 Profile、连接器、数据边界、导出与清空 | 保存业务笔记、编排分析 |
| [`entrypoints/background.ts`](entrypoints/background.ts) | 消息路由、跨域请求、分析与 Chat Port、按需音轨下载和 STT、串行同步队列、Service Worker 恢复 | 展示状态、持有唯一业务数据副本 |
| [`lib/`](lib/) | Bilibili、LLM、Transcribe、Summarization、Chat、Storage、Connector、Notion 与 Stats 领域模块 | UI 布局与浏览器页面操作 |
| [`scripts/bridge.mjs`](scripts/bridge.mjs) | 仅监听 loopback 的 Markdown Bridge；把 stdio MCP 转为扩展可调用的 HTTP | 云端托管、凭据托管、远程访问 |

Background Service Worker 是网络和长任务的编排中心。Content Script 只接触页面；Side Panel 与 Options 负责交互；Dexie 和 `chrome.storage` 承担持久化。这一划分同时匹配 MV3 生命周期、Host Permission 和可测试性边界。

## 核心流程

### 1. 视频识别、字幕与语音转写

1. Content Script 从当前 URL 提取 `bvid` 与分 P，监听 Bilibili SPA 路由变化，并暴露播放时间与 seek 消息。
2. Background 查询活动标签页。若扩展重载前页面已打开，它会先补注入 Content Script；仍失败时退化为 URL 解析。
3. Bilibili Adapter 调用 view API 获取 `aid`、`cid`、标题、封面、UP 主和分 P 信息，并在 Dexie 更新视频记录。
4. 字幕请求使用 WBI 签名。轨道选择顺序为：中文人工字幕、其他人工字幕、中文字幕、首个可用轨道。
5. 字幕 CDN JSON 被归一化为 `Cue[]`，按 `bvid + cid` 存储并在 24 小时内复用。可选弹幕只作为辅助上下文；获取失败不会阻断字幕分析。
6. 没有字幕时，Background 先返回 `no-subtitle`。用户可保持降级状态、重试字幕，或主动选择“使用语音转写（Beta）”。转写路径读取 playurl、优先选择最低码率 DASH 音轨；无 DASH 时回退首个 `video/mp4` 混流，临时载入内存并上传到配置的 STT 服务：OpenAI 兼容端点解析 `verbose_json` segments，阿里云百炼解析 DashScope 句子级时间戳，统一归一化为 `Cue[]`。

转写结果以 `source: stt` 写入字幕缓存，24 小时内可直接复用并进入正常分析；过期记录不会因此立即物理删除。音频或 MP4 字节不写入 IndexedDB。下载前后都会执行当前厂商的上限检查（OpenAI 兼容 25MB；百炼单次 ≤5 分钟，qwen3-asr-flash 另限 10MB），超限即停止，不会静默截断或伪造字幕。

### 2. 课程分析

```mermaid
sequenceDiagram
    actor User
    participant Panel as Side Panel
    participant BG as Background
    participant Store as IndexedDB
    participant Bili as Bilibili API
    participant STT as User STT
    participant Model as User LLM

    User->>Panel: 一键分析
    Panel->>BG: ANALYZE_PORT { bvid, p }
    BG->>BG: 解析视频与分 P 身份
    opt 5 分钟内存缓存未命中
        BG->>Bili: view 视频元信息
    end
    BG->>Store: 更新视频记录
    BG->>Store: 读取 AnalysisResult 缓存
    alt 命中同模型缓存
        Store-->>BG: AnalysisResult
    else 需要生成
        BG->>Store: 读取字幕缓存
        alt 字幕缓存未命中
            BG->>Bili: 字幕轨 + 字幕 JSON
            opt 无字幕且用户选择 Beta 转写
                BG->>Bili: playurl + 最低码率音轨
                BG->>STT: 音频 + model + verbose_json
                STT-->>BG: segments / text
            end
            BG->>Store: 保存归一化字幕
        end
        BG->>Model: 并发 Map 分块摘要
        BG->>Model: SSE Reduce 全局合并
        BG->>BG: 结构与时间戳校验，失败时修复一次
        BG->>Store: 先保存 AnalysisResult
    end
    BG-->>Panel: scoped progress / done
```

分析管线的关键约束：

- 缓存身份包含 `bvid + cid + Profile 名称 / 模型 / baseURL`，切换同名模型服务不会误用旧结果；
- 字幕超过预算时使用 60% 上下文预算切块，块间保留约 30 秒重叠；Map 并发上限为 3；
- Reduce 通过 SSE 流式返回，UI 可展示阶段和增量内容，也可取消；
- 输出先解析为结构化 JSON，校验章节和时间戳；失败时只修复一次，再失败则保留原始 Markdown；
- Background 先持久化结果，再发送 `done`；缓存写入失败不会被伪装成成功；
- 分析结果会携带字幕来源；使用 STT 时 UI 明示“字幕为 AI 转写”；
- 每个事件携带 `bvid + cid + p`，切换视频后的迟到事件会被 UI 丢弃。

### 3. 随看随问

```mermaid
flowchart TD
    Ask["用户提问"] --> Snapshot["冻结 bvid / cid / 分 P / 播放秒数"]
    Snapshot --> Session["按 bvid + cid 取得 Session 与 Topic"]
    Session --> Context["±60s 字幕 + 课程结构 + ≤800 字笔记 + 最近 6 轮"]
    Context --> Privacy{"数据边界开关"}
    Privacy --> Budget["6000 token 上限与裁剪"]
    Budget --> Stream["OpenAI-compatible SSE 回答"]
    Stream --> Turn["持久化 ChatTurn"]
    Turn -->|"完整回答且允许自动记录"| CAS["按 chatEntryId 幂等追加，Note rev CAS"]
    CAS --> Note["本地课程笔记"]
    Note --> Delay["15 秒防抖合并同步"]
```

- 每个话题固定一个播放锚点；用户可以显式把后续问题更新到当前进度。
- Context 完整度分为 `full`、`partial`、`none`。关闭课程内容发送或没有字幕时，Prompt 必须声明无法核对讲师原意。
- 字幕和笔记以不可信数据边界包裹，伪造的边界标签会被中和。总结解析会剥离 `<think>` block；Chat 只兜底清理可识别的长前置思考稿，不保证过滤所有推理文本。
- `clientRequestId` 防止重连重复生成，`ChatTurn.id` 同时作为 `chatEntryId`，支持定点撤销、不记录和重新记录。
- 当前 provider-native Web Search 只对已知兼容端点启用；代码内置 Moonshot/Kimi `$web_search` 协议循环。未知 Provider 不会盲目发送 tools。
- 取消会保留已产生的回答片段，但不会写入笔记；回答生成和笔记写入失败分别记录，互不覆盖。

### 4. 笔记与同步

本地 Markdown 笔记是系统唯一 source of truth：

1. 课程分析可生成一份带视频元信息、原链接和时间锚点的笔记；对话也能按当前 `cid` 自动创建或找到目标笔记。
2. 编辑器防抖保存。每次写入递增 `rev`，内容变化时在底层保留最近 10 个版本；当前 UI 尚未提供版本浏览或恢复入口。
3. Chat 通过 Compare-And-Swap（CAS）追加问答块；与手工编辑冲突时读取最新版本并重放，最多重试 3 次，不静默覆盖。
4. 保存后按当前激活连接器进入全局串行队列。Service Worker 重启会把遗留 `syncing` 恢复为 `pending` 并重新入队。
5. 同步成功只清除本地 `dirty` 标记；连接器映射保存外部文档 ID 和状态，不替代本地笔记。

## 使用成本估算

成本由「字幕长度 → 分块策略 → 模型单价」决定。字幕按 `字数 ÷ 2` 估算 token，预算为 `contextBudget`（默认 8000）× 60% = 4800 tokens/块，块间重叠 30 秒：

| 视频 | 字幕 tokens | LLM 调用 | 输入 tokens | 输出 tokens |
| --- | --- | --- | --- | --- |
| 5 分钟 | ~750 | 2 次（1 map + 1 reduce） | ~2,000 | ~1,000 |
| 30 分钟 | ~4,000 | 2 次 | ~5,500 | ~2,000 |
| 2 小时 | ~18,000 | 5 次（4 map + 1 reduce） | ~27,000 | ~4,000 |

结果卡片上的「输入约 N tokens」是字幕部分实测估算；**重复打开同视频 + 分 P + 同模型命中缓存，成本为 0**（仅「重新生成」消耗额度）。

### 2026 国内 Coding Plan 价格与推荐

> 价格随官方调整变动，以各官网为准：DeepSeek、MiniMax、Kimi、智谱。

| 方案 | 价格（2026 年中） | 一次 30 分钟分析约 | 推荐用法 |
| --- | --- | --- | --- |
| **DeepSeek**（V4-Flash 按量） | 输入 ~¥1/百万（缓存命中更低），输出 ~¥2/百万 | **¥0.01-0.02** | 省钱主力：课程总结/大纲的首选；注意 2026-07-24 旧 `deepseek-chat` 名停用，用新模型名 |
| **MiniMax M3**（Token Plan ¥29/月起，或按量 ¥2.1/百万输入 ≤512K） | 按量输入 ¥2.1/百万 | **¥0.02-0.04** | 已有 Token Plan 就物尽其用：分析 + 答疑主力，1M 上下文适合长课 |
| **Kimi**（K2.5/K2.6 按量，行板会员 ¥49/月含等额 API 券） | 输入 ~¥3/百万级 | **¥0.05-0.08** | 答疑讲解 + 联网搜索（BiliNote 联网用其 `$web_search` 内置工具） |
| **智谱 GLM**（Coding Plan 订阅；GLM-4 每月 100 万免费 tokens） | 订阅制 | 免费额度内 ¥0 | 已有 Coding Plan 可当分析主力；免费额度适合尝鲜 |
| **阿里百炼订阅**（Qwen/GLM/Kimi K2.5 打包） | ~¥7.9/月 | 订阅内覆盖 | 低频用户最省心的包月 |
| **语音转写（无字幕时）** | Groq / 硅基流动有免费额度；OpenAI whisper $0.006/分钟；百炼按音频时长计费 | 30 分钟 ~¥0-1.3 | 转写费可能高于分析费，优先用免费额度（见上文「转写服务怎么选」） |

**分工建议**：总结/大纲（量最大、价格敏感）走 DeepSeek 或 MiniMax M3；答疑/讲解（质量敏感）走 Kimi K2.6 或 MiniMax M3；联网搜索走 Kimi。任务级模型路由（按任务自动分配）在路线图上；当前切换激活 Profile 即可。

## 知识库连接器

连接器统一实现 `testConnection()` 与 `upsertCourseNote()`。同一时刻只有一个默认写入目标。当前同步方向是 **BiliNote → 外部知识库**，不会把外部内容拉入 Chat，也不承诺双向同步。

| 预设 | 传输与写入语义 | 边界 |
| --- | --- | --- |
| **Notion** | Internal Integration Token；用户先选择根页面，连接器在其下建立“课程页 → 分 P 章节页”；归档旧 blocks 后整页重写 | 检测本地与远端双改冲突；不是 OAuth |
| **ima（Beta）** | 官方 OpenAPI；首次导入 Markdown 并加入选定知识库，后续只追加新增尾部 | API 无整篇覆盖时，已同步前缀被改写会停止同步，避免重复或丢改动 |
| **腾讯文档（Beta）** | 官方 Remote MCP；原始 `Authorization` Token | 工具能力与参数由端点返回结果映射 |
| **飞书文档（Beta）** | 个人 Remote MCP URL，URL 本身作为凭据 | 工具能力与参数由端点返回结果映射 |
| **Custom Remote MCP** | 公网 HTTPS MCP；`initialize → tools/list → tools/call` | 保存时静态拦截 loopback、常见私网字面地址和明文 HTTP；按精确 origin 申请权限 |
| **Obsidian** | 官方社区插件 Local REST API，扩展直接写入 Vault 内 `BiliNote/` 目录 | 需在 Obsidian 开启 HTTP 端口（默认 `27123`）；HTTPS `27124` 使用自签证书，浏览器会拒绝 |
| **语雀（Beta）** | 官方 OpenAPI；Token 鉴权后选择目标知识库，首次新建 Markdown 文档，后续整篇更新 | 当前仅支持 `yuque.com` 官方云域名；目录写入失败时文档仍会保留，可在语雀内手动编排 |

MCP 写入会从工具名和常见参数名推断 `create`、`append` 或 `update` 能力，因此 Remote MCP 预设属于适配层，不等于任意 MCP Server 都能无配置工作。

## 数据模型

### IndexedDB：业务数据

Dexie 数据库名为 `bilinote`：

| 表 | 主键 / 身份 | 内容 |
| --- | --- | --- |
| `videos` | `bvid` | 视频元信息、分 P、首次与最近访问时间 |
| `subtitles` | `bvid + cid` | 归一化字幕 Cue、语言、人工 / Bilibili AI / STT 来源、缓存时间 |
| `summaries` | `bvid + cid + modelId + style` | 结构化课程分析（按笔记风格分键）、输入 token 粗估 |
| `noteIndex` | `noteKey`（`<bvid>-<cid>`） | 文件化笔记的 metadata-only 索引：frontmatter 元数据（含生成风格、模型与思考程度）、`contentHash`、相对路径与 `rev`；正文在笔记目录，同一分P只有一份笔记 |
| `notes` | 自增 ID | 旧 Dexie 笔记行；只作为一次性迁移源读取，迁移后不再写入 |
| `noteVersions` | 自增 ID | 旧内容版本快照；只作为迁移源写成 `.history/`，之后不再写入 |
| `bindingDir` | `id`（固定 `default`） | 绑定的笔记根目录句柄与目录名 |
| `pendingNoteWrites` | 自增 ID / 唯一 `chatEntryId` | 目录不可用时暂存的 `noteKey` + 聊天轮次引用（不复制正文） |
| `chatSessions` | `bvid + cid` | 课程会话、`targetNoteKey` 与目标笔记（旧 `targetNoteId` 仅迁移源） |
| `chatTopics` | Topic ID | 话题标题和固定播放锚点 |
| `chatTurns` | Turn ID / `clientRequestId` | 问题、回答、生成状态、写笔记状态与 `noteKey` |
| `notionMappings` | `noteKey` | Notion 页面树、scope、冲突基线和同步状态（旧 `noteId` 仅迁移源） |
| `connectorSync` | `noteKey + Connector ID` | 非 Notion 外部文档 ID 和同步状态（旧 `noteId` 仅迁移源） |
| `analysisChunks` | `bvid + cid + signature + index` | 分析分段检查点，Service Worker 被杀后续跑不重烧 token |
| `studyEvents` | 自增 ID / 唯一 `key` | 只增不删的学习事件（分析 / 笔记 / 问答），统计与热力图的来源 |

笔记正文与版本历史的唯一运行时来源是笔记目录里的 Markdown 文件（`BiliNote/` 与
`.history/<noteKey>/<timestamp>-<rev>.md`）；IndexedDB 只保存元数据、引用与同步状态。

### chrome.storage：配置

| 存储域 | 内容 | 是否进入浏览器同步 |
| --- | --- | --- |
| `chrome.storage.local` | 模型 Profile 与 API Key、语音转写 provider / baseURL / API Key / model、Notion Token、Connector Profile 与凭据 | 否 |
| `chrome.storage.sync` | 主题、激活模型、上下文预算、分析与 Chat 偏好、数据边界开关 | 浏览器开启同步时可能同步 |

数据导出包含业务表和偏好，不包含模型 API Key、语音转写 API Key、Notion Token、MCP Token、ima 凭据等连接配置。清空本地数据会删除 Dexie、`storage.local` 和 `storage.sync`，界面要求二次确认。

## 数据与隐私

BiliNote 的 Local-first 指“业务数据默认以本地浏览器为主”，不代表 AI 推理在本地运行。触发分析、问答或同步时，以下数据会发送到明确的外部目的地：

| 目的地 | 发送内容 | 触发条件 |
| --- | --- | --- |
| Bilibili API / 字幕与媒体 CDN | 视频 ID、分 P、字幕请求；请求可能携带当前 Bilibili 登录态。仅在用户选择语音转写时请求 playurl，并临时下载当前分 P 的 DASH 音轨或 MP4 混流 | 打开视频、分析、Chat 缺少字幕缓存，或用户主动转写 |
| 用户配置的模型端点 | 分析字幕；或 Chat 的最小上下文与问题 | 用户主动分析或提问 |
| 用户配置的语音转写端点 | 当前分 P 的 DASH 音频或 MP4 混流、所选 model；“测试”操作会发送 1 秒本地生成的静音 WAV | 用户点击“使用语音转写”或测试 STT 连接 |
| 当前激活知识库连接器 | 目标笔记 Markdown 与课程 / 分 P 标题 | 手动同步或已启用的自动同步 |
| 无 | 本地学习统计 | 只读本地 Dexie 事件表，不发送遥测 |

Chat 提供三个逐源开关：课程内容、当前笔记摘录、播放元信息。代码默认开启，但只组装当前问题需要的字幕窗口和受限摘录；任一来源都能在 Options 中关闭。

配置默认写入连接器后，自动同步偏好默认为开启；未配置连接器时不会发出远端写入。

安全边界：

- 模型、STT API Key 与知识库凭据只写入 `chrome.storage.local`，不会进入数据导出或 `storage.sync`；
- `chrome.storage.local` 是浏览器 Profile 内的本地存储，不是加密保险箱或硬件密钥库；
- 保存模型或 STT 配置时会拒绝非 loopback `http://`；测试动作本身也会发送 Key 与请求，因此不要测试不可信的明文端点。Remote MCP 会静态拦截常见本机与私网字面地址，但这不构成 DNS 或网络级沙箱，只应连接可信端点；
- 模型、STT、远端连接器与 Local Bridge 按实际 origin 请求 Optional Host Permission；Bilibili、字幕与音频 CDN 是固定权限；
- 音频只在一次转写任务的内存中暂存，不写入 Dexie；`declarativeNetRequest` 规则只为 `bilivideo.com` 音轨请求补充 Bilibili `Referer`；
- AI Markdown 经 DOMPurify 清洗后再渲染；
- 字幕和用户笔记在 Prompt 中被标记为不可信数据，并中和伪造的边界标签，以降低 prompt injection 风险；
- 项目源码未包含遥测、广告 SDK 或托管账号系统。

### 浏览器权限

| 权限 | 用途 |
| --- | --- |
| `storage` | 保存本地配置和偏好 |
| `sidePanel` | 在视频旁提供持续学习界面 |
| `scripting` | 扩展安装或重载后，为已经打开的视频页补注入 Content Script |
| `declarativeNetRequest` | 仅为 `bilivideo.com` 音轨下载补充 Bilibili `Referer`，避免 CDN 防盗链返回 403 |
| `*://*.bilibili.com/*` | 视频信息、WBI、字幕轨与页面上下文 |
| `*://*.hdslb.com/*` | 下载 Bilibili 返回的字幕 CDN JSON |
| `*://*.bilivideo.com/*` | 仅在用户选择语音转写时临时下载当前分 P 音轨 |
| 可选 `*://*/*` | 只在用户测试、保存或连接模型、STT 与远端连接器时，按具体 origin 请求授权 |

## 快速开始

### 以本地插件方式安装（当前分发方式）

暂不上架 Chrome Web Store。从 Git 仓库获取源码，构建后加载产物目录：

```bash
git clone https://github.com/meisijiya/BiliNote.git
cd BiliNote
pnpm install
pnpm build
```

1. 打开 `chrome://extensions`，启用“开发者模式”；
2. 点击“加载已解压的扩展程序”，选择仓库下的 `.output/chrome-mv3`；
3. 打开 BiliNote Options，配置自己的模型 API，以及可选的语音转写与知识库连接。

`.output/` 是构建产物，不随仓库提交；克隆后必须先在本地执行 `pnpm build`。升级时拉取新代码、重新 `pnpm build`，再在扩展管理页点击“重新加载”；配置与本地数据仍由浏览器扩展存储管理。

### 前置条件

- Node.js `^20.19.0` 或 `>=22.12.0`（当前 lockfile 中构建工具链的要求）；
- pnpm；
- Chrome；当前仓库只构建并验证 Chrome MV3，其他 Chromium 浏览器未形成兼容性承诺；
- 一个 OpenAI Chat Completions compatible 模型服务，以及自己的 API Key；
- 一个 Bilibili 视频；无可用字幕时，需要另行配置 OpenAI 兼容或阿里云百炼的语音转写服务。

### 从源码运行

```bash
git clone https://github.com/meisijiya/BiliNote.git
cd BiliNote
pnpm install
pnpm compile
pnpm test
pnpm dev
```

然后：

1. 打开 `chrome://extensions`；
2. 启用“开发者模式”；
3. 点击“加载已解压的扩展程序”，选择 `.output/chrome-mv3-dev`；
4. 打开 BiliNote Options，新增 `name + baseURL + API Key + default model`；
5. 拉取模型列表或测试连接，并授权该模型服务的 origin；
6. 打开 Bilibili 视频，点击扩展图标打开 Side Panel；无字幕时可继续配置并使用 Beta 语音转写。

生产构建使用：

```bash
pnpm build
```

构建产物位于 `.output/chrome-mv3`，可按相同步骤加载。`pnpm zip` 用于生成可分发压缩包。

### 为无字幕视频配置语音转写

[Groq](https://groq.com/) 的 GroqCloud 提供可免费开始的 Free tier 和 OpenAI-compatible Speech-to-Text。当前 BiliNote 配置示例，无需修改 `.env`：

| 字段 | 示例 |
| --- | --- |
| `baseURL` | `https://api.groq.com/openai/v1` |
| `API Key` | 从 Groq Console 创建的 `gsk_...` |
| `model` | `whisper-large-v3-turbo`（速度优先）或 `whisper-large-v3`（准确率优先） |

1. 打开 Options → “语音转写（Beta）”，选择服务商并填入 baseURL、API Key、模型；
2. 点击“测试”。扩展会先申请 Groq origin 权限，再发送 1 秒本地生成的静音 WAV；该请求也会消耗服务额度；
3. 测试成功后保存；
4. 打开无字幕视频并发起分析，出现 `no-subtitle` 后点击“使用语音转写（Beta）”。

阿里云百炼的配置：

| 字段 | 示例 |
| --- | --- |
| 服务商 | 阿里云百炼 |
| `baseURL` | `https://dashscope.aliyuncs.com/api/v1`（也可用业务空间专属域名） |
| `API Key` | 百炼控制台创建的 API Key |
| `model` | `qwen-audio-3.1-asr-flash`（句子级时间戳）或 `qwen3-asr-flash`（更快，无时间戳） |

百炼走 DashScope 同步接口，音频以 Base64 data URI 上传，单次上限 5 分钟；测试同样发送 1 秒静音 WAV。

OpenAI 兼容端点按单文件 25MB 上限工作；百炼按单次 5 分钟（`qwen3-asr-flash` 另限 10MB）工作，两者都不做切片。超长视频可能因音轨超限而无法转写；无 DASH 时还可能上传 MP4 混流。转写成功后只保存归一化文字与时间段，24 小时内复用，不保存媒体字节。Groq 免费额度、速率限制、价格和模型可用性可能变化，以其官网与 [Speech-to-Text 文档](https://console.groq.com/docs/speech-to-text)为准。

#### 转写服务怎么选（按推荐排序）

| 推荐 | 服务商 / baseURL / model | 适合谁 | 注意 |
| --- | --- | --- | --- |
| **首选 · Groq** | OpenAI 兼容 · `https://api.groq.com/openai/v1` + `whisper-large-v3-turbo`（或 `whisper-large-v3`） | 想要「免费 + 全时间戳」的组合 | 原生 OpenAI 兼容，返回逐段时间戳（大纲时间跳转全可用）；有 Free tier；国内直连稳定性因网络而异，不通可走你信任的中转站 |
| **国内直连 · 硅基流动** | OpenAI 兼容 · `https://api.siliconflow.cn/v1` + `FunAudioLLM/SenseVoiceSmall` | Groq 连不上、追求中文识别质量 | 中文识别率顶尖且有免费额度；但当前以纯文本返回为主，无逐段时间戳时会降级为整段单条字幕——大纲/总结照常，**时间点跳转受限** |
| **中文识别 · 阿里云百炼** | 百炼 · `https://dashscope.aliyuncs.com/api/v1` + `qwen-audio-3.1-asr-flash` | 需要中文 / 方言识别与句子级时间戳 | DashScope 同步接口，Base64 上传，单次 ≤5 分钟；扩展侧下载仍按 25MB 控制。`qwen3-asr-flash` 也支持，但单次 ≤10MB 且不返回时间戳 |
| **备选 · OpenAI** | OpenAI 兼容 · `https://api.openai.com/v1` + `whisper-1` 或 `gpt-4o-mini-transcribe` | 已有 OpenAI 账号与可用网络 | 官方参考实现、时间戳齐全 |
| **暂不兼容 · DeepSeek ASR** | `https://api.deepseek.com` + `/v1/tools/asr` | — | 官方只接受 16 位 PCM WAV 或 Ogg Opus、≤8MiB、≤120 秒，且响应只有整段文本、没有时间戳；B 站 DASH 音轨是 AAC/M4A，当前链路无法直接上传。需要先做转码与分段，属于独立的媒体管线 |
| **暂不兼容** | 讯飞（WebSocket 私有协议）、腾讯 ASR（私有协议）、阿里 paraformer（需先传 OSS 再异步任务） | — | 不是当前支持的两种直传协议，装不进去 |

**MiniMax / Kimi / 小米 token 不能用于语音转写**：Kimi 的 Kimi-Audio 为开源自部署模型、平台无托管转写 API；MiniMax 公开 API 以 TTS 为主；小米无公开 STT API。它们继续用作课程分析与答疑（Kimi 同时负责联网搜索）正合适；转写单独配一家即可。DeepSeek 已有 ASR，但受上面的格式 / 时长 / 时间戳限制。

### 连接 Obsidian

扩展直接通过 Obsidian 官方社区插件 [Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api) 写入，不需要另外启动脚本：

1. 在 Obsidian 中安装并启用社区插件 **Local REST API**；
2. 插件设置里开启 **Enable Non-encrypted (HTTP) Server**，默认端口 `27123`；
3. 复制插件生成的 API Key；
4. 在 BiliNote Options → 知识库连接 → Obsidian，填入 `http://127.0.0.1:27123`、API Key 与 Vault 内文件夹（默认 `BiliNote`），点击“测试连接”后保存。

HTTPS 端口 `27124` 使用自签证书，浏览器扩展无法忽略证书错误，因此这里只支持 HTTP 回环地址。旧的 Markdown Bridge 仍保留在仓库中供命令行使用，但不再是 Obsidian 的默认配置方式：

```bash
node scripts/bridge.mjs --root "/absolute/path/to/your/vault"
```

## 开发参考

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 启动 WXT 开发模式 |
| `pnpm compile` | 生成 WXT 类型并运行 TypeScript `--noEmit` 检查 |
| `pnpm test` | 运行 Vitest 测试套件 |
| `pnpm build` | 构建 Chrome MV3 扩展 |
| `pnpm zip` | 打包扩展 |
| `pnpm verify:bili` | 对 Bilibili view、WBI、字幕轨和字幕 CDN 做只读实网验证 |
| `node scripts/bridge.mjs --help` | 查看 Markdown Bridge 与 MCP proxy 参数 |

`pnpm verify:bili` 会访问实时 Bilibili API，不属于离线测试；匿名请求可能找不到字幕，但仍能验证 WBI 链路。

### 目录结构

```text
BiliNote/
├── entrypoints/
│   ├── background.ts          # 消息、分析、Chat 与同步编排
│   ├── content.ts             # 视频上下文、播放时间与跳转
│   ├── sidepanel/             # 课程 / 对话 / 笔记 / 我的
│   └── options/               # 模型、连接器、隐私与数据管理
├── components/                # UI 原语、Markdown、Tabs、图标、时间戳、RichText 与 VisualBlocks
├── lib/
│   ├── bilibili/              # URL、WBI、视频、字幕、弹幕与音轨
│   ├── summarize/             # 分块、Prompt、Map-Reduce 与校验
│   ├── llm/                   # OpenAI-compatible Client 与 SSE
│   ├── transcribe/            # OpenAI 兼容 / 百炼 STT 与转写错误映射
│   ├── chat/                  # 上下文、Prompt、存储、联网与笔记写入
│   ├── storage/               # Dexie 与 chrome.storage
│   ├── notion/                # Notion Client、Markdown 转 blocks、同步
│   ├── connectors/            # Registry、MCP、ima、语雀、Notion、Obsidian REST 与 Local Bridge
│   └── stats/                 # 学习事件日期工具与统计聚合
├── scripts/
│   ├── bridge.mjs             # Local Markdown Bridge / stdio MCP proxy
│   └── verify-bili.mjs        # Bilibili 只读实网验证
├── test/                      # Vitest 单元、协议与回归测试
├── public/                    # 扩展图标与 Logo
├── wxt.config.ts              # MV3 Manifest 与 Host Permission
└── package.json               # 命令与依赖
```

### 设计约束

- **最小视频读取**：常规路径只读元信息、字幕和可选弹幕；仅在用户主动选择 STT 时临时下载当前分 P 音轨，不保存完整视频，也不上传内容到 Bilibili；
- **非官方上游**：Bilibili Web API、登录状态、字幕开放情况和接口变更都可能影响结果；
- **本地笔记优先**：远端同步失败不应破坏本地内容；
- **单一默认写入目标**：连接器不是多目的地 fan-out，也不是双向同步引擎；
- **协议隔离**：UI 与 Background 通过 typed message / Port 协议通信；
- **失败可见**：无字幕、模型鉴权、限流、截断和同步冲突有可区分的错误路径；权限或网络配置失败会反馈到操作界面，部分连接器不区分两者；
- **身份与幂等**：分析事件绑定视频，笔记使用 `rev`，Chat 使用 `clientRequestId` / `chatEntryId`。

## 参与贡献

Bug 报告、文档修正、测试、连接器适配和代码贡献都欢迎。

1. 先搜索现有 [Issues](https://github.com/meisijiya/BiliNote/issues)，较大改动先说明问题、用户结果和边界；
2. 从 `main` 创建聚焦分支，避免把无关重构混入同一 PR；
3. 核心逻辑变化需要补测试，网络适配需要覆盖成功、鉴权、超时、协议错误和凭据脱敏；
4. 提交前至少运行 `pnpm compile` 与 `pnpm test`；涉及 Manifest 或打包时再运行 `pnpm build`；
5. PR 写明动机、行为变化、验证证据、数据 / 权限影响和已知限制。

公开 Issue、日志和截图中不要粘贴 API Key、Token、私有 MCP URL、课程私密内容或浏览器个人数据。

## License

BiliNote 以 [MIT License](LICENSE) 发布。

BiliNote 是独立社区开源项目。除上文明确标注的赞助关系外，项目与哔哩哔哩、Notion、ima、Groq 或其他模型与文档服务商不存在官方隶属或背书关系。相关商标归各自权利人所有。

---

<div align="center">

**让“看过”变成“理解过、记录过、还能找回来”。**

[提交 Issue](https://github.com/meisijiya/BiliNote/issues/new) · [查看源码](https://github.com/meisijiya/BiliNote) · [English](README.en.md)

</div>
