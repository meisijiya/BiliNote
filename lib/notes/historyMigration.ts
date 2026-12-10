/**
 * 历史目录归一：把 `.history/<旧键>/`（`<bvid>-<cid>-<style>`）里的快照并入
 * `.history/<bvid>-<cid>/`，再按 HISTORY_KEEP 裁剪。
 *
 * - 同名版本内容一致 → 删旧副本；内容不同 → 保留两边并计入 skipped（不静默丢数据）；
 * - 旧目录搬空后递归删除；仍有版本时保留目录供下次重试；
 * - 幂等：已是 canonical 且只有一目录的组不做任何事。
 */
import type { FileService } from './fileService';
import { FileServiceError } from './fileService';
import {
  HISTORY_DIR,
  HISTORY_KEEP,
  historyBlocksName,
  historyDirectoryPath,
  parseHistoryEntryName,
  planHistoryPrune,
} from './history';
import { canonicalNoteKey } from './noteKey';

export interface HistoryMigrationReport {
  /** 搬到 canonical 目录的版本数 */
  merged: number;
  /** 同名但内容不同、保留双份未处理的版本数 */
  skipped: number;
  /** 超出保留上限被删除的版本数 */
  pruned: number;
  /** 搬空并删除的旧目录数 */
  removedDirs: number;
  /** 需要用户决定保留哪一份的版本冲突 */
  conflicts: HistoryConflict[];
}

/** 同名历史版本在两处内容不同：保留双份，等待用户选择 */
export interface HistoryConflict {
  noteKey: string;
  /** 版本文件名 `<timestamp>-<rev>.md` */
  name: string;
  /** canonical 目录里的现有版本 */
  canonicalPath: string[];
  canonicalText: string;
  /** 旧键目录里的副本 */
  legacyPath: string[];
  legacyText: string;
}

export type HistoryConflictChoice = 'keep-canonical' | 'keep-legacy';

type HistoryFiles = Pick<FileService, 'listDirectory' | 'readText' | 'writeText' | 'remove'>;

function isNotFound(error: unknown): boolean {
  return error instanceof FileServiceError && error.kind === 'not-found';
}

async function readOptional(files: HistoryFiles, path: string[]): Promise<string | undefined> {
  try {
    return await files.readText(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function removeOptional(files: HistoryFiles, path: string[]): Promise<void> {
  try {
    await files.remove(path);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

export async function normalizeHistoryDirectories(
  files: HistoryFiles,
  options: { keep?: number } = {},
): Promise<HistoryMigrationReport> {
  const keep = options.keep ?? HISTORY_KEEP;
  const report: HistoryMigrationReport = {
    merged: 0,
    skipped: 0,
    pruned: 0,
    removedDirs: 0,
    conflicts: [],
  };

  let rootEntries;
  try {
    rootEntries = await files.listDirectory([HISTORY_DIR], { depth: 1 });
  } catch {
    // 历史整理是尽力而为：目录不存在（首次使用）或暂时不可读都跳过。
    // 真正的权限/目录问题由紧随其后的扫描统一报错，避免这里挡住笔记页。
    return report;
  }

  const groups = new Map<string, string[]>();
  for (const entry of rootEntries) {
    if (entry.kind !== 'directory' || entry.path.length !== 2) continue;
    const dirName = entry.path[1]!;
    const key = canonicalNoteKey(dirName);
    groups.set(key, [...(groups.get(key) ?? []), dirName]);
  }

  for (const [noteKey, dirNames] of groups) {
    if (dirNames.length === 1 && dirNames[0] === noteKey) {
      // 已是规范目录：不在这里裁剪，保存路径负责日常保留策略
      continue;
    }
    const targetDir = historyDirectoryPath(noteKey);

    for (const dirName of dirNames) {
      // 目标目录本身不需要“搬到自己”：只处理旧键目录，避免把自己的文件删掉
      if (dirName === noteKey) continue;
      const sourceDir = [HISTORY_DIR, dirName];
      const entries = await files.listDirectory(sourceDir, { depth: 1 });
      for (const entry of entries) {
        if (entry.kind !== 'file') continue;
        const name = entry.path[entry.path.length - 1]!;
        if (!parseHistoryEntryName(name)) continue;
        const sourceMain = entry.path;
        const sourceBlocks = [...sourceDir, historyBlocksName(name)];
        const targetMain = [...targetDir, name];
        const targetBlocks = [...targetDir, historyBlocksName(name)];

        const text = await files.readText(sourceMain);
        const blocks = await readOptional(files, sourceBlocks);
        const existingMain = await readOptional(files, targetMain);

        if (existingMain !== undefined) {
          const existingBlocks = await readOptional(files, targetBlocks);
          if (existingMain === text && existingBlocks === blocks) {
            // 同一版本已在 canonical 目录：删旧副本
            await removeOptional(files, sourceMain);
            await removeOptional(files, sourceBlocks);
          } else {
            // 同名不同内容：保留两边，交给用户选择，不静默丢数据
            report.skipped += 1;
            report.conflicts.push({
              noteKey,
              name,
              canonicalPath: targetMain,
              canonicalText: existingMain,
              legacyPath: sourceMain,
              legacyText: text,
            });
            continue;
          }
        } else {
          await files.writeText(targetMain, text);
          if (blocks !== undefined) await files.writeText(targetBlocks, blocks);
          await removeOptional(files, sourceMain);
          await removeOptional(files, sourceBlocks);
          report.merged += 1;
        }
      }

      const remaining = await files.listDirectory(sourceDir, { depth: 1 });
      if (remaining.length === 0 && dirName !== noteKey) {
        await files.remove(sourceDir, { recursive: true });
        report.removedDirs += 1;
      }
    }

    // 合并后按保留上限裁剪 canonical 目录（旧目录的版本也参与）
    const targetEntries = await files.listDirectory(targetDir, { depth: 1 });
    const targetNames = targetEntries
      .filter((entry) => entry.kind === 'file')
      .map((entry) => entry.path[entry.path.length - 1]!)
      .filter((name) => parseHistoryEntryName(name) !== undefined);
    for (const name of planHistoryPrune(targetNames, keep)) {
      await removeOptional(files, [...targetDir, name]);
      await removeOptional(files, [...targetDir, historyBlocksName(name)]);
      report.pruned += 1;
    }
  }

  return report;
}


/** 找出需要用户决定的历史版本冲突（不修改文件） */
export async function findHistoryConflicts(files: HistoryFiles): Promise<HistoryConflict[]> {
  const report = await normalizeHistoryDirectories(files, { keep: HISTORY_KEEP });
  return report.conflicts;
}

async function removeEmptyDir(files: HistoryFiles, dir: string[]): Promise<boolean> {
  try {
    const entries = await files.listDirectory(dir, { depth: 1 });
    if (entries.length > 0) return false;
    await files.remove(dir, { recursive: true });
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * 处理一条历史冲突：保留 canonical 现有版本（删旧副本），或用旧副本覆盖。
 * 操作后若旧目录已空则删除；返回是否删除了旧目录。
 */
export async function resolveHistoryConflict(
  files: HistoryFiles,
  conflict: HistoryConflict,
  choice: HistoryConflictChoice,
): Promise<{ removedLegacyDir: boolean }> {
  const legacyDir = conflict.legacyPath.slice(0, -1);
  const legacyBlocks = [...legacyDir, historyBlocksName(conflict.name)];
  const canonicalBlocks = [...conflict.canonicalPath.slice(0, -1), historyBlocksName(conflict.name)];

  if (choice === 'keep-legacy') {
    await files.writeText(conflict.canonicalPath, conflict.legacyText);
    const blocks = await readOptional(files, legacyBlocks);
    if (blocks !== undefined) await files.writeText(canonicalBlocks, blocks);
    else await removeOptional(files, canonicalBlocks);
  }

  await removeOptional(files, conflict.legacyPath);
  await removeOptional(files, legacyBlocks);
  return { removedLegacyDir: await removeEmptyDir(files, legacyDir) };
}
