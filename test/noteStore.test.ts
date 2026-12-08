// 未绑定目录时的迁移预览：notes 表只读，写入一律失败；新写入只走文件化 NoteStore
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('wxt/browser', async () => (await import('./mockBrowser')).createBrowserMock());

import { db, type NoteRow } from '../lib/storage';
import { listLegacyPreviewNotes, noteStore } from '../lib/notes';

beforeEach(async () => {
  await db.notes.clear();
  await db.bindingDir.clear();
  await db.noteIndex.clear();
});

async function seedLegacy(overrides: Partial<NoteRow> = {}): Promise<NoteRow> {
  const row: Omit<NoteRow, 'id'> = {
    bvid: 'BV1a',
    cid: 100,
    title: '旧笔记',
    contentMd: '# 旧正文',
    template: 'blank',
    source: 'manual',
    dirty: false,
    rev: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
  const id = (await db.notes.add(row)) as number;
  return { ...row, id };
}

describe('迁移预览（未绑定目录）', () => {
  it('只读列出 Dexie 存量并按 noteKey 读取，按 updatedAt 倒序', async () => {
    await seedLegacy({ cid: 100, title: '旧 A', updatedAt: 10 });
    await seedLegacy({ cid: 101, title: '旧 B', updatedAt: 20 });

    const legacy = await listLegacyPreviewNotes();
    expect(legacy.map((note) => note.noteKey)).toEqual([
      'BV1a-101-standard',
      'BV1a-100-standard',
    ]);
    expect(legacy[0].contentMd).toBe('# 旧正文');

    const viaStore = await noteStore.list();
    expect(viaStore.map((note) => note.title)).toEqual(['旧 B', '旧 A']);
    expect(await noteStore.get('BV1a-100-standard')).toMatchObject({
      title: '旧 A',
      contentMd: '# 旧正文',
    });
  });

  it('预览模式不允许 create/save/remove，也不向 notes 表写入', async () => {
    await seedLegacy();

    await expect(
      noteStore.create({ bvid: 'BV1a', cid: 100, title: '新', contentMd: '# 新' }),
    ).rejects.toThrow(/未绑定/);
    await expect(
      noteStore.save('BV1a-100-standard', { contentMd: '# 改' }),
    ).rejects.toThrow(/未绑定/);
    await expect(noteStore.remove('BV1a-100-standard')).rejects.toThrow(/未绑定/);

    expect(await db.notes.count()).toBe(1);
    expect((await db.notes.toArray())[0]!.contentMd).toBe('# 旧正文');
  });

  it('不同 bvid 的存量互不混入同视频列表', async () => {
    await seedLegacy({ cid: 100, bvid: 'BV1a' });
    await seedLegacy({ cid: 200, bvid: 'BV2b' });

    const only = await listLegacyPreviewNotes({ bvid: 'BV2b' });
    expect(only.map((note) => note.bvid)).toEqual(['BV2b']);
  });
});
