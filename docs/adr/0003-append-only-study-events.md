# ADR 0003：学习统计改用只增不删的事件表

## 背景

「我的」页的统计分析、连续天数与热力图原先由 `summaries` / `notes` / `chatTurns` 的当前行实时推导。删除笔记、删除分析缓存或清空会话后，那天的活动会随之消失，历史变成可回溯改写的状态：同一用户在两天看到的学习记录可能不同，连续天数也会无故中断。

## 决定

新增 Dexie 表 `studyEvents`（v7），只追加、不因业务删除而清理：

- 字段：`key`（唯一）、`day`（本地时区 `YYYY-MM-DD`）、`kind`（`analyze | note | qa`）、可选的 `bvid` / `cid`、`createdAt`。
- 去重键：`analyze:<bvid>:<cid>:<createdAt>`（一次分析 = 一次活动）、`note:<noteId>`、`qa:<turnId>`。
- 写入点：分析缓存成功落库后记 `analyze:bvid:cid`；新建笔记记 `note:<id>`；问答轮次变为 `done` 记 `qa:<turnId>`。
- 统计只读该表；`notes` / `summaries` / `chatTurns` 仍只用于内容与去重。
- 首次访问统计时按 `chrome.storage.local` 的独立标记做一次性回填（`backfillStudyEvents`），不依赖表是否为空，避免「先落了新事件导致历史永不回填」。
- 导出包含该表；`清空本地数据` 会连同事件一起删除（用户显式要求重置）。

## 后果

- 删除笔记或分析缓存不再影响历史统计。
- 事件表随时间单调增长，体量为「每次分析/笔记/问答一行」，可接受。
- `qa` 事件在回答完成时写入，若用户之后撤销笔记记录，事件仍保留（学习行为已发生）。
- `analyzedParts` 只统计 `videos.parts` 中真实存在的 cid，与课程进度同一口径；`coveredMinutes` 因此只反映可计时的分 P。
