// 同步路由：读取来源是笔记文件（noteKey），内容未变按 contentHash 跳过；
// notion 委托既有整页同步；bridge 写 connectorSync 表；统一状态查询
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { browser } from 'wxt/browser';

vi.mock('wxt/browser', async () => (await import('./mockBrowser')).createBrowserMock());

import {
  db,
  getConnectorSync,
  getNotionMapping,
  saveNotionConfig,
  saveNotionMapping,
  type NotionMappingRow,
} from '../lib/storage';
import {
  saveConnectorProfile,
  setActiveConnectorProfileId,
} from '../lib/connectors/registry';
import {
  getTargetSyncRow,
  syncNoteToTarget,
  type SyncTargetDeps,
} from '../lib/connectors/syncTarget';
import { createFileService, FileServiceError, type FileService } from '../lib/notes/fileService';
import { computeContentHash } from '../lib/notes/contentHash';
import { createNotionSyncStorage } from '../lib/connectors/notionConnector';
import { createFileNoteStore } from '../lib/notes/fileNoteStore';
import type { NoteRecord, NoteStore } from '../lib/notes/types';
import { syncNoteToNotion, type NotionClient } from '../lib/notion';
import { fakeDirectoryHandle, type FakeDirectoryHandle } from './fakeDirectoryHandle';

const BVID = 'BV1x';
const NOTE_KEY = 'BV1x-2';

let dir: FakeDirectoryHandle;
let files: FileService;
let store: NoteStore;

function makeStore(service: FileService): NoteStore {
  return createFileNoteStore({ files: service, index: db.noteIndex });
}

async function seedVideo() {
  await db.videos.put({
    bvid: BVID,
    aid: 1,
    title: '操作系统课程',
    cover: '',
    owner: 'up主',
    duration: 100,
    parts: [
      { cid: 1, page: 1, part: '导论', duration: 50 },
      { cid: 2, page: 2, part: '进程管理', duration: 50 },
    ],
    firstSeenAt: 1,
    lastViewedAt: 1,
  });
}

async function seedNoteFile(contentMd = '# 笔记内容'): Promise<NoteRecord> {
  const note = await store.create({
    bvid: BVID,
    cid: 2,
    title: '操作系统课程 · P2 进程管理',
    contentMd,
    videoTitle: '操作系统课程',
    partTitle: '进程管理',
    source: 'ai',
  });
  await seedVideo();
  return note;
}

function syncDeps(extra: SyncTargetDeps = {}): SyncTargetDeps {
  return { noteStore: store, ...extra };
}

/** 内存版 Notion 客户端：页面、子块与最后编辑时间留在内存，用于全链路两轮同步 */
function fakeNotionClient() {
  let seq = 0;
  const stamp = '2026-01-01T00:00:00.000Z';
  const pages = new Map<string, { id: string; title: string; lastEditedTime: string }>();
  const children = new Map<string, string[]>();
  const appendCalls: unknown[][] = [];
  const client: NotionClient = {
    async validateToken() {
      throw new Error('unused');
    },
    async searchPages() {
      return [];
    },
    async getPage(pageId) {
      const page = pages.get(pageId);
      if (!page) throw new Error(`missing page: ${pageId}`);
      return page;
    },
    async createPage({ parentPageId, title }) {
      void parentPageId;
      const id = `page-${(seq += 1)}`;
      pages.set(id, { id, title, lastEditedTime: stamp });
      children.set(id, []);
      return { id };
    },
    async updatePageTitle(pageId, title) {
      const page = pages.get(pageId);
      if (page) page.title = title;
    },
    async listChildren(blockId) {
      return (children.get(blockId) ?? []).map((id) => ({ id }));
    },
    async archiveBlock(blockId) {
      for (const list of children.values()) {
        const index = list.indexOf(blockId);
        if (index >= 0) list.splice(index, 1);
      }
    },
    async appendBlocks(pageId, blocks) {
      appendCalls.push(blocks);
      children.get(pageId)?.push(`block-${(seq += 1)}`);
    },
  };
  return { client, appendCalls };
}

async function seedBridgeProfile() {
  const p = await saveConnectorProfile({
    kind: 'local-bridge',
    name: '本地 Markdown 库',
    status: 'stable',
    config: { port: 27183, token: 'tok' },
  });
  await setActiveConnectorProfileId(p.id);
  return p;
}

function bridgeFetchOk() {
  const calls: { path: string; body: { path: string; content: string } }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      path: new URL(String(url)).pathname,
      body: JSON.parse(String(init?.body)) as { path: string; content: string },
    });
    return new Response(JSON.stringify({ path: 'p', mode: 'created' }), { status: 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

beforeEach(async () => {
  await browser.storage.local.clear();
  await browser.storage.sync.clear();
  await Promise.all([
    db.notes.clear(),
    db.noteIndex.clear(),
    db.videos.clear(),
    db.connectorSync.clear(),
    db.notionMappings.clear(),
  ]);
  dir = fakeDirectoryHandle();
  files = createFileService({ getDirectory: async () => dir });
  store = makeStore(files);
});

describe('syncNoteToTarget 路由（文件是正文来源）', () => {
  it('未配置任何连接 → 抛错提示', async () => {
    await seedNoteFile();
    await expect(syncNoteToTarget(NOTE_KEY, { deps: syncDeps() })).rejects.toThrow(
      /配置知识库连接/,
    );
  });

  it('notion profile → 委托既有路径（传 noteKey），不写 connectorSync 表', async () => {
    await seedNoteFile();
    const notionProfile = await saveConnectorProfile({
      kind: 'notion',
      name: 'Notion（官方预设）',
      status: 'stable',
      config: { binding: 'notionConfig' },
    });
    const notionSync = vi.fn(
      async (ref: number | string, force?: boolean): Promise<NotionMappingRow> => ({
        noteKey: String(ref),
        coursePageId: 'cp',
        chapterPageId: 'ch',
        lastSyncedAt: force ? 200 : 100,
        notionLastEditedTime: '2026-07-21T00:00:00.000Z',
        syncStatus: 'synced',
      }),
    );
    const row = await syncNoteToTarget(NOTE_KEY, { deps: syncDeps({ notionSync }) });
    expect(notionSync).toHaveBeenCalledWith(NOTE_KEY, undefined);
    expect(row.syncStatus).toBe('synced');
    expect(row.noteKey).toBe(NOTE_KEY);
    expect(row.connectorId).toBe(notionProfile.id);
    expect(row.notionLastEditedTime).toBe('2026-07-21T00:00:00.000Z');

    await syncNoteToTarget(NOTE_KEY, { force: true, deps: syncDeps({ notionSync }) });
    expect(notionSync).toHaveBeenLastCalledWith(NOTE_KEY, true);
    expect(await db.connectorSync.count()).toBe(0);
  });

  it('bridge profile → create 推送文件正文并落 connectorSync 行（noteKey）', async () => {
    await seedNoteFile();
    const bridge = await seedBridgeProfile();
    const { calls, fetchImpl } = bridgeFetchOk();

    const row = await syncNoteToTarget(NOTE_KEY, {
      deps: syncDeps({ connectorDeps: { fetchImpl } }),
    });
    expect(row.syncStatus).toBe('synced');
    expect(row.noteKey).toBe(NOTE_KEY);
    expect(row.connectorId).toBe(bridge.id);
    expect(calls[0].path).toBe('/v1/create');
    expect(calls[0].body.path).toBe('BiliNote/操作系统课程/P2 进程管理.md');
    expect(calls[0].body.content).toBe('# 笔记内容');

    const persisted = await getConnectorSync(NOTE_KEY, bridge.id);
    expect(persisted?.syncStatus).toBe('synced');
    expect(persisted?.noteKey).toBe(NOTE_KEY);
    expect(persisted?.externalId).toBe('BiliNote/操作系统课程/P2 进程管理.md');
    expect(persisted?.lastSyncedAt).toBeGreaterThan(0);
    expect(persisted?.contentHash).toBeTruthy();
    // 不再把 Dexie rows 当同步来源
    expect(await db.notes.count()).toBe(0);
  });

  it('内容未变 → 按 noteKey + contentHash 跳过，不调用连接器', async () => {
    await seedNoteFile();
    await seedBridgeProfile();
    const { calls, fetchImpl } = bridgeFetchOk();
    const deps = syncDeps({ connectorDeps: { fetchImpl } });

    const first = await syncNoteToTarget(NOTE_KEY, { deps });
    expect(first.skipped).toBeUndefined();
    const second = await syncNoteToTarget(NOTE_KEY, { deps });

    expect(second.skipped).toBe(true);
    expect(second.syncStatus).toBe('synced');
    expect(second.lastSyncedAt).toBe(first.lastSyncedAt);
    expect(calls).toHaveLength(1);
  });

  it('外部只改正文（frontmatter hash 未更新）→ 不按旧 hash 跳过', async () => {
    const note = await seedNoteFile();
    await seedBridgeProfile();
    const { calls, fetchImpl } = bridgeFetchOk();
    const deps = syncDeps({ connectorDeps: { fetchImpl } });

    await syncNoteToTarget(NOTE_KEY, { deps });
    const text = await files.readText(note.filePath!);
    await files.writeText(note.filePath!, text.replace('# 笔记内容', '# 外部改过的正文'));

    const row = await syncNoteToTarget(NOTE_KEY, { deps });

    expect(row.skipped).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.content).toBe('# 外部改过的正文');
  });

  it('内容变化 → 哈希变化后再次推送（append 沿用 externalId）', async () => {
    const note = await seedNoteFile();
    await seedBridgeProfile();
    const { calls, fetchImpl } = bridgeFetchOk();
    const deps = syncDeps({ connectorDeps: { fetchImpl } });

    await syncNoteToTarget(NOTE_KEY, { deps });
    await store.save(
      NOTE_KEY,
      { contentMd: '# 更新后的正文' },
      {
        expectedRev: note.rev,
        ...(note.contentHash ? { expectedContentHash: note.contentHash } : {}),
      },
    );
    const row = await syncNoteToTarget(NOTE_KEY, { deps });

    expect(row.skipped).toBeUndefined();
    expect(calls.map((c) => c.path)).toEqual(['/v1/create', '/v1/append']);
    expect(calls[1].body.content).toBe('# 更新后的正文');
  });

  it('bridge 失败 → connectorSync 落 error 行（不抛异常）', async () => {
    await seedNoteFile();
    const bridge = await seedBridgeProfile();
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: 'disk full' }), { status: 500 })) as typeof fetch;
    const row = await syncNoteToTarget(NOTE_KEY, {
      deps: syncDeps({ connectorDeps: { fetchImpl } }),
    });
    expect(row.syncStatus).toBe('error');
    expect(row.error).toContain('disk full');
    const persisted = await getConnectorSync(NOTE_KEY, bridge.id);
    expect(persisted?.syncStatus).toBe('error');
  });

  it('笔记文件读取失败 → 直接报错，不退回 Dexie 缓存', async () => {
    await seedNoteFile('# 文件里的正文');
    await seedBridgeProfile();
    // 同身份的 Dexie 旧行：若实现兜底就会把它推出去
    await db.notes.put({
      bvid: BVID,
      cid: 2,
      title: '旧笔记',
      contentMd: '# Dexie 旧正文',
      template: 'blank',
      source: 'ai',
      dirty: true,
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const broken = makeStore({
      ...files,
      readText: async () => {
        throw new FileServiceError('io', '读取笔记文件失败');
      },
    });
    const { calls, fetchImpl } = bridgeFetchOk();

    await expect(
      syncNoteToTarget(NOTE_KEY, { deps: { noteStore: broken, connectorDeps: { fetchImpl } } }),
    ).rejects.toThrow(/读取笔记文件失败/);
    expect(calls).toHaveLength(0);
  });

  it('文件缺失 → 报错中止，不生成映射', async () => {
    await seedBridgeProfile();
    await expect(syncNoteToTarget(NOTE_KEY, { deps: syncDeps() })).rejects.toThrow(
      /笔记文件不存在/,
    );
    expect(await db.connectorSync.count()).toBe(0);
  });

  it('notion：内容未变且同 scope 跳过；force 仍推送', async () => {
    const note = await seedNoteFile();
    await saveConnectorProfile({
      kind: 'notion',
      name: 'Notion',
      status: 'stable',
      config: { binding: 'notionConfig' },
    });
    await saveNotionConfig({ token: 'tok', rootPageId: 'root-1' });
    await saveNotionMapping({
      noteKey: NOTE_KEY,
      rootPageId: 'root-1',
      coursePageId: 'cp',
      lastSyncedAt: 10,
      notionLastEditedTime: 't',
      syncStatus: 'synced',
      ...(note.contentHash ? { contentHash: note.contentHash } : {}),
    });
    const notionSync = vi.fn(
      async (ref: number | string): Promise<NotionMappingRow> => ({
        noteKey: String(ref),
        lastSyncedAt: 20,
        notionLastEditedTime: 't2',
        syncStatus: 'synced',
      }),
    );

    const skipped = await syncNoteToTarget(NOTE_KEY, { deps: syncDeps({ notionSync }) });
    expect(skipped.skipped).toBe(true);
    expect(skipped.syncStatus).toBe('synced');
    expect(notionSync).not.toHaveBeenCalled();

    const forced = await syncNoteToTarget(NOTE_KEY, {
      force: true,
      deps: syncDeps({ notionSync }),
    });
    expect(notionSync).toHaveBeenCalledWith(NOTE_KEY, true);
    expect(forced.skipped).toBeUndefined();
  });

  it('notion：存储层按正文重算 contentHash，外部改正文后不把旧 hash 写进映射', async () => {
    const note = await seedNoteFile();
    const storage = createNotionSyncStorage({ noteStore: store });
    const text = await files.readText(note.filePath!);
    await files.writeText(note.filePath!, text.replace('# 笔记内容', '# 外部正文'));

    const row = await storage.getNote(NOTE_KEY);

    expect(row?.contentMd).toBe('# 外部正文');
    expect(row?.contentHash).not.toBe(note.contentHash);
    const current = (await store.get(NOTE_KEY))!;
    expect(row?.contentHash).toBe(
      computeContentHash({ meta: current, body: current.contentMd, blocks: current.blocks }),
    );
  });

  it('notion：全链路两轮同步——外部改正文后重推并更新映射，第三轮跳过', async () => {
    const note = await seedNoteFile();
    await saveConnectorProfile({
      kind: 'notion',
      name: 'Notion',
      status: 'stable',
      config: { binding: 'notionConfig' },
    });
    await saveNotionConfig({ token: 'tok', rootPageId: 'root-1' });
    const { client, appendCalls } = fakeNotionClient();
    const storage = createNotionSyncStorage({ noteStore: store });
    const notionSync = (key: string, force?: boolean) =>
      syncNoteToNotion({
        client,
        rootPageId: 'root-1',
        noteKey: key,
        force,
        storage,
      });
    const deps = syncDeps({ notionSync });

    const first = await syncNoteToTarget(NOTE_KEY, { deps });
    expect(first.skipped).toBeUndefined();
    const firstHash = (await getNotionMapping(NOTE_KEY))?.contentHash;
    expect(firstHash).toBeTruthy();

    // 外部编辑器只改正文，不更新 frontmatter 的 contentHash
    const text = await files.readText(note.filePath!);
    await files.writeText(note.filePath!, text.replace('# 笔记内容', '# 外部正文'));

    const second = await syncNoteToTarget(NOTE_KEY, { deps });
    expect(second.skipped).toBeUndefined();
    const secondHash = (await getNotionMapping(NOTE_KEY))?.contentHash;
    expect(secondHash).not.toBe(firstHash);
    expect(JSON.stringify(appendCalls[1])).toContain('外部正文');

    const third = await syncNoteToTarget(NOTE_KEY, { deps });
    expect(third.skipped).toBe(true);
    expect(appendCalls).toHaveLength(2);
  });

  it('notion：换了根页面（scope 不一致）→ 不跳过，重建页面树', async () => {
    const note = await seedNoteFile();
    await saveConnectorProfile({
      kind: 'notion',
      name: 'Notion',
      status: 'stable',
      config: { binding: 'notionConfig' },
    });
    await saveNotionConfig({ token: 'tok', rootPageId: 'root-new' });
    await saveNotionMapping({
      noteKey: NOTE_KEY,
      rootPageId: 'root-old',
      coursePageId: 'old-course',
      lastSyncedAt: 10,
      notionLastEditedTime: 't',
      syncStatus: 'synced',
      ...(note.contentHash ? { contentHash: note.contentHash } : {}),
    });
    const notionSync = vi.fn(
      async (ref: number | string, force?: boolean): Promise<NotionMappingRow> => ({
        noteKey: String(ref),
        rootPageId: 'root-new',
        coursePageId: 'new-course',
        lastSyncedAt: force ? 30 : 20,
        notionLastEditedTime: 't2',
        syncStatus: 'synced',
      }),
    );

    const row = await syncNoteToTarget(NOTE_KEY, { deps: syncDeps({ notionSync }) });

    expect(notionSync).toHaveBeenCalledWith(NOTE_KEY, undefined);
    expect(row.skipped).toBeUndefined();
    expect(row.syncStatus).toBe('synced');
  });
});

describe('getTargetSyncRow 统一状态查询', () => {
  it('notion → 读 notionMappings；其他 → 读 connectorSync（都按 noteKey）', async () => {
    await seedNoteFile();
    const notionProfile = await saveConnectorProfile({
      kind: 'notion',
      name: 'Notion',
      status: 'stable',
      config: { binding: 'notionConfig' },
    });
    await saveNotionMapping({
      noteKey: NOTE_KEY,
      lastSyncedAt: 42,
      notionLastEditedTime: 't',
      syncStatus: 'conflict',
      error: '冲突提示',
    });
    const notionRow = await getTargetSyncRow(NOTE_KEY);
    expect(notionRow?.syncStatus).toBe('conflict');
    expect(notionRow?.connectorId).toBe(notionProfile.id);

    const bridge = await saveConnectorProfile({
      kind: 'local-bridge',
      name: 'bridge',
      status: 'stable',
      config: { port: 1, token: 't' },
    });
    await setActiveConnectorProfileId(bridge.id);
    const { fetchImpl } = bridgeFetchOk();
    await syncNoteToTarget(NOTE_KEY, {
      deps: syncDeps({ connectorDeps: { fetchImpl } }),
    });
    const bridgeRow = await getTargetSyncRow(NOTE_KEY);
    expect(bridgeRow?.syncStatus).toBe('synced');
    expect(bridgeRow?.connectorId).toBe(bridge.id);
    expect(bridgeRow?.notionLastEditedTime).toBe('');
  });

  it('无记录 → null', async () => {
    await seedNoteFile();
    await seedBridgeProfile();
    expect(await getTargetSyncRow(NOTE_KEY)).toBeNull();
  });
});
