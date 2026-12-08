/**
 * background 侧 FileService：所有文件请求经 fileClient 转给 offscreen 单写队列。
 * 与面板侧 panelFileService 相同的协议，只是由 background 直接发给 offscreen。
 */
import { sendFileRequest } from './fileClient';
import type {
  FileEntry,
  FilePath,
  FileService,
  SaveNoteFileInput,
  SaveNoteFileResult,
} from './fileService';
import type { FileServiceRequest } from './fileProtocol';

type SendFileRequest = <T>(request: FileServiceRequest) => Promise<T>;

export function createBackgroundFileService(
  send: SendFileRequest = sendFileRequest,
): FileService {
  return {
    readText(path: FilePath): Promise<string> {
      return send<string>({ op: 'readText', path });
    },

    async writeText(path: FilePath, content: string): Promise<void> {
      await send<null>({ op: 'writeText', path, content });
    },

    saveNoteFile(path: FilePath, input: SaveNoteFileInput): Promise<SaveNoteFileResult> {
      return send<SaveNoteFileResult>({ op: 'saveNoteFile', path, ...input });
    },

    listDirectory(path: FilePath = '', options: { depth?: number } = {}): Promise<FileEntry[]> {
      return send<FileEntry[]>({
        op: 'list',
        path,
        ...(options.depth !== undefined ? { depth: options.depth } : {}),
      });
    },

    async remove(path: FilePath, options: { recursive?: boolean } = {}): Promise<void> {
      await send<null>({
        op: 'remove',
        path,
        ...(options.recursive !== undefined ? { recursive: options.recursive } : {}),
      });
    },

    async whenIdle(): Promise<void> {
      // 队列在 offscreen 进程内；background 侧没有可等待的本地队列
    },
  };
}
