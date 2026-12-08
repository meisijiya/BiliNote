// 数据管理：导出不含笔记正文，清空只删扩展数据（handle 丢失、笔记文件保留）
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('wxt/browser', async () => (await import('./mockBrowser')).createBrowserMock());

import { browser } from 'wxt/browser';
import type { NoteRow, NoteVersionRow } from '../lib/storage/db';
import { db } from '../lib/storage/db';
import {
  buildExportPayload,
  clearExtensionData,
  type ExportSourceTables,
} from '../lib/storage/dataManagement';
import { ensureNotesDirectory, loadBindingDir, saveBindingDir } from '../lib/notes/bindingDir';
import { computeContentHash } from '../lib/notes/contentHash';
import {
  createFileService,
  type NotesDirectoryHandle,
} from '../lib/notes/fileService';
import {
  createNoteFile,
  serializeNoteFile,
  type NoteFrontmatterMeta,
} from '../lib/notes/frontmatter';
import { rebuildNoteIndex, scanNotesDirectory } from '../lib/notes/scan';
import type { UiPrefs } from '../lib/types';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';

const NOTE_KEY = 'BV1a-100-standard';

const emptyTables: ExportSourceTables = {
  videos: [],
  subtitles: [],
  summaries: [],
  notes: [],
  noteVersions: [],
  notionMappings: [],
  chatSessions: [],
  chatTopics: [],
  chatTurns: [],
  connectorSync: [],
  studyEvents: [],
};

beforeEach(async () => {
  await db.noteIndex.clear();
  await db.bindingDir.clear();
});

describe('JSON 导出', () => {
  it('剔除笔记正文、可视化块与历史版本正文，只保留元数据', () => {
    const note: NoteRow = {
      id: 1,
      bvid: 'BV1a',
      cid: 100,
      title: '课程笔记',
      contentMd: '# 这是不该导出的正文',
      template: 'study',
      source: 'ai',
      dirty: true,
      style: 'standard',
      blocks: [{ type: 'callout', body: '不该导出的可视化块' }],
      rev: 3,
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const version: NoteVersionRow = {
      id: 7,
      noteId: 1,
      contentMd: '不该导出的旧正文',
      createdAt: 1_500,
    };

    const payload = buildExportPayload(
      { ...emptyTables, notes: [note], noteVersions: [version] },
      { contentScale: 13 } as UiPrefs,
      new Date('2026-01-02T03:04:05.000Z'),
    );

    const json = JSON.stringify(payload);
    expect(json).not.toContain('不该导出');
    expect(payload.exportedAt).toBe('2026-01-02T03:04:05.000Z');

    const exportedNote = payload.tables.notes[0]!;
    expect(exportedNote).not.toHaveProperty('contentMd');
    expect(exportedNote).not.toHaveProperty('blocks');
    expect(exportedNote).toMatchObject({
      bvid: 'BV1a',
      cid: 100,
      title: '课程笔记',
      rev: 3,
      updatedAt: 2_000,
    });

    const exportedVersion = payload.tables.noteVersions[0]!;
    expect(exportedVersion).not.toHaveProperty('contentMd');
    expect(exportedVersion).toMatchObject({ id: 7, noteId: 1, createdAt: 1_500 });

    // 绑定目录 handle 不可序列化，也绝不进入导出
    expect(payload.tables).not.toHaveProperty('bindingDir');
    expect(json).not.toContain('handle');
  });
});

describe('清空扩展数据', () => {
  it('删除目录 handle 与索引，但笔记文件保留；重新绑定后扫描可重建索引', async () => {
    const root = fakeDirectoryHandle({ name: '我的笔记' });
    // fake-indexeddb 的 structured clone 不能克隆 fake 句柄上的方法；
    // 持久化只关心目录名（真实 FSA handle 本身可克隆），扫描句柄另行注入
    await saveBindingDir({ name: '我的笔记' } as unknown as FileSystemDirectoryHandle);
    await browser.storage.local.set({ apiKey: 'sk-test' });
    expect(await loadBindingDir()).not.toBeNull();

    const notesDir = await ensureNotesDirectory(root);
    const files = createFileService({
      getDirectory: async () => notesDir as unknown as NotesDirectoryHandle,
    });
    const meta: NoteFrontmatterMeta = {
      noteKey: NOTE_KEY,
      bvid: 'BV1a',
      cid: 100,
      style: 'standard',
      title: '课程笔记',
      partTitle: 'P1 入门',
      template: 'study',
      source: 'ai',
      createdAt: 1_000,
      updatedAt: 2_000,
      rev: 1,
      contentHash: '',
    };
    const body = '# 清空后仍然存在';
    const text = serializeNoteFile(
      createNoteFile(
        { ...meta, contentHash: computeContentHash({ meta, body }) },
        body,
      ),
    );
    await files.writeText('课程 [BV1a]/P1 入门 [standard].md', text);
    await rebuildNoteIndex(db.noteIndex, await scanNotesDirectory({ files }));
    expect(await db.noteIndex.count()).toBe(1);

    await clearExtensionData();

    // 扩展侧：handle 与索引都没了，存储被清空
    expect(await loadBindingDir()).toBeNull();
    expect(await db.noteIndex.count()).toBe(0);
    expect(await browser.storage.local.get(null)).toEqual({});

    // 笔记目录侧：Markdown 文件原样保留
    await expect(
      files.readText('课程 [BV1a]/P1 入门 [standard].md'),
    ).resolves.toBe(text);

    // 重新绑定目录（新的 handle 指向同一目录）后扫描恢复列表
    await saveBindingDir({ name: '我的笔记' } as unknown as FileSystemDirectoryHandle);
    const scan = await scanNotesDirectory({ files });
    expect(scan.notes.map((note) => note.noteKey)).toEqual([NOTE_KEY]);
    expect(scan.notes[0]!.meta.title).toBe('课程笔记');

    const rebuilt = await rebuildNoteIndex(db.noteIndex, scan);
    expect(rebuilt.indexed).toBe(1);
    expect(await db.noteIndex.get(NOTE_KEY)).toMatchObject({
      noteKey: NOTE_KEY,
      title: '课程笔记',
    });
  });
});
