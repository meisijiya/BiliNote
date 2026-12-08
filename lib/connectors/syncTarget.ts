/**
 * 同步路由：把本地笔记同步到「当前默认写入目标」（active connector profile）。
 *
 * - 读取来源是**笔记文件**（经 NoteStore：background 走 offscreen 单写队列），
 *   不再读 Dexie `notes.contentMd`；文件读不到 / 读失败一律报错，不退回缓存；
 * - kind === 'notion'：原样走既有 syncNoteToNotion 路径（页面树 + 整页替换 +
 *   lastEditedTime 冲突检测），映射写 notionMappings 表；
 * - 其他连接器：调 connector.upsertCourseNote，映射写 dexie connectorSync 表；
 *   不做冲突检测（last-write-wins，§2.1）。
 *
 * 映射以 noteKey 定位（旧数字 noteId 关联保留，迁移见 T8）；映射行记录上次成功
 * 同步的 contentHash —— 手动同步时 hash 相同且非 force 直接按「已同步」返回，
 * 不调用连接器。Notion 的远端冲突检测只在实际推送时进行，不与文件冲突混用。
 */
import {
  db,
  getConnectorSync,
  getNote,
  getNotionMapping,
  markNoteSynced,
  saveConnectorSync,
  type ConnectorSyncRow,
  type NotionMappingRow,
  type NotionSyncStatus,
  type SyncRef,
} from '../storage';
import { getBackgroundNoteStore } from '../notes/backgroundStore';
import { makeNoteKey } from '../notes/noteKey';
import type { NoteStore } from '../notes/types';
import { syncMarkdown } from '../summarize/markdown';
import { buildConnector, getActiveConnectorProfile } from './registry';
import { syncNoteWithStoredConfig } from './notionConnector';
import type { ConnectorDeps } from './types';

/** 统一同步结果行（侧边栏徽章 / 消息响应共用；notionLastEditedTime 仅 notion 有值） */
export interface TargetSyncRow {
  noteKey?: string;
  noteId?: number;
  connectorId: string;
  lastSyncedAt: number;
  notionLastEditedTime: string;
  syncStatus: NotionSyncStatus;
  error?: string;
  /** true = 内容未变化，直接按已同步返回（未调用连接器） */
  skipped?: boolean;
}

export interface SyncTargetDeps {
  /** notion 路径替换入口（测试注入） */
  notionSync?: ConnectorDeps['notionSync'];
  connectorDeps?: ConnectorDeps;
  /** 笔记读取来源（测试注入；缺省为 background 的 offscreen 文件服务） */
  noteStore?: NoteStore;
}

function errorText(e: unknown): string {
  if (
    e &&
    typeof e === 'object' &&
    'userMessage' in e &&
    typeof e.userMessage === 'string'
  ) {
    return e.userMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

/** 旧数字行号 → noteKey；文件化笔记直接按 noteKey 读取 */
async function resolveNoteKey(ref: SyncRef): Promise<string> {
  if (typeof ref === 'string') return ref;
  const row = await getNote(ref);
  if (!row) throw new Error('笔记不存在或已被删除');
  return makeNoteKey({ bvid: row.bvid, cid: row.cid, style: row.style });
}

function notionRow(m: NotionMappingRow, connectorId: string, skipped?: boolean): TargetSyncRow {
  return {
    ...(m.noteKey !== undefined ? { noteKey: m.noteKey } : {}),
    ...(m.noteId !== undefined ? { noteId: m.noteId } : {}),
    connectorId,
    lastSyncedAt: m.lastSyncedAt,
    notionLastEditedTime: m.notionLastEditedTime,
    syncStatus: m.syncStatus,
    error: m.error,
    ...(skipped ? { skipped: true } : {}),
  };
}

function connectorRow(row: ConnectorSyncRow, connectorId: string, skipped?: boolean): TargetSyncRow {
  return {
    ...(row.noteKey !== undefined ? { noteKey: row.noteKey } : {}),
    ...(row.noteId !== undefined ? { noteId: row.noteId } : {}),
    connectorId,
    lastSyncedAt: row.lastSyncedAt,
    notionLastEditedTime: '',
    syncStatus: row.syncStatus,
    error: row.error,
    ...(skipped ? { skipped: true } : {}),
  };
}

/** 上次成功同步的内容摘要与当前文件一致 → 无需推送 */
function unchanged(
  row: { syncStatus: string; contentHash?: string } | undefined,
  contentHash: string | undefined,
): boolean {
  return (
    !!row &&
    row.syncStatus === 'synced' &&
    !!contentHash &&
    row.contentHash === contentHash
  );
}

/**
 * 同步单份笔记到当前默认写入目标。业务失败不抛异常（落库后返回 error 行，
 * 与 syncNoteToNotion 一致）；笔记文件读不到 / 未配置连接时抛错。
 */
export async function syncNoteToTarget(
  ref: SyncRef,
  opts?: { force?: boolean; deps?: SyncTargetDeps },
): Promise<TargetSyncRow> {
  const profile = await getActiveConnectorProfile();
  if (!profile) {
    throw new Error(
      '请先在设置页配置知识库连接（Notion / ima / 语雀 / 腾讯文档 / MCP / Obsidian）',
    );
  }

  const noteKey = await resolveNoteKey(ref);
  const store = opts?.deps?.noteStore ?? getBackgroundNoteStore();
  // 读取失败直接抛出（不兜底 Dexie）：同步的永远是磁盘上的最新正文
  const note = await store.get(noteKey);
  if (!note) {
    throw new Error('笔记文件不存在或暂时无法读取，已中止同步；请先在笔记页保存到文件');
  }

  // ---- Notion：既有路径（保留 lastEditedTime 远端冲突检测） ----
  if (profile.kind === 'notion') {
    const existing = await getNotionMapping(noteKey);
    if (existing && !opts?.force && unchanged(existing, note.contentHash)) {
      return notionRow(existing, profile.id, true);
    }
    const sync =
      opts?.deps?.notionSync ??
      ((key: string, force?: boolean) =>
        syncNoteWithStoredConfig(key, force, { noteStore: store }));
    const row = await sync(noteKey, opts?.force);
    return notionRow(row, profile.id);
  }

  // ---- 其他连接器：upsert + connectorSync 表 ----
  const video = await db.videos.get(note.bvid);
  const pageInfo =
    video && video.parts.length > 1
      ? video.parts.find((p) => p.cid === note.cid)
      : undefined;
  const partLabel = pageInfo
    ? pageInfo.page
      ? `P${pageInfo.page} ${pageInfo.part}`
      : pageInfo.part
    : undefined;

  const existing = await getConnectorSync(noteKey, profile.id);
  if (existing && !opts?.force && unchanged(existing, note.contentHash)) {
    return connectorRow(existing, profile.id, true);
  }

  const base: ConnectorSyncRow = existing ?? {
    noteKey,
    connectorId: profile.id,
    externalId: '',
    lastSyncedAt: 0,
    syncStatus: 'pending',
  };

  await saveConnectorSync({ ...base, noteKey, syncStatus: 'syncing', error: undefined });
  try {
    const connector = buildConnector(profile, opts?.deps?.connectorDeps);
    const result = await connector.upsertCourseNote({
      courseTitle: video?.title || note.title,
      partLabel,
      contentMd: syncMarkdown(note.contentMd, note.blocks),
      externalId: base.externalId || undefined,
    });
    const done: ConnectorSyncRow = {
      ...base,
      noteKey,
      externalId: result.externalId,
      lastSyncedAt: Date.now(),
      syncStatus: 'synced',
      error: undefined,
      ...(note.contentHash ? { contentHash: note.contentHash } : {}),
    };
    await saveConnectorSync(done);
    await markNoteSynced(noteKey);
    return connectorRow(done, profile.id);
  } catch (e) {
    const failed: ConnectorSyncRow = {
      ...base,
      noteKey,
      syncStatus: 'error',
      error: errorText(e),
    };
    await saveConnectorSync(failed);
    return connectorRow(failed, profile.id);
  }
}

/** 侧边栏徽章统一查询：notion → notionMappings；其他 → connectorSync */
export async function getTargetSyncRow(ref: SyncRef): Promise<TargetSyncRow | null> {
  const profile = await getActiveConnectorProfile();
  if (!profile) return null;
  if (profile.kind === 'notion') {
    const m = await getNotionMapping(ref);
    return m ? notionRow(m, profile.id) : null;
  }
  const row = await getConnectorSync(ref, profile.id);
  return row ? connectorRow(row, profile.id) : null;
}
