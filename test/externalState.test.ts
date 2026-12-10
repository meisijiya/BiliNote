// 外部文件边界：五种状态判定与用户动作（重复/缺失/重命名/blocks 过期），fake 目录 + fake-indexeddb
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFileService, type FileService } from '../lib/notes/fileService';
import {
  applyExternalIndex,
  detectExternalNoteStates,
  externalIssueStates,
  flattenScannedNotes,
  clearNoteHistory,
  keepDuplicateAsOfficial,
  listNoteHistoryVersions,
  removeMissingNoteIndex,
  type ExternalNoteDeps,
  type ExternalNoteState,
  type ScannedNoteFile,
} from '../lib/notes/externalState';
import {
  parseNoteFile,
  readNoteMeta,
  serializeNoteFile,
  type NoteFrontmatterMeta,
} from '../lib/notes/frontmatter';
import { buildNoteIndexRow } from '../lib/notes/noteIndexRow';
import type { NoteIndexRow } from '../lib/storage/db';
import { db } from '../lib/storage/db';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';

const KEY = 'BV1a-100';
const VIDEO_DIR = '我的课程 [BV1a]';
const MAIN = [VIDEO_DIR, 'P1 入门.md'];
const COPY = [VIDEO_DIR, 'P1 入门（副本）[standard].md'];
const OTHER = [VIDEO_DIR, 'P1 入门（另一份）[standard].md'];

let clock = 1_000;
let files: FileService;

const deps = (): ExternalNoteDeps => ({ files, index: db.noteIndex, now: () => clock });

beforeEach(async () => {
  clock = 1_000;
  const dir = fakeDirectoryHandle();
  files = createFileService({ getDirectory: async () => dir });
  await db.noteIndex.clear();
});

function metaOf(overrides: Partial<NoteFrontmatterMeta> = {}): NoteFrontmatterMeta {
  return {
    noteKey: KEY,
    bvid: 'BV1a',
    cid: 100,
    style: 'standard',
    title: '课程 · P1 入门',
    template: 'blank',
    source: 'manual',
    createdAt: 100,
    updatedAt: 200,
    rev: 1,
    contentHash: 'hash-1',
    ...overrides,
  };
}

function scanned(
  path: string[],
  overrides: Partial<Omit<ScannedNoteFile, 'meta'>> & { meta?: Partial<NoteFrontmatterMeta> } = {},
): ScannedNoteFile {
  const { meta: metaOverrides, ...rest } = overrides;
  const meta = metaOf({ ...metaOverrides, noteKey: rest.noteKey ?? metaOverrides?.noteKey ?? KEY });
  const hasBlocks = rest.hasBlocks ?? false;
  return {
    noteKey: meta.noteKey,
    meta,
    path,
    hasBlocks,
    // 缺省：文件内部一致（扫描重算摘要等于 frontmatter 记录）
    actualContentHash: meta.contentHash,
    ...rest,
  };
}

function indexRowOf(
  path: string[],
  overrides: Partial<NoteFrontmatterMeta> = {},
  hasBlocks = false,
): NoteIndexRow {
  return buildNoteIndexRow(metaOf(overrides), path, hasBlocks, 900);
}

/** 真正写一份笔记文件（frontmatter + 正文，摘要由文件服务计算） */
async function writeNoteFile(
  path: string[],
  overrides: Partial<NoteFrontmatterMeta> = {},
  content = '# 正文',
): Promise<NoteIndexRow> {
  const saved = await files.saveNoteFile(path, {
    content,
    meta: metaOf({ ...overrides, contentHash: '' }),
    expectedRev: 0,
  });
  return buildNoteIndexRow(saved.meta, path, false, clock);
}

/** 模拟外部编辑器直接改文件正文：不更新 frontmatter contentHash */
async function tamperBody(path: string[], body: string): Promise<void> {
  const doc = parseNoteFile(await files.readText(path))!;
  await files.writeText(path, serializeNoteFile({ entries: doc.entries, body }));
}

async function exists(path: string[]): Promise<boolean> {
  try {
    await files.readText(path);
    return true;
  } catch {
    return false;
  }
}

function stateOf(
  states: readonly ExternalNoteState[],
  noteKey = KEY,
): ExternalNoteState | undefined {
  return states.find((state) => state.noteKey === noteKey);
}

describe('detectExternalNoteStates：五种状态', () => {
  it('索引与文件一致 → ok', () => {
    const states = detectExternalNoteStates({
      notes: [scanned(MAIN)],
      index: [indexRowOf(MAIN)],
    });
    expect(stateOf(states)?.status).toBe('ok');
    expect(stateOf(states)?.blocksStale).toBe(false);
    expect(externalIssueStates(states)).toEqual([]);
  });

  it('多份文件同 noteKey → duplicate，候选按索引指向优先', () => {
    const states = detectExternalNoteStates({
      notes: [
        scanned(COPY, { meta: { updatedAt: 500 }, path: COPY }),
        scanned(MAIN, { meta: { updatedAt: 100 }, path: MAIN }),
      ],
      // 索引当前指向较旧的那份
      index: [indexRowOf(MAIN, { updatedAt: 100 })],
    });
    const state = stateOf(states)!;
    expect(state.status).toBe('duplicate');
    expect(state.candidates.map((c) => c.path)).toEqual([MAIN, COPY]);
    expect(state.candidates[0]!.indexed).toBe(true);
    // 建议保留的正式条目就是索引指向的文件
    expect(state.path).toEqual(MAIN);
    expect(state.file?.path).toEqual(MAIN);
  });

  it('索引有、文件没有 → missing，并带回索引旧路径', () => {
    const states = detectExternalNoteStates({
      notes: [],
      index: [indexRowOf(MAIN)],
    });
    const state = stateOf(states)!;
    expect(state.status).toBe('missing');
    expect(state.file).toBeUndefined();
    expect(state.path).toEqual(MAIN);
    expect(state.indexRow?.noteKey).toBe(KEY);
  });

  it('noteKey 相同但路径变化 → renamed（路径不是身份）', () => {
    const states = detectExternalNoteStates({
      notes: [scanned(COPY)],
      index: [indexRowOf(MAIN)],
    });
    const state = stateOf(states)!;
    expect(state.status).toBe('renamed');
    expect(state.pathChanged).toBe(true);
    expect(state.path).toEqual(COPY);
  });

  it('正文被外部改过且仍有 sidecar → blocks-stale', () => {
    const states = detectExternalNoteStates({
      notes: [
        scanned(MAIN, {
          meta: { contentHash: 'old-hash' },
          hasBlocks: true,
          actualContentHash: 'new-hash',
        }),
      ],
      index: [indexRowOf(MAIN, { contentHash: 'old-hash' }, true)],
    });
    const state = stateOf(states)!;
    expect(state.status).toBe('blocks-stale');
    expect(state.blocksStale).toBe(true);
  });

  it('正文改过但没有 sidecar → 不标 blocks 过期', () => {
    const states = detectExternalNoteStates({
      notes: [
        scanned(MAIN, {
          meta: { contentHash: 'old-hash' },
          hasBlocks: false,
          actualContentHash: 'new-hash',
        }),
      ],
      index: [indexRowOf(MAIN, { contentHash: 'old-hash' })],
    });
    expect(stateOf(states)?.status).toBe('ok');
    expect(stateOf(states)?.blocksStale).toBe(false);
  });

  it('多份文件同 noteKey 且 blocks 不一致 → duplicate 优先，blocksStale 仍标记', () => {
    const states = detectExternalNoteStates({
      notes: [
        scanned(MAIN, {
          meta: { contentHash: 'old-hash' },
          hasBlocks: true,
          actualContentHash: 'new-hash',
        }),
        scanned(COPY, { path: COPY }),
      ],
      index: [indexRowOf(MAIN, { contentHash: 'old-hash' }, true)],
    });
    const state = stateOf(states)!;
    expect(state.status).toBe('duplicate');
    expect(state.blocksStale).toBe(true);
    expect(state.candidates[0]!.path).toEqual(MAIN);
  });

  it('混合状态按 noteKey 汇总：missing / renamed / ok 互不串', () => {
    const otherKey = 'bvid-cid-style';
    const states = detectExternalNoteStates({
      notes: [
        scanned(COPY),
        scanned(['别的课程 [BV2b]', 'P1.md'], {
          meta: { noteKey: otherKey, bvid: 'BV2b', cid: 200 },
          noteKey: otherKey,
          path: ['别的课程 [BV2b]', 'P1.md'],
        }),
      ],
      index: [
        indexRowOf(MAIN),
        indexRowOf(['别的课程 [BV2b]', 'P1.md'], {
          noteKey: otherKey,
          bvid: 'BV2b',
          cid: 200,
        }),
        indexRowOf(['已删除 [BV3c]', 'P1.md'], {
          noteKey: 'BV3c-300',
          bvid: 'BV3c',
          cid: 300,
        }),
      ],
    });
    expect(Object.fromEntries(states.map((state) => [state.noteKey, state.status]))).toEqual({
      'BV3c-300': 'missing',
      [otherKey]: 'ok',
      [KEY]: 'renamed',
    });
  });

  it('文件有、索引没有 → unindexed', () => {
    const states = detectExternalNoteStates({ notes: [scanned(MAIN)], index: [] });
    expect(stateOf(states)?.status).toBe('unindexed');
    expect(stateOf(states)?.indexRow).toBeUndefined();
  });

  it('标题变化不会让文件被判定为 renamed（路径未变）', () => {
    const states = detectExternalNoteStates({
      notes: [scanned(MAIN, { meta: { title: '我改过的标题' } })],
      index: [indexRowOf(MAIN, { title: '旧标题' })],
    });
    const state = stateOf(states)!;
    expect(state.status).toBe('ok');
    expect(state.pathChanged).toBe(false);
    expect(state.path).toEqual(MAIN);
  });
});

describe('flattenScannedNotes：把扫描冲突里的副本展开', () => {
  it('正式条目 + conflicts 里的副本按路径去重合并', () => {
    const official = scanned(MAIN);
    const copy = scanned(COPY);
    const all = flattenScannedNotes({
      notes: [official],
      conflicts: [{ noteKey: KEY, notes: [official, copy] }],
    });
    expect(all.map((file) => file.path)).toEqual([MAIN, COPY]);
  });

  it('展开后检测能看到重复 noteKey', () => {
    const states = detectExternalNoteStates({
      notes: flattenScannedNotes({
        notes: [scanned(MAIN)],
        conflicts: [{ noteKey: KEY, notes: [scanned(MAIN), scanned(COPY)] }],
      }),
      index: [indexRowOf(MAIN)],
    });
    expect(stateOf(states)?.status).toBe('duplicate');
    expect(stateOf(states)?.candidates).toHaveLength(2);
  });
});

describe('applyExternalIndex：按 frontmatter 重新索引', () => {
  it('外部重命名后更新索引 path，不移动文件', async () => {
    await writeNoteFile(MAIN);
    await files.writeText(COPY, await files.readText(MAIN));
    await files.remove(MAIN);
    await db.noteIndex.put(indexRowOf(MAIN));

    const states = detectExternalNoteStates({
      notes: [scanned(COPY)],
      index: await db.noteIndex.toArray(),
    });
    const updates = await applyExternalIndex(deps(), states);

    expect(updates).toEqual([{ noteKey: KEY, path: COPY, kind: 'renamed' }]);
    const row = await db.noteIndex.get(KEY);
    expect(row?.path).toEqual(COPY);
    expect(row?.path).not.toEqual(MAIN);
    expect(await exists(COPY)).toBe(true);
  });

  it('unindexed 文件按 frontmatter 建索引行', async () => {
    const states = detectExternalNoteStates({
      notes: [scanned(COPY, { hasBlocks: true })],
      index: [],
    });
    const updates = await applyExternalIndex(deps(), states);
    expect(updates).toEqual([{ noteKey: KEY, path: COPY, kind: 'unindexed' }]);
    const row = await db.noteIndex.get(KEY);
    expect(row).toMatchObject({ noteKey: KEY, path: COPY, hasBlocks: true });
  });

  it('标题变化不产生索引路径更新', async () => {
    const states = detectExternalNoteStates({
      notes: [scanned(MAIN, { meta: { title: '新标题' } })],
      index: [indexRowOf(MAIN)],
    });
    expect(await applyExternalIndex(deps(), states)).toEqual([]);
  });
});

describe('重复 noteKey', () => {
  it('保留一份为正式条目：其余副本进回收站，历史版本不动', async () => {
    await writeNoteFile(MAIN);
    await writeNoteFile(COPY);
    await files.writeText(['.history', KEY, '500-1.md'], '# 旧版');
    await db.noteIndex.put(indexRowOf(MAIN));

    const result = await keepDuplicateAsOfficial(deps(), {
      noteKey: KEY,
      keepPath: MAIN,
      copyPaths: [MAIN, COPY],
    });

    expect(result.trashed).toEqual([COPY]);
    expect(result.indexRow.path).toEqual(MAIN);
    expect((await db.noteIndex.get(KEY))?.path).toEqual(MAIN);
    // 副本文件已不在原位，回收站里能找到
    expect(await exists(COPY)).toBe(false);
    const trash = await files.listTrash();
    expect(trash).toHaveLength(1);
    expect(trash[0]!.files.some((entry) => entry.path.join('/').endsWith('副本）[standard].md'))).toBe(
      true,
    );
    // 该 noteKey 的历史目录属于正式条目，未被移走
    expect(await files.readText(['.history', KEY, '500-1.md'])).toBe('# 旧版');
  });

  it('已不存在或 noteKey 已变的副本跳过，不误删', async () => {
    await writeNoteFile(MAIN);
    const result = await keepDuplicateAsOfficial(deps(), {
      noteKey: KEY,
      keepPath: MAIN,
      copyPaths: [COPY],
    });
    expect(result.trashed).toEqual([]);
    expect(result.skipped).toEqual([COPY]);
    expect((await db.noteIndex.get(KEY))?.path).toEqual(MAIN);
  });

  it('旧风格后缀键（<key>-standard）的文件可作为正式条目保留', async () => {
    await writeNoteFile(MAIN, { noteKey: `${KEY}-standard` });
    await writeNoteFile(COPY, { noteKey: `${KEY}-standard` });

    const result = await keepDuplicateAsOfficial(deps(), {
      noteKey: KEY,
      keepPath: MAIN,
      copyPaths: [MAIN, COPY],
    });

    expect(result.trashed).toEqual([COPY]);
    expect(result.indexRow).toMatchObject({ noteKey: KEY, path: MAIN });
    expect((await db.noteIndex.get(KEY))?.path).toEqual(MAIN);
  });
});

describe('文件缺失', () => {
  it('移除索引不删历史版本文件', async () => {
    await db.noteIndex.put(indexRowOf(MAIN));
    await files.writeText(['.history', KEY, '500-1.md'], '# 旧版');
    await files.writeText(['.history', KEY, '600-2.md'], '# 近版');

    const states = detectExternalNoteStates({
      notes: [],
      index: await db.noteIndex.toArray(),
    });
    expect(stateOf(states)?.status).toBe('missing');

    expect(await removeMissingNoteIndex(deps(), KEY)).toBe(true);
    expect(await db.noteIndex.get(KEY)).toBeUndefined();
    expect((await listNoteHistoryVersions(files, KEY)).map((v) => v.name)).toEqual([
      '600-2.md',
      '500-1.md',
    ]);
  });

  it('没有历史目录时返回空列表，不抛错', async () => {
    expect(await listNoteHistoryVersions(files, KEY)).toEqual([]);
  });

  it('索引不存在时移除索引是幂等的', async () => {
    expect(await removeMissingNoteIndex(deps(), KEY)).toBe(false);
  });
});

describe('外部改正文（真实文件）', () => {
  it('正文被外部改过、sidecar 仍在 → blocks-stale，sidecar 保留', async () => {
    const saved = await files.saveNoteFile(MAIN, {
      content: '# 旧正文',
      meta: { ...metaOf({ contentHash: '' }), noteKey: KEY },
      blocks: [{ type: 'callout', body: '结论' }],
      expectedRev: 0,
    });
    await tamperBody(MAIN, '# 新正文（外部改）');

    const row = buildNoteIndexRow(saved.meta, MAIN, true, clock);
    const doc = parseNoteFile(await files.readText(MAIN))!;
    const meta = readNoteMeta(doc)!;
    await db.noteIndex.put(row);

    const states = detectExternalNoteStates({
      notes: [
        {
          noteKey: KEY,
          meta,
          path: MAIN,
          hasBlocks: true,
          // 扫描时按当前正文重算：与 frontmatter 记录不一致
          actualContentHash: 'recomputed-after-external-edit',
        },
      ],
      index: await db.noteIndex.toArray(),
    });

    const state = stateOf(states)!;
    expect(state.status).toBe('blocks-stale');
    expect(state.blocksStale).toBe(true);
    // sidecar 原样保留（不自动重建）
    expect(JSON.parse(await files.readText([VIDEO_DIR, 'P1 入门.blocks.json']))).toMatchObject(
      { blocks: [{ type: 'callout', body: '结论' }] },
    );
    expect(await exists(MAIN)).toBe(true);
  });
});

describe('清空历史版本', () => {
  it('删除 canonical 与旧键目录，保留其他笔记历史与当前文件', async () => {
    await writeNoteFile(MAIN);
    await files.writeText(['.history', KEY, '500-1.md'], '# old');
    await files.writeText(['.history', `${KEY}-standard`, '400-1.md'], '# legacy');
    await files.writeText(['.history', 'BVother-1', '100-1.md'], '# other');

    const removed = await clearNoteHistory(files, KEY);

    expect(removed).toBe(2);
    const history = await files.listDirectory(['.history'], { depth: 1 });
    expect(history.map((entry) => entry.path.join('/'))).toEqual(['.history/BVother-1']);
    expect(await exists(MAIN)).toBe(true);
  });

  it('没有历史目录时返回 0', async () => {
    expect(await clearNoteHistory(files, KEY)).toBe(0);
  });
});
