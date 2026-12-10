/**
 * 当前笔记访问模式与 NoteStore 解析。
 *
 * - 已授权绑定目录 → 文件化 NoteStore（正文/写入都以文件为准）；
 * - 未配置目录 → Dexie 存量只读迁移预览（仅此一处读 notes 表，写入一律拒绝）；
 * - 已绑定但非已授权 / 目录不可用 → 只展示 noteIndex 元数据，不展示正文、不写入。
 *
 * 调用方只依赖返回的 NoteStore 与 NoteAccess，不感知存储细节。
 */
import { db } from '../storage/db';
import type { VisualBlock } from '../summarize/types';
import { loadBindingDir, resolveBindingState, type BindingStatus } from './bindingDir';
import { createFileNoteStore } from './fileNoteStore';
import { listLegacyPreviewNotes } from './legacyPreview';
import { createPanelFileService } from './panelFileService';
import {
  applyExternalIndex,
  detectExternalNoteStates,
  externalIssueStates,
  flattenScannedNotes,
  clearNoteHistory as clearHistoryVersions,
  keepDuplicateAsOfficial,
  listNoteHistoryVersions,
  removeMissingNoteIndex,
  type ExternalNoteState,
  type KeepDuplicateResult,
  type NoteHistoryVersion,
} from './externalState';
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
import { collapseLegacyNoteKeys } from './legacyKeys';
import { HISTORY_DIR } from './history';
import {
  findHistoryConflicts,
  normalizeHistoryDirectories,
  resolveHistoryConflict,
  type HistoryConflict,
  type HistoryConflictChoice,
} from './historyMigration';
import { FileServiceError, type FileService } from './fileService';
import { blocksSidecarPath, parseBlocksSidecar } from './blocksSidecar';
import { parseNoteFile } from './frontmatter';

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
  await collapseLegacyNoteKeys(db.noteIndex);
  await normalizeHistoryDirectories(panelFileService());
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

// ---- 外部文件变化（T15/#16）：扫描 → 检测 → 自动重新索引；用户动作只动索引/回收站 ----

export interface ExternalNoteReport {
  /** 仍需用户处理的问题（duplicate / missing / blocks-stale） */
  issues: ExternalNoteState[];
  /** 已按 frontmatter 自动写回索引的笔记数（renamed + unindexed） */
  reindexed: number;
}

/**
 * 打开笔记页/详情时的外部变化检测：扫描 `BiliNote/`（忽略 `.history/`、`.trash/`、
 * `.blocks.json` 与无 frontmatter 文件），对照 `noteIndex`：
 * - `renamed` / `unindexed` 立即按 frontmatter 写回索引（路径不是身份）；
 * - `duplicate` / `missing` / `blocks-stale` 交给界面提示与用户动作，绝不自动删文件。
 * 目录/权限错误原样抛出（失败关闭），索引保持不动。
 */
export async function detectExternalNotes(): Promise<ExternalNoteReport> {
  await collapseLegacyNoteKeys(db.noteIndex);
  const files = panelFileService();
  await normalizeHistoryDirectories(files);
  const scan = await scanNotesDirectory({ files });
  const states = detectExternalNoteStates({
    notes: flattenScannedNotes(scan),
    index: await db.noteIndex.toArray(),
  });
  const updates = await applyExternalIndex({ files, index: db.noteIndex }, states);
  const reindexed = new Set(updates.map((update) => update.noteKey));

  // 重命名/新文件已经写回索引，不再作为问题展示；只剩 blocks 过期时继续提示
  const issues = states.flatMap((state): ExternalNoteState[] => {
    if (reindexed.has(state.noteKey)) {
      return state.blocksStale ? [{ ...state, status: 'blocks-stale' }] : [];
    }
    return externalIssueStates([state]);
  });

  return { issues, reindexed: updates.length };
}

/** 重复 noteKey：保留选中文件为正式条目，其余副本整组移入回收站（历史不动） */
export function keepExternalDuplicate(input: {
  noteKey: string;
  keepPath: readonly string[];
  copyPaths: readonly (readonly string[])[];
}): Promise<KeepDuplicateResult> {
  return keepDuplicateAsOfficial(
    { files: panelFileService(), index: db.noteIndex },
    input,
  );
}

/** 文件缺失：只移除索引，`.history/` 与回收站文件保留 */
export function removeExternalMissingIndex(noteKey: string): Promise<boolean> {
  return removeMissingNoteIndex({ index: db.noteIndex }, noteKey);
}

/** 文件缺失：列出 `.history/<noteKey>/` 里的历史版本（只读展示） */
export function externalNoteHistory(noteKey: string): Promise<NoteHistoryVersion[]> {
  return listNoteHistoryVersions(panelFileService(), noteKey);
}

/** 清空某份笔记的全部历史版本（含旧键目录）；当前正文不受影响 */
export function clearNoteHistory(noteKey: string): Promise<number> {
  return clearHistoryVersions(panelFileService(), noteKey);
}

/** 一份历史版本的可恢复内容：正文 +（若有）当时的可视化块 sidecar */
export interface NoteHistorySnapshot {
  body: string;
  blocks?: VisualBlock[];
}

function isNotFoundError(error: unknown): boolean {
  if (error instanceof FileServiceError) return error.kind === 'not-found';
  return error instanceof Error && error.name === 'NotFoundError';
}

/** 读取一份历史版本（只读；仅允许 `.history/` 下的文件） */
export async function readNoteHistorySnapshot(
  path: readonly string[],
): Promise<NoteHistorySnapshot> {
  if (path[0] !== HISTORY_DIR || path.length < 3) {
    throw new FileServiceError('invalid-path', '历史版本路径非法');
  }
  const files = panelFileService();
  const text = await files.readText([...path]);
  const doc = parseNoteFile(text);
  const body = doc?.body ?? text;
  let blocks: VisualBlock[] | undefined;
  try {
    const blocksText = await files.readText(blocksSidecarPath([...path]));
    blocks = parseBlocksSidecar(blocksText);
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
  return { body, ...(blocks && blocks.length > 0 ? { blocks } : {}) };
}

// ---- 历史版本冲突（同名版本两处内容不同）：检测与用户处理 ----

export async function listHistoryConflicts(): Promise<HistoryConflict[]> {
  return findHistoryConflicts(panelFileService());
}

export async function resolveHistoryConflictEntry(
  conflict: HistoryConflict,
  choice: HistoryConflictChoice,
): Promise<{ removedLegacyDir: boolean }> {
  return resolveHistoryConflict(panelFileService(), conflict, choice);
}

const PREVIEW_READ_ONLY = '笔记目录未绑定：当前只能只读预览 Dexie 存量笔记，请先在设置页选择笔记目录';

async function assertWritable(): Promise<void> {
  const access = await resolveNoteAccess();
  if (!access.canWrite) throw new FileServiceError('unconfigured', PREVIEW_READ_ONLY);
}

/** 领域端口门面：读取按访问模式转发，写入只允许文件模式；调用方只 import 它 */
export const noteStore: NoteStore = {
  async list(query) {
    const access = await resolveNoteAccess();
    return access.mode === 'dexie-preview'
      ? listLegacyPreviewNotes(query ?? {})
      : fileBackedNoteStore().list(query);
  },
  async get(ref) {
    const access = await resolveNoteAccess();
    if (access.mode !== 'dexie-preview') return fileBackedNoteStore().get(ref);
    return (await listLegacyPreviewNotes({ noteKey: ref }))[0];
  },
  async reload(ref) {
    const access = await resolveNoteAccess();
    if (access.mode !== 'dexie-preview') return fileBackedNoteStore().reload(ref);
    return (await listLegacyPreviewNotes({ noteKey: ref }))[0];
  },
  async create(input) {
    await assertWritable();
    return fileBackedNoteStore().create(input);
  },
  async save(ref, patch, options) {
    await assertWritable();
    return fileBackedNoteStore().save(ref, patch, options);
  },
  async remove(ref) {
    await assertWritable();
    return fileBackedNoteStore().remove(ref);
  },
};
