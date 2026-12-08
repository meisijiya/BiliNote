// 更换绑定目录：递归复制整棵树 + 逐文件校验，全部通过才切换；fake 目录句柄
import { describe, expect, it, vi } from 'vitest';
import {
  changeBindingDirectory,
  copyNotesTree,
  type ChangeBindingReport,
  type CopyProgress,
} from '../lib/notes/bindingCopy';
import { createBindingCopyHandler } from '../lib/notes/bindingCopyService';
import type { BindingDirRow } from '../lib/storage/db';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

// 测试边界：fake 句柄与真实 FileSystemDirectoryHandle 结构兼容，仅类型不同
function rowOf(handle: unknown, name = '目录'): BindingDirRow {
  return {
    id: 'default',
    name,
    handle: handle as BindingDirRow['handle'],
    boundAt: 0,
  };
}

function courseTree(): FakeDirectoryHandle {
  const course = fakeDirectoryHandle({
    name: '操作系统 [BV1xx]',
    files: {
      'P1 导论 [standard].md': '# 导论\n正文',
      'P1 导论 [standard].blocks.json': '[{"id":"b1"}]',
    },
  });
  const historyNote = fakeDirectoryHandle({
    name: 'BV1xx-11-standard',
    files: {
      '1700000000000-1.md': '旧正文',
      '1700000000000-1.blocks.json': '[]',
    },
  });
  const trashEntry = fakeDirectoryHandle({
    name: '1700000009999-BV1xx-12-standard',
    children: {
      '操作系统 [BV1xx]': fakeDirectoryHandle({
        name: '操作系统 [BV1xx]',
        files: { 'P2 进程 [standard].md': '已删除正文' },
      }),
    },
  });
  return fakeDirectoryHandle({
    name: 'BiliNote',
    files: { '根笔记.md': '根正文' },
    children: {
      '操作系统 [BV1xx]': course,
      '.history': fakeDirectoryHandle({
        name: '.history',
        children: { 'BV1xx-11-standard': historyNote },
      }),
      '.trash': fakeDirectoryHandle({
        name: '.trash',
        children: { '1700000009999-BV1xx-12-standard': trashEntry },
      }),
    },
  });
}

async function textAt(root: FakeDirectoryHandle, path: readonly string[]): Promise<string> {
  let directory = root;
  for (const segment of path.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(segment);
  }
  const file = await directory.getFileHandle(path[path.length - 1]!);
  return (await file.getFile()).text();
}

const noYield = async () => {};

describe('changeBindingDirectory 递归复制整棵树', () => {
  it('复制笔记、sidecar、历史与回收站；校验通过后切换', async () => {
    const source = courseTree();
    const target = fakeDirectoryHandle({ name: '新笔记' });
    const commit = vi.fn(async () => {});
    const reindex = vi.fn(async () => {});
    const progress: CopyProgress[] = [];

    const report = await changeBindingDirectory({
      source,
      target,
      commit,
      reindexAfterCopy: reindex,
      onProgress: (item) => progress.push(item),
      yieldFn: noYield,
    });

    expect(report.switched).toBe(true);
    expect(report.reindexed).toBe(true);
    expect(report.verified).toBe(true);
    expect(report.total).toBe(6);
    expect(report.copied).toBe(6);
    expect(report.copyFailures).toEqual([]);
    expect(report.verifyFailures).toEqual([]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(reindex).toHaveBeenCalledWith(target);

    expect(await textAt(target, ['根笔记.md'])).toBe('根正文');
    expect(
      await textAt(target, ['操作系统 [BV1xx]', 'P1 导论 [standard].md']),
    ).toBe('# 导论\n正文');
    expect(
      await textAt(target, ['.history', 'BV1xx-11-standard', '1700000000000-1.md']),
    ).toBe('旧正文');
    expect(
      await textAt(target, [
        '.trash',
        '1700000009999-BV1xx-12-standard',
        '操作系统 [BV1xx]',
        'P2 进程 [standard].md',
      ]),
    ).toBe('已删除正文');

    expect(progress.some((item) => item.phase === 'collect')).toBe(true);
    const copyProgress = progress.filter((item) => item.phase === 'copy');
    expect(copyProgress.at(-1)).toMatchObject({ done: 6, total: 6, failed: 0 });
    expect(progress.filter((item) => item.phase === 'verify').at(-1)).toMatchObject({
      done: 6,
      total: 6,
      failed: 0,
    });

    // 旧目录原样保留：文件、历史与回收站都没有被删除或改写
    expect(source.files.size).toBe(1);
    expect(await textAt(source, ['根笔记.md'])).toBe('根正文');
    expect(source.children.has('.history')).toBe(true);
    expect(source.children.has('.trash')).toBe(true);
    expect(
      await textAt(source, ['.history', 'BV1xx-11-standard', '1700000000000-1.md']),
    ).toBe('旧正文');
  });

  it('源目录为空树也成功切换，不创建空的 .history/.trash', async () => {
    const source = fakeDirectoryHandle({ name: 'BiliNote' });
    const target = fakeDirectoryHandle({ name: 'BiliNote' });
    const commit = vi.fn(async () => {});

    const report = await changeBindingDirectory({
      source,
      target,
      commit,
      yieldFn: noYield,
    });

    expect(report).toMatchObject({ total: 0, verified: true, switched: true });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(target.children.has('.history')).toBe(false);
    expect(target.children.has('.trash')).toBe(false);
  });
});

describe('目标已有同名文件', () => {
  it('内容一致则跳过写入，不重复覆盖', async () => {
    const source = courseTree();
    const target = fakeDirectoryHandle({
      name: '新笔记',
      files: { '根笔记.md': '根正文' },
    });
    const commit = vi.fn(async () => {});

    const report = await changeBindingDirectory({
      source,
      target,
      commit,
      yieldFn: noYield,
    });

    expect(report.switched).toBe(true);
    expect(report.skipped).toBe(1);
    expect(report.overwritten).toBe(0);
    expect(target.files.get('根笔记.md')!.writableCount).toBe(0);
  });

  it('内容不同、覆盖前成功读到旧内容时才覆盖', async () => {
    const source = courseTree();
    const target = fakeDirectoryHandle({
      name: '新笔记',
      files: { '根笔记.md': '旧的目标内容' },
    });
    const commit = vi.fn(async () => {});

    const report = await changeBindingDirectory({
      source,
      target,
      commit,
      yieldFn: noYield,
    });

    expect(report.switched).toBe(true);
    expect(report.overwritten).toBe(1);
    expect(report.skipped).toBe(0);
    expect(await textAt(target, ['根笔记.md'])).toBe('根正文');
  });
});

describe('失败不切换绑定', () => {
  it('复制写入失败：保持旧绑定并列出失败项，修复后重试成功', async () => {
    const source = courseTree();
    const target = fakeDirectoryHandle({
      name: '新笔记',
      files: { '根笔记.md': '旧的目标内容' },
    });
    const broken = target.files.get('根笔记.md')!;
    broken.writeError = new Error('磁盘已满');
    const commit = vi.fn(async () => {});
    const reindex = vi.fn(async () => {});

    const first = await changeBindingDirectory({
      source,
      target,
      commit,
      reindexAfterCopy: reindex,
      yieldFn: noYield,
    });

    expect(first.switched).toBe(false);
    expect(first.verified).toBe(false);
    expect(first.copyFailures).toHaveLength(1);
    expect(first.copyFailures[0]!.path).toEqual(['根笔记.md']);
    expect(first.copyFailures[0]!.message).toContain('磁盘已满');
    expect(commit).not.toHaveBeenCalled();
    expect(reindex).not.toHaveBeenCalled();
    expect(broken.content).toBe('旧的目标内容');

    broken.writeError = undefined;
    const retry = await changeBindingDirectory({
      source,
      target,
      commit,
      reindexAfterCopy: reindex,
      yieldFn: noYield,
    });

    expect(retry.switched).toBe(true);
    expect(retry.copied).toBe(1);
    expect(retry.skipped).toBe(5);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('逐文件校验不一致：不切换并列出校验失败项', async () => {
    const source = fakeDirectoryHandle({
      name: 'BiliNote',
      files: { 'a.md': 'A', 'b.md': 'B' },
    });
    const target = fakeDirectoryHandle({ name: '新笔记' });
    const commit = vi.fn(async () => {});

    const report = await changeBindingDirectory({
      source,
      target,
      commit,
      yieldFn: noYield,
      onProgress: (item) => {
        // 复制阶段结束后篡改目标文件，模拟外部写入导致校验不一致
        if (item.phase === 'copy' && item.total > 0 && item.done === item.total) {
          target.files.get('b.md')!.content = '被篡改';
        }
      },
    });

    expect(report.switched).toBe(false);
    expect(report.verified).toBe(false);
    expect(report.copyFailures).toEqual([]);
    expect(report.verifyFailures.map((item) => item.path)).toEqual([['b.md']]);
    expect(commit).not.toHaveBeenCalled();
  });
});

describe('copyNotesTree 只复制、不切换', () => {
  it('返回文件数量与逐文件校验结果', async () => {
    const source = fakeDirectoryHandle({
      name: 'BiliNote',
      files: { 'a.md': 'A', 'b.md': 'B' },
    });
    const target = fakeDirectoryHandle({ name: '新笔记' });
    const progress: CopyProgress[] = [];

    const report = await copyNotesTree(source, target, {
      onProgress: (item) => progress.push(item),
      yieldFn: noYield,
    });

    expect(report).toMatchObject({
      total: 2,
      copied: 2,
      targetFiles: 2,
      verified: true,
    });
    expect(progress.at(-1)?.phase).toBe('verify');
  });
});

describe('createBindingCopyHandler 复制校验通过后才提交新绑定', () => {
  function sourceRoot(): FakeDirectoryHandle {
    return fakeDirectoryHandle({
      name: '旧目录',
      permission: 'granted',
      children: {
        BiliNote: fakeDirectoryHandle({
          name: 'BiliNote',
          files: { 'a.md': 'A' },
        }),
      },
    });
  }

  function targetRoot(): FakeDirectoryHandle {
    return fakeDirectoryHandle({ name: '新目录', permission: 'granted' });
  }

  it('校验通过：提交目标句柄、清除候选、按新目录重建索引', async () => {
    const source = sourceRoot();
    const target = targetRoot();
    const commitBinding = vi.fn(async () => {});
    const clearTarget = vi.fn(async () => {});
    const reindex = vi.fn(async () => {});

    const handler = createBindingCopyHandler({
      loadSource: async () => rowOf(source, '旧目录'),
      loadTarget: async () => rowOf(target, '新目录'),
      commitBinding,
      clearTarget,
      reindex,
    });
    const report: ChangeBindingReport = await handler();

    expect(report.switched).toBe(true);
    expect(report.reindexed).toBe(true);
    expect(commitBinding).toHaveBeenCalledWith(target);
    expect(clearTarget).toHaveBeenCalledTimes(1);
    expect(reindex).toHaveBeenCalledWith(target.children.get('BiliNote'));
    expect(await textAt(target.children.get('BiliNote')!, ['a.md'])).toBe('A');
  });

  it('新目录未授权：直接失败，不复制、不提交、不清候选', async () => {
    const source = sourceRoot();
    const target = fakeDirectoryHandle({ name: '新目录', permission: 'prompt' });
    const commitBinding = vi.fn(async () => {});
    const clearTarget = vi.fn(async () => {});
    const handler = createBindingCopyHandler({
      loadSource: async () => rowOf(source, '旧目录'),
      loadTarget: async () => rowOf(target, '新目录'),
      commitBinding,
      clearTarget,
    });

    await expect(handler()).rejects.toMatchObject({ code: 'needs-permission' });
    expect(commitBinding).not.toHaveBeenCalled();
    expect(clearTarget).not.toHaveBeenCalled();
  });

  it('新目录与当前目录相同 → invalid-request', async () => {
    const root = sourceRoot();
    const handler = createBindingCopyHandler({
      loadSource: async () => rowOf(root, '旧目录'),
      loadTarget: async () => rowOf(root, '旧目录'),
    });

    await expect(handler()).rejects.toMatchObject({ code: 'invalid-request' });
  });

  it('没有候选目录 → invalid-request；没有旧绑定 → unconfigured', async () => {
    const noCandidate = createBindingCopyHandler({
      loadSource: async () => rowOf(sourceRoot(), '旧目录'),
      loadTarget: async () => null,
    });
    await expect(noCandidate()).rejects.toMatchObject({ code: 'invalid-request' });

    const noSource = createBindingCopyHandler({
      loadSource: async () => null,
      loadTarget: async () => rowOf(targetRoot(), '新目录'),
    });
    await expect(noSource()).rejects.toMatchObject({ code: 'unconfigured' });
  });
});
