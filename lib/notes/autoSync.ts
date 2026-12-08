/**
 * 笔记自动同步的按 noteKey 防抖队列（聊天追加 → 15s 合并同步一次）。
 *
 * 防抖只在内存里：Service Worker 被杀后计时器随之消失，重启不会重放任何同步；
 * 启动恢复只把遗留 `syncing` 归位 `pending`，绝不重新入队。
 * 是否启用（prefs.autoSyncNotion / 连接配置）由调用方在排期与触发时各自判断；
 * 本模块只负责「同一 noteKey 的连续变更合并为一次延迟执行」。
 */

/** 聊天追加触发的自动同步延迟（README：15 秒防抖合并同步） */
export const AUTO_SYNC_DEBOUNCE_MS = 15_000;

export interface AutoSyncSchedulerOptions {
  /** 延迟毫秒数（测试可缩短） */
  delayMs?: number;
  /** 真正执行一次同步；失败被隔离，不阻断其他 noteKey */
  run: (noteKey: string) => Promise<void>;
  /** 执行失败回调（默认吞掉：自动同步失败不弹窗，状态留在映射行） */
  onError?: (error: unknown, noteKey: string) => void;
}

export interface AutoSyncScheduler {
  /** 排期一次同步；同一 noteKey 在延迟窗口内重复调用会重置计时器 */
  schedule(noteKey: string): void;
  /** 取消某个 noteKey 的待执行同步 */
  cancel(noteKey: string): void;
  /** 取消全部待执行同步（测试清理 / 清空数据） */
  cancelAll(): void;
  /** 当前等待触发的 noteKey（测试与诊断用） */
  pending(): string[];
}

/** 计时器句柄（浏览器是 number，测试环境可能是 Node 计时器对象） */
type TimerHandle = ReturnType<typeof setTimeout>;

export function createAutoSyncScheduler(
  options: AutoSyncSchedulerOptions,
): AutoSyncScheduler {
  const delayMs = options.delayMs ?? AUTO_SYNC_DEBOUNCE_MS;
  const timers = new Map<string, TimerHandle>();

  return {
    schedule(noteKey: string): void {
      clearTimeout(timers.get(noteKey));
      const timer = setTimeout(() => {
        timers.delete(noteKey);
        void Promise.resolve(options.run(noteKey)).catch((error) => {
          options.onError?.(error, noteKey);
        });
      }, delayMs);
      timers.set(noteKey, timer);
    },

    cancel(noteKey: string): void {
      clearTimeout(timers.get(noteKey));
      timers.delete(noteKey);
    },

    cancelAll(): void {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },

    pending(): string[] {
      return [...timers.keys()];
    },
  };
}
