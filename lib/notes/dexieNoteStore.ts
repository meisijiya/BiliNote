/**
 * NoteStore 的 Dexie 适配器：当前唯一真实实现。
 *
 * 存储访问全部由 deps 注入（表 + 事务 + 学习事件），因此测试可换用 fake-indexeddb、
 * 独立 Dexie 库或内存实现；后续文件化实现只需替换本适配器，不改调用方。
 *
 * 行为与既有笔记路径保持一致：内容变化写版本（最近 10 版）、rev 乐观锁、
 * 保存标记 dirty、删除同时清理版本与同步映射。
 */
import type { EntityTable } from 'dexie';
import { isNoteStyle } from '../summarize/style';
import type {
  ConnectorSyncRow,
  NoteRow,
  NoteVersionRow,
  NotionMappingRow,
} from '../storage/db';
import { makeNoteKey } from './noteKey';
import {
  DEFAULT_NOTE_STYLE,
  NoteConflictError,
  type NoteIdentity,
  type NoteListQuery,
  type NotePatch,
  type NoteRecord,
  type NoteRef,
  type NoteSaveOptions,
  type NoteStore,
} from './types';

const NOTE_VERSIONS_KEEP = 10;

export interface DexieNoteStoreDeps {
  notes: EntityTable<NoteRow, 'id'>;
  noteVersions: EntityTable<NoteVersionRow, 'id'>;
  notionMappings: EntityTable<NotionMappingRow, 'id'>;
  connectorSync: EntityTable<ConnectorSyncRow, 'id'>;
  /** 事务边界由调用方提供，便于测试替换；适配器只声明对上述表的读写 */
  runTransaction: <T>(fn: () => Promise<T>) => Promise<T>;
  /** 创建笔记时记录一条学习事件（与既有行为一致） */
  recordStudyEvent: (input: {
    key: string;
    kind: 'note';
    bvid: string;
    cid: number;
  }) => Promise<void>;
  now?: () => number;
}

function styleOf(row: Pick<NoteRow, 'style'>): NoteRecord['style'] {
  return row.style ?? DEFAULT_NOTE_STYLE;
}

function toRecord(row: NoteRow): NoteRecord {
  const style = styleOf(row);
  return {
    id: row.id,
    noteKey: makeNoteKey({ bvid: row.bvid, cid: row.cid, style }),
    bvid: row.bvid,
    cid: row.cid,
    style,
    title: row.title,
    contentMd: row.contentMd,
    template: row.template,
    source: row.source,
    blocks: row.blocks,
    dirty: row.dirty,
    rev: row.rev ?? 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 从 noteKey 还原身份；bvid 自身可能含连字符，所以从右往左切 */
function parseNoteKey(key: string): NoteIdentity | undefined {
  const segments = key.split('-');
  if (segments.length < 3) return undefined;
  const style = segments[segments.length - 1];
  const cidRaw = segments[segments.length - 2];
  const bvid = segments.slice(0, -2).join('-');
  const cid = Number(cidRaw);
  if (!bvid || !Number.isInteger(cid) || !isNoteStyle(style)) return undefined;
  return { bvid, cid, style };
}

async function findRow(
  notes: EntityTable<NoteRow, 'id'>,
  ref: NoteRef,
): Promise<NoteRow | undefined> {
  if (typeof ref === 'number') return notes.get(ref);
  const identity = parseNoteKey(ref);
  if (!identity) return undefined;
  const rows = await notes.where('bvid').equals(identity.bvid).toArray();
  // 旧行可能没有 style 字段，按 standard 匹配；重复键取最近更新的一条
  return rows
    .filter((row) => styleOf(row) === identity.style)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

export function createDexieNoteStore(deps: DexieNoteStoreDeps): NoteStore {
  const { notes, noteVersions, notionMappings, connectorSync, runTransaction } = deps;
  const now = deps.now ?? Date.now;

  return {
    async list(query?: NoteListQuery): Promise<NoteRecord[]> {
      const rows = query?.bvid
        ? await notes.where('bvid').equals(query.bvid).sortBy('updatedAt')
        : await notes.orderBy('updatedAt').toArray();
      return rows.reverse().map(toRecord);
    },

    async get(ref: NoteRef): Promise<NoteRecord | undefined> {
      const row = await findRow(notes, ref);
      return row ? toRecord(row) : undefined;
    },

    /** Dexie 是唯一存储，读到的就是索引本身；等价于 get */
    async reload(ref: NoteRef): Promise<NoteRecord | undefined> {
      const row = await findRow(notes, ref);
      return row ? toRecord(row) : undefined;
    },

    async create(input): Promise<NoteRecord> {
      const timestamp = now();
      const style = input.style ?? DEFAULT_NOTE_STYLE;
      const row: Omit<NoteRow, 'id'> = {
        bvid: input.bvid,
        cid: input.cid,
        title: input.title,
        contentMd: input.contentMd,
        template: input.template ?? 'blank',
        source: input.source ?? 'manual',
        style,
        blocks: input.blocks,
        dirty: true,
        rev: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const id = await runTransaction(async () => {
        const noteId = (await notes.add(row)) as number;
        await noteVersions.add({
          noteId,
          contentMd: row.contentMd,
          createdAt: timestamp,
        });
        return noteId;
      });
      await deps.recordStudyEvent({
        key: `note:${id}`,
        kind: 'note',
        bvid: row.bvid,
        cid: row.cid,
      });
      return toRecord({ ...row, id });
    },

    async save(
      ref: NoteRef,
      patch: NotePatch,
      options: NoteSaveOptions = {},
    ): Promise<NoteRecord> {
      return runTransaction(async () => {
        const existing = await findRow(notes, ref);
        if (!existing?.id) throw new Error('笔记不存在');
        const id = existing.id;
        const currentRev = existing.rev ?? 1; // 升级前的旧行按 1 处理
        if (options.expectedRev !== undefined && currentRev !== options.expectedRev) {
          throw new NoteConflictError(toRecord(existing));
        }
        const timestamp = now();
        const contentChanged =
          patch.contentMd !== undefined && patch.contentMd !== existing.contentMd;
        const changes: Partial<NoteRow> = {
          ...patch,
          dirty: true,
          updatedAt: timestamp,
          rev: currentRev + 1,
        };
        await notes.update(id, changes);
        if (contentChanged) {
          await noteVersions.add({
            noteId: id,
            contentMd: patch.contentMd!,
            createdAt: timestamp,
          });
          const versions = await noteVersions.where('noteId').equals(id).sortBy('createdAt');
          const excess = versions.length - NOTE_VERSIONS_KEEP;
          if (excess > 0) {
            await noteVersions.bulkDelete(versions.slice(0, excess).map((v) => v.id!));
          }
        }
        return toRecord({ ...existing, ...changes });
      });
    },

    async remove(ref: NoteRef): Promise<void> {
      const row = await findRow(notes, ref);
      if (!row?.id) return;
      const id = row.id;
      await runTransaction(async () => {
        await notes.delete(id);
        await noteVersions.where('noteId').equals(id).delete();
        await notionMappings.where('noteId').equals(id).delete();
        await connectorSync.where('noteId').equals(id).delete();
      });
    },
  };
}
