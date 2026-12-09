/**
 * IndexedDB 本地库（Dexie），见 PRD 6.3。
 *
 * 笔记正文的唯一真相是笔记目录里的 Markdown 文件（ADR 0004）：`noteIndex` 只存
 * 元数据；旧的 `notes` 表仅作为一次性迁移源保留只读访问，代码不再向它写入。
 */
import Dexie, { type EntityTable } from 'dexie';
import { browser } from 'wxt/browser';
import type { Cue, VideoPage } from '../bilibili/types';
import type { AnalysisResult, VisualBlock } from '../summarize/types';
import type { NoteStyle } from '../summarize/style';
import type { ReasoningEffort } from '../llm/client';
import type { ChatSession, ChatTopic, ChatTurn } from '../chat/types';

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
  /** 生成该缓存时的思考程度；缺省 = 跟随模型配置（旧行无此字段） */
  reasoningEffort?: ReasoningEffort;
  result: AnalysisResult;
  createdAt: number;
}

/**
 * 旧 Dexie 笔记行：只作为首次绑定目录时的迁移源读取，迁移完成后不再写入。
 * 笔记正文/块的新写入一律走 NoteStore 的文件实现，不从该表回读兜底。
 */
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

/**
 * 旧 Dexie 笔记版本快照：只作为迁移源读取（写成 `.history/` 文件），迁移后不再写入。
 * 不得在任何 Dexie 版本里删除该表，否则老库升级会丢掉全部历史版本。
 */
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
  /** 生成笔记的模型（profile 名 / 模型 @ 服务地址） */
  modelId?: string;
  /** 生成笔记时的思考程度；缺省 = 跟随模型配置 */
  reasoningEffort?: ReasoningEffort;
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
  /**
   * 旧引用：Dexie 笔记行号；仅升级前的旧映射有值，只读迁移源。
   * 新映射一律写 noteKey，运行时不依赖该字段。
   */
  noteId?: number;
  /** 笔记身份（noteKey）：新映射一律以它定位；旧行由迁移补写 */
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

// v2：新增旧笔记版本快照与 Notion 同步映射（纯加表，无数据迁移）。
// noteVersions 现只作为 `.history/` 的迁移源保留，禁止在后续版本删除。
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

// v11：同步映射改以 noteKey 定位；映射行记录上次成功同步的 contentHash，
// 内容未变时手动同步直接按「已同步」返回。
db.version(11).stores({
  notionMappings: '++id, noteId, noteKey, syncStatus',
  connectorSync: '++id, noteId, noteKey, connectorId',
});

// v12（T16 收缩）：
// - 历史版本的唯一运行时来源是 `.history/` 文件；旧 `noteVersions` 表继续保留，
//   只作为一次性迁移源读取（不得在此或任何版本删除，否则老库升级会丢历史）；
// - 同步映射以 noteKey 定位；旧 noteId 索引同样保留，供迁移解析旧行后带用户离开。
db.version(12).stores({
  noteVersions: '++id, noteId, createdAt',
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

/** 某视频的全部分析结果 */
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

export async function getVideo(bvid: string): Promise<VideoRow | undefined> {
  return db.videos.get(bvid);
}

export async function upsertVideo(video: Omit<VideoRow, 'firstSeenAt' | 'lastViewedAt'>): Promise<void> {
  const existing = await db.videos.get(video.bvid);
  await db.videos.put({
    ...video,
    firstSeenAt: existing?.firstSeenAt ?? Date.now(),
    lastViewedAt: Date.now(),
  });
}

// ---------- Notion 同步映射（F-07） ----------

export async function getNotionMapping(noteKey: string): Promise<NotionMappingRow | undefined> {
  return db.notionMappings.where('noteKey').equals(noteKey).first();
}

export async function saveNotionMapping(row: NotionMappingRow): Promise<void> {
  // 旧行只在迁移里按 noteId 合并，新写入必须带 noteKey（由调用方保证）
  if (row.noteKey === undefined) return;
  const existing = await getNotionMapping(row.noteKey);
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
  /** 旧引用：Dexie 笔记行号；仅旧映射有值，只读迁移源 */
  noteId?: number;
  /** 笔记身份（noteKey）：新映射一律以它定位；旧行由迁移补写 */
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
  noteKey: string,
  connectorId?: string,
): Promise<ConnectorSyncRow | undefined> {
  const rows = (await db.connectorSync.where('noteKey').equals(noteKey).toArray()).filter(
    (row): row is ConnectorSyncRow & { noteKey: string } => row.noteKey === noteKey,
  );
  return connectorId ? rows.find((r) => r.connectorId === connectorId) : rows[0];
}

export async function saveConnectorSync(row: ConnectorSyncRow): Promise<void> {
  if (row.noteKey === undefined) return;
  const existing = await getConnectorSync(row.noteKey, row.connectorId);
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
 *  文件化笔记按 noteIndex 的 bvid 找 noteKey 映射；
 *  传 scope 时只认同一同步根页面（及同一 bot，双侧已知时）下的映射（C4）。 */
export async function findCoursePageId(
  bvid: string,
  scope?: { rootPageId: string; botId?: string },
): Promise<string | undefined> {
  const noteKeys = await db.noteIndex
    .where('bvid')
    .equals(bvid)
    .toArray()
    .then((rows) => rows.map((r) => r.noteKey));
  if (noteKeys.length === 0) return undefined;
  const mappings = await db.notionMappings.where('noteKey').anyOf(noteKeys).toArray();
  const hit = mappings.find((m) => {
    if (!m.coursePageId) return false;
    if (!scope) return true;
    if (m.rootPageId !== scope.rootPageId) return false;
    if (scope.botId && m.botId && m.botId !== scope.botId) return false;
    return true;
  });
  return hit?.coursePageId;
}
