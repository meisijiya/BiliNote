// Background 端口协议集成测试（C1/C2 契约，P1.2 / P1.3 / P1.6 / P1.8，pageUrl，启动 rehydrate）。
// 策略：wxt/browser + 外部 IO（bilibili/llm/summarize/connectors）打 mock，
// IndexedDB 用 fake-indexeddb 跑真实 db/chat/storage，从端口事件断言端到端行为。
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------- 可控开关（vi.hoisted：供 mock 工厂闭包引用） ----------

const control = vi.hoisted(() => ({
  videoInfo: null as null | Record<string, unknown>,
  subtitle: null as null | Record<string, unknown>,
  danmaku: { samples: [] as unknown[] },
  page: { bvid: 'BV1x', p: 1 },
  playbackTime: 42,
  chatRounds: [] as { deltas: string[]; outcome: Record<string, unknown> }[],
  chatCalls: [] as Record<string, unknown>[],
  summarizeImpl: null as null | ((params: Record<string, unknown>) => Promise<unknown>),
  summarizeCalls: [] as Record<string, unknown>[],
  audioTrack: null as null | Record<string, unknown>,
  audioDownload: null as null | { bytes: ArrayBuffer; sizeMB: number },
  getAudioTrackCalls: 0,
  downloadAudioCalls: 0,
  transcribeImpl: null as null | ((params: Record<string, unknown>) => Promise<Record<string, unknown>>),
  transcribeCalls: [] as Record<string, unknown>[],
  saveSummaryImpl: null as null | ((row: Record<string, unknown>) => Promise<void>),
  activeConnectorProfile: null as null | Record<string, unknown>,
  /** 测试注入的聊天笔记 store（fixture 在 beforeEach 设置） */
  getNoteStore: null as null | (() => unknown),
  /** 文件服务故障注入：needs-permission = 权限失效；io = 每次保存都失败 */
  fileMode: 'granted' as 'granted' | 'needs-permission' | 'io',
  /** 第 N 次 saveNoteFile 抛一次 CAS 冲突（0 = 不注入） */
  conflictAtSaveCall: 0,
  saveNoteFileCalls: 0,
  sentMessages: [] as Record<string, unknown>[],
  syncNoteToTarget: null as null | ((noteKey: string) => Promise<Record<string, unknown>>),
  syncCalls: [] as string[],
}));

const bg = vi.hoisted(() => {
  function makeArea() {
    const data: Record<string, unknown> = {};
    return {
      async get(key?: string | string[] | null) {
        if (key == null) return { ...data };
        const keys = Array.isArray(key) ? key : [key];
        const out: Record<string, unknown> = {};
        for (const k of keys) if (k in data) out[k] = data[k];
        return out;
      },
      async set(items: Record<string, unknown>) {
        Object.assign(data, items);
      },
      async remove(key: string | string[]) {
        for (const k of Array.isArray(key) ? key : [key]) delete data[k];
      },
      async clear() {
        for (const k of Object.keys(data)) delete data[k];
      },
    };
  }
  const connectListeners: ((port: unknown) => void)[] = [];
  const messageListeners: ((msg: unknown, sender: unknown, sendResponse: unknown) => unknown)[] =
    [];
  const browser = {
    storage: { local: makeArea(), sync: makeArea() },
    runtime: {
      onConnect: { addListener: (fn: (port: unknown) => void) => connectListeners.push(fn) },
      onMessage: {
        addListener: (
          fn: (msg: unknown, sender: unknown, sendResponse: unknown) => unknown,
        ) => messageListeners.push(fn),
      },
      getPlatformInfo: async () => ({}),
      sendMessage: async (message: Record<string, unknown>) => {
        control.sentMessages.push(message);
      },
    },
    tabs: {
      query: async () => [{ id: 1 }],
      get: async () => ({ id: 1, url: 'https://www.bilibili.com/video/BV1x' }),
      sendMessage: async (_tabId: number, msg: { type?: string }) => {
        if (msg?.type === 'queryContext') return { bvid: control.page.bvid, p: control.page.p };
        if (msg?.type === 'getPlaybackTime') return control.playbackTime;
        return null;
      },
    },
    scripting: { executeScript: async () => [] },
    sidePanel: { setPanelBehavior: async () => undefined },
  };
  return { connectListeners, messageListeners, browser };
});

vi.mock('wxt/browser', () => ({ browser: bg.browser }));
vi.mock('wxt/utils/define-background', () => ({
  defineBackground: (fn: unknown) => fn,
}));

vi.mock('../lib/bilibili', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/bilibili')>();
  return {
    ...orig,
    getVideoInfo: async () => control.videoInfo,
    getSubtitleCues: async () => control.subtitle,
    getDanmakuSample: async () => control.danmaku,
    getAudioTrack: async () => {
      control.getAudioTrackCalls++;
      return control.audioTrack;
    },
    downloadAudio: async () => {
      control.downloadAudioCalls++;
      return control.audioDownload;
    },
  };
});

vi.mock('../lib/transcribe', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/transcribe')>();
  return {
    ...orig,
    transcribeAudio: (params: Record<string, unknown>) => {
      control.transcribeCalls.push(params);
      return control.transcribeImpl!(params);
    },
  };
});

vi.mock('../lib/llm', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/llm')>();
  return {
    ...orig,
    chatStream: (params: Record<string, unknown>) => {
      control.chatCalls.push(params);
      const round = control.chatRounds.shift() ?? {
        deltas: [] as string[],
        outcome: { finishReason: 'stop', toolCalls: [], truncatedByLength: false, filtered: false },
      };
      return (async function* () {
        for (const d of round.deltas) yield d;
        return round.outcome;
      })();
    },
  };
});

vi.mock('../lib/summarize', () => ({
  summarize: (params: Record<string, unknown>) => {
    control.summarizeCalls.push(params);
    return control.summarizeImpl!(params);
  },
  isNoteStyle: (v: unknown) =>
    v === 'standard' || v === 'brief' || v === 'exam' || v === 'philosophy',
  chunkSignature: () => 'sig',
}));

vi.mock('../lib/notes/backgroundStore', () => ({
  getBackgroundNoteStore: () => control.getNoteStore!(),
}));

vi.mock('../lib/connectors', () => ({
  buildConnector: () => {
    throw new Error('测试不应构建连接器');
  },
  getActiveConnectorProfile: async () => control.activeConnectorProfile,
  getTargetSyncRow: async () => null,
  listConnectorProfiles: async () => [],
  getActiveConnectorProfileId: async () => null,
  syncNoteToTarget: async (noteKey: string) => {
    control.syncCalls.push(noteKey);
    return control.syncNoteToTarget!(noteKey);
  },
}));

vi.mock('../lib/storage', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/storage')>();
  return {
    ...orig,
    saveSummary: (row: Parameters<typeof orig.saveSummary>[0]) =>
      control.saveSummaryImpl
        ? control.saveSummaryImpl(row as Record<string, unknown>)
        : orig.saveSummary(row),
  };
});

// ---------- 被测入口与真实数据层 ----------

import backgroundMain, { autoSyncScheduler } from '../entrypoints/background';
import {
  addProfile,
  db,
  getCachedSummary,
  getNotionMapping,
  saveSttConfig,
  setPrefs,
} from '../lib/storage';
import { getSessionByVideo, getTopic, listTurnsByTopic } from '../lib/chat';
import {
  FileConflictError,
  FileServiceError,
  createFileService,
  type FileService,
} from '../lib/notes/fileService';
import { createFileNoteStore } from '../lib/notes/fileNoteStore';
import { parseNoteFile, readNoteMeta } from '../lib/notes/frontmatter';
import { listPendingNoteWrites } from '../lib/notes/pendingWrites';
import type { NoteStore } from '../lib/notes/types';
import { ANALYZE_PORT, CHAT_PORT } from '../lib/messages';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

// ---------- 聊天笔记文件（fake FSA + 真实文件服务/NoteStore） ----------

let noteDir: FakeDirectoryHandle;
let testNoteStore: NoteStore;

function buildNoteStore(): void {
  noteDir = fakeDirectoryHandle();
  const base = createFileService({
    getDirectory: async () => {
      if (control.fileMode === 'needs-permission') {
        throw new FileServiceError('needs-permission', '「我的笔记」的读写权限已失效');
      }
      return noteDir;
    },
  });
  const files: FileService = {
    ...base,
    saveNoteFile(path, input) {
      control.saveNoteFileCalls += 1;
      if (control.conflictAtSaveCall === control.saveNoteFileCalls) {
        throw new FileConflictError('并发写入冲突');
      }
      if (control.fileMode === 'io') {
        throw new FileServiceError('io', '磁盘错误');
      }
      return base.saveNoteFile(path, input);
    },
  };
  testNoteStore = createFileNoteStore({ files, index: db.noteIndex });
  control.getNoteStore = () => testNoteStore;
}

async function noteFileContent(noteKey: string): Promise<string> {
  const row = await db.noteIndex.get(noteKey);
  if (!row) throw new Error(`索引里没有笔记：${noteKey}`);
  let dir = noteDir;
  for (const segment of row.path.slice(0, -1)) {
    const child = dir.children.get(segment);
    if (!child) throw new Error(`目录缺失：${segment}`);
    dir = child;
  }
  const file = dir.files.get(row.path[row.path.length - 1]!);
  if (!file) throw new Error(`文件缺失：${row.path.join('/')}`);
  return file.content;
}

async function noteFileRev(noteKey: string): Promise<number> {
  const doc = parseNoteFile(await noteFileContent(noteKey));
  return readNoteMeta(doc!)!.rev;
}

// ---------- 测试工具 ----------

const OK_OUTCOME = {
  finishReason: 'stop',
  toolCalls: [] as unknown[],
  truncatedByLength: false,
  filtered: false,
};

const KIMI_TOOLS = [{ type: 'builtin_function', function: { name: '$web_search' } }];

function videoInfoFor(
  bvid: string,
  pages: { cid: number; page: number; part: string; duration: number }[],
) {
  return {
    bvid,
    aid: 1,
    title: '操作系统课程',
    cover: '',
    owner: 'up主',
    ownerMid: 1,
    duration: 600,
    pages,
  } as unknown as Record<string, unknown>;
}

function subtitleResult() {
  return {
    track: { id: 1, lan: 'zh', lanDoc: '中文', subtitleUrl: '', isAi: false },
    tracksCount: 1,
    cues: [{ start: 0, end: 5, text: '字幕内容' }],
  } as unknown as Record<string, unknown>;
}

const ANALYSIS = {
  outline: [{ title: '导论', time: 0 }],
  sections: [],
  keyPoints: [],
  extensions: [],
  caveats: [],
};

function defaultSummarizeImpl() {
  return async (params: Record<string, unknown>) => {
    const onProgress = params.onProgress as ((e: Record<string, unknown>) => void) | undefined;
    onProgress?.({ type: 'chunk-start', index: 0, total: 1 });
    onProgress?.({ type: 'done', result: ANALYSIS });
    return ANALYSIS;
  };
}

class FakePort {
  readonly events: Record<string, unknown>[] = [];
  private msgLs: ((m: unknown) => void)[] = [];
  private discLs: (() => void)[] = [];
  readonly onMessage = { addListener: (fn: (m: unknown) => void) => this.msgLs.push(fn) };
  readonly onDisconnect = { addListener: (fn: () => void) => this.discLs.push(fn) };
  constructor(readonly name: string) {}
  postMessage(e: Record<string, unknown>) {
    this.events.push(e);
  }
  send(m: unknown) {
    for (const fn of this.msgLs) fn(m);
  }
  disconnect() {
    for (const fn of this.discLs) fn();
  }
}

const livePorts: FakePort[] = [];

function startBg() {
  (backgroundMain as unknown as () => void)();
}

function connectPort(name: string): FakePort {
  const port = new FakePort(name);
  livePorts.push(port);
  for (const fn of bg.connectListeners) fn(port);
  return port;
}

async function waitForEvent(port: FakePort, type: string): Promise<void> {
  await vi.waitFor(
    () => {
      if (!port.events.some((e) => e.type === type)) {
        throw new Error(`等待事件 ${type}，当前：${port.events.map((e) => e.type).join(',')}`);
      }
    },
    { timeout: 4000, interval: 10 },
  );
}

/** 直接调用 background 的 onMessage 监听器（模拟面板/选项页 sendMessage） */
function sendMessage(msg: unknown): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    for (const fn of bg.messageListeners) {
      fn(msg, {}, (resp: unknown) => resolve(resp as Record<string, unknown>));
    }
  });
}

function ask(
  port: FakePort,
  patch: Partial<{
    topicId: string;
    question: string;
    clientRequestId: string;
    toolMode: 'course' | 'auto' | 'force';
  }> = {},
) {
  port.send({
    type: 'ask',
    question: '什么是进程？',
    clientRequestId: `req-${crypto.randomUUID()}`,
    toolMode: 'course',
    ...patch,
  });
}

async function seedProfile(baseURL = 'https://api.moonshot.cn/v1') {
  const p = await addProfile({
    name: 'Kimi',
    baseURL,
    apiKey: 'sk-test',
    defaultModel: 'kimi-k2',
  });
  await setPrefs({ activeProfileId: p.id });
  return p;
}

beforeEach(async () => {
  await Promise.all([
    db.videos.clear(),
    db.subtitles.clear(),
    db.summaries.clear(),
    db.notes.clear(),
    db.notionMappings.clear(),
    db.chatSessions.clear(),
    db.chatTopics.clear(),
    db.chatTurns.clear(),
    db.connectorSync.clear(),
    db.noteIndex.clear(),
    db.pendingNoteWrites.clear(),
  ]);
  await bg.browser.storage.local.clear();
  await bg.browser.storage.sync.clear();
  bg.connectListeners.length = 0;
  bg.messageListeners.length = 0;
  control.chatRounds = [];
  control.chatCalls = [];
  control.syncCalls = [];
  control.summarizeCalls = [];
  control.transcribeCalls = [];
  control.getAudioTrackCalls = 0;
  control.downloadAudioCalls = 0;
  control.audioTrack = null;
  control.audioDownload = null;
  control.transcribeImpl = null;
  control.saveSummaryImpl = null;
  control.activeConnectorProfile = null;
  control.syncNoteToTarget = null;
  control.playbackTime = 42;
  control.danmaku = { samples: [] };
  control.summarizeImpl = defaultSummarizeImpl();
  control.fileMode = 'granted';
  control.conflictAtSaveCall = 0;
  control.saveNoteFileCalls = 0;
  control.sentMessages = [];
  autoSyncScheduler.cancelAll();
  buildNoteStore();
});

afterEach(() => {
  for (const p of livePorts.splice(0)) {
    // 先取消再断开：任务注册表与并发槽位是模块级状态，跨用例必须清干净
    p.send({ type: 'cancel' });
    p.disconnect();
  }
});

// ---------- 分析端口（C1 / P1.8 / C5） ----------

describe('ANALYZE_PORT 身份绑定与先存后报', () => {
  beforeEach(async () => {
    control.videoInfo = videoInfoFor('BV1ana', [
      { cid: 11, page: 1, part: '导论', duration: 300 },
      { cid: 22, page: 2, part: '进程管理', duration: 300 },
    ]);
    control.subtitle = subtitleResult();
    await seedProfile();
    startBg();
  });

  it('C1+P1.8+C5：done 携带 {bvid,cid,p}；saveSummary 先于 done；缓存键含 baseURL；管线 done 不透传', async () => {
    const port = connectPort(ANALYZE_PORT);
    // saveSummary 被调时不得已有 done 事件（先持久化再报完成）
    control.saveSummaryImpl = async (row) => {
      expect(port.events.some((e) => e.type === 'done')).toBe(false);
      await db.summaries.put(row as never);
    };
    port.send({ type: 'analyze', bvid: 'BV1ana', p: 2 });
    await waitForEvent(port, 'done');

    const dones = port.events.filter((e) => e.type === 'done');
    expect(dones).toHaveLength(1); // summarize 内部的 done 被抑制，只有落缓存后这一个
    expect(dones[0]).toMatchObject({ bvid: 'BV1ana', cid: 22, p: 2 });
    // 进度事件也带身份
    const progress = port.events.find((e) => e.type === 'chunk-start');
    expect(progress).toMatchObject({ bvid: 'BV1ana', cid: 22, p: 2 });
    // C5：缓存键 = name/model@baseURL
    const cached = await getCachedSummary(
      'BV1ana',
      22,
      'Kimi/kimi-k2@https://api.moonshot.cn/v1',
    );
    expect(cached?.result).toEqual(ANALYSIS);
  });

  it('C1：done-cached / no-subtitle / error 均携带身份', async () => {
    // done-cached
    await db.summaries.add({
      bvid: 'BV1ana',
      cid: 22,
      modelId: 'Kimi/kimi-k2@https://api.moonshot.cn/v1',
      style: 'standard',
      result: ANALYSIS,
      createdAt: 1,
    });
    const p1 = connectPort(ANALYZE_PORT);
    p1.send({ type: 'analyze', bvid: 'BV1ana', p: 2 });
    await waitForEvent(p1, 'done-cached');
    expect(p1.events[0]).toMatchObject({ type: 'done-cached', bvid: 'BV1ana', cid: 22, p: 2 });

    // no-subtitle
    control.subtitle = null;
    const p2 = connectPort(ANALYZE_PORT);
    p2.send({ type: 'analyze', bvid: 'BV1ana', p: 1, force: true });
    await waitForEvent(p2, 'no-subtitle');
    expect(p2.events[0]).toMatchObject({ type: 'no-subtitle', bvid: 'BV1ana', cid: 11, p: 1 });

    // error（未配置模型：视频信息已先解析，身份完整）
    await bg.browser.storage.local.clear();
    const p3 = connectPort(ANALYZE_PORT);
    p3.send({ type: 'analyze', bvid: 'BV1ana', p: 2 });
    await waitForEvent(p3, 'error');
    expect(p3.events[0]).toMatchObject({ type: 'error', bvid: 'BV1ana', cid: 22, p: 2 });
    expect(String(p3.events[0].message)).toContain('尚未配置模型');
  });

  it('P1.8：缓存写入失败 → 报 error（缓存写入失败）而非 done', async () => {
    control.saveSummaryImpl = async () => {
      throw new Error('磁盘满了');
    };
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'analyze', bvid: 'BV1ana', p: 1 });
    await waitForEvent(port, 'error');
    expect(port.events.some((e) => e.type === 'done')).toBe(false);
    const err = port.events.find((e) => e.type === 'error');
    expect(err).toMatchObject({ bvid: 'BV1ana', cid: 11, p: 1 });
    expect(String(err?.message)).toContain('缓存写入失败');
  });
});

// ---------- 分析任务注册表：关面板不中止 / attach 接管 / attach-miss ----------

describe('ANALYZE_PORT 任务所有权与接管', () => {
  beforeEach(async () => {
    control.videoInfo = videoInfoFor('BV1job', [
      { cid: 77, page: 1, part: '正片', duration: 300 },
    ]);
    control.subtitle = subtitleResult();
    await seedProfile();
    startBg();
  });

  /** 可控的 summarize：先发一条进度，然后挂起直到测试放行 */
  function gatedSummarize() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    control.summarizeImpl = async (params) => {
      const onProgress = params.onProgress as ((e: Record<string, unknown>) => void) | undefined;
      onProgress?.({ type: 'chunk-start', index: 0, total: 2 });
      await gate;
      return ANALYSIS;
    };
    return () => release();
  }

  it('端口断开不中止任务：新端口 attach 收到进度回放，任务跑完仍推 done', async () => {
    const release = gatedSummarize();
    const p1 = connectPort(ANALYZE_PORT);
    p1.send({ type: 'analyze', bvid: 'BV1job', p: 1 });
    await waitForEvent(p1, 'chunk-start');

    // 关面板
    p1.disconnect();

    // 重开面板：先查有任务，再 attach
    const resp = (await new Promise((resolve) => {
      for (const fn of bg.messageListeners) {
        fn({ type: 'getAnalysisJob', bvid: 'BV1job', p: 1 }, {}, resolve);
      }
    })) as { ok: boolean; data: unknown };
    expect(resp.ok).toBe(true);
    expect(resp.data).not.toBeNull();

    const p2 = connectPort(ANALYZE_PORT);
    p2.send({ type: 'attach', bvid: 'BV1job', p: 1 });
    await vi.waitFor(() => {
      if (!p2.events.some((e) => e.type === 'chunk-start')) {
        throw new Error('attach 未回放最近进度');
      }
    });

    release();
    await waitForEvent(p2, 'done');
    expect(p2.events.find((e) => e.type === 'done')).toMatchObject({ bvid: 'BV1job', cid: 77 });
  });

  it('attach 未命中（无任务）→ 明确回 attach-miss，不静默', async () => {
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'attach', bvid: 'BV1job', p: 1 });
    await waitForEvent(port, 'attach-miss');
    expect(port.events.find((e) => e.type === 'attach-miss')).toMatchObject({
      bvid: 'BV1job',
      p: 1,
    });
  });

  it('attach 在任务结束后到达 → attach-miss（竞态兜底）', async () => {
    const p1 = connectPort(ANALYZE_PORT);
    p1.send({ type: 'analyze', bvid: 'BV1job', p: 1 });
    await waitForEvent(p1, 'done');
    const p2 = connectPort(ANALYZE_PORT);
    p2.send({ type: 'attach', bvid: 'BV1job', p: 1 });
    await waitForEvent(p2, 'attach-miss');
  });

  it('并发上限：第 3 个任务排队，前一个结束后自动开跑', async () => {
    control.videoInfo = videoInfoFor('BV1queue', [
      { cid: 71, page: 1, part: 'P1', duration: 300 },
      { cid: 72, page: 2, part: 'P2', duration: 300 },
      { cid: 73, page: 3, part: 'P3', duration: 300 },
    ]);
    const gates: (() => void)[] = [];
    control.summarizeImpl = async (params) => {
      const onProgress = params.onProgress as ((e: Record<string, unknown>) => void) | undefined;
      onProgress?.({ type: 'chunk-start', index: 0, total: 1 });
      await new Promise<void>((r) => gates.push(r));
      return ANALYSIS;
    };

    const p1 = connectPort(ANALYZE_PORT);
    const p2 = connectPort(ANALYZE_PORT);
    const p3 = connectPort(ANALYZE_PORT);
    p1.send({ type: 'analyze', bvid: 'BV1queue', p: 1 });
    p2.send({ type: 'analyze', bvid: 'BV1queue', p: 2 });
    await waitForEvent(p1, 'chunk-start');
    await waitForEvent(p2, 'chunk-start');

    // 第 3 个：并发已满 → 排队
    p3.send({ type: 'analyze', bvid: 'BV1queue', p: 3 });
    await waitForEvent(p3, 'queued');
    expect(p3.events.find((e) => e.type === 'queued')).toMatchObject({ position: 1 });

    // 放行第一个 → 队列推进，第 3 个开跑
    gates.shift()?.();
    await waitForEvent(p3, 'chunk-start');
    gates.shift()?.();
    gates.shift()?.();
    await waitForEvent(p3, 'done');
  });

  it('排队中的任务可取消：不占用槽位，后续任务照常推进', async () => {
    control.videoInfo = videoInfoFor('BV1queue', [
      { cid: 71, page: 1, part: 'P1', duration: 300 },
      { cid: 72, page: 2, part: 'P2', duration: 300 },
      { cid: 73, page: 3, part: 'P3', duration: 300 },
    ]);
    const gates: (() => void)[] = [];
    control.summarizeImpl = async (params) => {
      const onProgress = params.onProgress as ((e: Record<string, unknown>) => void) | undefined;
      onProgress?.({ type: 'chunk-start', index: 0, total: 1 });
      await new Promise<void>((r) => gates.push(r));
      return ANALYSIS;
    };
    const p1 = connectPort(ANALYZE_PORT);
    const p2 = connectPort(ANALYZE_PORT);
    const p3 = connectPort(ANALYZE_PORT);
    p1.send({ type: 'analyze', bvid: 'BV1queue', p: 1 });
    p2.send({ type: 'analyze', bvid: 'BV1queue', p: 2 });
    await waitForEvent(p1, 'chunk-start');
    await waitForEvent(p2, 'chunk-start');
    p3.send({ type: 'analyze', bvid: 'BV1queue', p: 3 });
    await waitForEvent(p3, 'queued');
    p3.send({ type: 'cancel' });
    await waitForEvent(p3, 'error');

    gates.shift()?.();
    gates.shift()?.();
    await waitForEvent(p1, 'done');
    await waitForEvent(p2, 'done');
    // 已取消的 p3 不应开跑
    expect(p3.events.some((e) => e.type === 'chunk-start')).toBe(false);
  });

  it('取消会中止任务：再 attach 得到 attach-miss', async () => {
    gatedSummarize();
    const p1 = connectPort(ANALYZE_PORT);
    p1.send({ type: 'analyze', bvid: 'BV1job', p: 1 });
    await waitForEvent(p1, 'chunk-start');
    p1.send({ type: 'cancel' });
    const p2 = connectPort(ANALYZE_PORT);
    p2.send({ type: 'attach', bvid: 'BV1job', p: 1 });
    await waitForEvent(p2, 'attach-miss');
  });
});

// ---------- 分析端口：语音转写（STT）路径 ----------

describe('ANALYZE_PORT 语音转写（无字幕 + transcribe:true）', () => {
  const STT_CUES = [
    { start: 0, end: 2, text: '转写第一句' },
    { start: 2, end: 5, text: '第二句' },
  ];

  beforeEach(async () => {
    control.videoInfo = videoInfoFor('BV1stt', [
      { cid: 77, page: 1, part: '', duration: 300 },
    ]);
    control.subtitle = null; // 无字幕视频
    control.audioTrack = {
      url: 'https://upos-sz-mirror.bilivideo.com/a.m4s',
      bandwidth: 128000,
      sizeMB: 4.5,
      mimeType: 'audio/mp4',
    };
    control.audioDownload = { bytes: new Uint8Array([1, 2, 3]).buffer, sizeMB: 0.01 };
    control.transcribeImpl = async () => ({ cues: STT_CUES, text: '转写第一句第二句' });
    await seedProfile();
    startBg();
  });

  it('转写链路：stage 顺序 download→stt→saving（带 C1 身份）→ saveSubtitle(source=stt) → summarize 用转写 cues → done 带 subtitleSource', async () => {
    await saveSttConfig({
      baseURL: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk',
      model: 'whisper-large-v3',
    });
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'analyze', bvid: 'BV1stt', p: 1, force: true, transcribe: true });
    await waitForEvent(port, 'done');

    // 阶段事件顺序与身份（C1 契约对 transcribe-stage 同样生效）
    const stages = port.events.filter((e) => e.type === 'transcribe-stage');
    expect(stages.map((e) => e.stage)).toEqual(['download', 'stt', 'saving']);
    for (const s of stages) expect(s).toMatchObject({ bvid: 'BV1stt', cid: 77, p: 1 });
    expect(stages[0]).toMatchObject({ percent: 0 });

    // 转写结果存为字幕缓存（source='stt'），后续运行直接命中缓存
    const rows = await db.subtitles.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bvid: 'BV1stt', cid: 77, source: 'stt' });
    expect(rows[0].cues).toEqual(STT_CUES);

    // 正常分析路径继续，且用的是转写 cues
    expect(control.summarizeCalls).toHaveLength(1);
    expect(control.summarizeCalls[0].cues).toEqual(STT_CUES);

    // 转写参数来自设置页配置
    expect(control.transcribeCalls).toHaveLength(1);
    expect(control.transcribeCalls[0]).toMatchObject({
      provider: 'openai',
      baseURL: 'https://api.groq.com/openai/v1',
      model: 'whisper-large-v3',
      mimeType: 'audio/mp4',
    });

    const done = port.events.find((e) => e.type === 'done');
    expect(done).toMatchObject({ bvid: 'BV1stt', cid: 77, p: 1, subtitleSource: 'stt' });
  });

  it('未配置 STT → 可操作错误（请先配置语音转写服务），不拉音轨不分析', async () => {
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'analyze', bvid: 'BV1stt', p: 1, force: true, transcribe: true });
    await waitForEvent(port, 'error');

    const err = port.events.find((e) => e.type === 'error');
    expect(err).toMatchObject({ bvid: 'BV1stt', cid: 77, p: 1 });
    expect(String(err?.message)).toContain('请先在设置页配置语音转写服务');
    expect(port.events.some((e) => e.type === 'transcribe-stage')).toBe(false);
    expect(port.events.some((e) => e.type === 'done')).toBe(false);
    expect(control.getAudioTrackCalls).toBe(0);
    expect(control.summarizeCalls).toHaveLength(0);
  });

  it('估算体积超 25MB → 下载前拒绝（中文错误），不下载不上传', async () => {
    await saveSttConfig({
      baseURL: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk',
      model: 'whisper-large-v3',
    });
    control.audioTrack = { url: 'https://cdn/big.m4s', bandwidth: 320000, sizeMB: 30, mimeType: 'audio/mp4' };
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'analyze', bvid: 'BV1stt', p: 1, force: true, transcribe: true });
    await waitForEvent(port, 'error');

    const err = port.events.find((e) => e.type === 'error');
    expect(String(err?.message)).toContain('25MB');
    expect(control.downloadAudioCalls).toBe(0);
    expect(control.transcribeCalls).toHaveLength(0);
    expect(port.events.some((e) => e.type === 'done')).toBe(false);
  });

  it('端点只回整段文本（无 segments）→ 降级为覆盖全片的单条 cue 后继续分析', async () => {
    await saveSttConfig({
      baseURL: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk',
      model: 'whisper-large-v3',
    });
    control.transcribeImpl = async () => ({ cues: [], text: '整段文本' });
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'analyze', bvid: 'BV1stt', p: 1, force: true, transcribe: true });
    await waitForEvent(port, 'done');

    const rows = await db.subtitles.toArray();
    expect(rows[0].cues).toEqual([{ start: 0, end: 300, text: '整段文本' }]);
    expect(control.summarizeCalls).toHaveLength(1);
  });

  it('百炼单次上限 5 分钟：下载前拒绝，错误提示上限', async () => {
    await saveSttConfig({
      provider: 'aliyun',
      baseURL: 'https://dashscope.aliyuncs.com/api/v1',
      apiKey: 'dashscope-test-key',
      model: 'qwen-audio-3.1-asr-flash',
    });
    control.videoInfo = videoInfoFor('BV1sttlong', [
      { cid: 78, page: 1, part: '', duration: 360 },
    ]);
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'analyze', bvid: 'BV1sttlong', p: 1, force: true, transcribe: true });
    await waitForEvent(port, 'error');

    const err = port.events.find((e) => e.type === 'error');
    expect(String(err?.message)).toContain('5 分钟');
    expect(control.getAudioTrackCalls).toBe(0);
    expect(control.downloadAudioCalls).toBe(0);
    expect(control.transcribeCalls).toHaveLength(0);
  });

  it('transcribe 缺省：无字幕仍走 no-subtitle（旧行为不变）', async () => {
    await saveSttConfig({
      baseURL: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk',
      model: 'whisper-large-v3',
    });
    const port = connectPort(ANALYZE_PORT);
    port.send({ type: 'analyze', bvid: 'BV1stt', p: 1, force: true });
    await waitForEvent(port, 'no-subtitle');
    expect(port.events.some((e) => e.type === 'transcribe-stage')).toBe(false);
    expect(control.getAudioTrackCalls).toBe(0);
  });
});

// ---------- Chat 端口（C2 / P1.2 / P1.3 / P1.6 / pageUrl） ----------

describe('CHAT_PORT 契约', () => {
  beforeEach(async () => {
    control.videoInfo = videoInfoFor('BV1chat', [
      { cid: 55, page: 1, part: '导论', duration: 600 },
      { cid: 66, page: 2, part: '进程管理', duration: 600 },
    ]);
    control.subtitle = subtitleResult();
    control.page = { bvid: 'BV1chat', p: 1 };
    await seedProfile();
    startBg();
  });

  it('C2：context-ready(带 topicId) → answer-delta → note-written → answer-done 严格最后；pageUrl 带 /video/', async () => {
    control.chatRounds = [{ deltas: ['课程答案'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port, { clientRequestId: 'r-order' });
    await waitForEvent(port, 'answer-done');

    const types = port.events.map((e) => e.type);
    expect(types[0]).toBe('context-ready');
    expect(types.filter((t) => t === 'answer-done')).toHaveLength(1);
    expect(types[types.length - 1]).toBe('answer-done');
    expect(types.indexOf('note-written')).toBeGreaterThan(-1);
    expect(types.indexOf('note-written')).toBeLessThan(types.indexOf('answer-done'));

    const ready = port.events[0] as { snapshot: { pageUrl: string }; topicId: string };
    expect(ready.snapshot.pageUrl).toBe('https://www.bilibili.com/video/BV1chat');
    // context-ready 的 topicId 就是轮次实际落入的话题
    const turns = await db.chatTurns.toArray();
    expect(turns).toHaveLength(1);
    expect(turns[0].topicId).toBe(ready.topicId);
    expect(turns[0].noteWriteStatus).toBe('written');
    // P1.3：文件 CAS 路径真正写入了问答块
    const noteKey = 'BV1chat-55-standard';
    const written = port.events.find((e) => e.type === 'note-written') as {
      noteKey?: string;
    };
    expect(written.noteKey).toBe(noteKey);
    expect(await noteFileContent(noteKey)).toContain('课程答案');
    expect(await noteFileRev(noteKey)).toBeGreaterThanOrEqual(2); // 创建 rev=1，追加后 +1
    // 回答写入成功后会话目标同步回写（ChatView「查看笔记」依赖它）
    const sessions = await db.chatSessions.toArray();
    expect(sessions[0]?.targetNoteKey).toBe(noteKey);
    // 首次提问时还没有笔记文件：context-ready 明确告知省略摘录
    const readyNote = (ready as { noteContext?: { excerptIncluded: boolean; reason?: string } })
      .noteContext;
    expect(readyNote?.excerptIncluded).toBe(false);
    expect(readyNote?.reason).toContain('不存在');
  });

  it('聊天追加成功 → 排期一次 15s 防抖自动同步（autoSyncNotion 关闭时不排期）', async () => {
    control.chatRounds = [
      { deltas: ['第一次'], outcome: OK_OUTCOME },
      { deltas: ['第二次'], outcome: OK_OUTCOME },
    ];
    const port = connectPort(CHAT_PORT);
    const noteKey = 'BV1chat-55-standard';

    // 默认关闭：不排期
    ask(port, { clientRequestId: 'r-autosync-off' });
    await waitForEvent(port, 'answer-done');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(autoSyncScheduler.pending()).not.toContain(noteKey);

    // 开启后，同一 noteKey 连续两次追加只合并为一个待执行同步
    await setPrefs({ autoSyncNotion: true });
    const port2 = connectPort(CHAT_PORT);
    ask(port2, { clientRequestId: 'r-autosync-1' });
    await waitForEvent(port2, 'answer-done');
    await vi.waitFor(() => expect(autoSyncScheduler.pending()).toContain(noteKey));
    ask(port2, { clientRequestId: 'r-autosync-2' });
    await vi.waitFor(() =>
      expect(port2.events.filter((e) => e.type === 'answer-done')).toHaveLength(2),
    );
    expect(autoSyncScheduler.pending()).toEqual([noteKey]);
    autoSyncScheduler.cancelAll();
    expect(control.syncCalls).toEqual([]); // 15s 窗口内未触发远端写入
  });

  it('chatUpdateTopicAnchor：立即把话题锚点改为当前播放进度', async () => {
    control.chatRounds = [{ deltas: ['答'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port, { clientRequestId: 'r-anchor' });
    await waitForEvent(port, 'answer-done');
    const topicId = (port.events[0] as { topicId: string }).topicId;

    control.playbackTime = 300;
    const resp = (await new Promise((resolve) => {
      for (const fn of bg.messageListeners) {
        fn({ type: 'chatUpdateTopicAnchor', topicId }, {}, resolve);
      }
    })) as { ok: boolean; data?: { anchorTime: number } };
    expect(resp.ok).toBe(true);
    expect(resp.data?.anchorTime).toBe(300);
    expect((await getTopic(topicId))?.anchorTime).toBe(300);
  });

  it('chatUpdateTopicAnchor：话题不存在时报错', async () => {
    const resp = (await new Promise((resolve) => {
      for (const fn of bg.messageListeners) {
        fn({ type: 'chatUpdateTopicAnchor', topicId: 'missing' }, {}, resolve);
      }
    })) as { ok: boolean; error?: string };
    expect(resp.ok).toBe(false);
  });

  it('pageUrl：分 P>1 时带 ?p=n', async () => {
    control.page = { bvid: 'BV1chat', p: 2 };
    control.chatRounds = [{ deltas: ['x'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port);
    await waitForEvent(port, 'answer-done');
    const ready = port.events[0] as { snapshot: { pageUrl: string; p: number } };
    expect(ready.snapshot.p).toBe(2);
    expect(ready.snapshot.pageUrl).toBe('https://www.bilibili.com/video/BV1chat?p=2');
  });

  it('P1.2：陈旧跨课程 topicId 被忽略并新建话题，轮次绝不落到旧话题', async () => {
    // 第一问：P1（cid 55 的会话），产生话题 T1
    control.chatRounds = [{ deltas: ['第一答'], outcome: OK_OUTCOME }];
    const p1 = connectPort(CHAT_PORT);
    ask(p1, { clientRequestId: 'r-stale-1' });
    await waitForEvent(p1, 'answer-done');
    const t1 = (p1.events[0] as { topicId: string }).topicId;

    // 切到 P2（cid 66 → 另一个会话），却带着 T1 的 topicId 追问
    control.page = { bvid: 'BV1chat', p: 2 };
    control.chatRounds = [{ deltas: ['第二答'], outcome: OK_OUTCOME }];
    const p2 = connectPort(CHAT_PORT);
    ask(p2, { topicId: t1, clientRequestId: 'r-stale-2' });
    await waitForEvent(p2, 'answer-done');
    const adopted = (p2.events[0] as { topicId: string }).topicId;

    expect(adopted).not.toBe(t1);
    const session2 = await getSessionByVideo('BV1chat', 66);
    const adoptedTopic = await getTopic(adopted);
    expect(adoptedTopic?.sessionId).toBe(session2?.id);
    // 旧话题仍然只有最初那一轮；新话题各一轮
    expect(await listTurnsByTopic(t1)).toHaveLength(1);
    expect(await listTurnsByTopic(adopted)).toHaveLength(1);
  });

  it('C2：clientRequestId 回放同样 answer-done 最后（delta → note-written → answer-done）', async () => {
    control.chatRounds = [{ deltas: ['完整回答'], outcome: OK_OUTCOME }];
    const p1 = connectPort(CHAT_PORT);
    ask(p1, { clientRequestId: 'r-dup' });
    await waitForEvent(p1, 'answer-done');

    const p2 = connectPort(CHAT_PORT);
    ask(p2, { clientRequestId: 'r-dup' });
    await waitForEvent(p2, 'answer-done');
    const types = p2.events.map((e) => e.type);
    expect(types).toEqual(['answer-delta', 'note-written', 'answer-done']);
  });

  it('P1.6：Kimi $web_search 循环 —— 回传 assistant tool_calls + tool ack 后再请求，正常收尾', async () => {
    control.chatRounds = [
      {
        deltas: [],
        outcome: {
          ...OK_OUTCOME,
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call_1', name: '$web_search', arguments: '{"q":"进程"}' }],
        },
      },
      { deltas: ['联网答案'], outcome: OK_OUTCOME },
    ];
    const port = connectPort(CHAT_PORT);
    ask(port, { toolMode: 'auto', clientRequestId: 'r-kimi' });
    await waitForEvent(port, 'answer-done');

    expect(control.chatCalls).toHaveLength(2);
    expect(control.chatCalls[0].tools).toEqual(KIMI_TOOLS);
    expect(control.chatCalls[1].tools).toEqual(KIMI_TOOLS);
    // 第二轮请求尾部 = assistant tool_calls 回声 + role=tool 空 ack
    const msgs = control.chatCalls[1].messages as Record<string, unknown>[];
    expect(msgs[msgs.length - 2]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: '$web_search', arguments: '{"q":"进程"}' } },
      ],
    });
    expect(msgs[msgs.length - 1]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '' });

    const types = port.events.map((e) => e.type);
    expect(types).toContain('tool-start');
    expect(types).toContain('tool-done');
    expect(types).not.toContain('tool-failed');
    const turn = (await db.chatTurns.toArray())[0];
    expect(turn.answerMd).toBe('联网答案');
    expect(types[types.length - 1]).toBe('answer-done');
  });

  it('P1.6：force 模式 3 轮仍要调用工具 → 硬错误，不多发请求', async () => {
    const toolRound = () => ({
      deltas: [] as string[],
      outcome: {
        ...OK_OUTCOME,
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call_1', name: '$web_search', arguments: '{}' }],
      },
    });
    control.chatRounds = [toolRound(), toolRound(), toolRound()];
    const port = connectPort(CHAT_PORT);
    ask(port, { toolMode: 'force', clientRequestId: 'r-force' });
    await waitForEvent(port, 'error');

    expect(control.chatCalls).toHaveLength(3); // MAX=3，含首轮
    expect(port.events.some((e) => e.type === 'answer-done')).toBe(false);
    const err = port.events.find((e) => e.type === 'error');
    expect(String(err?.message)).toContain('无法启用强制联网');
    expect((await db.chatTurns.toArray())[0].status).toBe('error');
  });

  it('P1.3：文件 CAS 首次冲突（编辑器并发写入）→ 读最新文件重放成功，note-written 照常', async () => {
    // 第 2 次 saveNoteFile = 创建后的首次 CAS 追加；注入一次冲突后应自动重放
    control.conflictAtSaveCall = 2;
    control.chatRounds = [{ deltas: ['重试后的答案'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port, { clientRequestId: 'r-cas' });
    await waitForEvent(port, 'answer-done');

    expect(control.saveNoteFileCalls).toBe(3);
    const types = port.events.map((e) => e.type);
    expect(types).toContain('note-written');
    expect(types[types.length - 1]).toBe('answer-done');
    expect(await noteFileContent('BV1chat-55-standard')).toContain('重试后的答案');
  });

  it('C2：笔记写入失败 → note-write-failed 仍在 answer-done 之前', async () => {
    control.fileMode = 'io';
    control.chatRounds = [{ deltas: ['回答'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port, { clientRequestId: 'r-fail' });
    await waitForEvent(port, 'answer-done');

    const types = port.events.map((e) => e.type);
    expect(types).toContain('note-write-failed');
    expect(types.indexOf('note-write-failed')).toBeLessThan(types.indexOf('answer-done'));
    expect(types[types.length - 1]).toBe('answer-done');
    expect((await db.chatTurns.toArray())[0].noteWriteStatus).toBe('failed');
  });
});

// ---------- 聊天读写笔记文件与 pending 队列（T9） ----------

describe('聊天读写笔记文件与 pending 队列', () => {
  beforeEach(async () => {
    control.videoInfo = videoInfoFor('BV1chat', [
      { cid: 55, page: 1, part: '导论', duration: 600 },
    ]);
    control.subtitle = subtitleResult();
    control.page = { bvid: 'BV1chat', p: 1 };
    await seedProfile();
    startBg();
  });

  function seedFileNote(contentMd: string) {
    return testNoteStore.create({
      bvid: 'BV1chat',
      cid: 55,
      style: 'standard',
      title: '操作系统课程',
      videoTitle: '操作系统课程',
      partTitle: '导论',
      contentMd,
      source: 'mixed',
    });
  }

  it('笔记摘录从文件读取；权限失效时省略并提示，不读 Dexie 正文兜底', async () => {
    await seedFileNote('# 文件笔记\n\nFILE_ONLY_正文');
    await db.notes.add({
      bvid: 'BV1chat',
      cid: 55,
      title: '旧笔记',
      contentMd: 'DEXIE_ONLY_正文',
      template: 'blank',
      source: 'manual',
      dirty: false,
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    control.fileMode = 'needs-permission';

    control.chatRounds = [{ deltas: ['答'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port, { clientRequestId: 'r-ctx-denied' });
    await waitForEvent(port, 'answer-done');

    const ready = port.events[0] as {
      noteContext?: { excerptIncluded: boolean; reason?: string };
    };
    expect(ready.noteContext?.excerptIncluded).toBe(false);
    expect(ready.noteContext?.reason).toContain('读写权限已失效');
    const prompt = JSON.stringify(control.chatCalls[0]?.messages ?? []);
    expect(prompt).not.toContain('FILE_ONLY_正文');
    expect(prompt).not.toContain('DEXIE_ONLY_正文');
  });

  it('读取文件成功时把文件正文作为笔记摘录发送', async () => {
    await seedFileNote('FILE_EXCERPT_正文');

    control.chatRounds = [{ deltas: ['答'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port, { clientRequestId: 'r-ctx-ok' });
    await waitForEvent(port, 'answer-done');

    const ready = port.events[0] as { noteContext?: { excerptIncluded: boolean } };
    expect(ready.noteContext?.excerptIncluded).toBe(true);
    expect(JSON.stringify(control.chatCalls[0]?.messages ?? [])).toContain('FILE_EXCERPT_正文');
  });

  it('权限缺失时入队只存引用；恢复后 noteSaved 触发补写并清空', async () => {
    control.fileMode = 'needs-permission';
    control.chatRounds = [{ deltas: ['先存队列的答案'], outcome: OK_OUTCOME }];
    const port = connectPort(CHAT_PORT);
    ask(port, { clientRequestId: 'r-pending' });
    await waitForEvent(port, 'answer-done');

    const pendingEvent = port.events.find((e) => e.type === 'note-write-pending') as
      | { pendingCount: number; noteKey: string }
      | undefined;
    expect(pendingEvent?.pendingCount).toBe(1);
    expect(pendingEvent?.noteKey).toBe('BV1chat-55-standard');
    expect((await db.chatTurns.toArray())[0].noteWriteStatus).toBe('pending');

    const rows = await listPendingNoteWrites();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain('先存队列的答案');
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['chatEntryId', 'createdAt', 'id', 'noteKey', 'turnId'].sort(),
    );

    // 目录恢复授权 → noteSaved 触发补写
    control.fileMode = 'granted';
    const resp = await new Promise((resolve) => {
      for (const fn of bg.messageListeners) fn({ type: 'noteSaved', noteKey: 'BV1chat-55-standard' }, {}, resolve);
    });
    expect(resp).toMatchObject({ ok: true });
    await vi.waitFor(async () => {
      expect(await listPendingNoteWrites()).toEqual([]);
    });
    expect((await db.chatTurns.toArray())[0].noteWriteStatus).toBe('written');
    expect(await noteFileContent('BV1chat-55-standard')).toContain('先存队列的答案');
    expect(control.sentMessages.some((m) => m.type === 'noteChanged')).toBe(true);
  });
});

// ---------- SW 启动同步队列恢复（P2） ----------

describe('SW 启动：syncing 归位 pending，不自动重放（外部同步默认手动）', () => {
  it('stale syncing → pending；pending/error/synced 不动；不发起任何同步', async () => {
    const keyA = 'BV1r-1-standard';
    const keyB = 'BV1r-2-standard';
    const keyC = 'BV1r-3-standard';
    const keyD = 'BV1r-4-standard';
    const base = { lastSyncedAt: 0, notionLastEditedTime: '' };
    await db.notionMappings.add({ noteKey: keyA, ...base, syncStatus: 'syncing' });
    await db.notionMappings.add({ noteKey: keyB, ...base, syncStatus: 'pending' });
    await db.notionMappings.add({ noteKey: keyC, ...base, syncStatus: 'error', error: 'x' });
    await db.notionMappings.add({ noteKey: keyD, ...base, syncStatus: 'synced' });

    control.activeConnectorProfile = {
      id: 'notion-prof',
      kind: 'notion',
      name: 'Notion',
      status: 'stable',
      config: {},
      createdAt: 1,
    };
    control.syncNoteToTarget = async (ref) => ({
      noteKey: String(ref),
      connectorId: 'notion-prof',
      lastSyncedAt: 1,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    });

    startBg();

    await vi.waitFor(
      async () => {
        expect((await getNotionMapping(keyA))?.syncStatus).toBe('pending');
      },
      { timeout: 4000, interval: 10 },
    );
    expect((await getNotionMapping(keyB))?.syncStatus).toBe('pending');
    expect((await getNotionMapping(keyC))?.syncStatus).toBe('error');
    expect((await getNotionMapping(keyD))?.syncStatus).toBe('synced');
    // 不重放：pending/error 不会在重启后自动入队
    expect(control.syncCalls).toEqual([]);
  });
});

// ---------- 自动同步默认关闭 ----------

describe('笔记保存后的自动同步（prefs.autoSyncNotion，默认关）', () => {
  function notionProfile() {
    return {
      id: 'notion-prof',
      kind: 'notion',
      name: 'Notion',
      status: 'stable',
      config: {},
      createdAt: 1,
    };
  }

  it('默认不自动 push（即使已配置连接）', async () => {
    control.activeConnectorProfile = notionProfile();
    startBg();
    const resp = await sendMessage({ type: 'noteSaved', noteKey: 'BV1x-2-standard' });
    expect(resp?.ok).toBe(true);
    expect(control.syncCalls).toEqual([]);
  });

  it('设置页重新开启后按保存事件触发一次同步', async () => {
    control.activeConnectorProfile = {
      id: 'bridge-prof',
      kind: 'local-bridge',
      name: 'bridge',
      status: 'stable',
      config: {},
      createdAt: 1,
    };
    control.syncNoteToTarget = async (ref) => ({
      noteKey: String(ref),
      connectorId: 'bridge-prof',
      lastSyncedAt: 1,
      notionLastEditedTime: '',
      syncStatus: 'synced',
    });
    await setPrefs({ autoSyncNotion: true });
    startBg();
    const resp = await sendMessage({ type: 'noteSaved', noteKey: 'BV1x-2-standard' });
    expect(resp?.ok).toBe(true);
    expect(control.syncCalls).toEqual(['BV1x-2-standard']);
  });
});
