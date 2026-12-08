/**
 * 笔记版本历史：笔记目录下的 `.history/<noteKey>/<timestamp>-<rev>.md`，
 * 有可视化块时同目录写同名 `.blocks.json` sidecar；每份笔记保留最近 10 版。
 *
 * 历史文件是**被替换的旧版本原文**（含旧 frontmatter），由文件服务在同一个串行
 * 队列 op 内、提交新正文之前写入；本模块只提供路径构建、识别与保留策略，
 * 不做 I/O，供 offscreen 文件服务、扫描（T7）与迁移（T8）复用。
 *
 * 扫描规则：`.history/`、`.trash/` 与 `*.blocks.json` 不是笔记正文文件，必须忽略；
 * 用 `isIgnoredNotePath` 判断，避免各处重复写字符串。
 */
import { safeSegment } from './safeSegment';

/** 笔记目录下保存历史版本的隐藏目录 */
export const HISTORY_DIR = '.history';
/** 笔记目录下保存已删除笔记整组文件的隐藏目录（回收站，T11） */
export const TRASH_DIR = '.trash';
/** 每份笔记保留的历史版本数（含刚写入的那一版） */
export const HISTORY_KEEP = 10;

/** 扫描/列表时需要忽略的目录名：它们不是笔记正文 */
export const NOTE_SCAN_IGNORED_DIRS = [HISTORY_DIR, TRASH_DIR] as const;

const HISTORY_FILE = /^(\d{1,15})-(\d{1,9})\.md$/;

/** 一份历史版本的相对路径（主文件 + 可选 blocks sidecar） */
export interface HistorySnapshotPaths {
  noteKey: string;
  timestamp: number;
  rev: number;
  path: string[];
  blocksPath: string[];
}

/** `.history/<noteKey>` 的相对路径段 */
export function historyDirectoryPath(noteKey: string): string[] {
  return [HISTORY_DIR, safeSegment(noteKey, { fallback: 'note' })];
}

/**
 * 一份历史版本的相对路径：`<timestamp>-<rev>.md`。
 * timestamp 用被替换版本的 updatedAt，rev 用被替换版本的 rev（不是新 rev）。
 */
export function historySnapshotPaths(
  noteKey: string,
  timestamp: number,
  rev: number,
): HistorySnapshotPaths {
  const dir = historyDirectoryPath(noteKey);
  const stem = `${Math.trunc(timestamp)}-${Math.trunc(rev)}`;
  return {
    noteKey,
    timestamp,
    rev,
    path: [...dir, `${stem}.md`],
    blocksPath: [...dir, `${stem}.blocks.json`],
  };
}

/** 由历史主文件名推导同名 blocks sidecar 名 */
export function historyBlocksName(fileName: string): string {
  return fileName.endsWith('.md')
    ? `${fileName.slice(0, -'.md'.length)}.blocks.json`
    : `${fileName}.blocks.json`;
}

export interface HistoryEntryName {
  name: string;
  timestamp: number;
  rev: number;
}

/** 解析 `<timestamp>-<rev>.md`；不认识的文件名返回 undefined（不参与保留策略，也不删除） */
export function parseHistoryEntryName(name: string): HistoryEntryName | undefined {
  const match = HISTORY_FILE.exec(name);
  if (!match) return undefined;
  return { name, timestamp: Number(match[1]), rev: Number(match[2]) };
}

/** 新→旧排序（timestamp 优先，同毫秒按 rev） */
function compareHistoryDesc(a: HistoryEntryName, b: HistoryEntryName): number {
  if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
  if (a.rev !== b.rev) return b.rev - a.rev;
  return b.name.localeCompare(a.name);
}

/**
 * 保留策略：给定历史目录里的文件名，返回需要删除的 `.md` 名（超出最近 `keep` 版）。
 * 只处理能识别的版本文件；外部工具放的同名目录里其他文件不删。
 */
export function planHistoryPrune(
  names: readonly string[],
  keep: number = HISTORY_KEEP,
): string[] {
  const entries = names
    .map(parseHistoryEntryName)
    .filter((entry): entry is HistoryEntryName => entry !== undefined)
    .sort(compareHistoryDesc);
  return entries.slice(Math.max(keep, 0)).map((entry) => entry.name);
}

/**
 * 是否为扫描应忽略的路径（相对笔记目录）：
 * `.history/`、`.trash/` 目录内的任何路径，以及 `*.blocks.json` sidecar。
 */
export function isIgnoredNotePath(path: readonly string[]): boolean {
  if (path.length === 0) return false;
  const name = path[path.length - 1]!;
  if (name.toLowerCase().endsWith('.blocks.json')) return true;
  return path.some((segment) =>
    (NOTE_SCAN_IGNORED_DIRS as readonly string[]).includes(segment),
  );
}
