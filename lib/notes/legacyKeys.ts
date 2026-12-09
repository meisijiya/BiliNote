/**
 * 身份收敛迁移：旧的 `noteKey = <bvid>-<cid>-<style>` 统一归一到 `<bvid>-<cid>`。
 *
 * - 索引：同一 canonical 键的多行（每种风格一行）只保留最近更新的一行，其余行删除；
 *   文件不动，交给扫描的「重复 noteKey」流程让用户决定留下哪份。
 * - 引用：聊天目标、同步映射、待写队列里的旧键改写成 canonical；映射按
 *   (noteKey[, connectorId]) 去重，保留最近同步的一行。
 *
 * 幂等，不需要目录权限；可在后台启动与笔记页打开时反复调用。
 */
import type { EntityTable } from 'dexie';
import { canonicalNoteKey } from './noteKey';
import type { ConnectorSyncRow, NotionMappingRow, NoteIndexRow } from '../storage/db';

export interface LegacyKeyMigrationResult {
  index: { renamed: number; dropped: number };
  refs: { updated: number; dropped: number };
}

function isLegacyKey(noteKey: string): boolean {
  return canonicalNoteKey(noteKey) !== noteKey;
}

/** 索引行按 canonical noteKey 合并；返回重命名/删除计数 */
export async function collapseLegacyNoteKeys(
  index: EntityTable<NoteIndexRow, 'noteKey'>,
): Promise<{ renamed: number; dropped: number }> {
  const rows = await index.toArray();
  const groups = new Map<string, NoteIndexRow[]>();
  for (const row of rows) {
    const key = canonicalNoteKey(row.noteKey);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  let renamed = 0;
  let dropped = 0;
  for (const [key, group] of groups) {
    if (group.length === 1 && group[0]!.noteKey === key) continue;
    const sorted = [...group].sort(
      (a, b) => b.updatedAt - a.updatedAt || b.rev - a.rev,
    );
    // 已经是 canonical 的行优先当正式条目，避免无谓改写
    const winner = sorted.find((row) => row.noteKey === key) ?? sorted[0]!;
    for (const row of sorted) {
      if (row === winner) continue;
      await index.delete(row.noteKey);
      dropped += 1;
    }
    if (winner.noteKey !== key) {
      await index.put({ ...winner, noteKey: key });
      await index.delete(winner.noteKey);
      renamed += 1;
    }
  }
  return { renamed, dropped };
}

interface RefDb {
  chatSessions: EntityTable<{ id: string; targetNoteKey?: string }, 'id'>;
  notionMappings: EntityTable<NotionMappingRow, 'id'>;
  connectorSync: EntityTable<ConnectorSyncRow, 'id'>;
  pendingNoteWrites: EntityTable<{ id?: number; noteKey: string }, 'id'>;
}

/** 改写聊天/同步/待写引用里的旧键；映射冲突保留最近一次同步 */
export async function collapseLegacyNoteRefs(
  database: RefDb,
): Promise<{ updated: number; dropped: number }> {
  let updated = 0;
  let dropped = 0;

  for (const session of await database.chatSessions.toArray()) {
    if (!session.targetNoteKey || !isLegacyKey(session.targetNoteKey)) continue;
    await database.chatSessions.update(session.id, {
      targetNoteKey: canonicalNoteKey(session.targetNoteKey),
    });
    updated += 1;
  }

  for (const pending of await database.pendingNoteWrites.toArray()) {
    if (!isLegacyKey(pending.noteKey)) continue;
    await database.pendingNoteWrites.update(pending.id, {
      noteKey: canonicalNoteKey(pending.noteKey),
    });
    updated += 1;
  }

  // Notion：同一 canonical 键可能有多行（不同风格各同步过）→ 保留最近同步
  const notions = new Map<string, NotionMappingRow[]>();
  for (const row of await database.notionMappings.toArray()) {
    if (!row.noteKey) continue;
    const key = canonicalNoteKey(row.noteKey);
    notions.set(key, [...(notions.get(key) ?? []), row]);
  }
  for (const [key, group] of notions) {
    const sorted = [...group].sort((a, b) => b.lastSyncedAt - a.lastSyncedAt);
    const winner = sorted[0]!;
    for (const row of sorted.slice(1)) {
      await database.notionMappings.delete(row.id!);
      dropped += 1;
    }
    if (winner.noteKey !== key) {
      await database.notionMappings.update(winner.id!, { noteKey: key });
      updated += 1;
    }
  }

  const connectors = new Map<string, ConnectorSyncRow[]>();
  for (const row of await database.connectorSync.toArray()) {
    if (!row.noteKey) continue;
    const key = `${canonicalNoteKey(row.noteKey)}::${row.connectorId}`;
    connectors.set(key, [...(connectors.get(key) ?? []), row]);
  }
  for (const [groupKey, group] of connectors) {
    const [noteKey] = groupKey.split('::');
    const sorted = [...group].sort((a, b) => b.lastSyncedAt - a.lastSyncedAt);
    const winner = sorted[0]!;
    for (const row of sorted.slice(1)) {
      await database.connectorSync.delete(row.id!);
      dropped += 1;
    }
    if (winner.noteKey !== noteKey) {
      await database.connectorSync.update(winner.id!, { noteKey: noteKey! });
      updated += 1;
    }
  }

  return { updated, dropped };
}
