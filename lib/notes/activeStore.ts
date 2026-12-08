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
import {
  cleanupTrashNotes,
  listTrashNotes,
  purgeTrashNote,
  restoreTrashNote,
  type TrashCleanupOutcome,
  type TrashDeps,
  type TrashEntry,
} from './trash';
import {
  rebuildNoteIndex,
  scanNotesDirectory,
  type NoteScanProgress,
  type NoteScanResult,
} from './scan';
import type { NoteStore } from './types';
import type { FileService } from './fileService';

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
let panelFiles: FileService | null = null;

/** 面板侧文件服务单例：所有请求仍经 background/offscreen，这里只复用客户端对象 */
function panelFileService(): FileService {
  panelFiles ??= createPanelFileService();
  return panelFiles;
}

/** 文件化 store 单例（offscreen 队列是真正的串行点；这里复用实例避免重复构造） */
function fileBackedNoteStore(): NoteStore {
  fileStore ??= createFileNoteStore({
    files: panelFileService(),
    index: db.noteIndex,
  });
  return fileStore;
}

function trashDeps(): TrashDeps {
  return { files: panelFileService(), index: db.noteIndex };
}

// ---- 回收站（UI 只通过这里访问，不直接构造文件服务） ----

export function listTrashEntries(): Promise<TrashEntry[]> {
  return listTrashNotes(trashDeps());
}

export function restoreTrashEntry(entryName: string) {
  return restoreTrashNote(trashDeps(), entryName);
}

export function purgeTrashEntry(entryName: string): Promise<void> {
  return purgeTrashNote(trashDeps(), entryName);
}

export interface NotesRescanResult {
  scan: NoteScanResult;
  /** 写入（覆盖）的索引行数 */
  indexed: number;
  /** 清掉的幽灵索引 noteKey（文件已不存在） */
  removed: string[];
}

/**
 * 重新绑定目录后的恢复入口：扫描 `BiliNote/`（任意深度）并按 frontmatter 的
 * `noteKey` 重建 `noteIndex`。扫描/权限错误原样抛出（失败关闭），由界面提示。
 */
export async function rescanNotesDirectory(
  options: { onProgress?(progress: NoteScanProgress): void } = {},
): Promise<NotesRescanResult> {
  const scan = await scanNotesDirectory({ files: panelFileService() }, options);
  const { indexed, removed } = await rebuildNoteIndex(db.noteIndex, scan);
  return { scan, indexed, removed };
}

let cleanupInFlight: Promise<TrashCleanupOutcome> | null = null;

/**
 * 30 天清理的幂等入口（笔记页打开时调用）：同一次触发共享同一个 Promise；
 * 完成后释放，下次打开可重试（权限恢复后补做）。
 */
export function ensureTrashCleanup(): Promise<TrashCleanupOutcome> {
  cleanupInFlight ??= cleanupTrashNotes(trashDeps()).finally(() => {
    cleanupInFlight = null;
  });
  return cleanupInFlight;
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
