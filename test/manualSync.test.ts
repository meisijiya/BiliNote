// 手动同步前置检查：先 flush 草稿，未落盘 / 冲突 / 不可写一律中止 push
import { describe, expect, it, vi } from 'vitest';
import { prepareManualSync } from '../lib/notes/manualSync';

describe('手动同步前 flush 草稿', () => {
  it('草稿已落盘 → 允许推送该 noteKey', async () => {
    const flushDraft = vi.fn(async () => true);
    const result = await prepareManualSync({
      noteKey: 'BV1x-2-standard',
      canWrite: true,
      flushDraft,
    });
    expect(result).toEqual({ ok: true, noteKey: 'BV1x-2-standard' });
    expect(flushDraft).toHaveBeenCalledTimes(1);
  });

  it('flush 返回 false（写入失败 / 未解决冲突）→ 中止，不推送', async () => {
    const result = await prepareManualSync({
      noteKey: 'BV1x-2-standard',
      canWrite: true,
      flushDraft: async () => false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/未能落盘/);
  });

  it('flush 抛错 → 中止并带上错误原因', async () => {
    const result = await prepareManualSync({
      noteKey: 'BV1x-2-standard',
      canWrite: true,
      flushDraft: async () => {
        throw new Error('目录权限失效');
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('目录权限失效');
  });

  it('未绑定可写目录 → 不调用 flush 直接中止', async () => {
    const flushDraft = vi.fn(async () => true);
    const result = await prepareManualSync({
      noteKey: 'BV1x-2-standard',
      canWrite: false,
      flushDraft,
    });
    expect(result.ok).toBe(false);
    expect(flushDraft).not.toHaveBeenCalled();
  });

  it('没有打开的笔记 → 中止', async () => {
    const result = await prepareManualSync({
      noteKey: null,
      canWrite: true,
      flushDraft: async () => true,
    });
    expect(result.ok).toBe(false);
  });
});
