/**
 * frontmatter 元数据 → Dexie `noteIndex` 行（metadata-only 索引）。
 * 文件存储与回收站恢复共用同一份映射，避免两处字段漂移。
 */
import type { NoteIndexRow } from '../storage/db';
import type { NoteFrontmatterMeta } from './frontmatter';

/**
 * 展示元数据（正文之外、列表与文件都需要的字段）。
 * 文件记录与索引行共用同一份映射，避免字段漂移；可选字段缺失时键也省略。
 */
export type NoteDisplayMeta = Pick<
  NoteFrontmatterMeta,
  | 'bvid'
  | 'cid'
  | 'style'
  | 'title'
  | 'template'
  | 'source'
  | 'createdAt'
  | 'updatedAt'
  | 'rev'
  | 'contentHash'
> &
  Partial<
    Pick<
      NoteFrontmatterMeta,
      'partTitle' | 'owner' | 'cover' | 'duration' | 'modelId' | 'reasoningEffort'
    >
  >;

export function noteDisplayFields(meta: NoteDisplayMeta): NoteDisplayMeta {
  return {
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
  };
}

export function buildNoteIndexRow(
  meta: NoteFrontmatterMeta,
  path: string[],
  hasBlocks: boolean,
  indexedAt: number,
): NoteIndexRow {
  return {
    noteKey: meta.noteKey,
    ...noteDisplayFields(meta),
    path,
    hasBlocks,
    indexedAt,
  };
}
