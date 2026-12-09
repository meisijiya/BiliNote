// 历史目录归一：旧键目录并入 canonical，去重/保留上限/幂等
import { describe, expect, it } from 'vitest';
import { createFileService } from '../lib/notes/fileService';
import {
  findHistoryConflicts,
  normalizeHistoryDirectories,
  resolveHistoryConflict,
} from '../lib/notes/historyMigration';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

function historyDir(name: string, files: Record<string, string>): FakeDirectoryHandle {
  return fakeDirectoryHandle({ name, files });
}

function setup(children: Record<string, FakeDirectoryHandle>) {
  const dir = fakeDirectoryHandle({ children: { '.history': fakeDirectoryHandle({ name: '.history', children }) } });
  const files = createFileService({ getDirectory: async () => dir });
  return { dir, files, history: dir.children.get('.history')! };
}

function names(history: FakeDirectoryHandle, dir: string): string[] {
  return [...(history.children.get(dir)?.files.keys() ?? [])].sort();
}

describe('normalizeHistoryDirectories', () => {
  it('旧键目录的快照并入 canonical，sidecar 一并搬走并删除空目录', async () => {
    const { files, history } = setup({
      'BV1a-100-exam': historyDir('BV1a-100-exam', {
        '500-1.md': 'exam v1',
        '500-1.blocks.json': '{"version":1,"blocks":[]}',
      }),
      'BV1a-100-standard': historyDir('BV1a-100-standard', { '400-1.md': 'std v1' }),
      'BV1a-100': historyDir('BV1a-100', { '600-2.md': 'canonical v2' }),
    });

    const report = await normalizeHistoryDirectories(files);

    expect(report.merged).toBe(2);
    expect(report.removedDirs).toBe(2);
    expect(names(history, 'BV1a-100')).toEqual([
      '400-1.md',
      '500-1.blocks.json',
      '500-1.md',
      '600-2.md',
    ]);
    expect(history.children.has('BV1a-100-exam')).toBe(false);
    expect(history.children.has('BV1a-100-standard')).toBe(false);
  });

  it('同名同内容去重；同名不同内容保留双份并计入 skipped', async () => {
    const { files, history } = setup({
      'BV1a-100-exam': historyDir('BV1a-100-exam', {
        '500-1.md': 'same',
        '700-3.md': 'conflict-legacy',
      }),
      'BV1a-100': historyDir('BV1a-100', {
        '500-1.md': 'same',
        '700-3.md': 'conflict-canonical',
      }),
    });

    const report = await normalizeHistoryDirectories(files);

    expect(report.skipped).toBe(1);
    expect(names(history, 'BV1a-100')).toEqual(['500-1.md', '700-3.md']);
    expect(history.children.get('BV1a-100')!.files.get('700-3.md')!.content).toBe(
      'conflict-canonical',
    );
    // 有冲突的旧目录保留，供下次重试/人工处理
    expect(history.children.has('BV1a-100-exam')).toBe(true);
  });

  it('合并后按保留上限裁剪（含旧目录的版本）', async () => {
    const legacy: Record<string, string> = {};
    for (let i = 1; i <= 6; i++) legacy[`${i * 100}-1.md`] = `old ${i}`;
    const canonical: Record<string, string> = {};
    for (let i = 7; i <= 12; i++) canonical[`${i * 100}-1.md`] = `new ${i}`;
    const { files, history } = setup({
      'BV1a-100-exam': historyDir('BV1a-100-exam', legacy),
      'BV1a-100': historyDir('BV1a-100', canonical),
    });

    const report = await normalizeHistoryDirectories(files, { keep: 10 });

    expect(report.pruned).toBe(2);
    expect(names(history, 'BV1a-100')).toHaveLength(10);
    expect(names(history, 'BV1a-100')).not.toContain('100-1.md');
    expect(names(history, 'BV1a-100')).not.toContain('200-1.md');
  });

  it('幂等：第二次运行不产生变化', async () => {
    const { files } = setup({
      'BV1a-100-exam': historyDir('BV1a-100-exam', { '500-1.md': 'v1' }),
      'BV1a-100': historyDir('BV1a-100', { '600-2.md': 'v2' }),
    });
    await normalizeHistoryDirectories(files);
    const again = await normalizeHistoryDirectories(files);
    expect(again).toEqual({ merged: 0, skipped: 0, pruned: 0, removedDirs: 0, conflicts: [] });
  });

  it('没有 .history/ 时静默返回', async () => {
    const dir = fakeDirectoryHandle();
    const files = createFileService({ getDirectory: async () => dir });
    expect(await normalizeHistoryDirectories(files)).toEqual({
      merged: 0,
      skipped: 0,
      pruned: 0,
      removedDirs: 0,
      conflicts: [],
    });
  });
});

describe('历史版本冲突检测与处理', () => {
  function conflicting() {
    return setup({
      'BV1a-100-exam': historyDir('BV1a-100-exam', {
        '700-3.md': 'legacy text',
        '700-3.blocks.json': '{"version":1,"blocks":[{"type":"callout","body":"legacy"}]}',
      }),
      'BV1a-100': historyDir('BV1a-100', { '700-3.md': 'canonical text' }),
    });
  }

  it('findHistoryConflicts 返回同名不同内容的两份', async () => {
    const { files } = conflicting();

    const conflicts = await findHistoryConflicts(files);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      noteKey: 'BV1a-100',
      name: '700-3.md',
      canonicalText: 'canonical text',
      legacyText: 'legacy text',
    });
    expect(conflicts[0]!.legacyPath).toEqual(['.history', 'BV1a-100-exam', '700-3.md']);
  });

  it('保留当前：删旧副本与 sidecar，旧目录删除', async () => {
    const { files, history } = conflicting();
    const [conflict] = await findHistoryConflicts(files);

    const result = await resolveHistoryConflict(files, conflict!, 'keep-canonical');

    expect(result.removedLegacyDir).toBe(true);
    expect(history.children.has('BV1a-100-exam')).toBe(false);
    expect(names(history, 'BV1a-100')).toEqual(['700-3.md']);
    expect(history.children.get('BV1a-100')!.files.get('700-3.md')!.content).toBe(
      'canonical text',
    );
  });

  it('用旧副本覆盖：canonical 内容与 sidecar 都换成旧副本，旧目录删除', async () => {
    const { files, history } = conflicting();
    const [conflict] = await findHistoryConflicts(files);

    const result = await resolveHistoryConflict(files, conflict!, 'keep-legacy');

    expect(result.removedLegacyDir).toBe(true);
    expect(history.children.has('BV1a-100-exam')).toBe(false);
    const dir = history.children.get('BV1a-100')!;
    expect(dir.files.get('700-3.md')!.content).toBe('legacy text');
    expect(dir.files.get('700-3.blocks.json')!.content).toContain('legacy');
  });

  it('处理完冲突后再检测为零', async () => {
    const { files } = conflicting();
    const [conflict] = await findHistoryConflicts(files);
    await resolveHistoryConflict(files, conflict!, 'keep-legacy');
    expect(await findHistoryConflicts(files)).toEqual([]);
  });
});

describe('历史整理失败不阻塞笔记页', () => {
  it('列不出 .history 时返回空报告（错误交给随后的扫描）', async () => {
    const files = {
      listDirectory: async () => {
        throw new (await import('../lib/notes/fileService')).FileServiceError(
          'unavailable',
          '目录不可用',
        );
      },
      readText: async () => '',
      writeText: async () => {},
      remove: async () => {},
    };
    const report = await normalizeHistoryDirectories(files as never);
    expect(report).toEqual({
      merged: 0,
      skipped: 0,
      pruned: 0,
      removedDirs: 0,
      conflicts: [],
    });
  });
});
