/**
 * 回收站领域逻辑：删除整组移入 `.trash/`、恢复并重建索引、永久删除、30 天清理。
 *
 * 条目布局保持文件相对路径，恢复时按原路径放回：
 *   .trash/<timestamp>-<noteKey>/<视频目录>/<笔记>.md
 *   .trash/<timestamp>-<noteKey>/<视频目录>/<笔记>.blocks.json
 *   .trash/<timestamp>-<noteKey>/.history/<noteKey>/<timestamp>-<rev>.md
 *
 * 文件移动/回滚由 FileService 的排队复合 op 保证；本模块只负责回收站语义、
 * 索引同步与用户可读错误。FileService 的权限错误原样向上传递。
 */
import type { EntityTable } from 'dexie';
import type { NoteIndexRow } from '../storage/db';
import { blocksSidecarPath } from './blocksSidecar';
import {
  FileServiceError,
  type FileEntry,
  type FileService,
  type TrashCleanupResult,
} from './fileService';
import { parseNoteFile, readNoteMeta } from './frontmatter';
import { HISTORY_DIR, TRASH_DIR, historyDirectoryPath } from './history';
import { canonicalNoteKey } from './noteKey';
import { buildNoteIndexRow } from './noteIndexRow';

/** 回收站保留期：30 天 */
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface TrashDeps {
  files: FileService;
  /** Dexie metadata-only 索引（与文件化 NoteStore 共用） */
  index: EntityTable<NoteIndexRow, 'noteKey'>;
  now?: () => number;
}

/** 回收站条目（UI 展示与恢复所需的最小信息） */
export interface TrashEntry {
  entryName: string;
  noteKey: string;
  deletedAt: number;
  /** 主文件 frontmatter 里的标题；读取失败时缺省 */
  title?: string;
  /** 主文件在回收站条目里的相对路径（相对笔记目录，含 `.trash/<entry>/`） */
  filePath?: string[];
  hasBlocks: boolean;
}

export interface TrashCleanupOutcome extends TrashCleanupResult {
  /** 权限/目录不可用等文件错误导致本次跳过（下次触发重试） */
  skipped: boolean;
}

function mainFileOf(files: readonly FileEntry[]): FileEntry | undefined {
  return files
    .filter(
      (file) =>
        file.kind === 'file' &&
        file.path.length > 2 &&
        file.path[0] === TRASH_DIR &&
        file.path[2] !== HISTORY_DIR &&
        file.path[file.path.length - 1]!.endsWith('.md'),
    )
    .sort((a, b) => a.path.join('/').localeCompare(b.path.join('/')))[0];
}

/** 主文件是否有对应的 sidecar（回收站内相对路径一致） */
function hasBlocksSidecar(files: readonly FileEntry[], mainPath: readonly string[]): boolean {
  const expected = blocksSidecarPath(mainPath.slice(2)).join('/');
  return files.some(
    (file) => file.kind === 'file' && file.path.slice(2).join('/') === expected,
  );
}

/**
 * 删除笔记：整组移入回收站，再删索引。文件移动失败时索引保持不动；
 * 索引删除失败时尝试把文件恢复原位，失败则保留回收站条目并明确报告。
 */
export async function moveNoteToTrash(
  deps: TrashDeps,
  note: { noteKey: string; path: string[] },
): Promise<{ entryName?: string }> {
  const deletedAt = (deps.now ?? Date.now)();
  const result = await deps.files.trashNote({
    path: note.path,
    blocksPath: blocksSidecarPath(note.path),
    historyPath: historyDirectoryPath(note.noteKey),
    noteKey: note.noteKey,
    deletedAt,
  });

  try {
    await deps.index.delete(note.noteKey);
  } catch (error) {
    if (result.entryName) {
      try {
        await deps.files.restoreTrashEntry(result.entryName);
      } catch {
        throw new FileServiceError(
          'io',
          `索引删除失败，笔记已移入回收站 ${result.entryName}，可从回收站恢复（${error instanceof Error ? error.message : String(error)}）`,
        );
      }
    }
    throw error;
  }

  return result.entryName ? { entryName: result.entryName } : {};
}

/** 列出回收站条目；按删除时间倒序。权限不可用时抛 FileServiceError。 */
export async function listTrashNotes(deps: TrashDeps): Promise<TrashEntry[]> {
  const dirs = await deps.files.listTrash();
  return Promise.all(
    dirs.map(async (dir) => {
      const main = mainFileOf(dir.files);
      let title: string | undefined;
      if (main) {
        try {
          const doc = parseNoteFile(await deps.files.readText(main.path));
          title = doc ? readNoteMeta(doc)?.title : undefined;
        } catch {
          // 单个条目的标题读不到（权限/外部移动）不影响列出其他条目
          title = undefined;
        }
      }
      return {
        entryName: dir.entryName,
        noteKey: canonicalNoteKey(dir.noteKey),
        deletedAt: dir.deletedAt,
        ...(title !== undefined && title !== '' ? { title } : {}),
        hasBlocks: main ? hasBlocksSidecar(dir.files, main.path) : false,
        ...(main ? { filePath: main.path } : {}),
      };
    }),
  );
}

/**
 * 恢复整组文件并重建索引。目标位置已有文件/索引里已有同一 noteKey 时失败且
 * 不改动任何文件；索引重建失败时把文件重新放回回收站，避免出现无索引的孤儿文件。
 */
export async function restoreTrashNote(
  deps: TrashDeps,
  entryName: string,
): Promise<NoteIndexRow> {
  const dirs = await deps.files.listTrash();
  const dir = dirs.find((entry) => entry.entryName === entryName);
  if (!dir) throw new FileServiceError('not-found', `回收站条目不存在：${entryName}`);

  const main = mainFileOf(dir.files);
  if (!main) {
    throw new FileServiceError('io', `回收站条目缺少主笔记文件，无法恢复：${entryName}`);
  }

  const doc = parseNoteFile(await deps.files.readText(main.path));
  const meta = doc ? readNoteMeta(doc) : undefined;
  if (!doc || !meta) {
    throw new FileServiceError(
      'io',
      `回收站笔记缺少 BiliNote frontmatter（noteKey/bvid/cid），无法恢复：${entryName}`,
    );
  }
  // 旧回收站条目里的 frontmatter 可能带风格后缀：恢复时按新身份写索引
  const noteKey = canonicalNoteKey(meta.noteKey);
  if (await deps.index.get(noteKey)) {
    throw new FileServiceError(
      'already-exists',
      `索引里已存在笔记 ${noteKey}，请先处理现有笔记再恢复`,
    );
  }

  const path = main.path.slice(2);
  const restored = await deps.files.restoreTrashEntry(entryName);
  const row = buildNoteIndexRow(
    { ...meta, noteKey },
    path,
    hasBlocksSidecar(restored.restored, main.path),
    (deps.now ?? Date.now)(),
  );

  try {
    await deps.index.put(row);
  } catch (error) {
    try {
      await deps.files.trashNote({
        path,
        blocksPath: blocksSidecarPath(path),
        historyPath: historyDirectoryPath(noteKey),
        noteKey,
        deletedAt: (deps.now ?? Date.now)(),
      });
    } catch {
      throw new FileServiceError(
        'io',
        `笔记已恢复到 ${path.join('/')}，但索引重建失败且未能放回回收站，请重新扫描目录（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
    throw error;
  }

  return row;
}

/** 永久删除单个回收站条目；条目已不存在时视为成功 */
export async function purgeTrashNote(deps: TrashDeps, entryName: string): Promise<void> {
  await deps.files.purgeTrashEntry(entryName);
}

/**
 * 30 天清理：删除 `deletedAt < now - retention` 的条目。
 * 目录/权限不可用（FileServiceError）时静默跳过，返回 skipped=true，下次重试。
 */
export async function cleanupTrashNotes(
  deps: TrashDeps,
  options: { now?: number; retentionMs?: number } = {},
): Promise<TrashCleanupOutcome> {
  const now = options.now ?? (deps.now ?? Date.now)();
  const retentionMs = options.retentionMs ?? TRASH_RETENTION_MS;
  try {
    const result = await deps.files.cleanupTrash({ before: now - retentionMs });
    return { ...result, skipped: false };
  } catch (error) {
    if (error instanceof FileServiceError) {
      return { removed: [], failed: [], skipped: true };
    }
    throw error;
  }
}
