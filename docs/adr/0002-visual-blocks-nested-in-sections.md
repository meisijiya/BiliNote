# 可视化块嵌在分段内，笔记用独立 JSON 字段

可视化块作为 `sections[i].blocks` 的可选子结构，由所属分段的时间区间保证「这段时间讲什么」，越界块直接丢弃；块不单独成区，也不另设模式或 Tab。保存为笔记时块写入 `NoteRow.blocks` JSON 字段，而不是塞进 `contentMd` 的代码围栏——后者在 Notion 转换中会变成一坨 plain text code block，且会污染外部同步内容。

**Considered Options**：顶层 `blocks` 数组需二次按时间匹配分段；围栏内嵌需在各连接器上额外剥离逻辑。
