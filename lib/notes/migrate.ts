/**
 * 存量笔记迁移：把 Dexie `notes` 表里的旧行写成笔记文件，并重建 metadata 索引。
 *
 * 规则（spec #1「迁移与回收站」）：
 * - `noteKey` 由 bvid/cid 推导（`<bvid>-<cid>`）；风格只写进元数据，不参与身份；
 * - 同一 noteKey 只保留 `updatedAt` 最新的一行，其余整组写入
 *   `.trash/<timestamp>-<noteKey>/`（timestamp 复用该 noteKey 已有回收站条目，没有时取
 *   迁移时间；不能用行 updatedAt，否则旧行的副本会被 30 天清理立即永久删除）；
 * - 目标文件已存在：正文 + blocks 与 Dexie 行一致则跳过（只补索引）；
 *   不一致必须逐条决策：`keep-file` / `overwrite` / `trash-file-then-write`；
 *   默认 `ask`：不写入、不覆盖，把冲突交给调用方；
 * - 幂等：重复执行不会重写一致文件、不会重复写回收站；索引按文件重新对齐；
 * - 失败行与未决冲突行保留在 Dexie 里作为只读「未迁移」源，可直接重试；
 *   成功迁移的源行在引用迁移后删除，重跑不会复活已删除/已搬移的笔记；
 *   调用方必须在执行前完成 `studyEvents` 回填（源行删除后统计无法再补）；
 * - 写入全部经 FileService（真实环境最终由 offscreen 单写队列提交），
 *   权限/路径/写入错误原样暴露，绝不回退到 Dexie 兼容写入。
 *
 * 依赖全部注入（notes/index 表 + FileService），测试用 fake-indexeddb + fake 目录句柄。
 */
import type { EntityTable } from 'dexie';
import type { ChatSession } from '../chat/types';
import type {
  ConnectorSyncRow,
  NoteIndexRow,
  NoteRow,
  NoteVersionRow,
  NotionMappingRow,
} from '../storage/db';
import type { VisualBlock } from '../summarize/types';
import {
  blocksSidecarPath,
  parseBlocksSidecar,
  serializeBlocksSidecar,
} from './blocksSidecar';
import { computeContentHash } from './contentHash';
import {
  FileServiceError,
  type FileService,
  type FileServiceErrorCode,
  type SaveNoteFileResult,
} from './fileService';
import {
  createNoteFile,
  parseNoteFile,
  readNoteMeta,
  serializeNoteFile,
  type NoteFileDocument,
  type NoteFrontmatterMeta,
} from './frontmatter';
import { TRASH_DIR } from './history';
import {
  migrateNoteReferences,
  type ReferenceMigrationReport,
} from './migrateReferences';
import { buildNoteIndexRow } from './noteIndexRow';
import { canonicalNoteKey, makeNoteKey } from './noteKey';
import { buildNoteFilePaths, safeSegment } from './safeSegment';
import { DEFAULT_NOTE_STYLE } from './types';

/** 目标文件冲突时的处理策略（不含「询问」） */
export type ConflictPolicy = 'keep-file' | 'overwrite' | 'trash-file-then-write';
/** 批量入口默认逐条询问：`ask` 只报告冲突，不写入 */
export type ConflictChoice = ConflictPolicy | 'ask';

export type MigrationItemStatus =
  | 'migrated'
  | 'skipped-identical'
  | 'kept-file'
  | 'overwritten'
  | 'trashed-file'
  | 'trashed-duplicate'
  | 'skipped-duplicate'
  | 'conflict'
  | 'failed';

/** 单条迁移结果（含重复键里的落选行） */
export interface MigrationItemResult {
  rowId: number;
  noteKey: string;
  title: string;
  status: MigrationItemStatus;
  /** 迁移后的主笔记文件路径（相对笔记目录） */
  path?: string[];
  /** 回收站里的落选行 / 被替换文件路径 */
  trashPath?: string[];
  code?: FileServiceErrorCode | 'invalid-format';
  message?: string;
}

/** 目标文件与 Dexie 行不一致：交给调用方逐条决策 */
export interface MigrationConflict {
  rowId: number;
  noteKey: string;
  title: string;
  path: string[];
  /** 文件当前正文（含 frontmatter，供 UI 预览/差异） */
  fileContent: string;
  /** 文件 frontmatter（不是 BiliNote 笔记时缺省） */
  fileMeta?: NoteFrontmatterMeta;
  fileBlocks?: VisualBlock[];
  /** Dexie 行正文（待迁移内容） */
  dexieContent: string;
}

/** 进度回调：每处理完一条源行触发一次，顺序即 results 顺序 */
export interface MigrationProgress {
  done: number;
  total: number;
  rowId: number;
  noteKey: string;
  title: string;
  status: MigrationItemStatus;
}

export interface MigrationReport {
  total: number;
  results: MigrationItemResult[];
  /** 需要逐条决策的冲突（本次未写入） */
  conflicts: MigrationConflict[];
  /** 失败项，可直接重试 */
  failures: MigrationItemResult[];
  /**
   * 与笔记关联的旧引用迁移结果：
   * 版本 → `.history/`、聊天目标 → noteKey、外部同步映射 → noteKey 并去重。
   * 失败项不改动源数据、可直接重跑重试。
   */
  references: {
    versions: ReferenceMigrationReport;
    chatTargets: ReferenceMigrationReport;
    mappings: ReferenceMigrationReport;
  };
  counts: {
    /** 新写入的笔记文件（migrated + overwritten + trashed-file） */
    written: number;
    /** 文件已一致、只补索引 */
    skipped: number;
    /** 冲突策略为保留文件并索引 */
    keptFile: number;
    /** 本次新移入回收站的重复键落选行 */
    trashed: number;
    /** 之前已归档、本次未重复写入的落选行 */
    skippedDuplicates: number;
    conflicts: number;
    failed: number;
  };
}

export interface MigrateNotesDeps {
  notes: EntityTable<NoteRow, 'id'>;
  /** Dexie metadata-only 索引（主键 noteKey） */
  index: EntityTable<NoteIndexRow, 'noteKey'>;
  files: FileService;
  /** 旧版本快照（只读迁移源）：写成 `.history/` 后表本身保留 */
  noteVersions?: EntityTable<NoteVersionRow, 'id'>;
  /** 聊天会话：`targetNoteId` → `targetNoteKey`（旧字段保留） */
  chatSessions?: EntityTable<ChatSession, 'id'>;
  /** Notion 映射：`noteId` → `noteKey`，同 noteKey 多行合并去重 */
  notionMappings?: EntityTable<NotionMappingRow, 'id'>;
  /** 其他连接器映射：`noteId` → `noteKey`，同 noteKey + connectorId 合并去重 */
  connectorSync?: EntityTable<ConnectorSyncRow, 'id'>;
  now?: () => number;
}

export interface MigrateNotesOptions {
  /** 未提供逐条决定时的批量策略；缺省 `ask`（不静默覆盖） */
  conflictPolicy?: ConflictChoice;
  /** 按 noteKey 的逐条决定（设置页冲突列表使用），优先于 conflictPolicy */
  decisions?: Readonly<Record<string, ConflictPolicy>>;
  /** 逐条询问回调（逐条交互入口使用），优先级最高 */
  resolveConflict?: (conflict: MigrationConflict) => ConflictPolicy | Promise<ConflictPolicy>;
  onProgress?: (progress: MigrationProgress) => void;
}

const POLICIES: Record<ConflictPolicy, true> = {
  'keep-file': true,
  overwrite: true,
  'trash-file-then-write': true,
};

function isConflictPolicy(value: unknown): value is ConflictPolicy {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(POLICIES, value)
  );
}

function rowStyle(row: NoteRow) {
  return row.style ?? DEFAULT_NOTE_STYLE;
}

function rowBlocks(row: NoteRow): VisualBlock[] | undefined {
  return row.blocks && row.blocks.length > 0 ? row.blocks : undefined;
}

/** 旧行 → 笔记文件 frontmatter 元数据（contentHash 由调用方按正文/blocks 补） */
function metaOfRow(
  row: NoteRow,
  noteKey: string,
  now: () => number,
): NoteFrontmatterMeta {
  const updatedAt = row.updatedAt || row.createdAt || now();
  return {
    noteKey,
    bvid: row.bvid,
    cid: row.cid,
    style: rowStyle(row),
    title: row.title ?? '',
    template: row.template ?? 'blank',
    source: row.source ?? 'manual',
    createdAt: row.createdAt || updatedAt,
    updatedAt,
    rev: row.rev ?? 1,
    contentHash: '',
  };
}

/** 读取文件；不存在返回 undefined（迁移用「先探测再决策」） */
async function readOptional(files: FileService, path: string[]): Promise<string | undefined> {
  try {
    return await files.readText(path);
  } catch (error) {
    if (error instanceof FileServiceError && error.kind === 'not-found') return undefined;
    throw error;
  }
}

function blocksOf(text: string | undefined): VisualBlock[] | undefined {
  if (text === undefined) return undefined;
  const blocks = parseBlocksSidecar(text);
  return blocks && blocks.length > 0 ? blocks : undefined;
}

function blocksEqual(
  before: readonly VisualBlock[] | undefined,
  after: readonly VisualBlock[] | undefined,
): boolean {
  const a = before && before.length > 0 ? JSON.stringify(before) : 'null';
  const b = after && after.length > 0 ? JSON.stringify(after) : 'null';
  return a === b;
}

/** 文件内容与 Dexie 行是否一致（正文 + blocks；元数据不参与，保证重跑稳定） */
function sameContent(
  doc: NoteFileDocument | undefined,
  meta: NoteFrontmatterMeta | undefined,
  fileBlocks: VisualBlock[] | undefined,
  row: NoteRow,
  noteKey: string,
): boolean {
  if (!doc || !meta) return false;
  return (
    canonicalNoteKey(meta.noteKey) === noteKey &&
    meta.bvid === row.bvid &&
    meta.cid === row.cid &&
    meta.style === rowStyle(row) &&
    doc.body === (row.contentMd ?? '') &&
    blocksEqual(fileBlocks, rowBlocks(row))
  );
}

function trashDirectory(noteKey: string, timestamp: number): string[] {
  return [TRASH_DIR, `${timestamp}-${safeSegment(noteKey, { fallback: 'note' })}`];
}

/** 重复键落选行的归档路径：保持可读的笔记路径，文件名带源行号避免同组覆盖 */
function duplicateArchivePath(
  row: NoteRow,
  noteKey: string,
  timestamp: number,
): string[] {
  const natural = buildNoteFilePaths({
    videoTitle: row.title ?? '',
    bvid: row.bvid,
    partTitle: row.title ?? '',
  }).path;
  const [videoDir, fileName] = natural;
  const stem = fileName!.endsWith('.md') ? fileName!.slice(0, -'.md'.length) : fileName!;
  return [
    ...trashDirectory(noteKey, timestamp),
    videoDir!,
    `${stem} (row ${row.id ?? 0}).md`,
  ];
}

/**
 * 落选行归档目录的时间戳：优先复用该 noteKey 已有回收站条目，保证重跑不重复写入；
 * 没有条目时用本次迁移时间——行 updatedAt 可能早于 30 天保留期，会被清理立即删除。
 */
async function archiveTimestamp(
  deps: MigrateNotesDeps,
  noteKey: string,
): Promise<number> {
  const now = (deps.now ?? Date.now)();
  try {
    const entries = await deps.files.listTrash();
    const sameKey = entries.filter((entry) => entry.noteKey === noteKey);
    if (sameKey.length > 0) {
      return Math.max(...sameKey.map((entry) => entry.deletedAt));
    }
  } catch (error) {
    // 列回收站失败不阻断迁移；退回当前时间，最坏情况是重跑多一份副本
    if (!(error instanceof FileServiceError)) throw error;
  }
  return now;
}

/**
 * 目标路径：优先沿索引里已有的文件位置（外部改标题/索引已建时保持同一文件），
 * 索引缺失或文件不存在时按旧行标题推导标准路径。返回已读到的正文，避免重复读。
 */
async function resolveTargetPath(
  deps: MigrateNotesDeps,
  noteKey: string,
  row: NoteRow,
): Promise<{ path: string[]; text?: string }> {
  const indexed = await deps.index.get(noteKey);
  if (indexed?.path && indexed.path.length > 0) {
    const text = await readOptional(deps.files, indexed.path);
    // 只复用仍属于同一 noteKey 的文件位置；索引过期到别的笔记路径时按标准路径重建
    if (text !== undefined) {
      const doc = parseNoteFile(text);
      const meta = doc ? readNoteMeta(doc) : undefined;
      if (meta && canonicalNoteKey(meta.noteKey) === noteKey) return { path: indexed.path, text };
    }
  }
  return {
    path: buildNoteFilePaths({
      videoTitle: row.title ?? '',
      bvid: row.bvid,
      partTitle: row.title ?? '',
    }).path,
  };
}

/**
 * 索引键一律用 canonical noteKey：旧文件的 frontmatter 可能仍带风格后缀，
 * 直接照抄会在索引里留下与正式条目并存的第二行（UI 表现为两条笔记）。
 */
async function putIndex(
  deps: MigrateNotesDeps,
  meta: NoteFrontmatterMeta,
  path: string[],
  hasBlocks: boolean,
): Promise<void> {
  const canonical = { ...meta, noteKey: canonicalNoteKey(meta.noteKey) };
  await deps.index.put(buildNoteIndexRow(canonical, path, hasBlocks, (deps.now ?? Date.now)()));
}

async function createFromRow(
  deps: MigrateNotesDeps,
  path: string[],
  row: NoteRow,
  noteKey: string,
  options: { force?: boolean } = {},
): Promise<SaveNoteFileResult> {
  const body = row.contentMd ?? '';
  const blocks = rowBlocks(row);
  return deps.files.saveNoteFile(path, {
    content: body,
    meta: metaOfRow(row, noteKey, deps.now ?? Date.now),
    blocks: blocks ?? [],
    ...(options.force ? { force: true } : { expectedRev: 0 }),
  });
}

function failureOf(
  row: NoteRow,
  noteKey: string,
  error: unknown,
  path?: string[],
): MigrationItemResult {
  const code: MigrationItemResult['code'] =
    error instanceof FileServiceError ? error.kind : 'io';
  return {
    rowId: row.id ?? 0,
    noteKey,
    title: row.title ?? '',
    status: 'failed',
    ...(path ? { path } : {}),
    code,
    message: error instanceof Error && error.message ? error.message : String(error),
  };
}

/** 把现有冲突文件整组复制到回收站，返回回收站里的主文件路径 */
async function archiveConflictFile(
  deps: MigrateNotesDeps,
  target: string[],
  text: string,
  sidecarText: string | undefined,
  noteKey: string,
  timestamp: number,
): Promise<string[]> {
  const trashMain = [...trashDirectory(noteKey, timestamp), ...target];
  await deps.files.writeText(trashMain, text);
  if (sidecarText !== undefined) {
    await deps.files.writeText(
      [...trashDirectory(noteKey, timestamp), ...blocksSidecarPath(target)],
      sidecarText,
    );
  }
  return trashMain;
}

async function removeOptional(files: FileService, path: string[]): Promise<void> {
  try {
    await files.remove(path);
  } catch (error) {
    if (!(error instanceof FileServiceError) || error.kind !== 'not-found') throw error;
  }
}

/**
 * 冲突决策优先级：resolveConflict（逐条询问）→ decisions[noteKey] → conflictPolicy → ask。
 * 任何未识别的返回值都按 `ask` 处理，绝不静默覆盖。
 */
async function decideConflict(
  conflict: MigrationConflict,
  options: MigrateNotesOptions,
): Promise<ConflictChoice> {
  if (options.resolveConflict) {
    const choice = await options.resolveConflict(conflict);
    if (isConflictPolicy(choice)) return choice;
    return 'ask';
  }
  const keyed = options.decisions?.[conflict.noteKey];
  if (keyed !== undefined) return keyed;
  return options.conflictPolicy ?? 'ask';
}

/** 迁移保留行：创建、跳过一致文件或按冲突策略处理，单条失败被隔离 */
async function migrateKeptRow(
  deps: MigrateNotesDeps,
  row: NoteRow,
  noteKey: string,
  options: MigrateNotesOptions,
): Promise<{ result: MigrationItemResult; conflict?: MigrationConflict }> {
  let target: string[] | undefined;
  try {
    const resolved = await resolveTargetPath(deps, noteKey, row);
    target = resolved.path;
    const text = resolved.text ?? (await readOptional(deps.files, target));

    if (text === undefined) {
      const saved = await createFromRow(deps, target, row, noteKey);
      await putIndex(deps, saved.meta, target, (rowBlocks(row)?.length ?? 0) > 0);
      return {
        result: {
          rowId: row.id ?? 0,
          noteKey,
          title: row.title ?? '',
          status: 'migrated',
          path: target,
        },
      };
    }

    const sidecarText = await readOptional(deps.files, blocksSidecarPath(target));
    const fileBlocks = blocksOf(sidecarText);
    const doc = parseNoteFile(text);
    const meta = doc ? readNoteMeta(doc) : undefined;

    if (sameContent(doc, meta, fileBlocks, row, noteKey)) {
      await putIndex(deps, meta!, target, (fileBlocks?.length ?? 0) > 0);
      return {
        result: {
          rowId: row.id ?? 0,
          noteKey,
          title: row.title ?? '',
          status: 'skipped-identical',
          path: target,
        },
      };
    }

    const conflict: MigrationConflict = {
      rowId: row.id ?? 0,
      noteKey,
      title: row.title ?? '',
      path: target,
      fileContent: text,
      ...(meta ? { fileMeta: meta } : {}),
      ...(fileBlocks ? { fileBlocks } : {}),
      dexieContent: row.contentMd ?? '',
    };
    const choice = await decideConflict(conflict, options);
    const base = {
      rowId: row.id ?? 0,
      noteKey,
      title: row.title ?? '',
    };

    if (choice === 'ask') {
      return {
        result: {
          ...base,
          status: 'conflict',
          path: target,
          message: '目标文件已存在且内容不一致，等待选择处理方式',
        },
        conflict,
      };
    }

    if (choice === 'keep-file') {
      if (!doc || !meta) {
        return {
          result: {
            ...base,
            status: 'failed',
            path: target,
            code: 'invalid-format',
            message:
              '目标文件不是带 frontmatter 的笔记文件，无法保留并索引；请选择「文件移入回收站后写入」',
          },
        };
      }
      if (meta.noteKey !== noteKey) await deps.index.delete(noteKey);
      await putIndex(deps, meta, target, (fileBlocks?.length ?? 0) > 0);
      return { result: { ...base, status: 'kept-file', path: target } };
    }

    if (choice === 'overwrite') {
      if (!doc || !meta) {
        return {
          result: {
            ...base,
            status: 'failed',
            path: target,
            code: 'invalid-format',
            message:
              '目标文件不是带 frontmatter 的笔记文件，无法覆盖；请选择「文件移入回收站后写入」',
          },
        };
      }
      const saved = await createFromRow(deps, target, row, noteKey, { force: true });
      if (saved.meta.noteKey !== noteKey) await deps.index.delete(noteKey);
      await putIndex(deps, saved.meta, target, (rowBlocks(row)?.length ?? 0) > 0);
      return { result: { ...base, status: 'overwritten', path: target } };
    }

    // trash-file-then-write：先把现有文件整组复制进回收站，再删除并用 Dexie 内容重建
    const timestamp = (deps.now ?? Date.now)();
    const trashPath = await archiveConflictFile(
      deps,
      target,
      text,
      sidecarText,
      noteKey,
      timestamp,
    );
    await deps.files.remove(target);
    if (sidecarText !== undefined) await removeOptional(deps.files, blocksSidecarPath(target));
    const saved = await createFromRow(deps, target, row, noteKey);
    await putIndex(deps, saved.meta, target, (rowBlocks(row)?.length ?? 0) > 0);
    return {
      result: {
        ...base,
        status: 'trashed-file',
        path: target,
        trashPath,
      },
    };
  } catch (error) {
    return { result: failureOf(row, noteKey, error, target) };
  }
}

/** 重复键落选行：写入回收站（已归档且内容一致时不重复写） */
async function migrateDuplicate(
  deps: MigrateNotesDeps,
  row: NoteRow,
  noteKey: string,
  timestamp: number,
): Promise<MigrationItemResult> {
  const base = {
    rowId: row.id ?? 0,
    noteKey,
    title: row.title ?? '',
  };
  let path: string[] | undefined;
  try {
    path = duplicateArchivePath(row, noteKey, timestamp);
    const body = row.contentMd ?? '';
    const blocks = rowBlocks(row);
    const text = await readOptional(deps.files, path);
    const doc = text === undefined ? undefined : parseNoteFile(text);
    const meta = doc ? readNoteMeta(doc) : undefined;
    const mainMatches =
      !!doc && !!meta && canonicalNoteKey(meta.noteKey) === noteKey && doc.body === body;

    let wrote = false;
    if (!mainMatches) {
      const metaToWrite = metaOfRow(row, noteKey, deps.now ?? Date.now);
      const contentHash = computeContentHash({ meta: metaToWrite, body, blocks });
      await deps.files.writeText(
        path,
        serializeNoteFile(createNoteFile({ ...metaToWrite, contentHash }, body)),
      );
      wrote = true;
    }

    if (blocks) {
      const sidecarPath = blocksSidecarPath(path);
      const sidecarText = await readOptional(deps.files, sidecarPath);
      if (!blocksEqual(blocksOf(sidecarText), blocks)) {
        await deps.files.writeText(sidecarPath, serializeBlocksSidecar(blocks));
        wrote = true;
      }
    }

    return {
      ...base,
      status: wrote ? 'trashed-duplicate' : 'skipped-duplicate',
      path,
      trashPath: path,
    };
  } catch (error) {
    return failureOf(row, noteKey, error, path);
  }
}

function compareRowsDesc(a: NoteRow, b: NoteRow): number {
  const updated = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  if (updated !== 0) return updated;
  const rev = (b.rev ?? 1) - (a.rev ?? 1);
  if (rev !== 0) return rev;
  return (a.id ?? 0) - (b.id ?? 0);
}

/**
 * 执行迁移。源行按 noteKey 分组（组间 noteKey 升序，组内保留行在前、落选行按
 * updatedAt 倒序），逐条处理并回调进度；结果与进度顺序一致。
 */
export async function migrateNotes(
  deps: MigrateNotesDeps,
  options: MigrateNotesOptions = {},
): Promise<MigrationReport> {
  const rows = await deps.notes.toArray();
  const groups = new Map<string, NoteRow[]>();
  /** 旧 noteId → noteKey：版本快照与旧同步引用都按它解析 */
  const noteKeys = new Map<number, string>();
  for (const row of rows) {
    const noteKey = makeNoteKey({
      bvid: row.bvid,
      cid: row.cid,
      style: rowStyle(row),
    });
    if (row.id != null) noteKeys.set(row.id, noteKey);
    const group = groups.get(noteKey);
    if (group) group.push(row);
    else groups.set(noteKey, [row]);
  }

  const total = rows.length;
  let done = 0;
  const results: MigrationItemResult[] = [];
  const conflicts: MigrationConflict[] = [];
  const failures: MigrationItemResult[] = [];
  /** 已成功迁移、可从 Dexie 删除的源行；失败与未决冲突行保留作只读迁移源 */
  const migratedRowIds: number[] = [];

  const emit = (result: MigrationItemResult): void => {
    results.push(result);
    if (result.status === 'failed') failures.push(result);
    done += 1;
    options.onProgress?.({
      done,
      total,
      rowId: result.rowId,
      noteKey: result.noteKey,
      title: result.title,
      status: result.status,
    });
  };

  for (const noteKey of [...groups.keys()].sort()) {
    const group = groups.get(noteKey)!.slice().sort(compareRowsDesc);
    const [kept, ...duplicates] = group;
    if (!kept) continue;

    const keptOutcome = await migrateKeptRow(deps, kept, noteKey, options);
    if (keptOutcome.conflict) conflicts.push(keptOutcome.conflict);
    emit(keptOutcome.result);
    const settled = [keptOutcome.result];

    if (duplicates.length > 0) {
      const timestamp = await archiveTimestamp(deps, noteKey);
      for (const duplicate of duplicates) {
        const result = await migrateDuplicate(deps, duplicate, noteKey, timestamp);
        emit(result);
        settled.push(result);
      }
    }

    for (const outcome of settled) {
      if (
        outcome.rowId > 0 &&
        outcome.status !== 'failed' &&
        outcome.status !== 'conflict'
      ) {
        migratedRowIds.push(outcome.rowId);
      }
    }
  }

  const count = (predicate: (result: MigrationItemResult) => boolean): number =>
    results.filter(predicate).length;

  // 笔记文件先落地，再把版本 / 聊天目标 / 同步映射迁到 noteKey
  const references = await migrateNoteReferences(deps, noteKeys);
  // 引用迁完后删除成功行：重跑只处理失败/未决行，避免「复活」已删除笔记
  if (migratedRowIds.length > 0) {
    await deps.notes.bulkDelete(migratedRowIds);
  }

  return {
    total,
    results,
    conflicts,
    failures,
    references,
    counts: {
      written: count(
        (result) =>
          result.status === 'migrated' ||
          result.status === 'overwritten' ||
          result.status === 'trashed-file',
      ),
      skipped: count((result) => result.status === 'skipped-identical'),
      keptFile: count((result) => result.status === 'kept-file'),
      trashed: count((result) => result.status === 'trashed-duplicate'),
      skippedDuplicates: count((result) => result.status === 'skipped-duplicate'),
      conflicts: conflicts.length,
      failed: failures.length,
    },
  };
}
