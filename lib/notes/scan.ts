/**
 * 笔记目录扫描：把 `BiliNote/` 下任意深度的 Markdown 文件按 frontmatter 的
 * `noteKey` 还原成笔记列表，并重建 metadata-only 的 `noteIndex`。
 *
 * 规则（spec #1「文件与索引」「迁移与回收站」「测试决策」）：
 * - 路径不是身份：文件被外部重命名/移动后，仍按 frontmatter 的 `noteKey` 识别；
 * - 忽略 `.history/`、`.trash/`、`*.blocks.json` 与非 Markdown 文件；
 * - 没有 BiliNote frontmatter（缺 noteKey/bvid/cid）或路径非法的文件不计入，
 *   也不删除（由 #16 的 UI 决定如何处理外部文件）；
 * - 同一 `noteKey` 有多份文件时只标记冲突：正式条目取 `updatedAt` 最新，
 *   其次 `rev` 更大，最后路径字典序；绝不自动移动/删除任何文件；
 * - 索引写入按 `noteKey` 覆盖，重建后一份笔记只有一行；
 *   扫描成功时可选删除扫描不到的旧索引行（索引是文件的可重建缓存）。
 *
 * 依赖全部注入（FileService 的 listDirectory/readText + noteIndex 表），
 * 测试用 fake 目录句柄 + fake-indexeddb。
 */
import type { NoteIndexRow } from '../storage/db';
import type { VisualBlock } from '../summarize/types';
import { blocksSidecarPath, parseBlocksSidecar } from './blocksSidecar';
import { computeContentHash } from './contentHash';
import { normalizeFilePath, type FileEntry, type FileService } from './fileService';
import { parseNoteFile, readNoteMeta, type NoteFrontmatterMeta } from './frontmatter';
import { isIgnoredNotePath } from './history';
import { buildNoteIndexRow } from './noteIndexRow';
import { canonicalNoteKey } from './noteKey';

/** 一份扫描到的笔记文件（同一 noteKey 可能有多份，冲突时只取一份进索引） */
export interface ScannedNote {
  noteKey: string;
  meta: NoteFrontmatterMeta;
  /** 相对笔记目录的路径段 */
  path: string[];
  /** 同目录是否存在非空的 `<stem>.blocks.json` sidecar */
  hasBlocks: boolean;
  /**
   * 按扫描到的正文 + sidecar 重算的 contentHash（覆盖 meta/body/blocks）。
   * 与 `meta.contentHash` 不一致时说明文件被外部改过（T15 据此判定 blocks 可能过期）。
   */
  actualContentHash: string;
}

/** 重复 noteKey：`notes` 已按「正式条目优先」排序，第一份是索引采用的那份 */
export interface NoteScanConflict {
  noteKey: string;
  notes: ScannedNote[];
}

export interface NoteScanProgress {
  done: number;
  total: number;
  /** 当前处理的文件相对路径 */
  path: string[];
}

export interface NoteScanDeps {
  /** 只需要列目录与读文件；真实环境是 panel/offscreen 文件服务，测试注入 fake */
  files: Pick<FileService, 'listDirectory' | 'readText'>;
}

export interface NoteScanOptions {
  onProgress?(progress: NoteScanProgress): void;
}

export interface NoteScanResult {
  /** 去重后的正式条目，按 noteKey 升序 */
  notes: ScannedNote[];
  /** 重复 noteKey 的冲突（不自动处理文件） */
  conflicts: NoteScanConflict[];
  /** 被忽略的候选文件数：非法路径、无 frontmatter、frontmatter 缺身份字段 */
  skipped: number;
}

/** 重建索引的最小表表面（Dexie `db.noteIndex` 直接可用，测试可注入内存实现） */
export interface NoteIndexTable {
  put(row: NoteIndexRow): Promise<unknown>;
  delete(noteKey: string): Promise<unknown>;
  toArray(): Promise<NoteIndexRow[]>;
}

export interface RebuildNoteIndexOptions {
  now?: () => number;
  /**
   * 删除索引里扫描不到的笔记行（默认 true）：重新绑定目录后索引以文件为准重建，
   * 不保留指向不存在文件的幽灵行。
   */
  pruneMissing?: boolean;
}

export interface RebuildNoteIndexResult {
  /** 写入（覆盖）的索引行数 */
  indexed: number;
  /** 被删除的旧索引 noteKey */
  removed: string[];
}

function isMarkdownFile(name: string): boolean {
  return name.toLowerCase().endsWith('.md');
}

/** 路径段必须来自笔记目录内的合法相对路径；非法路径（含 ..、分隔符、NUL）直接忽略 */
function isSafePath(path: readonly string[]): boolean {
  try {
    normalizeFilePath(path);
    return true;
  } catch {
    return false;
  }
}

/** 冲突时的确定性排序：更新更近的在前，同时间取 rev 大，再按路径 */
function compareCandidates(a: ScannedNote, b: ScannedNote): number {
  const updated = (b.meta.updatedAt ?? 0) - (a.meta.updatedAt ?? 0);
  if (updated !== 0) return updated;
  const rev = (b.meta.rev ?? 0) - (a.meta.rev ?? 0);
  if (rev !== 0) return rev;
  return a.path.join('/').localeCompare(b.path.join('/'));
}

/**
 * 扫描笔记目录。目录不可读/无权限时原样抛出 FileServiceError（失败关闭，
 * 不返回半份结果）；单个文件读失败同样上抛，避免用不完整扫描重建索引。
 */
export async function scanNotesDirectory(
  deps: NoteScanDeps,
  options: NoteScanOptions = {},
): Promise<NoteScanResult> {
  const entries: FileEntry[] = await deps.files.listDirectory('', {
    // 必须可 JSON 序列化：offscreen 消息通道会把 Infinity 转成 null，
    // 接收端拒绝非有限深度后整个扫描会失败。最大安全整数等价于「无限递归」。
    depth: Number.MAX_SAFE_INTEGER,
  });
  const files = entries.filter((entry) => entry.kind === 'file');
  const presentPaths = new Set(files.map((entry) => entry.path.join('/')));
  const candidates = files.filter(
    (entry) =>
      isMarkdownFile(entry.path[entry.path.length - 1] ?? '') &&
      !isIgnoredNotePath(entry.path) &&
      isSafePath(entry.path),
  );

  const total = candidates.length;
  let skipped = files.length - candidates.length;
  const scanned: ScannedNote[] = [];

  for (let index = 0; index < candidates.length; index += 1) {
    const entry = candidates[index]!;
    const text = await deps.files.readText(entry.path);
    const doc = parseNoteFile(text);
    const meta = doc ? readNoteMeta(doc) : undefined;
    if (!doc || !meta) {
      skipped += 1;
    } else {
      const sidecarPath = blocksSidecarPath(entry.path);
      let blocks: VisualBlock[] | undefined;
      if (presentPaths.has(sidecarPath.join('/'))) {
        blocks = parseBlocksSidecar(await deps.files.readText(sidecarPath));
      }
      // 旧身份（带风格后缀）归一到 bvid-cid；hash 按文件原始 meta 计算，
      // 否则旧文件的 contentHash 会与 canonical key 不一致而永远判成外部改动。
      const noteKey = canonicalNoteKey(meta.noteKey);
      scanned.push({
        noteKey,
        meta: noteKey === meta.noteKey ? meta : { ...meta, noteKey },
        path: entry.path,
        hasBlocks: (blocks?.length ?? 0) > 0,
        actualContentHash: computeContentHash({ meta, body: doc.body, blocks }),
      });
    }
    options.onProgress?.({ done: index + 1, total, path: entry.path });
  }

  const groups = new Map<string, ScannedNote[]>();
  for (const note of scanned) {
    const group = groups.get(note.noteKey);
    if (group) group.push(note);
    else groups.set(note.noteKey, [note]);
  }

  const notes: ScannedNote[] = [];
  const conflicts: NoteScanConflict[] = [];
  for (const [noteKey, group] of groups) {
    group.sort(compareCandidates);
    notes.push(group[0]!);
    if (group.length > 1) conflicts.push({ noteKey, notes: group });
  }
  notes.sort((a, b) => a.noteKey.localeCompare(b.noteKey));
  conflicts.sort((a, b) => a.noteKey.localeCompare(b.noteKey));

  return { notes, conflicts, skipped };
}

/**
 * 按扫描结果重建索引：每份笔记 `put` 一行（同 noteKey 覆盖，不产生重复），
 * 默认删除扫描不到的旧行。文件始终是真相，索引只是可重建缓存。
 */
export async function rebuildNoteIndex(
  index: NoteIndexTable,
  scan: NoteScanResult,
  options: RebuildNoteIndexOptions = {},
): Promise<RebuildNoteIndexResult> {
  const indexedAt = (options.now ?? Date.now)();
  for (const note of scan.notes) {
    await index.put(
      buildNoteIndexRow(note.meta, note.path, note.hasBlocks, indexedAt),
    );
  }

  const removed: string[] = [];
  if (options.pruneMissing ?? true) {
    const scannedKeys = new Set(scan.notes.map((note) => note.noteKey));
    for (const row of await index.toArray()) {
      if (scannedKeys.has(row.noteKey)) continue;
      await index.delete(row.noteKey);
      removed.push(row.noteKey);
    }
  }

  return { indexed: scan.notes.length, removed };
}
