// 已关闭提示的跨会话持久化：chrome.storage.local、去重、上限与并发写串行
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('wxt/browser', async () => (await import('./mockBrowser')).createBrowserMock());

const { addDismissedIssues, clearDismissedIssues, loadDismissedIssues } = await import(
  '../lib/notes/dismissedIssues'
);

beforeEach(async () => {
  await clearDismissedIssues();
});

describe('dismissedIssues 持久化', () => {
  it('写入后能读回；重复关闭只保留一条', async () => {
    await addDismissedIssues(['a|1', 'b|2']);
    await addDismissedIssues(['a|1']);

    const keys = await loadDismissedIssues();
    expect([...keys]).toEqual(['b|2', 'a|1']);
  });

  it('并发关闭不丢条目（写入串行）', async () => {
    await Promise.all([
      addDismissedIssues(['a']),
      addDismissedIssues(['b']),
      addDismissedIssues(['c']),
    ]);
    expect([...(await loadDismissedIssues())].sort()).toEqual(['a', 'b', 'c']);
  });

  it('超过 300 条时只保留最近关闭的', async () => {
    await addDismissedIssues(Array.from({ length: 305 }, (_, i) => `k${i}`));
    const keys = await loadDismissedIssues();
    expect(keys.size).toBe(300);
    expect(keys.has('k4')).toBe(false);
    expect(keys.has('k304')).toBe(true);
  });

  it('清空后读回空集合', async () => {
    await addDismissedIssues(['a']);
    await clearDismissedIssues();
    expect((await loadDismissedIssues()).size).toBe(0);
  });
});
