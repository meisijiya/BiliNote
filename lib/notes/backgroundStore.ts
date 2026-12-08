/**
 * background 的聊天笔记读写入口：正文与写入永远走 offscreen 文件服务，
 * 索引只提供路径/版本元数据，绝不读 Dexie 正文。
 */
import { db } from '../storage/db';
import { createBackgroundFileService } from './backgroundFileService';
import { createFileNoteStore } from './fileNoteStore';
import type { NoteStore } from './types';

let store: NoteStore | null = null;

export function getBackgroundNoteStore(): NoteStore {
  store ??= createFileNoteStore({
    files: createBackgroundFileService(),
    index: db.noteIndex,
  });
  return store;
}
