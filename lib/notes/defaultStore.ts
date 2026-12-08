import { db, recordStudyEvent } from '../storage/db';
import { createDexieNoteStore } from './dexieNoteStore';

/** 默认 NoteStore：Dexie 适配器接当前本地库；调用方只依赖 NoteStore 接口 */
export const noteStore = createDexieNoteStore({
  notes: db.notes,
  noteVersions: db.noteVersions,
  notionMappings: db.notionMappings,
  connectorSync: db.connectorSync,
  runTransaction: (fn) =>
    db.transaction('rw', [db.notes, db.noteVersions, db.notionMappings, db.connectorSync], fn),
  recordStudyEvent,
});
