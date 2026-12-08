// offscreen 消息适配层：只处理 target='offscreen' 的请求，响应可序列化错误
import { describe, expect, it } from 'vitest';
import { createFileService } from '../lib/notes/fileService';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';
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
