// 身份收敛：旧的 <bvid>-<cid>-<style> 键归一到 <bvid>-<cid>，引用同步改写
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../lib/storage/db';
import { collapseLegacyNoteKeys, collapseLegacyNoteRefs } from '../lib/notes/legacyKeys';
import { canonicalNoteKey, makeNoteKey, parseNoteKey } from '../lib/notes/noteKey';
import { createFileService } from '../lib/notes/fileService';
import { listNoteHistoryVersions } from '../lib/notes/externalState';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';

beforeEach(async () => {
  await Promise.all([
    db.noteIndex.clear(),
    db.chatSessions.clear(),
    db.notionMappings.clear(),
    db.connectorSync.clear(),
    db.pendingNoteWrites.clear(),
  ]);
});

function indexRow(noteKey: string, updatedAt: number) {
  return {
    noteKey,
    bvid: 'BV1a',
    cid: 100,
    style: 'standard' as const,
    title: 't',
    template: 'blank' as const,
    source: 'ai' as const,
    createdAt: 1,
    updatedAt,
    rev: 1,
    contentHash: 'h',
    path: [`${noteKey}.md`],
    hasBlocks: false,
    indexedAt: 1,
  };
}

describe('noteKey 收敛与兼容解析', () => {
  it('新身份只看 bvid+cid，风格不参与', () => {
    expect(makeNoteKey({ bvid: 'BV1a', cid: 100, style: 'brief' })).toBe('BV1a-100');
    expect(parseNoteKey('BV1a-100')).toEqual({ bvid: 'BV1a', cid: 100, style: 'standard' });
    expect(parseNoteKey('BV1a-100-exam')).toEqual({ bvid: 'BV1a', cid: 100, style: 'exam' });
    expect(canonicalNoteKey('BV1a-100-exam')).toBe('BV1a-100');
    // 旧的「分配新键」副本也归一到正式身份，扫描时按重复文件处理
    expect(canonicalNoteKey('BV1a-100~2')).toBe('BV1a-100');
  });
});

describe('collapseLegacyNoteKeys', () => {
  it('同一分P多行旧索引合并为一行 canonical，保留最近更新', async () => {
    await db.noteIndex.put(indexRow('BV1a-100-standard', 1));
    await db.noteIndex.put(indexRow('BV1a-100-exam', 5));

    const result = await collapseLegacyNoteKeys(db.noteIndex);

    expect(result.renamed).toBe(1);
    expect(result.dropped).toBe(1);
    const rows = await db.noteIndex.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.noteKey).toBe('BV1a-100');
    expect(rows[0]!.updatedAt).toBe(5);
  });

  it('已有 canonical 行时优先保留它，删除旧风格行', async () => {
    await db.noteIndex.put(indexRow('BV1a-100', 2));
    await db.noteIndex.put(indexRow('BV1a-100-exam', 9));

    await collapseLegacyNoteKeys(db.noteIndex);

    const rows = await db.noteIndex.toArray();
    expect(rows.map((r) => r.noteKey)).toEqual(['BV1a-100']);
    expect(rows[0]!.updatedAt).toBe(2);
  });

  it('幂等：再跑一次不产生变化', async () => {
    await db.noteIndex.put(indexRow('BV1a-100-standard', 1));
    await collapseLegacyNoteKeys(db.noteIndex);
    const before = await db.noteIndex.toArray();
    const again = await collapseLegacyNoteKeys(db.noteIndex);
    expect(again).toEqual({ renamed: 0, dropped: 0 });
    expect(await db.noteIndex.toArray()).toEqual(before);
  });
});

describe('collapseLegacyNoteRefs', () => {
  it('聊天目标、待写队列、Notion/连接器映射的旧键都被改写并去重', async () => {
    await db.chatSessions.put({
      id: 's1',
      bvid: 'BV1a',
      cid: 100,
      targetNoteKey: 'BV1a-100-standard',
    } as never);
    await db.pendingNoteWrites.put({
      noteKey: 'BV1a-100-exam',
      chatEntryId: 'c1',
      turnId: 't1',
      createdAt: 1,
    });
    await db.notionMappings.put({
      noteId: undefined,
      noteKey: 'BV1a-100-standard',
      lastSyncedAt: 1,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    } as never);
    await db.notionMappings.put({
      noteId: undefined,
      noteKey: 'BV1a-100-exam',
      lastSyncedAt: 5,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    } as never);
    await db.connectorSync.put({
      noteKey: 'BV1a-100-brief',
      connectorId: 'obsidian',
      lastSyncedAt: 3,
      syncStatus: 'synced',
    } as never);

    const result = await collapseLegacyNoteRefs(db);

    expect(result.dropped).toBe(1);
    expect((await db.chatSessions.get('s1'))!.targetNoteKey).toBe('BV1a-100');
    expect((await db.pendingNoteWrites.toArray())[0]!.noteKey).toBe('BV1a-100');
    const notions = await db.notionMappings.toArray();
    expect(notions).toHaveLength(1);
    expect(notions[0]!.noteKey).toBe('BV1a-100');
    expect(notions[0]!.lastSyncedAt).toBe(5);
    const connectors = await db.connectorSync.toArray();
    expect(connectors[0]!.noteKey).toBe('BV1a-100');
  });
});

describe('旧键的历史目录仍可列出', () => {
  it('`.history/<旧键>/` 的快照归到 canonical 笔记下', async () => {
    const dir = fakeDirectoryHandle({
      children: {
        '.history': fakeDirectoryHandle({
          name: '.history',
          children: {
            'BV1a-100-exam': fakeDirectoryHandle({
              name: 'BV1a-100-exam',
              files: {
                '500-1.md': 'v1',
                '600-2.md': 'v2',
              },
            }),
          },
        }),
      },
    });

    const versions = await listNoteHistoryVersions(
      createFileService({ getDirectory: async () => dir }),
      'BV1a-100',
    );

    expect(versions.map((v) => v.name)).toEqual(['600-2.md', '500-1.md']);
    expect(versions.every((v) => v.noteKey === 'BV1a-100')).toBe(true);
  });
});
