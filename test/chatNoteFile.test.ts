// 聊天读写笔记文件与 pending 队列（T9）：读写走 NoteStore/文件服务，队列只存引用。
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  appendChatTurn,
  chatNoteCreateInput,
  flushPendingNoteWrites,
  readChatNote,
  removeChatTurn,
} from '../lib/chat/chatNoteFile';
import type { ChatTurn } from '../lib/chat/types';
import { db, type NoteIndexRow } from '../lib/storage/db';
import { FileServiceError, createFileService, type FileService } from '../lib/notes/fileService';
import { createFileNoteStore } from '../lib/notes/fileNoteStore';
import type { NoteStore } from '../lib/notes/types';
import { makeNoteKey } from '../lib/notes/noteKey';
import {
  countPendingNoteWritesByNoteKey,
  enqueuePendingNoteWrite,
  listPendingNoteWrites,
} from '../lib/notes/pendingWrites';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

let clock = 1_000;
let dir: FakeDirectoryHandle;
let permission: 'granted' | 'denied';
let files: FileService;
let store: NoteStore;

const TARGET = { bvid: 'BV1chat', cid: 55, style: 'standard' as const };
const NOTE_KEY = makeNoteKey(TARGET);
const VIDEO = {
  title: '操作系统课程',
  partTitle: 'P1 导论',
  owner: 'up主',
  cover: 'https://i0.hdslb.com/cover.jpg',
  duration: 600,
};

function createInput() {
  return chatNoteCreateInput(TARGET, VIDEO);
}

function turnOf(overrides: Partial<ChatTurn> = {}): ChatTurn {
  return {
    id: 'turn-1',
    clientRequestId: 'req-1',
    topicId: 'topic-1',
    question: '什么是进程？',
    answerMd: '进程是资源分配的基本单位。',
    anchorTime: 30,
    status: 'done',
    noteWriteStatus: 'pending',
    createdAt: 1,
    ...overrides,
  };
}

function noteFile(): { path: string[]; content: string } {
  const row = dir.children.get(`操作系统课程 [BV1chat]`);
  expect(row).toBeDefined();
  const file = row!.files.get('P1 导论.md');
  expect(file).toBeDefined();
  return {
    path: [`操作系统课程 [BV1chat]`, 'P1 导论.md'],
    content: file!.content,
  };
}

beforeEach(async () => {
  clock = 1_000;
  dir = fakeDirectoryHandle();
  permission = 'granted';
  await db.noteIndex.clear();
  await db.pendingNoteWrites.clear();
  files = createFileService({
    getDirectory: async () => {
      if (permission === 'denied') {
        throw new FileServiceError('needs-permission', '「我的笔记」的读写权限已失效');
      }
      return dir;
    },
  });
  store = createFileNoteStore({ files, index: db.noteIndex, now: () => clock });
});

describe('聊天读取笔记文件', () => {
  it('文件存在时返回正文；文件缺失时给出省略摘录的原因', async () => {
    await store.create(createInput());
    await store.save(NOTE_KEY, { contentMd: '# 正文\n\n笔记内容' });

    const hit = await readChatNote(store, NOTE_KEY);
    expect(hit.content).toContain('笔记内容');
    expect(hit.unavailableReason).toBeUndefined();

    const miss = await readChatNote(store, 'BV1chat-99');
    expect(miss.content).toBeUndefined();
    expect(miss.unavailableReason).toContain('不存在');
  });

  it('权限不可用时返回原因，不抛出、不回退 Dexie 正文', async () => {
    await db.notes.add({
      bvid: 'BV1chat',
      cid: 55,
      title: '旧笔记',
      contentMd: 'DEXIE 正文',
      template: 'blank',
      source: 'manual',
      dirty: false,
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    // 索引里有笔记（此前已落盘），权限被收回后读取失败
    await store.create(createInput());
    permission = 'denied';

    const read = await readChatNote(store, NOTE_KEY);
    expect(read.content).toBeUndefined();
    expect(read.unavailableReason).toContain('读写权限已失效');
  });
});

describe('聊天回答追加到笔记文件', () => {
  it('笔记文件不存在时按课程元数据创建，并写入问答块', async () => {
    const note = await appendChatTurn(store, {
      turn: turnOf(),
      noteKey: NOTE_KEY,
      createInput: createInput(),
    });

    expect(note.noteKey).toBe(NOTE_KEY);
    const file = noteFile();
    expect(file.content).toContain('什么是进程？');
    expect(file.content).toContain('进程是资源分配的基本单位。');
    expect(file.content).toContain('## 学习问答');
  });

  it('索引有行但文件已被外部删除时，清掉陈旧索引并重建文件', async () => {
    const stale: NoteIndexRow = {
      noteKey: NOTE_KEY,
      bvid: TARGET.bvid,
      cid: TARGET.cid,
      style: TARGET.style,
      title: '外部删除前的标题',
      template: 'blank',
      source: 'manual',
      createdAt: 1,
      updatedAt: 1,
      rev: 1,
      contentHash: 'stale-hash',
      path: ['外部删除前 [BV1chat]', '旧文件.md'],
      hasBlocks: false,
      indexedAt: 1,
    };
    await db.noteIndex.put(stale);

    const note = await appendChatTurn(store, {
      turn: turnOf(),
      noteKey: NOTE_KEY,
      createInput: createInput(),
    });

    expect(note.noteKey).toBe(NOTE_KEY);
    expect(note.contentMd).toContain('进程是资源分配的基本单位。');
    expect(noteFile().content).toContain('什么是进程？');
    expect((await db.noteIndex.get(NOTE_KEY))?.path).toEqual([
      '操作系统课程 [BV1chat]',
      'P1 导论.md',
    ]);
  });

  it('同一 chatEntryId 重复追加原地替换，不产生重复问答块', async () => {
    const first = await appendChatTurn(store, {
      turn: turnOf(),
      noteKey: NOTE_KEY,
      createInput: createInput(),
    });
    const second = await appendChatTurn(store, {
      turn: turnOf({ answerMd: '更新后的答案' }),
      noteKey: NOTE_KEY,
      createInput: createInput(),
    });

    expect(second.rev).toBe(first.rev + 1);
    const content = noteFile().content;
    expect(content.split('bilinote-chat:start chatEntryId=turn-1').length - 1).toBe(1);
    expect(content).toContain('更新后的答案');
    expect(content).not.toContain('进程是资源分配的基本单位。');
  });

  it('并发追加串行执行，两个问答块都不丢', async () => {
    await store.create(createInput());
    const [a, b] = await Promise.all([
      appendChatTurn(store, { turn: turnOf(), noteKey: NOTE_KEY }),
      appendChatTurn(store, {
        turn: turnOf({ id: 'turn-2', question: '线程是什么？', answerMd: '调度单位。' }),
        noteKey: NOTE_KEY,
      }),
    ]);

    expect(Math.abs(a.rev - b.rev)).toBe(1);
    const content = noteFile().content;
    expect(content).toContain('进程是资源分配的基本单位。');
    expect(content).toContain('调度单位。');
  });

  it('撤销只移除目标问答块', async () => {
    await store.create(createInput());
    const saved = await appendChatTurn(store, { turn: turnOf(), noteKey: NOTE_KEY });
    const undone = await removeChatTurn(store, NOTE_KEY, 'turn-1');

    expect(undone?.rev).toBe(saved.rev + 1);
    expect(noteFile().content).not.toContain('什么是进程？');
    // 幂等：再撤销一次不改文件
    expect((await removeChatTurn(store, NOTE_KEY, 'turn-1'))?.rev).toBe(undone!.rev);
  });
});

describe('pendingNoteWrites 队列', () => {
  it('只存 noteKey / chatEntryId / turnId / createdAt 引用，不存问答正文', async () => {
    await enqueuePendingNoteWrite({ noteKey: NOTE_KEY, chatEntryId: 'turn-1', turnId: 'turn-1' });
    const rows = await listPendingNoteWrites(NOTE_KEY);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: expect.any(Number),
      noteKey: NOTE_KEY,
      chatEntryId: 'turn-1',
      turnId: 'turn-1',
      createdAt: expect.any(Number),
    });
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['chatEntryId', 'createdAt', 'id', 'noteKey', 'turnId'].sort(),
    );
    // 重复入队按 chatEntryId 幂等
    await enqueuePendingNoteWrite({ noteKey: NOTE_KEY, chatEntryId: 'turn-1', turnId: 'turn-1' });
    expect(await listPendingNoteWrites()).toHaveLength(1);
    expect(await countPendingNoteWritesByNoteKey()).toEqual({ [NOTE_KEY]: 1 });
  });

  it('补写新建笔记时使用轮次记录的风格（noteKey 不再携带风格）', async () => {
    await enqueuePendingNoteWrite({
      noteKey: NOTE_KEY,
      chatEntryId: 'turn-1',
      turnId: 'turn-1',
    });
    let seenStyle: string | undefined;

    const summary = await flushPendingNoteWrites({
      store,
      getTurn: async (id) =>
        id === 'turn-1' ? turnOf({ noteStyle: 'exam' }) : undefined,
      resolveCreateInput: async (target) => {
        seenStyle = target.style;
        return chatNoteCreateInput({ ...TARGET, style: target.style }, VIDEO);
      },
    });

    expect(summary.written).toBe(1);
    expect(seenStyle).toBe('exam');
    expect((await store.get(NOTE_KEY))?.style).toBe('exam');
  });

  it('补写时从聊天记录重建内容，成功后清空队列行并回写状态', async () => {
    await store.create(createInput());
    await enqueuePendingNoteWrite({ noteKey: NOTE_KEY, chatEntryId: 'turn-1', turnId: 'turn-1' });
    const written: string[] = [];

    const summary = await flushPendingNoteWrites({
      store,
      getTurn: async (id) => (id === 'turn-1' ? turnOf() : undefined),
      resolveCreateInput: async () => createInput(),
      onWritten: async (row) => {
        written.push(row.chatEntryId);
      },
    });

    expect(summary).toEqual({ written: 1, discarded: 0, failed: 0 });
    expect(written).toEqual(['turn-1']);
    expect(await listPendingNoteWrites()).toEqual([]);
    expect(noteFile().content).toContain('进程是资源分配的基本单位。');
  });

  it('聊天轮次已删除时丢弃队列行并提示', async () => {
    await enqueuePendingNoteWrite({ noteKey: NOTE_KEY, chatEntryId: 'turn-1', turnId: 'turn-1' });
    const discarded: string[] = [];

    const summary = await flushPendingNoteWrites({
      store,
      getTurn: async () => undefined,
      resolveCreateInput: async () => createInput(),
      onDiscarded: (row, message) => {
        discarded.push(`${row.chatEntryId}:${message}`);
      },
    });

    expect(summary).toEqual({ written: 0, discarded: 1, failed: 0 });
    expect(discarded[0]).toContain('turn-1');
    expect(discarded[0]).toContain('已删除');
    expect(await listPendingNoteWrites()).toEqual([]);
  });

  it('权限仍不可用时保留队列行，不丢内容', async () => {
    permission = 'denied';
    await enqueuePendingNoteWrite({ noteKey: NOTE_KEY, chatEntryId: 'turn-1', turnId: 'turn-1' });

    const summary = await flushPendingNoteWrites({
      store,
      getTurn: async () => turnOf(),
      resolveCreateInput: async () => createInput(),
    });

    expect(summary).toEqual({ written: 0, discarded: 0, failed: 1 });
    expect(await listPendingNoteWrites()).toHaveLength(1);
  });
});
