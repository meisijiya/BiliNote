/**
 * 单写文件服务：所有笔记文件写入的唯一入口。
 *
 * - 写入/删除经同一个串行队列（FIFO，一次一个 op），不交错、不产生半写文件；
 * - 读取与列目录直连目录句柄，不进队列；
 * - 目录句柄由注入的 provider 提供（真实环境来自 Dexie `bindingDir` 表），
 *   权限/目录不可用时 provider 抛 FileServiceError，写入失败关闭；
 * - 所有路径都相对笔记目录（绑定目录下的 BiliNote/），不接受绝对路径或 `..`。
 *
 * 该模块不依赖真实 offscreen / FSA：fake 目录句柄即可测试。
 */

export type FileServiceErrorCode =
  | 'unconfigured'
  | 'needs-permission'
  | 'denied'
  | 'unavailable'
  | 'not-found'
  | 'invalid-path'
  | 'unsupported'
  | 'invalid-request'
  | 'io'
  | 'offscreen-unavailable';

/** 带用户可读信息的文件服务错误；code 供调用方分支处理 */
export class FileServiceError extends Error {
  readonly code: FileServiceErrorCode;

  constructor(code: FileServiceErrorCode, message: string) {
    super(message);
    this.name = 'FileServiceError';
    this.code = code;
  }
}

/** 相对笔记目录的路径：字符串用 `/` 分隔，或已拆好的路径段 */
export type FilePath = string | readonly string[];

/**
 * 校验并拆分路径。拒绝空段、`.`、`..`、反斜杠、NUL 与绝对路径，
 * 保证文件服务永远无法逃出笔记目录。
 */
export function normalizeFilePath(
  path: FilePath,
  options: { allowRoot?: boolean } = {},
): string[] {
  const segments = typeof path === 'string' ? (path === '' ? [] : path.split('/')) : [...path];
  if (typeof path === 'string' && path.includes('\\')) {
    throw new FileServiceError('invalid-path', `路径非法：${path}（不允许反斜杠）`);
  }
  for (const segment of segments) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\') ||
      segment.includes('\0')
    ) {
      throw new FileServiceError('invalid-path', `路径非法：${String(path)}`);
    }
  }
  if (segments.length === 0 && !options.allowRoot) {
    throw new FileServiceError('invalid-path', '路径不能为空');
  }
  return segments;
}

function pathLabel(segments: readonly string[]): string {
  return segments.join('/') || '/';
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

/** 把 FSA 异常翻译成带可读信息的 FileServiceError */
function mapFsError(
  error: unknown,
  action: string,
  path: string,
): FileServiceError {
  if (error instanceof FileServiceError) return error;
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotFoundError') {
    return new FileServiceError('not-found', `${action}失败：${path} 不存在`);
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new FileServiceError(
      'unavailable',
      `${action}失败：没有笔记目录的读写权限，请重新授权目录`,
    );
  }
  return new FileServiceError('io', `${action}失败：${errorText(error)}`);
}

/** 文件读写所需的最小 FSA 表面（真实 FileSystemHandle 结构兼容） */
export interface FileDataLike {
  text(): Promise<string>;
}

export interface FileWritableLike {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface FileHandleLike {
  readonly name: string;
  readonly kind?: 'file';
  getFile(): Promise<FileDataLike>;
  createWritable(): Promise<FileWritableLike>;
}

export interface DirectoryHandleLike {
  readonly name: string;
  readonly kind?: 'directory';
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<DirectoryHandleLike>;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<FileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values?(): AsyncIterableIterator<DirectoryHandleLike | FileHandleLike>;
}

export type NotesDirectoryHandle = DirectoryHandleLike;

/** 笔记目录提供者：真实实现读取 Dexie 绑定目录并校验权限，测试注入 fake */
export interface NotesDirectoryProvider {
  getDirectory(): Promise<NotesDirectoryHandle>;
}

export interface FileEntry {
  /** 相对笔记目录的路径段，例如 ['课程', 'note.md'] */
  path: string[];
  kind: 'file' | 'directory';
}

export interface SerialQueue {
  run<T>(task: () => Promise<T>): Promise<T>;
  whenIdle(): Promise<void>;
}

/** 单写队列：一个 Promise 链，任务按调用顺序执行；失败不阻断后续任务 */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;

  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      pending += 1;
      const start = () => task();
      const result = tail.then(start, start);
      tail = result
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          pending -= 1;
        });
      return result;
    },
    async whenIdle(): Promise<void> {
      while (pending > 0) await tail;
    },
  };
}

export interface FileService {
  readText(path: FilePath): Promise<string>;
  writeText(path: FilePath, content: string): Promise<void>;
  listDirectory(path?: FilePath, options?: { depth?: number }): Promise<FileEntry[]>;
  remove(path: FilePath, options?: { recursive?: boolean }): Promise<void>;
  whenIdle(): Promise<void>;
}

async function resolveParent(
  root: NotesDirectoryHandle,
  segments: readonly string[],
  create: boolean,
): Promise<{ directory: NotesDirectoryHandle; name: string }> {
  let directory = root;
  for (const segment of segments.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(
      segment,
      create ? { create: true } : undefined,
    );
  }
  return { directory, name: segments[segments.length - 1] };
}

async function collectEntries(
  directory: NotesDirectoryHandle,
  basePath: string[],
  depth: number,
  entries: FileEntry[],
): Promise<void> {
  if (!directory.values) {
    throw new FileServiceError('unsupported', '当前目录句柄不支持遍历，无法列出笔记文件');
  }
  for await (const child of directory.values()) {
    const childPath = [...basePath, child.name];
    if (child.kind === 'directory') {
      entries.push({ path: childPath, kind: 'directory' });
      if (depth > 1) await collectEntries(child, childPath, depth - 1, entries);
    } else {
      entries.push({ path: childPath, kind: 'file' });
    }
  }
}

/**
 * 创建文件服务。`provider` 每次操作都会重新解析目录与权限：
 * 权限在队列等待期间被收回时，排队中的写也会失败而不是写入缓存。
 */
export function createFileService(provider: NotesDirectoryProvider): FileService {
  const queue = createSerialQueue();

  return {
    async readText(path: FilePath): Promise<string> {
      const segments = normalizeFilePath(path);
      const label = pathLabel(segments);
      const root = await provider.getDirectory();
      try {
        const { directory, name } = await resolveParent(root, segments, false);
        const file = await directory.getFileHandle(name);
        const data = await file.getFile();
        return await data.text();
      } catch (error) {
        throw mapFsError(error, '读取笔记文件', label);
      }
    },

    async writeText(path: FilePath, content: string): Promise<void> {
      const segments = normalizeFilePath(path);
      const label = pathLabel(segments);
      await queue.run(async () => {
        const root = await provider.getDirectory();
        try {
          const { directory, name } = await resolveParent(root, segments, true);
          const file = await directory.getFileHandle(name, { create: true });
          const writable = await file.createWritable();
          try {
            await writable.write(content);
            await writable.close();
          } catch (error) {
            // close 未成功 = 未提交；abort 丢弃写入流，旧文件保持完整
            try {
              await writable.abort?.();
            } catch {
              // 写入流可能已关闭，abort 失败不影响「未提交」的事实
            }
            throw new FileServiceError(
              'io',
              `写入笔记文件失败，改动未提交：${label}（${errorText(error)}）`,
            );
          }
        } catch (error) {
          throw mapFsError(error, '写入笔记文件', label);
        }
      });
    },

    async listDirectory(
      path: FilePath = '',
      options: { depth?: number } = {},
    ): Promise<FileEntry[]> {
      const segments = normalizeFilePath(path, { allowRoot: true });
      const depth = options.depth ?? 1;
      if (depth !== Infinity && (!Number.isInteger(depth) || depth < 0)) {
        throw new FileServiceError('invalid-path', `列目录深度非法：${String(depth)}`);
      }
      if (depth === 0) return [];
      const label = pathLabel(segments);
      const root = await provider.getDirectory();
      try {
        let directory = root;
        for (const segment of segments) {
          directory = await directory.getDirectoryHandle(segment);
        }
        const entries: FileEntry[] = [];
        await collectEntries(directory, segments, depth, entries);
        return entries.sort((a, b) =>
          a.path.join('/').localeCompare(b.path.join('/')),
        );
      } catch (error) {
        throw mapFsError(error, '读取笔记目录', label);
      }
    },

    async remove(path: FilePath, options: { recursive?: boolean } = {}): Promise<void> {
      const segments = normalizeFilePath(path);
      const label = pathLabel(segments);
      await queue.run(async () => {
        const root = await provider.getDirectory();
        try {
          const { directory, name } = await resolveParent(root, segments, false);
          await directory.removeEntry(name, { recursive: options.recursive ?? false });
        } catch (error) {
          throw mapFsError(error, '删除笔记文件', label);
        }
      });
    },

    whenIdle(): Promise<void> {
      return queue.whenIdle();
    },
  };
}
