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
import { buildNoteIndexRow } from './noteIndexRow';
import { canonicalNoteKey, makeNoteKey } from './noteKey';
import { buildNoteFilePaths } from './safeSegment';
import { moveNoteToTrash } from './trash';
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
  readonly kind = 'conflict' as const;
  readonly userMessage: string;

  constructor(
    readonly latest: NoteRecord | undefined,
    readonly latestText: string | undefined,
    message = '笔记文件已被其他写入修改（版本冲突）',
  ) {
    super(message);
    this.name = 'NoteFileConflictError';
    this.userMessage = message;
  }
}

/** 笔记创建/保存前的身份校验错误：UI 只依赖 kind + userMessage 展示 */
export class NoteStoreError extends Error {
  readonly kind: 'already-exists' | 'not-found';
  readonly userMessage: string;

  constructor(kind: 'already-exists' | 'not-found', message: string) {
    super(message);
    this.name = 'NoteStoreError';
    this.kind = kind;
    this.userMessage = message;
  }
}

export interface FileNoteStoreDeps {
  files: FileService;
  /** Dexie metadata-only 索引（主键 noteKey） */
  index: EntityTable<NoteIndexRow, 'noteKey'>;
  now?: () => number;
}

function toRecord(
  meta: NoteFrontmatterMeta,
  contentMd: string,
  blocks: VisualBlock[] | undefined,
  filePath: string[],
  noteKey: string,
): NoteRecord {
  return {
    noteKey,
    bvid: meta.bvid,
    cid: meta.cid,
    style: meta.style,
    title: meta.title,
    ...(meta.partTitle !== undefined ? { partTitle: meta.partTitle } : {}),
    ...(meta.owner !== undefined ? { owner: meta.owner } : {}),
    ...(meta.cover !== undefined ? { cover: meta.cover } : {}),
    ...(meta.duration !== undefined ? { duration: meta.duration } : {}),
    ...(meta.modelId !== undefined ? { modelId: meta.modelId } : {}),
    ...(meta.reasoningEffort !== undefined
      ? { reasoningEffort: meta.reasoningEffort }
      : {}),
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
    ...(row.modelId !== undefined ? { modelId: row.modelId } : {}),
    ...(row.reasoningEffort !== undefined
      ? { reasoningEffort: row.reasoningEffort }
      : {}),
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
    // 身份以索引行为准：旧文件的 frontmatter 可能还是带风格的旧键，
    // 读取时不能让旧键泄漏到调用方（否则后续 save 会查不到索引）。
    const record = toRecord(meta, doc.body, blocks, row.path, row.noteKey);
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
    return toRecord(meta, doc.body, blocks, path, canonicalNoteKey(meta.noteKey));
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
      const row = await index.get(canonicalNoteKey(ref));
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
      const row = await index.get(canonicalNoteKey(ref));
      if (!row) return undefined;
      let loaded: LoadedNoteFile;
      try {
        loaded = await loadNote(row);
      } catch (error) {
        if (isNotFound(error)) return undefined;
        throw error;
      }
      // 文件里的键可能是旧格式（带风格）或外部改过：先归一，再决定是否搬移索引行；
      // 重新加载即接受文件为真相，但身份始终是 bvid-cid。
      const fileKey = canonicalNoteKey(loaded.meta.noteKey);
      if (loaded.record.indexStale || fileKey !== row.noteKey) {
        if (fileKey !== row.noteKey) await index.delete(row.noteKey);
        await index.put(
          buildNoteIndexRow(
            { ...loaded.meta, noteKey: fileKey },
            row.path,
            loaded.hasBlocks,
            now(),
          ),
        );
        loaded.record.noteKey = fileKey;
      }
      delete loaded.record.indexStale;
      return loaded.record;
    },

    async create(input: CreateNoteInput): Promise<NoteRecord> {
      const style = input.style ?? DEFAULT_NOTE_STYLE;
      const noteKey = makeNoteKey({ bvid: input.bvid, cid: input.cid, style });
      if (await index.get(noteKey)) {
        throw new NoteStoreError('already-exists', `笔记已存在：${noteKey}`);
      }
      const paths = buildNoteFilePaths({
        videoTitle: input.videoTitle ?? input.title,
        bvid: input.bvid,
        partTitle: input.partTitle ?? input.title,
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
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
        ...(input.reasoningEffort !== undefined
          ? { reasoningEffort: input.reasoningEffort }
          : {}),
        template: input.template ?? 'blank',
        source: input.source ?? 'manual',
        createdAt: timestamp,
        updatedAt: timestamp,
        rev: 1,
        contentHash: '',
      };

      let saved;
      let finalPath = paths.path;
      // 目标文件名可能被别的笔记/外部文件占用（尤其分P标题清洗后同名）：
      // 身份由 noteKey 决定，换一个带序号的文件名继续写，绝不覆盖别人的文件。
      for (let attempt = 0; ; attempt += 1) {
        try {
          saved = await files.saveNoteFile(finalPath, {
            content: input.contentMd,
            meta,
            ...(input.blocks !== undefined ? { blocks: input.blocks } : {}),
            expectedRev: 0,
          });
          break;
        } catch (error) {
          // 冲突：目标文件已存在；invalid-request：目标文件没有 BiliNote frontmatter
          const isCollision =
            error instanceof FileConflictError ||
            (error instanceof FileServiceError && error.code === 'invalid-request');
          if (!isCollision) throw error;
          const latest = error instanceof FileConflictError ? error.latest : undefined;
          const existingDoc = latest ? parseNoteFile(latest) : undefined;
          const existingMeta = existingDoc ? readNoteMeta(existingDoc) : undefined;
          const sameIdentity =
            existingMeta !== undefined &&
            canonicalNoteKey(existingMeta.noteKey) === noteKey;
          if (sameIdentity && error instanceof FileConflictError && existingMeta) {
            // 磁盘上就是这份笔记，但索引丢失（外部创建/清空索引/上次半途失败）：
            // 先按文件重建索引，再用 force 覆盖（旧版本由文件服务写入 .history/）。
            await index.put(
              buildNoteIndexRow(
                { ...existingMeta, noteKey },
                finalPath,
                (input.blocks?.length ?? 0) > 0,
                now(),
              ),
            );
            saved = await files.saveNoteFile(finalPath, {
              content: input.contentMd,
              meta: { ...meta, createdAt: existingMeta.createdAt },
              ...(input.blocks !== undefined ? { blocks: input.blocks } : {}),
              expectedRev: existingMeta.rev,
              force: true,
            });
            break;
          }
          if (sameIdentity) {
            throw new NoteFileConflictError(
              undefined,
              latest,
              '同名笔记文件已被外部创建，且无法解析其 frontmatter，未覆盖',
            );
          }
          if (attempt >= 5) {
            throw new FileServiceError(
              'already-exists',
              `同名笔记文件过多，无法写入：${finalPath.join('/')}`,
            );
          }
          const stem = (finalPath[finalPath.length - 1] ?? '').replace(/\.md$/i, '');
          finalPath = [finalPath[0]!, `${stem} (${attempt + 2}).md`];
        }
      }

      await index.put(
        buildNoteIndexRow(saved.meta, finalPath, (input.blocks?.length ?? 0) > 0, now()),
      );
      return toRecord(
        saved.meta,
        input.contentMd,
        input.blocks && input.blocks.length > 0 ? input.blocks : undefined,
        finalPath,
        noteKey,
      );
    },

    async save(
      ref: NoteRef,
      patch: NotePatch,
      options: NoteSaveOptions = {},
    ): Promise<NoteRecord> {
      const row = await index.get(canonicalNoteKey(ref));
      if (!row) throw new NoteStoreError('not-found', `笔记不存在：${ref}`);

      const style = patch.style ?? row.style;
      // 身份只由 bvid+cid 决定：改风格只更新元数据，不重键、不新建文件。
      const nextKey = row.noteKey;
      const timestamp = now();
      const metaPatch: Partial<NoteFrontmatterMeta> = {
        noteKey: nextKey,
        style,
        updatedAt: timestamp,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
        ...(patch.reasoningEffort !== undefined
          ? { reasoningEffort: patch.reasoningEffort }
          : {}),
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

      const hasBlocks = patch.blocks !== undefined ? patch.blocks.length > 0 : row.hasBlocks;
      const newRow = buildNoteIndexRow(saved.meta, row.path, hasBlocks, now());
      await index.put(newRow);
      return loadRecord(newRow);
    },

    async remove(ref: NoteRef): Promise<void> {
      const row = await index.get(canonicalNoteKey(ref));
      if (!row) return;
      // 整组（正文 + sidecar + 历史）移入回收站；移动失败时索引保持不动
      await moveNoteToTrash({ files, index, now }, { noteKey: row.noteKey, path: row.path });
    },
  };
}
