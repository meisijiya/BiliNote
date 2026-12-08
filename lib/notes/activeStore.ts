/**
 * 当前笔记访问模式与 NoteStore 解析。
 *
 * - 已授权绑定目录 → 文件化 NoteStore（正文/写入都以文件为准）；
 * - 未配置目录 → Dexie 存量只读预览（迁移源，T14 迁移完成后收尾）；
 * - 已绑定但非已授权 / 目录不可用 → 只展示 noteIndex 元数据，不展示正文、不写入。
 *
 * 调用方只依赖返回的 NoteStore 与 NoteAccess，不感知存储细节。
 */
import { db } from '../storage/db';
import { loadBindingDir, resolveBindingState, type BindingStatus } from './bindingDir';
import { noteStore as dexieNoteStore } from './defaultStore';
import { createFileNoteStore } from './fileNoteStore';
import { createPanelFileService } from './panelFileService';
import type { NoteStore } from './types';

export type NoteStoreMode = 'file' | 'dexie-preview' | 'index-only';

export interface NoteAccess {
  mode: NoteStoreMode;
  binding: BindingStatus;
  /** 是否允许把正文展示给用户（index-only 时不允许） */
  canReadContent: boolean;
  /** 是否允许写入（只有 file 模式；Dexie 预览是只读迁移源） */
  canWrite: boolean;
}

/** 每次调用都重新判定绑定与权限，设置页改动无需重启面板 */
export async function resolveNoteAccess(): Promise<NoteAccess> {
  const row = await loadBindingDir();
  const binding = await resolveBindingState(row?.handle ?? null);
  switch (binding.state) {
    case 'granted':
      return { mode: 'file', binding, canReadContent: true, canWrite: true };
    case 'unconfigured':
      return { mode: 'dexie-preview', binding, canReadContent: true, canWrite: false };
    default:
      return { mode: 'index-only', binding, canReadContent: false, canWrite: false };
  }
}

let fileStore: NoteStore | null = null;

/** 文件化 store 单例（offscreen 队列是真正的串行点；这里复用实例避免重复构造） */
function fileBackedNoteStore(): NoteStore {
  fileStore ??= createFileNoteStore({
    files: createPanelFileService(),
    index: db.noteIndex,
  });
  return fileStore;
}

export async function getActiveNoteStore(): Promise<NoteStore> {
  const access = await resolveNoteAccess();
  return access.mode === 'dexie-preview' ? dexieNoteStore : fileBackedNoteStore();
}

/** 领域端口门面：每次操作按当前访问模式转发；调用方（App/组件）只 import 它 */
export const noteStore: NoteStore = {
  async list(query) {
    return (await getActiveNoteStore()).list(query);
  },
  async get(ref) {
    return (await getActiveNoteStore()).get(ref);
  },
  async reload(ref) {
    return (await getActiveNoteStore()).reload(ref);
  },
  async create(input) {
    return (await getActiveNoteStore()).create(input);
  },
  async save(ref, patch, options) {
    return (await getActiveNoteStore()).save(ref, patch, options);
  },
  async remove(ref) {
    return (await getActiveNoteStore()).remove(ref);
  },
};
