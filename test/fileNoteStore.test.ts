// 文件化 NoteStore：create/save/get/list/remove 走文件服务，Dexie noteIndex 只存元数据
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeContentHash } from '../lib/notes/contentHash';
import { createFileService } from '../lib/notes/fileService';
import { createFileNoteStore, NoteFileConflictError } from '../lib/notes/fileNoteStore';
import {
  createNoteFile,
  parseNoteFile,
  readNoteMeta,
  serializeNoteFile,
} from '../lib/notes/frontmatter';
import { db } from '../lib/storage/db';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

let clock = 1_000;
let dir: FakeDirectoryHandle;

const store = createFileNoteStore({
  files: createFileService({ getDirectory: async () => dir }),
  index: db.noteIndex,
  now: () => clock,
});

beforeEach(async () => {
  clock = 1_000;
  dir = fakeDirectoryHandle();
  await db.noteIndex.clear();
  await db.notes.clear();
});

function input(overrides: Partial<Parameters<typeof store.create>[0]> = {}) {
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

function noteFileAt(path: string[]) {
  let directory: FakeDirectoryHandle = dir;
  for (const segment of path.slice(0, -1)) {
    directory = directory.children.get(segment)!;
  }
  return directory.files.get(path[path.length - 1]!)!;
}

describe('文件化笔记创建', () => {
  it('写入 frontmatter + 正文与 blocks sidecar，索引只存元数据', async () => {
    const blocks = [{ type: 'callout' as const, body: '结论' }];
    const note = await store.create(input({ blocks }));

    const [videoDir, fileName] = note.filePath!;
    expect(videoDir).toBe('我的课程 [BV1a]');
    expect(fileName).toBe('P1 入门.md');

    const text = noteFileAt(note.filePath!).content;
    const meta = readNoteMeta(parseNoteFile(text)!)!;
    expect(meta).toMatchObject({
      noteKey: 'BV1a-100',
      bvid: 'BV1a',
      cid: 100,
      style: 'standard',
      title: '课程 · P1 入门',
      partTitle: 'P1 入门',
      rev: 1,
    });
    expect(text).toContain('# 正文');

    const blocksFile = noteFileAt(['我的课程 [BV1a]', 'P1 入门.blocks.json']);
    expect(JSON.parse(blocksFile.content)).toMatchObject({
      version: 1,
      blocks: [{ type: 'callout', body: '结论' }],
    });

    const row = await db.noteIndex.get('BV1a-100');
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('contentMd');
    expect(row).not.toHaveProperty('blocks');
    expect(row!.contentHash).toBe(meta.contentHash);
    expect(row!.path).toEqual(note.filePath);
  });

  it('同一 noteKey 已存在时创建失败，不覆盖文件', async () => {
    await store.create(input());
    await expect(store.create(input({ contentMd: '# 覆盖' }))).rejects.toThrow(
      /已存在/,
    );
    expect(noteFileAt(['我的课程 [BV1a]', 'P1 入门.md']).content).toContain(
      '# 正文',
    );
  });
});

describe('重复 noteKey 副本（~N）保存', () => {
  async function seedDuplicate() {
    const note = await store.create(input());
    const files = createFileService({ getDirectory: async () => dir });
    const doc = parseNoteFile(noteFileAt(note.filePath!).content)!;
    const dupKey = `${note.noteKey}~2`;
    const baseMeta = { ...readNoteMeta(doc)!, noteKey: dupKey, contentHash: '' };
    const meta = {
      ...baseMeta,
      contentHash: computeContentHash({ meta: baseMeta, body: doc.body }),
    };
    const dupText = serializeNoteFile(createNoteFile(meta, doc.body));
    await files.writeText(['副本.md'], dupText);
    await db.noteIndex.put({
      ...(await db.noteIndex.get(note.noteKey))!,
      noteKey: dupKey,
      path: ['副本.md'],
      rev: meta.rev,
      contentHash: meta.contentHash,
    });
    return { note, dupKey, meta };
  }

  it('保存沿用记录已有的 ~N noteKey，不并回正式笔记', async () => {
    const { note, dupKey, meta } = await seedDuplicate();
    clock = 2_000;

    const saved = await store.save(
      dupKey,
      { contentMd: '# 副本更新' },
      { expectedRev: meta.rev, expectedContentHash: meta.contentHash },
    );

    expect(saved.noteKey).toBe(dupKey);
    expect(await db.noteIndex.get(note.noteKey)).toBeDefined();
    expect((await db.noteIndex.get(dupKey))?.path).toEqual(['副本.md']);
    expect(readNoteMeta(parseNoteFile(noteFileAt(['副本.md']).content)!)?.noteKey).toBe(dupKey);
  });

  it('改风格只更新元数据，不重键也不改文件路径', async () => {
    const { dupKey, meta } = await seedDuplicate();
    clock = 2_000;

    const saved = await store.save(
      dupKey,
      { style: 'brief' },
      { expectedRev: meta.rev, expectedContentHash: meta.contentHash },
    );

    expect(saved.noteKey).toBe(dupKey);
    expect(saved.style).toBe('brief');
    expect(saved.filePath).toEqual(['副本.md']);
    expect(await db.noteIndex.get(dupKey)).toBeDefined();
    expect(readNoteMeta(parseNoteFile(noteFileAt(['副本.md']).content)!)?.style).toBe('brief');
  });
});

describe('笔记溯源元数据', () => {
  it('创建时写入 frontmatter 与索引，详情读取可见', async () => {
    const note = await store.create(
      input({ modelId: '我的服务/gpt-4o@https://api.example.com', reasoningEffort: 'high' }),
    );

    const text = noteFileAt(note.filePath!).content;
    expect(text).toContain('modelId:');
    expect(text).toContain('reasoningEffort: high');
    expect((await store.get(note.noteKey))!.modelId).toBe(
      '我的服务/gpt-4o@https://api.example.com',
    );
    expect((await store.get(note.noteKey))!.reasoningEffort).toBe('high');
    expect((await db.noteIndex.get(note.noteKey))!.reasoningEffort).toBe('high');
  });
});

describe('每个分P只有一份笔记（风格是元数据）', () => {
  it('同一分P换风格再创建会撞同一身份，不会产生第二份', async () => {
    const standard = await store.create(input({ style: 'standard' }));
    await expect(
      store.create(input({ style: 'brief', contentMd: '# 速览' })),
    ).rejects.toMatchObject({ kind: 'already-exists' });

    expect(standard.noteKey).toBe('BV1a-100');
    expect(standard.filePath![1]).toBe('P1 入门.md');
    expect((await store.list({ bvid: 'BV1a' })).map((n) => n.noteKey)).toEqual(['BV1a-100']);
    expect((await db.noteIndex.toArray()).map((r) => r.noteKey)).toEqual(['BV1a-100']);
  });

  it('保存新风格替换正文并更新风格元数据，保留同一文件', async () => {
    const note = await store.create(input({ style: 'standard', contentMd: '# 标准' }));
    clock = 2_000;

    const saved = await store.save(
      note.noteKey,
      { contentMd: '# 精简', style: 'brief' },
      { expectedRev: note.rev },
    );

    expect(saved.noteKey).toBe(note.noteKey);
    expect(saved.style).toBe('brief');
    expect(saved.contentMd).toBe('# 精简');
    expect(noteFileAt(note.filePath!).content).toContain('style: brief');
    expect(await db.noteIndex.get(note.noteKey)).toBeDefined();
  });

  it('不同分P仍是两份独立笔记', async () => {
    const first = await store.create(input({ cid: 100 }));
    const second = await store.create(input({ cid: 101, partTitle: 'P2 进阶', title: 'P2' }));

    expect(first.noteKey).toBe('BV1a-100');
    expect(second.noteKey).toBe('BV1a-101');
    expect(first.filePath).not.toEqual(second.filePath);
  });
});

describe('文件化笔记读取与保存', () => {
  it('保存后重新读取内容一致，rev/contentHash/索引同步更新', async () => {
    const note = await store.create(input());
    clock = 2_000;
    const saved = await store.save(
      note.noteKey,
      { contentMd: '# 第二版' },
      { expectedRev: 1, expectedContentHash: note.contentHash! },
    );
    expect(saved.rev).toBe(2);
    expect(saved.updatedAt).toBe(2_000);
    expect(saved.contentHash).not.toBe(note.contentHash);

    const reread = await store.get(note.noteKey);
    expect(reread?.contentMd).toBe('# 第二版');
    expect(reread?.rev).toBe(2);

    const row = await db.noteIndex.get(note.noteKey);
    expect(row).toMatchObject({
      rev: 2,
      contentHash: saved.contentHash,
      updatedAt: 2_000,
      path: note.filePath,
    });

    const onDisk = readNoteMeta(parseNoteFile(noteFileAt(note.filePath!).content)!)!;
    expect(onDisk).toMatchObject({ rev: 2, contentHash: saved.contentHash });
  });

  it('blocks 保存写 sidecar，清空 blocks 删除 sidecar', async () => {
    const note = await store.create(input({ blocks: [{ type: 'callout', body: '结论' }] }));
    const sidecar = () =>
      noteFileAt(['我的课程 [BV1a]', 'P1 入门.blocks.json']);

    clock = 2_000;
    await store.save(note.noteKey, { blocks: [{ type: 'quiz', body: '问题' }] }, {
      expectedRev: 1,
      expectedContentHash: note.contentHash!,
    });
    expect(JSON.parse(sidecar().content).blocks).toEqual([{ type: 'quiz', body: '问题' }]);
    expect((await store.get(note.noteKey))?.blocks).toEqual([{ type: 'quiz', body: '问题' }]);

    clock = 3_000;
    const current = await store.get(note.noteKey);
    await store.save(note.noteKey, { blocks: [] }, {
      expectedRev: current!.rev,
      expectedContentHash: current!.contentHash!,
    });
    expect(dir.children.get('我的课程 [BV1a]')!.files.has('P1 入门.blocks.json')).toBe(
      false,
    );
    expect((await store.get(note.noteKey))?.blocks).toBeUndefined();
  });

  it('列表按 updatedAt 倒序、按 bvid 过滤，并读取文件正文', async () => {
    await store.create(input());
    clock = 2_000;
    await store.create(input({ bvid: 'BV2b', cid: 1, videoTitle: '另一个', partTitle: '唯一' }));
    clock = 3_000;
    await store.save('BV1a-100', { title: '改过标题' }, { expectedRev: 1 });

    const all = await store.list();
    expect(all.map((n) => n.noteKey)).toEqual(['BV1a-100', 'BV2b-1']);
    expect(all[0]!.contentMd).toBe('# 正文');
    expect(all[0]!.title).toBe('改过标题');
    expect((await store.list({ bvid: 'BV2b' })).map((n) => n.noteKey)).toEqual([
      'BV2b-1',
    ]);
  });
});

describe('笔记身份错误（kind + userMessage）', () => {
  it('创建已存在 / 保存不存在都带稳定 kind 与用户文案', async () => {
    await store.create(input());

    const exists = await store.create(input()).catch((e) => e);
    expect(exists).toMatchObject({ kind: 'already-exists' });
    expect(String(exists.userMessage)).toContain('已存在');

    const missing = await store
      .save('BV1a-999', { contentMd: '# x' })
      .catch((e) => e);
    expect(missing).toMatchObject({ kind: 'not-found' });
    expect(String(missing.userMessage)).toContain('不存在');
  });
});

describe('CAS 冲突与写失败', () => {
  it('rev 不匹配时抛冲突并携带最新文件，不写文件、不动索引', async () => {
    const note = await store.create(input());
    clock = 2_000;
    await store.save(note.noteKey, { contentMd: '# 别人先写了' }, { expectedRev: 1 });
    const beforeDisk = noteFileAt(note.filePath!).content;
    const beforeRow = await db.noteIndex.get(note.noteKey);

    const err = await store
      .save(note.noteKey, { contentMd: '# 我的旧版' }, { expectedRev: 1 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(NoteFileConflictError);
    const conflict = err as NoteFileConflictError;
    expect(conflict.latest?.contentMd).toBe('# 别人先写了');
    expect(conflict.latest?.rev).toBe(2);
    expect(conflict.latestText).toContain('# 别人先写了');
    // UI 只依赖 kind / userMessage，不解析错误子类
    expect(conflict.kind).toBe('conflict');
    expect(conflict.userMessage).toContain('冲突');

    expect(noteFileAt(note.filePath!).content).toBe(beforeDisk);
    expect(await db.noteIndex.get(note.noteKey)).toEqual(beforeRow);
  });

  it('外部编辑器改了正文（rev 未变）时，contentHash 校验发现冲突', async () => {
    const note = await store.create(input());
    const file = noteFileAt(note.filePath!);
    file.content = file.content.replace('# 正文', '# 外部追加');

    const err = await store
      .save(note.noteKey, { contentMd: '# 我的版本' }, {
        expectedRev: 1,
        expectedContentHash: note.contentHash!,
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(NoteFileConflictError);
    expect((err as NoteFileConflictError).latestText).toContain('# 外部追加');
    expect(file.content).toContain('# 外部追加');
  });

  it('force 覆盖冲突内容并推进 rev', async () => {
    const note = await store.create(input());
    const file = noteFileAt(note.filePath!);
    file.content = file.content.replace('# 正文', '# 外部版本');

    clock = 2_000;
    const saved = await store.save(
      note.noteKey,
      { contentMd: '# 强制覆盖' },
      { expectedRev: 1, force: true },
    );
    expect(saved.rev).toBe(2);
    expect(file.content).toContain('# 强制覆盖');
  });

  it('写入失败抛错，索引保持旧 rev/hash', async () => {
    const note = await store.create(input());
    const row = await db.noteIndex.get(note.noteKey);
    noteFileAt(note.filePath!).closeError = new Error('磁盘已满');

    clock = 2_000;
    await expect(
      store.save(note.noteKey, { contentMd: '# 写不进去' }, { expectedRev: 1 }),
    ).rejects.toThrow(/磁盘已满|写入笔记文件失败/);

    expect(await db.noteIndex.get(note.noteKey)).toEqual(row);
    expect(noteFileAt(note.filePath!).content).toContain('# 正文');
  });
});

describe('Dexie 只存元数据', () => {
  it('笔记读写只动文件与索引；旧版本表保留为只读迁移源，不向它写入', async () => {
    expect(db.tables.map((table) => table.name)).toContain('noteVersions');

    const note = await store.create(input());
    await store.save(note.noteKey, { contentMd: '# 第二版' }, { expectedRev: 1 });
    await store.remove(note.noteKey);

    expect(await db.notes.count()).toBe(0);
    expect(await db.noteVersions.count()).toBe(0);
  });
});

describe('删除', () => {
  it('删除主文件、sidecar 与索引行', async () => {
    const note = await store.create(input({ blocks: [{ type: 'callout', body: '结论' }] }));
    await store.remove(note.noteKey);

    expect(await store.get(note.noteKey)).toBeUndefined();
    expect(await db.noteIndex.get(note.noteKey)).toBeUndefined();
    const directory = dir.children.get('我的课程 [BV1a]')!;
    expect(directory.files.size).toBe(0);
  });
});

describe('目标文件名被占用', () => {
  const path = ['我的课程 [BV1a]', 'P1 入门.md'];
  const files = () => createFileService({ getDirectory: async () => dir });

  function foreignMeta(noteKey: string) {
    return {
      noteKey,
      bvid: 'BV9z',
      cid: 1,
      style: 'standard' as const,
      title: '别的笔记',
      template: 'study' as const,
      source: 'ai' as const,
      createdAt: 1,
      updatedAt: 2,
      rev: 1,
      contentHash: '',
    };
  }

  it('同名文件属于别的笔记：换序号文件名写入，原文件不动', async () => {
    const foreign = createNoteFile(foreignMeta('BV9z-1'), '# 别的正文');
    await files().writeText(path, serializeNoteFile(foreign));

    const note = await store.create(input());

    expect(note.noteKey).toBe('BV1a-100');
    expect(note.filePath).toEqual(['我的课程 [BV1a]', 'P1 入门 (2).md']);
    expect(files().readText(path)).resolves.toContain('noteKey: BV9z-1');
    expect(noteFileAt(note.filePath!).content).toContain('noteKey: BV1a-100');
    expect(await db.noteIndex.get('BV1a-100')).toBeDefined();
  });

  it('同名文件没有 BiliNote frontmatter：同样换名写入', async () => {
    await files().writeText(path, '# 用户自己的 Markdown');

    const note = await store.create(input());

    expect(note.filePath![1]).toBe('P1 入门 (2).md');
    expect(await files().readText(path)).toContain('用户自己的 Markdown');
  });

  it('同名文件就是这份笔记但索引丢失：抛冲突，交给调用方合并后再覆盖', async () => {
    const ownMeta = { ...foreignMeta('BV1a-100'), bvid: 'BV1a', cid: 100, title: '课程 · P1 入门' };
    await files().writeText(path, serializeNoteFile(createNoteFile(ownMeta, '# 旧正文')));

    await expect(store.create(input({ contentMd: '# 新正文' }))).rejects.toMatchObject({
      name: 'NoteFileConflictError',
    });
    // 不在这里静默覆盖：旧正文与可能的问答小节必须由调用方合并
    expect(await files().readText(path)).toContain('# 旧正文');
    expect(await db.noteIndex.get('BV1a-100')).toBeUndefined();
  });
});

describe('旧身份文件读取与保存（身份已收敛到 bvid-cid）', () => {
  const legacyKey = 'BV1a-100-standard';
  const canonicalKey = 'BV1a-100';
  const path = ['我的课程 [BV1a]', 'P1 入门.md'];
  const oldMeta = {
    noteKey: legacyKey,
    bvid: 'BV1a',
    cid: 100,
    style: 'standard' as const,
    title: '课程 · P1 入门',
    partTitle: 'P1 入门',
    template: 'study' as const,
    source: 'ai' as const,
    createdAt: 1,
    updatedAt: 2,
    rev: 1,
    contentHash: '',
  };

  async function seedLegacyFile() {
    // 真实旧文件 frontmatter 里的 contentHash 是自洽的（否则会被文件服务判成外部篡改）
    const hash = computeContentHash({ meta: oldMeta, body: '# 旧正文' });
    const text = serializeNoteFile(
      createNoteFile({ ...oldMeta, contentHash: hash }, '# 旧正文'),
    );
    const parsed = parseNoteFile(text)!;
    const meta = readNoteMeta(parsed)!;
    await createFileService({ getDirectory: async () => dir }).writeText(path, text);
    const row = {
      noteKey: canonicalKey,
      bvid: 'BV1a',
      cid: 100,
      style: 'standard' as const,
      title: meta.title,
      partTitle: meta.partTitle,
      template: meta.template,
      source: meta.source,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      rev: meta.rev,
      contentHash: hash,
      path,
      hasBlocks: false,
      indexedAt: 1,
    };
    await db.noteIndex.put(row);
    return { hash, text };
  }

  it('列表与 get 返回新键；旧键引用也能命中', async () => {
    await seedLegacyFile();

    const listed = await store.list({ bvid: 'BV1a' });
    expect(listed[0]!.noteKey).toBe(canonicalKey);
    expect((await store.get(canonicalKey))!.noteKey).toBe(canonicalKey);
    expect((await store.get(legacyKey))!.noteKey).toBe(canonicalKey);
  });

  it('用新键保存成功，并把文件 frontmatter 改写成新键', async () => {
    const { hash } = await seedLegacyFile();
    clock = 5_000;

    const saved = await store.save(
      canonicalKey,
      { contentMd: '# 新正文' },
      { expectedRev: 1, expectedContentHash: hash },
    );

    expect(saved.noteKey).toBe(canonicalKey);
    expect(saved.contentMd).toBe('# 新正文');
    const text = noteFileAt(path).content;
    expect(text).toContain(`noteKey: ${canonicalKey}`);
    expect(text).not.toContain(`noteKey: ${legacyKey}`);
    expect(await db.noteIndex.get(legacyKey)).toBeUndefined();
    expect(await db.noteIndex.get(canonicalKey)).toBeDefined();
  });

  it('reload 不会把索引搬回旧键', async () => {
    await seedLegacyFile();
    const reloaded = await store.reload(canonicalKey);
    expect(reloaded?.noteKey).toBe(canonicalKey);
    expect(await db.noteIndex.get(legacyKey)).toBeUndefined();
    expect(await db.noteIndex.get(canonicalKey)).toBeDefined();
  });
});

describe('外部编辑与索引降级', () => {
  it('外部工具加的未知 frontmatter 键在保存后原样保留，且不触发冲突', async () => {
    const note = await store.create(input());
    const file = noteFileAt(note.filePath!);
    file.content = file.content.replace(
      '\n---\n',
      '\nobsidian-id: "abc-123"\ncustom:\n  nested: true\n---\n',
    );

    clock = 2_000;
    const saved = await store.save(note.noteKey, { title: '新标题' }, {
      expectedRev: 1,
      expectedContentHash: note.contentHash!,
    });
    expect(saved.rev).toBe(2);
    expect(file.content).toContain('obsidian-id: "abc-123"');
    expect(file.content).toContain('custom:\n  nested: true');
    expect(file.content).toContain('title: 新标题');
  });

  it('文件被外部删除后列表仍返回索引元数据，正文为空', async () => {
    const note = await store.create(input());
    const directory = dir.children.get('我的课程 [BV1a]')!;
    directory.files.delete('P1 入门.md');

    const rows = await store.list({ bvid: 'BV1a' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      noteKey: note.noteKey,
      title: note.title,
      contentMd: '',
    });
    expect(await store.get(note.noteKey)).toBeUndefined();
  });

  it('索引行保存展示元数据（分P/UP/封面/时长）', async () => {
    const created = await store.create(
      input({
        owner: '某UP主',
        cover: 'https://example.com/c.jpg',
        duration: 321,
      }),
    );
    const row = await db.noteIndex.get(created.noteKey);
    expect(row).toMatchObject({
      partTitle: 'P1 入门',
      owner: '某UP主',
      cover: 'https://example.com/c.jpg',
      duration: 321,
      bvid: 'BV1a',
      style: 'standard',
    });
  });
});

describe('文件缺失后保存', () => {
  it('用索引里的身份重建文件，不写空 bvid/cid', async () => {
    const note = await store.create(
      input({ title: '课程 · P2', partTitle: 'P2 进程', cid: 200 }),
    );
    const files = createFileService({ getDirectory: async () => dir });
    await files.remove(note.filePath!);

    const saved = await store.save(note.noteKey, { contentMd: '# 重新写入' }, { force: true });

    expect(saved).toMatchObject({
      noteKey: note.noteKey,
      bvid: 'BV1a',
      cid: 200,
      title: '课程 · P2',
      contentMd: '# 重新写入',
    });
    expect(await db.noteIndex.get(note.noteKey)).toMatchObject({
      bvid: 'BV1a',
      cid: 200,
      title: '课程 · P2',
    });
    const savedFile = noteFileAt(note.filePath!);
    expect(readNoteMeta(parseNoteFile(savedFile.content)!)).toMatchObject({
      bvid: 'BV1a',
      cid: 200,
      title: '课程 · P2',
    });
  });
});
