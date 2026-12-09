/**
 * 外部文件变化提示的「已关闭」集合：跨会话持久化在 chrome.storage.local。
 *
 * 键由 `noteKey + 状态 + 路径 + 外部内容 hash` 组成（见 externalIssueKey），
 * 所以外部内容再次变化会重新出现；这里只负责记住用户主动关掉的那些。
 * 上限 300 条，按最近关闭顺序保留。
 */
import { browser } from 'wxt/browser';

const STORAGE_KEY = 'dismissedExternalIssues';
const MAX_KEYS = 300;

export async function loadDismissedIssues(): Promise<Set<string>> {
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

export function addDismissedIssues(keys: readonly string[]): Promise<Set<string>> {
  queue = (queue ?? loadDismissedIssues()).then(async (current) => {
    const next = new Set(current);
    for (const key of keys) {
      next.delete(key);
      next.add(key);
    }
    return persist(next);
  });
  // 写失败不阻断界面：调用方仍然可以本地隐藏，下次写成功时会补上
  queue = queue.catch(async () => persist(await loadDismissedIssues()));
  return queue;
}

export async function clearDismissedIssues(): Promise<void> {
  queue = null;
  await browser.storage.local.remove(STORAGE_KEY);
}
