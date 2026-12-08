/**
 * 真实环境的笔记目录提供者：从 Dexie `bindingDir` 读取绑定目录 handle，
 * 校验权限后返回 BiliNote/ 子目录句柄。
 *
 * 权限不是 granted 时抛 FileServiceError（失败关闭），绝不回退到 Dexie 缓存正文；
 * 目录名（handle.name）用于用户可读错误信息，不展示绝对路径。
 */
import {
  ensureNotesDirectory,
  loadBindingDir,
  resolveBindingState,
  type BindingDirectoryHandle,
} from './bindingDir';
import type { BindingDirRow } from '../storage/db';
import {
  FileServiceError,
  type NotesDirectoryHandle,
  type NotesDirectoryProvider,
} from './fileService';

type BindingRowLoader = () => Promise<BindingDirRow | null>;

/**
 * 创建笔记目录提供者。`loadRow` 可注入（测试用内存行），缺省读取真实 Dexie 表。
 */
export function createNotesDirectoryProvider(
  loadRow: BindingRowLoader = loadBindingDir,
): NotesDirectoryProvider {
  return {
    async getDirectory(): Promise<NotesDirectoryHandle> {
      const row = await loadRow();
      if (!row) {
        throw new FileServiceError(
          'unconfigured',
          '尚未绑定笔记目录，无法读写笔记文件。请先在设置页选择目录。',
        );
      }

      const root = row.handle as unknown as BindingDirectoryHandle;
      const status = await resolveBindingState(root);
      const name = status.directoryName ?? row.name;

      switch (status.state) {
        case 'granted':
          break;
        case 'needs-permission':
          throw new FileServiceError(
            'needs-permission',
            `「${name}」的读写权限已失效，无法写入或读取笔记。请在设置页重新授权目录。`,
          );
        case 'denied':
          throw new FileServiceError(
            'denied',
            `你已拒绝「${name}」的读写权限，无法写入或读取笔记。请在设置页重新授权目录。`,
          );
        case 'unavailable':
          throw new FileServiceError(
            'unavailable',
            `「${name}」不可用（可能已被移动或删除），无法写入或读取笔记。请重新选择目录。`,
          );
        case 'unconfigured':
          throw new FileServiceError(
            'unconfigured',
            '尚未绑定笔记目录，无法读写笔记文件。请先在设置页选择目录。',
          );
      }

      // 已授权：BiliNote/ 由 resolveBindingState 保证存在；这里直接返回句柄
      const notesDir = await ensureNotesDirectory(root);
      return notesDir as unknown as NotesDirectoryHandle;
    },
  };
}

/** 真实环境默认提供者（offscreen 文件服务使用） */
export const notesDirectoryProvider: NotesDirectoryProvider = createNotesDirectoryProvider();
