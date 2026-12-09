# 可视化块嵌在分段内，笔记用独立 JSON 字段

可视化块作为 `sections[i].blocks` 的可选子结构，由所属分段的时间区间保证「这段时间讲什么」，越界块直接丢弃；块不单独成区，也不另设模式或 Tab。保存为笔记时块写入 `NoteRow.blocks` JSON 字段，而不是塞进 `contentMd` 的代码围栏——后者在 Notion 转换中会变成一坨 plain text code block，且会污染外部同步内容。

**Considered Options**：顶层 `blocks` 数组需二次按时间匹配分段；围栏内嵌需在各连接器上额外剥离逻辑。

---

## 修订（2026-12-09）：笔记文件内嵌块，外部同步仍汇总到文末

ADR 0004（笔记以本地目录文件为唯一真相）落地后，正文是用户在 Obsidian 里直接阅读的唯一内容。块只放在 sidecar 会让阅读时的块全部堆在文末，与课程页的分段阅读体验不一致。

- 保存笔记时，分段内的块按 Markdown 等价文本写在该分段正文之后（`analysisToMarkdown`）。
- 笔记预览按块在正文中的位置切段渲染（`splitContentByBlocks` + `VisualBlocks`），块回到所属分段。
- 外部同步保持原决定的形态：`syncMarkdown` 先剥离正文里的内联块，再在文末追加一次「## 可视化块」；Notion / 连接器收到的仍是纯正文 + 文末块区块。
- 块的结构化数据仍以 sidecar（`.blocks.json`）为准。

**取代范围**：本修订只取代「块不得进入 contentMd」这一条；「块嵌在所属分段内、越界块丢弃」仍然有效。代价是正文与 sidecar 保存同一份块的两种形态，块的 Markdown 形态变化时必须同步更新剥离逻辑。
