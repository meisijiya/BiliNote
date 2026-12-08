/**
 * 更换绑定目录：把当前笔记目录（`BiliNote/`）里已经存在的整棵树复制到新目录的
 * `BiliNote/` 下，逐文件校验通过后才提交切换；旧目录只读、不删任何文件。
 *
 * - 只复制已有内容：源目录没有 `.history/`、`.trash/` 时不创建空目录；
 * - 复制前先读取源文件全文，读取失败不写目标（不会用半份内容覆盖）；
 * - 目标已有同名文件：内容一致直接跳过；不一致才覆盖，覆盖前先成功读出旧内容；
 * - 校验 = 重新遍历目标目录，逐文件比对源快照的字节数与 sha256 + 文件数量下限；
 * - 任何复制/校验失败都不调用 `commit`，调用方据此保持旧绑定并可重试；
 * - 大目录分块处理：每处理 `yieldEvery` 个文件让出一次事件循环并回报进度。
 *
 * 该模块不碰 FSA 之外的依赖，目录句柄与 commit/reindex 全部注入，测试用 fake 目录。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  FileServiceError,
  type DirectoryHandleLike,
  type FileHandleLike,
  type NotesDirectoryHandle,
} from './fileService';

/** 复制过程阶段：统计源目录 / 逐文件复制 / 逐文件校验 */
export type CopyPhase = 'collect' | 'copy' | 'verify';

/** 复制进度：`total` 在 collect 阶段未知时为 0 */
export interface CopyProgress {
  phase: CopyPhase;
  total: number;
  done: number;
  failed: number;
  /** 当前处理的相对路径（统计阶段可能缺省） */
  path?: string[];
}

export interface CopyFailure {
  path: string[];
  message: string;
}

/** 复制进度消息：offscreen 广播、设置页订阅（不阻塞 UI，只更新数字） */
export const BINDING_COPY_PROGRESS = 'bindingCopyProgress' as const;

export interface BindingCopyProgressMessage {
  type: typeof BINDING_COPY_PROGRESS;
  progress: CopyProgress;
}

function isCopyPhase(value: unknown): value is CopyPhase {
  return value === 'collect' || value === 'copy' || value === 'verify';
}

/** 跨 runtime 消息边界只接受结构合法的进度，其他消息原样忽略 */
export function isBindingCopyProgressMessage(
  value: unknown,
): value is BindingCopyProgressMessage {
  if (typeof value !== 'object' || value === null) return false;
  if (!('type' in value) || value.type !== BINDING_COPY_PROGRESS) return false;
  if (!('progress' in value)) return false;
  const progress = value.progress;
  if (typeof progress !== 'object' || progress === null) return false;
  // 运行时消息边界：下面逐字段校验后才把值当作进度使用
  const record = progress as Record<string, unknown>;
  if (!isCopyPhase(record.phase)) return false;
  for (const key of ['total', 'done', 'failed'] as const) {
    const number = record[key];
    if (typeof number !== 'number' || !Number.isFinite(number) || number < 0) return false;
  }
  return true;
}

export interface CopyReport {
  /** 源目录文件总数（快照） */
  total: number;
  /** 本次实际写入（新建或覆盖） */
  copied: number;
  /** 目标已有同名且内容一致，跳过写入 */
  skipped: number;
  /** 目标已有同名但内容不同，已覆盖 */
  overwritten: number;
  /** 校验时目标目录里的文件总数 */
  targetFiles: number;
  /** 复制阶段失败的文件（源读取 / 目标写入 / 覆盖前读取失败） */
  copyFailures: CopyFailure[];
  /** 校验阶段失败的文件（缺失 / 内容或大小不一致） */
  verifyFailures: CopyFailure[];
  /** 全部文件复制成功且逐文件校验通过 */
  verified: boolean;
}

/** 校验通过的切换结果 */
export interface ChangeBindingReport extends CopyReport {
  /** 只有校验全部通过并提交绑定后才为 true */
  switched: boolean;
  /** 扫描重建索引是否成功（接入点见 `ReindexAfterCopy`） */
  reindexed: boolean;
}

/**
 * 切换后的索引重建接入点：扫描新笔记目录、重建 `noteIndex`。
 * #13 的 `scanNotesDirectory` 合并后在这里接入；在此之前索引只含相对路径，
 * 旧索引在新绑定下仍可解析（`hasBlocks` 等元数据不受目录影响）。
 */
export type ReindexAfterCopy = (notesDir: NotesDirectoryHandle) => Promise<void>;

export interface CopyTreeOptions {
  onProgress?: (progress: CopyProgress) => void;
  /** 每处理多少个文件让出一次事件循环（默认 20） */
  yieldEvery?: number;
  /** 让出事件循环的实现（测试可注入即时 resolve） */
  yieldFn?: () => Promise<void>;
}

export interface ChangeBindingInput extends CopyTreeOptions {
  /** 当前笔记目录（`BiliNote/` 句柄）；未配置或不存在时传 null（空树） */
  source: NotesDirectoryHandle | null;
  /** 新绑定目录里的 `BiliNote/` 句柄（调用方确保已创建） */
  target: NotesDirectoryHandle;
  /** 校验通过后提交新绑定；抛错则不切换 */
  commit: () => Promise<void>;
  /** 提交后重建索引（可选） */
  reindexAfterCopy?: ReindexAfterCopy;
}

interface ManifestEntry {
  path: string[];
  size: number;
  hash: string;
  /** 源文件句柄：复制时重新读正文，避免在内存里保留整棵树 */
  file: FileHandleLike;
}

const DEFAULT_YIELD_EVERY = 20;

function defaultYield(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.name === 'NotFoundError';
}

function labelOf(path: readonly string[]): string {
  return path.join('/');
}

function bytesLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function hashText(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

function optionalProgress(options: CopyTreeOptions): (progress: CopyProgress) => void {
  return options.onProgress ?? (() => {});
}

interface WalkState {
  seen: number;
  yieldEvery: number;
  yieldFn: () => Promise<void>;
}

/** 深度优先遍历目录里的文件（目录本身不回调，空目录不会被复制） */
async function walkFiles(
  directory: DirectoryHandleLike,
  basePath: readonly string[],
  state: WalkState,
  onFile: (file: FileHandleLike, path: string[]) => Promise<void>,
): Promise<void> {
  if (!directory.values) {
    throw new FileServiceError(
      'unsupported',
      '当前目录句柄不支持遍历，无法复制或校验笔记目录',
    );
  }
  for await (const child of directory.values()) {
    const childPath = [...basePath, child.name];
    if (child.kind === 'directory') {
      await walkFiles(child, childPath, state, onFile);
      continue;
    }
    await onFile(child as FileHandleLike, childPath);
    state.seen += 1;
    if (state.seen % state.yieldEvery === 0) await state.yieldFn();
  }
}

async function resolveFile(
  root: DirectoryHandleLike,
  path: readonly string[],
): Promise<FileHandleLike> {
  let directory = root;
  for (const segment of path.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(segment);
  }
  return directory.getFileHandle(path[path.length - 1]!);
}

async function readOptionalText(
  root: DirectoryHandleLike,
  path: readonly string[],
): Promise<string | undefined> {
  try {
    const file = await resolveFile(root, path);
    const data = await file.getFile();
    return await data.text();
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
}

async function writeTextFile(
  root: DirectoryHandleLike,
  path: readonly string[],
  content: string,
): Promise<void> {
  let directory = root;
  for (const segment of path.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(segment, { create: true });
  }
  const file = await directory.getFileHandle(path[path.length - 1]!, { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort?.();
    } catch {
      // 写入流可能已关闭；abort 失败不影响「未提交」的事实
    }
    throw new FileServiceError(
      'io',
      `写入新目录失败，改动未提交：${labelOf(path)}（${errorText(error)}）`,
    );
  }
}

/** 统计源目录快照：文件路径 + 字节数 + sha256 + 可重读的源句柄 */
async function collectSource(
  source: NotesDirectoryHandle | null,
  options: CopyTreeOptions,
): Promise<ManifestEntry[]> {
  if (!source) return [];
  const progress = optionalProgress(options);
  progress({ phase: 'collect', total: 0, done: 0, failed: 0 });

  const state: WalkState = {
    seen: 0,
    yieldEvery: options.yieldEvery ?? DEFAULT_YIELD_EVERY,
    yieldFn: options.yieldFn ?? defaultYield,
  };
  const entries: ManifestEntry[] = [];
  await walkFiles(source, [], state, async (file, path) => {
    const data = await file.getFile();
    const text = await data.text();
    entries.push({ path, size: bytesLength(text), hash: hashText(text), file });
    progress({ phase: 'collect', total: entries.length, done: entries.length, failed: 0, path });
  });

  // 路径排序保证进度与失败列表稳定，不受底层遍历顺序影响
  entries.sort((a, b) => {
    const left = labelOf(a.path);
    const right = labelOf(b.path);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  progress({ phase: 'collect', total: entries.length, done: entries.length, failed: 0 });
  return entries;
}

/** 逐文件复制：一致跳过，不一致覆盖；单个文件失败不阻断其余文件 */
async function copyEntries(
  entries: readonly ManifestEntry[],
  target: NotesDirectoryHandle,
  options: CopyTreeOptions,
): Promise<{
  copied: number;
  skipped: number;
  overwritten: number;
  failures: CopyFailure[];
}> {
  const progress = optionalProgress(options);
  const yieldEvery = options.yieldEvery ?? DEFAULT_YIELD_EVERY;
  const yieldFn = options.yieldFn ?? defaultYield;
  const total = entries.length;
  let copied = 0;
  let skipped = 0;
  let overwritten = 0;
  const failures: CopyFailure[] = [];

  progress({ phase: 'copy', total, done: 0, failed: 0 });

  for (const [index, entry] of entries.entries()) {
    try {
      const sourceData = await entry.file.getFile();
      const sourceText = await sourceData.text();
      // 覆盖前先成功读出目标旧内容：读不到就不覆盖（失败关闭）
      const existing = await readOptionalText(target, entry.path);
      if (existing !== undefined && hashText(existing) === entry.hash) {
        skipped += 1;
      } else {
        if (existing !== undefined) overwritten += 1;
        await writeTextFile(target, entry.path, sourceText);
        copied += 1;
      }
    } catch (error) {
      failures.push({ path: entry.path, message: errorText(error) });
    }
    progress({
      phase: 'copy',
      total,
      done: index + 1,
      failed: failures.length,
      path: entry.path,
    });
    if ((index + 1) % yieldEvery === 0) await yieldFn();
  }

  return { copied, skipped, overwritten, failures };
}

/** 重新遍历目标目录：逐文件比对路径、字节数与 sha256，并检查文件数量下限 */
async function verifyEntries(
  entries: readonly ManifestEntry[],
  target: NotesDirectoryHandle,
  options: CopyTreeOptions,
): Promise<{ targetFiles: number; failures: CopyFailure[] }> {
  const progress = optionalProgress(options);
  const failures: CopyFailure[] = [];
  const targetFilesByPath = new Map<string, { size: number; hash: string }>();
  const state: WalkState = {
    seen: 0,
    yieldEvery: options.yieldEvery ?? DEFAULT_YIELD_EVERY,
    yieldFn: options.yieldFn ?? defaultYield,
  };

  try {
    await walkFiles(target, [], state, async (file, path) => {
      const data = await file.getFile();
      const text = await data.text();
      targetFilesByPath.set(labelOf(path), { size: bytesLength(text), hash: hashText(text) });
    });
  } catch (error) {
    failures.push({
      path: [],
      message: `重新遍历新目录失败，无法确认复制结果：${errorText(error)}`,
    });
  }

  const total = entries.length;
  progress({ phase: 'verify', total, done: 0, failed: 0 });
  for (const [index, entry] of entries.entries()) {
    const label = labelOf(entry.path);
    const found = targetFilesByPath.get(label);
    if (!found) {
      failures.push({ path: entry.path, message: '校验失败：新目录缺少这个文件' });
    } else if (found.size !== entry.size || found.hash !== entry.hash) {
      failures.push({
        path: entry.path,
        message: `校验失败：内容与源文件不一致（源 ${entry.size} 字节，新目录 ${found.size} 字节）`,
      });
    }
    progress({
      phase: 'verify',
      total,
      done: index + 1,
      failed: failures.length,
      path: entry.path,
    });
  }

  const targetFiles = targetFilesByPath.size;
  if (targetFiles < total) {
    failures.push({
      path: [],
      message: `校验失败：新目录只有 ${targetFiles} 个文件，少于源目录的 ${total} 个`,
    });
  }
  return { targetFiles, failures };
}

/** 复制整棵树（不切换绑定）；返回的 `verified` 表示逐文件校验是否全部通过 */
export async function copyNotesTree(
  source: NotesDirectoryHandle | null,
  target: NotesDirectoryHandle,
  options: CopyTreeOptions = {},
): Promise<CopyReport> {
  const entries = await collectSource(source, options);
  const copied = await copyEntries(entries, target, options);
  const verify = await verifyEntries(entries, target, options);
  const verified =
    copied.failures.length === 0 &&
    verify.failures.length === 0 &&
    verify.targetFiles >= entries.length;

  return {
    total: entries.length,
    copied: copied.copied,
    skipped: copied.skipped,
    overwritten: copied.overwritten,
    targetFiles: verify.targetFiles,
    copyFailures: copied.failures,
    verifyFailures: verify.failures,
    verified,
  };
}

/**
 * 更换绑定目录的完整流程：复制 → 逐文件校验 → 全部通过才 `commit` → 重建索引。
 * 任一文件失败或校验不一致都保持旧绑定（不调用 `commit`），失败项原样返回供重试。
 */
export async function changeBindingDirectory(
  input: ChangeBindingInput,
): Promise<ChangeBindingReport> {
  const report = await copyNotesTree(input.source, input.target, {
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    ...(input.yieldEvery !== undefined ? { yieldEvery: input.yieldEvery } : {}),
    ...(input.yieldFn ? { yieldFn: input.yieldFn } : {}),
  });

  if (!report.verified) return { ...report, switched: false, reindexed: false };

  await input.commit();

  let reindexed = false;
  if (input.reindexAfterCopy) {
    try {
      await input.reindexAfterCopy(input.target);
      reindexed = true;
    } catch {
      // 索引是可重建的派生数据：重建失败不回滚已经成立的文件切换
      reindexed = false;
    }
  }

  return { ...report, switched: true, reindexed };
}
