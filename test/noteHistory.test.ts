// 版本历史与冲突：.history/ 快照、保留 10 版、sidecar、失败语义、索引落后检测
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createFileService,
  type FileService,
} from '../lib/notes/fileService';
import { createFileNoteStore, NoteFileConflictError } from '../lib/notes/fileNoteStore';
import { parseNoteFile, readNoteMeta } from '../lib/notes/frontmatter';
import {
  HISTORY_DIR,
  historyDirectoryPath,
  isIgnoredNotePath,
  planHistoryPrune,
} from '../lib/notes/history';
import { db } from '../lib/storage/db';
import {
  fakeDirectoryHandle,
  type FakeDirectoryHandle,
  type FakeFileHandle,
} from './fakeDirectoryHandle';

let clock = 1_000;
let dir: FakeDirectoryHandle;
let files: FileService;
let store: ReturnType<typeof createFileNoteStore>;

beforeEach(async () => {
  clock = 1_000;
  dir = fakeDirectoryHandle();
  await db.noteIndex.clear();
  files = createFileService({ getDirectory: async () => dir });
  store = createFileNoteStore({ files, index: db.noteIndex, now: () => clock });
});

const NOTE_KEY = 'BV1a-100';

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

function noteFileAt(path: string[]): FakeFileHandle {
  let directory: FakeDirectoryHandle = dir;
  for (const segment of path.slice(0, -1)) {
    directory = directory.children.get(segment)!;
  }
  return directory.files.get(path[path.length - 1]!)!;
}

/** 历史目录里的文件名（排序后），没有目录时为空 */
function historyNames(noteKey = NOTE_KEY): string[] {
  const history = dir.children.get(HISTORY_DIR)?.children.get(noteKey);
  return history ? [...history.files.keys()].sort() : [];
}

function historyText(name: string, noteKey = NOTE_KEY): string {
  return dir.children.get(HISTORY_DIR)!.children.get(noteKey)!.files.get(name)!.content;
}

/** 预置历史目录（用于注入 gate / 错误） */
function seedHistoryDir(
  seed: (history: FakeDirectoryHandle, snapshot: FakeFileHandle) => void,
  noteKey = NOTE_KEY,
  snapshotName = '1000-1.md',
): void {
  const history = fakeDirectoryHandle({ name: noteKey, files: { [snapshotName]: '' } });
  dir.children.set(
    HISTORY_DIR,
    fakeDirectoryHandle({ name: HISTORY_DIR, children: { [noteKey]: history } }),
  );
  seed(history, history.files.get(snapshotName)!);
}

function deferred() {
  return Promise.withResolvers<void>();
}

/** 推进一次事件循环（Dexie/fake-indexeddb 的回调在宏任务里，不能只等微任务） */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}

describe('冲突检测', () => {
  it('rev 不一致与 hash 不一致都抛冲突，且冲突不产生历史文件', async () => {
    const note = await store.create(input());
    clock = 2_000;
    await store.save(note.noteKey, { contentMd: '# 别人先写了' }, { expectedRev: 1 });
    // 上面这次正常保存已经为被替换的 rev1 写了历史；冲突本身不应再产生历史
    const historyAfterSave = historyNames();
    expect(historyAfterSave).toEqual(['1000-1.md']);

    // rev 落后
    const staleRev = await store
      .save(note.noteKey, { contentMd: '# 我的版本' }, {
        expectedRev: 1,
        expectedContentHash: note.contentHash!,
      })
      .catch((e: unknown) => e);
    expect(staleRev).toBeInstanceOf(NoteFileConflictError);
    expect((staleRev as NoteFileConflictError).latest?.contentMd).toBe('# 别人先写了');

    // rev 相同、外部改了正文（hash 不一致）
    const current = (await store.get(note.noteKey))!;
    const file = noteFileAt(note.filePath!);
    file.content = file.content.replace('# 别人先写了', '# 外部追加');
    const staleHash = await store
      .save(note.noteKey, { contentMd: '# 我的版本' }, {
        expectedRev: current.rev,
        expectedContentHash: current.contentHash,
      })
      .catch((e: unknown) => e);
    expect(staleHash).toBeInstanceOf(NoteFileConflictError);
    expect((staleHash as NoteFileConflictError).latestText).toContain('# 外部追加');

    expect(historyNames()).toEqual(historyAfterSave);
    expect(file.content).toContain('# 外部追加');
  });

  it('只改未知 frontmatter 键不算冲突，正文未变也不写历史', async () => {
    const note = await store.create(input());
    const file = noteFileAt(note.filePath!);
    file.content = file.content.replace('\n---\n', '\nobsidian-id: "abc"\n---\n');

    clock = 2_000;
    const saved = await store.save(note.noteKey, { title: '新标题' }, {
      expectedRev: 1,
      expectedContentHash: note.contentHash!,
    });
    expect(saved.rev).toBe(2);
    expect(file.content).toContain('obsidian-id: "abc"');
    expect(historyNames()).toEqual([]);
  });
});

describe('覆盖冲突写历史', () => {
  it('被替换的外部版本先写入 .history/，再提交我的版本', async () => {
    const note = await store.create(input());
    const file = noteFileAt(note.filePath!);
    file.content = file.content.replace('# 正文', '# 外部版本');

    clock = 2_000;
    const saved = await store.save(note.noteKey, { contentMd: '# 我的版本' }, {
      expectedRev: 1,
      expectedContentHash: note.contentHash!,
      force: true,
    });

    expect(saved.rev).toBe(2);
    expect(historyNames()).toEqual(['1000-1.md']);
    const snapshot = historyText('1000-1.md');
    expect(snapshot).toContain('# 外部版本');
    // 历史保存的是被替换版本的完整原文（含旧 frontmatter）
    expect(readNoteMeta(parseNoteFile(snapshot)!)?.rev).toBe(1);
    expect(file.content).toContain('# 我的版本');
  });

  it('冲突只改 frontmatter 时也归档外部版本', async () => {
    const note = await store.create(input());
    const file = noteFileAt(note.filePath!);
    file.content = file.content.replace('title: 课程 · P1 入门', 'title: 外部标题');

    clock = 2_000;
    const saved = await store.save(note.noteKey, { title: '我的标题' }, {
      expectedRev: 1,
      expectedContentHash: note.contentHash!,
      force: true,
    });

    expect(saved.rev).toBe(2);
    expect(historyNames()).toEqual(['1000-1.md']);
    expect(historyText('1000-1.md')).toContain('外部标题');
    expect(file.content).toContain('我的标题');
  });

  it('只有 blocks 变化时也快照旧版本与旧 sidecar', async () => {
    const blocks = [{ type: 'callout' as const, body: '旧结论' }];
    const note = await store.create(input({ blocks }));
    const oldText = noteFileAt(note.filePath!).content;

    clock = 2_000;
    await store.save(note.noteKey, { blocks: [{ type: 'quiz' as const, body: '新问题' }] }, {
      expectedRev: 1,
      expectedContentHash: note.contentHash!,
    });

    expect(historyNames()).toEqual(['1000-1.blocks.json', '1000-1.md']);
    expect(historyText('1000-1.md')).toBe(oldText);
    expect(JSON.parse(historyText('1000-1.blocks.json')).blocks).toEqual(blocks);
  });

  it('正文没变、只改标题时不写历史', async () => {
    const note = await store.create(input());
    clock = 2_000;
    await store.save(note.noteKey, { title: '新标题' }, {
      expectedRev: 1,
      expectedContentHash: note.contentHash!,
    });
    expect(historyNames()).toEqual([]);
  });
});

describe('历史保留 10 版', () => {
  it('超过 10 版时按时间删除最旧的快照（含其 sidecar 一并处理）', async () => {
    let current = await store.create(input());
    for (let i = 1; i <= 12; i += 1) {
      clock = 1_000 + i * 1_000;
      current = await store.save(
        NOTE_KEY,
        { contentMd: `# 正文 v${i + 1}` },
        { expectedRev: current.rev, expectedContentHash: current.contentHash },
      );
    }

    const names = historyNames();
    expect(names).toHaveLength(10);
    expect(names).not.toContain('1000-1.md');
    expect(names).not.toContain('2000-2.md');
    expect(names).toContain('12000-12.md');
    expect(historyText('12000-12.md')).toContain('# 正文 v12');
    expect(noteFileAt(current.filePath!).content).toContain('# 正文 v13');
  });
});

describe('历史写入的串行与失败语义', () => {
  it('历史提交完成前不提交正文，后续保存也不会插队', async () => {
    const note = await store.create(input());
    const gate = deferred();
    seedHistoryDir((_history, snapshot) => {
      snapshot.closeGate = gate.promise;
    });

    // 直接走文件服务：两次保存都只依赖服务端 CAS，不受索引派生 hash 影响
    const first = files.saveNoteFile(note.filePath!, {
      content: '# 第二版',
      meta: { updatedAt: 2_000 },
      expectedRev: 1,
      expectedContentHash: note.contentHash,
    });
    await waitFor(
      () => dir.children.get(HISTORY_DIR)!.children.get(NOTE_KEY)!.files.get('1000-1.md')!.writableCount === 1,
      '历史快照进入提交等待',
    );

    // 历史还没提交，正文与第二次保存都不得开始
    expect(noteFileAt(note.filePath!).content).toContain('# 正文');
    const second = files.saveNoteFile(note.filePath!, {
      content: '# 第三版',
      meta: { updatedAt: 3_000 },
      expectedRev: 2,
    });
    for (let i = 0; i < 10; i += 1) await tick();
    expect(noteFileAt(note.filePath!).content).toContain('# 正文');

    gate.resolve();
    await Promise.all([first, second]);
    expect(noteFileAt(note.filePath!).content).toContain('# 第三版');
    expect(historyText('1000-1.md')).toContain('# 正文');
  });

  it('历史写失败时整体保存失败，正文保持旧版本且索引不动', async () => {
    const note = await store.create(input());
    const beforeRow = await db.noteIndex.get(NOTE_KEY);
    seedHistoryDir((_history, snapshot) => {
      snapshot.closeError = new Error('历史目录只读');
    });

    clock = 2_000;
    await expect(
      store.save(NOTE_KEY, { contentMd: '# 写不进去' }, {
        expectedRev: 1,
        expectedContentHash: note.contentHash!,
      }),
    ).rejects.toThrow(/版本历史/);

    expect(noteFileAt(note.filePath!).content).toContain('# 正文');
    expect(await db.noteIndex.get(NOTE_KEY)).toEqual(beforeRow);
  });
});

describe('索引落后于文件', () => {
  it('打开时标记 indexStale，reload 以文件为准同步索引', async () => {
    const note = await store.create(input());
    // 模拟外部工具另存一版：rev 2，正文换掉
    await files.saveNoteFile(note.filePath!, {
      content: '# 外部新版',
      meta: {
        noteKey: NOTE_KEY,
        bvid: 'BV1a',
        cid: 100,
        style: 'standard',
        title: '外部改的标题',
        updatedAt: 5_000,
      },
      expectedRev: 1,
    });

    const opened = await store.get(NOTE_KEY);
    expect(opened?.indexStale).toBe(true);
    expect(opened?.rev).toBe(2);
    expect(opened?.contentMd).toBe('# 外部新版');
    expect((await db.noteIndex.get(NOTE_KEY))!.rev).toBe(1);

    const reloaded = await store.reload(NOTE_KEY);
    expect(reloaded?.indexStale).toBeUndefined();
    expect(reloaded?.contentMd).toBe('# 外部新版');
    const row = await db.noteIndex.get(NOTE_KEY);
    expect(row).toMatchObject({ rev: 2, title: '外部改的标题' });
    expect(row!.contentHash).toBe(reloaded!.contentHash);
  });
});

describe('历史路径与扫描忽略规则', () => {
  it('历史路径为 .history/<noteKey>/<timestamp>-<rev>.md', () => {
    expect(historyDirectoryPath('BV1a-100')).toEqual([
      '.history',
      'BV1a-100',
    ]);
    expect(isIgnoredNotePath(['.history', 'BV1a-100', '1000-1.md'])).toBe(true);
    expect(isIgnoredNotePath(['.trash', '1-BV1a', 'note.md'])).toBe(true);
    expect(isIgnoredNotePath(['我的课程 [BV1a]', 'P1.blocks.json'])).toBe(true);
    expect(isIgnoredNotePath(['我的课程 [BV1a]', 'P1.md'])).toBe(false);
  });

  it('保留策略只处理可识别的版本文件，按时间与 rev 从新到旧保留', () => {
    const names = [
      '900-2.md',
      '1000-3.md',
      '1000-2.md',
      'readme.txt',
      '1000-1.blocks.json',
    ];
    // 不认识的文件（readme.txt、*.blocks.json）不参与保留策略，也不会被删除
    expect(planHistoryPrune(names, 2)).toEqual(['900-2.md']);
    expect(planHistoryPrune(names, 1)).toEqual(['1000-2.md', '900-2.md']);
    expect(planHistoryPrune(names, 3)).toEqual([]);
  });
});
