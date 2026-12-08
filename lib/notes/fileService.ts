/**
 * 单写文件服务：所有笔记文件写入的唯一入口。
 *
 * - 写入/删除经同一个串行队列（FIFO，一次一个 op），不交错、不产生半写文件；
 * - 读取与列目录直连目录句柄，不进队列；
 * - `saveNoteFile` 是复合队列 op：一次排队完成「读当前文件 → 校验 rev+contentHash
 *   → 把被替换的旧版本写入 `.history/` → 合并 frontmatter → 写 blocks sidecar
 *   → 写主文件」，避免 readText+writeText 拼接出的交错窗口（另一个写者可在两步之间提交）；
 * - 历史快照与正文提交在同一个 op 内：历史**先**写，历史写失败则整个保存失败、
 *   正文文件保持原样（不会出现「正文已提交但历史静默丢失」）；历史清理（保留最近
 *   10 版）是尽力而为，清理失败不会让已成功的保存失败；
 * - 目录句柄由注入的 provider 提供（真实环境来自 Dexie `bindingDir` 表），
 *   权限/目录不可用时 provider 抛 FileServiceError，写入失败关闭；
 * - 所有路径都相对笔记目录（绑定目录下的 BiliNote/），不接受绝对路径或 `..`。
 *
 * 该模块不依赖真实 offscreen / FSA：fake 目录句柄即可测试。
 */
import type { VisualBlock } from '../summarize/types';
import {
  blocksSidecarPath,
  parseBlocksSidecar,
  serializeBlocksSidecar,
} from './blocksSidecar';
import { computeContentHash } from './contentHash';
import {
  historyBlocksName,
  historyDirectoryPath,
  historySnapshotPaths,
  planHistoryPrune,
} from './history';
import {
  createNoteFile,
  parseNoteFile,
  readNoteMeta,
  serializeNoteFile,
  updateNoteMeta,
  type NoteFrontmatterMeta,
} from './frontmatter';

export type FileServiceErrorCode =
  | 'unconfigured'
  | 'needs-permission'
  | 'denied'
  | 'unavailable'
  | 'not-found'
  | 'invalid-path'
  | 'unsupported'
  | 'invalid-request'
  | 'conflict'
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

/**
 * 保存冲突：文件在手写者读取之后被改过（rev 或 contentHash 不匹配）。
 * 携带磁盘上的最新正文，调用方可原样展示「重新加载 / 用我的版本覆盖」。
 */
export class FileConflictError extends FileServiceError {
  readonly latest?: string;
  readonly latestRev?: number;
  readonly latestContentHash?: string;

  constructor(
    message: string,
    details: { latest?: string; rev?: number; contentHash?: string } = {},
  ) {
    super('conflict', message);
    this.name = 'FileConflictError';
    this.latest = details.latest;
    this.latestRev = details.rev;
    this.latestContentHash = details.contentHash;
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
function mapFsError(error: unknown, action: string, path: string): FileServiceError {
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

/** saveNoteFile 的入参：客户端只提交内容与元数据，版本合并/校验在队列内完成 */
export interface SaveNoteFileInput {
  /** 新正文（不含 frontmatter）；缺省保留文件里的正文 */
  content?: string;
  /** 要写入的插件键；未提供的键保留文件现值 */
  meta: Partial<NoteFrontmatterMeta>;
  /** undefined = 不改 sidecar；[] = 删除 sidecar；否则整体写入 */
  blocks?: VisualBlock[];
  /** 期望的当前 rev；0 表示期望文件不存在（创建） */
  expectedRev?: number;
  /** 期望的当前 contentHash（与 rev 一起构成完整 CAS） */
  expectedContentHash?: string;
  /** 冲突时用我的版本覆盖：被替换的旧文件先写入 `.history/`，再提交新内容 */
  force?: boolean;
}

export interface SaveNoteFileResult {
  created: boolean;
  meta: NoteFrontmatterMeta;
}

export interface FileService {
  readText(path: FilePath): Promise<string>;
  writeText(path: FilePath, content: string): Promise<void>;
  /**
   * 复合 CAS 保存：读当前文件 → 校验 rev+contentHash → 合并 frontmatter →
   * 写 sidecar → 写主文件。返回写入后的完整元数据（含新 rev/contentHash）。
   */
  saveNoteFile(path: FilePath, input: SaveNoteFileInput): Promise<SaveNoteFileResult>;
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
  return { directory, name: segments[segments.length - 1]! };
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

async function readTextAt(
  root: NotesDirectoryHandle,
  segments: readonly string[],
): Promise<string> {
  const { directory, name } = await resolveParent(root, segments, false);
  const file = await directory.getFileHandle(name);
  const data = await file.getFile();
  return data.text();
}

/** 读取笔记文件；不存在时返回 undefined（用于创建/CAS 判断） */
async function readOptionalTextAt(
  root: NotesDirectoryHandle,
  segments: readonly string[],
): Promise<string | undefined> {
  try {
    return await readTextAt(root, segments);
  } catch (error) {
    if (error instanceof FileServiceError) throw error;
    if (error instanceof Error && error.name === 'NotFoundError') return undefined;
    throw mapFsError(error, '读取笔记文件', pathLabel(segments));
  }
}

async function writeTextAt(
  root: NotesDirectoryHandle,
  segments: readonly string[],
  content: string,
): Promise<void> {
  const label = pathLabel(segments);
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
}

async function removeAt(
  root: NotesDirectoryHandle,
  segments: readonly string[],
  recursive: boolean,
): Promise<void> {
  const { directory, name } = await resolveParent(root, segments, false);
  await directory.removeEntry(name, { recursive });
}

/** 解析 sidecar 正文；无法解析时报错（避免静默丢块） */
function parseBlocksText(text: string, label: string): VisualBlock[] {
  const blocks = parseBlocksSidecar(text);
  if (blocks === undefined) {
    throw new FileServiceError('io', `可视化块 sidecar 无法解析：${label}`);
  }
  return blocks;
}

/** 主文件与 sidecar 的内容是否等价（空数组与缺失等价） */
function blocksChanged(
  before: VisualBlock[] | undefined,
  after: readonly VisualBlock[] | undefined,
): boolean {
  const beforeJson = before && before.length > 0 ? JSON.stringify(before) : 'null';
  const afterJson = after && after.length > 0 ? JSON.stringify(after) : 'null';
  return beforeJson !== afterJson;
}

/** 列出目录的直接子项文件名（历史清理用；不支持遍历时报错） */
async function listChildNames(
  root: NotesDirectoryHandle,
  segments: readonly string[],
): Promise<string[]> {
  let directory = root;
  for (const segment of segments) {
    directory = await directory.getDirectoryHandle(segment);
  }
  if (!directory.values) {
    throw new FileServiceError('unsupported', '当前目录句柄不支持遍历，无法清理笔记历史版本');
  }
  const names: string[] = [];
  for await (const child of directory.values()) {
    if (child.kind !== 'directory') names.push(child.name);
  }
  return names;
}

/**
 * 保留策略（尽力而为）：删掉超出最近 10 版的旧快照及其 sidecar。
 * 清理失败只意味着多留几版历史，不影响本次保存已经成立的事实。
 */
async function pruneHistory(root: NotesDirectoryHandle, noteKey: string): Promise<void> {
  const dirPath = historyDirectoryPath(noteKey);
  try {
    const names = await listChildNames(root, dirPath);
    for (const name of planHistoryPrune(names)) {
      await removeAt(root, [...dirPath, name], false).catch(() => {});
      await removeAt(root, [...dirPath, historyBlocksName(name)], false).catch(() => {});
    }
  } catch {
    // 尽力而为：目录不可遍历 / 读取失败都不阻断保存
  }
}

/**
 * 把即将被替换的旧版本原文写入 `.history/`，再清理超出保留数的旧快照。
 *
 * 失败语义：快照写失败直接抛 FileServiceError，调用方在提交新正文**之前**中止，
 * 因此正文文件仍是旧版本——不会出现「正文写成功但历史静默丢失」，
 * 也不需要回滚已提交的正文。
 */
async function archiveReplacedVersion(
  root: NotesDirectoryHandle,
  meta: NoteFrontmatterMeta,
  text: string,
  blocksText: string | undefined,
): Promise<void> {
  const snapshot = historySnapshotPaths(
    meta.noteKey,
    meta.updatedAt > 0 ? meta.updatedAt : Date.now(),
    meta.rev,
  );
  try {
    // 旧版本原文整体保存（含旧 frontmatter 的 rev/contentHash）
    await writeTextAt(root, snapshot.path, text);
    if (blocksText !== undefined) {
      await writeTextAt(root, snapshot.blocksPath, blocksText);
    }
  } catch (error) {
    throw new FileServiceError(
      'io',
      `写入笔记版本历史失败，本次保存已取消（正文未改动）：${pathLabel(snapshot.path)}（${errorText(error)}）`,
    );
  }
  await pruneHistory(root, meta.noteKey);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && error.name === 'NotFoundError';
}

/** 合并 frontmatter：客户端未提供的插件键保留文件现值；rev 由服务端推进 */
function mergeMeta(
  current: NoteFrontmatterMeta | undefined,
  patch: Partial<NoteFrontmatterMeta>,
  updatedAt: number,
  rev: number,
): NoteFrontmatterMeta {
  const noteKey = patch.noteKey ?? current?.noteKey;
  if (!noteKey) {
    throw new FileServiceError('invalid-request', '保存笔记缺少 noteKey');
  }
  const createdAt = patch.createdAt ?? current?.createdAt ?? updatedAt;
  const style = patch.style ?? current?.style ?? 'standard';
  const merged: NoteFrontmatterMeta = {
    noteKey,
    bvid: patch.bvid ?? current?.bvid ?? '',
    cid: patch.cid ?? current?.cid ?? 0,
    style,
    title: patch.title ?? current?.title ?? '',
    template: patch.template ?? current?.template ?? 'blank',
    source: patch.source ?? current?.source ?? 'manual',
    createdAt,
    updatedAt,
    rev,
    contentHash: '',
  };
  // 可选键：patch 显式提供则覆盖（undefined 表示清空），否则保留现值
  const partTitle = 'partTitle' in patch ? patch.partTitle : current?.partTitle;
  if (partTitle !== undefined) merged.partTitle = partTitle;
  const owner = 'owner' in patch ? patch.owner : current?.owner;
  if (owner !== undefined) merged.owner = owner;
  const cover = 'cover' in patch ? patch.cover : current?.cover;
  if (cover !== undefined) merged.cover = cover;
  const duration = 'duration' in patch ? patch.duration : current?.duration;
  if (duration !== undefined) merged.duration = duration;
  return merged;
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
        return await readTextAt(root, segments);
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
          await writeTextAt(root, segments, content);
        } catch (error) {
          throw mapFsError(error, '写入笔记文件', label);
        }
      });
    },

    async saveNoteFile(path: FilePath, input: SaveNoteFileInput): Promise<SaveNoteFileResult> {
      const segments = normalizeFilePath(path);
      const label = pathLabel(segments);
      return queue.run(async () => {
        const root = await provider.getDirectory();
        try {
          const blocksSegments = blocksSidecarPath(segments);
          const currentText = await readOptionalTextAt(root, segments);
          const created = currentText === undefined;

          const currentDoc = currentText === undefined ? undefined : parseNoteFile(currentText);
          if (currentText !== undefined && !currentDoc) {
            throw new FileServiceError(
              'invalid-request',
              `目标文件不是带 frontmatter 的笔记文件，拒绝覆盖：${label}`,
            );
          }
          const currentMeta = currentDoc ? readNoteMeta(currentDoc) : undefined;
          if (currentText !== undefined && !currentMeta) {
            throw new FileServiceError(
              'invalid-request',
              `目标文件缺少 BiliNote frontmatter（noteKey/bvid/cid），拒绝覆盖：${label}`,
            );
          }

          const revMismatch =
            input.expectedRev !== undefined &&
            (created ? input.expectedRev !== 0 : currentMeta?.rev !== input.expectedRev);

          // 文件完整性：frontmatter 的 contentHash 必须与正文/blocks 重新计算的结果一致。
          // 外部编辑器改了正文但没更新 hash 时，这里能发现「看似 rev 未变」的冲突。
          // sidecar 原文保留给历史快照（写新内容前整体存档）。
          const currentBlocksText = currentDoc
            ? await readOptionalTextAt(root, blocksSegments)
            : undefined;
          const currentBlocks =
            currentBlocksText === undefined
              ? undefined
              : parseBlocksText(currentBlocksText, pathLabel(blocksSegments));
          const currentHash =
            currentMeta && currentDoc
              ? computeContentHash({
                  meta: currentMeta,
                  body: currentDoc.body,
                  blocks: currentBlocks,
                })
              : undefined;
          const tampered = currentHash !== undefined && currentHash !== currentMeta?.contentHash;

          const hashMismatch =
            input.expectedContentHash !== undefined &&
            (created || currentHash !== input.expectedContentHash);

          if ((revMismatch || hashMismatch || tampered) && !input.force) {
            throw new FileConflictError(
              `笔记文件已被其他写入修改，请重新加载后重试：${label}`,
              {
                latest: currentText,
                rev: currentMeta?.rev,
                contentHash: currentMeta?.contentHash,
              },
            );
          }

          const updatedAt = input.meta.updatedAt ?? Date.now();
          const rev = created ? 1 : (currentMeta?.rev ?? 0) + 1;
          const meta = mergeMeta(currentMeta, input.meta, updatedAt, rev);
          const body = input.content ?? currentDoc?.body ?? '';
          const blocks =
            input.blocks !== undefined
              ? input.blocks.length > 0
                ? input.blocks
                : undefined
              : currentBlocks;
          meta.contentHash = computeContentHash({ meta, body, blocks });

          const doc = currentDoc
            ? updateNoteMeta({ entries: currentDoc.entries, body }, meta)
            : createNoteFile(meta, body);

          // 正文或 blocks 变化时，被替换的旧版本先整体进 `.history/`，再提交新内容。
          // 历史写失败 → 抛错且不提交（正文仍是旧版本），不会静默丢版本。
          if (currentDoc && currentMeta && currentText !== undefined) {
            const bodyChanged =
              input.content !== undefined && input.content !== currentDoc.body;
            const blocksDiffer =
              input.blocks !== undefined && blocksChanged(currentBlocks, input.blocks);
            if (bodyChanged || blocksDiffer) {
              await archiveReplacedVersion(root, currentMeta, currentText, currentBlocksText);
            }
          }

          // sidecar 先写、主文件最后提交：正文/版本/hash 以主文件为准。
          // 主文件写失败时 sidecar 可能已更新，但下次保存会按主文件的 hash 重新覆盖。
          if (input.blocks !== undefined) {
            if (blocks) {
              await writeTextAt(root, blocksSegments, serializeBlocksSidecar(blocks));
            } else {
              try {
                await removeAt(root, blocksSegments, false);
              } catch (error) {
                if (!isNotFound(error)) throw error;
              }
            }
          }
          await writeTextAt(root, segments, serializeNoteFile(doc));

          return { created, meta };
        } catch (error) {
          throw mapFsError(error, '保存笔记文件', label);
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
          await removeAt(root, segments, options.recursive ?? false);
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
