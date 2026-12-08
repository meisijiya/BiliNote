/**
 * 迁移与笔记关联的旧引用到 `noteKey`（T8 / spec #1「迁移与回收站」）。
 *
 * 三类来源，全部只读旧数据、可重复执行：
 * - 旧 `noteVersions` 行写成 `.history/<noteKey>/<timestamp>-<rev>.md`
 *   （与 T5 文件服务同格式；旧行没有 rev，按同一笔记的 createdAt 升序补 1..N），
 *   每份笔记保留最近 10 版；旧行只有正文，因此只写 `.md`，不造 sidecar；
 * - `ChatSession.targetNoteId` → `targetNoteKey`（旧字段保留到 T16）；
 *   目标笔记已不存在的会话标记为无目标，不猜；
 * - `notionMappings.noteId` / `connectorSync.noteId` → `noteKey`（旧字段保留）；
 *   同一 noteKey 的多行映射合并：保留 `lastSyncedAt` 最新的一行，其余删除并
 *   逐条列在报告里（notion 按 noteKey 合并，连接器按 noteKey + connectorId）。
 *
 * 幂等判定：
 * - 版本快照按「同一 timestamp 下已有同内容文件」判定已迁移，重跑只记 skipped；
 * - 聊天会话与映射以 `noteKey` 字段是否存在判定，重跑不重复写。
 *
 * `studyEvents` 不在本模块内：只增不删，不改键、不重写。
 *
 * 失败隔离：单条失败只进 `failures`，不改动源数据，直接重跑即可重试。
 */
import type { EntityTable } from 'dexie';
import type { ChatSession } from '../chat/types';
import type {
  ConnectorSyncRow,
  NoteRow,
  NoteVersionRow,
  NotionMappingRow,
} from '../storage/db';
import { FileServiceError, type FileService } from './fileService';
import {
  historyBlocksName,
  historyDirectoryPath,
  historySnapshotPaths,
  parseHistoryEntryName,
  planHistoryPrune,
} from './history';
import { makeNoteKey } from './noteKey';
import { DEFAULT_NOTE_STYLE } from './types';

export type ReferenceKind =
  | 'version'
  | 'chat-target'
  | 'notion-mapping'
  | 'connector-sync'
  /** 映射合并报告本身（条目仍标 notion-mapping / connector-sync） */
  | 'sync-mapping';

/** 迁移报告的三类结果：成功 / 跳过 / 失败（失败可重试） */
export type ReferenceStatus = 'migrated' | 'skipped' | 'failed';

export interface ReferenceMigrationItem {
  kind: ReferenceKind;
  /** 源行主键：noteVersions.id / chatSessions.id / notionMappings.id / connectorSync.id */
  id: number | string;
  noteKey?: string;
  status: ReferenceStatus;
  /** 跳过 / 失败的可读原因 */
  message?: string;
  /** 版本快照文件路径（相对笔记目录） */
  path?: string[];
  /** 本次合并删除的重复映射行 id（列在保留行上） */
  removedIds?: number[];
}

export interface ReferenceMigrationReport {
  kind: ReferenceKind;
  /** 与 results 同序：每条源行（含被合并删除的重复映射）一条 */
  results: ReferenceMigrationItem[];
  migrated: ReferenceMigrationItem[];
  skipped: ReferenceMigrationItem[];
  failures: ReferenceMigrationItem[];
  counts: {
    total: number;
    migrated: number;
    skipped: number;
    failed: number;
    /** 合并去重删除的映射行数 */
    removed: number;
    /** 保留策略清理掉的旧历史文件数 */
    pruned: number;
  };
  /** 保留策略清理掉的历史文件路径（相对笔记目录） */
  prunedPaths: string[][];
}

export interface ReferenceDeps {
  notes: EntityTable<NoteRow, 'id'>;
  files: FileService;
  noteVersions?: EntityTable<NoteVersionRow, 'id'>;
  chatSessions?: EntityTable<ChatSession, 'id'>;
  notionMappings?: EntityTable<NotionMappingRow, 'id'>;
  connectorSync?: EntityTable<ConnectorSyncRow, 'id'>;
  now?: () => number;
}

function emptyReport(kind: ReferenceKind): ReferenceMigrationReport {
  return {
    kind,
    results: [],
    migrated: [],
    skipped: [],
    failures: [],
    counts: { total: 0, migrated: 0, skipped: 0, failed: 0, removed: 0, pruned: 0 },
    prunedPaths: [],
  };
}

function push(report: ReferenceMigrationReport, item: ReferenceMigrationItem): void {
  report.results.push(item);
  report.counts.total += 1;
  if (item.status === 'migrated') {
    report.migrated.push(item);
    report.counts.migrated += 1;
  } else if (item.status === 'skipped') {
    report.skipped.push(item);
    report.counts.skipped += 1;
  } else {
    report.failures.push(item);
    report.counts.failed += 1;
  }
}

/** noteId → noteKey（迁移后 notes 表仍在，作为唯一身份来源） */
export async function buildNoteKeyMap(
  notes: EntityTable<NoteRow, 'id'>,
): Promise<Map<number, string>> {
  const rows = await notes.toArray();
  const map = new Map<number, string>();
  for (const row of rows) {
    if (row.id == null) continue;
    map.set(
      row.id,
      makeNoteKey({ bvid: row.bvid, cid: row.cid, style: row.style ?? DEFAULT_NOTE_STYLE }),
    );
  }
  return map;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

/** 历史目录里的文件名集合；目录不存在视为空（首次迁移的正常情况） */
async function listHistoryNames(
  files: FileService,
  directory: readonly string[],
): Promise<Set<string>> {
  try {
    const entries = await files.listDirectory([...directory], { depth: 1 });
    return new Set(
      entries
        .filter((entry) => entry.kind === 'file')
        .map((entry) => entry.path[entry.path.length - 1]!),
    );
  } catch (error) {
    if (error instanceof FileServiceError && error.code === 'not-found') return new Set();
    throw error;
  }
}

async function readOptional(
  files: FileService,
  path: readonly string[],
): Promise<string | undefined> {
  try {
    return await files.readText([...path]);
  } catch (error) {
    if (error instanceof FileServiceError && error.code === 'not-found') return undefined;
    throw error;
  }
}

function maxRevAt(names: ReadonlySet<string>, timestamp: number): number {
  let max = 0;
  for (const name of names) {
    const entry = parseHistoryEntryName(name);
    if (entry && entry.timestamp === timestamp && entry.rev > max) max = entry.rev;
  }
  return max;
}

/** 同一 timestamp 下是否已经有内容相同的历史文件（跨轮次幂等判定的关键） */
async function hasSameContentAt(
  files: FileService,
  directory: readonly string[],
  names: ReadonlySet<string>,
  timestamp: number,
  body: string,
): Promise<string | undefined> {
  const prefix = `${Math.trunc(timestamp)}-`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.md')) continue;
    const entry = parseHistoryEntryName(name);
    if (!entry || entry.timestamp !== timestamp) continue;
    const text = await readOptional(files, [...directory, name]);
    if (text === body) return name;
  }
  return undefined;
}

interface VersionWriteOutcome {
  status: ReferenceStatus;
  name?: string;
  message?: string;
}

/**
 * 为一个旧版本行写历史快照。已存在同内容文件时跳过；同名文件内容不同
 * （外部工具占用同名）时顺延 rev，绝不覆盖别人的历史文件。
 */
async function writeVersionSnapshot(
  files: FileService,
  directory: readonly string[],
  names: Set<string>,
  timestamp: number,
  rev: number,
  body: string,
): Promise<VersionWriteOutcome> {
  const stem = `${Math.trunc(timestamp)}-${Math.trunc(rev)}`;
  let target = `${stem}.md`;

  if (names.has(target)) {
    const text = await readOptional(files, [...directory, target]);
    if (text === body) return { status: 'skipped', name: target };
    const same = await hasSameContentAt(files, directory, names, timestamp, body);
    if (same) return { status: 'skipped', name: same };
    let next = Math.max(rev, maxRevAt(names, timestamp)) + 1;
    while (names.has(`${Math.trunc(timestamp)}-${next}.md`)) next += 1;
    target = `${Math.trunc(timestamp)}-${next}.md`;
  } else {
    const same = await hasSameContentAt(files, directory, names, timestamp, body);
    if (same) return { status: 'skipped', name: same };
  }

  await files.writeText([...directory, target], body);
  names.add(target);
  return { status: 'migrated', name: target };
}

/** 清理超出保留数的历史快照（含同名 blocks sidecar），尽力而为 */
async function pruneHistory(
  files: FileService,
  directory: readonly string[],
  names: ReadonlySet<string>,
  report: ReferenceMigrationReport,
): Promise<void> {
  for (const name of planHistoryPrune([...names])) {
    const path = [...directory, name];
    try {
      await files.remove(path);
      (names as Set<string>).delete(name);
      report.prunedPaths.push(path);
    } catch {
      // 保留策略失败只意味着多留几版，不影响已迁移的版本
      continue;
    }
    try {
      await files.remove([...directory, historyBlocksName(name)]);
    } catch {
      // sidecar 缺失或删除失败都不改变主文件已清理的事实
    }
  }
  report.counts.pruned = report.prunedPaths.length;
}

/**
 * 旧 `noteVersions` → `.history/` 快照。
 * timestamp 用版本行的 createdAt；rev 按同一笔记 createdAt 升序补 1..N。
 * 每份笔记写完后按保留策略清理到最近 10 版。
 */
export async function migrateNoteVersions(
  deps: ReferenceDeps,
  noteKeys?: Map<number, string>,
): Promise<ReferenceMigrationReport> {
  const report = emptyReport('version');
  if (!deps.noteVersions) return report;
  const keys = noteKeys ?? (await buildNoteKeyMap(deps.notes));
  const versions = await deps.noteVersions.toArray();
  const byNote = new Map<number, NoteVersionRow[]>();
  for (const version of versions) {
    const group = byNote.get(version.noteId);
    if (group) group.push(version);
    else byNote.set(version.noteId, [version]);
  }

  for (const noteId of [...byNote.keys()].sort((a, b) => a - b)) {
    const list = byNote
      .get(noteId)!
      .slice()
      .sort((a, b) => a.createdAt - b.createdAt || (a.id ?? 0) - (b.id ?? 0));
    const noteKey = keys.get(noteId);
    if (!noteKey) {
      for (const version of list) {
        push(report, {
          kind: 'version',
          id: version.id ?? 0,
          status: 'skipped',
          message: `笔记 #${noteId} 已不存在，无法确定 noteKey`,
        });
      }
      continue;
    }

    const directory = historyDirectoryPath(noteKey);
    let names: Set<string>;
    try {
      names = await listHistoryNames(deps.files, directory);
    } catch (error) {
      for (const version of list) {
        push(report, {
          kind: 'version',
          id: version.id ?? 0,
          noteKey,
          status: 'failed',
          message: errorMessage(error),
        });
      }
      continue;
    }

    for (let index = 0; index < list.length; index += 1) {
      const version = list[index]!;
      const timestamp = version.createdAt > 0 ? version.createdAt : 1;
      try {
        const outcome = await writeVersionSnapshot(
          deps.files,
          directory,
          names,
          timestamp,
          index + 1,
          version.contentMd ?? '',
        );
        push(report, {
          kind: 'version',
          id: version.id ?? 0,
          noteKey,
          status: outcome.status,
          ...(outcome.name ? { path: [...directory, outcome.name] } : {}),
          ...(outcome.status === 'skipped'
            ? { message: `历史文件已存在：${outcome.name}` }
            : {}),
        });
      } catch (error) {
        push(report, {
          kind: 'version',
          id: version.id ?? 0,
          noteKey,
          status: 'failed',
          message: `${
            error instanceof FileServiceError ? error.code : 'io'
          }: ${errorMessage(error)}`,
        });
      }
    }

    try {
      await pruneHistory(deps.files, directory, names, report);
    } catch {
      // 列目录失败（权限等）不阻断：下次迁移再清理
    }
  }

  report.counts.pruned = report.prunedPaths.length;
  return report;
}

/** 会话目标：能解析则写 targetNoteKey；笔记不存在则清掉旧目标，绝不猜 */
export async function migrateChatTargets(
  deps: ReferenceDeps,
  noteKeys?: Map<number, string>,
): Promise<ReferenceMigrationReport> {
  const report = emptyReport('chat-target');
  if (!deps.chatSessions) return report;
  const keys = noteKeys ?? (await buildNoteKeyMap(deps.notes));
  const sessions = await deps.chatSessions.toArray();
  sessions.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)));

  for (const session of sessions) {
    const base = { kind: 'chat-target' as const, id: session.id };
    if (session.targetNoteKey) {
      push(report, { ...base, noteKey: session.targetNoteKey, status: 'skipped', message: '目标已迁移' });
      continue;
    }
    if (session.targetNoteId == null) {
      push(report, { ...base, status: 'skipped', message: '会话没有目标笔记' });
      continue;
    }
    const noteKey = keys.get(session.targetNoteId);
    if (!noteKey) {
      try {
        await deps.chatSessions.update(session.id, { targetNoteId: undefined });
        push(report, {
          ...base,
          status: 'skipped',
          message: `目标笔记 #${session.targetNoteId} 已不存在，会话标记为无目标`,
        });
      } catch (error) {
        push(report, {
          ...base,
          status: 'failed',
          message: errorMessage(error),
        });
      }
      continue;
    }
    try {
      await deps.chatSessions.update(session.id, { targetNoteKey: noteKey });
      push(report, { ...base, noteKey, status: 'migrated' });
    } catch (error) {
      push(report, { ...base, noteKey, status: 'failed', message: errorMessage(error) });
    }
  }
  return report;
}

interface MappingGroup<T> {
  noteKey: string;
  rows: T[];
}

function groupMappings<T>(
  rows: readonly T[],
  resolveKey: (row: T) => string | undefined,
  groupKey: (row: T, noteKey: string) => string,
  report: ReferenceMigrationReport,
  kind: ReferenceKind,
  idOf: (row: T) => number,
): Map<string, MappingGroup<T>> {
  const groups = new Map<string, MappingGroup<T>>();
  for (const row of rows) {
    const noteKey = resolveKey(row);
    if (!noteKey) {
      push(report, {
        kind,
        id: idOf(row),
        status: 'skipped',
        message: '关联笔记已不存在，无法确定 noteKey',
      });
      continue;
    }
    const key = groupKey(row, noteKey);
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { noteKey, rows: [row] });
  }
  return groups;
}

/** 保留 lastSyncedAt 最新的一行（同时间取更小的 id），其余删除 */
function pickWinner<
  T extends { id?: number; lastSyncedAt: number; noteKey?: string },
>(
  rows: readonly T[],
  idOf: (row: T) => number,
): T {
  return rows
    .slice()
    .sort(
      (a, b) => b.lastSyncedAt - a.lastSyncedAt || idOf(a) - idOf(b),
    )[0]!;
}

/** 合并去重只需要更新 / 批量删除（避免泛型 EntityTable 的主键类型误判） */
interface MappingTable<T> {
  update(id: number, changes: Partial<T>): Promise<unknown>;
  bulkDelete(ids: number[]): Promise<void>;
}

interface DedupeDeps<T extends { id?: number; lastSyncedAt: number; noteKey?: string }> {
  table: MappingTable<T>;
  rows: readonly T[];
  kind: ReferenceKind;
  noteKey: string;
  idOf: (row: T) => number;
  /** 写回 noteKey；行可能已带 noteKey（重跑） */
  setNoteKey: (row: T, noteKey: string) => Promise<void>;
}

async function dedupeGroup<
  T extends { id?: number; lastSyncedAt: number; noteKey?: string },
>(
  deps: DedupeDeps<T>,
  report: ReferenceMigrationReport,
): Promise<void> {
  const winner = pickWinner(deps.rows, deps.idOf);
  const winnerId = deps.idOf(winner);
  const losers = deps.rows.filter((row) => deps.idOf(row) !== winnerId);
  const already = winner.noteKey === deps.noteKey;
  try {
    if (!already) await deps.setNoteKey(winner, deps.noteKey);
    if (losers.length > 0) {
      await deps.table.bulkDelete(losers.map((row) => deps.idOf(row)));
    }
    push(report, {
      kind: deps.kind,
      id: winnerId,
      noteKey: deps.noteKey,
      status: already && losers.length === 0 ? 'skipped' : 'migrated',
      ...(already && losers.length === 0 ? { message: '映射已迁移' } : {}),
      ...(losers.length > 0 ? { removedIds: losers.map((row) => deps.idOf(row)) } : {}),
    });
    for (const loser of losers) {
      report.counts.removed += 1;
      push(report, {
        kind: deps.kind,
        id: deps.idOf(loser),
        noteKey: deps.noteKey,
        status: 'skipped',
        message: `重复映射，已合并到 #${winnerId}`,
      });
    }
  } catch (error) {
    push(report, {
      kind: deps.kind,
      id: winnerId,
      noteKey: deps.noteKey,
      status: 'failed',
      message: errorMessage(error),
    });
    for (const loser of losers) {
      push(report, {
        kind: deps.kind,
        id: deps.idOf(loser),
        noteKey: deps.noteKey,
        status: 'failed',
        message: errorMessage(error),
      });
    }
  }
}

/**
 * 外部同步映射 → noteKey 并合并去重。
 * - notionMappings 逻辑唯一键是 noteKey（同 noteId 也只有一行）；
 * - connectorSync 逻辑唯一键是 noteKey + connectorId；
 * - 保留 lastSyncedAt 最新的一行，其余行删除并逐条列进报告。
 */
export async function migrateSyncMappings(
  deps: ReferenceDeps,
  noteKeys?: Map<number, string>,
): Promise<ReferenceMigrationReport> {
  const report = emptyReport('sync-mapping');
  const keys = noteKeys ?? (await buildNoteKeyMap(deps.notes));

  const notionGroups = deps.notionMappings
    ? groupMappings(
        await deps.notionMappings.toArray(),
        (row) => row.noteKey ?? (row.noteId == null ? undefined : keys.get(row.noteId)),
        (_row, noteKey) => noteKey,
        report,
        'notion-mapping',
        (row) => row.id ?? 0,
      )
    : new Map();

  for (const key of [...notionGroups.keys()].sort()) {
    const group = notionGroups.get(key)!;
    await dedupeGroup(
      {
        table: deps.notionMappings!,
        rows: group.rows,
        kind: 'notion-mapping',
        noteKey: group.noteKey,
        idOf: (row) => row.id ?? 0,
        setNoteKey: async (row, noteKey) => {
          await deps.notionMappings!.update(row.id!, { noteKey });
        },
      },
      report,
    );
  }

  const connectorGroups = deps.connectorSync
    ? groupMappings(
        await deps.connectorSync.toArray(),
        (row) => row.noteKey ?? (row.noteId == null ? undefined : keys.get(row.noteId)),
        (row, noteKey) => `${noteKey}\u0000${row.connectorId}`,
        report,
        'connector-sync',
        (row) => row.id ?? 0,
      )
    : new Map();

  for (const key of [...connectorGroups.keys()].sort()) {
    const group = connectorGroups.get(key)!;
    await dedupeGroup(
      {
        table: deps.connectorSync!,
        rows: group.rows,
        kind: 'connector-sync',
        noteKey: group.noteKey,
        idOf: (row) => row.id ?? 0,
        setNoteKey: async (row, noteKey) => {
          await deps.connectorSync!.update(row.id!, { noteKey });
        },
      },
      report,
    );
  }

  return report;
}

/** 三类引用迁移串起来（migrateNotes 内部调用；单独调用便于测试与重试） */
export async function migrateNoteReferences(
  deps: ReferenceDeps,
  noteKeys?: Map<number, string>,
): Promise<{
  versions: ReferenceMigrationReport;
  chatTargets: ReferenceMigrationReport;
  mappings: ReferenceMigrationReport;
}> {
  const keys = noteKeys ?? (await buildNoteKeyMap(deps.notes));
  return {
    versions: await migrateNoteVersions(deps, keys),
    chatTargets: await migrateChatTargets(deps, keys),
    mappings: await migrateSyncMappings(deps, keys),
  };
}
