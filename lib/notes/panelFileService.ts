/**
 * 面板侧 FileService 适配器：面板不直接碰 FSA，所有文件请求经 background 转给
 * offscreen 单写队列（`requestFileFromPanel`）。写仍只有 offscreen 一个 writer。
 */
import { requestFileFromPanel } from './fileClient';
import type { FilePath, FileService, SaveNoteFileInput, SaveNoteFileResult } from './fileService';
import type { FileEntry } from './fileService';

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

    async whenIdle(): Promise<void> {
      // 队列在 offscreen 进程内；面板侧没有可等待的本地队列
    },
  };
}
