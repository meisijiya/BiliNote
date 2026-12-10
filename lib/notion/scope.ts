/**
 * Notion 映射 scope（C4）的唯一判定：同步根页面必须一致；
 * botId 仅在两侧都已知时校验（仅一侧有值时不视为不匹配）。
 *
 * `syncTarget` 的跳过判断与 `syncNoteToNotion` 的页面复用共用这里，
 * 新增 scope 维度时只改一处。
 */
export function isMappingInScope(
  row: { rootPageId?: string; botId?: string },
  scope: { rootPageId: string; botId?: string },
): boolean {
  if (row.rootPageId !== scope.rootPageId) return false;
  if (scope.botId && row.botId && row.botId !== scope.botId) return false;
  return true;
}
