// 单写文件服务：读写、列目录、删除、串行队列、失败关闭（注入 fake 目录句柄）
import { describe, expect, it } from 'vitest';
import {
  FileServiceError,
  createFileService,
  normalizeFilePath,
} from '../lib/notes/fileService';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

/** 测试接缝：注入内存目录句柄的服务实例 */
function serviceOf(dir: FakeDirectoryHandle) {
  return createFileService({ getDirectory: async () => dir });
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

/** 只推进微任务队列，不依赖真实时间 */
async function flushMicrotasks(times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) return;
    await flushMicrotasks(1);
  }
  throw new Error(`等待超时：${label}`);
}

function entryPaths(entries: { path: string[]; kind: string }[]): string[] {
  return [...entries]
    .sort((a, b) => a.path.join('/').localeCompare(b.path.join('/')))
    .map((entry) => `${entry.path.join('/')}:${entry.kind}`);
}

describe('文件读写往返', () => {
  it('写入后读取同一文件得到相同正文（含嵌套目录自动创建）', async () => {
    const dir = fakeDirectoryHandle();
    const service = serviceOf(dir);

    await service.writeText('course/part1.md', '# 标题\n\n正文');

    expect(await service.readText('course/part1.md')).toBe('# 标题\n\n正文');
    expect(dir.children.get('course')?.files.get('part1.md')?.content).toBe(
      '# 标题\n\n正文',
    );
  });

  it('覆盖写入以新正文整体替换旧正文', async () => {
    const dir = fakeDirectoryHandle({ files: { 'note.md': '旧正文' } });
    const service = serviceOf(dir);

    await service.writeText('note.md', '新正文');

    expect(await service.readText('note.md')).toBe('新正文');
  });

  it('读取不存在的文件失败并给出可读信息', async () => {
    const service = serviceOf(fakeDirectoryHandle());

    await expect(service.readText('missing.md')).rejects.toMatchObject({
      name: 'FileServiceError',
      kind: 'not-found',
    });
    await expect(service.readText('missing.md')).rejects.toThrow(/missing\.md/);
  });
});

describe('列目录', () => {
  it('默认列直接子项，depth 指定递归层级', async () => {
    const dir = fakeDirectoryHandle();
    const service = serviceOf(dir);
    await service.writeText('note.md', 'n');
    await service.writeText('course/part.md', 'p');
    await service.writeText('course/sub/deep.md', 'd');

    expect(entryPaths(await service.listDirectory())).toEqual([
      'course:directory',
      'note.md:file',
    ]);
    expect(entryPaths(await service.listDirectory('', { depth: 2 }))).toEqual([
      'course:directory',
      'course/part.md:file',
      'course/sub:directory',
      'note.md:file',
    ]);
    expect(entryPaths(await service.listDirectory('course', { depth: Infinity }))).toEqual([
      'course/part.md:file',
      'course/sub:directory',
      'course/sub/deep.md:file',
    ]);
  });

  it('depth 0 返回空列表且不访问目录', async () => {
    const service = serviceOf(fakeDirectoryHandle({ files: { 'a.md': '' } }));

    expect(await service.listDirectory('', { depth: 0 })).toEqual([]);
  });

  it('列不存在的目录失败', async () => {
    const service = serviceOf(fakeDirectoryHandle());

    await expect(service.listDirectory('missing')).rejects.toMatchObject({
      kind: 'not-found',
    });
  });

  it('目录句柄不支持遍历时明确报错', async () => {
    // 模拟缺少 values() 的运行时
    const service = serviceOf(fakeDirectoryHandle({ withoutValues: true }));

    await expect(service.listDirectory()).rejects.toMatchObject({ kind: 'unsupported' });
  });
});

describe('删除', () => {
  it('删除文件后不可再读', async () => {
    const dir = fakeDirectoryHandle({ files: { 'a.md': 'x' } });
    const service = serviceOf(dir);

    await service.remove('a.md');

    await expect(service.readText('a.md')).rejects.toMatchObject({ kind: 'not-found' });
  });

  it('递归删除目录，非递归删除非空目录失败', async () => {
    const dir = fakeDirectoryHandle();
    const service = serviceOf(dir);
    await service.writeText('course/part.md', 'p');

    await expect(service.remove('course')).rejects.toMatchObject({ kind: 'io' });
    await service.remove('course', { recursive: true });

    expect(entryPaths(await service.listDirectory())).toEqual([]);
  });
});

describe('串行写队列', () => {
  it('前一个写提交前，后一个写不会开始（不交错、不半写）', async () => {
    const dir = fakeDirectoryHandle({ files: { 'a.md': '', 'b.md': '' } });
    const fileA = dir.files.get('a.md')!;
    const gate = deferred<void>();
    fileA.closeGate = gate.promise;
    const service = serviceOf(dir);

    const first = service.writeText('a.md', 'first');
    await waitFor(() => fileA.writableCount === 1, '第一个写进入提交等待');

    const second = service.writeText('b.md', 'second');
    await flushMicrotasks(5);

    // 第二个写必须还在队列里，不能触碰自己的文件
    expect(dir.fileCalls.some((call) => call.name === 'b.md')).toBe(false);
    expect(fileA.content).toBe('');

    gate.resolve();
    await Promise.all([first, second]);
    await service.whenIdle();

    expect(fileA.content).toBe('first');
    expect(dir.files.get('b.md')!.content).toBe('second');
  });

  it('一次写入失败不会卡死后续写入', async () => {
    const dir = fakeDirectoryHandle({ files: { 'a.md': 'a', 'b.md': 'b' } });
    dir.files.get('a.md')!.closeError = new Error('提交失败');
    const service = serviceOf(dir);

    const failed = service.writeText('a.md', 'new a');
    const next = service.writeText('b.md', 'new b');

    await expect(failed).rejects.toMatchObject({ kind: 'io' });
    await expect(next).resolves.toBeUndefined();
    expect(dir.files.get('b.md')!.content).toBe('new b');
  });

  it('whenIdle 等到队列里所有写完成', async () => {
    const dir = fakeDirectoryHandle();
    const service = serviceOf(dir);

    const pending = service.writeText('note.md', 'x');
    await service.whenIdle();

    expect(dir.files.get('note.md')!.content).toBe('x');
    await pending;
  });
});

describe('写入失败不留下半写文件', () => {
  it('createWritable 失败时旧正文保持不变', async () => {
    const dir = fakeDirectoryHandle({ files: { 'note.md': '旧正文' } });
    dir.files.get('note.md')!.createWritableError = new Error('无可用写入流');
    const service = serviceOf(dir);

    await expect(service.writeText('note.md', '新正文')).rejects.toMatchObject({
      name: 'FileServiceError',
      kind: 'io',
    });
    expect(dir.files.get('note.md')!.content).toBe('旧正文');
  });

  it('write / close 失败时都不提交半写内容', async () => {
    const dir = fakeDirectoryHandle({ files: { 'note.md': '旧正文' } });
    const file = dir.files.get('note.md')!;
    const service = serviceOf(dir);

    file.writeError = new Error('磁盘已满');
    await expect(service.writeText('note.md', '新正文')).rejects.toMatchObject({ kind: 'io' });
    expect(file.content).toBe('旧正文');

    file.writeError = Object.assign(new Error('资源被占用'), {
      name: 'NoModificationAllowedError',
    });
    const locked = await service.writeText('note.md', '新正文').catch((e) => e);
    expect(locked).toMatchObject({ kind: 'io' });
    expect((locked as Error).message).toContain('其他程序');
    expect(file.content).toBe('旧正文');

    file.writeError = undefined;
    file.closeError = new Error('提交失败');
    await expect(service.writeText('note.md', '新正文')).rejects.toMatchObject({ kind: 'io' });
    expect(file.content).toBe('旧正文');
  });
});

describe('目录不可用 / 权限失败关闭', () => {
  it('目录提供者报权限状态时，写入与读取都失败且不触碰文件', async () => {
    const dir = fakeDirectoryHandle({ files: { 'note.md': 'x' } });
    const service = createFileService({
      getDirectory: async () => {
        throw new FileServiceError(
          'needs-permission',
          '笔记目录的读写权限已失效，请重新授权',
        );
      },
    });

    await expect(service.writeText('note.md', 'y')).rejects.toMatchObject({
      kind: 'needs-permission',
    });
    await expect(service.readText('note.md')).rejects.toMatchObject({
      kind: 'needs-permission',
    });
    expect(dir.fileCalls).toHaveLength(0);
    expect(dir.files.get('note.md')!.content).toBe('x');
  });
});

describe('路径校验', () => {
  it('拒绝绝对路径、上级目录与反斜杠路径', () => {
    for (const path of ['/etc/passwd', '../escape.md', 'a/../b', 'a\\b', '']) {
      expect(() => normalizeFilePath(path)).toThrow(FileServiceError);
    }
    expect(normalizeFilePath('course/part.md')).toEqual(['course', 'part.md']);
    expect(normalizeFilePath(['course', 'part.md'])).toEqual(['course', 'part.md']);
  });

  it('服务拒绝非法路径且不访问目录', async () => {
    const dir = fakeDirectoryHandle();
    const service = serviceOf(dir);

    await expect(service.writeText('../escape.md', 'x')).rejects.toMatchObject({
      kind: 'invalid-path',
    });
    await expect(service.readText(['a', '..', 'b'])).rejects.toMatchObject({
      kind: 'invalid-path',
    });
    expect(dir.directoryCalls).toHaveLength(0);
    expect(dir.fileCalls).toHaveLength(0);
  });
});
