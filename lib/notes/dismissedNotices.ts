/**
 * 笔记页「提示横幅」的已关闭集合：跨会话持久化在 chrome.storage.local。
 *
 * 键由「问题身份」组成（如 `scan-error:<消息>`），只有问题再次被识别且身份变化时
 * 才重新出现；单纯的操作反馈（保存成功/失败等）不写这里，关闭后不再重复。
 * 上限 300 条，按最近关闭顺序保留。
 */
import { browser } from 'wxt/browser';

const STORAGE_KEY = 'dismissedNoteNotices';
const MAX_KEYS = 300;

export async function loadDismissedNotices(): Promise<Set<string>> {
  const result = await browser.storage.local.get(STORAGE_KEY);
  const raw = result[STORAGE_KEY];
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((key): key is string => typeof key === 'string'));
}

/** 串行化写入：连续关闭多条提示时不能互相覆盖 */
let queue: Promise<Set<string>> | null = null;

async function persist(next: Set<string>): Promise<Set<string>> {
  const list = [...next].slice(-MAX_KEYS);
  await browser.storage.local.set({ [STORAGE_KEY]: list });
  return new Set(list);
}

export function addDismissedNotice(key: string): Promise<Set<string>> {
  queue = (queue ?? loadDismissedNotices()).then(async (current) => {
    const next = new Set(current);
    next.delete(key);
    next.add(key);
    return persist(next);
  });
  // 写失败不阻断界面：本地仍隐藏，下次写成功时补上
  queue = queue.catch(async () => persist(await loadDismissedNotices()));
  return queue;
}

/** 问题已解决时清掉关闭记录，让同一问题再次出现时还能提示 */
export function removeDismissedNotice(key: string): Promise<Set<string>> {
  queue = (queue ?? loadDismissedNotices()).then(async (current) => {
    if (!current.has(key)) return current;
    const next = new Set(current);
    next.delete(key);
    return persist(next);
  });
  queue = queue.catch(async () => persist(await loadDismissedNotices()));
  return queue;
}

export async function clearDismissedNotices(): Promise<void> {
  queue = null;
  await browser.storage.local.remove(STORAGE_KEY);
}
