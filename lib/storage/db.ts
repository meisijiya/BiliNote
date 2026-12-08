/**
 * IndexedDB 本地库（Dexie），见 PRD 6.3。
 * 表：videos / subtitles / summaries / notes（noteVersions 等随笔记功能再加）。
 */
import Dexie, { type EntityTable } from 'dexie';
import { browser } from 'wxt/browser';
import type { Cue, VideoPage } from '../bilibili/types';
import type { AnalysisResult, VisualBlock } from '../summarize/types';
import type { NoteStyle } from '../summarize/style';
import type { ChatSession, ChatTopic, ChatTurn } from '../chat/types';
import { makeNoteKey } from '../notes/noteKey';

export interface VideoRow {
  bvid: string;
  aid: number;
  title: string;
  cover: string;
  owner: string;
  duration: number;
  parts: VideoPage[];
  firstSeenAt: number;
  lastViewedAt: number;
}

/** 字幕来源：UP 主人工 / B站 AI 字幕 / 语音转写（STT，无字幕视频的转写路径） */
export type SubtitleSource = 'human' | 'ai' | 'stt';

export interface SubtitleRow {
  id?: number;
  bvid: string;
  cid: number;
  lang: string;
  source: SubtitleSource;
  cues: Cue[];
  fetchedAt: number;
}

export interface SummaryRow {
  id?: number;
  bvid: string;
  cid: number;
  modelId: string;
  /** 笔记风格（旧行在 v5 迁移时补 'standard'） */
  style?: NoteStyle;
  result: AnalysisResult;
  createdAt: number;
}

/** 课程库条目：有分析结果或有笔记的视频 */
export interface LibraryCourse {
  bvid: string;
  title: string;
  cover: string;
  owner: string;
  duration: number;
  parts: VideoPage[];
  /** 最近一次活动所在分P */
  latestCid: number;
  latestStyle: NoteStyle;
  /** 已缓存的风格 */
  styles: NoteStyle[];
  hasNotes: boolean;
  lastAt: number;
}

export interface NoteRow {
  id?: number;
  bvid: string;
  cid: number;
  title: string;
  contentMd: string;
  template: 'study' | 'work' | 'blank';
  source: 'ai' | 'manual' | 'mixed';
  dirty: boolean;
  /** 生成该笔记时使用的笔记风格（同风格更新判定用） */
  style?: NoteStyle;
  /** 可视化块（可选；外部同步只消费 contentMd） */
  blocks?: VisualBlock[];
  /** 文件化笔记的正文摘要（外部同步跳过未变内容用；旧行可能缺失） */
  contentHash?: string;
  /** 乐观锁版本号（C3）：每次成功写入 +1；升级前的旧行运行时缺失，一律按 1 处理 */
  rev: number;
  createdAt: number;
  updatedAt: number;
}

/** 笔记编辑历史（每份笔记保留最近 10 版，PRD F-05） */
export interface NoteVersionRow {
  id?: number;
  noteId: number;
  contentMd: string;
  createdAt: number;
}

/**
 * 绑定的笔记根目录（单例行，id 固定为 'default'）。
 * handle 为 FSA 目录句柄，可结构化克隆存入 IndexedDB；只展示 name，不存绝对路径。
 */
export interface BindingDirRow {
  id: string;
  name: string;
  handle: FileSystemDirectoryHandle;
  boundAt: number;
}

/**
 * 文件化笔记的 metadata-only 索引（主键 noteKey）。
 *
 * 只保存 frontmatter 元数据、内容摘要与文件位置；正文与 blocks 永远在笔记文件里。
 * 旧的 `notes` 表仍作为迁移源读取，文件化路径不再向它写入。
 */
export interface NoteIndexRow {
  noteKey: string;
  bvid: string;
  cid: number;
  /** 缺省 standard 已由写入方归一 */
  style: NoteStyle;
  title: string;
  partTitle?: string;
  owner?: string;
  cover?: string;
  duration?: number;
  template: 'study' | 'work' | 'blank';
  source: 'ai' | 'manual' | 'mixed';
  createdAt: number;
  updatedAt: number;
  rev: number;
  contentHash: string;
  /** 主笔记文件相对笔记目录的路径段 */
  path: string[];
  hasBlocks: boolean;
  /** 最近一次写入索引的时间 */
  indexedAt: number;
}

/**
 * 待补写笔记队列（T9）：权限/目录不可用时聊天回答无法落盘，先记下引用；
 * 只存 noteKey + 聊天轮次引用，补写时从聊天记录重建问答正文，绝不复制正文。
 */
export interface PendingNoteWriteRow {
  id?: number;
  noteKey: string;
  /** 与 turnId 相同（turn.id 即笔记里的 chatEntryId）；唯一键保证重复入队幂等 */
  chatEntryId: string;
  turnId: string;
  createdAt: number;
}

/** Notion 专用同步状态（含 conflict）；其他连接器无冲突检测（last-write-wins） */
export type NotionSyncStatus = 'pending' | 'syncing' | 'synced' | 'error' | 'conflict';

/** 本地笔记 ↔ Notion 页面树映射（PRD 6.3 / F-07） */
export interface NotionMappingRow {
  id?: number;
  /** 旧引用：Dexie 笔记行号（文件化笔记没有行号；迁移前仅旧映射有值） */
  noteId?: number;
  /** 笔记身份（noteKey）：新映射一律以它定位，不必依赖运行时行号 */
  noteKey?: string;
  /** 上次成功同步时的正文摘要（内容未变则跳过推送） */
  contentHash?: string;
  /** 课程页（视频标题）；首次同步前可能尚未创建 */
  coursePageId?: string;
  /** 章节页（分 P 标题）；单 P 视频无章节页，内容直接写在课程页下 */
  chapterPageId?: string;
  /** 映射所属 scope（C4）：同步根页面。仅在 rootPageId 与当前配置一致时复用页面 id */
  rootPageId?: string;
  /** 映射所属 scope（C4）：集成 bot id；双侧都已知时才参与校验 */
  botId?: string;
  /** 上次同步完成时间（本地 ms） */
  lastSyncedAt: number;
  /** 上次同步后 Notion 页面的 last_edited_time（ISO 字符串原样保存，冲突检测基线） */
  notionLastEditedTime: string;
  syncStatus: NotionSyncStatus;
  error?: string;
}

export const db = new Dexie('bilinote') as Dexie & {
  videos: EntityTable<VideoRow, 'bvid'>;
  subtitles: EntityTable<SubtitleRow, 'id'>;
  summaries: EntityTable<SummaryRow, 'id'>;
  notes: EntityTable<NoteRow, 'id'>;
  noteVersions: EntityTable<NoteVersionRow, 'id'>;
  bindingDir: EntityTable<BindingDirRow, 'id'>;
  noteIndex: EntityTable<NoteIndexRow, 'noteKey'>;
  pendingNoteWrites: EntityTable<PendingNoteWriteRow, 'id'>;
  notionMappings: EntityTable<NotionMappingRow, 'id'>;
  chatSessions: EntityTable<ChatSession, 'id'>;
  chatTopics: EntityTable<ChatTopic, 'id'>;
  chatTurns: EntityTable<ChatTurn, 'id'>;
  connectorSync: EntityTable<ConnectorSyncRow, 'id'>;
  analysisChunks: EntityTable<AnalysisChunkRow, 'id'>;
  studyEvents: EntityTable<StudyEventRow, 'id'>;
};

db.version(1).stores({
  videos: 'bvid, lastViewedAt',
  subtitles: '++id, &[bvid+cid], bvid',
  summaries: '++id, &[bvid+cid+modelId], [bvid+cid]',
  notes: '++id, bvid, updatedAt',
});

// v2：新增笔记版本历史与 Notion 同步映射（纯加表，无数据迁移）
db.version(2).stores({
  noteVersions: '++id, noteId, createdAt',
  notionMappings: '++id, noteId, syncStatus',
});

// v3：新增 AI Chat 持久化（纯加表，无数据迁移）。
// chatSessions 按 [bvid+cid] 唯一；chatTurns.clientRequestId 唯一（重连/重发去重）。
db.version(3).stores({
  chatSessions: 'id, &[bvid+cid]',
  chatTopics: 'id, sessionId',
  chatTurns: 'id, topicId, &clientRequestId',
});

// v4：新增知识连接器同步映射（纯加表，无数据迁移）。
// connectorSync 按 (noteId, connectorId) 逻辑唯一（见 saveConnectorSync）。
db.version(4).stores({
  connectorSync: '++id, noteId, connectorId',
});

// v5：分析结果缓存增加笔记风格维度（缓存键 [bvid+cid+modelId+style]）；
// 旧行迁移补 style='standard'，保证旧缓存仍能按新键命中。
db.version(5)
  .stores({
    summaries:
      '++id, &[bvid+cid+modelId+style], bvid, [bvid+cid], [bvid+cid+style], createdAt',
  })
  .upgrade((tx) =>
    tx
      .table('summaries')
      .toCollection()
      .modify((row: SummaryRow) => {
        row.style = row.style ?? 'standard';
      }),
  );

// v6：分析分段摘要检查点（SW 被杀后断点续跑，不重复烧已完成分段的 token）
db.version(6).stores({
  analysisChunks: '++id, bvid, [bvid+cid], &[bvid+cid+signature+index]',
});

// v7：学习事件独立成表（只增不删），历史不再随笔记/缓存删除而回退
db.version(7).stores({
  studyEvents: '++id, &key, day, kind, bvid, [day+kind]',
});

// v8：绑定笔记根目录（单行 handle + 目录名；纯加表，无数据迁移）
db.version(8).stores({
  bindingDir: 'id',
});

// v9：文件化笔记的 metadata-only 索引（纯加表，无数据迁移；notes 表仍是迁移源）
db.version(9).stores({
  noteIndex: 'noteKey, bvid, updatedAt, [bvid+style]',
});

// v10：聊天回答的待补写队列（只存引用，不存正文；chatEntryId 唯一保证入队幂等）
db.version(10).stores({
  pendingNoteWrites: '++id, noteKey, &chatEntryId',
});

// v11：同步映射改以 noteKey 定位（旧数字 noteId 关联保留，迁移留待 T8）；
// 映射行记录上次成功同步的 contentHash，内容未变时手动同步直接按「已同步」返回。
db.version(11).stores({
  notionMappings: '++id, noteId, noteKey, syncStatus',
  connectorSync: '++id, noteId, noteKey, connectorId',
});

// ---------- 学习事件 ----------

/** 记录一条学习事件；key 相同则忽略（幂等，重复分析同分 P 不重复计数） */
export async function recordStudyEvent(
  input: Omit<StudyEventRow, 'id' | 'day' | 'createdAt'> & { createdAt?: number },
): Promise<void> {
  const createdAt = input.createdAt ?? Date.now();
  const day = dayKeyOf(createdAt);
  try {
    await db.studyEvents.add({ ...input, day, createdAt });
  } catch (e) {
    // 唯一键冲突是幂等的正常路径；其他失败必须暴露，否则统计会静默缺数据
    if ((e as Error).name !== 'ConstraintError') {
      console.warn('[bilinote] 记录学习事件失败', input.key, e);
    }
  }
}

function dayKeyOf(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/** 回填标记：独立于表内容，避免「先落一条新事件导致历史永不回填」 */
const BACKFILL_FLAG = 'bilinoteStudyBackfilled';

/** 首次升级时把存量数据补成事件；用独立标记判定，只跑一次 */
export async function backfillStudyEvents(): Promise<void> {
  const flag = await browser.storage.local.get(BACKFILL_FLAG);
  if (flag?.[BACKFILL_FLAG]) return;
  const [summaries, notes, turns, topics, sessions] = await Promise.all([
    db.summaries.toArray(),
    db.notes.toArray(),
    db.chatTurns.toArray(),
    db.chatTopics.toArray(),
    db.chatSessions.toArray(),
  ]);
  const bvidByTopic = new Map(
    topics.map((t) => [t.id, sessions.find((s) => s.id === t.sessionId)?.bvid] as const),
  );
  for (const s of summaries) {
    // 一次分析 = 一次活动：key 带 createdAt，同分 P 重分析/换风格不被压成一条
    await recordStudyEvent({
      key: `analyze:${s.bvid}:${s.cid}:${s.createdAt}`,
      kind: 'analyze',
      bvid: s.bvid,
      cid: s.cid,
      createdAt: s.createdAt,
    });
  }
  for (const n of notes) {
    if (!n.id) continue;
    await recordStudyEvent({
      key: `note:${n.id}`,
      kind: 'note',
      bvid: n.bvid,
      cid: n.cid,
      createdAt: n.createdAt,
    });
  }
  for (const t of turns) {
    if (t.status !== 'done') continue;
    const bvid = bvidByTopic.get(t.topicId);
    await recordStudyEvent({
      key: `qa:${t.id}`,
      kind: 'qa',
      ...(bvid ? { bvid } : {}),
      createdAt: t.createdAt,
    });
  }
  await browser.storage.local.set({ [BACKFILL_FLAG]: Date.now() });
}

// ---------- 便捷读写 ----------

const SUBTITLE_TTL = 24 * 60 * 60 * 1000;

export async function getCachedSubtitle(
  bvid: string,
  cid: number,
): Promise<SubtitleRow | undefined> {
  const row = await db.subtitles.where('[bvid+cid]').equals([bvid, cid]).first();
  if (!row) return undefined;
  if (Date.now() - row.fetchedAt > SUBTITLE_TTL) return undefined;
  return row;
}

export async function saveSubtitle(
  row: Omit<SubtitleRow, 'id'>,
): Promise<void> {
  // 单事务内 读旧行 → put（自然唯一键 [bvid+cid]）：不做 delete→add，避免中途丢数据
  await db.transaction('rw', db.subtitles, async () => {
    const old = await db.subtitles.where('[bvid+cid]').equals([row.bvid, row.cid]).first();
    await db.subtitles.put({ ...row, id: old?.id });
  });
}

export async function getCachedSummary(
  bvid: string,
  cid: number,
  modelId: string,
  style: NoteStyle = 'standard',
): Promise<SummaryRow | undefined> {
  return db.summaries
    .where('[bvid+cid+modelId+style]')
    .equals([bvid, cid, modelId, style])
    .first();
}

/** 指定风格下任意模型的最新缓存（切风格时优先命中） */
export async function getCachedSummaryByStyle(
  bvid: string,
  cid: number,
  style: NoteStyle,
): Promise<SummaryRow | undefined> {
  const rows = await db.summaries
    .where('[bvid+cid+style]')
    .equals([bvid, cid, style])
    .sortBy('createdAt');
  return rows[rows.length - 1];
}

/** 当前 cid 最近一次缓存的分析结果；给 style 时优先该风格，缺失则退到任意风格 */
export async function getLatestSummary(
  bvid: string,
  cid: number,
  style?: NoteStyle,
): Promise<SummaryRow | undefined> {
  if (style) {
    const preferred = await getCachedSummaryByStyle(bvid, cid, style);
    if (preferred) return preferred;
  }
  const rows = await db.summaries.where('[bvid+cid]').equals([bvid, cid]).sortBy('createdAt');
  return rows[rows.length - 1];
}

export async function saveSummary(row: Omit<SummaryRow, 'id'>): Promise<void> {
  const style = row.style ?? 'standard';
  // 单事务内 读旧行 → put（自然唯一键 [bvid+cid+modelId+style]）：不做 delete→add
  await db.transaction('rw', db.summaries, async () => {
    const old = await db.summaries
      .where('[bvid+cid+modelId+style]')
      .equals([row.bvid, row.cid, row.modelId, style])
      .first();
    await db.summaries.put({ ...row, style, id: old?.id });
  });
}

/** 只增不删的学习事件：用于统计，删笔记/缓存不会回溯性抹掉历史 */
export interface StudyEventRow {
  id?: number;
  /** 本地时区 'YYYY-MM-DD'，统计按日分桶 */
  day: string;
  kind: 'analyze' | 'note' | 'qa';
  bvid?: string;
  cid?: number;
  /** 去重键：同一来源同一对象只记一次（如 analyze:bvid:cid） */
  key: string;
  createdAt: number;
}

export interface AnalysisChunkRow {
  id?: number;
  bvid: string;
  cid: number;
  /** 断点签名：cue 数 / 首尾时间 / chunk 预算，任一变化即不可复用 */
  signature: string;
  index: number;
  summary: string;
  createdAt: number;
}

/** 读取可复用的分段摘要检查点 */
export async function loadAnalysisChunks(
  bvid: string,
  cid: number,
  signature: string,
): Promise<Map<number, string>> {
  const rows = await db.analysisChunks
    .where('[bvid+cid]')
    .equals([bvid, cid])
    .toArray();
  const out = new Map<number, string>();
  for (const r of rows) if (r.signature === signature) out.set(r.index, r.summary);
  return out;
}

export async function saveAnalysisChunk(row: AnalysisChunkRow): Promise<void> {
  const old = await db.analysisChunks
    .where('[bvid+cid+signature+index]')
    .equals([row.bvid, row.cid, row.signature, row.index])
    .first();
  await db.analysisChunks.put({ ...row, id: old?.id });
}

/** 分析成功后清掉检查点，避免长期占库 */
export async function clearAnalysisChunks(bvid: string, cid: number): Promise<void> {
  await db.analysisChunks.where('[bvid+cid]').equals([bvid, cid]).delete();
}

/** 某视频的全部分析结果（课程库统计风格用） */
export async function listSummariesByVideo(bvid: string): Promise<SummaryRow[]> {
  return db.summaries.where('bvid').equals(bvid).toArray();
}

/** 删除某视频（可按分P限定）的全部分析结果缓存；笔记不受影响 */
export async function deleteSummaryCache(bvid: string, cid?: number): Promise<void> {
  if (cid === undefined) {
    await db.summaries.where('bvid').equals(bvid).delete();
    return;
  }
  await db.summaries.where('[bvid+cid]').equals([bvid, cid]).delete();
}

export async function upsertVideo(video: Omit<VideoRow, 'firstSeenAt' | 'lastViewedAt'>): Promise<void> {
  const existing = await db.videos.get(video.bvid);
  await db.videos.put({
    ...video,
    firstSeenAt: existing?.firstSeenAt ?? Date.now(),
    lastViewedAt: Date.now(),
  });
}

// ---------- 笔记（F-05） ----------

const NOTE_VERSIONS_KEEP = 10;

export async function createNote(
  input: Pick<NoteRow, 'bvid' | 'cid' | 'title' | 'contentMd'> &
    Partial<Pick<NoteRow, 'template' | 'source' | 'style' | 'blocks'>>,
): Promise<NoteRow> {
  const now = Date.now();
  const row: Omit<NoteRow, 'id'> = {
    template: 'blank',
    source: 'manual',
    ...input,
    dirty: true,
    rev: 1,
    createdAt: now,
    updatedAt: now,
  };
  const id = (await db.notes.add(row)) as number;
  await db.noteVersions.add({ noteId: id, contentMd: row.contentMd, createdAt: now });
  await recordStudyEvent({ key: `note:${id}`, kind: 'note', bvid: row.bvid, cid: row.cid });
  return { ...row, id };
}

/** 笔记 CAS 版本冲突（saveNoteCAS 抛出）：携带冲突时刻的最新行，调用方据此重放或提示 */
export class NoteRevConflict extends Error {
  constructor(readonly latest: NoteRow) {
    super('笔记已被其他写入修改（版本冲突）');
    this.name = 'NoteRevConflict';
  }
}

/**
 * 单事务持久化笔记补丁：内容变化时写版本历史（只留最近 10 版），
 * 成功写入一律 rev+1 并标记 dirty（待同步）。
 * expectedRev 提供时做 CAS 校验，不匹配抛 NoteRevConflict。
 */
type NotePatch = Partial<Pick<NoteRow, 'title' | 'contentMd' | 'blocks' | 'style'>>;

async function persistNotePatch(
  id: number,
  patch: NotePatch,
  expectedRev?: number,
): Promise<NoteRow> {
  return db.transaction('rw', db.notes, db.noteVersions, async () => {
    const existing = await db.notes.get(id);
    if (!existing) throw new Error('笔记不存在');
    const currentRev = existing.rev ?? 1; // 升级前的旧行按 1 处理
    if (expectedRev !== undefined && currentRev !== expectedRev) {
      throw new NoteRevConflict(existing);
    }
    const now = Date.now();
    const contentChanged =
      patch.contentMd !== undefined && patch.contentMd !== existing.contentMd;
    const changes = { ...patch, dirty: true, updatedAt: now, rev: currentRev + 1 };
    await db.notes.update(id, changes);
    if (contentChanged) {
      await db.noteVersions.add({ noteId: id, contentMd: patch.contentMd!, createdAt: now });
      const versions = await db.noteVersions.where('noteId').equals(id).sortBy('createdAt');
      const excess = versions.length - NOTE_VERSIONS_KEEP;
      if (excess > 0) {
        await db.noteVersions.bulkDelete(versions.slice(0, excess).map((v) => v.id!));
      }
    }
    return { ...existing, ...changes, id };
  });
}

/**
 * 保存笔记内容（自动保存防抖在 UI 侧处理）。内容变化时写入版本历史，
 * 每份笔记只保留最近 10 版；保存会把笔记标记为 dirty（待同步）。
 * 非 CAS 旧路径：不做版本校验（rev 照常 +1），新写入方请用 saveNoteCAS。
 */
export async function saveNote(
  id: number,
  patch: NotePatch,
): Promise<void> {
  await persistNotePatch(id, patch);
}

/**
 * CAS 保存（C3）：仅当当前 rev === expectedRev 时写入，否则抛 NoteRevConflict
 * （携带最新行）。成功返回写入后的最新行（rev 已 +1）。
 */
export async function saveNoteCAS(
  id: number,
  patch: NotePatch,
  expectedRev: number,
): Promise<NoteRow> {
  return persistNotePatch(id, patch, expectedRev);
}

export async function getNote(id: number): Promise<NoteRow | undefined> {
  return db.notes.get(id);
}

export async function listNotesByVideo(bvid: string): Promise<NoteRow[]> {
  const rows = await db.notes.where('bvid').equals(bvid).sortBy('updatedAt');
  return rows.reverse();
}

/** 全部笔记（无视频上下文的课程库 / 笔记视图） */
export async function listAllNotes(): Promise<NoteRow[]> {
  const rows = await db.notes.orderBy('updatedAt').toArray();
  return rows.reverse();
}

/** 课程库：有分析结果或有笔记的视频，按最近活动倒序 */
export async function listCourseLibrary(): Promise<LibraryCourse[]> {
  const [videos, summaries, notes] = await Promise.all([
    db.videos.toArray(),
    db.summaries.toArray(),
    db.notes.toArray(),
  ]);
  const byBvid = new Map<string, LibraryCourse>();
  const ensure = (bvid: string): LibraryCourse => {
    const hit = byBvid.get(bvid);
    if (hit) return hit;
    const video = videos.find((v) => v.bvid === bvid);
    const row: LibraryCourse = {
      bvid,
      title: video?.title ?? bvid,
      cover: video?.cover ?? '',
      owner: video?.owner ?? '',
      duration: video?.duration ?? 0,
      parts: video?.parts ?? [],
      latestCid: 0,
      latestStyle: 'standard',
      styles: [],
      hasNotes: false,
      lastAt: 0,
    };
    byBvid.set(bvid, row);
    return row;
  };
  for (const s of summaries) {
    const course = ensure(s.bvid);
    const style = s.style ?? 'standard';
    if (!course.styles.includes(style)) course.styles.push(style);
    if (s.createdAt >= course.lastAt) {
      course.lastAt = s.createdAt;
      course.latestCid = s.cid;
      course.latestStyle = style;
    }
  }
  for (const n of notes) {
    const course = ensure(n.bvid);
    course.hasNotes = true;
    if (course.latestCid === 0) course.latestCid = n.cid;
    course.lastAt = Math.max(course.lastAt, n.updatedAt);
  }
  return [...byBvid.values()].sort((a, b) => b.lastAt - a.lastAt);
}

export async function listNoteVersions(noteId: number): Promise<NoteVersionRow[]> {
  const rows = await db.noteVersions.where('noteId').equals(noteId).sortBy('createdAt');
  return rows.reverse();
}

export async function deleteNote(id: number): Promise<void> {
  const row = await db.notes.get(id);
  await db.notes.delete(id);
  await db.noteVersions.where('noteId').equals(id).delete();
  await db.notionMappings.where('noteId').equals(id).delete();
  await db.connectorSync.where('noteId').equals(id).delete();
  if (row) {
    const key = makeNoteKey({ bvid: row.bvid, cid: row.cid, style: row.style });
    await db.notionMappings.where('noteKey').equals(key).delete();
    await db.connectorSync.where('noteKey').equals(key).delete();
  }
}

/** 同步映射的定位方式：noteKey（笔记身份）或旧数字行号 */
export type SyncRef = number | string;

function isNoteKeyRef(ref: SyncRef): ref is string {
  return typeof ref === 'string';
}

/** 同步成功后清除 dirty 标记（文件化笔记不存 dirty：同步状态以映射行为准） */
export async function markNoteSynced(ref: SyncRef): Promise<void> {
  if (isNoteKeyRef(ref)) return;
  await db.notes.update(ref, { dirty: false });
}

// ---------- Notion 同步映射（F-07） ----------

export async function getNotionMapping(ref: SyncRef): Promise<NotionMappingRow | undefined> {
  if (isNoteKeyRef(ref)) {
    return db.notionMappings.where('noteKey').equals(ref).first();
  }
  return db.notionMappings.where('noteId').equals(ref).first();
}

export async function saveNotionMapping(row: NotionMappingRow): Promise<void> {
  const existing =
    row.noteKey !== undefined
      ? await db.notionMappings.where('noteKey').equals(row.noteKey).first()
      : row.noteId !== undefined
        ? await db.notionMappings.where('noteId').equals(row.noteId).first()
        : undefined;
  const { id: _omit, ...changes } = row;
  if (existing) {
    await db.notionMappings.update(existing.id!, changes);
  } else {
    await db.notionMappings.add(row);
  }
}

/** 非 Notion 连接器的同步状态（无 conflict：last-write-wins，§2.1 不承诺双向同步） */
export type ConnectorSyncStatus = 'pending' | 'syncing' | 'synced' | 'error';

/** 本地笔记 ↔ 非 Notion 连接器外部文档映射（知识连接 v1，讨论稿 §2） */
export interface ConnectorSyncRow {
  id?: number;
  /** 旧引用：Dexie 笔记行号（文件化笔记没有行号） */
  noteId?: number;
  /** 笔记身份（noteKey） */
  noteKey?: string;
  /** ConnectorProfile.id */
  connectorId: string;
  /** 外部文档 id（MCP 返回的 pageId/docId，或 bridge 文件相对路径） */
  externalId: string;
  lastSyncedAt: number;
  syncStatus: ConnectorSyncStatus;
  error?: string;
  /** 上次成功同步时的正文摘要（内容未变则跳过推送） */
  contentHash?: string;
}

// ---------- 知识连接器同步映射 ----------

export async function getConnectorSync(
  ref: SyncRef,
  connectorId?: string,
): Promise<ConnectorSyncRow | undefined> {
  const rows = isNoteKeyRef(ref)
    ? await db.connectorSync.where('noteKey').equals(ref).toArray()
    : await db.connectorSync.where('noteId').equals(ref).toArray();
  return connectorId ? rows.find((r) => r.connectorId === connectorId) : rows[0];
}

export async function saveConnectorSync(row: ConnectorSyncRow): Promise<void> {
  const existing = await getConnectorSync(
    row.noteKey ?? row.noteId!,
    row.connectorId,
  );
  const { id: _omit, ...changes } = row;
  if (existing) {
    await db.connectorSync.update(existing.id!, changes);
  } else {
    await db.connectorSync.add(row);
  }
}

/** 指定连接器最近一次同步记录（设置页「上次同步状态」用） */
export async function getLatestConnectorSync(
  connectorId: string,
): Promise<ConnectorSyncRow | undefined> {
  const rows = await db.connectorSync.where('connectorId').equals(connectorId).toArray();
  return rows.sort((a, b) => b.lastSyncedAt - a.lastSyncedAt)[0];
}

/** 同视频其他笔记已建过的课程页 id（避免每个分 P 各建一棵课程页）。
 *  文件化笔记按 noteIndex 的 bvid 找 noteKey 映射，旧 Dexie 笔记按行号找；
 *  传 scope 时只认同一同步根页面（及同一 bot，双侧已知时）下的映射（C4）。 */
export async function findCoursePageId(
  bvid: string,
  scope?: { rootPageId: string; botId?: string },
): Promise<string | undefined> {
  const [noteKeys, noteIds] = await Promise.all([
    db.noteIndex
      .where('bvid')
      .equals(bvid)
      .toArray()
      .then((rows) => rows.map((r) => r.noteKey)),
    db.notes.where('bvid').equals(bvid).primaryKeys(),
  ]);
  const mappings: NotionMappingRow[] = [];
  if (noteKeys.length > 0) {
    mappings.push(...(await db.notionMappings.where('noteKey').anyOf(noteKeys).toArray()));
  }
  if (noteIds.length > 0) {
    mappings.push(
      ...(await db.notionMappings.where('noteId').anyOf(noteIds as number[]).toArray()),
    );
  }
  const hit = mappings.find((m) => {
    if (!m.coursePageId) return false;
    if (!scope) return true;
    if (m.rootPageId !== scope.rootPageId) return false;
    if (scope.botId && m.botId && m.botId !== scope.botId) return false;
    return true;
  });
  return hit?.coursePageId;
}
