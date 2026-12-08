/**
 * 文件化 NoteStore：以 noteKey 为身份，正文/blocks/版本信息都在笔记文件里，
 * Dexie `noteIndex` 只做 metadata-only 索引（列表、按 bvid 查找、已落盘状态）。
 *
 * 所有写入都经 FileService 的复合队列 op `saveNoteFile`：
 * 读当前文件 → 校验 `rev + contentHash` → 旧版本进 `.history/` → 合并 frontmatter
 * → 写 sidecar → 写主文件；冲突时携带磁盘上的最新笔记（NoteFileConflictError），
 * 绝不静默覆盖，覆盖（force）时旧文件先进历史。
 */
import type { EntityTable } from 'dexie';
import type { NoteIndexRow } from '../storage/db';
import type { VisualBlock } from '../summarize/types';
import { blocksSidecarPath, parseBlocksSidecar } from './blocksSidecar';
import { FileConflictError, FileServiceError, type FileService } from './fileService';
import {
  parseNoteFile,
  readNoteMeta,
  type NoteFrontmatterMeta,
} from './frontmatter';
import { makeNoteKey } from './noteKey';
import { buildNoteFilePaths } from './safeSegment';
import {
  DEFAULT_NOTE_STYLE,
  type CreateNoteInput,
  type NoteListQuery,
  type NotePatch,
  type NoteRecord,
  type NoteRef,
  type NoteSaveOptions,
  type NoteStore,
} from './types';

/** 文件 CAS 冲突：携带磁盘上的最新笔记（可能缺失，例如文件被外部删除） */
export class NoteFileConflictError extends Error {
  constructor(
    readonly latest: NoteRecord | undefined,
    readonly latestText: string | undefined,
    message = '笔记文件已被其他写入修改（版本冲突）',
  ) {
    super(message);
    this.name = 'NoteFileConflictError';
  }
}

export interface FileNoteStoreDeps {
  files: FileService;
  /** Dexie metadata-only 索引（主键 noteKey） */
  index: EntityTable<NoteIndexRow, 'noteKey'>;
  now?: () => number;
}

function indexRowOf(
  meta: NoteFrontmatterMeta,
  path: string[],
  hasBlocks: boolean,
  indexedAt: number,
): NoteIndexRow {
  return {
    noteKey: meta.noteKey,
    bvid: meta.bvid,
    cid: meta.cid,
    style: meta.style,
    title: meta.title,
    ...(meta.partTitle !== undefined ? { partTitle: meta.partTitle } : {}),
    ...(meta.owner !== undefined ? { owner: meta.owner } : {}),
    ...(meta.cover !== undefined ? { cover: meta.cover } : {}),
    ...(meta.duration !== undefined ? { duration: meta.duration } : {}),
    template: meta.template,
    source: meta.source,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    rev: meta.rev,
    contentHash: meta.contentHash,
    path,
    hasBlocks,
    indexedAt,
  };
}

function toRecord(
  meta: NoteFrontmatterMeta,
  contentMd: string,
  blocks: VisualBlock[] | undefined,
  filePath: string[],
): NoteRecord {
  return {
    noteKey: meta.noteKey,
    bvid: meta.bvid,
    cid: meta.cid,
    style: meta.style,
    title: meta.title,
    ...(meta.partTitle !== undefined ? { partTitle: meta.partTitle } : {}),
    ...(meta.owner !== undefined ? { owner: meta.owner } : {}),
    ...(meta.cover !== undefined ? { cover: meta.cover } : {}),
    ...(meta.duration !== undefined ? { duration: meta.duration } : {}),
    template: meta.template,
    source: meta.source,
    // 本地已落盘；dirty 只表示尚未推送到外部知识库
    dirty: true,
    rev: meta.rev,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    contentHash: meta.contentHash,
    filePath,
    contentMd,
    ...(blocks && blocks.length > 0 ? { blocks } : {}),
  };
}

/** 索引里有、文件读不到时的最小记录（列表只展示元数据，正文留空） */
function metaOnlyRecord(row: NoteIndexRow): NoteRecord {
  return {
    noteKey: row.noteKey,
    bvid: row.bvid,
    cid: row.cid,
    style: row.style,
    title: row.title,
    template: row.template,
    source: row.source,
    dirty: true,
    rev: row.rev,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    contentHash: row.contentHash,
    filePath: row.path,
    contentMd: '',
  };
}

function isNotFound(error: unknown): boolean {
  return error instanceof FileServiceError && error.code === 'not-found';
}

/** 读到的笔记文件 + 对照索引所需的元数据 */
interface LoadedNoteFile {
  record: NoteRecord;
  meta: NoteFrontmatterMeta;
  hasBlocks: boolean;
}

export function createFileNoteStore(deps: FileNoteStoreDeps): NoteStore {
  const { files, index } = deps;
  const now = deps.now ?? Date.now;

  async function readBlocks(path: string[]): Promise<VisualBlock[] | undefined> {
    let text: string;
    try {
      text = await files.readText(blocksSidecarPath(path));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    const blocks = parseBlocksSidecar(text);
    if (blocks === undefined) {
      throw new FileServiceError('io', `可视化块 sidecar 无法解析：${path.join('/')}`);
    }
    return blocks.length > 0 ? blocks : undefined;
  }

  /**
   * 读取文件并对照索引：`indexStale` = 索引里的 rev/contentHash 与文件实际不一致
   * （外部编辑器或其他写入改过文件）。打开笔记时 UI 据此提示可重新加载。
   */
  async function loadNote(row: NoteIndexRow): Promise<LoadedNoteFile> {
    const text = await files.readText(row.path);
    const doc = parseNoteFile(text);
    const meta = doc ? readNoteMeta(doc) : undefined;
    if (!doc || !meta) {
      throw new FileServiceError(
        'io',
        `笔记文件缺少 frontmatter（noteKey/bvid/cid）：${row.path.join('/')}`,
      );
    }
    const blocks = await readBlocks(row.path);
    const record = toRecord(meta, doc.body, blocks, row.path);
    if (row.rev !== meta.rev || row.contentHash !== meta.contentHash) {
      record.indexStale = true;
    }
    return { record, meta, hasBlocks: (blocks?.length ?? 0) > 0 };
  }

  async function loadRecord(row: NoteIndexRow): Promise<NoteRecord> {
    return (await loadNote(row)).record;
  }

  async function latestRecord(
    conflict: FileConflictError,
    path: string[],
  ): Promise<NoteRecord | undefined> {
    if (conflict.latest === undefined) return undefined;
    const doc = parseNoteFile(conflict.latest);
    const meta = doc ? readNoteMeta(doc) : undefined;
    if (!doc || !meta) return undefined;
    let blocks: VisualBlock[] | undefined;
    try {
      blocks = await readBlocks(path);
    } catch {
      blocks = undefined;
    }
    return toRecord(meta, doc.body, blocks, path);
  }

  return {
    async list(query?: NoteListQuery): Promise<NoteRecord[]> {
      const rows = query?.bvid
        ? await index.where('bvid').equals(query.bvid).toArray()
        : await index.orderBy('updatedAt').toArray();
      rows.sort((a, b) => b.updatedAt - a.updatedAt);
      const records = await Promise.all(
        rows.map(async (row) => {
          try {
            return await loadRecord(row);
          } catch {
            // 文件缺失 / 权限不可用：仍按索引返回元数据，正文留空（由 UI 决定是否展示）
            return metaOnlyRecord(row);
          }
        }),
      );
      return records;
    },

    async get(ref: NoteRef): Promise<NoteRecord | undefined> {
      if (typeof ref === 'number') return undefined;
      const row = await index.get(ref);
      if (!row) return undefined;
      try {
        return await loadRecord(row);
      } catch (error) {
        if (isNotFound(error)) return undefined;
        throw error;
      }
    },

    /**
     * 以文件为准重新加载并同步索引：冲突时用户选择「重新加载文件」、
     * 或打开时发现索引落后，都走这里。文件里 noteKey 变了（外部改键）时搬移索引行。
     */
    async reload(ref: NoteRef): Promise<NoteRecord | undefined> {
      if (typeof ref === 'number') return undefined;
      const row = await index.get(ref);
      if (!row) return undefined;
      let loaded: LoadedNoteFile;
      try {
        loaded = await loadNote(row);
      } catch (error) {
        if (isNotFound(error)) return undefined;
        throw error;
      }
      if (loaded.record.indexStale || loaded.meta.noteKey !== row.noteKey) {
        // 重新加载即接受文件为真相：索引跟着文件走
        if (loaded.meta.noteKey !== row.noteKey) await index.delete(row.noteKey);
        await index.put(
          indexRowOf(loaded.meta, row.path, loaded.hasBlocks, now()),
        );
      }
      delete loaded.record.indexStale;
      return loaded.record;
    },

    async create(input: CreateNoteInput): Promise<NoteRecord> {
      const style = input.style ?? DEFAULT_NOTE_STYLE;
      const noteKey = makeNoteKey({ bvid: input.bvid, cid: input.cid, style });
      if (await index.get(noteKey)) {
        throw new Error(`笔记已存在：${noteKey}`);
      }
      const paths = buildNoteFilePaths({
        videoTitle: input.videoTitle ?? input.title,
        bvid: input.bvid,
        partTitle: input.partTitle ?? input.title,
        style,
      });
      const timestamp = now();
      const meta: NoteFrontmatterMeta = {
        noteKey,
        bvid: input.bvid,
        cid: input.cid,
        style,
        title: input.title,
        ...(input.partTitle !== undefined ? { partTitle: input.partTitle } : {}),
        ...(input.owner !== undefined ? { owner: input.owner } : {}),
        ...(input.cover !== undefined ? { cover: input.cover } : {}),
        ...(input.duration !== undefined ? { duration: input.duration } : {}),
        template: input.template ?? 'blank',
        source: input.source ?? 'manual',
        createdAt: timestamp,
        updatedAt: timestamp,
        rev: 1,
        contentHash: '',
      };

      let saved;
      try {
        saved = await files.saveNoteFile(paths.path, {
          content: input.contentMd,
          meta,
          ...(input.blocks !== undefined ? { blocks: input.blocks } : {}),
          expectedRev: 0,
        });
      } catch (error) {
        if (error instanceof FileConflictError) {
          throw new NoteFileConflictError(
            await latestRecord(error, paths.path),
            error.latest,
            '同名笔记文件已被外部创建，未覆盖',
          );
        }
        throw error;
      }

      await index.put(
        indexRowOf(saved.meta, paths.path, (input.blocks?.length ?? 0) > 0, now()),
      );
      return toRecord(
        saved.meta,
        input.contentMd,
        input.blocks && input.blocks.length > 0 ? input.blocks : undefined,
        paths.path,
      );
    },

    async save(
      ref: NoteRef,
      patch: NotePatch,
      options: NoteSaveOptions = {},
    ): Promise<NoteRecord> {
      if (typeof ref === 'number') throw new Error('文件化笔记只接受 noteKey');
      const row = await index.get(ref);
      if (!row) throw new Error(`笔记不存在：${ref}`);

      const style = patch.style ?? row.style;
      const nextKey = makeNoteKey({ bvid: row.bvid, cid: row.cid, style });
      const timestamp = now();
      const metaPatch: Partial<NoteFrontmatterMeta> = {
        noteKey: nextKey,
        style,
        updatedAt: timestamp,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
      };
      // 只给了 expectedRev 时，用索引里的 hash 作为内容基线（与 rev 同时校验）
      const expectedContentHash =
        options.expectedContentHash ??
        (options.expectedRev !== undefined ? row.contentHash : undefined);

      let saved;
      try {
        saved = await files.saveNoteFile(row.path, {
          ...(patch.contentMd !== undefined ? { content: patch.contentMd } : {}),
          meta: metaPatch,
          ...(patch.blocks !== undefined ? { blocks: patch.blocks } : {}),
          ...(options.expectedRev !== undefined ? { expectedRev: options.expectedRev } : {}),
          ...(expectedContentHash !== undefined ? { expectedContentHash } : {}),
          ...(options.force ? { force: true } : {}),
        });
      } catch (error) {
        if (error instanceof FileConflictError) {
          throw new NoteFileConflictError(await latestRecord(error, row.path), error.latest);
        }
        throw error;
      }

      if (nextKey !== row.noteKey) await index.delete(row.noteKey);
      const hasBlocks = patch.blocks !== undefined ? patch.blocks.length > 0 : row.hasBlocks;
      const newRow = indexRowOf(saved.meta, row.path, hasBlocks, now());
      await index.put(newRow);
      return loadRecord(newRow);
    },

    async remove(ref: NoteRef): Promise<void> {
      if (typeof ref === 'number') throw new Error('文件化笔记只接受 noteKey');
      const row = await index.get(ref);
      if (!row) return;
      await files.remove(row.path);
      try {
        await files.remove(blocksSidecarPath(row.path));
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      await index.delete(row.noteKey);
    },
  };
}
