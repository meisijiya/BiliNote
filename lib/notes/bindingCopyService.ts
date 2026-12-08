/**
 * 更换绑定目录的 offscreen 入口：在唯一写入者进程里完成「复制 → 校验 → 切换」。
 *
 * - 源目录取正式绑定的 `BiliNote/`；新目录取候选行（设置页刚选择、尚未提交）；
 * - 两侧都必须是已授权状态，未授权直接失败，不触碰目录；
 * - 只有 `changeBindingDirectory` 判定校验通过后才 `commit`：保存新绑定并清除候选；
 * - 旧目录全程只读；失败保留候选与旧绑定，设置页可重试；
 * - 复制进度通过注入的 `broadcast` 广播给设置页，不阻塞 UI。
 */
import type { BindingDirRow } from '../storage/db';
import { db } from '../storage/db';
import {
  NOTES_DIR_NAME,
  clearBindingCandidate,
  ensureNotesDirectory,
  loadBindingCandidate,
  loadBindingDir,
  resolveBindingState,
  saveBindingDir,
  type BindingDirectoryHandle,
  type BindingStatus,
} from './bindingDir';
import {
  changeBindingDirectory,
  type ChangeBindingInput,
  type ChangeBindingReport,
  type CopyProgress,
  type ReindexAfterCopy,
} from './bindingCopy';
import {
  FileServiceError,
  createFileService,
  type NotesDirectoryHandle,
} from './fileService';
import { rebuildNoteIndex, scanNotesDirectory } from './scan';

export interface BindingCopyHandlerDeps {
  loadSource?: () => Promise<BindingDirRow | null>;
  loadTarget?: () => Promise<BindingDirRow | null>;
  /** 提交新绑定（默认写入 `bindingDir` 正式行） */
  commitBinding?: (handle: unknown) => Promise<unknown>;
  /** 提交成功后清除候选行 */
  clearTarget?: () => Promise<void>;
  /** 复制/校验进度（设置页订阅） */
  broadcast?: (progress: CopyProgress) => void;
  /** 索引重建接入点（#13 的扫描实现） */
  reindex?: ReindexAfterCopy;
  /** 测试注入：替换整个复制驱动 */
  copy?: (input: ChangeBindingInput) => Promise<ChangeBindingReport>;
}

function stateError(status: BindingStatus, subject: string): FileServiceError {
  const name = status.directoryName ? `「${status.directoryName}」` : subject;
  switch (status.state) {
    case 'needs-permission':
      return new FileServiceError(
        'needs-permission',
        `${name}的读写权限已失效，无法更换绑定目录。请先重新授权。`,
      );
    case 'denied':
      return new FileServiceError(
        'denied',
        `你已拒绝${name}的读写权限，无法更换绑定目录。请先重新授权。`,
      );
    case 'unavailable':
      return new FileServiceError(
        'unavailable',
        `${name}不可用（可能已被移动或删除），无法更换绑定目录。`,
      );
    case 'unconfigured':
      return new FileServiceError('unconfigured', `尚未绑定${subject}，无法更换绑定目录。`);
    case 'granted':
      return new FileServiceError('io', `${name}状态异常，无法更换绑定目录。`);
  }
}

/** 读取源目录里已有的 `BiliNote/`；不存在时按空树处理，绝不创建 */
async function existingNotesDirectory(
  root: BindingDirectoryHandle,
): Promise<BindingDirectoryHandle | null> {
  try {
    return await root.getDirectoryHandle(NOTES_DIR_NAME);
  } catch (error) {
    if (error instanceof Error && error.name === 'NotFoundError') return null;
    throw error;
  }
}

/**
 * 切换后的索引重建：以新目录的文件为真相扫描，按 frontmatter 的 `noteKey`
 * 重建 `noteIndex`（扫描不到的旧行一并删除）。
 * 直接为本次目标目录构造文件服务，避免在 offscreen 内再发一次跨进程文件请求。
 */
export const reindexAfterCopy: ReindexAfterCopy = async (notesDir) => {
  const files = createFileService({ getDirectory: async () => notesDir });
  const scan = await scanNotesDirectory({ files });
  await rebuildNoteIndex(db.noteIndex, scan);
};

/**
 * 创建 offscreen 的更换绑定目录处理器。
 * 真实环境不传 deps；测试注入内存行、复制驱动与进度接收器。
 */
export function createBindingCopyHandler(
  deps: BindingCopyHandlerDeps = {},
): () => Promise<ChangeBindingReport> {
  return async (): Promise<ChangeBindingReport> => {
    const sourceRow = await (deps.loadSource ?? loadBindingDir)();
    if (!sourceRow) {
      throw new FileServiceError('unconfigured', '尚未绑定笔记目录，无法更换绑定目录。');
    }
    const targetRow = await (deps.loadTarget ?? loadBindingCandidate)();
    if (!targetRow) {
      throw new FileServiceError(
        'invalid-request',
        '还没有选择新目录。请先在设置页选择要切换到的文件夹。',
      );
    }

    const sourceRoot = sourceRow.handle as unknown as BindingDirectoryHandle;
    const targetRoot = targetRow.handle as unknown as BindingDirectoryHandle;

    const sameEntry =
      typeof sourceRoot.isSameEntry === 'function' &&
      (await sourceRoot.isSameEntry(targetRoot));
    if (sameEntry) {
      throw new FileServiceError(
        'invalid-request',
        '新目录与当前绑定目录相同，无需更换。',
      );
    }

    const sourceStatus = await resolveBindingState(sourceRoot);
    if (sourceStatus.state !== 'granted') {
      throw stateError(sourceStatus, '当前绑定目录');
    }
    const targetStatus = await resolveBindingState(targetRoot);
    if (targetStatus.state !== 'granted') {
      throw stateError(targetStatus, '新目录');
    }

    const sourceNotes = await existingNotesDirectory(sourceRoot);
    const targetNotes = await ensureNotesDirectory(targetRoot);

    const copy = deps.copy ?? changeBindingDirectory;
    return copy({
      source: sourceNotes as unknown as NotesDirectoryHandle | null,
      target: targetNotes as unknown as NotesDirectoryHandle,
      commit: async () => {
        await (deps.commitBinding ?? saveBindingDir)(
          targetRoot as unknown as FileSystemDirectoryHandle,
        );
        await (deps.clearTarget ?? clearBindingCandidate)();
      },
      reindexAfterCopy: deps.reindex ?? reindexAfterCopy,
      ...(deps.broadcast ? { onProgress: deps.broadcast } : {}),
    });
  };
}
