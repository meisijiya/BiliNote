/**
 * 聊天与笔记文件的衔接（T9）：上下文读文件、回答追加写文件、pending 队列补写。
 *
 * 所有读写都经 NoteStore（生产环境背后是 offscreen 单写队列），不碰 Dexie 正文：
 * 聊天上下文读失败时省略摘录，写入权限不可用时只记录引用等恢复后补写。
 * 追加按 chatEntryId 幂等（appendQaBlock 原地替换），CAS 冲突最多重放 3 次。
 */
import { appendQaBlock, buildChatNoteInit, removeQaBlock } from './noteWriter';
import type { ChatTurn } from './types';
import { parseNoteKey } from '../notes/noteKey';
import {
  deletePendingNoteWrite,
  listPendingNoteWrites,
} from '../notes/pendingWrites';
import { NoteFileConflictError, NoteStoreError } from '../notes/fileNoteStore';
import type { CreateNoteInput, NoteRecord, NoteRef, NoteStore } from '../notes/types';
import type { PendingNoteWriteRow } from '../storage/db';
import type { NoteStyle } from '../summarize/style';

const MAX_APPEND_ATTEMPTS = 3;

/** 目标笔记身份：同一视频同一分P同一风格只有一份笔记 */
export interface ChatNoteTarget {
  bvid: string;
  cid: number;
  style: NoteStyle;
}

/** 创建笔记文件所需的课程展示元数据 */
export interface ChatNoteVideoMeta {
  title: string;
  partTitle?: string;
  owner?: string;
  cover?: string;
  duration?: number;
  /** 视频页链接（含分P参数） */
  url?: string;
}

/** 读取结果：content 存在 → 作为摘录发送；否则给出省略原因（UI 明确提示） */
export interface ChatNoteReadResult {
  content?: string;
  unavailableReason?: string;
}

export interface AppendChatTurnInput {
  /** 只取写笔记需要的字段（answerMd 用调用方传入的最新值） */
  turn: Pick<ChatTurn, 'id' | 'anchorTime' | 'question' | 'answerMd'>;
  noteKey: string;
  /** 文件不存在时用于创建；缺省则不自动创建，文件缺失按失败处理 */
  createInput?: CreateNoteInput;
}

export interface FlushPendingNoteWritesDeps {
  store: NoteStore;
  /** 按 turnId 读聊天轮次；已删除时返回 undefined */
  getTurn(turnId: string): Promise<ChatTurn | undefined>;
  /** 补写时重建创建入参（笔记文件缺失且索引无行时用） */
  resolveCreateInput(
    target: ChatNoteTarget,
  ): Promise<CreateNoteInput | undefined> | CreateNoteInput | undefined;
  onWritten?(row: PendingNoteWriteRow, note: NoteRecord): Promise<void> | void;
  onDiscarded?(row: PendingNoteWriteRow, message: string): void;
}

export interface FlushPendingNoteWritesResult {
  written: number;
  discarded: number;
  failed: number;
}

/**
 * 聊天笔记写链：追加/撤销/补写串行执行（offscreen 队列之外再兜一层，
 * 保证读-改-写不会在同一进程内交错；跨进程写入仍由文件 CAS 拦截）。
 */
let writeChain: Promise<unknown> = Promise.resolve();

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const job = writeChain.then(task, task);
  writeChain = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

export function chatTargetOf(turn: ChatTurn): ChatNoteTarget | undefined {
  return turn.noteKey ? parseNoteKey(turn.noteKey) : undefined;
}

/** 由课程上下文构建新建笔记的入参（首次问答自动建笔记） */
export function chatNoteCreateInput(
  target: ChatNoteTarget,
  video: ChatNoteVideoMeta,
): CreateNoteInput {
  const partLabel = video.partTitle;
  const title = partLabel ? `${video.title} · ${partLabel}` : video.title;
  return {
    bvid: target.bvid,
    cid: target.cid,
    style: target.style,
    title,
    videoTitle: video.title,
    ...(partLabel !== undefined ? { partTitle: partLabel } : {}),
    ...(video.owner !== undefined ? { owner: video.owner } : {}),
    ...(video.cover !== undefined ? { cover: video.cover } : {}),
    ...(video.duration !== undefined ? { duration: video.duration } : {}),
    source: 'mixed',
    contentMd: buildChatNoteInit({
      videoTitle: video.title,
      ...(partLabel !== undefined ? { partLabel } : {}),
      ...(video.owner !== undefined ? { owner: video.owner } : {}),
      url: video.url ?? `https://www.bilibili.com/video/${target.bvid}`,
      generatedAt: new Date(),
    }),
  };
}

/** noteKey 对应的笔记正文读取；失败时只返回原因，不抛出、不回退 Dexie 正文 */
export async function readChatNote(
  store: NoteStore,
  noteKey: NoteRef,
): Promise<ChatNoteReadResult> {
  try {
    const note = await store.get(noteKey);
    if (!note) {
      return { unavailableReason: '笔记文件不存在，本轮未附带笔记摘录' };
    }
    return { content: note.contentMd };
  } catch (e) {
    const message = e instanceof Error && e.message ? e.message : String(e);
    return { unavailableReason: `无法读取笔记文件：${message}（本轮未附带笔记摘录）` };
  }
}

async function ensureNote(
  store: NoteStore,
  noteKey: string,
  createInput?: CreateNoteInput,
): Promise<NoteRecord> {
  const existing = await store.get(noteKey);
  if (existing) return existing;
  if (!createInput) {
    throw new NoteStoreError('not-found', `笔记文件不存在：${noteKey}`);
  }
  try {
    return await store.create(createInput);
  } catch (e) {
    // 并发创建撞车：磁盘上已有同键文件时按最新内容继续
    if (e instanceof NoteFileConflictError && e.latest) return e.latest;
    // 索引里有陈旧行、文件已被外部删除：get 返回 undefined，但 create 仍会撞
    // already-exists。再读一次排除并发创建，然后清掉陈旧索引行并重建文件。
    if (e instanceof NoteStoreError && e.kind === 'already-exists') {
      const raced = await store.get(noteKey);
      if (raced) return raced;
      await store.remove(noteKey);
      return await store.create(createInput);
    }
    throw e;
  }
}

async function latestNote(store: NoteStore, noteKey: string): Promise<NoteRecord> {
  const note = await store.get(noteKey);
  if (!note) throw new NoteStoreError('not-found', `笔记文件不存在：${noteKey}`);
  return note;
}

async function doAppendChatTurn(
  store: NoteStore,
  input: AppendChatTurnInput,
): Promise<NoteRecord> {
  const entry = {
    chatEntryId: input.turn.id,
    anchorTime: input.turn.anchorTime,
    question: input.turn.question,
    answerMd: input.turn.answerMd,
  };
  let note = await ensureNote(store, input.noteKey, input.createInput);
  for (let attempt = 1; ; attempt++) {
    const contentMd = appendQaBlock(note.contentMd, entry);
    try {
      return await store.save(
        input.noteKey,
        { contentMd },
        { expectedRev: note.rev, expectedContentHash: note.contentHash },
      );
    } catch (e) {
      // 冲突：编辑器/外部改过文件 → 读最新内容重放；块级幂等保证不重复
      if (e instanceof NoteFileConflictError && attempt < MAX_APPEND_ATTEMPTS) {
        note = await latestNote(store, input.noteKey);
        continue;
      }
      throw e;
    }
  }
}

/** 追加一轮问答（幂等）；文件不存在时按 createInput 创建 */
export function appendChatTurn(
  store: NoteStore,
  input: AppendChatTurnInput,
): Promise<NoteRecord> {
  return serialize(() => doAppendChatTurn(store, input));
}

/** 撤销一轮问答（按 chatEntryId 只移除该块；块不存在时原样返回） */
export function removeChatTurn(
  store: NoteStore,
  noteKey: string,
  chatEntryId: string,
): Promise<NoteRecord | undefined> {
  return serialize(async () => {
    let note = await store.get(noteKey);
    if (!note) return undefined;
    for (let attempt = 1; ; attempt++) {
      const contentMd = removeQaBlock(note.contentMd, chatEntryId);
      if (contentMd === note.contentMd) return note;
      try {
        return await store.save(
          noteKey,
          { contentMd },
          { expectedRev: note.rev, expectedContentHash: note.contentHash },
        );
      } catch (e) {
        if (e instanceof NoteFileConflictError && attempt < MAX_APPEND_ATTEMPTS) {
          note = await latestNote(store, noteKey);
          continue;
        }
        throw e;
      }
    }
  });
}

async function doFlushPendingNoteWrites(
  deps: FlushPendingNoteWritesDeps,
  noteKey?: string,
): Promise<FlushPendingNoteWritesResult> {
  const result: FlushPendingNoteWritesResult = { written: 0, discarded: 0, failed: 0 };
  const rows = await listPendingNoteWrites(noteKey);
  for (const row of rows) {
    const turn = (await deps.getTurn(row.turnId)) ?? (await deps.getTurn(row.chatEntryId));
    if (!turn) {
      // 聊天轮次已删除：内容已不可重建 → 丢弃并提示
      await deletePendingNoteWrite(row.chatEntryId);
      result.discarded += 1;
      deps.onDiscarded?.(row, '对应的聊天轮次已删除，待写入内容已丢弃');
      continue;
    }
    if (turn.status !== 'done') {
      result.failed += 1;
      continue;
    }
    const parsed = parseNoteKey(row.noteKey) ?? chatTargetOf(turn);
    if (!parsed) {
      result.failed += 1;
      continue;
    }
    // noteKey 已不再携带风格：补写新建笔记时以轮次记录的风格为准
    const target =
      turn.noteStyle !== undefined ? { ...parsed, style: turn.noteStyle } : parsed;
    try {
      const createInput = await deps.resolveCreateInput(target);
      const note = await doAppendChatTurn(deps.store, {
        turn,
        noteKey: row.noteKey,
        ...(createInput ? { createInput } : {}),
      });
      await deletePendingNoteWrite(row.chatEntryId);
      result.written += 1;
      await deps.onWritten?.(row, note);
    } catch {
      // 权限仍未恢复 / 磁盘错误：保留队列等下次触发
      result.failed += 1;
    }
  }
  return result;
}

/** 补写 pending 队列（目录恢复授权 / noteSaved / 后台启动时触发） */
export function flushPendingNoteWrites(
  deps: FlushPendingNoteWritesDeps,
  noteKey?: string,
): Promise<FlushPendingNoteWritesResult> {
  return serialize(() => doFlushPendingNoteWrites(deps, noteKey));
}
