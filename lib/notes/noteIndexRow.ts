/**
 * frontmatter 元数据 → Dexie `noteIndex` 行（metadata-only 索引）。
 * 文件存储与回收站恢复共用同一份映射，避免两处字段漂移。
 */
import type { NoteIndexRow } from '../storage/db';
import type { NoteFrontmatterMeta } from './frontmatter';

export function buildNoteIndexRow(
  meta: NoteFrontmatterMeta,
  path: string[],
  hasBlocks: boolean,
  indexedAt: number,
): NoteIndexRow {
  return {
    noteKey: meta.noteKey,
    bvid: meta.bvid,
    cid: meta.cid,
    style: meta.style,
    title: meta.title,
    ...(meta.partTitle !== undefined ? { partTitle: meta.partTitle } : {}),
    ...(meta.owner !== undefined ? { owner: meta.owner } : {}),
    ...(meta.cover !== undefined ? { cover: meta.cover } : {}),
    ...(meta.duration !== undefined ? { duration: meta.duration } : {}),
    ...(meta.modelId !== undefined ? { modelId: meta.modelId } : {}),
    ...(meta.reasoningEffort !== undefined
      ? { reasoningEffort: meta.reasoningEffort }
      : {}),
    template: meta.template,
    source: meta.source,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    rev: meta.rev,
    contentHash: meta.contentHash,
    path,
    hasBlocks,
    indexedAt,
  };
}
