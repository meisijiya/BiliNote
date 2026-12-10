// 已关闭提示（按问题身份）的跨会话持久化：chrome.storage.local、去重、上限与并发写串行
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('wxt/browser', async () => (await import('./mockBrowser')).createBrowserMock());

import {
  addDismissedNotice,
  clearDismissedNotices,
  loadDismissedNotices,
  removeDismissedNotice,
} from '../lib/notes/dismissedNotices';

beforeEach(async () => {
  await clearDismissedNotices();
});

describe('dismissedNotices 持久化', () => {
  it('写入后能读回；重复关闭只保留一条', async () => {
    await addDismissedNotice('scan-error:权限失效');
    await addDismissedNotice('scan-error:权限失效');

    const keys = await loadDismissedNotices();
    expect([...keys]).toEqual(['scan-error:权限失效']);
  });

  it('并发关闭不丢条目（写入串行）', async () => {
    await Promise.all([
      addDismissedNotice('a'),
      addDismissedNotice('b'),
      addDismissedNotice('c'),
    ]);
    expect([...(await loadDismissedNotices())].sort()).toEqual(['a', 'b', 'c']);
  });

  it('超过 300 条时只保留最近关闭的', async () => {
    for (let i = 0; i < 305; i += 1) await addDismissedNotice(`k${i}`);
    const keys = await loadDismissedNotices();
    expect(keys.size).toBe(300);
    expect(keys.has('k4')).toBe(false);
    expect(keys.has('k304')).toBe(true);
  });

  it('清空后读回空集合', async () => {
    await addDismissedNotice('a');
    await clearDismissedNotices();
    expect((await loadDismissedNotices()).size).toBe(0);
  });

  it('问题解决后可单独移除记录，再次出现仍能提示', async () => {
    await addDismissedNotice('rebind:dexie-preview');
    await addDismissedNotice('scan-error:x');

    await removeDismissedNotice('rebind:dexie-preview');

    const keys = await loadDismissedNotices();
    expect(keys.has('rebind:dexie-preview')).toBe(false);
    expect(keys.has('scan-error:x')).toBe(true);
  });
});
