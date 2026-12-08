// offscreen 客户端：API 不再从 globalThis.chrome 直读，缺失/不支持时稳定报 offscreen-unavailable
import { describe, expect, it, vi } from 'vitest';
import { ensureOffscreenDocument } from '../lib/notes/fileClient';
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
