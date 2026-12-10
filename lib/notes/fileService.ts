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
import { errorMessage as errorText } from '../errorMessage';
import type { VisualBlock } from '../summarize/types';
import {
  blocksSidecarPath,
  parseBlocksSidecar,
  serializeBlocksSidecar,
} from './blocksSidecar';
import { computeContentHash } from './contentHash';
import { TRASH_DIR } from './history';
import type { ChangeBindingReport } from './bindingCopy';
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
  | 'already-exists'
  | 'io'
  | 'offscreen-unavailable';

/** 解析回收站条目名；不是 `<数字时间戳>-<noteKey>` 形状时返回 undefined */
export function parseTrashEntryName(
  name: string,
): { deletedAt: number; noteKey: string } | undefined {
  const match = /^(\d+)-(.+)$/.exec(name);
  if (!match) return undefined;
  const deletedAt = Number(match[1]);
  if (!Number.isSafeInteger(deletedAt) || deletedAt <= 0) return undefined;
  return { deletedAt, noteKey: match[2]! };
}

/** 带用户可读信息的文件服务错误；kind 供调用方分支处理（与 AGENTS 的领域错误形状一致） */
export class FileServiceError extends Error {
  readonly kind: FileServiceErrorCode;
  /** 可直接展示给用户的文案（与 message 同步；UI 不解析内部细节） */
  readonly userMessage: string;

  constructor(kind: FileServiceErrorCode, message: string) {
    super(message);
    this.name = 'FileServiceError';
    this.kind = kind;
    this.userMessage = message;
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


/** 把 FSA 异常翻译成带可读信息的 FileServiceError */
/** Windows 上文件被其他程序（编辑器/预览器）占用时的常见错误名 */
function fileLockedHint(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (
    name === 'NoModificationAllowedError' ||
    name === 'NotReadableError' ||
    name === 'InvalidStateError'
  ) {
    return '；文件可能已在其他程序（编辑器/预览器）中打开，请关闭后重试';
  }
  return '';
}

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
  return new FileServiceError(
    'io',
    `${action}失败：${errorText(error)}${fileLockedHint(error)}`,
  );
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
  /**
   * 可选 FSA move（Chrome 实验特性）。可用时删除优先移动文件而不是拷贝+删除；
   * 不可用时（大多数运行时与 fake 目录）退回拷贝+删除。
   */
  move?(destination: DirectoryHandleLike, name?: string): Promise<void>;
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

/** 删除笔记：把主文件、可选 sidecar 与该笔记的历史目录整组移入回收站 */
export interface TrashNoteInput {
  /** 主笔记文件（必须位于笔记目录内） */
  path: FilePath;
  /** blocks sidecar；不存在时忽略 */
  blocksPath?: FilePath;
  /** 该笔记的历史目录（`.history/<noteKey>/`）；不存在时忽略 */
  historyPath?: FilePath;
  noteKey: string;
  /** 删除时间（ms），用于回收站条目名；同毫秒冲突时自动顺延 */
  deletedAt: number;
}

export interface TrashNoteResult {
  /** 生成并移动到的回收站条目名；没有可移动文件时为 undefined */
  entryName?: string;
  /** 实际移入回收站的文件相对路径 */
  movedPaths: string[][];
}

/** 回收站条目（相对笔记目录的文件清单；恢复时按相对路径原位放回） */
export interface TrashFsEntry {
  entryName: string;
  noteKey: string;
  deletedAt: number;
  files: FileEntry[];
}

export interface TrashRestoreResult {
  entryName: string;
  restored: FileEntry[];
}

export interface TrashCleanupResult {
  removed: string[];
  /** 删除失败的条目，保留待下一次清理重试 */
  failed: string[];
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
  /** 整组移入 `.trash/<timestamp>-<noteKey>/`；失败回滚，源文件不丢 */
  trashNote(input: TrashNoteInput): Promise<TrashNoteResult>;
  /** 列出回收站条目；`.trash/` 不存在时返回空数组 */
  listTrash(): Promise<TrashFsEntry[]>;
  /** 把条目内所有文件按相对路径放回原位；目标已存在时失败且不改动任何文件 */
  restoreTrashEntry(entryName: string): Promise<TrashRestoreResult>;
  /** 永久删除条目；条目已不存在时视为成功 */
  purgeTrashEntry(entryName: string): Promise<void>;
  /** 永久删除所有 `deletedAt < before` 的条目；单条失败跳过并报告 */
  cleanupTrash(options: { before: number }): Promise<TrashCleanupResult>;
  /**
   * 更换绑定目录：把当前 `BiliNote/` 树复制到候选新目录、逐文件校验通过后才切换。
   * 实现只在 offscreen（唯一 writer）注入；其他环境抛 `unsupported`。
   */
  changeBindingDirectory(): Promise<ChangeBindingReport>;
  whenIdle(): Promise<void>;
}

/** 文件服务的可选能力：真实 offscreen 注入，测试与面板适配器透传 */
export interface FileServiceExtras {
  changeBindingDirectory?: () => Promise<ChangeBindingReport>;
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
export async function readOptionalTextAt(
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

/** 写入文本并自动创建父目录；close 失败视为未提交（旧文件完整） */
export async function writeTextAt(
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
      `写入笔记文件失败，改动未提交：${label}（${errorText(error)}${fileLockedHint(error)}）`,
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
  const modelId = 'modelId' in patch ? patch.modelId : current?.modelId;
  if (modelId !== undefined) merged.modelId = modelId;
  const effort = 'reasoningEffort' in patch ? patch.reasoningEffort : current?.reasoningEffort;
  if (effort !== undefined) merged.reasoningEffort = effort;
  return merged;
}

interface TrashPlanFile {
  /** 源文件相对笔记目录的路径（也是回收站条目内的保留路径） */
  source: string[];
  handle: FileHandleLike;
}

async function optionalFileHandle(
  root: NotesDirectoryHandle,
  segments: readonly string[],
): Promise<FileHandleLike | undefined> {
  try {
    const { directory, name } = await resolveParent(root, segments, false);
    return await directory.getFileHandle(name);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function optionalDirectoryHandle(
  root: NotesDirectoryHandle,
  segments: readonly string[],
): Promise<DirectoryHandleLike | undefined> {
  try {
    let directory = root;
    for (const segment of segments) {
      directory = await directory.getDirectoryHandle(segment);
    }
    return directory;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** 收集目录下所有文件（保留相对路径），并把文件句柄一并记住供 move 判断 */
async function collectPlanFiles(
  directory: DirectoryHandleLike,
  basePath: readonly string[],
  plan: TrashPlanFile[],
): Promise<void> {
  if (!directory.values) {
    throw new FileServiceError('unsupported', '当前目录句柄不支持遍历，无法移动历史版本');
  }
  for await (const child of directory.values()) {
    const path = [...basePath, child.name];
    if (child.kind === 'directory') {
      await collectPlanFiles(child, path, plan);
    } else if ('getFile' in child) {
      plan.push({ source: path, handle: child });
    }
  }
}

async function copyFileHandle(
  handle: FileHandleLike,
  destRoot: DirectoryHandleLike,
  destSegments: readonly string[],
): Promise<void> {
  const data = await handle.getFile();
  await writeTextAt(destRoot, destSegments, await data.text());
}

/** 尝试 FSA move；句柄不支持时返回 false，由调用方退回拷贝+删除 */
async function moveFileHandle(
  handle: FileHandleLike,
  destRoot: DirectoryHandleLike,
  destSegments: readonly string[],
): Promise<boolean> {
  if (typeof handle.move !== 'function') return false;
  const { directory, name } = await resolveParent(destRoot, destSegments, true);
  await handle.move(directory, name);
  return true;
}

/** 把回收站条目里的文件按相对路径写回原位；用于失败回滚（允许覆盖） */
async function copyEntryFilesBack(
  root: NotesDirectoryHandle,
  entryRoot: NotesDirectoryHandle,
  sources: readonly string[][],
): Promise<void> {
  for (const source of sources) {
    const text = await readTextAt(entryRoot, source);
    await writeTextAt(root, source, text);
  }
}

/** 校验回收站条目名：必须是单段且符合 `<timestamp>-<noteKey>` 形状 */
function trashEntryNameOf(entryName: string): string {
  const segments = normalizeFilePath(entryName);
  if (segments.length !== 1 || !parseTrashEntryName(segments[0]!)) {
    throw new FileServiceError('invalid-path', `回收站条目名非法：${entryName}`);
  }
  return segments[0]!;
}

async function resolveTrashEntry(
  root: NotesDirectoryHandle,
  entryName: string,
  create: boolean,
): Promise<DirectoryHandleLike> {
  const trashRoot = await root.getDirectoryHandle(TRASH_DIR, create ? { create: true } : undefined);
  return trashRoot.getDirectoryHandle(entryName, create ? { create: true } : undefined);
}

/** 同毫秒删除同一笔记时顺延时间戳，保持条目名可解析 */
async function createTrashEntry(
  trashRoot: DirectoryHandleLike,
  deletedAt: number,
  noteKey: string,
): Promise<{ entryName: string; entryRoot: DirectoryHandleLike }> {
  for (let offset = 0; offset < 1000; offset += 1) {
    const entryName = `${deletedAt + offset}-${noteKey}`;
    try {
      await trashRoot.getDirectoryHandle(entryName);
      continue;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      const entryRoot = await trashRoot.getDirectoryHandle(entryName, { create: true });
      return { entryName, entryRoot };
    }
  }
  throw new FileServiceError('io', `回收站条目名冲突，无法移入：${noteKey}`);
}

/**
 * 创建文件服务。`provider` 每次操作都会重新解析目录与权限：
 * 权限在队列等待期间被收回时，排队中的写也会失败而不是写入缓存。
 */
export function createFileService(
  provider: NotesDirectoryProvider,
  extras: FileServiceExtras = {},
): FileService {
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
          // 冲突被 force 覆盖时，即使只改了 frontmatter（标题/自定义字段之外的元数据），
          // 外部版本也整体归档，避免冲突路径静默丢内容。
          // 历史写失败 → 抛错且不提交（正文仍是旧版本），不会静默丢版本。
          if (currentDoc && currentMeta && currentText !== undefined) {
            const bodyChanged =
              input.content !== undefined && input.content !== currentDoc.body;
            const blocksDiffer =
              input.blocks !== undefined && blocksChanged(currentBlocks, input.blocks);
            const overwroteExternal =
              (revMismatch || hashMismatch || tampered) && input.force === true;
            if (bodyChanged || blocksDiffer || overwroteExternal) {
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

    async trashNote(input: TrashNoteInput): Promise<TrashNoteResult> {
      const path = normalizeFilePath(input.path);
      const blocksPath = input.blocksPath ? normalizeFilePath(input.blocksPath) : undefined;
      const historyPath = input.historyPath ? normalizeFilePath(input.historyPath) : undefined;
      if (
        !input.noteKey ||
        input.noteKey === '.' ||
        input.noteKey === '..' ||
        input.noteKey.includes('/') ||
        input.noteKey.includes('\\')
      ) {
        throw new FileServiceError('invalid-request', `回收站 noteKey 非法：${input.noteKey}`);
      }
      if (!Number.isFinite(input.deletedAt) || input.deletedAt <= 0) {
        throw new FileServiceError('invalid-request', '回收站删除时间非法');
      }
      const label = pathLabel(path);

      return queue.run(async () => {
        const root = await provider.getDirectory();
        const plan: TrashPlanFile[] = [];
        try {
          const main = await optionalFileHandle(root, path);
          if (main) plan.push({ source: path, handle: main });
          if (blocksPath) {
            const blocks = await optionalFileHandle(root, blocksPath);
            if (blocks) plan.push({ source: blocksPath, handle: blocks });
          }
          if (historyPath) {
            const history = await optionalDirectoryHandle(root, historyPath);
            if (history) await collectPlanFiles(history, historyPath, plan);
          }
        } catch (error) {
          throw mapFsError(error, '移入回收站', label);
        }

        // 文件已被外部删除：没有可移动的内容，调用方只需清索引
        if (plan.length === 0) return { movedPaths: [] };

        const sources = plan.map((file) => file.source);
        let entryName: string | undefined;
        let entryRoot: DirectoryHandleLike | undefined;
        let trashRoot: DirectoryHandleLike | undefined;

        /**
         * 把已进入回收站的文件写回原位，成功才删除条目；
         * 回滚不完整时保留条目并明确报告，绝不静默丢文件。
         */
        const rollbackAndThrow = async (
          error: unknown,
          restoreSources: readonly string[][],
        ): Promise<never> => {
          let complete = true;
          if (entryRoot && restoreSources.length > 0) {
            try {
              await copyEntryFilesBack(root, entryRoot, restoreSources);
            } catch {
              complete = false;
            }
          }
          if (complete && trashRoot && entryName) {
            try {
              await trashRoot.removeEntry(entryName, { recursive: true });
            } catch {
              complete = false;
            }
          }
          if (complete) throw mapFsError(error, '移入回收站', label);
          throw new FileServiceError(
            'io',
            `移入回收站失败且回滚不完整：文件保留在回收站条目 ${entryName ?? '(未知)'}，请从回收站恢复（${errorText(error)}）`,
          );
        };

        try {
          trashRoot = await root.getDirectoryHandle(TRASH_DIR, { create: true });
          const created = await createTrashEntry(trashRoot, input.deletedAt, input.noteKey);
          entryName = created.entryName;
          entryRoot = created.entryRoot;

          if (plan.every((file) => typeof file.handle.move === 'function')) {
            const moved: string[][] = [];
            try {
              for (const file of plan) {
                await moveFileHandle(file.handle, entryRoot, file.source);
                moved.push(file.source);
              }
            } catch (error) {
              await rollbackAndThrow(error, moved);
            }
          } else {
            // 先全部拷贝成功（源文件未动，失败只需删除条目），再删源文件
            for (const file of plan) {
              try {
                await copyFileHandle(file.handle, entryRoot, file.source);
              } catch (error) {
                await rollbackAndThrow(error, []);
              }
            }
            const deleted: string[][] = [];
            for (const file of plan) {
              try {
                await removeAt(root, file.source, false);
                deleted.push(file.source);
              } catch (error) {
                await rollbackAndThrow(error, deleted);
              }
            }
          }

          // 历史文件已移走，只剩空目录；删不掉也不影响数据
          if (historyPath) {
            try {
              await removeAt(root, historyPath, true);
            } catch (error) {
              if (!isNotFound(error)) await rollbackAndThrow(error, sources);
            }
          }

          return { entryName, movedPaths: sources };
        } catch (error) {
          throw mapFsError(error, '移入回收站', label);
        }
      });
    },

    async listTrash(): Promise<TrashFsEntry[]> {
      const root = await provider.getDirectory();
      try {
        let trashRoot: DirectoryHandleLike;
        try {
          trashRoot = await root.getDirectoryHandle(TRASH_DIR);
        } catch (error) {
          if (isNotFound(error)) return [];
          throw error;
        }
        if (!trashRoot.values) {
          throw new FileServiceError('unsupported', '当前目录句柄不支持遍历，无法列出回收站');
        }
        const entries: TrashFsEntry[] = [];
        for await (const child of trashRoot.values()) {
          if (child.kind !== 'directory') continue;
          const parsed = parseTrashEntryName(child.name);
          if (!parsed) continue;
          const listed: FileEntry[] = [];
          await collectEntries(child, [TRASH_DIR, child.name], Infinity, listed);
          entries.push({
            entryName: child.name,
            ...parsed,
            files: listed.filter((entry) => entry.kind === 'file'),
          });
        }
        return entries.sort((a, b) => b.deletedAt - a.deletedAt);
      } catch (error) {
        throw mapFsError(error, '读取回收站', TRASH_DIR);
      }
    },

    async restoreTrashEntry(entryName: string): Promise<TrashRestoreResult> {
      const name = trashEntryNameOf(entryName);
      return queue.run(async () => {
        const root = await provider.getDirectory();
        try {
          let entryRoot: DirectoryHandleLike;
          try {
            entryRoot = await resolveTrashEntry(root, name, false);
          } catch (error) {
            if (isNotFound(error)) {
              throw new FileServiceError('not-found', `回收站条目不存在：${name}`);
            }
            throw error;
          }

          const listed: FileEntry[] = [];
          await collectEntries(entryRoot, [TRASH_DIR, name], Infinity, listed);
          const files = listed.filter((entry) => entry.kind === 'file');
          if (files.length === 0) {
            throw new FileServiceError('io', `回收站条目为空，无法恢复：${name}`);
          }

          // 先检查全部目标路径：任何冲突都在改动前失败，不产生半恢复
          for (const file of files) {
            const relative = file.path.slice(2);
            if (await optionalFileHandle(root, relative)) {
              throw new FileServiceError(
                'already-exists',
                `恢复失败：目标位置已存在文件 ${relative.join('/')}`,
              );
            }
          }

          const copied: string[][] = [];
          try {
            for (const file of files) {
              const relative = file.path.slice(2);
              await writeTextAt(root, relative, await readTextAt(entryRoot, relative));
              copied.push(relative);
            }
          } catch (error) {
            for (const relative of copied.reverse()) {
              try {
                await removeAt(root, relative, false);
              } catch {
                // 回滚尽力而为；条目本身未删除，可再次恢复
              }
            }
            throw error;
          }

          const trashRoot = await root.getDirectoryHandle(TRASH_DIR);
          await trashRoot.removeEntry(name, { recursive: true });
          return { entryName: name, restored: files };
        } catch (error) {
          throw mapFsError(error, '恢复回收站笔记', name);
        }
      });
    },

    async purgeTrashEntry(entryName: string): Promise<void> {
      const name = trashEntryNameOf(entryName);
      await queue.run(async () => {
        const root = await provider.getDirectory();
        try {
          let trashRoot: DirectoryHandleLike;
          try {
            trashRoot = await root.getDirectoryHandle(TRASH_DIR);
          } catch (error) {
            if (isNotFound(error)) return;
            throw error;
          }
          try {
            await trashRoot.removeEntry(name, { recursive: true });
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        } catch (error) {
          throw mapFsError(error, '永久删除回收站笔记', name);
        }
      });
    },

    async cleanupTrash(options: { before: number }): Promise<TrashCleanupResult> {
      if (!Number.isFinite(options.before)) {
        throw new FileServiceError('invalid-request', '回收站清理时间阈值非法');
      }
      return queue.run(async () => {
        const root = await provider.getDirectory();
        try {
          let trashRoot: DirectoryHandleLike;
          try {
            trashRoot = await root.getDirectoryHandle(TRASH_DIR);
          } catch (error) {
            if (isNotFound(error)) return { removed: [], failed: [] };
            throw error;
          }
          if (!trashRoot.values) {
            throw new FileServiceError('unsupported', '当前目录句柄不支持遍历，无法清理回收站');
          }
          const removed: string[] = [];
          const failed: string[] = [];
          for await (const child of trashRoot.values()) {
            if (child.kind !== 'directory') continue;
            const parsed = parseTrashEntryName(child.name);
            if (!parsed || parsed.deletedAt >= options.before) continue;
            try {
              await trashRoot.removeEntry(child.name, { recursive: true });
              removed.push(child.name);
            } catch {
              // 权限/目录暂时不可用：保留条目，下次清理重试
              failed.push(child.name);
            }
          }
          return { removed, failed };
        } catch (error) {
          throw mapFsError(error, '清理回收站', TRASH_DIR);
        }
      });
    },

    async changeBindingDirectory(): Promise<ChangeBindingReport> {
      const handler = extras.changeBindingDirectory;
      if (!handler) {
        throw new FileServiceError(
          'unsupported',
          '当前环境不支持更换绑定目录，请在设置页重试',
        );
      }
      // 与笔记写入排在同一条队列：复制期间不会插入新的文件写入
      return queue.run(handler);
    },

    whenIdle(): Promise<void> {
      return queue.whenIdle();
    },
  };
}
