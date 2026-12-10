# Repository Guidelines

## Project Overview

BiliNote 是一个 local-first、BYOK 的 Chrome MV3 扩展（WXT + React + TypeScript）：把 B 站视频变成带时间锚点的课程大纲、分段总结、随看随问和 Markdown 笔记。

- 没有托管后端。视频元信息、字幕/分析缓存、问答记录存在浏览器 Dexie/IndexedDB；笔记正文以 Markdown 文件保存在用户绑定的笔记目录（Dexie 只存可重建索引），`chrome.storage` 存配置与偏好。
- 模型（OpenAI-compatible）、语音转写（STT）、知识库同步全部由用户配置，请求从 Service Worker 直连。
- 字幕优先读 B 站已有字幕；无字幕时只有用户主动点击才走 STT（Beta，单文件 ≤ 25MB，不分段）。
- 本地笔记是 source of truth，外部知识库（Notion / ima / 语雀 / MCP / Obsidian Local REST API / 本地 Bridge）是派生产物。
- 当前版本 0.3.0，pre-alpha。

## Architecture & Data Flow

```mermaid
flowchart LR
    Page["Bilibili 视频页"] <--> Content["content.ts<br/>上下文 · 播放位置 · seek"]
    Content <--> BG["background.ts<br/>路由 · 编排 · 队列"]
    Panel["sidepanel<br/>课程 · 对话 · 笔记 · 我的"] <--> BG
    Options["options<br/>模型 · 连接器 · 隐私"] <--> BG
    Panel <--> Dexie[("Dexie / IndexedDB")]
    BG <--> Dexie
    Panel <--> Files[("笔记目录 / FSA")]
    BG <--> Files
    BG <--> ChromeStore[("chrome.storage")]
    BG <--> Bili["Bilibili API<br/>view · WBI · 字幕 · playurl"]
    BG <--> LLM["LLM<br/>SSE"]
    BG <--> Sync["连接器路由"]
    Sync --> Vault["Notion / ima / 语雀 / MCP / Bridge"]
```

边界（`README.md` 有完整表）：

| 边界 | 职责 | 不负责 |
| --- | --- | --- |
| `entrypoints/content.ts` | 识别 SPA 路由与当前视频，上报上下文，处理 seek/播放时间 | 跨域请求、模型调用、持久化 |
| `entrypoints/sidepanel/`、`entrypoints/options/` | UI 与交互状态 | 长任务、直连第三方 API |
| `entrypoints/background.ts` | 消息路由、跨域请求、分析/对话 Port、串行同步队列、SW 恢复 | 渲染 UI |
| `lib/` | 领域逻辑，纯函数优先，无 UI 依赖 | 页面操作 |
| `scripts/bridge.mjs` | 仅监听 loopback 的 Markdown Bridge 与 stdio-MCP HTTP 代理 | 云端托管、凭据托管 |

主链路（分析）：

1. sidepanel 每 1500ms 发 `getVideoContext` → background `resolveVideoContext()`：问 content script，失败则注入脚本，再失败退化为 URL 解析。
2. sidepanel 连 `ANALYZE_PORT` 发 `{type:'analyze', bvid, p, force, transcribe?}`。
3. background 查 summary 缓存（键含 `bvid + cid + Profile 名 / 模型 / baseURL`）→ 查字幕缓存（24h TTL）→ 无字幕且用户选择时才走 playurl + STT，结果以 `source:'stt'` 回写字幕缓存。
4. `lib/summarize/pipeline.ts`：60% 上下文预算切块（块间约 30s 重叠）→ Map 并发上限 3 → Reduce SSE 流式合并 → JSON 校验，失败只修复一次。
5. 先 `saveSummary` 再发 `done`；事件都带 `bvid + cid + p`，UI 用 `views[bvid:cid:style]` 隔离不同视频/风格的事件。
6. 存笔记 → `enqueueSync` 串行队列 → `syncNoteToTarget()` 按连接器 kind 路由。

对话链路：`CHAT_PORT` → 冻结播放位置 → 组装上下文（±60s 字幕 + 课程结构 + ≤800 字笔记 + 最近 6 轮，6000 token 上限，受三个 privacy 开关控制）→ SSE 流式回答 → 持久化 turn → 可选 CAS 追加进笔记（最多重试 3 次）→ 15s 防抖同步。

## Key Directories

| 路径 | 用途 |
| --- | --- |
| `entrypoints/` | 扩展入口：`background.ts`、`content.ts`、`sidepanel/`、`options/` |
| `lib/messages.ts` | UI ↔ background 的唯一协议：请求/响应类型、`ANALYZE_PORT`、`CHAT_PORT`、事件 payload |
| `lib/bilibili/` | URL 解析、WBI 签名、视频/字幕/弹幕/playurl/音轨 |
| `lib/summarize/` | 切块、prompt、Map-Reduce 管线、JSON 校验、Markdown 输出、事件身份校验 |
| `lib/llm/` | OpenAI-compatible 客户端：models、`chatStream`（SSE）、`chatOnce`、`LLMError` |
| `lib/transcribe/` | STT 客户端与 `SttError`、25MB 限制 |
| `lib/chat/` | 上下文装配、prompt、会话存储、websearch 工具循环、笔记追加 |
| `lib/storage/` | `db.ts`（Dexie schema、缓存与 metadata-only 笔记索引、同步映射）+ `settings.ts`（chrome.storage 配置） |
| `lib/connectors/` | 连接器注册表/迁移、`KnowledgeConnector` 契约、各 kind 实现、SSRF/host 校验 |
| `lib/notion/` | Notion 专用客户端与 Markdown 转换（连接器里的特例路径） |
| `lib/stats/` | 本地学习统计聚合（事件来源为只增不删的 Dexie `studyEvents` 表） |
| `components/` | 共享 UI：Markdown 预览、Tabs、时间戳链接、图标 |
| `test/` | Vitest 用例、`mockBrowser.ts`、`fixtures/` |
| `scripts/` | `bridge.mjs`、`verify-bili.mjs`、`check-playurl.mjs`（后两个打真实 B 站，手动用） |
| `.superdesign/` | 设计系统笔记，非运行时；`init/pages.md` 已过期 |

## Development Commands

```bash
pnpm install
pnpm dev            # wxt dev，加载 .output/chrome-mv3
pnpm compile        # wxt prepare && tsc --noEmit（先 prepare 才能过类型）
pnpm test           # vitest run
pnpm build          # wxt build
pnpm zip            # 打包 zip
pnpm exec vitest run test/pipeline.test.ts   # 单文件
pnpm verify:bili    # 真实网络校验 B 站链路，手动执行
```

- 没有 lint / format 脚本，也没有 ESLint/Prettier 配置；不要假设存在格式化门禁。
- 没有 CI workflow，检查靠本地 `pnpm compile && pnpm test`。
- `scripts/check-playurl.mjs` 没有 npm script，直接 `node scripts/check-playurl.mjs`。
- Bridge：`node scripts/bridge.mjs --root "/abs/path/to/vault"`；MCP 代理：`node scripts/bridge.mjs mcp-proxy --command "<cmd>"`（默认 27184 端口）。

## Code Conventions & Common Patterns

**格式与命名**

- 2 空格缩进，单引号，分号；ESM（`"type": "module"`），TS strict。
- 导入用相对路径（`../lib/...`），不依赖路径别名。
- 函数/变量 camelCase，类型/组件 PascalCase，常量 UPPER_SNAKE（`ANALYZE_PORT`、`SUBTITLE_TTL`、`MAP_CONCURRENCY`）。
- 每个领域目录有 `index.ts` barrel 与 `types.ts`；新增协议消息统一进 `lib/messages.ts`，不要在调用处手写字符串。
- 注释写"为什么"（缓存键组成、MV3 限制、协议约束），不写变更历史。

**错误处理**

- 领域错误类带 `kind` 与 `userMessage`：`LLMError`、`SttError`、`BiliApiError`、`BridgeError`、`NotionError`。新增错误沿用这个形状，不要只抛字符串。
- background 用 `errorMessage()` 统一转成用户可读文案：message API 返回 `{ok:false,error}`，port 发 `{type:'error',...}`。
- 不吞错：失败要么向上抛，要么变成带类型的用户提示。降级只发生在明确的业务分支（如 JSON 修复一次后保留原始 Markdown、无字幕返回 `no-subtitle`）。

**异步与状态**

- 长任务走 port + 流式事件，不走一次性 `sendMessage`；每个 port 配 `AbortController`，新请求 abort 旧请求。
- MV3 SW 会休眠：两个 port 每 20s 调一次 `browser.runtime.getPlatformInfo()` 保活；模块级 `videoInfoCache`、`syncChain`、`chatSyncTimers` 重启即丢，恢复逻辑在 `rehydrateSyncQueue()`。
- 同步严格串行（`syncChain` 链尾），不要并发发同步请求。
- 笔记读写一律经 NoteStore（面板走 `lib/notes/activeStore.ts` 门面，后台走 `getBackgroundNoteStore()`）：身份是 `noteKey`，文件 CAS 校验 `rev + contentHash`，冲突抛 `NoteFileConflictError`；append 类操作必须可幂等（`chatEntryId` 标记）。
- 异步事件必须带作用域（`bvid + cid + p`），UI 端过滤过期事件。

**外部调用**

- 所有 HTTP 客户端接受注入的 `fetchImpl`，测试靠它隔离网络；新代码照做，不要在模块内直接调全局 `fetch`。
- 浏览器 API 一律走 `wxt/browser`（测试里 `vi.mock('wxt/browser')`），不要直接用 `chrome.*`。
- 密钥、Profile、STT/Notion 配置只进 `chrome.storage.local`；UI 偏好进 `chrome.storage.sync`；导出数据时排除密钥。
- 非 loopback 的 `http://` 端点必须拒绝（`lib/host-permissions.ts`）。

**日志**

- 没有 logger 模块。仅非致命问题用 `console.warn`；用户可见错误走错误类型 + UI 状态，不要靠日志。

## Important Files

| 文件 | 为什么先读 |
| --- | --- |
| `entrypoints/background.ts` | 编排中心：路由、分析/对话状态机、同步队列、错误映射 |
| `lib/messages.ts` | 跨上下文契约，改协议从这里开始 |
| `entrypoints/sidepanel/App.tsx` | 主用户流程与状态机 |
| `lib/summarize/pipeline.ts` | 分析算法与进度语义 |
| `lib/llm/client.ts` | SSE/工具调用/截断与错误语义 |
| `lib/storage/db.ts` | 数据模型与不变量（缓存键、metadata-only 笔记索引、同步行） |
| `lib/storage/settings.ts` | 配置选择与默认值来源 |
| `lib/connectors/registry.ts` | 连接器注册、迁移、工厂与 active 选择 |
| `lib/connectors/syncTarget.ts` | 同步路由与统一结果形状 |
| `scripts/bridge.mjs` | 本地 Bridge 协议与安全模型 |
| `wxt.config.ts` | manifest、权限、host_permissions 来源 |

## Runtime/Tooling Preferences

- **pnpm**（`pnpm-lock.yaml` v9 是权威锁文件；`pnpm-workspace.yaml` 只用来放行 `esbuild`/`spawn-sync` 构建脚本，不是多包仓库）。
- **Node ≥ 20**（`scripts/bridge.mjs` 要求）；仓库没有 `.nvmrc`/`packageManager` 固定版本，改依赖时保持 pnpm 锁文件同步。
- **WXT 0.20** 约定：`srcDir: '.'`，入口文件必须放在 `entrypoints/` 下；`.wxt/` 是生成目录，`tsconfig.json` 继承它，改完配置先 `wxt prepare`。
- React 18 + Tailwind 4（经 Vite 插件），TypeScript ~5.9，Vitest 4。
- 无 `.env`：配置全部来自 UI → `chrome.storage`。不要在代码里引入环境变量开关。
- Git remote：`origin` = `meisijiya/BiliNote`（自己的开发仓，直接开发）；`upstream` = `AliceDel66/BiliNote`（MIT 上游，只读，用于同步）。上游改动用 `git fetch upstream && git merge upstream/main`，不要向上游推送。
- MV3 约束：`declarativeNetRequest` 规则 1001 在启动时注入 Referer，用于下载 `bilivideo` 音轨；新增 CDN 域名时同时改 `lib/host-permissions.ts` 和该规则。

## Testing & QA

- 框架：Vitest 4，`environment: 'node'`，只收 `test/**/*.test.ts`（`vitest.config.ts`）。
- 56 个测试文件，按领域一一对应：`test/pipeline.test.ts`、`test/noteStore.test.ts`、`test/chatStream.test.ts`、`test/mcpConnector.test.ts` 等。新增模块就在 `test/<module>.test.ts` 补。
- 隔离手段：
  - `test/mockBrowser.ts` 提供内存版 `chrome.storage`，必须**在 `vi.mock` 工厂里动态 import**（避免 hoist 顺序问题）。
  - IndexedDB 用 `fake-indexeddb`。
  - 网络用注入的 `fetchImpl`，断言 URL/headers/body 后返回固定响应；SSE 用合成 `ReadableStream`。
  - `test/bridge.test.ts` / `test/bridgeProxy.test.ts` 会真实起 Node 子进程和 loopback 端口（启动超时 8s），属于集成测试，仍随 `pnpm test` 跑。
- 没有 UI/组件测试、没有 content script E2E、没有覆盖率门禁、没有 CI。改 UI 或 content script 时手工验证 `.output/chrome-mv3`。
- `pnpm verify:bili` 与 `scripts/check-playurl.mjs` 打真实 B 站接口，只用于手动排障，永远不要放进自动化流程。
- 测试不依赖真实第三方服务；新增用例同样不允许。

## Agent skills

### Issue tracker

Issues 与 spec 存在 GitHub Issues（`meisijiya/BiliNote`），全部通过 `gh` CLI 操作。详见 `docs/agents/issue-tracker.md`。

### Triage labels

五个分类角色直接使用同名标签：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。详见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文布局：根目录 `GLOSSARY.md` + `docs/adr/`。详见 `docs/agents/domain.md`。
