// offscreen 客户端：API 不再从 globalThis.chrome 直读，缺失/不支持时稳定报 offscreen-unavailable
import { describe, expect, it, vi } from 'vitest';
import { ensureOffscreenDocument, sendFileRequest } from '../lib/notes/fileClient';
import { FileServiceError } from '../lib/notes/fileService';

describe('ensureOffscreenDocument', () => {
  it('没有 offscreen API 时抛 offscreen-unavailable（不访问 globalThis.chrome）', async () => {
    const error = await ensureOffscreenDocument(null).catch((e) => e);
    expect(error).toBeInstanceOf(FileServiceError);
    expect((error as FileServiceError).code).toBe('offscreen-unavailable');
    expect((error as FileServiceError).userMessage).toContain('offscreen');
  });

  it('已存在文档时不重复创建', async () => {
    const hasDocument = vi.fn(async () => true);
    const createDocument = vi.fn(async () => {});
    await ensureOffscreenDocument({
      hasDocument,
      createDocument,
    } as unknown as Parameters<typeof ensureOffscreenDocument>[0]);
    expect(hasDocument).toHaveBeenCalledTimes(1);
    expect(createDocument).not.toHaveBeenCalled();
  });
});

describe('sendFileRequest 错误码透传', () => {
  const request = { op: 'list', path: '', depth: 1 } as const;
  const ensure = async () => {};

  it('offscreen 明确返回 not-found 时立即上抛，不重试、不包装', async () => {
    const send = vi.fn(async () => ({
      ok: false,
      error: { code: 'not-found', message: '读取笔记目录失败：.history 不存在' },
    }));

    const error = await sendFileRequest(request, { ensure, send }).catch((e) => e);

    expect(error).toBeInstanceOf(FileServiceError);
    expect((error as FileServiceError).code).toBe('not-found');
    expect((error as FileServiceError).message).toContain('.history');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('传输层没有响应时才重试，拿到响应后正常返回', async () => {
    let calls = 0;
    const send = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? undefined : { ok: true, data: [] };
    });

    await expect(sendFileRequest(request, { ensure, send })).resolves.toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
