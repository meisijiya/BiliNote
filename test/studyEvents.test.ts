// 只增不删的学习事件表：幂等记录、回填、删除笔记/缓存后历史不丢
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 回填标记存在 chrome.storage.local：用内存桩替代
const memory: Record<string, unknown> = {};
vi.mock('wxt/browser', () => ({
  browser: {
    storage: {
      local: {
        get: async (key: string) => (key in memory ? { [key]: memory[key] } : {}),
        set: async (obj: Record<string, unknown>) => {
          Object.assign(memory, obj);
        },
      },
    },
  },
}));
import { backfillStudyEvents, db, deleteSummaryCache, recordStudyEvent, saveSummary } from '../lib/storage';

async function seedLegacyNote(): Promise<number> {
  return (await db.notes.add({
    bvid: 'BV1',
    cid: 1,
    title: 'n',
    contentMd: 'x',
    template: 'blank',
    source: 'manual',
    dirty: false,
    rev: 1,
    createdAt: 1,
    updatedAt: 1,
  })) as number;
}

beforeEach(async () => {
  for (const k of Object.keys(memory)) delete memory[k];
  await Promise.all([
    db.notes.clear(),
    db.summaries.clear(),
    db.studyEvents.clear(),
    db.chatTurns.clear(),
    db.chatTopics.clear(),
    db.chatSessions.clear(),
  ]);
});

describe('studyEvents 只增不删', () => {
  it('删除旧 Dexie 笔记行后事件仍在', async () => {
    const noteId = await seedLegacyNote();
    await recordStudyEvent({ key: `note:${noteId}`, kind: 'note', bvid: 'BV1', cid: 1 });
    expect(await db.studyEvents.count()).toBe(1);
    await db.notes.delete(noteId);
    expect(await db.notes.count()).toBe(0);
    expect(await db.studyEvents.count()).toBe(1);
  });

  it('删除分析缓存后事件仍在', async () => {
    await saveSummary({
      bvid: 'BV1',
      cid: 1,
      modelId: 'm',
      style: 'standard',
      result: { outline: [], sections: [], keyPoints: [], extensions: [], caveats: [] },
      createdAt: Date.now(),
    });
    await recordStudyEvent({ key: 'analyze:BV1:1', kind: 'analyze', bvid: 'BV1', cid: 1 });
    await deleteSummaryCache('BV1');
    expect(await db.summaries.count()).toBe(0);
    expect(await db.studyEvents.where('kind').equals('analyze').count()).toBe(1);
  });

  it('同一 key 重复记录只保留一条', async () => {
    await recordStudyEvent({ key: 'analyze:BV1:1', kind: 'analyze', bvid: 'BV1', cid: 1 });
    await recordStudyEvent({ key: 'analyze:BV1:1', kind: 'analyze', bvid: 'BV1', cid: 1 });
    expect(await db.studyEvents.count()).toBe(1);
  });

  it('首次回填只从存量数据补一次，之后不再重复', async () => {
    await seedLegacyNote();
    await db.studyEvents.clear();
    await backfillStudyEvents();
    const once = await db.studyEvents.count();
    expect(once).toBe(1);
    await backfillStudyEvents();
    expect(await db.studyEvents.count()).toBe(once);
  });

  it('先落了新事件也不会跳过历史回填', async () => {
    await seedLegacyNote();
    await db.studyEvents.clear();
    await recordStudyEvent({ key: 'qa:new', kind: 'qa' });
    await backfillStudyEvents();
    expect(await db.studyEvents.count()).toBe(2);
  });

  it('记录时按本地日期分桶', async () => {
    const ts = new Date(2026, 5, 21, 23, 30).getTime();
    await recordStudyEvent({ key: 'qa:x', kind: 'qa', createdAt: ts });
    const row = await db.studyEvents.toCollection().first();
    expect(row?.day).toBe('2026-06-21');
  });
});
