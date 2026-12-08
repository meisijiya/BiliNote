/**
 * 面板侧 FileService 适配器：面板不直接碰 FSA，所有文件请求经 background 转给
 * offscreen 单写队列（`requestFileFromPanel`）。写仍只有 offscreen 一个 writer。
 */
import { requestFileFromPanel } from './fileClient';
import type {
  FileEntry,
  FilePath,
  FileService,
  SaveNoteFileInput,
  SaveNoteFileResult,
  TrashCleanupResult,
  TrashFsEntry,
  TrashNoteInput,
  TrashNoteResult,
  TrashRestoreResult,
} from './fileService';
import type { ChangeBindingReport } from './bindingCopy';

export function createPanelFileService(): FileService {
  return {
    readText(path: FilePath): Promise<string> {
      return requestFileFromPanel<string>({ op: 'readText', path });
    },

    async writeText(path: FilePath, content: string): Promise<void> {
      await requestFileFromPanel<null>({ op: 'writeText', path, content });
    },

    saveNoteFile(path: FilePath, input: SaveNoteFileInput): Promise<SaveNoteFileResult> {
      return requestFileFromPanel<SaveNoteFileResult>({
        op: 'saveNoteFile',
        path,
        ...input,
      });
    },

    listDirectory(path: FilePath = '', options: { depth?: number } = {}): Promise<FileEntry[]> {
      return requestFileFromPanel<FileEntry[]>({
        op: 'list',
        path,
        ...(options.depth !== undefined ? { depth: options.depth } : {}),
      });
    },

    async remove(path: FilePath, options: { recursive?: boolean } = {}): Promise<void> {
      await requestFileFromPanel<null>({
        op: 'remove',
        path,
        ...(options.recursive !== undefined ? { recursive: options.recursive } : {}),
      });
    },

    trashNote(input: TrashNoteInput): Promise<TrashNoteResult> {
      return requestFileFromPanel<TrashNoteResult>({
        op: 'trashNote',
        path: input.path,
        ...(input.blocksPath !== undefined ? { blocksPath: input.blocksPath } : {}),
        ...(input.historyPath !== undefined ? { historyPath: input.historyPath } : {}),
        noteKey: input.noteKey,
        deletedAt: input.deletedAt,
      });
    },

    listTrash(): Promise<TrashFsEntry[]> {
      return requestFileFromPanel<TrashFsEntry[]>({ op: 'listTrash' });
    },

    restoreTrashEntry(entryName: string): Promise<TrashRestoreResult> {
      return requestFileFromPanel<TrashRestoreResult>({ op: 'restoreTrash', entryName });
    },

    async purgeTrashEntry(entryName: string): Promise<void> {
      await requestFileFromPanel<null>({ op: 'purgeTrash', entryName });
    },

    cleanupTrash(options: { before: number }): Promise<TrashCleanupResult> {
      return requestFileFromPanel<TrashCleanupResult>({
        op: 'cleanupTrash',
        before: options.before,
      });
    },

    changeBindingDirectory(): Promise<ChangeBindingReport> {
      return requestFileFromPanel<ChangeBindingReport>({ op: 'changeBindingDirectory' });
    },

    async whenIdle(): Promise<void> {
      // 队列在 offscreen 进程内；面板侧没有可等待的本地队列
    },
  };
}
