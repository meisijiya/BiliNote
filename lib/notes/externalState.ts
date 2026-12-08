/**
 * 外部文件变化（T15 / #16）：把「扫描结果 + metadata 索引」对照成每份笔记的状态，
 * 并提供用户可执行的修复动作。
 *
 * 身份只看 frontmatter 的 noteKey，**不看路径**：
 * - `ok`：索引与文件一致；
 * - `duplicate`：多份文件声明同一 noteKey（外部复制）；候选按正式度排序，不自动删文件；
 * - `missing`：索引有、文件没有（外部删除）；
 * - `renamed`：noteKey 相同但路径变了（外部重命名）；动作只更新索引 path；
 * - `blocks-stale`：正文/元数据被外部改过（frontmatter contentHash 与重算摘要不一致）
 *   而可视化块 sidecar 仍在，渲染可能不一致；只标记，不重建 sidecar；
 * - `unindexed`：文件有、索引没有（重新绑定目录/清空索引后扫描到的新文件）。
 *
 * 用户动作都遵守「不自动删文件」：
 * - 重复键选正式条目：其余副本整组移入 `.trash/`（**不动**该 noteKey 的 `.history/`），
 *   或改写其 frontmatter noteKey 保留为独立笔记；
 * - 文件缺失：只移除索引，`.history/` 原样保留；
 * - 标题变化不会重命名文件（本模块从不按标题推导路径）。
 */
import type { EntityTable } from 'dexie';
import type { NoteIndexRow } from '../storage/db';
import type { VisualBlock } from '../summarize/types';
import { blocksSidecarPath, parseBlocksSidecar } from './blocksSidecar';
import { computeContentHash } from './contentHash';
import { FileServiceError, type FileService } from './fileService';
import {
  parseNoteFile,
  readNoteMeta,
  serializeNoteFile,
  updateNoteMeta,
  type NoteFileDocument,
  type NoteFrontmatterMeta,
} from './frontmatter';
import { historyDirectoryPath, parseHistoryEntryName } from './history';
import { buildNoteIndexRow } from './noteIndexRow';

/** 每个 noteKey 的结构状态（`blocks-stale` 之外的状态互斥，按重复→缺失→重命名→过期优先级） */
export type ExternalNoteStatus =
  | 'ok'
  | 'duplicate'
  | 'missing'
  | 'renamed'
  | 'blocks-stale'
  | 'unindexed';

/**
 * 扫描结果里的一份笔记文件（结构上兼容 `scanNotesDirectory` 的 `ScannedNote`）。
 * `actualContentHash` 是扫描时按当前正文 + sidecar 重算的摘要：
 * 与 `meta.contentHash` 不一致说明文件被插件之外改过。
 */
export interface ScannedNoteFile {
  noteKey: string;
  meta: NoteFrontmatterMeta;
  path: string[];
  /** sidecar 存在且非空 */
  hasBlocks: boolean;
  actualContentHash: string;
}

/** 重复 noteKey 的一份候选文件 */
export interface ExternalNoteCandidate {
  path: string[];
  meta: NoteFrontmatterMeta;
  hasBlocks: boolean;
  /** 索引当前指向这份文件 */
  indexed: boolean;
  blocksStale: boolean;
}

/** 一个 noteKey 的检测结果 */
export interface ExternalNoteState {
  noteKey: string;
  status: ExternalNoteStatus;
  /** 索引行；`unindexed` 时缺省 */
  indexRow?: NoteIndexRow;
  /** 当前正式文件；`missing` 时缺省 */
  file?: ScannedNoteFile;
  /** 当前正式路径；`missing` 时为索引里的旧路径 */
  path?: string[];
  /** 重复键候选，按正式度排序：`[0]` 是建议保留的正式条目 */
  candidates: ExternalNoteCandidate[];
  /** 正式候选的 sidecar 可能过期 */
  blocksStale: boolean;
  /** 索引 path 与文件实际路径不同，需要更新索引 */
  pathChanged: boolean;
}

/** `scanNotesDirectory` 的返回结构（结构子集，避免反向依赖扫描模块） */
export interface ScannedNotesResultLike {
  notes: readonly ScannedNoteFile[];
  conflicts: readonly { noteKey: string; notes: readonly ScannedNoteFile[] }[];
}

/**
 * 扫描结果里 `notes` 每份笔记只留一个正式条目，重复副本在 `conflicts` 里。
 * 检测需要看到全部文件，这里按路径去重合并（不改变任何文件的顺序语义）。
 */
export function flattenScannedNotes(
  scan: ScannedNotesResultLike,
): ScannedNoteFile[] {
  const byPath = new Map<string, ScannedNoteFile>();
  for (const file of scan.notes) byPath.set(file.path.join('/'), file);
  for (const conflict of scan.conflicts) {
    for (const file of conflict.notes) byPath.set(file.path.join('/'), file);
  }
  return [...byPath.values()];
}

export interface ExternalDetectionInput {
  /** `scanNotesDirectory().notes` */
  notes: readonly ScannedNoteFile[];
  /** `db.noteIndex.toArray()` */
  index: readonly NoteIndexRow[];
}

export interface ExternalNoteDeps {
  files: FileService;
  index: EntityTable<NoteIndexRow, 'noteKey'>;
  now?: () => number;
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}

function isNotFound(error: unknown): boolean {
  return error instanceof FileServiceError && error.code === 'not-found';
}

/**
 * 候选正式度：索引已经指向的文件最优先（用户上次看到的就是它），
 * 其次 updatedAt 新、rev 大，最后按路径字典序，保证结果稳定。
 */
function rankCandidates(
  candidates: ExternalNoteCandidate[],
): ExternalNoteCandidate[] {
  return [...candidates].sort((a, b) => {
    if (a.indexed !== b.indexed) return a.indexed ? -1 : 1;
    if (a.meta.updatedAt !== b.meta.updatedAt) return b.meta.updatedAt - a.meta.updatedAt;
    if (a.meta.rev !== b.meta.rev) return b.meta.rev - a.meta.rev;
    return a.path.join('/').localeCompare(b.path.join('/'));
  });
}

function toCandidate(
  file: ScannedNoteFile,
  indexRow: NoteIndexRow | undefined,
): ExternalNoteCandidate {
  return {
    path: file.path,
    meta: file.meta,
    hasBlocks: file.hasBlocks,
    indexed: indexRow !== undefined && samePath(indexRow.path, file.path),
    // 有 sidecar 且 frontmatter 记录摘要与重算摘要不一致：正文/元数据被外部改过
    blocksStale: file.hasBlocks && file.actualContentHash !== file.meta.contentHash,
  };
}

/**
 * 纯函数：扫描结果 + 索引行 → 每个 noteKey 的状态。
 * 输入顺序不影响结果；输出按 noteKey 字典序。
 */
export function detectExternalNoteStates(
  input: ExternalDetectionInput,
): ExternalNoteState[] {
  const indexByKey = new Map<string, NoteIndexRow>();
  for (const row of input.index) indexByKey.set(row.noteKey, row);

  const filesByKey = new Map<string, ScannedNoteFile[]>();
  for (const file of input.notes) {
    const group = filesByKey.get(file.noteKey);
    if (group) group.push(file);
    else filesByKey.set(file.noteKey, [file]);
  }

  const keys = new Set<string>([...indexByKey.keys(), ...filesByKey.keys()]);
  const states: ExternalNoteState[] = [];

  for (const noteKey of [...keys].sort((a, b) => a.localeCompare(b))) {
    const indexRow = indexByKey.get(noteKey);
    const files = filesByKey.get(noteKey) ?? [];

    if (files.length === 0) {
      const state: ExternalNoteState = {
        noteKey,
        status: 'missing',
        candidates: [],
        blocksStale: false,
        pathChanged: false,
      };
      if (indexRow) {
        state.indexRow = indexRow;
        state.path = indexRow.path;
      }
      states.push(state);
      continue;
    }

    const candidates = rankCandidates(
      files.map((file) => toCandidate(file, indexRow)),
    );
    const official = files.find((file) =>
      candidates[0] && samePath(file.path, candidates[0].path),
    )!;

    const state: ExternalNoteState = {
      noteKey,
      status: 'ok',
      file: official,
      path: official.path,
      candidates,
      blocksStale: candidates[0]!.blocksStale,
      pathChanged: false,
    };
    if (indexRow) state.indexRow = indexRow;

    if (candidates.length > 1) {
      state.status = 'duplicate';
    } else if (!indexRow) {
      state.status = 'unindexed';
    } else if (!samePath(indexRow.path, official.path)) {
      state.status = 'renamed';
      state.pathChanged = true;
    } else if (state.blocksStale) {
      state.status = 'blocks-stale';
    }

    states.push(state);
  }

  return states;
}

/** 需要用户处理的状态（`ok` 之外） */
export function externalIssueStates(
  states: readonly ExternalNoteState[],
): ExternalNoteState[] {
  return states.filter((state) => state.status !== 'ok');
}

export interface ExternalIndexUpdate {
  noteKey: string;
  path: string[];
  /** 本次是新建索引行（unindexed）还是只更新 path（renamed） */
  kind: 'renamed' | 'unindexed';
}

/**
 * 把「按 frontmatter 识别到的路径」写回索引：
 * - `renamed` 只更新 path（rev/contentHash 保持索引值，细节页仍可提示索引落后）；
 * - `unindexed` 用文件 frontmatter 建行。
 * 只动索引，不移动/重命名任何文件；标题变化不会改变路径。
 */
export async function applyExternalIndex(
  deps: ExternalNoteDeps,
  states: readonly ExternalNoteState[],
): Promise<ExternalIndexUpdate[]> {
  const now = deps.now ?? Date.now;
  const updates: ExternalIndexUpdate[] = [];

  for (const state of states) {
    if (state.status === 'renamed' && state.indexRow && state.file) {
      const row: NoteIndexRow = {
        ...state.indexRow,
        path: state.file.path,
        indexedAt: now(),
      };
      await deps.index.put(row);
      updates.push({ noteKey: state.noteKey, path: state.file.path, kind: 'renamed' });
    } else if (state.status === 'unindexed' && state.file) {
      const row = buildNoteIndexRow(
        state.file.meta,
        state.file.path,
        state.file.hasBlocks,
        now(),
      );
      await deps.index.put(row);
      updates.push({ noteKey: state.noteKey, path: state.file.path, kind: 'unindexed' });
    }
  }

  return updates;
}

/**
 * 文件缺失时移除索引。`.history/` 与回收站是文件侧数据，**不删**；
 * 用户仍可通过「查看历史版本」读取。
 */
export async function removeMissingNoteIndex(
  deps: Pick<ExternalNoteDeps, 'index'>,
  noteKey: string,
): Promise<boolean> {
  const row = await deps.index.get(noteKey);
  if (!row) return false;
  await deps.index.delete(noteKey);
  return true;
}

/** `.history/<noteKey>/` 里的一版历史文件（只读展示，本次不做恢复 UI） */
export interface NoteHistoryVersion {
  noteKey: string;
  /** 文件名 `<timestamp>-<rev>.md` */
  name: string;
  timestamp: number;
  rev: number;
  path: string[];
}

/** 列出某份笔记的历史版本文件，新→旧；目录不存在时返回空数组 */
export async function listNoteHistoryVersions(
  files: Pick<FileService, 'listDirectory'>,
  noteKey: string,
): Promise<NoteHistoryVersion[]> {
  const dir = historyDirectoryPath(noteKey);
  let entries;
  try {
    entries = await files.listDirectory(dir, { depth: 1 });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }

  const versions: NoteHistoryVersion[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'file') continue;
    if (entry.path.length !== dir.length + 1) continue;
    const name = entry.path[entry.path.length - 1]!;
    const parsed = parseHistoryEntryName(name);
    if (!parsed) continue;
    versions.push({ noteKey, ...parsed, path: entry.path });
  }
  versions.sort((a, b) =>
    a.timestamp !== b.timestamp ? b.timestamp - a.timestamp : b.rev - a.rev,
  );
  return versions;
}

interface LoadedNoteFile {
  doc: NoteFileDocument;
  meta: NoteFrontmatterMeta;
  body: string;
  blocks?: VisualBlock[];
  hasBlocks: boolean;
}

async function readBlocksFor(
  files: Pick<FileService, 'readText'>,
  path: readonly string[],
): Promise<VisualBlock[] | undefined> {
  let text: string;
  try {
    text = await files.readText(blocksSidecarPath([...path]));
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const blocks = parseBlocksSidecar(text);
  return blocks && blocks.length > 0 ? blocks : undefined;
}

async function loadNoteAt(
  files: Pick<FileService, 'readText'>,
  path: readonly string[],
): Promise<LoadedNoteFile> {
  const text = await files.readText([...path]);
  const doc = parseNoteFile(text);
  const meta = doc ? readNoteMeta(doc) : undefined;
  if (!doc || !meta) {
    throw new FileServiceError(
      'io',
      `笔记文件缺少 frontmatter（noteKey/bvid/cid）：${path.join('/')}`,
    );
  }
  const blocks = await readBlocksFor(files, path);
  return { doc, meta, body: doc.body, ...(blocks ? { blocks } : {}), hasBlocks: blocks !== undefined };
}

export interface KeepDuplicateResult {
  /** 已移入回收站（`.trash/`）的副本路径 */
  trashed: string[][];
  /** 没动：文件已不存在或 noteKey 已被外部改掉 */
  skipped: string[][];
  indexRow: NoteIndexRow;
}

/**
 * 重复 noteKey：用户选定一份为正式条目。
 * 其余副本（`copyPaths`）整组移入回收站，**不动**该 noteKey 的历史目录；
 * 索引改写为指向正式文件。任何副本移动失败都会抛错，已移动的副本留在回收站
 * （不丢文件），用户可重试。
 */
export async function keepDuplicateAsOfficial(
  deps: ExternalNoteDeps,
  input: {
    noteKey: string;
    keepPath: readonly string[];
    /** 其余副本路径（可包含 keepPath，会跳过） */
    copyPaths: readonly (readonly string[])[];
  },
): Promise<KeepDuplicateResult> {
  const now = deps.now ?? Date.now;
  const keepPath = [...input.keepPath];
  const official = await loadNoteAt(deps.files, keepPath);
  if (official.meta.noteKey !== input.noteKey) {
    throw new FileServiceError(
      'invalid-request',
      `要保留的文件 frontmatter 是 ${official.meta.noteKey}，不是 ${input.noteKey}：${keepPath.join('/')}`,
    );
  }

  const trashed: string[][] = [];
  const skipped: string[][] = [];
  for (const copy of input.copyPaths) {
    const path = [...copy];
    if (samePath(path, keepPath)) continue;

    let meta: NoteFrontmatterMeta | undefined;
    let text: string;
    try {
      text = await deps.files.readText(path);
    } catch (error) {
      if (isNotFound(error)) {
        skipped.push(path);
        continue;
      }
      throw error;
    }
    const doc = parseNoteFile(text);
    meta = doc ? readNoteMeta(doc) : undefined;
    // 外部已把副本改成别的 noteKey / 不是笔记文件：不再属于重复键，保持原样
    if (!meta || meta.noteKey !== input.noteKey) {
      skipped.push(path);
      continue;
    }

    const result = await deps.files.trashNote({
      path,
      blocksPath: blocksSidecarPath(path),
      // 历史目录属于 noteKey，不随副本移动：正式条目的历史必须保留
      noteKey: input.noteKey,
      deletedAt: now(),
    });
    if (result.movedPaths.length > 0) trashed.push(path);
    else skipped.push(path);
  }

  const indexRow = buildNoteIndexRow(
    official.meta,
    keepPath,
    official.hasBlocks,
    now(),
  );
  await deps.index.put(indexRow);
  return { trashed, skipped, indexRow };
}

/**
 * 重复副本的新 noteKey 规则：`<原 noteKey>~<n>`，n 从 2 起取最小未占用值。
 * bvid/cid/style 不变，身份仍是 frontmatter 的 noteKey；该键不再是
 * `<bvid>-<cid>-<style>` 形状，只用于保留副本，不参与「按身份新建」。
 */
export function suggestDuplicateNoteKey(
  baseKey: string,
  taken: Iterable<string> = [],
): string {
  const used = new Set(taken);
  let n = 2;
  while (used.has(`${baseKey}~${n}`)) n += 1;
  return `${baseKey}~${n}`;
}

export interface AssignNewKeyResult {
  noteKey: string;
  indexRow: NoteIndexRow;
}

/**
 * 重复 noteKey：把一份副本改写成新的 noteKey 保留为独立笔记（不移动文件）。
 * 正文、sidecar 与未知 frontmatter 键原样保留，只更新 noteKey/rev/updatedAt/contentHash。
 */
export async function assignDuplicateNewNoteKey(
  deps: ExternalNoteDeps,
  input: { noteKey: string; path: readonly string[] },
): Promise<AssignNewKeyResult> {
  const now = deps.now ?? Date.now;
  const path = [...input.path];
  const loaded = await loadNoteAt(deps.files, path);
  if (loaded.meta.noteKey !== input.noteKey) {
    throw new FileServiceError(
      'invalid-request',
      `文件 frontmatter 是 ${loaded.meta.noteKey}，不是 ${input.noteKey}：${path.join('/')}`,
    );
  }

  const taken = new Set<string>(await deps.index.toCollection().primaryKeys());
  const nextKey = suggestDuplicateNoteKey(loaded.meta.noteKey, taken);
  const nextMeta: NoteFrontmatterMeta = {
    ...loaded.meta,
    noteKey: nextKey,
    rev: loaded.meta.rev + 1,
    updatedAt: now(),
    contentHash: '',
  };
  nextMeta.contentHash = computeContentHash({
    meta: nextMeta,
    body: loaded.body,
    ...(loaded.blocks ? { blocks: loaded.blocks } : {}),
  });

  const nextDoc = updateNoteMeta(loaded.doc, nextMeta);
  await deps.files.writeText(path, serializeNoteFile(nextDoc));

  const indexRow = buildNoteIndexRow(nextMeta, path, loaded.hasBlocks, now());
  await deps.index.put(indexRow);
  return { noteKey: nextKey, indexRow };
}
