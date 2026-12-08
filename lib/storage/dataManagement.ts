/**
 * 数据管理：JSON 导出与清空扩展数据。
 *
 * 笔记正文的真相是笔记目录里的 Markdown 文件（ADR 0004），扩展存储只是可重建索引：
 * - 导出只带元数据，`notes.contentMd` / `notes.blocks` / `noteVersions.contentMd`
 *   一律剔除，避免产生第二份正文；绑定目录 handle 也不进入导出（不可序列化）；
 * - 清空扩展数据只删 Dexie 与浏览器存储（含目录 handle），绝不碰笔记目录中的文件；
 *   清空后必须重新绑定目录，再扫描重建索引才能继续浏览。
 */
import { browser } from 'wxt/browser';
import type { ChatSession, ChatTopic, ChatTurn } from '../chat/types';
import {
  db,
  type ConnectorSyncRow,
  type NoteRow,
  type NoteVersionRow,
  type NotionMappingRow,
  type StudyEventRow,
  type SubtitleRow,
  type SummaryRow,
  type VideoRow,
} from './db';
import type { UiPrefs } from '../types';

/** 导出的笔记行：只保留元数据，正文与可视化块留在笔记目录 */
export type ExportedNoteRow = Omit<NoteRow, 'contentMd' | 'blocks'>;
/** 导出的历史版本行：只保留指向关系与时间（正文在 `.history/` 文件里） */
export type ExportedNoteVersionRow = Omit<NoteVersionRow, 'contentMd'>;

export interface ExportSourceTables {
  videos: VideoRow[];
  subtitles: SubtitleRow[];
  summaries: SummaryRow[];
  notes: NoteRow[];
  noteVersions: NoteVersionRow[];
  notionMappings: NotionMappingRow[];
  chatSessions: ChatSession[];
  chatTopics: ChatTopic[];
  chatTurns: ChatTurn[];
  connectorSync: ConnectorSyncRow[];
  studyEvents: StudyEventRow[];
}

export interface ExportPayload {
  app: 'bilinote';
  exportedAt: string;
  tables: {
    videos: VideoRow[];
    subtitles: SubtitleRow[];
    summaries: SummaryRow[];
    notes: ExportedNoteRow[];
    noteVersions: ExportedNoteVersionRow[];
    notionMappings: NotionMappingRow[];
    chatSessions: ChatSession[];
    chatTopics: ChatTopic[];
    chatTurns: ChatTurn[];
    connectorSync: ConnectorSyncRow[];
    studyEvents: StudyEventRow[];
  };
  prefs: UiPrefs;
}

/**
 * 组装导出 payload（纯函数）。笔记正文不在其中：界面必须提示
 * 「笔记正文在笔记目录中，请自行备份」。
 */
export function buildExportPayload(
  tables: ExportSourceTables,
  prefs: UiPrefs,
  exportedAt: Date = new Date(),
): ExportPayload {
  return {
    app: 'bilinote',
    exportedAt: exportedAt.toISOString(),
    tables: {
      videos: tables.videos,
      subtitles: tables.subtitles,
      summaries: tables.summaries,
      notes: tables.notes.map(({ contentMd: _content, blocks: _blocks, ...meta }) => meta),
      noteVersions: tables.noteVersions.map(({ contentMd: _content, ...meta }) => meta),
      notionMappings: tables.notionMappings,
      chatSessions: tables.chatSessions,
      chatTopics: tables.chatTopics,
      chatTurns: tables.chatTurns,
      connectorSync: tables.connectorSync,
      studyEvents: tables.studyEvents,
    },
    prefs,
  };
}

/**
 * 清空扩展数据：删除整个 IndexedDB（含绑定目录 handle 与 noteIndex）与浏览器存储。
 * 笔记目录中的 Markdown 文件不受影响；重新绑定目录后扫描即可恢复列表。
 */
export async function clearExtensionData(): Promise<void> {
  await db.delete();
  // delete() 会关闭连接：重新打开（空库）让调用方仍可继续用 db，例如清空后立即重绑扫描
  await db.open();
  await browser.storage.local.clear();
  await browser.storage.sync.clear();
}
