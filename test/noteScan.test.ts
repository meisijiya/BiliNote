// 笔记目录扫描：注入 fake 目录句柄，验证忽略规则、路径无关身份、重复标记与索引重建
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { VisualBlock } from '../lib/summarize/types';
import { db } from '../lib/storage/db';
import { blocksSidecarPath, serializeBlocksSidecar } from '../lib/notes/blocksSidecar';
import { computeContentHash } from '../lib/notes/contentHash';
import {
  createFileService,
  type FileService,
} from '../lib/notes/fileService';
import {
  createNoteFile,
  serializeNoteFile,
  type NoteFrontmatterMeta,
} from '../lib/notes/frontmatter';
import { rebuildNoteIndex, scanNotesDirectory } from '../lib/notes/scan';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

const NOTE_KEY = 'BV1a-100-standard';

function dirHandle(): FakeDirectoryHandle {
  return fakeDirectoryHandle();
}

function serviceOf(dir: FakeDirectoryHandle) {
  return createFileService({ getDirectory: async () => dir });
}

function meta(overrides: Partial<NoteFrontmatterMeta> = {}): NoteFrontmatterMeta {
  return {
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
    rev: 2,
    contentHash: '',
    ...overrides,
  };
}

/** 写出带一致 contentHash 的笔记文件（可选 sidecar），返回文件正文 */
async function writeNote(
  service: FileService,
  path: string,
  overrides: Partial<NoteFrontmatterMeta> = {},
  body = '# 正文',
  blocks?: VisualBlock[],
): Promise<string> {
  const full = meta(overrides);
  const text = serializeNoteFile(
    createNoteFile(
      { ...full, contentHash: computeContentHash({ meta: full, body, blocks }) },
      body,
    ),
  );
  await service.writeText(path, text);
  if (blocks) {
    await service.writeText(
      blocksSidecarPath(path.split('/')),
      serializeBlocksSidecar(blocks),
    );
  }
  return text;
}

beforeEach(async () => {
  await db.noteIndex.clear();
});

describe('scanNotesDirectory', () => {
  it('返回 frontmatter 元数据与路径，忽略历史/回收站/sidecar/无 frontmatter/非 Markdown 文件', async () => {
    const dir = dirHandle();
    const service = serviceOf(dir);
    const blocks = [{ type: 'callout' as const, body: '结论' }];

    await writeNote(
      service,
      '课程 [BV1a]/P1 入门 [standard].md',
      {},
      '# 正文',
      blocks,
    );
    await writeNote(service, `.history/${NOTE_KEY}/1000-1.md`);
    await writeNote(service, `.trash/1000-${NOTE_KEY}/P1 入门 [standard].md`);
    await service.writeText('readme.md', '# 不是笔记');
    await service.writeText('文案.txt', '没有 frontmatter');

    const progress: { done: number; total: number }[] = [];
    const result = await scanNotesDirectory(
      { files: service },
      { onProgress: (item) => progress.push({ done: item.done, total: item.total }) },
    );

    expect(result.notes).toHaveLength(1);
    const [note] = result.notes;
    expect(note!.noteKey).toBe(NOTE_KEY);
    expect(note!.path).toEqual(['课程 [BV1a]', 'P1 入门 [standard].md']);
    expect(note!.hasBlocks).toBe(true);
    expect(note!.meta).toMatchObject({
      noteKey: NOTE_KEY,
      bvid: 'BV1a',
      cid: 100,
      title: '课程笔记',
      partTitle: 'P1 入门',
    });

    const expected = computeContentHash({ meta: note!.meta, body: '# 正文', blocks });
    expect(note!.actualContentHash).toBe(expected);
    expect(note!.meta.contentHash).toBe(expected);
    expect(result.conflicts).toEqual([]);
    // 6 个文件：2 个候选（正文 + readme），readme 解析失败也计入忽略
    expect(result.skipped).toBe(5);
    expect(progress.at(-1)).toEqual({ done: 2, total: 2 });
  });

  it('深层目录也被扫描（深度不限）', async () => {
    const dir = dirHandle();
    const service = serviceOf(dir);
    await writeNote(service, 'a/b/c/d/深层笔记.md');

    const result = await scanNotesDirectory({ files: service });

    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]!.path).toEqual(['a', 'b', 'c', 'd', '深层笔记.md']);
  });

  it('外部重命名文件后仍按 frontmatter 的 noteKey 找到', async () => {
    const dir = dirHandle();
    const service = serviceOf(dir);
    await writeNote(service, '旧目录 [BV1a]/旧名 [standard].md');

    const before = await scanNotesDirectory({ files: service });
    await service.remove('旧目录 [BV1a]/旧名 [standard].md');
    await writeNote(service, '新目录 [BV1a]/改名后 [standard].md');

    const after = await scanNotesDirectory({ files: service });

    expect(before.notes[0]!.noteKey).toBe(NOTE_KEY);
    expect(after.notes[0]!.noteKey).toBe(NOTE_KEY);
    expect(after.notes[0]!.path).toEqual(['新目录 [BV1a]', '改名后 [standard].md']);
  });

  it('重复 noteKey 只标记冲突并选最近更新的一份，不删除任何文件', async () => {
    const dir = dirHandle();
    const service = serviceOf(dir);
    await writeNote(service, 'A/旧 [standard].md', { updatedAt: 1_000, rev: 3 });
    await writeNote(service, 'B/新 [standard].md', { updatedAt: 9_000, rev: 1 });

    const result = await scanNotesDirectory({ files: service });

    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]!.path).toEqual(['B', '新 [standard].md']);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]!.noteKey).toBe(NOTE_KEY);
    expect(result.conflicts[0]!.notes.map((note) => note.path)).toEqual([
      ['B', '新 [standard].md'],
      ['A', '旧 [standard].md'],
    ]);
    // 两份文件都还在（冲突交给 UI，不自动删）
    expect(dir.children.get('A')!.files.has('旧 [standard].md')).toBe(true);
    expect(dir.children.get('B')!.files.has('新 [standard].md')).toBe(true);
  });

  it('非法路径的文件被忽略而不是抛错', async () => {
    const dir = fakeDirectoryHandle({ files: { 'bad\\name.md': '正文' } });

    const result = await scanNotesDirectory({ files: serviceOf(dir) });

    expect(result.notes).toEqual([]);
    expect(result.skipped).toBe(1);
  });

  it('目录遍历失败时上抛错误（不返回半份结果）', async () => {
    const dir = fakeDirectoryHandle({ withoutValues: true });

    await expect(
      scanNotesDirectory({ files: serviceOf(dir) }),
    ).rejects.toMatchObject({ name: 'FileServiceError' });
  });
});

describe('rebuildNoteIndex', () => {
  it('按 noteKey 覆盖索引，重命名后不产生重复行，删除文件后清掉幽灵行', async () => {
    const dir = dirHandle();
    const service = serviceOf(dir);
    await writeNote(service, '课程 [BV1a]/P1 [standard].md');

    const first = await scanNotesDirectory({ files: service });
    const rebuilt = await rebuildNoteIndex(db.noteIndex, first, { now: () => 5_000 });

    expect(rebuilt.indexed).toBe(1);
    expect(await db.noteIndex.count()).toBe(1);
    const row = await db.noteIndex.get(NOTE_KEY);
    expect(row).toMatchObject({
      noteKey: NOTE_KEY,
      path: ['课程 [BV1a]', 'P1 [standard].md'],
      hasBlocks: false,
      indexedAt: 5_000,
      rev: 2,
    });

    await service.remove('课程 [BV1a]/P1 [standard].md');
    await writeNote(
      service,
      '改名课程 [BV1a]/P1 [standard].md',
      { updatedAt: 8_000, rev: 4 },
      '# 新正文',
    );

    const second = await rebuildNoteIndex(
      db.noteIndex,
      await scanNotesDirectory({ files: service }),
    );

    expect(second.indexed).toBe(1);
    expect(await db.noteIndex.count()).toBe(1);
    expect((await db.noteIndex.get(NOTE_KEY))!.path).toEqual([
      '改名课程 [BV1a]',
      'P1 [standard].md',
    ]);

    await service.remove('改名课程 [BV1a]/P1 [standard].md');
    const third = await rebuildNoteIndex(
      db.noteIndex,
      await scanNotesDirectory({ files: service }),
    );

    expect(third.removed).toEqual([NOTE_KEY]);
    expect(await db.noteIndex.count()).toBe(0);
  });

  it('pruneMissing=false 时保留索引里的旧行', async () => {
    const dir = dirHandle();
    const service = serviceOf(dir);
    await writeNote(service, '课程 [BV1a]/P1 [standard].md');
    await rebuildNoteIndex(db.noteIndex, await scanNotesDirectory({ files: service }));

    await service.remove('课程 [BV1a]/P1 [standard].md');
    const result = await rebuildNoteIndex(
      db.noteIndex,
      await scanNotesDirectory({ files: service }),
      { pruneMissing: false },
    );

    expect(result.removed).toEqual([]);
    expect(await db.noteIndex.count()).toBe(1);
  });
});
