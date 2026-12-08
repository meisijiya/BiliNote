// 更换目录后的索引重建：真实扫描新目录并按 noteKey 重建 noteIndex
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../lib/storage';
import {
  createNoteFile,
  serializeNoteFile,
  type NoteFrontmatterMeta,
} from '../lib/notes/frontmatter';
import { reindexAfterCopy } from '../lib/notes/bindingCopyService';
import type { NotesDirectoryHandle } from '../lib/notes/fileService';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';

const NOTE_KEY = ['BV1xx', '11', 'standard'].join('-');

function meta(): NoteFrontmatterMeta {
  return {
    noteKey: NOTE_KEY,
    bvid: 'BV1xx',
    cid: 11,
    style: 'standard',
    title: '操作系统',
    partTitle: 'P1 导论',
    template: 'study',
    source: 'ai',
    createdAt: 1,
    updatedAt: 2,
    rev: 1,
    contentHash: '',
  };
}

function targetNotes() {
  return fakeDirectoryHandle({
    name: 'BiliNote',
    children: {
      '操作系统 [BV1xx]': fakeDirectoryHandle({
        name: '操作系统 [BV1xx]',
        files: {
          'P1 导论 [standard].md': serializeNoteFile(createNoteFile(meta(), '# 导论')),
        },
      }),
    },
  });
}

beforeEach(async () => {
  await db.noteIndex.clear();
});

describe('reindexAfterCopy', () => {
  it('按新目录的文件重建索引（路径相对新目录）', async () => {
    const notes = targetNotes();

    await reindexAfterCopy(notes as unknown as NotesDirectoryHandle);

    const row = await db.noteIndex.get(NOTE_KEY);
    expect(row).toMatchObject({
      noteKey: NOTE_KEY,
      bvid: 'BV1xx',
      cid: 11,
      title: '操作系统',
      style: 'standard',
      path: ['操作系统 [BV1xx]', 'P1 导论 [standard].md'],
    });
  });

  it('删除新目录里已经不存在的旧索引行', async () => {
    await db.noteIndex.put({
      noteKey: 'BVgone-1-standard',
      bvid: 'BVgone',
      cid: 1,
      style: 'standard',
      title: '旧目录里的笔记',
      template: 'study',
      source: 'ai',
      createdAt: 1,
      updatedAt: 1,
      rev: 1,
      contentHash: 'x',
      path: ['旧目录里的笔记.md'],
      hasBlocks: false,
      indexedAt: 1,
    });

    await reindexAfterCopy(targetNotes() as unknown as NotesDirectoryHandle);

    expect(await db.noteIndex.get('BVgone-1-standard')).toBeUndefined();
    expect(await db.noteIndex.get(NOTE_KEY)).toBeDefined();
  });
});
