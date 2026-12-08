// 自动同步防抖：同一 noteKey 的连续变更 15s 内合并一次；不同笔记互不影响
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_SYNC_DEBOUNCE_MS,
  createAutoSyncScheduler,
} from '../lib/notes/autoSync';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createAutoSyncScheduler', () => {
  it('默认 15s；同一 noteKey 在窗口内重复排期只执行一次（以后一次为准）', async () => {
    const runs: string[] = [];
    const scheduler = createAutoSyncScheduler({
      run: async (noteKey) => {
        runs.push(noteKey);
      },
    });

    scheduler.schedule('BV1-1-standard');
    await vi.advanceTimersByTimeAsync(10_000);
    scheduler.schedule('BV1-1-standard');
    expect(scheduler.pending()).toEqual(['BV1-1-standard']);

    await vi.advanceTimersByTimeAsync(AUTO_SYNC_DEBOUNCE_MS - 1);
    expect(runs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toEqual(['BV1-1-standard']);
    expect(scheduler.pending()).toEqual([]);
  });

  it('不同 noteKey 各自按窗口执行', async () => {
    const runs: string[] = [];
    const scheduler = createAutoSyncScheduler({
      run: async (noteKey) => {
        runs.push(noteKey);
      },
    });

    scheduler.schedule('a');
    scheduler.schedule('b');
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_DEBOUNCE_MS);
    expect(runs.sort()).toEqual(['a', 'b']);
  });

  it('cancel / cancelAll 阻止待执行同步', async () => {
    const runs: string[] = [];
    const scheduler = createAutoSyncScheduler({
      run: async (noteKey) => {
        runs.push(noteKey);
      },
    });

    scheduler.schedule('a');
    scheduler.schedule('b');
    scheduler.cancel('a');
    expect(scheduler.pending()).toEqual(['b']);
    scheduler.cancelAll();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_DEBOUNCE_MS);
    expect(runs).toEqual([]);
  });

  it('单次执行失败被隔离，后续 noteKey 仍会执行', async () => {
    const errors: string[] = [];
    const runs: string[] = [];
    const scheduler = createAutoSyncScheduler({
      run: async (noteKey) => {
        runs.push(noteKey);
        if (noteKey === 'bad') throw new Error('同步失败');
      },
      onError: (error, noteKey) => {
        errors.push(`${noteKey}:${(error as Error).message}`);
      },
    });

    scheduler.schedule('bad');
    scheduler.schedule('good');
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_DEBOUNCE_MS);
    expect(runs.sort()).toEqual(['bad', 'good']);
    expect(errors).toEqual(['bad:同步失败']);
  });
});
