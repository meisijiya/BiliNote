// offscreen 消息适配层：只处理 target='offscreen' 的请求，响应可序列化错误
import { describe, expect, it } from 'vitest';
import { createFileService } from '../lib/notes/fileService';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';
import type { NoteFrontmatterMeta } from '../lib/notes/frontmatter';
import {
  OFFSCREEN_TARGET,
  handleFileServiceMessage,
  isOffscreenMessage,
} from '../lib/notes/fileProtocol';

function testService() {
  const dir = fakeDirectoryHandle({ files: { 'note.md': '# 标题' } });
  return createFileService({ getDirectory: async () => dir });
}

describe('offscreen 消息目标', () => {
  it('只识别 target=offscreen 的消息', () => {
    expect(
      isOffscreenMessage({
        target: OFFSCREEN_TARGET,
        request: { op: 'readText', path: 'note.md' },
      }),
    ).toBe(true);
    expect(isOffscreenMessage({ type: 'getVideoContext' })).toBe(false);
    expect(isOffscreenMessage({ target: 'background', request: {} })).toBe(false);
    expect(isOffscreenMessage(null)).toBe(false);
  });

  it('非 offscreen 消息被忽略（返回 undefined，不抢答）', async () => {
    const service = testService();

    await expect(
      handleFileServiceMessage(service, { type: 'getVideoContext' }),
    ).resolves.toBeUndefined();
    await expect(
      handleFileServiceMessage(service, { target: 'background', request: {} }),
    ).resolves.toBeUndefined();
  });
});

describe('offscreen 请求处理', () => {
  it('readText 返回正文', async () => {
    const response = await handleFileServiceMessage(testService(), {
      target: OFFSCREEN_TARGET,
      request: { op: 'readText', path: 'note.md' },
    });

    expect(response).toEqual({ ok: true, data: '# 标题' });
  });

  it('writeText 写成功后 readText 可读回', async () => {
    const service = testService();
    const write = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'writeText', path: 'note.md', content: '新正文' },
    });
    expect(write).toEqual({ ok: true, data: null });

    const read = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'readText', path: 'note.md' },
    });
    expect(read).toEqual({ ok: true, data: '新正文' });
  });

  it('list / remove 走同一消息通道', async () => {
    const service = testService();

    const list = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'list', depth: 1 },
    });
    expect(list).toEqual({
      ok: true,
      data: [{ path: ['note.md'], kind: 'file' }],
    });

    const removed = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'remove', path: 'note.md' },
    });
    expect(removed).toEqual({ ok: true, data: null });
  });

  it('文件服务错误序列化为 {code, message}', async () => {
    const response = await handleFileServiceMessage(testService(), {
      target: OFFSCREEN_TARGET,
      request: { op: 'readText', path: 'missing.md' },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'not-found' },
    });
    if (response && !response.ok) expect(response.error.message).toContain('missing.md');
  });

  it('未知操作返回 invalid-request', async () => {
    const response = await handleFileServiceMessage(testService(), {
      target: OFFSCREEN_TARGET,
      request: { op: 'launchMissiles', path: 'x' },
    });

    expect(response).toMatchObject({ ok: false, error: { code: 'invalid-request' } });
  });
});

describe('溯源元数据经 offscreen 协议落盘', () => {
  it('modelId 与 reasoningEffort 不因白名单被丢弃，写进 frontmatter', async () => {
    const service = testService();
    const meta: Partial<NoteFrontmatterMeta> = {
      noteKey: 'BV1p-300-standard',
      bvid: 'BV1p',
      cid: 300,
      style: 'standard',
      title: '溯源',
      template: 'study',
      source: 'ai',
      createdAt: 1,
      updatedAt: 1,
      modelId: '我的服务/gpt-4o@https://api.example.com',
      reasoningEffort: 'high',
    };

    const saved = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: {
        op: 'saveNoteFile',
        path: 'provenance.md',
        content: '# 正文',
        meta,
        expectedRev: 0,
      },
    });
    expect(saved).toMatchObject({ ok: true });

    const text = await service.readText('provenance.md');
    expect(text).toContain('modelId:');
    expect(text).toContain('我的服务/gpt-4o@https://api.example.com');
    expect(text).toContain('reasoningEffort: high');
  });

  it('非法 reasoningEffort 被拒绝，不写入半份元数据', async () => {
    const service = testService();
    const resp = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: {
        op: 'saveNoteFile',
        path: 'bad.md',
        content: 'x',
        meta: { noteKey: 'a-b-standard', bvid: 'a', cid: 1, style: 'standard', reasoningEffort: 'huge' },
        expectedRev: 0,
      },
    });
    expect(resp).toMatchObject({ ok: false, error: { code: 'invalid-request' } });
  });
});

describe('saveNoteFile 复合操作', () => {
  const meta: Partial<NoteFrontmatterMeta> = {
    noteKey: 'BV1a-100-standard',
    bvid: 'BV1a',
    cid: 100,
    style: 'standard',
    title: '标题',
    template: 'study',
    source: 'ai',
    createdAt: 1,
    updatedAt: 1,
  };

  /** 精确读取响应里的保存结果（协议边界，先验证再取值） */
  function saveResultOf(data: unknown): { rev: number; contentHash: string; created: boolean } {
    if (typeof data !== 'object' || data === null || !('meta' in data)) {
      throw new Error('saveNoteFile 响应缺少 meta');
    }
    const saved = data.meta;
    if (
      typeof saved !== 'object' ||
      saved === null ||
      !('rev' in saved) ||
      typeof saved.rev !== 'number' ||
      !('contentHash' in saved) ||
      typeof saved.contentHash !== 'string'
    ) {
      throw new Error('saveNoteFile 响应 meta 形状非法');
    }
    return {
      rev: saved.rev,
      contentHash: saved.contentHash,
      created: 'created' in data && data.created === true,
    };
  }

  it('一次请求内完成读当前文件 → 校验 → 写入，返回新 rev 与 hash', async () => {
    const service = testService();
    const first = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: {
        op: 'saveNoteFile',
        path: 'course/note.md',
        content: '# 正文',
        meta,
        expectedRev: 0,
      },
    });
    expect(first).toMatchObject({ ok: true });
    if (!first?.ok) return;
    const saved = saveResultOf(first.data);
    expect(saved.created).toBe(true);
    expect(saved.rev).toBe(1);
    expect(saved.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const second = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: {
        op: 'saveNoteFile',
        path: 'course/note.md',
        content: '# 第二版',
        meta: { title: '新标题' },
        expectedRev: 1,
        expectedContentHash: saved.contentHash,
      },
    });
    expect(second).toMatchObject({ ok: true });
    if (second?.ok) expect(saveResultOf(second.data).rev).toBe(2);
    expect(await service.readText('course/note.md')).toContain('# 第二版');
  });

  it('rev/hash 不匹配返回 conflict 响应并携带最新文件正文', async () => {
    const service = testService();
    await service.saveNoteFile('course/note.md', {
      content: '# 磁盘上的最新版',
      meta,
      expectedRev: 0,
    });

    const response = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: {
        op: 'saveNoteFile',
        path: 'course/note.md',
        content: '# 过期版本',
        meta: { title: '覆盖' },
        expectedRev: 1,
        expectedContentHash: 'not-the-hash',
      },
    });

    expect(response).toMatchObject({ ok: false, error: { code: 'conflict' } });
    if (response && !response.ok) {
      expect(response.error.latest).toContain('# 磁盘上的最新版');
      expect(response.error.rev).toBe(1);
    }
    expect(await service.readText('course/note.md')).toContain('# 磁盘上的最新版');
  });

  it('缺少 meta 或正文类型非法返回 invalid-request', async () => {
    const service = testService();
    const noMeta = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'saveNoteFile', path: 'note.md', content: 'x' },
    });
    expect(noMeta).toMatchObject({ ok: false, error: { code: 'invalid-request' } });

    const badContent = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'saveNoteFile', path: 'note.md', content: 1, meta },
    });
    expect(badContent).toMatchObject({ ok: false, error: { code: 'invalid-request' } });
  });
});

describe('跨 runtime JSON 序列化后的请求', () => {
  /** 模拟 runtime.sendMessage 的 JSON 往返（fake 目录测试本身绕过了这层） */
  function roundTrip<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  const meta: Partial<NoteFrontmatterMeta> = {
    noteKey: 'BV1r-200-standard',
    bvid: 'BV1r',
    cid: 200,
    style: 'standard',
    title: '序列化往返',
    template: 'study',
    source: 'ai',
    createdAt: 1,
    updatedAt: 1,
  };

  it('调用方真实使用的请求往返后仍被正常处理', async () => {
    const service = testService();

    const read = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: roundTrip({ op: 'readText', path: 'note.md' }),
    });
    expect(read).toEqual({ ok: true, data: '# 标题' });

    // 扫描目录：必须用可序列化的深度，往返后不能变成 null
    const list = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: roundTrip({ op: 'list', depth: Number.MAX_SAFE_INTEGER }),
    });
    expect(list).toEqual({
      ok: true,
      data: [{ path: ['note.md'], kind: 'file' }],
    });

    const save = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: roundTrip({
        op: 'saveNoteFile',
        path: 'course/serialized.md',
        content: '# 往返正文',
        meta,
        blocks: [{ type: 'callout', body: '往返块' }],
        expectedRev: 0,
      }),
    });
    expect(save).toMatchObject({ ok: true });

    const trash = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: roundTrip({
        op: 'trashNote',
        path: 'course/serialized.md',
        noteKey: 'BV1r-200-standard',
        deletedAt: 2_000,
      }),
    });
    expect(trash).toMatchObject({ ok: true });
  });

  it('depth 为 Infinity / NaN 时直接拒绝，JSON 往返（变成 null）后同样拒绝', async () => {
    const service = testService();

    const directInfinity = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'list', depth: Infinity },
    });
    expect(directInfinity).toMatchObject({ ok: false, error: { code: 'invalid-request' } });

    const directNaN = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'list', depth: Number.NaN },
    });
    expect(directNaN).toMatchObject({ ok: false, error: { code: 'invalid-request' } });

    const roundTrippedInfinity = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: roundTrip({ op: 'list', depth: Infinity }),
    });
    expect(roundTrippedInfinity).toMatchObject({
      ok: false,
      error: { code: 'invalid-request' },
    });

    const roundTrippedNaN = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: roundTrip({ op: 'list', depth: Number.NaN }),
    });
    expect(roundTrippedNaN).toMatchObject({ ok: false, error: { code: 'invalid-request' } });

    const fractional = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'list', depth: 1.5 },
    });
    expect(fractional).toMatchObject({ ok: false, error: { code: 'invalid-request' } });

    const negative = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'list', depth: -1 },
    });
    expect(negative).toMatchObject({ ok: false, error: { code: 'invalid-request' } });
  });
});

describe('回收站消息', () => {
  it('trashNote / listTrash / restoreTrash / purgeTrash 走同一消息通道', async () => {
    const dir = fakeDirectoryHandle({ files: { 'note.md': '# 标题' } });
    const service = createFileService({ getDirectory: async () => dir });

    const trashed = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: {
        op: 'trashNote',
        path: 'note.md',
        noteKey: 'bv1-100-standard',
        deletedAt: 5_000,
      },
    });
    expect(trashed).toEqual({
      ok: true,
      data: { entryName: '5000-bv1-100-standard', movedPaths: [['note.md']] },
    });

    const listed = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'listTrash' },
    });
    expect(listed).toMatchObject({
      ok: true,
      data: [
        {
          entryName: '5000-bv1-100-standard',
          noteKey: 'bv1-100-standard',
          deletedAt: 5_000,
          files: [{ path: ['.trash', '5000-bv1-100-standard', 'note.md'], kind: 'file' }],
        },
      ],
    });

    const restored = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'restoreTrash', entryName: '5000-bv1-100-standard' },
    });
    expect(restored).toMatchObject({ ok: true });
    expect(dir.files.get('note.md')?.content).toBe('# 标题');

    const purged = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'purgeTrash', entryName: '5000-bv1-100-standard' },
    });
    expect(purged).toEqual({ ok: true, data: null });
  });

  it('cleanupTrash 校验时间阈值；回收站操作拒绝非法参数', async () => {
    const service = testService();

    const badBefore = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'cleanupTrash', before: 'yesterday' },
    });
    expect(badBefore).toMatchObject({ ok: false, error: { code: 'invalid-request' } });

    const missingKey = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'trashNote', path: 'note.md', deletedAt: 1 },
    });
    expect(missingKey).toMatchObject({ ok: false, error: { code: 'invalid-request' } });

    const noEntry = await handleFileServiceMessage(service, {
      target: OFFSCREEN_TARGET,
      request: { op: 'restoreTrash', entryName: 'not-a-trash-name' },
    });
    expect(noEntry).toMatchObject({ ok: false, error: { code: 'invalid-path' } });
  });
});
