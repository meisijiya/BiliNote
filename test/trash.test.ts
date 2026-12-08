// 回收站：整组移动、恢复重建索引、永久删除、30 天清理与权限跳过（fake 目录 + fake-indexeddb）
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { FileServiceError, createFileService, type FileService } from '../lib/notes/fileService';
import { createFileNoteStore } from '../lib/notes/fileNoteStore';
import { parseNoteFile } from '../lib/notes/frontmatter';
import { TRASH_RETENTION_MS } from '../lib/notes/trash';
import {
  cleanupTrashNotes,
  listTrashNotes,
  purgeTrashNote,
  restoreTrashNote,
  type TrashDeps,
} from '../lib/notes/trash';
import type { NoteRecord, NoteStore } from '../lib/notes/types';
import { db } from '../lib/storage/db';
import {
  fakeDirectoryHandle,
  type FakeDirectoryHandle,
  type FakeFileHandle,
} from './fakeDirectoryHandle';

const DAY = 24 * 60 * 60 * 1000;
const KEY = 'BV1a-100-standard';

let clock = 1_000;
let dir: FakeDirectoryHandle;
let service: FileService;
let store: NoteStore;

function deps(files: FileService = service): TrashDeps {
  return { files, index: db.noteIndex, now: () => clock };
}

const storeOf = () =>
  createFileNoteStore({ files: service, index: db.noteIndex, now: () => clock });

beforeEach(async () => {
  clock = 1_000;
  dir = fakeDirectoryHandle();
  service = createFileService({ getDirectory: async () => dir });
  store = storeOf();
  await db.noteIndex.clear();
});

function input(overrides: Partial<Parameters<NoteStore['create']>[0]> = {}) {
  return {
    bvid: 'BV1a',
    cid: 100,
    title: '课程 · P1 入门',
    videoTitle: '我的课程',
    partTitle: 'P1 入门',
    contentMd: '# 正文',
    ...overrides,
  };
}

function entryOf(entryName: string): FakeDirectoryHandle {
  const trash = dir.children.get('.trash');
  const entry = trash?.children.get(entryName);
  if (!entry) throw new Error(`回收站条目不存在：${entryName}`);
  return entry;
}

/** 让 fake 目录支持 FSA move：把同一个文件句柄移入目标目录的 files map */
function enableMoves(directory: FakeDirectoryHandle): void {
  for (const [name, file] of [...directory.files]) {
    file.move = async (destination, newName) => {
      const target = destination as FakeDirectoryHandle;
      directory.files.delete(name);
      target.files.set(newName ?? name, file);
    };
  }
  for (const child of directory.children.values()) enableMoves(child);
}

/** 写一条历史版本（`.history/<noteKey>/`），用于整组移动断言 */
async function writeHistory(noteKey: string): Promise<FakeFileHandle> {
  await service.writeText(['.history', noteKey, '500-1.md'], '# 旧版');
  const handle = dir.children.get('.history')!.children.get(noteKey)!.files.get('500-1.md')!;
  return handle;
}

async function createNote(overrides: Partial<Parameters<NoteStore['create']>[0]> = {}) {
  return store.create(
    input({
      blocks: [{ type: 'callout' as const, body: '结论' }],
      ...overrides,
    }),
  );
}

describe('删除整组移入回收站', () => {
  it('主文件、sidecar 与历史目录一起移入 .trash/<timestamp>-<noteKey>/，并删除索引', async () => {
    const note = await createNote();
    const historyFile = await writeHistory(note.noteKey);
    const [videoDir, fileName] = note.filePath!;

    clock = 5_000;
    await store.remove(note.noteKey);

    expect(await db.noteIndex.get(note.noteKey)).toBeUndefined();
    expect(await store.get(note.noteKey)).toBeUndefined();
    expect(await store.list({ bvid: note.bvid })).toEqual([]);

    const entry = entryOf(`5000-${note.noteKey}`);
    expect(entry.children.get(videoDir)!.files.get(fileName)!.content).toContain('# 正文');
    expect(
      entry.children.get(videoDir)!.files.get(fileName.replace(/\.md$/, '.blocks.json'))!.content,
    ).toContain('结论');
    expect(
      entry.children.get('.history')!.children.get(note.noteKey)!.files.get('500-1.md')!.content,
    ).toBe(historyFile.content);

    // 原视频目录与历史目录不再有该笔记文件
    expect(dir.children.get(videoDir)!.files.has(fileName)).toBe(false);
    expect(dir.children.get('.history')?.children.has(note.noteKey)).toBe(false);
  });

  it('FSA move 可用时优先移动而不是拷贝', async () => {
    const note = await createNote();
    const [videoDir, fileName] = note.filePath!;
    const mainHandle = dir.children.get(videoDir)!.files.get(fileName)!;
    await writeHistory(note.noteKey);
    enableMoves(dir);

    clock = 5_000;
    await store.remove(note.noteKey);

    const entry = entryOf(`5000-${note.noteKey}`);
    // 同一个句柄对象被移入回收站 = 走的是 move 而不是拷贝
    expect(entry.children.get(videoDir)!.files.get(fileName)).toBe(mainHandle);
    expect(await db.noteIndex.get(note.noteKey)).toBeUndefined();
  });

  it('文件移动失败时报错并保留索引与源文件（可回滚）', async () => {
    const note = await createNote();
    const [videoDir, fileName] = note.filePath!;
    const row = (await db.noteIndex.get(note.noteKey))!;
    dir.children.get(videoDir)!.removeError = new Error('磁盘只读');

    await expect(store.remove(note.noteKey)).rejects.toMatchObject({ code: 'io' });

    expect(await db.noteIndex.get(note.noteKey)).toEqual(row);
    expect(dir.children.get(videoDir)!.files.get(fileName)!.content).toContain('# 正文');
    expect(dir.children.get('.trash')!.children.size).toBe(0);
  });
});

describe('恢复与永久删除', () => {
  it('列出条目后可恢复：文件回原位、索引按 frontmatter 重建', async () => {
    const note = await createNote();
    clock = 5_000;
    await store.remove(note.noteKey);
    await db.noteIndex.clear();

    const entries = await listTrashNotes(deps());
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entryName: `5000-${note.noteKey}`,
      noteKey: note.noteKey,
      deletedAt: 5_000,
      title: note.title,
      hasBlocks: true,
    });

    const row = await restoreTrashNote(deps(), entries[0]!.entryName);

    expect(row).toMatchObject({
      noteKey: note.noteKey,
      title: note.title,
      hasBlocks: true,
      path: note.filePath,
    });
    expect(await db.noteIndex.get(note.noteKey)).toEqual(row);
    expect(await listTrashNotes(deps())).toEqual([]);

    expect((await store.list({ bvid: note.bvid })).map((item) => item.noteKey)).toEqual([
      note.noteKey,
    ]);
    const restored = await store.get(note.noteKey);
    expect(restored?.contentMd).toContain('# 正文');
    expect(restored?.blocks).toEqual([{ type: 'callout', body: '结论' }]);
    const [videoDir, fileName] = note.filePath!;
    expect(dir.children.get(videoDir)!.files.has(fileName)).toBe(true);
  });

  it('恢复目标已存在文件时失败，回收站条目保持不变', async () => {
    const note = await createNote();
    clock = 5_000;
    await store.remove(note.noteKey);
    const [videoDir, fileName] = note.filePath!;
    const text = (await service.readText('.trash/5000-' + note.noteKey + '/' + [videoDir, fileName].join('/')));
    await service.writeText(note.filePath!, '# 外部新建的笔记');
    expect(parseNoteFile(text)).toBeDefined();

    await expect(restoreTrashNote(deps(), `5000-${note.noteKey}`)).rejects.toMatchObject({
      code: 'already-exists',
    });
    expect(await listTrashNotes(deps())).toHaveLength(1);
    expect(await service.readText(note.filePath!)).toBe('# 外部新建的笔记');
  });

  it('永久删除条目后不可再列出，重复删除幂等', async () => {
    const note = await createNote();
    clock = 5_000;
    await store.remove(note.noteKey);
    const entryName = `5000-${note.noteKey}`;

    await purgeTrashNote(deps(), entryName);
    expect(dir.children.get('.trash')!.children.has(entryName)).toBe(false);
    expect(await listTrashNotes(deps())).toEqual([]);
    await expect(purgeTrashNote(deps(), entryName)).resolves.toBeUndefined();
  });
});

describe('30 天自动清理', () => {
  it('只删除超过 30 天的条目，保留较新的条目', async () => {
    clock = 1_000;
    const oldNote = await createNote();
    await store.remove(oldNote.noteKey);

    clock = 1_000 + 31 * DAY;
    const freshNote = await createNote({ cid: 101, title: '课程 · P2 进阶' });
    await store.remove(freshNote.noteKey);

    const outcome = await cleanupTrashNotes(deps(), { now: 1_000 + 31 * DAY });

    expect(outcome.skipped).toBe(false);
    expect(outcome.removed).toEqual([`1000-${oldNote.noteKey}`]);
    expect((await listTrashNotes(deps())).map((entry) => entry.entryName)).toEqual([
      `${1_000 + 31 * DAY}-${freshNote.noteKey}`,
    ]);
    expect(TRASH_RETENTION_MS).toBe(30 * DAY);
  });

  it('单条删除失败时跳过并在结果里报告，下一次可重试', async () => {
    const note = await createNote();
    await store.remove(note.noteKey);
    const entryName = `1000-${note.noteKey}`;
    const trash = dir.children.get('.trash')!;
    trash.removeError = new Error('权限暂时不可用');

    const outcome = await cleanupTrashNotes(deps(), { now: 1_000 + 31 * DAY });
    expect(outcome).toMatchObject({ removed: [], failed: [entryName], skipped: false });
    expect(trash.children.has(entryName)).toBe(true);

    delete trash.removeError;
    const retry = await cleanupTrashNotes(deps(), { now: 1_000 + 31 * DAY });
    expect(retry.removed).toEqual([entryName]);
    expect(trash.children.has(entryName)).toBe(false);
  });

  it('目录权限不可用时静默跳过，不抛错（下次重试）', async () => {
    const denied = createFileService({
      getDirectory: async () => {
        throw new FileServiceError('needs-permission', '「我的笔记」的读写权限已失效');
      },
    });

    await expect(cleanupTrashNotes({ files: denied, index: db.noteIndex })).resolves.toEqual({
      removed: [],
      failed: [],
      skipped: true,
    });
    await expect(listTrashNotes({ files: denied, index: db.noteIndex })).rejects.toMatchObject({
      code: 'needs-permission',
    });
  });
});

describe('回收站条目命名', () => {
  it('列表按删除时间倒序并忽略非条目目录', async () => {
    const first = await createNote();
    clock = 5_000;
    await store.remove(first.noteKey);
    const second = await createNote({ cid: 101, title: '课程 · P2 进阶' });
    clock = 6_000;
    await store.remove(second.noteKey);

    // 非 <timestamp>-<noteKey> 形状的目录不应出现在列表里
    await service.writeText('.trash/manual/foo.txt', 'x');

    const entries = await listTrashNotes(deps());
    expect(entries.map((entry) => entry.entryName)).toEqual([
      `6000-${second.noteKey}`,
      `5000-${first.noteKey}`,
    ]);
  });
});
