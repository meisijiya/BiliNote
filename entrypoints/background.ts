/**
 * Background Service Worker：消息路由 + API 编排。
 * B站与 LLM 的 fetch 全部在这里发出（host permission 覆盖，B站 cookie 随请求附带）。
 */
import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { parseVideoUrl } from '../lib/bilibili/url';
import {
  getSubtitleCues,
  getVideoInfo,
  getDanmakuSample,
  getAudioTrack,
  downloadAudio,
  BiliApiError,
  type VideoInfo,
} from '../lib/bilibili';
import { chatStream, fetchModels, testConnection, LLMError, type ReasoningEffort } from '../lib/llm';
import type { ChatMessage, ChatStreamOutcome } from '../lib/llm';
import {
  buildSilentWav,
  isSttConfig,
  sttLimit,
  SttError,
  transcribeAudio,
} from '../lib/transcribe';
import { createNotionClient, NotionError } from '../lib/notion';
import {
  buildConnector,
  getActiveConnectorProfile,
  getTargetSyncRow,
  listImaKnowledgeBases,
  listYuqueKnowledgeBases,
  listConnectorProfiles,
  getActiveConnectorProfileId,
  syncNoteToTarget,
  type TargetSyncRow,
} from '../lib/connectors';
import {
  db,
  getCachedSubtitle,
  getCachedSummary,
  getLatestSummary,
  getPrefs,
  loadAnalysisChunks,
  saveAnalysisChunk,
  clearAnalysisChunks,
  saveSubtitle,
  saveSummary,
  recordStudyEvent,
  saveNotionMapping,
  saveConnectorSync,
  upsertVideo,
  getActiveProfile,
  getNotionConfig,
  getNotionMapping,
  getLatestConnectorSync,
  getSttConfig,
  type ModelProfile,
  type SubtitleSource,
} from '../lib/storage';
import {
  buildChatContext,
  buildChatMessages,
  createTopic,
  decideSearchPlan,
  detectCompleteness,
  getOrCreateSession,
  getSession,
  getSessionByVideo,
  getTopic,
  getTurn,
  getTurnByClientRequestId,
  addTurn,
  listTopics,
  listTurnsByTopic,
  looksLikeToolUnsupported,
  runBuiltinToolLoop,
  stripThinking,
  updateSession,
  updateTopic,
  updateTurn,
  webSearchToolsFor,
  type ChatSnapshot,
  type ChatTopic,
  type ChatTurn,
} from '../lib/chat';
import {
  appendChatTurn,
  chatNoteCreateInput,
  flushPendingNoteWrites as flushChatNoteWrites,
  readChatNote,
  removeChatTurn,
  type ChatNoteTarget,
  type FlushPendingNoteWritesResult,
} from '../lib/chat/chatNoteFile';
import {
  summarize,
  isNoteStyle,
  chunkSignature,
  type NoteStyle,
} from '../lib/summarize';
import {
  ANALYZE_PORT,
  CHAT_PORT,
  type AnalyzePortEvent,
  type AnalyzePortMsg,
  type BgRequest,
  type ChatPortEvent,
  type ChatPortMsg,
  type ChatStatePayload,
  type TranscribeStage,
  type VideoContextInfo,
} from '../lib/messages';
import { FileServiceError } from '../lib/notes/fileService';
import {
  fileServiceErrorPayload,
  isOffscreenMessage,
  type FileServiceMessage,
} from '../lib/notes/fileProtocol';
import { sendFileRequest } from '../lib/notes/fileClient';
import { getBackgroundNoteStore } from '../lib/notes/backgroundStore';
import { makeNoteKey } from '../lib/notes/noteKey';
import { collapseLegacyNoteKeys, collapseLegacyNoteRefs } from '../lib/notes/legacyKeys';
import { createAutoSyncScheduler } from '../lib/notes/autoSync';
import {
  countPendingNoteWrites,
  countPendingNoteWritesByNoteKey,
  deletePendingNoteWrite,
  enqueuePendingNoteWrite,
  isDeferrableNoteWriteError,
} from '../lib/notes/pendingWrites';
import type { CreateNoteInput, NoteRecord } from '../lib/notes/types';

function errorMessage(e: unknown): string {
  if (e instanceof LLMError) return e.userMessage;
  if (e instanceof FileServiceError) return e.message;
  if (e instanceof SttError) return e.userMessage;
  if (e instanceof NotionError) return e.userMessage;
  if (
    e &&
    typeof e === 'object' &&
    (e as { name?: unknown }).name === 'ImaError' &&
    typeof (e as { userMessage?: unknown }).userMessage === 'string'
  ) {
    return (e as { userMessage: string }).userMessage;
  }
  if (e instanceof BiliApiError) return `B站接口错误：${e.message}`;
  return (e as Error).message ?? String(e);
}

async function getActiveTabId(): Promise<number | null> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

// ---------- 知识库同步（串行队列，PRD F-07 / 6.5；路由到当前默认写入目标） ----------

async function doSyncNote(noteKey: string, force?: boolean): Promise<TargetSyncRow> {
  return syncNoteToTarget(noteKey, { force });
}

// 所有同步任务经同一队列串行执行（配合客户端限流，避免突发请求打满 3 QPS）
let syncChain: Promise<unknown> = Promise.resolve();

function enqueueSync(noteKey: string, force?: boolean): Promise<TargetSyncRow> {
  const job = syncChain.then(() => doSyncNote(noteKey, force));
  syncChain = job.catch(() => undefined);
  return job;
}

/**
 * 笔记保存后的自动同步（prefs.autoSyncNotion，**默认关闭**；目标 = 当前默认知识库连接）。
 * 文件化笔记按 noteKey 直接推送；没有索引（未落盘）时静默跳过。
 */
async function maybeAutoSync(noteKey: string): Promise<void> {
  const prefs = await getPrefs();
  if (!prefs.autoSyncNotion) return;
  const profile = await getActiveConnectorProfile();
  if (!profile) return; // 未配置任何连接：保持「未同步」
  if (profile.kind === 'notion') {
    // 保持旧行为：Notion 未完成令牌 + 根页面配置时静默跳过
    const config = await getNotionConfig();
    if (!config?.token || !config.rootPageId) return;
  }
  await enqueueSync(noteKey);
}

/**
 * 聊天追加后的自动同步：按 noteKey 防抖 15s（同一笔记连续追问只推一次）。
 * 防抖计时器只在内存，SW 重启自然丢弃，不会重放历史变更。
 * 排期与真正触发时都重新检查偏好：中途关闭 autoSyncNotion 即不再推送。
 */
export const autoSyncScheduler = createAutoSyncScheduler({
  run: (noteKey) => maybeAutoSync(noteKey),
  onError: (error, noteKey) => {
    console.warn('[bilinote] 自动同步失败', noteKey, error);
  },
});

function scheduleChatAutoSync(noteKey: string): void {
  void getPrefs()
    .then((prefs) => {
      if (prefs.autoSyncNotion) autoSyncScheduler.schedule(noteKey);
    })
    .catch(() => {
      // 偏好读取失败不应影响已经成功的笔记写入
    });
}

/**
 * SW 启动恢复（P2：防抖/队列只在内存，SW 被杀后 syncing 行会卡死）：
 * 上次崩溃前处于 syncing 的映射行一律归位 pending（notionMappings + connectorSync）。
 * **不重新入队**：外部同步默认手动，重启后不得自动重放 pending 同步。
 */
async function rehydrateSyncQueue(): Promise<void> {
  const staleNotion = await db.notionMappings.where('syncStatus').equals('syncing').toArray();
  for (const row of staleNotion) {
    await saveNotionMapping({ ...row, syncStatus: 'pending', error: undefined });
  }
  const staleConnector = (await db.connectorSync.toArray()).filter(
    (r) => r.syncStatus === 'syncing',
  );
  for (const row of staleConnector) {
    await saveConnectorSync({ ...row, syncStatus: 'pending', error: undefined });
  }
}

// 视频信息内存缓存（5min），供侧边栏轮询低成本刷新
const videoInfoCache = new Map<string, { at: number; info: VideoInfo }>();

async function getVideoInfoCached(bvid: string): Promise<VideoInfo> {
  const hit = videoInfoCache.get(bvid);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.info;
  const info = await getVideoInfo(bvid);
  videoInfoCache.set(bvid, { at: Date.now(), info });
  return info;
}

/** 从 content script 取当前 bvid/p；未注入时补注入重试，再退化为 URL 解析 */
async function queryPageContext(tabId: number): Promise<{ bvid: string; p: number } | null> {
  try {
    return await browser.tabs.sendMessage(tabId, { type: 'queryContext' });
  } catch {
    // content script 不存在（扩展安装/重载之前已打开的标签页）：
    // 先尝试补注入以恢复完整能力（seek / 播放时间）
    try {
      await browser.scripting.executeScript({
        target: { tabId },
        files: ['/content-scripts/content.js'],
      });
      return await browser.tabs.sendMessage(tabId, { type: 'queryContext' });
    } catch {
      // 注入失败 → URL 解析兜底（视频上下文可用；seek/播放时间走既有降级路径）
      const tab = await browser.tabs.get(tabId).catch(() => null);
      return tab?.url ? parseVideoUrl(tab.url) : null;
    }
  }
}

/** 从 content script 取当前 bvid/p，再合并 view 接口信息 */
async function resolveVideoContext(): Promise<VideoContextInfo | null> {
  const tabId = await getActiveTabId();
  if (!tabId) return null;
  const pageCtx = await queryPageContext(tabId);
  if (!pageCtx?.bvid) return null;
  const info = await getVideoInfoCached(pageCtx.bvid);
  await upsertVideo({
    bvid: info.bvid,
    aid: info.aid,
    title: info.title,
    cover: info.cover,
    owner: info.owner,
    duration: info.duration,
    parts: info.pages,
  });
  const p = Math.min(Math.max(1, pageCtx.p || 1), Math.max(1, info.pages.length));
  const page = info.pages[p - 1] ?? info.pages[0];
  return {
    bvid: info.bvid,
    aid: info.aid,
    p,
    title: info.title,
    owner: info.owner,
    cover: info.cover,
    cid: page?.cid ?? 0,
    duration: page?.duration ?? info.duration,
    pages: info.pages,
  };
}

// ---------- AI Chat（在线答疑），讨论稿 §5 / §7 ----------

/** 从 content script 读取一次实时播放秒数（讨论稿 §9.1）；读不到返回 null */
async function getPlaybackTimeSnapshot(): Promise<number | null> {
  const tabId = await getActiveTabId();
  if (!tabId) return null;
  try {
    const t = await browser.tabs.sendMessage(tabId, { type: 'getPlaybackTime' });
    return typeof t === 'number' && Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** Chat 写笔记后广播（Side Panel 用于刷新笔记视图） */
function broadcastNoteChanged(ref: { noteKey: string }): void {
  void browser.runtime.sendMessage({ type: 'noteChanged', ...ref }).catch(() => {});
}

function broadcastPendingDiscarded(count: number, message: string): void {
  void browser.runtime
    .sendMessage({ type: 'notePendingDiscarded', count, message })
    .catch(() => {});
}

/** 当前分P标题（多P时才带 P 序号） */
function partLabelOf(ctx: VideoContextInfo): string | undefined {
  const page = ctx.pages[ctx.p - 1];
  return ctx.pages.length > 1 && page ? `P${ctx.p} ${page.part}` : undefined;
}

function chatCreateInputOf(ctx: VideoContextInfo, style: NoteStyle): CreateNoteInput {
  const partTitle = partLabelOf(ctx);
  return chatNoteCreateInput(
    { bvid: ctx.bvid, cid: ctx.cid, style },
    {
      title: ctx.title,
      ...(partTitle !== undefined ? { partTitle } : {}),
      owner: ctx.owner,
      cover: ctx.cover,
      duration: ctx.duration,
      url: `https://www.bilibili.com/video/${ctx.bvid}${ctx.p > 1 ? `?p=${ctx.p}` : ''}`,
    },
  );
}

/**
 * 完整回答写入笔记文件：读当前正文 → 幂等追加问答块 → 文件 CAS 写回。
 * 失败关闭：权限/目录不可用抛给调用方（由它入 pending 队列），不回退 Dexie。
 */
async function appendTurnToNote(
  turn: ChatTurn,
  ctx: VideoContextInfo,
): Promise<{ note: NoteRecord; noteKey: string }> {
  const style = turn.noteStyle ?? 'standard';
  const noteKey = turn.noteKey ?? makeNoteKey({ bvid: ctx.bvid, cid: ctx.cid, style });
  const note = await appendChatTurn(getBackgroundNoteStore(), {
    turn,
    noteKey,
    createInput: chatCreateInputOf(ctx, style),
  });
  return { note, noteKey };
}

/** 撤销 / 不记录：只移除该 chatEntryId 的标记块，并清掉可能存在的待写队列行 */
async function removeTurnFromNote(turnId: string, status: 'undone' | 'skipped'): Promise<void> {
  const turn = await getTurn(turnId);
  if (!turn) throw new Error('问答不存在');
  const noteKey = turn.noteKey ?? (await noteKeyForTurn(turn));
  await deletePendingNoteWrite(turn.id);
  if (turn.noteEntryId) await deletePendingNoteWrite(turn.noteEntryId);
  if (turn.noteWriteStatus === 'written' && noteKey) {
    await removeChatTurn(getBackgroundNoteStore(), noteKey, turn.noteEntryId ?? turn.id);
  }
  if (noteKey) broadcastNoteChanged({ noteKey });
  await updateTurn(turnId, { noteWriteStatus: status });
}

/** 回答成功写入笔记后回写会话目标（ChatView「查看笔记」用） */
async function rememberChatTarget(turnId: string, noteKey: string): Promise<void> {
  const turn = await getTurn(turnId);
  const topic = turn ? await getTopic(turn.topicId) : undefined;
  const session = topic ? await getSession(topic.sessionId) : undefined;
  if (session) await updateSession(session.id, { targetNoteKey: noteKey });
}

/** 旧轮次没记 noteKey 时，从所属会话推导（撤销/重新记录兼容） */
async function noteKeyForTurn(turn: ChatTurn): Promise<string | undefined> {
  const topic = await getTopic(turn.topicId);
  const session = topic ? await getSession(topic.sessionId) : undefined;
  if (!session) return undefined;
  return makeNoteKey({
    bvid: session.bvid,
    cid: session.cid,
    style: turn.noteStyle ?? 'standard',
  });
}

async function createInputForNoteKey(target: ChatNoteTarget): Promise<CreateNoteInput | undefined> {
  const video = await db.videos.get(target.bvid);
  if (!video) return undefined;
  const index = video.parts.findIndex((p) => p.cid === target.cid);
  const part = index >= 0 ? video.parts[index] : undefined;
  const partTitle = video.parts.length > 1 && part ? `P${index + 1} ${part.part}` : undefined;
  return chatNoteCreateInput(target, {
    title: video.title,
    ...(partTitle !== undefined ? { partTitle } : {}),
    owner: video.owner,
    cover: video.cover,
    duration: video.duration,
    url: `https://www.bilibili.com/video/${video.bvid}${index > 0 ? `?p=${index + 1}` : ''}`,
  });
}

let pendingFlush: Promise<FlushPendingNoteWritesResult> | null = null;

/** 补写待写队列（目录恢复授权 / noteSaved / 后台启动）；同一时刻只跑一轮 */
function flushPendingNoteWrites(): Promise<FlushPendingNoteWritesResult> {
  pendingFlush ??= flushChatNoteWrites({
    store: getBackgroundNoteStore(),
    getTurn,
    resolveCreateInput: createInputForNoteKey,
    onWritten: async (row) => {
      await updateTurn(row.turnId, {
        noteWriteStatus: 'written',
        noteEntryId: row.chatEntryId,
        noteKey: row.noteKey,
      });
      await rememberChatTarget(row.turnId, row.noteKey);
      broadcastNoteChanged({ noteKey: row.noteKey });
      scheduleChatAutoSync(row.noteKey);
    },
    onDiscarded: (_row, message) => broadcastPendingDiscarded(1, message),
  }).finally(() => {
    pendingFlush = null;
  });
  return pendingFlush;
}

/** 强制联网不可用的硬错误文案（§5.4 强制语义：不降级为仅课程，明确告知无法启用） */
function forceWebSearchUnsupportedMessage(profile: ModelProfile): string {
  return `当前配置的模型（${profile.name}/${profile.defaultModel}）不支持联网搜索，无法启用强制联网。可换用支持联网的模型（如 Kimi），或改用「仅课程」/「自动拓展」。`;
}

/** Chat ask 全流程（§6 状态链：准备上下文 → 流式回答 → 保存 Turn → 写笔记文件，权限缺失则入 pending） */
async function handleChatAsk(
  port: Browser.runtime.Port,
  msg: Extract<ChatPortMsg, { type: 'ask' }>,
  signal: AbortSignal,
): Promise<void> {
  const emit = (e: ChatPortEvent) => {
    try {
      port.postMessage(e);
    } catch {
      /* 面板已关闭 */
    }
  };
  try {
    const prefs = await getPrefs();
    // 幂等：同 clientRequestId 已完成 → 直接回放，不再生成/再写笔记（§9.8）
    const dup = await getTurnByClientRequestId(msg.clientRequestId);
    if (dup) {
      if (dup.status !== 'done') {
        emit({ type: 'error', message: '该问题已提交过，请稍后刷新查看结果' });
        return;
      }
      emit({ type: 'answer-delta', seq: 0, delta: dup.answerMd });
      // C2：回放同样遵守「笔记结果在 answer-done 之前，answer-done 永远最后」
      if (dup.noteWriteStatus === 'written' && dup.noteKey) {
        const indexed = await db.noteIndex.get(dup.noteKey);
        emit({
          type: 'note-written',
          noteKey: dup.noteKey,
          noteTitle: indexed?.title ?? '',
          chatEntryId: dup.noteEntryId ?? dup.id,
        });
      } else if (dup.noteWriteStatus === 'pending' && dup.noteKey) {
        emit({
          type: 'note-write-pending',
          turnId: dup.id,
          noteKey: dup.noteKey,
          pendingCount: await countPendingNoteWrites(dup.noteKey),
        });
      }
      emit({ type: 'answer-done', turnId: dup.id, status: 'done' });
      return;
    }

    // 1. 视频上下文 + 不可变播放快照（§5.2，生成期间不漂移）
    const ctx = await resolveVideoContext();
    if (!ctx) {
      emit({ type: 'error', message: '未检测到 B站视频页，请先在视频播放页提问' });
      return;
    }
    const playbackTime = await getPlaybackTimeSnapshot();
    const snapshot: ChatSnapshot = {
      bvid: ctx.bvid,
      cid: ctx.cid,
      p: ctx.p,
      title: ctx.title,
      playbackTime: playbackTime ?? 0,
      pageUrl: `https://www.bilibili.com/video/${ctx.bvid}${ctx.p > 1 ? `?p=${ctx.p}` : ''}`,
    };

    // 2. 会话 + 话题（连续追问沿用原话题与原始锚点；锚点由面板单独更新）
    const session = await getOrCreateSession(ctx.bvid, ctx.cid);
    let topic: ChatTopic | undefined;
    if (msg.topicId) {
      const found = await getTopic(msg.topicId);
      // P1.2：只接受属于当前会话的话题 —— 陈旧/跨课程的 topicId 一律忽略并新建，
      // 自动纠正，绝不让轮次落到别的话题里
      if (found && found.sessionId === session.id) topic = found;
    }
    if (!topic) {
      topic = await createTopic({
        sessionId: session.id,
        title: msg.question.trim().split('\n')[0].slice(0, 20) || '新话题',
        anchorTime: snapshot.playbackTime,
      });
    }
    const anchorTime = topic.anchorTime;
    const anchoredSnapshot: ChatSnapshot = { ...snapshot, playbackTime: anchorTime };
    // 聊天目标笔记 = 当前分P + 当前笔记风格（noteKey 是文件身份）
    const noteStyle: NoteStyle = isNoteStyle(msg.style) ? msg.style : 'standard';
    const noteKey = makeNoteKey({ bvid: ctx.bvid, cid: ctx.cid, style: noteStyle });

    // 3. 上下文组装（字幕缓存优先，缺则拉一次；§5.3 预算由 prompt 层控制）
    let cues = (await getCachedSubtitle(ctx.bvid, ctx.cid))?.cues;
    if (!cues) {
      try {
        const sub = await getSubtitleCues(ctx.bvid, ctx.cid, { aid: ctx.aid });
        if (sub && sub.cues.length > 0) {
          await saveSubtitle({
            bvid: ctx.bvid,
            cid: ctx.cid,
            lang: sub.track.lan,
            source: sub.track.isAi ? 'ai' : 'human',
            cues: sub.cues,
            fetchedAt: Date.now(),
          });
          cues = sub.cues;
        }
      } catch {
        /* 无字幕：按 none 完整度降级（§5.1） */
      }
    }
    const analysis =
      (await getLatestSummary(ctx.bvid, ctx.cid, msg.style))?.result ?? null;
    // 笔记摘录从文件读取；权限/目录/文件缺失时省略并明确告知（不做 Dexie 正文兜底）
    const noteRead = prefs.privacySendNoteExcerpt
      ? await readChatNote(getBackgroundNoteStore(), noteKey)
      : {};
    const recentTurns = (await listTurnsByTopic(topic.id))
      .filter((t) => t.status === 'done')
      .slice(-6)
      .map((t) => ({ question: t.question, answerMd: t.answerMd }));
    const chatCtx = buildChatContext({
      snapshot: anchoredSnapshot,
      cues,
      analysis,
      noteContent: noteRead.content,
      recentTurns,
      // 数据边界（ABC 混合 · A 默认）：设置页逐源开关控制发给模型的内容
      privacy: {
        sendSubtitles: prefs.privacySendSubtitles,
        sendNoteExcerpt: prefs.privacySendNoteExcerpt,
        sendPlaybackMeta: prefs.privacySendPlaybackMeta,
      },
    });
    emit({
      type: 'context-ready',
      snapshot: anchoredSnapshot,
      completeness: chatCtx.completeness,
      topicId: topic.id,
      ...(prefs.privacySendNoteExcerpt
        ? {
            noteContext: {
              noteKey,
              excerptIncluded: noteRead.content !== undefined,
              ...(noteRead.unavailableReason !== undefined
                ? { reason: noteRead.unavailableReason }
                : {}),
            },
          }
        : {}),
    });

    const profile = await getActiveProfile();
    if (!profile) {
      emit({
        type: 'error',
        message: '尚未配置模型：请先在扩展设置页添加模型服务（baseURL + API Key）',
      });
      return;
    }
    const reasoningEffort = prefs.reasoningEffort ?? profile.reasoningEffort;

    // 联网编排（§5.4）：仅使用当前配置模型的原生 websearch 能力（已知 Provider 查表 + 尝试后检测）
    const webSearchTools = webSearchToolsFor(profile.baseURL);
    const searchPlan = decideSearchPlan(msg.toolMode, webSearchTools !== null);
    if (searchPlan === 'unsupported' && msg.toolMode === 'force') {
      // 强制联网 + Provider 能力未知：不消耗模型调用，直接报硬错误（不降级为仅课程）
      emit({ type: 'error', message: forceWebSearchUnsupportedMessage(profile) });
      return;
    }

    // 4. 落 Turn（streaming；clientRequestId 唯一约束兜底重复提交）
    let turn: ChatTurn;
    try {
      turn = await addTurn({
        clientRequestId: msg.clientRequestId,
        topicId: topic.id,
        question: msg.question,
        answerMd: '',
        anchorTime,
        status: 'streaming',
        noteWriteStatus: 'pending',
        noteKey,
        noteStyle,
      });
    } catch {
      emit({ type: 'error', message: '该问题已提交过，请勿重复发送' });
      return;
    }

    // 5. 流式回答（按 searchPlan 决定是否带模型原生联网 tools）
    let answer = '';
    let seq = 0;
    const messages = buildChatMessages(chatCtx, msg.question);
    /** 单轮流式请求：delta 实时透传给面板，返回结构化结局（含收集到的 tool_calls） */
    const streamRound = async (
      roundMessages: ChatMessage[],
      tools?: unknown[],
    ): Promise<ChatStreamOutcome> => {
      const gen = chatStream({
        baseURL: profile.baseURL,
        apiKey: profile.apiKey,
        model: profile.defaultModel,
        messages: roundMessages,
        signal,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(tools ? { tools } : {}),
      });
      let step = await gen.next();
      while (!step.done) {
        answer += step.value;
        emit({ type: 'answer-delta', seq: seq++, delta: step.value });
        step = await gen.next();
      }
      if (step.value.truncatedByLength || step.value.filtered) {
        console.warn('[bilinote] chat stream finished with', step.value.finishReason);
      }
      return step.value;
    };
    /** 无 tools 的纯文本轮：仍返回 tool_calls 则按「不支持」错误处理（保持旧语义） */
    const streamPlain = async () => {
      const outcome = await streamRound(messages);
      if (outcome.toolCalls.length > 0) {
        throw new LLMError(
          'tool_calls',
          '模型返回了客户端工具调用（tool_calls），当前无法执行',
        );
      }
    };
    try {
      if (searchPlan === 'attempt') {
        // 已知支持联网的 Provider：带 tools 尝试；Kimi 内置 $web_search 走协议循环，
        // 被拒（或返回无法执行的工具）按模式降级/报错
        emit({ type: 'tool-start', kind: 'web_search', provider: profile.name });
        try {
          await runBuiltinToolLoop(messages, webSearchTools ?? undefined, streamRound);
          emit({ type: 'tool-done', kind: 'web_search' });
        } catch (e) {
          const toolUnsupported =
            e instanceof LLMError &&
            (e.kind === 'tool_calls' || looksLikeToolUnsupported(e.status, e.message));
          if (!toolUnsupported) throw e;
          if (msg.toolMode === 'force') {
            const message = forceWebSearchUnsupportedMessage(profile);
            await updateTurn(turn.id, { answerMd: answer, status: 'error', error: message });
            emit({ type: 'error', message });
            return;
          }
          // 自动拓展：提示后仅基于课程重跑同一问题（§6 外部工具失败降级为课程内回答）
          emit({
            type: 'tool-failed',
            kind: 'web_search',
            message: '当前模型不支持联网，已仅基于课程回答',
          });
          answer = '';
          await streamPlain();
        }
      } else {
        if (searchPlan === 'unsupported') {
          // 自动拓展 + Provider 能力未知：不消耗模型调用探测，提示后直接仅课程回答
          emit({
            type: 'tool-failed',
            kind: 'web_search',
            message: '当前模型不支持联网，已仅基于课程回答',
          });
        }
        await streamPlain();
      }
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'aborted') {
        // 取消：保留已生成文本，但不写笔记（§9.7）
        await updateTurn(turn.id, { answerMd: answer, status: 'cancelled' });
        emit({ type: 'answer-done', turnId: turn.id, status: 'cancelled' });
        return;
      }
      const message = errorMessage(e);
      await updateTurn(turn.id, { answerMd: answer, status: 'error', error: message });
      emit({ type: 'error', message });
      return;
    }

    // 6. 完成：剥离可能的思考过程（推理型模型常见）后持久化 Turn → 自动记录（§5.6）
    const { answer: finalAnswer } = stripThinking(answer);
    await updateTurn(turn.id, { answerMd: finalAnswer, status: 'done' });
    await recordStudyEvent({
      key: `qa:${turn.id}`,
      kind: 'qa',
      bvid: session.bvid,
      cid: session.cid,
    });

    // C2：先出笔记写入结果（成功 / 失败 / 跳过无事件），answer-done 永远最后
    if (prefs.chatAutoRecord && session.autoRecord) {
      try {
        const { note, noteKey: writtenKey } = await appendTurnToNote(
          { ...turn, answerMd: finalAnswer },
          ctx,
        );
        await updateTurn(turn.id, {
          noteWriteStatus: 'written',
          noteEntryId: turn.id,
          noteKey: writtenKey,
        });
        await updateSession(session.id, { targetNoteKey: writtenKey });
        broadcastNoteChanged({ noteKey: writtenKey });
        scheduleChatAutoSync(writtenKey);
        emit({
          type: 'note-written',
          noteKey: writtenKey,
          noteTitle: note.title,
          chatEntryId: turn.id,
        });
      } catch (e) {
        if (isDeferrableNoteWriteError(e)) {
          // 目录/权限不可用：回答已保留，先入队等恢复后补写（不回退 Dexie）
          await enqueuePendingNoteWrite({
            noteKey,
            chatEntryId: turn.id,
            turnId: turn.id,
          });
          await updateTurn(turn.id, { noteWriteStatus: 'pending' });
          emit({
            type: 'note-write-pending',
            turnId: turn.id,
            noteKey,
            pendingCount: await countPendingNoteWrites(noteKey),
          });
          // 笔记页按 noteKey 显示待写入数量
          broadcastNoteChanged({ noteKey });
        } else {
          // 笔记写入失败：已完成的回答保留，状态分离（§9.11）
          const message = errorMessage(e);
          await updateTurn(turn.id, { noteWriteStatus: 'failed', error: message });
          emit({ type: 'note-write-failed', turnId: turn.id, message });
        }
      }
    } else {
      await updateTurn(turn.id, { noteWriteStatus: 'skipped' });
    }
    emit({ type: 'answer-done', turnId: turn.id, status: 'done' });
  } catch (e) {
    emit({ type: 'error', message: errorMessage(e) });
  }
}

// ---------- 分析任务注册表（所有权在后台，与端口解耦） ----------

interface AnalysisJob {
  key: string;
  bvid: string;
  p: number;
  style: string;
  raw: Extract<AnalyzePortMsg, { type: 'analyze' }>;
  abort: AbortController;
  /** 订阅者：面板端口；关闭面板只是退订，任务继续跑 */
  subscribers: Set<Browser.runtime.Port>;
  keepAlive: ReturnType<typeof setInterval>;
  /** 最近一次进度事件：新订阅者接管时补发，用于恢复进度条 */
  lastEvent: AnalyzePortEvent | null;
  /** 已真正开跑（false = 排队中） */
  running: boolean;
}

const analysisJobs = new Map<string, AnalysisJob>();

/** 任务记录（chrome.storage.session）：SW 被杀后下次启动据此自动续跑；
 *  浏览器重启后 session 清空，不产生幽灵任务 */
const JOB_RECORDS_KEY = 'bilinoteAnalysisJobRecords';

interface JobRecord {
  key: string;
  bvid: string;
  p: number;
  style: string;
  transcribe?: boolean;
  reasoningEffort?: ReasoningEffort;
  startedAt: number;
}

async function readJobRecords(): Promise<Record<string, JobRecord>> {
  try {
    const got = await browser.storage.session.get(JOB_RECORDS_KEY);
    return (got?.[JOB_RECORDS_KEY] as Record<string, JobRecord>) ?? {};
  } catch (e) {
    // 非扩展环境 / 测试桩没有 session storage；记录到 warn 便于确认续跑为何失效
    console.warn('[bilinote] 读取分析任务记录失败', e);
    return {};
  }
}

async function writeJobRecord(rec: JobRecord): Promise<void> {
  try {
    const all = await readJobRecords();
    all[rec.key] = rec;
    await browser.storage.session.set({ [JOB_RECORDS_KEY]: all });
  } catch (e) {
    // 无 session storage：退化为纯内存任务，SW 被杀后无法续跑
    console.warn('[bilinote] 写入分析任务记录失败，任务将无法跨 SW 重启续跑', e);
  }
}

async function removeJobRecord(key: string): Promise<void> {
  try {
    const all = await readJobRecords();
    if (!(key in all)) return;
    delete all[key];
    await browser.storage.session.set({ [JOB_RECORDS_KEY]: all });
  } catch (e) {
    console.warn('[bilinote] 清除分析任务记录失败', e);
  }
}
/** 全局并发上限：同时在跑的 map-reduce 任务数；其余排队，先到先跑 */
const MAX_CONCURRENT_JOBS = 2;
let runningJobs = 0;
const jobQueue: string[] = [];

function jobKeyOf(bvid: string, p: number, style: string): string {
  return `${bvid}:${p}:${style}`;
}

/** 端口当前订阅的任务 key；未订阅返回 null */
function jobOfPort(port: Browser.runtime.Port): string | null {
  for (const [key, job] of analysisJobs) if (job.subscribers.has(port)) return key;
  return null;
}

function attachToJob(job: AnalysisJob, port: Browser.runtime.Port): void {
  job.subscribers.add(port);
  // 补发最近一次进度，面板重开后进度条不停留在 0
  if (job.lastEvent) {
    try {
      port.postMessage(job.lastEvent);
    } catch {
      job.subscribers.delete(port);
    }
  }
}

function broadcast(job: AnalysisJob, e: AnalyzePortEvent): void {
  job.lastEvent = e;
  for (const sub of job.subscribers) {
    try {
      sub.postMessage(e);
    } catch {
      job.subscribers.delete(sub);
    }
  }
}

function cancelJob(key: string): void {
  const job = analysisJobs.get(key);
  if (!job) return;
  const wasRunning = job.running;
  if (!wasRunning) {
    // 排队中被取消：直接从队列摘除，不必 abort
    const idx = jobQueue.indexOf(key);
    if (idx >= 0) jobQueue.splice(idx, 1);
  }
  job.running = false;
  job.abort.abort();
  clearInterval(job.keepAlive);
  analysisJobs.delete(key);
  void removeJobRecord(key);
  // 取消不依赖 finally：abort 不保证异步体立刻结束，槽位必须当场释放
  if (wasRunning) {
    runningJobs = Math.max(0, runningJobs - 1);
    pumpJobQueue();
  }
  for (const sub of job.subscribers) {
    try {
      sub.postMessage({ type: 'error', message: '已取消', bvid: job.bvid, cid: 0, p: job.p });
    } catch {
      /* 面板已关闭 */
    }
  }
}

function startJob(
  port: Browser.runtime.Port | null,
  raw: Extract<AnalyzePortMsg, { type: 'analyze' }>,
  key: string,
  style: string,
  requestedP: number,
): void {
  const job: AnalysisJob = {
    key,
    bvid: raw.bvid,
    p: requestedP,
    style,
    raw,
    abort: new AbortController(),
    subscribers: new Set(port ? [port] : []),
    // MV3 SW 保活：任务存活期间持续触活，不随端口断开而停止
    keepAlive: setInterval(() => {
      void browser.runtime.getPlatformInfo().catch(() => {});
    }, 20000),
    lastEvent: null,
    running: false,
  };
  analysisJobs.set(key, job);
  void writeJobRecord({
    key,
    bvid: raw.bvid,
    p: requestedP,
    style,
    ...(raw.transcribe ? { transcribe: true } : {}),
    ...(raw.reasoningEffort ? { reasoningEffort: raw.reasoningEffort } : {}),
    startedAt: Date.now(),
  });

  if (runningJobs >= MAX_CONCURRENT_JOBS) {
    jobQueue.push(key);
    broadcast(job, {
      type: 'queued',
      position: jobQueue.length,
      bvid: raw.bvid,
      cid: 0,
      p: requestedP,
    });
    return;
  }
  launchJob(job);
}

/** 队列推进：有槽位就按先来先跑启动下一个 */
function pumpJobQueue(): void {
  while (runningJobs < MAX_CONCURRENT_JOBS && jobQueue.length > 0) {
    const nextKey = jobQueue.shift()!;
    const next = analysisJobs.get(nextKey);
    if (!next) continue;
    launchJob(next);
  }
}

function launchJob(job: AnalysisJob): void {
  const { raw, key, style } = job;
  const requestedP = job.p;
  const signal = job.abort.signal;
  job.running = true;
  runningJobs++;

  void (async () => {
    // C1：终态事件全部绑定视频身份；cid=0 表示视频信息尚未解析（仅极早期错误）
    const scope = { bvid: raw.bvid, cid: 0, p: requestedP };
    const emitScoped = (e: AnalyzePortEvent) => broadcast(job, e);
    try {
      // 先解析视频身份，保证后续所有事件（含「未配置模型」错误）都带完整 scope
      const info = await getVideoInfoCached(raw.bvid);
      await upsertVideo({
        bvid: info.bvid,
        aid: info.aid,
        title: info.title,
        cover: info.cover,
        owner: info.owner,
        duration: info.duration,
        parts: info.pages,
      });
      const p = Math.min(Math.max(1, requestedP), Math.max(1, info.pages.length));
      const page = info.pages[p - 1] ?? info.pages[0];
      if (!page) throw new Error('无法解析视频分P信息');
      const cid = page.cid;
      scope.bvid = info.bvid;
      scope.cid = cid;
      scope.p = p;
      job.bvid = info.bvid;
      job.p = p;
      const duration = page.duration || info.duration;
      const partTitle = info.pages.length > 1 ? page.part : '';

      const profile = await getActiveProfile();
      if (!profile) {
        emitScoped({
          type: 'error',
          message: '尚未配置模型：请先在扩展设置页添加模型服务（baseURL + API Key）',
          ...scope,
        });
        return;
      }
      // C5：缓存键绑定完整模型身份（名称/模型@服务地址）；风格是独立维度
      // 思考程度改变输出，纳入缓存键，避免切换强度后误命中旧结果
      const reasoningEffort = raw.reasoningEffort ?? profile.reasoningEffort;
      const modelId = `${profile.name}/${profile.defaultModel}@${profile.baseURL}${
        reasoningEffort ? `#r=${reasoningEffort}` : ''
      }`;

      if (!raw.force) {
        const cached = await getCachedSummary(raw.bvid, cid, modelId, style as NoteStyle);
        if (cached) {
          const sub = await getCachedSubtitle(raw.bvid, cid);
          emitScoped({
            type: 'done-cached',
            result: cached.result,
            subtitleSource: sub?.source,
            modelId: cached.modelId,
            ...(cached.reasoningEffort
              ? { reasoningEffort: cached.reasoningEffort }
              : {}),
            ...scope,
          });
          return;
        }
      }

      // 字幕（缓存优先，24h）
      const cachedSub = await getCachedSubtitle(raw.bvid, cid);
      let cues = cachedSub?.cues;
      let subtitleSource: SubtitleSource | undefined = cachedSub?.source;
      if (!cues) {
        const sub = await getSubtitleCues(raw.bvid, cid, { aid: info.aid });
        if (!sub || sub.cues.length === 0) {
          if (!raw.transcribe) {
            emitScoped({ type: 'no-subtitle', ...scope });
            return;
          }
          // ---- 语音转写（Beta）：拉音轨 → 上传转写 → 存为字幕缓存，随后走正常分析 ----
          const stt = await getSttConfig();
          if (!stt || !isSttConfig(stt.baseURL, stt.apiKey, stt.model)) {
            emitScoped({
              type: 'error',
              message: '请先在设置页配置语音转写服务（支持 OpenAI 兼容端点与阿里云百炼）',
              ...scope,
            });
            return;
          }
          const sttProvider = stt.provider ?? 'openai';
          const limit = sttLimit(sttProvider, stt.model);
          const emitStage = (stage: TranscribeStage, percent?: number) =>
            emitScoped({
              type: 'transcribe-stage',
              stage,
              ...(percent !== undefined ? { percent } : {}),
              ...scope,
            });
          if (limit.maxDurationSec && duration > limit.maxDurationSec) {
            throw new SttError(
              'audio_too_long',
              `约 ${Math.ceil(duration / 60)} 分钟（上限 ${Math.ceil(limit.maxDurationSec / 60)} 分钟）`,
            );
          }
          const track = await getAudioTrack(raw.bvid, cid, { duration });
          // 估算体积超限：下载前就拒绝，避免白拉几十 MB（Phase 1 仅单文件）
          if (track.sizeMB * 1024 * 1024 > limit.maxBytes) {
            throw new SttError(
              'file_too_large',
              `约 ${track.sizeMB.toFixed(1)}MB（估算，上限 ${Math.round(limit.maxBytes / (1024 * 1024))}MB）`,
            );
          }
          emitStage('download', 0);
          const audio = await downloadAudio(track.url, {
            signal,
            onProgress: (percent) => emitStage('download', percent),
          });
          emitStage('stt');
          const { cues: sttCues, text } = await transcribeAudio({
            provider: sttProvider,
            baseURL: stt.baseURL,
            apiKey: stt.apiKey,
            model: stt.model,
            bytes: audio.bytes,
            filename: track.mimeType === 'video/mp4' ? 'audio.mp4' : 'audio.m4a',
            mimeType: track.mimeType,
            durationSec: duration,
            signal,
          });
          const finalCues =
            sttCues.length > 0
              ? sttCues
              : text
                ? // 端点只回整段文本（无 segments）：降级为覆盖全片的单条 cue
                  [{ start: 0, end: duration, text }]
                : [];
          if (finalCues.length === 0) {
            throw new SttError('bad_response', '转写结果为空（音频可能无声或格式不受支持）');
          }
          emitStage('saving');
          // 写缓存后再分析：下次运行直接命中字幕缓存，不再消耗转写额度
          await saveSubtitle({
            bvid: raw.bvid,
            cid,
            lang: 'stt',
            source: 'stt',
            cues: finalCues,
            fetchedAt: Date.now(),
          });
          cues = finalCues;
          subtitleSource = 'stt';
        } else {
          await saveSubtitle({
            bvid: raw.bvid,
            cid,
            lang: sub.track.lan,
            source: sub.track.isAi ? 'ai' : 'human',
            cues: sub.cues,
            fetchedAt: Date.now(),
          });
          cues = sub.cues;
          subtitleSource = sub.track.isAi ? 'ai' : 'human';
        }
      }

      const prefs = await getPrefs();

      // 可选：弹幕高光作为辅助上下文（F-02，默认关；失败不影响主流程）
      let danmaku: { t: number; text: string }[] | undefined;
      if (prefs.includeDanmaku) {
        try {
          const dm = await getDanmakuSample(cid);
          if (dm.samples.length > 0) danmaku = dm.samples.slice(0, 50);
        } catch {
          /* 弹幕拉取失败不阻塞分析 */
        }
      }

      // 断点续跑：SW 被杀后重跑只补没做完的分段
      const signature = chunkSignature(cues, duration, prefs.contextBudget, modelId, style);
      const resumeSummaries = raw.force
        ? new Map<number, string>()
        : await loadAnalysisChunks(raw.bvid, cid, signature);
      if (resumeSummaries.size > 0) {
        emitScoped({
          type: 'chunk-done',
          index: 0,
          total: 1,
          preview: `断点恢复：已有 ${resumeSummaries.size} 个分段结果`,
          ...scope,
        });
      }

      const result = await summarize({
        cues,
        duration,
        videoTitle: info.title,
        partTitle,
        llm: {
          baseURL: profile.baseURL,
          apiKey: profile.apiKey,
          model: profile.defaultModel,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
        contextBudget: prefs.contextBudget,
        danmaku,
        style: style as NoteStyle,
        ...(raw.force ? {} : { resume: { signature, summaries: resumeSummaries } }),
        onChunkSummary: (index, summary, sig) => {
          void saveAnalysisChunk({
            bvid: raw.bvid,
            cid,
            signature: sig,
            index,
            summary,
            createdAt: Date.now(),
          });
        },
        signal,
        onProgress: (e) => {
          // P1.8：done 不直接透传 —— 先落缓存，成功后才由下方发出（失败则报 error）
          if (e.type === 'done') return;
          emitScoped({ ...e, ...scope });
        },
      });
      // P1.8：先持久化再报完成；缓存写失败 → error 而不是 done
      try {
        await saveSummary({
          bvid: raw.bvid,
          cid,
          modelId,
          style: style as NoteStyle,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          result,
          createdAt: Date.now(),
        });
        // 一次分析 = 一次活动：成功落缓存后追加事件，重分析/换风格各算一次
        await recordStudyEvent({
          key: `analyze:${raw.bvid}:${cid}:${Date.now()}`,
          kind: 'analyze',
          bvid: raw.bvid,
          cid,
        });
      } catch (saveErr) {
        emitScoped({
          type: 'error',
          message: `分析完成，但缓存写入失败：${errorMessage(saveErr)}`,
          ...scope,
        });
        return;
      }
      // 结果已落库：检查点可以清了
      void clearAnalysisChunks(raw.bvid, cid);
      emitScoped({
        type: 'done',
        result,
        subtitleSource,
        modelId,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...scope,
      });
    } catch (e) {
      emitScoped({ type: 'error', message: errorMessage(e), ...scope });
    } finally {
      clearInterval(job.keepAlive);
      // 任务结束：从注册表摘除（结果已落缓存，重开面板走缓存命中）
      if (analysisJobs.get(key) === job) analysisJobs.delete(key);
      void removeJobRecord(key);
      runningJobs = Math.max(0, runningJobs - 1);
      pumpJobQueue();
    }
  })();
}

/** 身份收敛迁移只跑一次：索引旧键 + 聊天/同步引用旧键（幂等，失败不阻断启动） */
let legacyKeyCollapse: Promise<void> | null = null;
function collapseLegacyNoteIdentityOnce(): Promise<void> {
  legacyKeyCollapse ??= (async () => {
    try {
      await collapseLegacyNoteKeys(db.noteIndex);
      await collapseLegacyNoteRefs(db);
    } catch (e) {
      // 索引/库未就绪时下次启动重试；不能影响分析/聊天主链路
      console.warn('[bilinote] 旧笔记身份迁移失败', e);
    }
  })();
  return legacyKeyCollapse;
}

export default defineBackground(() => {
  void collapseLegacyNoteIdentityOnce();
  // 点击工具栏图标打开侧边栏
  void browser.sidePanel
    ?.setPanelBehavior({ openPanelOnActionClick: true })
    ?.catch(() => {});

  // bilivideo CDN 防盗链要求 Referer，而 SW fetch 无法设置该禁改头（会被静默丢弃 → 403），
  // 用 declarativeNetRequest 动态规则补 Referer（语音转写音轨下载依赖）
  void browser.declarativeNetRequest
    ?.updateDynamicRules({
      removeRuleIds: [1001],
      addRules: [
        {
          id: 1001,
          priority: 1,
          action: {
            type: 'modifyHeaders' as const,
            requestHeaders: [
              {
                header: 'Referer',
                operation: 'set' as const,
                value: 'https://www.bilibili.com',
              },
            ],
          },
          condition: {
            urlFilter: '||bilivideo.com',
            resourceTypes: ['xmlhttprequest' as const],
          },
        },
      ],
    })
    ?.catch((e) => console.warn('[bilinote] DNR 注册失败', e));

  // P2：同步防抖/队列只在内存 —— SW 重启后恢复：syncing 归位 pending，pending/error 重新入队
  void rehydrateSyncQueue().catch(() => {});
  // pending 待写队列：SW 启动时尝试补写（权限已恢复则直接落盘）
  void flushPendingNoteWrites().catch(() => {});

  browser.runtime.onMessage.addListener((msg: BgRequest | FileServiceMessage, _sender, sendResponse) => {
    // 发给 offscreen 文件服务的消息不归 background 处理（避免抢答）
    if (isOffscreenMessage(msg)) return;
    (async () => {
      try {
        switch (msg.type) {
          case 'fileRequest': {
            try {
              const data = await sendFileRequest(msg.request);
              sendResponse({ ok: true, data });
            } catch (error) {
              if (!(error instanceof FileServiceError)) throw error;
              // 冲突/权限等文件错误保留 code 与磁盘最新正文，供面板展示
              sendResponse({
                ok: false,
                error: error.message,
                fileError: fileServiceErrorPayload(error),
              });
            }
            return;
          }
          case 'getVideoContext': {
            const ctx = await resolveVideoContext();
            sendResponse({ ok: true, data: ctx });
            return;
          }
          case 'seek': {
            const tabId = await getActiveTabId();
            if (!tabId) throw new Error('找不到活动标签页');
            const res = await browser.tabs.sendMessage(tabId, {
              type: 'seek',
              seconds: msg.seconds,
              p: msg.p,
            });
            sendResponse({ ok: true, data: res });
            return;
          }
          case 'fetchModels': {
            const models = await fetchModels(msg.baseURL, msg.apiKey);
            sendResponse({ ok: true, data: models });
            return;
          }
          case 'testConnection': {
            const latencyMs = await testConnection(
              msg.baseURL,
              msg.apiKey,
              msg.model,
            );
            sendResponse({ ok: true, data: { latencyMs } });
            return;
          }
          case 'sttTest': {
            // 设置页连通性测试：上传 1s 静音 WAV，能拿到 2xx 即视为端点/密钥可用
            const started = Date.now();
            await transcribeAudio({
              provider: msg.provider,
              baseURL: msg.baseURL,
              apiKey: msg.apiKey,
              model: msg.model,
              bytes: buildSilentWav(1),
              filename: 'silence.wav',
              mimeType: 'audio/wav',
              durationSec: 1,
            });
            sendResponse({ ok: true, data: { latencyMs: Date.now() - started } });
            return;
          }
          case 'reportVideoContext': {
            sendResponse({ ok: true, data: null });
            return;
          }
          case 'notionValidateToken': {
            const client = createNotionClient({ token: msg.token });
            const info = await client.validateToken();
            sendResponse({ ok: true, data: info });
            return;
          }
          case 'notionSearchPages': {
            const config = await getNotionConfig();
            if (!config?.token) throw new Error('请先保存 Notion 令牌');
            const client = createNotionClient({ token: config.token });
            const pages = await client.searchPages(msg.query);
            sendResponse({ ok: true, data: pages });
            return;
          }
          case 'notionSyncNote': {
            const mapping = await enqueueSync(msg.noteKey, msg.force);
            sendResponse({ ok: true, data: mapping });
            return;
          }
          case 'notionSyncStatus': {
            const mapping = await getNotionMapping(msg.noteKey);
            sendResponse({ ok: true, data: mapping ?? null });
            return;
          }
          case 'connectorTest': {
            const connector = buildConnector(msg.profile);
            const result = await connector.testConnection();
            sendResponse({ ok: true, data: result });
            return;
          }
          case 'imaListKnowledgeBases': {
            const knowledgeBases = await listImaKnowledgeBases({
              clientId: msg.clientId,
              apiKey: msg.apiKey,
            });
            sendResponse({ ok: true, data: knowledgeBases });
            return;
          }
          case 'yuqueListKnowledgeBases': {
            const knowledgeBases = await listYuqueKnowledgeBases({
              token: msg.token,
              host: msg.host,
            });
            sendResponse({ ok: true, data: knowledgeBases });
            return;
          }
          case 'connectorList': {
            const profiles = await listConnectorProfiles();
            const activeId = (await getActiveConnectorProfileId()) ?? profiles[0]?.id;
            const lastSync: Record<
              string,
              { syncStatus: string; lastSyncedAt: number; error?: string } | null
            > = {};
            for (const p of profiles) {
              if (p.kind === 'notion') {
                const rows = await db.notionMappings.toArray();
                const latest = rows.sort((a, b) => b.lastSyncedAt - a.lastSyncedAt)[0];
                lastSync[p.id] = latest
                  ? {
                      syncStatus: latest.syncStatus,
                      lastSyncedAt: latest.lastSyncedAt,
                      error: latest.error,
                    }
                  : null;
              } else {
                const latest = await getLatestConnectorSync(p.id);
                lastSync[p.id] = latest
                  ? {
                      syncStatus: latest.syncStatus,
                      lastSyncedAt: latest.lastSyncedAt,
                      error: latest.error,
                    }
                  : null;
              }
            }
            sendResponse({ ok: true, data: { profiles, activeId, lastSync } });
            return;
          }
          case 'connectorSyncStatus': {
            const row = await getTargetSyncRow(msg.noteKey);
            sendResponse({ ok: true, data: row });
            return;
          }
          case 'noteSaved': {
            await maybeAutoSync(msg.noteKey);
            // 目录权限已恢复 / 面板保存成功：尝试补写待写队列
            await flushPendingNoteWrites();
            sendResponse({ ok: true, data: null });
            return;
          }
          case 'flushPendingNoteWrites': {
            sendResponse({ ok: true, data: await flushPendingNoteWrites() });
            return;
          }
          case 'bindingChanged': {
            sendResponse({ ok: true, data: null });
            return;
          }
          case 'getAnalysisJob': {
            const style = isNoteStyle(msg.style) ? msg.style : 'standard';
            const job = analysisJobs.get(jobKeyOf(msg.bvid, msg.p || 1, style));
            sendResponse({ ok: true, data: job ? { p: job.p, style: job.style } : null });
            return;
          }
          case 'getPlaybackTime': {
            const t = await getPlaybackTimeSnapshot();
            sendResponse({ ok: true, data: t });
            return;
          }
          case 'chatGetState': {
            const session = (await getSessionByVideo(msg.bvid, msg.cid)) ?? null;
            const topics = session ? await listTopics(session.id) : [];
            const turnsByTopic: Record<string, ChatTurn[]> = {};
            for (const t of topics) turnsByTopic[t.id] = await listTurnsByTopic(t.id);
            const summary = await getLatestSummary(msg.bvid, msg.cid);
            const sub = summary ? undefined : await getCachedSubtitle(msg.bvid, msg.cid);
            const payload: ChatStatePayload = {
              session,
              topics,
              turnsByTopic,
              completeness: detectCompleteness(sub?.cues, summary?.result ?? null),
              pendingNoteWriteCounts: await countPendingNoteWritesByNoteKey(),
            };
            sendResponse({ ok: true, data: payload });
            return;
          }
          case 'chatUpdateTopicAnchor': {
            const topic = await getTopic(msg.topicId);
            if (!topic) {
              sendResponse({ ok: false, error: '话题不存在' });
              return;
            }
            const seconds = await getPlaybackTimeSnapshot();
            if (seconds === null || seconds === undefined) {
              sendResponse({ ok: false, error: '当前不在 B站视频页，无法读取播放进度' });
              return;
            }
            await updateTopic(topic.id, { anchorTime: seconds });
            sendResponse({ ok: true, data: { anchorTime: seconds } });
            return;
          }
          case 'chatUndo': {
            await removeTurnFromNote(msg.turnId, 'undone');
            sendResponse({ ok: true, data: null });
            return;
          }
          case 'chatSkip': {
            await removeTurnFromNote(msg.turnId, 'skipped');
            sendResponse({ ok: true, data: null });
            return;
          }
          case 'chatRerecord': {
            const turn = await getTurn(msg.turnId);
            if (!turn) throw new Error('问答不存在');
            if (turn.status !== 'done') throw new Error('仅完整回答可以重新记录');
            const topic = await getTopic(turn.topicId);
            const session = topic ? await getSession(topic.sessionId) : undefined;
            if (!session) throw new Error('课程会话不存在');
            const ctx = await resolveVideoContext();
            if (!ctx) throw new Error('未检测到 B站视频页，无法定位课程笔记');
            if (ctx.bvid !== session.bvid || ctx.cid !== session.cid) {
              throw new Error('请先切换到该问答所属的课程视频，再重新记录');
            }
            const { note, noteKey } = await appendTurnToNote(turn, ctx);
            await deletePendingNoteWrite(turn.id);
            await updateTurn(turn.id, {
              noteWriteStatus: 'written',
              noteEntryId: turn.id,
              noteKey,
            });
            await updateSession(session.id, { targetNoteKey: noteKey });
            broadcastNoteChanged({ noteKey });
            scheduleChatAutoSync(noteKey);
            sendResponse({
              ok: true,
              data: {
                noteTitle: note.title,
              },
            });
            return;
          }
          case 'chatSetAutoRecord': {
            const session = await getOrCreateSession(msg.bvid, msg.cid);
            await updateSession(session.id, { autoRecord: msg.value });
            sendResponse({ ok: true, data: null });
            return;
          }
          default:
            sendResponse({ ok: false, error: 'unknown message' });
        }
      } catch (e) {
        sendResponse({ ok: false, error: errorMessage(e) });
      }
    })();
    return true; // 异步 sendResponse
  });

  // SW 重启（被杀 / 被唤醒）后：把上次未完成的任务按检查点自动续跑
  void (async () => {
    const recs = await readJobRecords();
    for (const rec of Object.values(recs)) {
      if (analysisJobs.has(rec.key)) continue;
      const raw = {
        type: 'analyze' as const,
        bvid: rec.bvid,
        p: rec.p,
        style: isNoteStyle(rec.style) ? rec.style : 'standard',
        force: false,
        ...(rec.transcribe ? { transcribe: true } : {}),
        ...(rec.reasoningEffort ? { reasoningEffort: rec.reasoningEffort } : {}),
      };
      startJob(null, raw, rec.key, raw.style, rec.p);
    }
  })();

  // ---- 分析任务（后台所有权）：关面板不中止，重开面板可接管 ----
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== ANALYZE_PORT) return;

    // 面板关闭 = 退订，不是取消：任务继续跑，重开面板可 attach 接管
    port.onDisconnect.addListener(() => {
      for (const job of analysisJobs.values()) job.subscribers.delete(port);
    });

    port.onMessage.addListener((raw: AnalyzePortMsg) => {
      if (raw.type === 'cancel') {
        const key = jobOfPort(port);
        if (key) cancelJob(key);
        return;
      }
      if (raw.type === 'attach') {
        const style = isNoteStyle(raw.style) ? raw.style : 'standard';
        const job = analysisJobs.get(jobKeyOf(raw.bvid, raw.p || 1, style));
        if (job) {
          attachToJob(job, port);
        } else {
          // 竞态兜底：面板探测到有 job → 连接端口 → 发 attach 之间，任务可能已结束。
          // 不回事件面板会卡在「正在恢复进度…」，这里显式告知无任务可接管。
          try {
            port.postMessage({ type: 'attach-miss', bvid: raw.bvid, cid: 0, p: raw.p || 1 });
          } catch {
            /* 面板已关闭 */
          }
        }
        return;
      }
      if (raw.type !== 'analyze') return;

      const style = isNoteStyle(raw.style) ? raw.style : 'standard';
      const p = raw.p || 1;
      const key = jobKeyOf(raw.bvid, p, style);
      const existing = analysisJobs.get(key);
      if (existing) {
        if (!raw.force) {
          // 同参数重复点：不重启，直接接管已在跑的任务
          attachToJob(existing, port);
          return;
        }
        cancelJob(key);
      }
      startJob(port, raw, key, style, p);
    });
  });

  // ---- AI Chat 流式端口（讨论稿 §7.2）----
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== CHAT_PORT) return;

    let abort: AbortController | null = null;
    // MV3 SW 保活：长流期间定时触活
    const keepAlive = setInterval(() => {
      void browser.runtime.getPlatformInfo().catch(() => {});
    }, 20000);
    port.onDisconnect.addListener(() => {
      clearInterval(keepAlive);
      abort?.abort();
    });

    port.onMessage.addListener((raw: ChatPortMsg) => {
      if (raw.type === 'cancel') {
        abort?.abort();
        return;
      }
      if (raw.type !== 'ask') return;
      // 每个 Session 同时只生成 1 个回答（§5.4）：新 ask 先打断上一轮
      abort?.abort();
      abort = new AbortController();
      void handleChatAsk(port, raw, abort.signal);
    });
  });
});
