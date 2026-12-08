// NoteStore 领域端口接缝测试：fake-indexeddb 提供浏览器级 indexedDB，不依赖 FSA
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, recordStudyEvent } from '../lib/storage';
import {
  createDexieNoteStore,
  makeNoteKey,
  NoteConflictError,
  type NoteRecord,
} from '../lib/notes';

let clock = 1_000;

const store = createDexieNoteStore({
  notes: db.notes,
  noteVersions: db.noteVersions,
  notionMappings: db.notionMappings,
  connectorSync: db.connectorSync,
  runTransaction: (fn) =>
    db.transaction('rw', [db.notes, db.noteVersions, db.notionMappings, db.connectorSync], fn),
  recordStudyEvent,
  now: () => clock,
});

beforeEach(async () => {
  clock = 1_000;
  await db.notes.clear();
  await db.noteVersions.clear();
  await db.notionMappings.clear();
  await db.connectorSync.clear();
  await db.studyEvents.clear();
});

function noteInput(contentMd = '# 初始内容') {
  return { bvid: 'BV1a', cid: 100, title: '测试笔记', contentMd };
}

describe('noteKey 生成', () => {
  it('由 bvid-cid-style 用连字符拼接，style 缺省为 standard', () => {
    expect(makeNoteKey({ bvid: 'BV1a', cid: 100 })).toBe('BV1a-100-standard');
    expect(makeNoteKey({ bvid: 'BV1a', cid: 100, style: 'standard' })).toBe(
      'BV1a-100-standard',
    );
    expect(makeNoteKey({ bvid: 'BV1a', cid: 100, style: 'exam' })).toBe('BV1a-100-exam');
  });
});

describe('NoteStore 读写往返', () => {
  it('create 返回带 noteKey 的笔记；可按 noteKey 或运行时行号读取', async () => {
    const note = await store.create(noteInput());
    expect(note.noteKey).toBe('BV1a-100-standard');
    expect(note.style).toBe('standard');
    expect(note.rev).toBe(1);
    expect(note.id).toBeTypeOf('number');

    const byKey = await store.get(note.noteKey);
    const byId = await store.get(note.id!);
    expect(byKey?.contentMd).toBe('# 初始内容');
    expect(byId?.noteKey).toBe(note.noteKey);
  });

  it('save 写入正文与 blocks 后重新读取内容一致；每次写入 rev+1', async () => {
    const note = await store.create(noteInput());
    const blocks = [{ type: 'callout' as const, body: '结论' }];
    const saved = await store.save(
      note.noteKey,
      { contentMd: '# 第二版', blocks },
      { expectedRev: 1 },
    );
    expect(saved.rev).toBe(2);
    expect(saved.contentMd).toBe('# 第二版');
    expect(saved.blocks).toEqual(blocks);

    const reread = await store.get(note.noteKey);
    expect(reread?.contentMd).toBe('# 第二版');
    expect(reread?.blocks).toEqual(blocks);
  });

  it('显式 style 生成独立 noteKey，读回对应风格', async () => {
    const note = await store.create({ ...noteInput(), style: 'brief' });
    expect(note.noteKey).toBe('BV1a-100-brief');
    expect((await store.get('BV1a-100-brief'))?.title).toBe('测试笔记');
  });
});

describe('NoteStore 列表', () => {
  it('list 按 updatedAt 倒序；按 bvid 过滤', async () => {
    const a = await store.create(noteInput());
    clock = 1_001;
    await store.create({ bvid: 'BV2b', cid: 1, title: '另一个视频', contentMd: 'x' });
    clock = 1_002;
    const newer = await store.save(a.noteKey, { title: '更新过' }, { expectedRev: 1 });
    expect(newer.updatedAt).toBeGreaterThanOrEqual(a.updatedAt);

    const all = await store.list();
    expect(all).toHaveLength(2);
    expect(all[0].title).toBe('更新过');

    const onlyBv2 = await store.list({ bvid: 'BV2b' });
    expect(onlyBv2.map((n) => n.bvid)).toEqual(['BV2b']);
  });
});

describe('NoteStore CAS 乐观锁', () => {
  it('expectedRev 匹配 → 成功；不匹配 → 抛 NoteConflictError 并携带最新行', async () => {
    const note = await store.create(noteInput());
    await store.save(note.noteKey, { contentMd: '# 别人先写了' }, { expectedRev: 1 });

    const err = await store
      .save(note.noteKey, { contentMd: '# 基于旧版' }, { expectedRev: 1 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(NoteConflictError);
    const conflict = err as NoteConflictError;
    expect(conflict.latest.rev).toBe(2);
    expect(conflict.latest.contentMd).toBe('# 别人先写了');
    expect((await store.get(note.noteKey))?.contentMd).toBe('# 别人先写了');
  });

  it('并发基于同一 rev 的两次保存只有一个成功', async () => {
    const note = await store.create(noteInput());
    const results = await Promise.allSettled([
      store.save(note.noteKey, { contentMd: '# A' }, { expectedRev: 1 }),
      store.save(note.noteKey, { contentMd: '# B' }, { expectedRev: 1 }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results.filter(
        (r) => r.status === 'rejected' && r.reason instanceof NoteConflictError,
      ),
    ).toHaveLength(1);
    expect((await store.get(note.noteKey))?.rev).toBe(2);
  });
});

describe('NoteStore 删除', () => {
  it('remove 后读取为空，并清掉版本与同步映射', async () => {
    const note = await store.create(noteInput());
    await store.save(note.noteKey, { contentMd: '# 有版本' }, { expectedRev: 1 });
    await db.notionMappings.add({
      noteId: note.id!,
      lastSyncedAt: 1,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    });

    await store.remove(note.noteKey);
    expect(await store.get(note.noteKey)).toBeUndefined();
    expect(await db.noteVersions.where('noteId').equals(note.id!).count()).toBe(0);
    expect(await db.notionMappings.where('noteId').equals(note.id!).count()).toBe(0);
  });
});

// 编译期约束：端口返回的笔记形状包含元数据 + 正文 + blocks
const _shape: NoteRecord | undefined = undefined;
void _shape;
