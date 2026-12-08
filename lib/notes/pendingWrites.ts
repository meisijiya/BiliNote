/**
 * 待补写笔记队列（pendingNoteWrites）：权限/目录不可用时，聊天回答无法落盘，
 * 先记录引用，恢复授权后从聊天记录重建内容补写。
 *
 * 队列只存 `noteKey + chatEntryId + turnId + createdAt`，不存问答正文；
 * `chatEntryId` 唯一，重复入队幂等。
 */
import { db, type PendingNoteWriteRow } from '../storage/db';
import { FileServiceError } from './fileService';

export interface PendingNoteWriteInput {
  noteKey: string;
  /** 笔记里的 chatEntryId（= turn.id） */
  chatEntryId: string;
  turnId: string;
  createdAt?: number;
}

export type PendingNoteWriteCounts = Record<string, number>;

/** 入队（按 chatEntryId 幂等）：已存在则原样返回，不重复插入 */
export async function enqueuePendingNoteWrite(
  input: PendingNoteWriteInput,
): Promise<PendingNoteWriteRow> {
  const existing = await db.pendingNoteWrites
    .where('chatEntryId')
    .equals(input.chatEntryId)
    .first();
  if (existing) return existing;

  const row: PendingNoteWriteRow = {
    noteKey: input.noteKey,
    chatEntryId: input.chatEntryId,
    turnId: input.turnId,
    createdAt: input.createdAt ?? Date.now(),
  };
  try {
    row.id = await db.pendingNoteWrites.add(row);
    return row;
  } catch (e) {
    // 并发入队撞唯一键：回读已存在的行（幂等）
    if ((e as Error).name === 'ConstraintError') {
      const raced = await db.pendingNoteWrites
        .where('chatEntryId')
        .equals(input.chatEntryId)
        .first();
      if (raced) return raced;
    }
    throw e;
  }
}

/** 按 noteKey 列出（缺省列出全部），按入队时间升序 */
export async function listPendingNoteWrites(
  noteKey?: string,
): Promise<PendingNoteWriteRow[]> {
  const rows = noteKey
    ? await db.pendingNoteWrites.where('noteKey').equals(noteKey).toArray()
    : await db.pendingNoteWrites.toArray();
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function deletePendingNoteWrite(chatEntryId: string): Promise<void> {
  await db.pendingNoteWrites.where('chatEntryId').equals(chatEntryId).delete();
}

/** 按 noteKey 统计待写入数量（笔记页与聊天页提示用） */
export async function countPendingNoteWritesByNoteKey(): Promise<PendingNoteWriteCounts> {
  const rows = await db.pendingNoteWrites.toArray();
  const counts: PendingNoteWriteCounts = {};
  for (const row of rows) counts[row.noteKey] = (counts[row.noteKey] ?? 0) + 1;
  return counts;
}

export async function countPendingNoteWrites(noteKey: string): Promise<number> {
  return db.pendingNoteWrites.where('noteKey').equals(noteKey).count();
}

const DEFERRABLE_CODES = new Set([
  'unconfigured',
  'needs-permission',
  'denied',
  'unavailable',
  'offscreen-unavailable',
]);

/** 权限/目录/文件服务不可用导致的写入失败可以进队列等恢复；其他错误直接报失败 */
export function isDeferrableNoteWriteError(error: unknown): boolean {
  return error instanceof FileServiceError && DEFERRABLE_CODES.has(error.code);
}
