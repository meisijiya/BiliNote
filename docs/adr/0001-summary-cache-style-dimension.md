# 分析结果缓存增加笔记风格维度

分析结果的缓存键从 `[bvid+cid+modelId]` 扩展为 `[bvid+cid+modelId+style]`，因为不同笔记风格的结果必须并存可切换，而同一风格下重新生成才覆盖。旧行迁移时标记为 `standard`；`getLatestSummary` 仍按 `[bvid+cid]` 取最新一条，供对话与自动展示使用。

**Consequences**：同一视频可堆积 风格数 × 模型数 条结果，属于预期；删除课程缓存需按 视频+分P 整体删。Dexie 升到 v5，降级到旧版本会丢掉 style 字段索引。
