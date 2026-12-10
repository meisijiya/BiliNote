// 存量笔记迁移：正常写盘、重复键回收站、冲突三策略、幂等、失败隔离与重试
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeContentHash } from '../lib/notes/contentHash';
import {
  FileServiceError,
  createFileService,
  type FileService,
} from '../lib/notes/fileService';
import {
  createNoteFile,
  serializeNoteFile,
  type NoteFrontmatterMeta,
} from '../lib/notes/frontmatter';
import { HISTORY_DIR, TRASH_DIR } from '../lib/notes/history';
import { migrateNotes, type MigrateNotesOptions } from '../lib/notes/migrate';
import { buildNoteFilePaths } from '../lib/notes/safeSegment';
import { db, type NoteRow } from '../lib/storage/db';
import { cleanupTrashNotes } from '../lib/notes/trash';
import {
  fakeDirectoryHandle,
  fakeFileHandle,
  type FakeDirectoryHandle,
  type FakeFileHandle,
} from './fakeDirectoryHandle';

const NOW = 9_000_000;
let dir: FakeDirectoryHandle;
let files: FileService;

beforeEach(async () => {
  dir = fakeDirectoryHandle();
  files = createFileService({ getDirectory: async () => dir });
  await db.notes.clear();
  await db.noteIndex.clear();
});

function deps(service: FileService = files) {
  return {
    notes: db.notes,
    index: db.noteIndex,
    files: service,
    now: () => NOW,
  };
}

let nextSeq = 0;

async function seedRow(overrides: Partial<NoteRow> = {}): Promise<NoteRow> {
  nextSeq += 1;
  const base: Omit<NoteRow, 'id'> = {
    bvid: 'BV1a',
    cid: 100 + nextSeq,
    title: `课程 ${nextSeq}`,
    contentMd: `# 正文 ${nextSeq}`,
    template: 'blank',
    source: 'manual',
    dirty: true,
    rev: 1,
    createdAt: 1_000 + nextSeq,
    updatedAt: 2_000 + nextSeq,
    ...overrides,
  };
  const id = (await db.notes.add(base)) as number;
  return { ...base, id };
}

function expectedPath(row: Pick<NoteRow, 'title' | 'bvid' | 'style' | 'cid'>): string[] {
  return buildNoteFilePaths({
    videoTitle: row.title,
    bvid: row.bvid,
    partTitle: row.title,
  }).path;
}

function noteKeyOf(row: Pick<NoteRow, 'bvid' | 'cid' | 'style'>): string {
  return `${row.bvid}-${row.cid}`;
}

function metaOfRow(row: NoteRow, overrides: Partial<NoteFrontmatterMeta> = {}): NoteFrontmatterMeta {
  return {
    noteKey: noteKeyOf(row),
    bvid: row.bvid,
    cid: row.cid,
    style: row.style ?? 'standard',
    title: overrides.title ?? row.title,
    template: row.template,
    source: row.source,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    rev: 1,
    contentHash: '',
    ...overrides,
  };
}

function existingNoteText(
  row: NoteRow,
  body: string,
  overrides: Partial<NoteFrontmatterMeta> = {},
): string {
  const meta = metaOfRow(row, overrides);
  const withHash = { ...meta, contentHash: computeContentHash({ meta, body }) };
  return serializeNoteFile(createNoteFile(withHash, body));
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

function fileAt(path: readonly string[]): FakeFileHandle | undefined {
  const parent = directoryAt(path.slice(0, -1));
  return parent.files.get(path[path.length - 1]!);
}

function ensureDirectory(path: readonly string[]): FakeDirectoryHandle {
  let current = dir;
  for (const segment of path) {
    let next = current.children.get(segment);
    if (!next) {
      next = fakeDirectoryHandle({ name: segment });
      current.children.set(segment, next);
    }
    current = next;
  }
  return current;
}

function seedNoteFile(path: string[], content: string): FakeFileHandle {
  const name = path[path.length - 1]!;
  const parent = ensureDirectory(path.slice(0, -1));
  const file = fakeFileHandle(name, content);
  parent.files.set(name, file);
  return file;
}

/** 递归统计所有文件句柄的 writableCount 之和（断言「重跑不重写」） */
function totalWrites(directory: FakeDirectoryHandle = dir): number {
  let total = 0;
  for (const file of directory.files.values()) total += file.writableCount;
  for (const child of directory.children.values()) total += totalWrites(child);
  return total;
}

function trashEntries(): FakeDirectoryHandle[] {
  const trash = dir.children.get(TRASH_DIR);
  return trash ? [...trash.children.values()] : [];
}

describe('正常迁移', () => {
  it('把存量行写成笔记文件与 sidecar，重建索引并逐条回调进度', async () => {
    const withBlocks = await seedRow({
      bvid: 'BV2b',
      title: '课程乙',
      style: 'exam',
      blocks: [{ type: 'callout', body: '结论' }],
    });
    const plain = await seedRow({ bvid: 'BV1a', title: '课程甲' });
    const progress: { done: number; total: number; noteKey: string; status: string }[] = [];

    const report = await migrateNotes(deps(), {
      onProgress: (item) => progress.push(item),
    });

    expect(report.total).toBe(2);
    expect(report.counts).toMatchObject({ written: 2, failed: 0, conflicts: 0 });
    expect(report.results.map((item) => item.status)).toEqual(['migrated', 'migrated']);

    const plainPath = expectedPath(plain);
    const plainText = fileAt(plainPath)!.content;
    expect(plainText).toContain(`noteKey: ${noteKeyOf(plain)}`);
    expect(plainText).toContain(plain.contentMd);

    const blocksPath = expectedPath(withBlocks);
    const blocksText = fileAt(blocksPath)!.content;
    expect(blocksText).toContain(withBlocks.contentMd);
    const sidecar = fileAt([
      blocksPath[0]!,
      `${blocksPath[1]!.replace(/\.md$/, '')}.blocks.json`,
    ])!;
    expect(JSON.parse(sidecar.content)).toMatchObject({
      version: 1,
      blocks: [{ type: 'callout', body: '结论' }],
    });

    const indexRows = await db.noteIndex.toArray();
    expect(indexRows).toHaveLength(2);
    for (const row of indexRows) {
      expect(row).not.toHaveProperty('contentMd');
      expect(row).not.toHaveProperty('blocks');
      expect(row.path.length).toBe(2);
    }

    // 组间 noteKey 升序：BV1a 在前、BV2b 在后；done 从 1 递增到 total
    expect(progress.map((item) => item.noteKey)).toEqual([
      noteKeyOf(plain),
      noteKeyOf(withBlocks),
    ]);
    expect(progress.map((item) => item.done)).toEqual([1, 2]);
    expect(progress.every((item) => item.total === 2)).toBe(true);
  });

  it('索引指向别的 noteKey 文件时不覆盖，按标准路径重建', async () => {
    const row = await seedRow({ bvid: 'BVtarget', title: '目标课程' });
    // 只放文件、不放进 Dexie：模拟索引过期指向另一篇笔记的文件
    const foreign: NoteRow = {
      id: 999,
      bvid: 'BVother',
      cid: 104,
      title: '别人的课程',
      contentMd: '# 别的正文',
      template: 'blank',
      source: 'manual',
      dirty: true,
      rev: 1,
      createdAt: 1,
      updatedAt: 2,
    };
    const foreignPath = expectedPath(foreign);
    seedNoteFile(foreignPath, existingNoteText(foreign, '# 别人的内容'));
    await db.noteIndex.put({
      noteKey: noteKeyOf(row),
      bvid: row.bvid,
      cid: row.cid,
      style: 'standard',
      title: row.title,
      template: row.template,
      source: row.source,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      rev: 1,
      contentHash: 'stale',
      path: foreignPath,
      hasBlocks: false,
      indexedAt: 1,
    });

    const report = await migrateNotes(deps());

    expect(report.results[0]!.status).toBe('migrated');
    expect(fileAt(foreignPath)!.content).toContain('# 别人的内容');
    expect(fileAt(expectedPath(row))!.content).toContain(row.contentMd);
  });

  it('目标文件内容一致时只补索引，不重写文件', async () => {
    const row = await seedRow();
    const path = expectedPath(row);
    seedNoteFile(path, existingNoteText(row, row.contentMd));
    const writables = fileAt(path)!.writableCount;

    const report = await migrateNotes(deps());

    expect(report.results[0]!.status).toBe('skipped-identical');
    expect(report.counts.skipped).toBe(1);
    expect(fileAt(path)!.writableCount).toBe(writables);
    expect(await db.noteIndex.get(noteKeyOf(row))).toBeDefined();
  });
});

describe('重复 noteKey', () => {
  it('保留 updatedAt 最新一行，其余整组移入 .trash/<timestamp>-<noteKey>/', async () => {
    const oldest = await seedRow({
      bvid: 'BVdup',
      cid: 7,
      title: '重复课程',
      contentMd: '# 旧版本',
      updatedAt: 100,
    });
    const newest = await seedRow({
      bvid: 'BVdup',
      cid: 7,
      title: '重复课程',
      contentMd: '# 最新版本',
      updatedAt: 300,
      blocks: [{ type: 'callout', body: '保留块的正文' }],
    });
    const middle = await seedRow({
      bvid: 'BVdup',
      cid: 7,
      title: '重复课程',
      contentMd: '# 中间版本',
      updatedAt: 200,
      blocks: [{ type: 'callout', body: '落选块的正文' }],
    });

    const report = await migrateNotes(deps());

    const key = noteKeyOf(newest);
    expect(fileAt(expectedPath(newest))!.content).toContain('# 最新版本');
    expect(await db.noteIndex.count()).toBe(1);
    expect(await db.noteIndex.get(key)).toBeDefined();

    const entries = trashEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe(`${NOW}-${key}`);

    const archiveDir = expectedPath(newest)[0]!;
    const archivedNames = [...entries[0]!.children.get(archiveDir)!.files.keys()].sort();
    expect(archivedNames).toEqual([
      `重复课程 (row ${oldest.id}).md`,
      `重复课程 (row ${middle.id}).blocks.json`,
      `重复课程 (row ${middle.id}).md`,
    ]);

    const archivedOld = entries[0]!.children
      .get(archiveDir)!
      .files.get(`重复课程 (row ${oldest.id}).md`)!;
    expect(archivedOld.content).toContain('# 旧版本');
    expect(archivedOld.content).toContain(`noteKey: ${key}`);

    expect(report.counts).toMatchObject({ written: 1, trashed: 2, failed: 0 });
    expect(report.results.map((item) => item.status)).toEqual([
      'migrated',
      'trashed-duplicate',
      'trashed-duplicate',
    ]);
    const trashed = report.results.filter((item) => item.status === 'trashed-duplicate');
    expect(trashed.map((item) => item.trashPath)).toEqual([
      [TRASH_DIR, `${NOW}-${key}`, archiveDir, `重复课程 (row ${middle.id}).md`],
      [TRASH_DIR, `${NOW}-${key}`, archiveDir, `重复课程 (row ${oldest.id}).md`],
    ]);
  });

  it('旧行的落选副本用迁移时间归档，不会被 30 天清理立即永久删除', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const old = NOW - 40 * DAY;
    const kept = await seedRow({
      bvid: 'BVold',
      cid: 9,
      title: '旧课程',
      contentMd: '# 保留',
      createdAt: old,
      updatedAt: old,
    });
    await seedRow({
      bvid: 'BVold',
      cid: 9,
      title: '旧课程',
      contentMd: '# 落选',
      createdAt: old,
      updatedAt: old - 1,
    });

    const report = await migrateNotes(deps());
    expect(report.counts).toMatchObject({ written: 1, trashed: 1 });
    const key = noteKeyOf(kept);
    expect(trashEntries().map((entry) => entry.name)).toEqual([`${NOW}-${key}`]);

    const cleaned = await cleanupTrashNotes(
      { files, index: db.noteIndex, now: () => NOW },
      { now: NOW + 1 },
    );
    expect(cleaned.removed).toEqual([]);
    expect(trashEntries()).toHaveLength(1);
  });
});

describe('目标文件冲突策略', () => {
  it('keep-file 保留旧风格后缀键文件时，索引仍写 canonical noteKey', async () => {
    const row = await seedRow({ bvid: 'BVlegacy', title: '旧键课程' });
    const path = expectedPath(row);
    const key = noteKeyOf(row);
    seedNoteFile(path, existingNoteText(row, '# 文件侧', { noteKey: `${key}-standard` }));

    const report = await migrateNotes(deps(), { decisions: { [key]: 'keep-file' } });

    expect(report.results[0]!.status).toBe('kept-file');
    expect(await db.noteIndex.count()).toBe(1);
    expect((await db.noteIndex.get(key))?.path).toEqual(path);
    expect(await db.noteIndex.get(`${key}-standard`)).toBeUndefined();
  });

  it('默认不覆盖：内容不一致时报告冲突、保留文件、不写索引', async () => {
    const row = await seedRow({ title: '冲突课程' });
    const path = expectedPath(row);
    const file = seedNoteFile(path, existingNoteText(row, '# 文件版本'));
    const before = file.content;

    const report = await migrateNotes(deps());

    expect(report.results[0]!.status).toBe('conflict');
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]).toMatchObject({
      noteKey: noteKeyOf(row),
      dexieContent: row.contentMd,
    });
    expect(report.conflicts[0]!.fileContent).toContain('# 文件版本');
    expect(file.content).toBe(before);
    expect(await db.noteIndex.count()).toBe(0);
    // 未决冲突行保留在 Dexie，供用户选择策略后重试
    expect(await db.notes.count()).toBe(1);
  });

  it('三种策略逐条生效：keep-file / overwrite / trash-file-then-write', async () => {
    const keepRow = await seedRow({ bvid: 'BVkeep', title: '保留文件课程' });
    const overwriteRow = await seedRow({ bvid: 'BVover', title: '覆盖文件课程' });
    const trashRow = await seedRow({ bvid: 'BVtrash', title: '回收文件课程' });

    seedNoteFile(expectedPath(keepRow), existingNoteText(keepRow, '# 文件侧', { title: '文件标题' }));
    seedNoteFile(expectedPath(overwriteRow), existingNoteText(overwriteRow, '# 覆盖前'));
    seedNoteFile(expectedPath(trashRow), existingNoteText(trashRow, '# 回收前'));

    const options: MigrateNotesOptions = {
      decisions: {
        [noteKeyOf(keepRow)]: 'keep-file',
        [noteKeyOf(overwriteRow)]: 'overwrite',
        [noteKeyOf(trashRow)]: 'trash-file-then-write',
      },
    };
    const report = await migrateNotes(deps(), options);

    // keep-file：文件原样保留，索引按文件实际元数据建立
    const kept = fileAt(expectedPath(keepRow))!;
    expect(kept.content).toContain('# 文件侧');
    expect((await db.noteIndex.get(noteKeyOf(keepRow)))!.title).toBe('文件标题');

    // overwrite：Dexie 覆盖，旧文件进 .history/
    const overwritten = fileAt(expectedPath(overwriteRow))!;
    expect(overwritten.content).toContain(overwriteRow.contentMd);
    const historyDir = directoryAt([HISTORY_DIR, noteKeyOf(overwriteRow)]);
    const historyFiles = [...historyDir.files.values()];
    expect(historyFiles).toHaveLength(1);
    expect(historyFiles[0]!.content).toContain('# 覆盖前');

    // trash-file-then-write：旧文件整组进 .trash/，目标文件写入 Dexie 内容
    const trashed = fileAt(expectedPath(trashRow))!;
    expect(trashed.content).toContain(trashRow.contentMd);
    const trashMain = [
      TRASH_DIR,
      `${NOW}-${noteKeyOf(trashRow)}`,
      ...expectedPath(trashRow),
    ];
    expect(fileAt(trashMain)!.content).toContain('# 回收前');

    expect(report.results.map((item) => item.status)).toEqual([
      'kept-file',
      'overwritten',
      'trashed-file',
    ]);
    expect(report.counts).toMatchObject({ keptFile: 1, written: 2, conflicts: 0 });
  });

  it('非笔记文件不能覆盖：暴露 invalid-format 原因且文件不动', async () => {
    const row = await seedRow({ title: '非笔记文件课程' });
    const path = expectedPath(row);
    seedNoteFile(path, '这不是 Markdown 笔记');

    const report = await migrateNotes(deps(), {
      decisions: { [noteKeyOf(row)]: 'overwrite' },
    });

    expect(report.results[0]).toMatchObject({ status: 'failed', code: 'invalid-format' });
    expect(report.results[0]!.message).toContain('frontmatter');
    expect(fileAt(path)!.content).toBe('这不是 Markdown 笔记');
    expect(report.counts.failed).toBe(1);
  });

  it('resolveConflict 逐条询问优先于批量策略', async () => {
    const row = await seedRow({ title: '逐条询问课程' });
    seedNoteFile(expectedPath(row), existingNoteText(row, '# 文件版本'));
    const asked: string[] = [];

    const report = await migrateNotes(deps(), {
      conflictPolicy: 'overwrite',
      resolveConflict: (conflict) => {
        asked.push(conflict.noteKey);
        return 'keep-file';
      },
    });

    expect(asked).toEqual([noteKeyOf(row)]);
    expect(report.results[0]!.status).toBe('kept-file');
    expect(fileAt(expectedPath(row))!.content).toContain('# 文件版本');
  });
});

describe('幂等与失败重试', () => {
  it('没有落选行时不扫描回收站', async () => {
    await seedRow({ bvid: 'BVscan', title: '无重复课程' });
    const spy = vi.spyOn(files, 'listTrash');

    await migrateNotes(deps());

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('成功后删除迁移源行；重跑不重写文件、不重复写回收站', async () => {
    const kept = await seedRow({ bvid: 'BVidem', cid: 1, title: '幂等课程', contentMd: '# 保留' });
    await seedRow({
      bvid: 'BVidem',
      cid: 1,
      title: '幂等课程',
      contentMd: '# 落选',
      updatedAt: kept.updatedAt - 100,
    });

    const first = await migrateNotes(deps());
    expect(first.counts).toMatchObject({ written: 1, trashed: 1 });
    // 成功迁移的行从 Dexie 删除，避免重跑把已删除/已搬移的笔记写回来
    expect(await db.notes.count()).toBe(0);
    const writesAfterFirst = totalWrites();
    const trashAfterFirst = trashEntries().length;

    await db.noteIndex.clear();
    const second = await migrateNotes(deps());

    expect(second.total).toBe(0);
    expect(second.results).toEqual([]);
    expect(totalWrites()).toBe(writesAfterFirst);
    expect(trashEntries()).toHaveLength(trashAfterFirst);
    // 索引由文件扫描重建，迁移不再有源行可处理
    expect(await db.noteIndex.count()).toBe(0);
  });

  it('单条写入失败不阻断其余笔记，重试后补齐', async () => {
    const first = await seedRow({ bvid: 'BVa1', cid: 1, title: '甲课程' });
    const failing = await seedRow({ bvid: 'BVb2', cid: 2, title: '乙课程' });
    const failingPath = expectedPath(failing);
    const failingKey = failingPath.join('/');
    let shouldFail = true;

    const flaky: FileService = {
      ...files,
      async saveNoteFile(path, input) {
        const key = typeof path === 'string' ? path : path.join('/');
        if (shouldFail && key === failingKey) {
          shouldFail = false;
          throw new FileServiceError('io', '磁盘已满：写入失败');
        }
        return files.saveNoteFile(path, input);
      },
    };

    const firstRun = await migrateNotes(deps(flaky));

    // 组间按 noteKey 升序：甲课程先成功，乙课程的失败不阻断后续
    expect(firstRun.results.map((item) => item.status)).toEqual(['migrated', 'failed']);
    expect(firstRun.failures[0]).toMatchObject({
      noteKey: noteKeyOf(failing),
      status: 'failed',
      code: 'io',
    });
    expect(firstRun.failures[0]!.message).toContain('磁盘已满');
    expect(fileAt(expectedPath(first))!.content).toContain(first.contentMd);
    expect(await db.noteIndex.get(noteKeyOf(failing))).toBeUndefined();
    // 成功行已删除，只剩失败行等待重试
    expect(await db.notes.count()).toBe(1);

    const retry = await migrateNotes(deps());

    expect(retry.results.map((item) => item.status)).toEqual(['migrated']);
    expect(retry.counts.failed).toBe(0);
    expect(fileAt(failingPath)!.content).toContain(failing.contentMd);
    expect(await db.noteIndex.count()).toBe(2);
    expect(await db.notes.count()).toBe(0);
  });
});
