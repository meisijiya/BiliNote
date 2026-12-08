// Dexie 元数据层回归：字幕/分析缓存原子写；课程页复用只认 noteIndex（笔记正文不在 Dexie）
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  db,
  findCoursePageId,
  getCachedSummary,
  getLatestSummary,
  saveSubtitle,
  saveSummary,
  type NoteIndexRow,
} from '../lib/storage';

beforeEach(async () => {
  await db.notes.clear();
  await db.subtitles.clear();
  await db.summaries.clear();
  await db.notionMappings.clear();
  await db.noteIndex.clear();
});

function noteIndexRow(overrides: Partial<NoteIndexRow> = {}): NoteIndexRow {
  return {
    noteKey: 'BV1a-100-standard',
    bvid: 'BV1a',
    cid: 100,
    style: 'standard',
    title: '测试笔记',
    template: 'blank',
    source: 'manual',
    createdAt: 1,
    updatedAt: 2,
    rev: 1,
    contentHash: 'hash',
    path: ['测试 [BV1a]', 'P1 [standard].md'],
    hasBlocks: false,
    indexedAt: 2,
    ...overrides,
  };
}

describe('升级兼容：旧引用表只读保留', () => {
  it('noteVersions 表与 noteId 索引不被任何版本删除（迁移源）', () => {
    expect(db.tables.map((table) => table.name)).toContain('noteVersions');
    const indexNames = (table: { schema: { indexes: { name: string }[] } }) =>
      table.schema.indexes.map((index) => index.name);
    expect(indexNames(db.noteVersions)).toContain('noteId');
    expect(indexNames(db.notionMappings)).toContain('noteId');
    expect(indexNames(db.connectorSync)).toContain('noteId');
  });
});

describe('saveSubtitle / saveSummary 原子写（P2：无 delete→add）', () => {
  const cues = [{ start: 0, end: 1, text: '你好' }];

  it('saveSubtitle 重复写同一 [bvid+cid] → 仍只有一行且 id 稳定', async () => {
    await saveSubtitle({ bvid: 'BV1a', cid: 1, lang: 'zh', source: 'human', cues, fetchedAt: 1 });
    const first = await db.subtitles.where('[bvid+cid]').equals(['BV1a', 1]).first();
    await saveSubtitle({
      bvid: 'BV1a',
      cid: 1,
      lang: 'zh-CN',
      source: 'ai',
      cues: [...cues, { start: 1, end: 2, text: '世界' }],
      fetchedAt: 2,
    });
    const rows = await db.subtitles.where('[bvid+cid]').equals(['BV1a', 1]).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(first?.id);
    expect(rows[0].lang).toBe('zh-CN');
    expect(rows[0].cues).toHaveLength(2);
  });

  it('saveSubtitle 并发写同一键 → 最终仍只有一行', async () => {
    await Promise.all([
      saveSubtitle({ bvid: 'BV1a', cid: 1, lang: 'zh', source: 'human', cues, fetchedAt: 1 }),
      saveSubtitle({ bvid: 'BV1a', cid: 1, lang: 'zh', source: 'ai', cues, fetchedAt: 2 }),
    ]);
    expect(await db.subtitles.where('[bvid+cid]').equals(['BV1a', 1]).count()).toBe(1);
  });

  it('saveSummary 重复写同一 [bvid+cid+modelId] → 一行；不同 modelId → 各自一行', async () => {
    const result = { outline: [], sections: [], keyPoints: [], extensions: [], caveats: [] };
    await saveSummary({ bvid: 'BV1a', cid: 1, modelId: 'kimi/k2@https://a', result, createdAt: 1 });
    await saveSummary({ bvid: 'BV1a', cid: 1, modelId: 'kimi/k2@https://a', result, createdAt: 2 });
    expect(await db.summaries.count()).toBe(1);
    expect((await getCachedSummary('BV1a', 1, 'kimi/k2@https://a'))?.createdAt).toBe(2);

    await saveSummary({ bvid: 'BV1a', cid: 1, modelId: 'kimi/k2@https://b', result, createdAt: 3 });
    expect(await db.summaries.count()).toBe(2);
  });

  it('saveSummary 风格是独立维度：同模型不同风格并存；getLatestSummary 优先指定风格', async () => {
    const result = { outline: [], sections: [], keyPoints: [], extensions: [], caveats: [] };
    await saveSummary({ bvid: 'BV1s', cid: 1, modelId: 'm', style: 'standard', result, createdAt: 1 });
    await saveSummary({ bvid: 'BV1s', cid: 1, modelId: 'm', style: 'brief', result, createdAt: 2 });
    expect(await db.summaries.count()).toBe(2);
    expect((await getCachedSummary('BV1s', 1, 'm', 'brief'))?.createdAt).toBe(2);
    // 指定 missing 风格 → 退回最新任意风格
    expect((await getLatestSummary('BV1s', 1, 'exam'))?.style).toBe('brief');
    expect((await getLatestSummary('BV1s', 1, 'standard'))?.style).toBe('standard');
  });
});

describe('findCoursePageId scope（C4）', () => {
  it('只返回同一 rootPageId（及 botId 双侧已知时一致）下的课程页', async () => {
    await db.noteIndex.put(noteIndexRow());
    await db.notionMappings.add({
      noteKey: 'BV1a-100-standard',
      coursePageId: 'course-root1',
      rootPageId: 'root-1',
      lastSyncedAt: 1,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    });

    // 同根 → 复用
    expect(await findCoursePageId('BV1a', { rootPageId: 'root-1' })).toBe('course-root1');
    // 不同根 → 不复用
    expect(await findCoursePageId('BV1a', { rootPageId: 'root-2' })).toBeUndefined();
    // 不传 scope → 旧行为（任意映射）
    expect(await findCoursePageId('BV1a')).toBe('course-root1');
    // 没有索引（未落盘笔记）→ 不复用
    expect(await findCoursePageId('BV1b')).toBeUndefined();
  });
});
