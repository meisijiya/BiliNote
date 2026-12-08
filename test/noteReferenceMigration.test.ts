// T8：旧版本 → .history 快照、聊天目标与外部同步映射 → noteKey、studyEvents 不变
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FileServiceError,
  createFileService,
  type FileService,
} from '../lib/notes/fileService';
import { HISTORY_DIR } from '../lib/notes/history';
import { migrateNotes } from '../lib/notes/migrate';
import {
  migrateChatTargets,
  migrateNoteVersions,
  migrateSyncMappings,
  type ReferenceDeps,
} from '../lib/notes/migrateReferences';
import { makeNoteKey } from '../lib/notes/noteKey';
import { db, type NoteRow } from '../lib/storage/db';
import type { ChatSession } from '../lib/chat/types';
import {
  fakeDirectoryHandle,
  fakeFileHandle,
  type FakeDirectoryHandle,
  type FakeFileHandle,
} from './fakeDirectoryHandle';

let dir: FakeDirectoryHandle;
let files: FileService;

beforeEach(async () => {
  dir = fakeDirectoryHandle();
  files = createFileService({ getDirectory: async () => dir });
  await Promise.all([
    db.notes.clear(),
    db.noteVersions.clear(),
    db.noteIndex.clear(),
    db.chatSessions.clear(),
    db.notionMappings.clear(),
    db.connectorSync.clear(),
    db.studyEvents.clear(),
  ]);
});

function deps(service: FileService = files): ReferenceDeps & { index: typeof db.noteIndex } {
  return {
    notes: db.notes,
    noteVersions: db.noteVersions,
    chatSessions: db.chatSessions,
    notionMappings: db.notionMappings,
    connectorSync: db.connectorSync,
    index: db.noteIndex,
    files: service,
  };
}

let seq = 0;

async function seedNote(overrides: Partial<NoteRow> = {}): Promise<NoteRow> {
  seq += 1;
  const base: Omit<NoteRow, 'id'> = {
    bvid: 'BV1a',
    cid: 100 + seq,
    title: `课程 ${seq}`,
    contentMd: `# 正文 ${seq}`,
    template: 'blank',
    source: 'manual',
    dirty: true,
    rev: 1,
    createdAt: 1_000 + seq,
    updatedAt: 2_000 + seq,
    ...overrides,
  };
  const id = (await db.notes.add(base)) as number;
  return { ...base, id };
}

function noteKeyOf(note: Pick<NoteRow, 'bvid' | 'cid' | 'style'>): string {
  return makeNoteKey({ bvid: note.bvid, cid: note.cid, style: note.style ?? 'standard' });
}

function directoryAt(path: readonly string[]): FakeDirectoryHandle {
  let current = dir;
  for (const segment of path) {
    const next = current.children.get(segment);
    if (!next) throw new Error(`目录不存在：${path.join('/')}`);
    current = next;
  }
  return current;
}

function historyFiles(noteKey: string): FakeFileHandle[] {
  const history = dir.children.get(HISTORY_DIR);
  const noteDir = history?.children.get(noteKey);
  return noteDir ? [...noteDir.files.values()] : [];
}

function totalWrites(directory: FakeDirectoryHandle = dir): number {
  let total = 0;
  for (const file of directory.files.values()) total += file.writableCount;
  for (const child of directory.children.values()) total += totalWrites(child);
  return total;
}

async function seedVersion(noteId: number, contentMd: string, createdAt: number) {
  const id = (await db.noteVersions.add({ noteId, contentMd, createdAt })) as number;
  return { id, noteId, contentMd, createdAt };
}

describe('旧 noteVersions → .history/', () => {
  it('按 createdAt 升序补 rev 写快照，只保留最近 10 版', async () => {
    const note = await seedNote();
    for (let i = 1; i <= 12; i += 1) {
      await seedVersion(note.id!, `# 版本 ${i}`, 1_000 + i);
    }

    const report = await migrateNoteVersions(deps());

    expect(report.counts).toMatchObject({ migrated: 12, skipped: 0, failed: 0, pruned: 2 });
    const names = historyFiles(noteKeyOf(note)).map((file) => file.name);
    expect(names).toEqual([
      '1003-3.md',
      '1004-4.md',
      '1005-5.md',
      '1006-6.md',
      '1007-7.md',
      '1008-8.md',
      '1009-9.md',
      '1010-10.md',
      '1011-11.md',
      '1012-12.md',
    ]);
    expect(historyFiles(noteKeyOf(note))[0]!.content).toBe('# 版本 3');
    // 旧表保留到 T16，迁移不删行
    expect(await db.noteVersions.count()).toBe(12);
  });

  it('同一 createdAt 的多版按顺序补 rev，不互相覆盖', async () => {
    const note = await seedNote();
    await seedVersion(note.id!, '# 第一版', 5_000);
    await seedVersion(note.id!, '# 第二版', 5_000);

    const report = await migrateNoteVersions(deps());

    expect(report.counts.migrated).toBe(2);
    const names = historyFiles(noteKeyOf(note)).map((file) => file.name);
    expect(names).toEqual(['5000-1.md', '5000-2.md']);
    expect(historyFiles(noteKeyOf(note))[1]!.content).toBe('# 第二版');
  });

  it('幂等重跑：同内容快照只记跳过，不重写文件', async () => {
    const note = await seedNote();
    for (let i = 1; i <= 3; i += 1) {
      await seedVersion(note.id!, `# 版本 ${i}`, 2_000 + i);
    }

    const first = await migrateNoteVersions(deps());
    const writesAfterFirst = totalWrites();
    const second = await migrateNoteVersions(deps());

    expect(first.counts.migrated).toBe(3);
    expect(second.counts).toMatchObject({ migrated: 0, skipped: 3, failed: 0 });
    expect(totalWrites()).toBe(writesAfterFirst);
    expect(historyFiles(noteKeyOf(note))).toHaveLength(3);
  });

  it('同名历史文件内容不同（外部占用）时顺延 rev，不覆盖', async () => {
    const note = await seedNote();
    const noteKey = noteKeyOf(note);
    const history = dir.children.get(HISTORY_DIR) ?? fakeDirectoryHandle({ name: HISTORY_DIR });
    dir.children.set(HISTORY_DIR, history);
    const noteDir = fakeDirectoryHandle({ name: noteKey });
    history.children.set(noteKey, noteDir);
    noteDir.files.set('3001-1.md', fakeFileHandle('3001-1.md', '# 别人的快照'));
    await seedVersion(note.id!, '# 我的快照', 3_001);

    const report = await migrateNoteVersions(deps());

    expect(report.counts.migrated).toBe(1);
    expect(noteDir.files.get('3001-1.md')!.content).toBe('# 别人的快照');
    expect(noteDir.files.get('3001-2.md')!.content).toBe('# 我的快照');
  });

  it('笔记已不存在时跳过并说明原因', async () => {
    await seedVersion(999, '# 孤儿版本', 1_000);

    const report = await migrateNoteVersions(deps());

    expect(report.counts).toMatchObject({ migrated: 0, skipped: 1, failed: 0 });
    expect(report.skipped[0]!.message).toContain('999');
    expect(historyFiles('anything')).toHaveLength(0);
  });

  it('写入失败进 failures，源行不动，重跑即可重试', async () => {
    const note = await seedNote();
    await seedVersion(note.id!, '# 版本 A', 4_000);
    const flaky: FileService = {
      ...files,
      writeText: async (path, content) => {
        const label = typeof path === 'string' ? path : path.join('/');
        if (label.startsWith(`${HISTORY_DIR}/`)) {
          throw new FileServiceError('io', '磁盘写入失败');
        }
        await files.writeText(path, content);
      },
    };

    const failed = await migrateNoteVersions(deps(flaky));
    expect(failed.counts.failed).toBe(1);
    expect(failed.failures[0]!.message).toContain('io');
    expect(historyFiles(noteKeyOf(note))).toHaveLength(0);
    expect(await db.noteVersions.count()).toBe(1);

    const retry = await migrateNoteVersions(deps());
    expect(retry.counts.migrated).toBe(1);
    expect(historyFiles(noteKeyOf(note))).toHaveLength(1);
  });
});

describe('聊天目标迁移', () => {
  async function seedSession(overrides: Partial<ChatSession>): Promise<ChatSession> {
    const now = Date.now();
    const session: ChatSession = {
      id: crypto.randomUUID(),
      bvid: 'BV1a',
      cid: 1,
      autoRecord: true,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
    await db.chatSessions.add(session);
    return session;
  }

  it('能解析的会话补 targetNoteKey，旧 targetNoteId 保留', async () => {
    const note = await seedNote();
    const session = await seedSession({ cid: note.cid, targetNoteId: note.id! });

    const report = await migrateChatTargets(deps());

    expect(report.counts.migrated).toBe(1);
    const next = await db.chatSessions.get(session.id);
    expect(next?.targetNoteKey).toBe(noteKeyOf(note));
    expect(next?.targetNoteId).toBe(note.id);
  });

  it('目标笔记不存在时标记为无目标，不猜 noteKey', async () => {
    const session = await seedSession({ targetNoteId: 999 });

    const report = await migrateChatTargets(deps());

    expect(report.counts).toMatchObject({ migrated: 0, skipped: 1, failed: 0 });
    expect(report.skipped[0]!.message).toContain('999');
    const next = await db.chatSessions.get(session.id);
    expect(next?.targetNoteKey).toBeUndefined();
    expect(next?.targetNoteId).toBeUndefined();
  });

  it('没有目标与已迁移的会话都记跳过，重跑幂等', async () => {
    const note = await seedNote();
    await seedSession({ cid: note.cid, targetNoteId: note.id! });
    await seedSession({ cid: 2, targetNoteKey: 'BV1a-2-standard' });
    await seedSession({ cid: 3 });

    const first = await migrateChatTargets(deps());
    const second = await migrateChatTargets(deps());

    expect(first.counts.migrated).toBe(1);
    expect(second.counts).toMatchObject({ migrated: 0, skipped: 3 });
  });
});

describe('外部同步映射迁移与去重', () => {
  it('notion 映射保留 lastSyncedAt 最新一行，其余删除并列出', async () => {
    const note = await seedNote();
    const noteKey = noteKeyOf(note);
    const older = await db.notionMappings.add({
      noteId: note.id!,
      lastSyncedAt: 10,
      notionLastEditedTime: 't10',
      syncStatus: 'synced',
    });
    const newest = await db.notionMappings.add({
      noteId: note.id!,
      lastSyncedAt: 30,
      notionLastEditedTime: 't30',
      syncStatus: 'synced',
    });
    const middle = await db.notionMappings.add({
      noteId: note.id!,
      lastSyncedAt: 20,
      notionLastEditedTime: 't20',
      syncStatus: 'synced',
    });
    const orphan = await db.notionMappings.add({
      noteId: 999,
      lastSyncedAt: 5,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    });

    const report = await migrateSyncMappings(deps());

    const rows = await db.notionMappings.toArray();
    // 无法解析 noteKey 的孤儿行保持原样（跳过，不删），其余同 noteKey 行合并
    expect(rows.map((row) => row.id).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
      [newest, orphan].sort((a, b) => (a ?? 0) - (b ?? 0)),
    );
    expect(rows.find((row) => row.id === newest)?.noteKey).toBe(noteKey);
    expect(report.counts).toMatchObject({ removed: 2 });
    const kept = report.results.find((item) => item.id === newest);
    expect(kept?.removedIds).toEqual([older, middle]);
    expect(report.skipped.some((item) => item.id === orphan)).toBe(true);
    expect(report.results.find((item) => item.id === older)?.status).toBe('skipped');
  });

  it('connector 映射按 noteKey + connectorId 去重', async () => {
    const note = await seedNote();
    const noteKey = noteKeyOf(note);
    const c1Old = await db.connectorSync.add({
      noteId: note.id!,
      connectorId: 'c1',
      externalId: 'doc-old',
      lastSyncedAt: 5,
      syncStatus: 'synced',
    });
    const c1New = await db.connectorSync.add({
      noteId: note.id!,
      connectorId: 'c1',
      externalId: 'doc-new',
      lastSyncedAt: 25,
      syncStatus: 'synced',
    });
    const c2 = await db.connectorSync.add({
      noteId: note.id!,
      connectorId: 'c2',
      externalId: 'doc-2',
      lastSyncedAt: 7,
      syncStatus: 'synced',
    });

    const report = await migrateSyncMappings(deps());

    const rows = await db.connectorSync.toArray();
    expect(rows.map((row) => row.id).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
      [c1New, c2].sort((a, b) => (a ?? 0) - (b ?? 0)),
    );
    expect(rows.every((row) => row.noteKey === noteKey)).toBe(true);
    expect(rows.find((row) => row.id === c1New)?.externalId).toBe('doc-new');
    expect(report.counts.removed).toBe(1);
    expect(report.results.find((item) => item.id === c1Old)?.message).toContain('合并');
  });

  it('重跑不重复删除，已迁移行记跳过', async () => {
    const note = await seedNote();
    await db.notionMappings.add({
      noteId: note.id!,
      lastSyncedAt: 1,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    });

    const first = await migrateSyncMappings(deps());
    const second = await migrateSyncMappings(deps());

    expect(first.counts.migrated).toBe(1);
    expect(second.counts).toMatchObject({ migrated: 0, skipped: 1, removed: 0 });
  });
});

describe('migrateNotes 整合与 studyEvents', () => {
  it('一次调用同时迁笔记文件、版本、聊天目标与映射，报告分区可见', async () => {
    const note = await seedNote({ title: '课程甲' });
    const noteKey = noteKeyOf(note);
    await seedVersion(note.id!, '# 旧版', 1_500);
    const session: ChatSession = {
      id: crypto.randomUUID(),
      bvid: note.bvid,
      cid: note.cid,
      autoRecord: true,
      targetNoteId: note.id!,
      createdAt: 1,
      updatedAt: 1,
    };
    await db.chatSessions.add(session);
    await db.connectorSync.add({
      noteId: note.id!,
      connectorId: 'c1',
      externalId: 'doc',
      lastSyncedAt: 1,
      syncStatus: 'synced',
    });

    const report = await migrateNotes(deps());

    expect(report.counts.written).toBe(1);
    expect(report.references.versions.counts.migrated).toBe(1);
    expect(report.references.chatTargets.counts.migrated).toBe(1);
    expect(report.references.mappings.counts.migrated).toBe(1);
    expect(historyFiles(noteKey)).toHaveLength(1);
    expect((await db.chatSessions.get(session.id))?.targetNoteKey).toBe(noteKey);
    expect((await db.connectorSync.toArray())[0]!.noteKey).toBe(noteKey);
    expect(await db.noteIndex.get(noteKey)).toBeTruthy();
  });

  it('studyEvents 不改键、不重写', async () => {
    const note = await seedNote();
    await seedVersion(note.id!, '# 旧版', 1_500);
    const before = {
      day: '2026-01-02',
      kind: 'note' as const,
      bvid: note.bvid,
      cid: note.cid,
      key: `note:${note.id}`,
      createdAt: 42,
    };
    await db.studyEvents.add(before);

    await migrateNotes(deps());

    const events = await db.studyEvents.toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject(before);
  });
});
