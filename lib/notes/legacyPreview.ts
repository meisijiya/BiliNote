/**
 * 未绑定笔记目录时的迁移预览：只读展示 Dexie `notes` 表里的存量笔记。
 *
 * 这是 `notes` 表唯一的读取入口（除迁移本身与统计回填外），且不得用于聊天、
 * 同步或保存路径 —— 那些路径只认笔记文件（NoteStore），目录不可用时失败关闭，
 * 绝不拿 Dexie 里的旧正文兜底。返回的 `NoteRecord` 只用于只读列表/详情渲染。
 */
import { db, type NoteRow } from '../storage/db';
import { makeNoteKey } from './noteKey';
import { DEFAULT_NOTE_STYLE, type NoteRecord } from './types';

export interface LegacyPreviewQuery {
  bvid?: string;
  noteKey?: string;
}

function toRecord(row: NoteRow): NoteRecord {
  return {
    noteKey: makeNoteKey({ bvid: row.bvid, cid: row.cid, style: row.style }),
    bvid: row.bvid,
    cid: row.cid,
    style: row.style ?? DEFAULT_NOTE_STYLE,
    title: row.title,
    template: row.template,
    source: row.source,
    dirty: row.dirty,
    rev: row.rev ?? 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    contentMd: row.contentMd,
    ...(row.blocks && row.blocks.length > 0 ? { blocks: row.blocks } : {}),
  };
}

/** 只读读取存量笔记（按 updatedAt 倒序）；未配置目录时笔记页的预览数据源 */
export async function listLegacyPreviewNotes(
  query: LegacyPreviewQuery = {},
): Promise<NoteRecord[]> {
  const rows = query.bvid
    ? await db.notes.where('bvid').equals(query.bvid).toArray()
    : await db.notes.orderBy('updatedAt').toArray();
  const records = rows.map(toRecord);
  if (query.noteKey !== undefined) {
    return records.filter((record) => record.noteKey === query.noteKey);
  }
  return records.sort((a, b) => b.updatedAt - a.updatedAt);
}
