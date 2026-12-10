/** Side Panel 主界面：课程 / 对话 / 笔记 / 我的 四 Tab + 顶部 CourseContextBar（讨论稿 §6） */
import { useCallback, useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import { errorMessage as errorUserMessage } from '../../lib/errorMessage';
import TimestampLink from '../../components/TimestampLink';
import Tabs, { type TabItem } from '../../components/Tabs';
import ChatView from './ChatView';
import NotesView from './NotesView';
import ProfileView from './ProfileView';
import {
  Badge,
  Button,
  Card,
  ProgressBar,
  SectionTitle,
  type BadgeTone,
} from '../../components/ui';
import {
  CircleCheckBigIcon,
  ClapperboardIcon,
  CheckIcon,
  FileTextIcon,
  LightbulbIcon,
  ListTreeIcon,
  OctagonXIcon,
  RefreshCwIcon,
  SettingsIcon,
  SparklesIcon,
  TriangleAlertIcon,
  ZapIcon,
} from '../../components/icons';
import { formatTimestamp } from '../../lib/types';
import {
  getCachedSummaryByStyle,
  getPrefs,
  getVideo,
  setPrefs,
  type SubtitleSource,
} from '../../lib/storage';
import {
  addDismissedNotice,
  detectExternalNotes,
  ensureTrashCleanup,
  noteStore,
  listHistoryConflicts,
  makeNoteKey,
  prepareManualSync,
  rescanNotesDirectory,
  resolveHistoryConflictEntry,
  type HistoryConflict,
  type HistoryConflictChoice,
  resolveNoteAccess,
  type ExternalNoteState,
  type NoteAccess,
  type NoteRecord,
  type NoteRef,
  loadDismissedNotices,
} from '../../lib/notes';
import {
  canWriteNotes as canWriteNotesDirectory,
  loadBindingDir,
  pickBindingDirectory,
  reauthorizeBinding,
  requestBindingPermission,
  resolveBindingState,
  saveBindingCandidate,
  saveBindingDir,
  type BindingStatus,
} from '../../lib/notes/bindingDir';
import { createPanelFileService } from '../../lib/notes/panelFileService';
import {
  countPendingNoteWritesByNoteKey,
  type PendingNoteWriteCounts,
} from '../../lib/notes/pendingWrites';
import {
  ANALYZE_PORT,
  type AnalyzePortEvent,
  type ChatStatePayload,
  type VideoContextInfo,
} from '../../lib/messages';
import type { TargetSyncRow } from '../../lib/connectors';
import type { Completeness } from '../../lib/chat';
import {
  effortFromModelId,
  REASONING_EFFORT_OPTIONS,
  reasoningEffortLabel,
  type ReasoningEffort,
} from '../../lib/llm';
import { hasQaSection, mergeCourseIntoNote } from '../../lib/chat';
import {
  analysisToMarkdown,
  canSaveAnalysisToVideo,
  NOTE_STYLES,
  type AnalysisResult,
  type NoteStyle,
  type VideoIdentity,
} from '../../lib/summarize';
import type { VisualBlock } from '../../lib/summarize/types';
import RichText from '../../components/RichText';
import SectionPoints from '../../components/SectionPoints';

type Status =
  | 'loading'
  | 'no-video'
  | 'ready'
  | 'analyzing'
  | 'done'
  | 'no-subtitle'
  | 'error';

type TabKey = 'course' | 'chat' | 'notes' | 'profile';

const TABS: TabItem<TabKey>[] = [
  { key: 'course', label: '课程' },
  { key: 'chat', label: '对话' },
  { key: 'notes', label: '笔记' },
  { key: 'profile', label: '我的' },
];

/** 上下文完整度徽章（讨论稿 §5.1 / §6 CourseContextBar） */
function completenessBadge(c: Completeness): { text: string; tone: BadgeTone } {
  switch (c) {
    case 'full':
      return { text: '完整分析', tone: 'brand' };
    case 'partial':
      return { text: '局部字幕', tone: 'warning' };
    default:
      return { text: '无字幕', tone: 'danger' };
  }
}

interface ProgressState {
  text: string;
  streamText: string;
  /** 真实进度百分比（chunk 阶段 0–90，reduce 封顶 95，完成即 100） */
  pct: number;
}

/** 错误类型只通过 kind / userMessage 暴露；UI 不解析错误子类与内部 message */
function errorKind(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('kind' in error)) return undefined;
  const kind = (error as { kind?: unknown }).kind;
  return typeof kind === 'string' ? kind : undefined;
}

/** 笔记文件读不到（权限/目录不可用）时的统一提示：详情仍可按索引元数据打开 */
function notesUnavailableMessage(error: unknown): string {
  return `笔记文件暂不可读，仅显示索引元数据（${errorUserMessage(error)}）。请到设置页重新授权或重新绑定笔记目录后再编辑。`;
}

/** CAS 冲突的最新内容：冲突错误用 kind === 'conflict' + latest 暴露 */
function conflictOf(error: unknown): NoteRecord | undefined {
  return errorKind(error) === 'conflict'
    ? (error as { latest?: NoteRecord }).latest
    : undefined;
}

/** 单个视频（bvid+cid+风格）的分析视图状态：每个视频各存一份，互不覆盖 */
interface AnalysisView {
  status: Exclude<Status, 'loading' | 'no-video'>;
  result: AnalysisResult | null;
  resultId: VideoIdentity | null;
  cached: boolean;
  /** 产出该结果的模型（含服务地址；缓存行的 modelId 可能带 #r= 后缀） */
  cachedModel: string;
  /** 产出该结果时的思考程度；空 = 跟随模型配置 */
  cachedEffort: ReasoningEffort | '';
  subtitleSource: SubtitleSource | null;
  error: string;
  progress: ProgressState;
}

const EMPTY_VIEW: AnalysisView = {
  status: 'ready',
  result: null,
  resultId: null,
  cached: false,
  cachedModel: '',
  cachedEffort: '',
  subtitleSource: null,
  error: '',
  progress: { text: '', streamText: '', pct: 0 },
};

/** 视图键：同一视频的不同风格、不同分P 各自独立 */
function viewKeyOf(id: { bvid: string; cid: number }, style: NoteStyle): string {
  return `${id.bvid}:${id.cid}:${style}`;
}

function bindingStateMessage(status: BindingStatus): string {
  const name = status.directoryName ?? '所选目录';
  switch (status.state) {
    case 'granted':
      return '';
    case 'needs-permission':
      return `「${name}」的读写权限未授予，无法读取笔记文件。请在设置页重新授权，或重新选择目录。`;
    case 'denied':
      return `你已拒绝「${name}」的读写权限。请重新选择目录。`;
    case 'unavailable':
      return `「${name}」不可用（可能已被移动或删除）。请重新选择目录。`;
    case 'unconfigured':
      return '尚未选择笔记目录。';
  }
}

export default function App() {
  const [ctx, setCtx] = useState<VideoContextInfo | null>(null);
  /** 首次 getVideoContext 返回后置 true：区分「还没探测」与「确认无视频页」 */
  const [ctxProbed, setCtxProbed] = useState(false);
  /** 分析视图按视频隔离：切走视频不会把 A 的「正在解析」显示在 B 上，A 可继续后台跑 */
  const [views, setViews] = useState<Record<string, AnalysisView>>({});
  /** 视图镜像：端口断开回调里判断「是否仍在 analyzing」用 */
  const viewsRef = useRef<Record<string, AnalysisView>>({});
  viewsRef.current = views;
  const portsRef = useRef(new Map<string, Browser.runtime.Port>());
  const ctxRef = useRef<VideoContextInfo | null>(null);
  ctxRef.current = ctx;

  // ---- 笔记（F-05）----
  const [notes, setNotes] = useState<NoteRecord[]>([]);
  /** noteKey → 待补写数量（聊天回答因权限缺失暂未落盘） */
  const [pendingWriteCounts, setPendingWriteCounts] = useState<PendingNoteWriteCounts>({});
  const [noteAccess, setNoteAccess] = useState<NoteAccess | null>(null);
  /** 重新绑定目录（清空数据/换机器后恢复）：扫描进度与结果提示 */
  const [rebindBusy, setRebindBusy] = useState(false);
  const [rebindProgress, setRebindProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [rebindMessage, setRebindMessage] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [activeNoteKey, setActiveNoteKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [savedDraft, setSavedDraft] = useState('');
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncInfo, setSyncInfo] = useState<TargetSyncRow | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  /** 笔记区内联提示（身份守卫拦截 / CAS 冲突刷新 / 写盘失败）；带 key 的提示可按问题身份持久关闭 */
  const [noteNoticeState, setNoteNoticeState] = useState<{ text: string; key?: string }>({
    text: '',
  });
  const setNoteNotice = useCallback((text: string) => {
    setNoteNoticeState({ text });
  }, []);
  const setKeyedNoteNotice = useCallback((text: string, key: string) => {
    setNoteNoticeState({ text, key });
  }, []);
  /** 用户关闭过的「问题型」提示（跨会话）；纯操作反馈不写这里 */
  const [dismissedNotices, setDismissedNotices] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadDismissedNotices()
      .then((keys) => {
        if (!cancelled) setDismissedNotices(keys);
      })
      .catch(() => {
        if (!cancelled) setDismissedNotices(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, []);
  // 带 key 的提示在关闭集合读回前先不显示，避免已关闭的横幅闪一下
  const noteNotice =
    noteNoticeState.key && (dismissedNotices === null || dismissedNotices.has(noteNoticeState.key))
      ? ''
      : noteNoticeState.text;
  const dismissNoteNotice = useCallback(() => {
    const key = noteNoticeState.key;
    setNoteNoticeState({ text: '' });
    if (!key) return;
    setDismissedNotices((prev) => new Set(prev ?? []).add(key));
    void addDismissedNotice(key).catch(() => {});
  }, [noteNoticeState.key]);
  /**
   * 保存冲突：文件在手写者读取后被外部改过。草稿原样保留，等用户选择
   * 「重新加载文件」（默认，文件赢）或「用我的版本覆盖」（旧文件进 .history/）。
   */
  const [noteConflict, setNoteConflict] = useState<{ latest?: NoteRecord } | null>(
    null,
  );
  /** 打开笔记时发现索引落后于文件（外部改过）：提示可重新加载 */
  const [indexStale, setIndexStale] = useState(false);
  /** 存笔记成功后的轻提示（含「查看笔记」入口） */
  const [saveToast, setSaveToast] = useState<{
    text: string;
    noteRef?: NoteRef;
    tone?: 'success' | 'error';
  } | null>(null);
  const saveToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (saveToastTimer.current) clearTimeout(saveToastTimer.current);
    },
    [],
  );

  // ---- 笔记风格 / 内容字号 ----
  const [style, setStyle] = useState<NoteStyle>('standard');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | ''>('');
  const [contentScale, setContentScale] = useState(13);
  const [allNotes, setAllNotes] = useState<NoteRecord[] | null>(null);
  /** 外部文件变化（重复 noteKey / 文件缺失 / blocks 可能过期）：打开笔记页时扫描 */
  const [externalIssues, setExternalIssues] = useState<ExternalNoteState[]>([]);
  const [historyConflicts, setHistoryConflicts] = useState<HistoryConflict[]>([]);

  // ---- 当前视频的分析视图（按 视频+分P+风格 隔离） ----
  const currentKey = ctx && style ? viewKeyOf(ctx, style) : null;
  const view = (currentKey && views[currentKey]) || EMPTY_VIEW;
  const status: Status = !ctxProbed ? 'loading' : !ctx ? 'no-video' : view.status;
  const {
    result,
    resultId,
    cached,
    cachedModel,
    cachedEffort,
    subtitleSource,
    error,
    progress,
  } = view;

  const patchAt = useCallback(
    (key: string | null, fn: (v: AnalysisView) => AnalysisView) => {
      if (!key) return;
      setViews((prev) => ({ ...prev, [key]: fn(prev[key] ?? EMPTY_VIEW) }));
    },
    [],
  );
  /** 当前视频视图的写入器；analyze 里用捕获的 key，避免切视频后写错对象 */
  const updater = <T,>(key: string | null, field: keyof AnalysisView) =>
    (u: T | ((prev: T) => T)) =>
      patchAt(key, (v) => {
        const prev = v[field] as T;
        return { ...v, [field]: typeof u === 'function' ? (u as (p: T) => T)(prev) : u };
      });
  const setStatus = updater<AnalysisView['status']>(currentKey, 'status');
  const setResult = updater<AnalysisResult | null>(currentKey, 'result');
  const setResultId = updater<VideoIdentity | null>(currentKey, 'resultId');
  const setCached = updater<boolean>(currentKey, 'cached');
  const setCachedModel = updater<string>(currentKey, 'cachedModel');
  const setSubtitleSource = updater<SubtitleSource | null>(currentKey, 'subtitleSource');
  const setError = updater<string>(currentKey, 'error');
  const setProgress = updater<ProgressState>(currentKey, 'progress');
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const savedDraftRef = useRef(savedDraft);
  savedDraftRef.current = savedDraft;
  const activeNoteKeyRef = useRef(activeNoteKey);
  activeNoteKeyRef.current = activeNoteKey;
  const noteConflictRef = useRef(noteConflict);
  noteConflictRef.current = noteConflict;
  const noteAccessRef = useRef(noteAccess);
  noteAccessRef.current = noteAccess;
  /** 当前加载笔记的修订号（CAS），加载/保存成功/冲突刷新时同步 */
  const noteRevRef = useRef(1);
  /** 当前加载笔记的 contentHash（文件 CAS），Dexie 模式下为 undefined */
  const noteHashRef = useRef<string | undefined>(undefined);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 笔记页数据源：有视频看当前视频，无视频看全部（含 Dexie 迁移预览） */
  const noteSource = ctx ? notes : allNotes;
  const activeNote = noteSource?.find((n) => n.noteKey === activeNoteKey);
  const refreshContext = useCallback(async () => {
    try {
      const resp = await browser.runtime.sendMessage({ type: 'getVideoContext' });
      const next = (resp?.data ?? null) as VideoContextInfo | null;
      const prev = ctxRef.current;
      setCtx(next);
      setCtxProbed(true);
      // 切视频不再动视图状态：每个视频（+分P+风格）的进度各自保活，切回即可见
      if (prev?.bvid !== next?.bvid || prev?.cid !== next?.cid) setNoteNotice('');
    } catch {
      setCtxProbed(true);
    }
  }, []);

  useEffect(() => {
    void refreshContext();
    const timer = setInterval(() => void refreshContext(), 1500);
    return () => clearInterval(timer);
  }, [refreshContext]);

  useEffect(() => {
    void getPrefs().then((p) => {
      setStyle(p.defaultStyle);
      setReasoningEffort(p.reasoningEffort ?? '');
      setContentScale(p.contentScale);
    });
  }, []);

  // 进入视频 / 切换风格：自动展示该风格最近一次缓存结果，无需再点「一键分析」。
  // 该视频正在分析时不覆盖它的进度。
  useEffect(() => {
    const c = ctx;
    if (!c) return;
    const key = viewKeyOf(c, style);
    let cancelled = false;
    void (async () => {
      const row = await getCachedSummaryByStyle(c.bvid, c.cid, style);
      if (cancelled) return;
      patchAt(key, (v) => {
        if (v.status === 'analyzing') return v;
        // 已经拿到结果（刚跑完或缓存命中）就不用重读，避免把「分析完成」误标成「缓存结果」
        if (v.status === 'done' && v.result) return v;
        if (row) {
          return {
            ...v,
            status: 'done',
            result: row.result,
            resultId: { bvid: c.bvid, cid: c.cid, p: c.p },
            cached: true,
            cachedModel: row.modelId,
            cachedEffort: row.reasoningEffort ?? effortFromModelId(row.modelId) ?? '',
          };
        }
        return {
          ...v,
          status: 'ready',
          result: null,
          resultId: null,
          cached: false,
          cachedModel: '',
          cachedEffort: '',
        };
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [ctx?.bvid, ctx?.cid, style, patchAt]);

  useEffect(
    () => () => {
      for (const p of portsRef.current.values()) p.disconnect();
      portsRef.current.clear();
    },
    [],
  );

  // 面板重开 / 切回该视频：后台可能仍在跑，接管进度（不重启任务）
  useEffect(() => {
    const c = ctx;
    if (!c) return;
    const key = viewKeyOf(c, style);
    let cancelled = false;
    void (async () => {
      try {
        const resp = await browser.runtime.sendMessage({
          type: 'getAnalysisJob',
          bvid: c.bvid,
          p: c.p,
          style,
        });
        if (cancelled || !resp?.ok || !resp.data) return;
        if (portsRef.current.has(key)) return;
        patchAt(key, (v) => ({
          ...v,
          status: 'analyzing',
          progress: { text: '正在恢复进度…', streamText: '', pct: 0 },
        }));
        const port = connectJobPort(key, c);
        port.postMessage({ type: 'attach', bvid: c.bvid, p: c.p, style });
      } catch {
        /* 后台未就绪 */
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在视频/风格切换时探测一次
  }, [ctx?.bvid, ctx?.cid, style]);

  /** 连接该视频的分析端口并接好事件（不发送任何指令）；分析开始时复用同一个端口 */
  const connectJobPort = (key: string, c: VideoContextInfo) => {
    const old = portsRef.current.get(key);
    old?.disconnect();
    const port = browser.runtime.connect({ name: ANALYZE_PORT });
    portsRef.current.set(key, port);
    // 写入器捕获 key：即使用户切走视频，进度也只落回发起分析的那个视频
    const setVStatus = updater<AnalysisView['status']>(key, 'status');
    const setVResult = updater<AnalysisResult | null>(key, 'result');
    const setVResultId = updater<VideoIdentity | null>(key, 'resultId');
    const setVCached = updater<boolean>(key, 'cached');
    const setVCachedModel = updater<string>(key, 'cachedModel');
    const setVCachedEffort = updater<ReasoningEffort | ''>(key, 'cachedEffort');
    const setVSubtitleSource = updater<SubtitleSource | null>(key, 'subtitleSource');
    const setVError = updater<string>(key, 'error');
    const setVProgress = updater<ProgressState>(key, 'progress');
    const close = () => {
      if (portsRef.current.get(key) === port) portsRef.current.delete(key);
      port.disconnect();
    };
    // C1：done/done-cached 携带 {bvid, cid, p}，记入结果身份；旧后台缺省时回退到发起时的上下文
    const captureResultId = (e: AnalyzePortEvent) => {
      const id = e as { bvid?: string; cid?: number; p?: number };
      setVResultId({ bvid: id.bvid ?? c.bvid, cid: id.cid ?? c.cid, p: id.p ?? c.p });
    };
    port.onMessage.addListener((e: AnalyzePortEvent) => {
      // 同一视频的端口事件一律接受：视图已按视频隔离，不再需要「当前页身份」过滤
      switch (e.type) {
        case 'chunk-start':
          setVProgress((p) => ({
            ...p,
            text: `正在分析片段 ${e.index + 1}/${e.total}…`,
            pct: Math.min(95, Math.round((e.index / e.total) * 90)),
          }));
          break;
        case 'chunk-done':
          setVProgress((p) => ({
            ...p,
            text: `片段 ${e.index + 1}/${e.total} 完成：${e.preview}`,
            pct: Math.min(95, Math.round(((e.index + 1) / e.total) * 90)),
          }));
          break;
        case 'reduce-start':
          setVProgress((p) => ({ ...p, text: '正在生成课程大纲…', pct: 95 }));
          break;
        case 'reduce-delta':
          setVProgress((p) => ({ ...p, streamText: e.text }));
          break;
        case 'transcribe-stage':
          // STT 阶段进度：download 有真实百分比；stt / saving 为不定进度（保留当前进度条）
          setVProgress((p) => ({
            ...p,
            text:
              e.stage === 'download'
                ? `下载音频 ${Math.round(e.percent ?? 0)}%…`
                : e.stage === 'stt'
                  ? '语音转写中…'
                  : '写入字幕缓存…',
            ...(e.stage === 'download' && typeof e.percent === 'number'
              ? { pct: e.percent }
              : {}),
          }));
          break;
        case 'done':
          captureResultId(e);
          setVSubtitleSource(e.subtitleSource ?? null);
          setVCachedModel(e.modelId ?? '');
          setVCachedEffort(e.reasoningEffort ?? effortFromModelId(e.modelId) ?? '');
          setVResult(e.result);
          setVStatus('done');
          close();
          break;
        case 'done-cached':
          captureResultId(e);
          setVSubtitleSource(e.subtitleSource ?? null);
          setVCachedModel(e.modelId ?? '');
          setVCachedEffort(e.reasoningEffort ?? effortFromModelId(e.modelId) ?? '');
          setVResult(e.result);
          setVCached(true);
          setVStatus('done');
          close();
          break;
        case 'no-subtitle':
          setVStatus('no-subtitle');
          close();
          break;
        case 'error':
          setVError(e.message);
          setVStatus('error');
          close();
          break;
        case 'queued':
          setVProgress((p) => ({
            ...p,
            text: `排队中（前面还有 ${Math.max(0, e.position - 1)} 个任务）…`,
            pct: 0,
          }));
          break;
        case 'attach-miss':
          // 任务在 attach 前已结束：落库的缓存可能刚写入，读回来展示；没有则回到 ready
          patchAt(key, () => ({ ...EMPTY_VIEW, status: 'ready' }));
          void getCachedSummaryByStyle(c.bvid, c.cid, style).then((row) => {
            if (row) {
              patchAt(key, () => ({
                ...EMPTY_VIEW,
                status: 'done',
                result: row.result,
                resultId: { bvid: c.bvid, cid: c.cid, p: c.p },
                cached: true,
                cachedModel: row.modelId,
                cachedEffort: row.reasoningEffort ?? effortFromModelId(row.modelId) ?? '',
              }));
            }
          });
          close();
          break;
      }
    });
    port.onDisconnect.addListener(() => {
      if (portsRef.current.get(key) !== port) return;
      portsRef.current.delete(key);
      // 正常终态（done/error/取消）断开时视图已不是 analyzing，无需处理
      if (viewsRef.current[key]?.status !== 'analyzing') return;

      // 非终态断开（SW 被回收 / 崩溃）：后台可能已自动续跑，先探测再接管；
      // 探测若干次仍无任务，才回落到 ready + 读缓存（不再卡在「正在分析」）。
      const settle = (attempt: number): void => {
        if (portsRef.current.has(key)) return;
        void browser.runtime
          .sendMessage({ type: 'getAnalysisJob', bvid: c.bvid, p: c.p, style })
          .then((resp) => {
            if (portsRef.current.has(key)) return;
            if (resp?.ok && resp.data) {
              patchAt(key, (v) => ({
                ...v,
                status: 'analyzing',
                progress: { text: '正在恢复进度…', streamText: '', pct: 0 },
              }));
              const again = connectJobPort(key, c);
              again.postMessage({ type: 'attach', bvid: c.bvid, p: c.p, style });
              return;
            }
            if (attempt < 8) {
              setTimeout(() => settle(attempt + 1), 800);
              return;
            }
            // 后台确实没有任务：回落
            patchAt(key, (v) => ({ ...EMPTY_VIEW, status: 'ready' }));
            void getCachedSummaryByStyle(c.bvid, c.cid, style).then((row) => {
              if (!row) return;
              patchAt(key, (v) =>
                v.status === 'done' && v.result
                  ? v
                  : {
                      ...EMPTY_VIEW,
                      status: 'done',
                      result: row.result,
                      resultId: { bvid: c.bvid, cid: c.cid, p: c.p },
                      cached: true,
                      cachedModel: row.modelId,
                      cachedEffort:
                        row.reasoningEffort ?? effortFromModelId(row.modelId) ?? '',
                    },
              );
            });
          })
          .catch(() => {
            if (attempt < 8) setTimeout(() => settle(attempt + 1), 800);
          });
      };
      settle(0);
    });
    return port;
  };

  const analyze = (force: boolean, transcribe = false) => {
    const c = ctxRef.current;
    if (!c) return;
    const key = viewKeyOf(c, style);
    patchAt(key, () => ({
      ...EMPTY_VIEW,
      status: 'analyzing',
      progress: {
        text: transcribe ? '准备语音转写…' : '准备中…',
        streamText: '',
        pct: 0,
      },
    }));
    const port = connectJobPort(key, c);
    port.postMessage({
      type: 'analyze',
      bvid: c.bvid,
      p: c.p,
      force,
      style,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(transcribe ? { transcribe: true } : {}),
    });
  };

  const cancel = () => {
    if (currentKey) {
      const port = portsRef.current.get(currentKey);
      port?.postMessage({ type: 'cancel' });
      port?.disconnect();
      portsRef.current.delete(currentKey);
    }
    patchAt(currentKey, (v) => ({ ...v, status: 'ready', progress: EMPTY_VIEW.progress }));
  };

  /** 非视频页的笔记跳转：新标签打开 B站并按分P与 ?t= 定位 */
  const openAt = (bvid: string, cid: number, seconds: number) => {
    void (async () => {
      const video = await getVideo(bvid).catch(() => undefined);
      const idx = video?.parts.findIndex((part) => part.cid === cid) ?? -1;
      const p = idx >= 0 ? idx + 1 : 1;
      const t = Math.floor(seconds);
      const url = `https://www.bilibili.com/video/${bvid}?${p > 1 ? `p=${p}&` : ''}t=${t}`;
      void browser.tabs.create({ url });
    })();
  };

  const seek = (seconds: number) => {
    const c = ctxRef.current;
    if (c) {
      void browser.runtime.sendMessage({ type: 'seek', seconds, p: c.p }).catch(() => {});
      return;
    }
    // 无视频的笔记详情：新标签打开该笔记对应的视频与分P位置
    if (activeNote) openAt(activeNote.bvid, activeNote.cid, seconds);
  };

  const openOptions = () => void browser.runtime.openOptionsPage();

  // ---- 笔记逻辑 ----

  const refreshSyncInfo = useCallback(async (noteKey: string) => {
    try {
      const resp = await browser.runtime.sendMessage({
        type: 'connectorSyncStatus',
        noteKey,
      });
      if (activeNoteKeyRef.current === noteKey) {
        setSyncInfo((resp?.data ?? null) as TargetSyncRow | null);
      }
    } catch {
      /* background 未就绪 */
    }
  }, []);

  const loadNotes = useCallback(async (bvid: string): Promise<NoteRecord[]> => {
    try {
      // 每次读取都复核绑定/权限：设置页授权后无需重启面板
      const access = await resolveNoteAccess();
      setNoteAccess(access);
      const rows = await noteStore.list({ bvid });
      setNotes(rows);
      void countPendingNoteWritesByNoteKey().then(setPendingWriteCounts).catch(() => {});
      return rows;
    } catch {
      /* 目录/IndexedDB 未就绪 */
      return [];
    }
  }, []);

  /**
   * 无视频上下文：拉全部笔记（文件索引或 Dexie 迁移预览）并复核访问模式。
   * 卡片列表与全页详情共用这份数据。
   */
  const loadAllNotes = useCallback(async (): Promise<NoteRecord[]> => {
    try {
      setNoteAccess(await resolveNoteAccess());
      const rows = await noteStore.list();
      setAllNotes(rows);
      void countPendingNoteWritesByNoteKey().then(setPendingWriteCounts).catch(() => {});
      return rows;
    } catch {
      setAllNotes([]);
      return [];
    }
  }, []);

  useEffect(() => {
    if (ctx?.bvid) void loadNotes(ctx.bvid);
  }, [ctx?.bvid, loadNotes]);

  /**
   * 外部文件变化检测（打开笔记页时）：扫描笔记目录，按 frontmatter 的 noteKey
   * 重新索引被外部重命名/新增的文件；重复键、缺失与 blocks 过期留给界面提示。
   */
  const refreshHistoryConflicts = useCallback(async (): Promise<void> => {
    try {
      setHistoryConflicts(await listHistoryConflicts());
    } catch {
      // 权限/目录不可用时静默清空；下一次打开笔记页会重试
      setHistoryConflicts([]);
    }
  }, []);

  const onResolveHistoryConflict = useCallback(
    async (conflict: HistoryConflict, choice: HistoryConflictChoice): Promise<void> => {
      try {
        await resolveHistoryConflictEntry(conflict, choice);
        setNoteNotice(
          choice === 'keep-legacy'
            ? '已用旧副本覆盖该历史版本'
            : '已删除旧副本，保留当前历史版本',
        );
      } catch (e) {
        setNoteNotice(`处理历史版本冲突失败：${errorUserMessage(e)}`);
      }
      await refreshHistoryConflicts();
    },
    [refreshHistoryConflicts],
  );

  const refreshExternalState = useCallback(async (): Promise<void> => {
    const access = await resolveNoteAccess().catch(() => null);
    if (!access || access.mode !== 'file') {
      setExternalIssues([]);
      setHistoryConflicts([]);
      return;
    }
    void refreshHistoryConflicts();
    try {
      const report = await detectExternalNotes();
      setExternalIssues(report.issues);
      if (report.reindexed > 0) {
        setKeyedNoteNotice(
          `已按 frontmatter 重新索引 ${report.reindexed} 篇外部变化笔记`,
          `reindexed:${report.reindexed}`,
        );
      }
    } catch (error) {
      setExternalIssues([]);
      setKeyedNoteNotice(
        `扫描笔记目录失败：${errorUserMessage(error)}`,
        `scan-error:${errorUserMessage(error)}`,
      );
    }
  }, []);

  /** 回收站里当前视频/全量的列表依赖同一份数据源，删除/恢复后统一刷新 */
  const reloadNoteList = useCallback(async () => {
    if (ctxRef.current) await loadNotes(ctxRef.current.bvid);
    else await loadAllNotes();
  }, [loadNotes, loadAllNotes]);

  /**
   * 重新绑定笔记目录：清空扩展数据 / 换机器后目录 handle 已丢失，
   * 重新选择目录 → 权限校验 → 保存 → 扫描 BiliNote/ 并按 noteKey 重建索引。
   * 目录不可读或权限不足时明确报错，不写入半份索引。
   */
  const onRebindNotesDirectory = useCallback(async () => {
    if (rebindBusy) return;
    setRebindBusy(true);
    setRebindMessage(null);
    setRebindProgress(null);
    try {
      let handle: FileSystemDirectoryHandle;
      try {
        handle = await pickBindingDirectory();
      } catch (e) {
        if ((e as Error).name === 'AbortError') return;
        setRebindMessage({
          kind: 'err',
          text: `选择目录失败：${(e as Error).message}`,
        });
        return;
      }

      const status = await resolveBindingState(handle);
      if (!canWriteNotesDirectory(status.state)) {
        setRebindMessage({ kind: 'err', text: bindingStateMessage(status) });
        return;
      }

      // 已绑定且可用：更换目录 = 复制当前 BiliNote/ 树到新位置 → 逐文件校验 →
      // 通过后才切换；旧目录原样保留（与设置页一致）。
      if (noteAccessRef.current?.mode === 'file') {
        const current = await loadBindingDir();
        const sameEntry =
          current !== null &&
          typeof current.handle.isSameEntry === 'function' &&
          (await current.handle.isSameEntry(handle));
        if (sameEntry) {
          setRebindMessage({ kind: 'err', text: '选择的是当前绑定目录，无需更换。' });
          return;
        }
        await saveBindingCandidate(handle);
        const changed = await createPanelFileService().changeBindingDirectory();
        if (!changed.switched) {
          setRebindMessage({
            kind: 'err',
            text: '复制或校验未通过，仍使用原绑定目录。请到设置页查看失败项后重试。',
          });
          return;
        }
        const replaced =
          changed.overwritten > 0 ? `，覆盖 ${changed.overwritten} 个同名文件` : '';
        setRebindMessage({
          kind: 'ok',
          text: `已更换到「${handle.name}」：复制 ${changed.copied} 个文件、跳过 ${changed.skipped} 个一致文件${replaced}，逐文件校验通过。旧目录中的文件保持原样。`,
        });
        setNoteNotice('');
        void browser.runtime.sendMessage({ type: 'bindingChanged' }).catch(() => {});
        setNoteAccess(await resolveNoteAccess());
        await refreshExternalState();
        await reloadNoteList();
        void browser.runtime
          .sendMessage({ type: 'flushPendingNoteWrites' })
          .catch(() => {});
        return;
      }

      await saveBindingDir(handle);
      // 句柄落库后 Chrome 可能把读写权限降回 prompt（只能读、不能写）。
      // 必须对「已保存的句柄」重新申请一次写权限，否则扫描能读、保存却一直
      // 按 index-only 失败，界面还会误报绑定成功。
      const storedHandle = (await loadBindingDir())?.handle ?? handle;
      let saved = await resolveBindingState(storedHandle);
      if (!canWriteNotesDirectory(saved.state)) {
        saved = await requestBindingPermission(storedHandle);
      }
      if (!canWriteNotesDirectory(saved.state)) {
        setRebindMessage({
          kind: 'err',
          text: `已选择「${handle.name}」，但没有拿到写权限：${bindingStateMessage(saved)}`,
        });
        setNoteAccess(await resolveNoteAccess());
        return;
      }

      const result = await rescanNotesDirectory({
        onProgress: ({ done, total }) => setRebindProgress({ done, total }),
      });

      const parts = [`已绑定「${handle.name}」并恢复 ${result.indexed} 篇笔记`];
      if (result.scan.conflicts.length > 0) {
        parts.push(
          `${result.scan.conflicts.length} 个重复 noteKey 已标记，暂取最近更新的一份`,
        );
      }
      if (result.scan.skipped > 0) {
        parts.push(`忽略 ${result.scan.skipped} 个非笔记文件`);
      }
      setRebindMessage({ kind: 'ok', text: `${parts.join('；')}。` });
      setNoteNotice('');
      void browser.runtime.sendMessage({ type: 'bindingChanged' }).catch(() => {});

      setNoteAccess(await resolveNoteAccess());
      // 新目录可能带进来重复 noteKey / blocks 过期：扫描后同样标出来
      await refreshExternalState();
      await reloadNoteList();
      void browser.runtime
        .sendMessage({ type: 'flushPendingNoteWrites' })
        .catch(() => {});
    } catch (e) {
      setRebindMessage({
        kind: 'err',
        text: `扫描笔记目录失败：${(e as Error).message}`,
      });
    } finally {
      setRebindBusy(false);
      setRebindProgress(null);
    }
  }, [rebindBusy, refreshExternalState, reloadNoteList]);

  /**
   * 已绑定但权限降回 prompt 时的重新授权：对已保存的句柄申请写权限，
   * 不必重新选目录。授权成功后再扫描一次，索引与「已落盘」状态才可信。
   */
  const onReauthorizeNotesDirectory = useCallback(async () => {
    if (rebindBusy) return;
    setRebindBusy(true);
    setRebindMessage(null);
    setRebindProgress(null);
    try {
      const status = await reauthorizeBinding();
      if (!canWriteNotesDirectory(status.state)) {
        setRebindMessage({ kind: 'err', text: bindingStateMessage(status) });
        setNoteAccess(await resolveNoteAccess());
        return;
      }
      const result = await rescanNotesDirectory({
        onProgress: ({ done, total }) => setRebindProgress({ done, total }),
      });
      setRebindMessage({
        kind: 'ok',
        text: `已重新授权「${status.directoryName ?? '笔记目录'}」并恢复 ${result.indexed} 篇笔记。`,
      });
      setNoteNotice('');
      void browser.runtime.sendMessage({ type: 'bindingChanged' }).catch(() => {});
      setNoteAccess(await resolveNoteAccess());
      await refreshExternalState();
      await reloadNoteList();
      void browser.runtime
        .sendMessage({ type: 'flushPendingNoteWrites' })
        .catch(() => {});
    } catch (e) {
      setRebindMessage({
        kind: 'err',
        text: `重新授权失败：${(e as Error).message}`,
      });
    } finally {
      setRebindBusy(false);
      setRebindProgress(null);
    }
  }, [rebindBusy, refreshExternalState, reloadNoteList]);


  // 同步状态轮询（编辑器打开期间 2s 一次，本地消息开销极低）
  useEffect(() => {
    if (!activeNoteKey) return;
    void refreshSyncInfo(activeNoteKey);
    const timer = setInterval(() => void refreshSyncInfo(activeNoteKey), 2000);
    return () => clearInterval(timer);
  }, [activeNoteKey, refreshSyncInfo]);

  /**
   * 立即落盘未保存的草稿（切换笔记 / 手动同步 / 卸载前调用）。
   * CAS 同时校验 rev + contentHash：文件被外部改过时刷新编辑器，绝不静默覆盖；
   * 写盘失败（权限/磁盘）明确提示，不把改动留在缓存里。
   * 返回 true = 草稿已在文件中（含「本来就没有未保存修改」）；false = 未落盘。
   */
  const flushDraft = useCallback(async (): Promise<boolean> => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const key = activeNoteKeyRef.current;
    const content = draftRef.current;
    if (!key || content === savedDraftRef.current) return true;
    if (noteAccessRef.current && !noteAccessRef.current.canWrite) return false;
    // 冲突未决时不自动重试：等用户选择重新加载或覆盖（本次未落盘）
    if (noteConflictRef.current) return false;
    setSaving(true);
    try {
      const rev = noteRevRef.current;
      const hash = noteHashRef.current;
      const saved = await noteStore.save(
        key,
        { contentMd: content },
        {
          expectedRev: rev,
          ...(hash !== undefined ? { expectedContentHash: hash } : {}),
        },
      );
      noteRevRef.current = saved.rev;
      noteHashRef.current = saved.contentHash;
      setSavedDraft(content);
      setIndexStale(false);
      void browser.runtime
        .sendMessage({
          type: 'noteSaved',
          noteKey: saved.noteKey,
        })
        .catch(() => {});
      void refreshSyncInfo(saved.noteKey);
      return true;
    } catch (e) {
      if (errorKind(e) === 'conflict') {
        // 文件赢：保留用户草稿，等用户在冲突面板选择「重新加载 / 用我的版本覆盖」
        const latest = (e as { latest?: NoteRecord }).latest;
        setNoteConflict(latest !== undefined ? { latest } : {});
        setNoteNotice('');
      } else {
        const message = errorUserMessage(e);
        setNoteNotice(`保存笔记失败：${message}`);
        setSaveToast({ text: `保存笔记失败：${message}`, tone: 'error' });
      }
      return false;
    } finally {
      setSaving(false);
    }
  }, [refreshSyncInfo]);

  useEffect(() => () => void flushDraft(), [flushDraft]);

  /**
   * 冲突默认动作：重新加载文件（文件赢）。丢弃本地草稿，并以文件为准同步索引；
   * 打开时发现索引落后也走这里。
   */
  const reloadFromFile = async (
    notice = '已重新加载文件最新版本',
  ): Promise<void> => {
    const key = activeNoteKeyRef.current;
    if (!key) return;
    try {
      let note = (await noteStore.reload(key)) ?? (await noteStore.get(key));
      if (!note) {
        // 文件可能被外部重命名/移走：先扫描按 frontmatter 重新索引，再重试一次
        await refreshExternalState();
        note = (await noteStore.reload(key)) ?? (await noteStore.get(key));
      }
      if (!note) {
        setNoteConflict(null);
        setIndexStale(false);
        setNoteNotice('笔记文件已不存在（可能被外部删除），无法重新加载');
        return;
      }
      noteRevRef.current = note.rev;
      noteHashRef.current = note.contentHash;
      setDraft(note.contentMd);
      setSavedDraft(note.contentMd);
      setNoteConflict(null);
      setIndexStale(false);
      setNoteNotice(notice);
      if (ctxRef.current) void loadNotes(ctxRef.current.bvid);
    } catch (e) {
      setNoteNotice(`重新加载笔记失败：${errorUserMessage(e)}`);
    }
  };

  /**
   * 冲突非默认动作：用我的版本覆盖。文件服务会在提交前把被替换的外部版本
   * 写入 `.history/`，所以覆盖不会丢对方内容。
   */
  const overwriteWithDraft = async (): Promise<void> => {
    const key = activeNoteKeyRef.current;
    if (!key) return;
    const content = draftRef.current;
    setSaving(true);
    try {
      // 外部重命名后索引路径可能过期：先按 frontmatter 对齐，覆盖写到真正的文件
      await refreshExternalState();
      const latest = noteConflict?.latest;
      const saved = await noteStore.save(
        key,
        { contentMd: content },
        {
          ...(latest !== undefined
            ? {
                expectedRev: latest.rev,
                ...(latest.contentHash !== undefined
                  ? { expectedContentHash: latest.contentHash }
                  : {}),
              }
            : {}),
          force: true,
        },
      );
      noteRevRef.current = saved.rev;
      noteHashRef.current = saved.contentHash;
      setSavedDraft(content);
      setNoteConflict(null);
      setIndexStale(false);
      setNoteNotice('已用你的版本覆盖；被替换的文件已存入 .history/');
      if (ctxRef.current) void loadNotes(ctxRef.current.bvid);
      void browser.runtime
        .sendMessage({
          type: 'noteSaved',
          noteKey: saved.noteKey,
        })
        .catch(() => {});
      void refreshSyncInfo(saved.noteKey);
    } catch (e) {
      setNoteNotice(`覆盖保存失败：${errorUserMessage(e)}`);
    } finally {
      setSaving(false);
    }
  };

  /**
   * 切换到历史版本：先落盘未保存草稿，再用历史正文+blocks 覆盖当前文件。
   * 文件服务会把被替换的当前版本写入 `.history/`，因此可再切回。
   */
  const restoreNoteVersion = async (
    contentMd: string,
    blocks?: VisualBlock[],
  ): Promise<boolean> => {
    const key = activeNoteKeyRef.current;
    if (!key) return false;
    setSaving(true);
    try {
      const flushed = await flushDraft();
      if (!flushed) {
        setNoteNotice('有未保存的编辑或未处理的冲突，已取消切换版本');
        return false;
      }
      // 文件可能已被外部删除：以当前文件为准取 CAS 基线；不存在时不带 expectedRev，
      // 按新建写入（fileNoteStore.save 会保留索引里的完整身份）。
      const latest = await noteStore.get(key);
      const saved = await noteStore.save(
        key,
        { contentMd, blocks: blocks ?? [] },
        latest
          ? {
              expectedRev: latest.rev,
              ...(latest.contentHash !== undefined
                ? { expectedContentHash: latest.contentHash }
                : {}),
            }
          : {},
      );
      noteRevRef.current = saved.rev;
      noteHashRef.current = saved.contentHash;
      setDraft(contentMd);
      setSavedDraft(contentMd);
      setNoteConflict(null);
      setIndexStale(false);
      setNoteNotice('已切换到该历史版本；原版本已存入 .history/');
      // 恢复会替换 blocks：有视频走 loadNotes，无视频走 loadAllNotes，否则详情仍用旧记录
      void reloadNoteList();
      void browser.runtime
        .sendMessage({ type: 'noteSaved', noteKey: saved.noteKey })
        .catch(() => {});
      void refreshSyncInfo(saved.noteKey);
      return true;
    } catch (e) {
      if (errorKind(e) === 'conflict') {
        const latest = (e as { latest?: NoteRecord }).latest;
        setNoteConflict(latest !== undefined ? { latest } : {});
        setNoteNotice('当前文件已被外部修改，已取消切换；请先处理冲突');
      } else {
        setNoteNotice(`切换版本失败：${errorUserMessage(e)}`);
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  // ---- 四 Tab + AI Chat 状态 ----
  const [activeTab, setActiveTab] = useState<TabKey>('course');

  // 30 天清理的主入口：打开笔记页时触发；权限不可用时静默跳过，下次打开重试
  useEffect(() => {
    if (activeTab !== 'notes') return;
    void ensureTrashCleanup().catch(() => {});
  }, [activeTab]);

  // 有视频上下文时卡片数据来自 notes；无上下文时由打开笔记页的扫描流程拉全量
  useEffect(() => {
    if (ctx) setAllNotes(null);
  }, [ctx?.bvid, ctx?.cid]);

  // 打开笔记页：先检测外部文件变化（重命名/新文件写回索引），再刷新列表
  useEffect(() => {
    if (activeTab !== 'notes') return;
    void (async () => {
      await refreshExternalState();
      await reloadNoteList();
    })();
  }, [activeTab, refreshExternalState, reloadNoteList]);
  const [chatState, setChatState] = useState<ChatStatePayload | null>(null);
  const [playbackTime, setPlaybackTime] = useState(0);

  const loadChatState = useCallback(async (bvid: string, cid: number) => {
    try {
      const resp = await browser.runtime.sendMessage({ type: 'chatGetState', bvid, cid });
      if (resp?.ok) setChatState(resp.data as ChatStatePayload);
    } catch {
      /* background 未就绪 */
    }
  }, []);

  const reloadChatState = useCallback(async () => {
    const c = ctxRef.current;
    if (c) await loadChatState(c.bvid, c.cid);
  }, [loadChatState]);

  useEffect(() => {
    if (ctx?.bvid) void loadChatState(ctx.bvid, ctx.cid);
    else setChatState(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随视频/分P 切换刷新
  }, [ctx?.bvid, ctx?.cid, loadChatState]);

  // 播放时间轮询：仅对话 Tab 激活时每 5s 一次（§6 CourseContextBar）
  useEffect(() => {
    if (activeTab !== 'chat' || !ctx?.bvid) return;
    let stopped = false;
    const poll = async () => {
      try {
        const resp = await browser.runtime.sendMessage({ type: 'getPlaybackTime' });
        if (!stopped && resp?.ok && typeof resp.data === 'number') {
          setPlaybackTime(resp.data);
        }
      } catch {
        /* 非视频页 */
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随 Tab / 视频切换重启轮询
  }, [activeTab, ctx?.bvid, ctx?.cid]);

  // Chat 写笔记广播：笔记未在编辑时跟随刷新；正在编辑则草稿优先（§9.13 并发两份都保留）
  useEffect(() => {
    const listener = (msg: unknown) => {
      const m = msg as { type?: string; noteKey?: string; message?: string };
      if (m?.type === 'notePendingDiscarded') {
        // pending 队列里对应的聊天轮次已删除：明确告知，不静默丢弃
        setSaveToast({
          text: m.message ?? '有聊天问答已删除，待写入笔记的内容已丢弃',
          tone: 'error',
        });
        if (saveToastTimer.current) clearTimeout(saveToastTimer.current);
        saveToastTimer.current = setTimeout(() => setSaveToast(null), 3500);
        return;
      }
      if (m?.type === 'bindingChanged') {
        // 设置页绑定/重新授权后，面板的访问模式与列表即时刷新
        void (async () => {
          setNoteAccess(await resolveNoteAccess().catch(() => null));
          const c = ctxRef.current;
          if (c) await loadNotes(c.bvid);
          else await loadAllNotes();
        })();
        return;
      }
      if (m?.type !== 'noteChanged') return;
      const c = ctxRef.current;
      if (c) void loadNotes(c.bvid);
      if (typeof m.noteKey === 'string') void refreshSyncInfo(m.noteKey);
      if (draftRef.current !== savedDraftRef.current) return; // 用户有未落盘修改：草稿优先
      const key = activeNoteKeyRef.current;
      if (!key) return;
      void noteStore
        .get(key)
        .then((note) => {
          if (!note) return;
          if (activeNoteKeyRef.current !== key) return;
          if (draftRef.current !== savedDraftRef.current) return;
          noteRevRef.current = note.rev;
          noteHashRef.current = note.contentHash;
          setDraft(note.contentMd);
          setSavedDraft(note.contentMd);
          setIndexStale(note.indexStale === true);
        })
        .catch(() => {
          // 权限/目录不可用：保留当前只读视图，不产生未处理的 rejection
        });
    };
    browser.runtime.onMessage.addListener(listener);
    return () => browser.runtime.onMessage.removeListener(listener);
  }, [loadNotes, loadAllNotes, refreshSyncInfo]);

  /** 「查看」写入回执：切到笔记 Tab 并按 noteKey 打开对应笔记 */
  const openNotes = useCallback(
    async (noteKey?: string) => {
      // 未落盘时切换会丢掉草稿：保留当前笔记，让用户先处理冲突/权限提示
      if (!(await flushDraft())) {
        setNoteNotice('当前草稿尚未保存（文件冲突或目录不可写），已停留在当前笔记');
        return;
      }
      setActiveTab('notes');
      if (noteConflictRef.current) {
        setNoteNotice('当前笔记存在文件冲突：请先选择「重新加载文件」或「用我的版本覆盖」');
        return;
      }
      if (noteKey === undefined) return;
      const c = ctxRef.current;
      const rows = c ? await loadNotes(c.bvid) : await loadAllNotes();
      const indexed = rows.find((row) => row.noteKey === noteKey);
      let note = indexed;
      let unavailable = '';
      try {
        note = (await noteStore.get(noteKey)) ?? indexed;
      } catch (error) {
        // 权限/目录不可用：退回索引元数据打开详情（只读，提示重新授权/重绑）
        unavailable = notesUnavailableMessage(error);
      }
      if (!note) return;
      setActiveNoteKey(note.noteKey);
      noteRevRef.current = note.rev;
      noteHashRef.current = note.contentHash;
      setDraft(note.contentMd);
      setSavedDraft(note.contentMd);
      setPreview(true);
      setSyncInfo(null);
      setKeyedNoteNotice(unavailable, `unavailable:${note.noteKey}:${unavailable}`);
      setNoteConflict(null);
      // 文件 rev/hash 与索引不一致（外部改过）：提示可重新加载，由用户决定何时接受
      setIndexStale(note.indexStale === true);
      void refreshSyncInfo(note.noteKey);
    },
    [flushDraft, loadNotes, loadAllNotes, refreshSyncInfo],
  );

  const switchTab = (key: TabKey) => {
    void flushDraft().then((flushed) => {
      if (!flushed) {
        setNoteNotice('当前草稿尚未保存（文件冲突或目录不可写），已停留在当前标签');
        return;
      }
      setActiveTab(key);
    });
  };

  /** 当前章节：大纲中 time ≤ 播放时间的最近一项（仅有分析结果时展示） */
  const currentSectionTitle = result?.outline?.length
    ? result.outline.filter((o) => o.time <= playbackTime).pop()?.title
    : undefined;

  // 切换视频：先落盘当前草稿，再关闭编辑器（避免编辑到别的视频的笔记）
  const prevBvidRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const bvid = ctx?.bvid;
    if (prevBvidRef.current === bvid) return;
    prevBvidRef.current = bvid;
    void flushDraft().then((flushed) => {
      if (!flushed) {
        setNoteNotice('切换视频前未能保存当前草稿：请先处理冲突或目录权限提示');
        return;
      }
      setActiveNoteKey(null);
      noteRevRef.current = 1;
      noteHashRef.current = undefined;
      setDraft('');
      setSavedDraft('');
      setSyncInfo(null);
      setNoteNotice('');
      setNoteConflict(null);
      setIndexStale(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在 bvid 变化时触发
  }, [ctx?.bvid, flushDraft]);

  const onDraftChange = (value: string) => {
    setDraft(value);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    // 自动保存：1s 防抖（PRD F-05）
    saveTimerRef.current = setTimeout(() => void flushDraft(), 1000);
  };

  const selectNote = async (note: NoteRecord) => {
    if (note.noteKey === activeNoteKey) return;
    if (noteConflictRef.current) {
      setNoteNotice('当前笔记存在文件冲突：请先选择「重新加载文件」或「用我的版本覆盖」');
      return;
    }
    if (!(await flushDraft())) {
      setNoteNotice('当前草稿尚未保存（文件冲突或目录不可写），已停留在当前笔记');
      return;
    }
    // 折叠/切换期间后台可能追加了问答：以库里最新内容为准，列表行可能是旧快照。
    // 文件不可读（权限/目录）时退回索引元数据，保持详情可打开且只读。
    let src = note;
    let unavailable = '';
    try {
      src = (await noteStore.get(note.noteKey)) ?? note;
    } catch (error) {
      unavailable = notesUnavailableMessage(error);
      setNoteAccess(await resolveNoteAccess().catch(() => null));
    }
    setActiveNoteKey(src.noteKey);
    noteRevRef.current = src.rev;
    noteHashRef.current = src.contentHash;
    setDraft(src.contentMd);
    setSavedDraft(src.contentMd);
    // 全页详情默认渲染预览，编辑是显式切换
    setPreview(true);
    setSyncInfo(null);
    setKeyedNoteNotice(unavailable, `unavailable:${src.noteKey}:${unavailable}`);
    setNoteConflict(null);
    setIndexStale(src.indexStale === true);
  };

  /** 卡片/分P/风格 chip → 打开该笔记的全页详情（数据源里没有时交给 noteStore.get） */
  const openDetailNote = (noteKey?: string) => {
    if (!noteKey || noteKey === activeNoteKey) return;
    const note = noteSource?.find((n) => n.noteKey === noteKey);
    if (note) {
      void selectNote(note);
      return;
    }
    void (async () => {
      if (!(await flushDraft())) {
        setNoteNotice('当前草稿尚未保存（文件冲突或目录不可写），已停留在当前笔记');
        return;
      }
      try {
        const fresh = await noteStore.get(noteKey);
        if (fresh) await selectNote(fresh);
      } catch (error) {
        // 索引里有、正文读不到：用列表行（或占位元数据）打开只读详情
        const indexed = noteSource?.find((n) => n.noteKey === noteKey);
        if (indexed) {
          await selectNote(indexed);
        } else {
          setNoteNotice(notesUnavailableMessage(error));
        }
      }
    })();
  };

  /**
   * 分析完成 → 存为笔记（标题 = 视频标题 + 分P）。
   * 同一分P已有笔记 → 合并课程正文并保留追问；否则新建。
   * 未绑定/未授权目录时只读预览，不把新笔记写进 Dexie 缓存。
   */
  const saveAsNote = async () => {
    const c = ctxRef.current;
    const r = result;
    if (!c || !r) return;
    if (!canSaveAnalysisToVideo(resultId, c)) {
      setNoteNotice('该结果来自上一个视频，已切换，无法保存到当前视频笔记');
      setSaveToast({ text: '该结果来自上一个视频，无法保存', tone: 'error' });
      return;
    }
    const access = await resolveNoteAccess();
    setNoteAccess(access);
    if (!access.canWrite) {
      setNoteNotice('尚未绑定可写的笔记目录，无法保存笔记文件。请先在设置页选择目录。');
      setSaveToast({ text: '请先在设置页绑定笔记目录', tone: 'error' });
      return;
    }
    setNoteNotice('');
    if (!(await flushDraft())) {
      setNoteNotice('当前草稿尚未保存（文件冲突或目录不可写），未执行另存');
      return;
    }
    // 溯源：引言与 frontmatter 都记录产出它的模型与思考程度（缓存行 modelId 带 #r= 后缀）
    const provenanceModel = cachedModel.replace(/#r=(?:none|low|medium|high|max)$/, '');
    const provenanceEffort = cachedEffort || undefined;
    const part =
      c.pages.length > 1 && c.pages[c.p - 1] ? ` · P${c.p} ${c.pages[c.p - 1].part}` : '';
    const courseMd = analysisToMarkdown(r, {
      videoTitle: c.title,
      partLabel:
        c.pages.length > 1 ? `P${c.p} ${c.pages[c.p - 1]?.part ?? ''}` : undefined,
      owner: c.owner,
      url: `https://www.bilibili.com/video/${c.bvid}${c.p > 1 ? `?p=${c.p}` : ''}`,
      generatedAt: new Date(),
      ...(provenanceModel ? { modelId: provenanceModel } : {}),
      ...(provenanceEffort ? { reasoningEffort: provenanceEffort } : {}),
    });
    const blocks = r.sections.flatMap((sec) => sec.blocks ?? []);
    const title = `${c.title}${part}`;
    const partTitle = c.pages.length > 1 ? c.pages[c.p - 1]?.part : c.title;
    // 同一视频同一分P只允许一份笔记：风格只是生成参数，切换风格后另存=替换正文。
    // 先刷新列表再判定，避免切风格/外部改动后仍用旧快照走到 create（撞已存在的 noteKey）。
    const freshNotes = await loadNotes(c.bvid);
    const expectedKey = makeNoteKey({ bvid: c.bvid, cid: c.cid });
    let existing =
      freshNotes.find((n) => n.cid === c.cid) ??
      (await noteStore.get(expectedKey).catch(() => undefined));
    let noteKey: string | undefined;
    let noteRev = 1;
    let finalMd = courseMd;
    let mergedIntoExisting = false;
    let keptQa = false;
    if (existing) {
      keptQa = hasQaSection(existing.contentMd);
      finalMd = mergeCourseIntoNote(existing.contentMd, courseMd);
      try {
        const saved = await noteStore.save(
          existing.noteKey,
          {
            contentMd: finalMd,
            blocks,
            style,
            title,
            ...(provenanceModel ? { modelId: provenanceModel } : {}),
            ...(provenanceEffort ? { reasoningEffort: provenanceEffort } : {}),
          },
          {
            expectedRev: existing.rev,
            ...(existing.contentHash !== undefined
              ? { expectedContentHash: existing.contentHash }
              : {}),
          },
        );
        noteKey = saved.noteKey;
        noteRev = saved.rev;
        mergedIntoExisting = true;
      } catch (e) {
        const conflict = conflictOf(e);
        if (!conflict) {
          const message = errorUserMessage(e);
          setNoteNotice(`保存笔记失败：${message}`);
          setSaveToast({ text: `保存笔记失败：${message}`, tone: 'error' });
          await loadNotes(c.bvid);
          return;
        }
        // 冲突：按最新内容重放一次合并
        try {
          const latest = await noteStore.get(existing.noteKey);
          const base = latest ?? conflict;
          keptQa = hasQaSection(base.contentMd);
          finalMd = mergeCourseIntoNote(base.contentMd, courseMd);
          const saved = await noteStore.save(
            existing.noteKey,
            {
              contentMd: finalMd,
              blocks,
              style,
              title,
              ...(provenanceModel ? { modelId: provenanceModel } : {}),
              ...(provenanceEffort ? { reasoningEffort: provenanceEffort } : {}),
            },
            {
              expectedRev: base.rev,
              ...(base.contentHash !== undefined
                ? { expectedContentHash: base.contentHash }
                : {}),
            },
          );
          noteKey = saved.noteKey;
          noteRev = saved.rev;
          mergedIntoExisting = true;
        } catch (e2) {
          const conflict2 = conflictOf(e2);
          if (!conflict2) {
            const message = errorUserMessage(e2);
            setNoteNotice(`保存笔记失败：${message}`);
            setSaveToast({ text: `保存笔记失败：${message}`, tone: 'error' });
            await loadNotes(c.bvid);
            return;
          }
          // 文件被外部改过：用户此刻的意图是「存为这份新生成」。
          // 强制覆盖，文件服务会把旧文件写进 .history/ 再提交，不丢外部改动。
          try {
            const saved = await noteStore.save(
              existing.noteKey,
              {
                contentMd: finalMd,
                blocks,
                style,
                title,
                ...(provenanceModel ? { modelId: provenanceModel } : {}),
                ...(provenanceEffort ? { reasoningEffort: provenanceEffort } : {}),
              },
              { force: true },
            );
            noteKey = saved.noteKey;
            noteRev = saved.rev;
            mergedIntoExisting = true;
            setNoteNotice('文件被外部修改过：已用本次生成覆盖，旧版本保留在 .history/');
          } catch (e3) {
            const message = errorUserMessage(e3);
            setNoteNotice(`保存笔记失败：${message}`);
            setSaveToast({ text: `保存笔记失败：${message}`, tone: 'error' });
            await loadNotes(c.bvid);
            return;
          }
        }
      }
    } else {
      const createInput = {
        bvid: c.bvid,
        cid: c.cid,
        title,
        contentMd: courseMd,
        source: 'ai' as const,
        style,
        blocks,
        videoTitle: c.title,
        ...(partTitle ? { partTitle } : {}),
        owner: c.owner,
        ...(c.cover ? { cover: c.cover } : {}),
        duration: c.pages[c.p - 1]?.duration ?? c.duration,
        ...(provenanceModel ? { modelId: provenanceModel } : {}),
        ...(provenanceEffort ? { reasoningEffort: provenanceEffort } : {}),
      };
      try {
        const created = await noteStore.create(createInput);
        noteKey = created.noteKey;
        noteRev = created.rev;
      } catch (e) {
        const kind = errorKind(e);
        if (kind !== 'already-exists' && kind !== 'conflict') {
          const message = `保存笔记失败：${errorUserMessage(e)}`;
          setNoteNotice(message);
          setSaveToast({ text: message, tone: 'error' });
          await loadNotes(c.bvid);
          return;
        }
        // index 里没有但磁盘上已有同名文件（外部创建/上次半途失败）：
        // 重新扫描把它纳入索引，再按「已有笔记」合并覆盖，旧文件进 .history/。
        await refreshExternalState();
        const adopted = await noteStore.get(expectedKey).catch(() => undefined);
        if (!adopted) {
          // 目标文件名被别的笔记/外部文件占用：换一个带序号的文件名重试（身份不变）
          try {
            const created = await noteStore.create(createInput);
            noteKey = created.noteKey;
            noteRev = created.rev;
            setNoteNotice('目标文件名已被其他文件占用，已用新文件名保存');
          } catch (e2) {
            const message = `保存笔记失败：${errorUserMessage(e2)}；若该文件已在其他编辑器打开，请关闭后重试`;
            setNoteNotice(message);
            setSaveToast({ text: message, tone: 'error' });
            await loadNotes(c.bvid);
            return;
          }
        } else {
          finalMd = mergeCourseIntoNote(adopted.contentMd, courseMd);
          try {
            const saved = await noteStore.save(
              adopted.noteKey,
              {
                contentMd: finalMd,
                blocks,
                style,
                title,
                ...(provenanceModel ? { modelId: provenanceModel } : {}),
                ...(provenanceEffort ? { reasoningEffort: provenanceEffort } : {}),
              },
              { force: true },
            );
            noteKey = saved.noteKey;
            noteRev = saved.rev;
            mergedIntoExisting = true;
            keptQa = hasQaSection(adopted.contentMd);
            setNoteNotice('已合并到磁盘上已有的笔记，覆盖前版本保留在 .history/');
          } catch (e2) {
            const message = `保存笔记失败：${errorUserMessage(e2)}`;
            setNoteNotice(message);
            setSaveToast({ text: message, tone: 'error' });
            await loadNotes(c.bvid);
            return;
          }
        }
      }
    }
    await loadNotes(c.bvid);
    setActiveNoteKey(noteKey ?? null);
    noteRevRef.current = noteRev;
    noteHashRef.current = (
      await (noteKey ? noteStore.get(noteKey).catch(() => undefined) : Promise.resolve(undefined))
    )?.contentHash;
    setDraft(finalMd);
    setSavedDraft(finalMd);
    setPreview(true);
    setSyncInfo(null);
    setNoteConflict(null);
    setIndexStale(false);
    if (noteKey !== undefined) {
      void browser.runtime
        .sendMessage({
          type: 'noteSaved',
          noteKey,
        })
        .catch(() => {});
      void refreshSyncInfo(noteKey);
    }
    setSaveToast({
      text: mergedIntoExisting
        ? keptQa
          ? '已更新到已有笔记（含追问）'
          : '已更新到已有笔记'
        : '已新建笔记',
      ...(noteKey !== undefined ? { noteRef: noteKey } : {}),
    });
    if (saveToastTimer.current) clearTimeout(saveToastTimer.current);
    saveToastTimer.current = setTimeout(() => setSaveToast(null), 3500);
  };

  // ---- 风格 / 字号操作 ----

  const switchStyle = (next: NoteStyle) => {
    setStyle(next);
    void setPrefs({ defaultStyle: next });
  };

  const switchReasoningEffort = (next: ReasoningEffort | '') => {
    setReasoningEffort(next);
    void setPrefs({ reasoningEffort: next || undefined });
  };

  // 上限 24：侧栏 400px 左右仍可用，长文阅读不必外接大屏
  const SCALES = [12, 13, 14, 16, 18, 20, 22, 24];
  const scaleIdx = Math.max(0, SCALES.indexOf(contentScale));
  const changeScale = (delta: number) => {
    const next = SCALES[Math.min(SCALES.length - 1, Math.max(0, scaleIdx + delta))];
    if (next === contentScale) return;
    setContentScale(next);
    void setPrefs({ contentScale: next });
  };

  /** 全页详情返回列表：先落盘，再按当前上下文刷新卡片数据 */
  const closeNoteDetail = () => {
    if (noteConflictRef.current) {
      setNoteNotice('当前笔记存在文件冲突：请先选择「重新加载文件」或「用我的版本覆盖」');
      return;
    }
    void (async () => {
      if (!(await flushDraft())) {
        setNoteNotice('当前草稿尚未保存（文件冲突或目录不可写），已停留在详情页');
        return;
      }
      if (ctxRef.current) await loadNotes(ctxRef.current.bvid);
      else await loadAllNotes();
      setActiveNoteKey(null);
      setPreview(true);
      setNoteConflict(null);
      setIndexStale(false);
    })();
  };

  const [scaleOpen, setScaleOpen] = useState(false);

  /** 全局字号面板（课程 / 对话 / 笔记共用，存 uiPrefs.contentScale） */
  const scaleControl = (
    <div className="relative">
      <button
        type="button"
        onClick={() => setScaleOpen((v) => !v)}
        title="调整内容字号"
        className="flex h-8 items-center gap-1 rounded-full px-2 text-xs text-ink-2 dark:text-ink-2-dark transition-colors hover:bg-surface-2 dark:hover:bg-surface-2-dark cursor-pointer"
      >
        <span className="font-medium">Aa</span>
        <span className="font-mono text-[11px] tnum">{contentScale}</span>
      </button>
      {scaleOpen && (
        <div className="absolute right-0 top-9 z-20 w-40 rounded-[10px] border border-line dark:border-line-dark bg-card dark:bg-card-dark p-3 card-shadow">
          <p className="mb-2 text-xs text-ink-2 dark:text-ink-2-dark">内容字号</p>
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => changeScale(-1)}
              disabled={scaleIdx === 0}
              className="h-7 w-7 rounded-lg border border-line-2 dark:border-line-2-dark text-xs disabled:opacity-40 cursor-pointer"
            >
              A−
            </button>
            <span className="font-mono text-sm tnum">{contentScale}px</span>
            <button
              type="button"
              onClick={() => changeScale(1)}
              disabled={scaleIdx === SCALES.length - 1}
              className="h-7 w-7 rounded-lg border border-line-2 dark:border-line-2-dark text-xs disabled:opacity-40 cursor-pointer"
            >
              A+
            </button>
          </div>
          <p className="mt-2 text-[11px] text-ink-3 dark:text-ink-3-dark">
            作用于课程、对话与笔记
          </p>
        </div>
      )}
    </div>
  );

  const showToast = (text: string, tone?: 'success' | 'error') => {
    setSaveToast({ text, ...(tone ? { tone } : {}) });
    if (saveToastTimer.current) clearTimeout(saveToastTimer.current);
    saveToastTimer.current = setTimeout(() => setSaveToast(null), 3500);
  };

  const removeNote = async (note: NoteRecord) => {
    if (!noteAccess?.canWrite) {
      setNoteNotice('当前目录不可写，无法删除笔记文件。请先在设置页恢复目录授权。');
      return;
    }
    if (!confirm(`确定删除笔记「${note.title}」？删除后会整组移入回收站，保留 30 天。`)) {
      return;
    }
    // 先按 frontmatter 对齐索引路径，避免外部重命名后删到旧路径、留下孤儿文件
    await refreshExternalState();
    try {
      await noteStore.remove(note.noteKey);
      showToast(`已移入回收站「${note.title}」（30 天内可恢复）`);
    } catch (e) {
      const message = errorUserMessage(e);
      setNoteNotice(`删除笔记失败：${message}`);
      return;
    }
    if (activeNoteKey === note.noteKey) {
      setActiveNoteKey(null);
      noteRevRef.current = 1;
      noteHashRef.current = undefined;
      setDraft('');
      setSavedDraft('');
      setSyncInfo(null);
      setNoteNotice('');
      setNoteConflict(null);
      setIndexStale(false);
    }
    await reloadNoteList();
  };

  const syncNow = async (force: boolean) => {
    const key = activeNoteKeyRef.current;
    const fallback: TargetSyncRow = {
      noteKey: key ?? '',
      connectorId: '',
      lastSyncedAt: 0,
      notionLastEditedTime: '',
      syncStatus: 'error',
    };
    setSyncBusy(true);
    try {
      // 先落盘并确认无冲突：失败一律中止 push，绝不把旧正文推给外部知识库
      const prepared = await prepareManualSync({
        noteKey: key,
        canWrite: noteAccessRef.current?.canWrite ?? true,
        flushDraft,
      });
      if (!prepared.ok) {
        setNoteNotice(prepared.reason);
        showToast(prepared.reason, 'error');
        setSyncInfo((prev) => ({ ...(prev ?? fallback), syncStatus: 'error', error: prepared.reason }));
        return;
      }
      const resp = await browser.runtime.sendMessage({
        type: 'notionSyncNote',
        noteKey: prepared.noteKey,
        force,
      });
      if (!resp?.ok) throw new Error(resp?.error ?? '同步失败');
      const row = resp.data as TargetSyncRow;
      setSyncInfo(row);
      if (row.skipped) showToast('内容未变化，已是最新同步');
    } catch (e) {
      const message = errorUserMessage(e);
      setSyncInfo((prev) => ({ ...(prev ?? fallback), syncStatus: 'error', error: message }));
      setNoteNotice(`同步到知识库失败：${message}`);
    } finally {
      setSyncBusy(false);
    }
  };

  /** 文件缺失只移除索引：当前详情正好是它时清空编辑状态（历史文件保留） */
  const clearNoteIfActive = (noteKey: string) => {
    if (activeNoteKeyRef.current !== noteKey) return;
    setActiveNoteKey(null);
    noteRevRef.current = 1;
    noteHashRef.current = undefined;
    setDraft('');
    setSavedDraft('');
    setSyncInfo(null);
    setNoteNotice('');
    setNoteConflict(null);
    setIndexStale(false);
  };

  return (
    <div className="min-h-screen bg-page dark:bg-page-dark text-ink dark:text-ink-dark text-[13px]">
      {/* 置顶区：header + Tabs + CourseContextBar 整体吸顶（§6） */}
      <div className="sticky top-0 z-10 bg-page/75 dark:bg-page-dark/75 backdrop-blur-[12px]">
        <Tabs
          tabs={TABS}
          active={activeTab}
          onChange={switchTab}
          rightSlot={
            <div className="flex items-center gap-1">
              {scaleControl}
              <button
                type="button"
                onClick={openOptions}
                title="设置"
                className="flex h-8 w-8 items-center justify-center rounded-full text-ink-2 dark:text-ink-2-dark transition-colors duration-150 hover:bg-surface-2 dark:hover:bg-surface-2-dark cursor-pointer"
              >
                <SettingsIcon size={16} />
              </button>
            </div>
          }
        />

        {/* CourseContextBar（§6）：分 P + 播放时间 + 当前章节 + 上下文完整度；「我的」Tab 不显示 */}
        {ctx && status !== 'no-video' && status !== 'loading' && activeTab !== 'profile' && (
          <div className="flex items-center gap-2 border-b border-line dark:border-line-dark bg-surface-2/60 dark:bg-surface-2-dark/60 px-4 py-2 text-xs text-ink-2 dark:text-ink-2-dark">
            <Badge tone="brand">P{ctx.p}</Badge>
            <span className="font-mono tnum">{formatTimestamp(playbackTime)}</span>
            {currentSectionTitle && (
              <span className="min-w-0 flex-1 truncate">{currentSectionTitle}</span>
            )}
            <span className="ml-auto shrink-0">
              <Badge tone={completenessBadge(chatState?.completeness ?? 'none').tone}>
                {completenessBadge(chatState?.completeness ?? 'none').text}
              </Badge>
            </span>
          </div>
        )}
      </div>

      <main className="p-4 space-y-4" style={{ zoom: contentScale / 13 }}>
        {/* ================= 课程 Tab ================= */}
        <div className={activeTab === 'course' ? 'space-y-4' : 'hidden'}>
        {status === 'loading' && (
          <p className="text-xs text-ink-2 dark:text-ink-2-dark">加载中…</p>
        )}


        {status === 'no-video' && (
          <Card>
            <div className="flex flex-col items-center gap-2 py-10 text-center">
              <ClapperboardIcon
                size={40}
                strokeWidth={1.5}
                className="text-ink-3 dark:text-ink-3-dark"
              />
              <p className="text-[15px] font-medium">打开 B站视频页后在这里查看课程</p>
              <p className="text-xs text-ink-2 dark:text-ink-2-dark">
                在 bilibili.com 的播放页打开本面板，即可分析当前视频、切换风格并存为笔记。
              </p>
              <p className="text-xs text-ink-2 dark:text-ink-2-dark">
                已保存的历史笔记请到「笔记」页查看。
              </p>
              <Button variant="ghost" size="sm" onClick={() => switchTab('notes')}>
                去笔记页
              </Button>
            </div>
          </Card>
        )}

        {ctx && status !== 'no-video' && status !== 'loading' && (
          <Card>
            <div className="flex gap-3">
              {ctx.cover ? (
                <img
                  src={ctx.cover}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="h-[60px] w-[96px] shrink-0 rounded-[10px] object-cover"
                />
              ) : (
                <span className="flex h-[60px] w-[96px] shrink-0 items-center justify-center rounded-[10px] gradient-brand">
                  <ClapperboardIcon size={22} className="text-white" />
                </span>
              )}
              <div className="flex-1 min-w-0">
                <h2 className="line-clamp-2 text-[15px] font-medium leading-[1.35] tracking-tight">
                  {ctx.title}
                </h2>
                <p className="mt-1 text-xs text-ink-2 dark:text-ink-2-dark">
                  <span>UP 主：{ctx.owner || '未知'}</span>
                  <span className="text-ink-3 dark:text-ink-3-dark"> · </span>
                  <span>第 {ctx.p} P</span>
                  <span className="text-ink-3 dark:text-ink-3-dark"> · </span>
                  <span>时长 {formatTimestamp(ctx.duration)}</span>
                  {ctx.pages.length > 1 && ctx.pages[ctx.p - 1] && (
                    <>
                      <span className="text-ink-3 dark:text-ink-3-dark"> · </span>
                      <span>{ctx.pages[ctx.p - 1].part}</span>
                    </>
                  )}
                </p>
              </div>
            </div>

            {status !== 'analyzing' && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                {status !== 'done' && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-ink-2 dark:text-ink-2-dark">笔记风格</span>
                    <select
                      value={style}
                      onChange={(e) => switchStyle(e.target.value as NoteStyle)}
                      title="切换笔记风格（各自缓存，不覆盖）"
                      className="cursor-pointer rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-1.5 py-1 text-xs text-ink-2 dark:text-ink-2-dark outline-none"
                    >
                      {NOTE_STYLES.map((st) => (
                        <option key={st.id} value={st.id}>
                          {st.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <span className="text-xs text-ink-2 dark:text-ink-2-dark">思考程度</span>
                  <select
                    value={reasoningEffort}
                    onChange={(e) =>
                      switchReasoningEffort(e.target.value as ReasoningEffort | '')
                    }
                    title="覆盖模型配置的 reasoning_effort，同时作用于课程分析与对话"
                    className="cursor-pointer rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-1.5 py-1 text-xs text-ink-2 dark:text-ink-2-dark outline-none"
                  >
                    <option value="">跟随模型配置</option>
                    {REASONING_EFFORT_OPTIONS.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {status === 'ready' && (
              <Button
                variant="primary"
                size="lg"
                onClick={() => analyze(false)}
                className="mt-4"
              >
                <SparklesIcon size={14} className="text-white" />
                一键分析
              </Button>
            )}

            {status === 'analyzing' && (
              <div className="mt-4 space-y-2">
                <ProgressBar value={progress.pct} />
                <div className="flex items-center justify-between gap-2">
                  <p className="min-w-0 truncate text-xs text-ink-2 dark:text-ink-2-dark">
                    {progress.text || '分析中…'}
                  </p>
                  <button
                    type="button"
                    onClick={cancel}
                    className="shrink-0 text-xs text-ink-2 dark:text-ink-2-dark hover:text-brand-500 dark:hover:text-brand-300 transition-colors cursor-pointer"
                  >
                    取消
                  </button>
                </div>
                {progress.streamText && (
                  <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-[10px] bg-surface-2 dark:bg-surface-2-dark p-3 text-xs text-ink-2 dark:text-ink-2-dark">
                    {progress.streamText}
                  </pre>
                )}
              </div>
            )}

            {status === 'no-subtitle' && (
              <div className="mt-4 space-y-3">
                <p className="flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
                  <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
                  <span>
                    该视频没有可用字幕。常见原因：UP 主未上传字幕、未开启 AI
                    字幕，或当前未登录 B站导致接口受限。
                  </span>
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => analyze(true, true)}
                  className="w-full"
                >
                  <SparklesIcon size={12} />
                  使用语音转写（Beta）
                </Button>
                <p className="text-[11px] text-ink-3 dark:text-ink-3-dark">
                  语音转写：拉取视频音轨，发送到你在设置页配置的转写服务（音频将发送至该服务）。
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => analyze(true)}
                  className="w-full"
                >
                  重试
                </Button>
              </div>
            )}

            {status === 'error' && (
              <div className="mt-4 space-y-3">
                <p className="flex items-start gap-1.5 text-xs text-red-600 dark:text-red-400">
                  <OctagonXIcon size={14} className="mt-[1px] shrink-0 text-red-500" />
                  <span>{error}</span>
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => analyze(true)}
                    className="flex-1"
                  >
                    重试
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={openOptions}
                    className="flex-1"
                  >
                    检查模型设置
                  </Button>
                </div>
              </div>
            )}
          </Card>
        )}

        {status === 'done' && result && (
          <section className="space-y-4 animate-[fadeUp_.2s_ease-out]">
            <div className="flex items-center justify-between gap-2 px-0.5">
              <span className="flex min-w-0 items-center gap-1.5 text-xs text-ink-2 dark:text-ink-2-dark">
                <CircleCheckBigIcon size={14} className="shrink-0 text-emerald-500" />
                <span className="truncate">
                  {cached ? '缓存结果' : '分析完成'}
                  {cachedModel
                    ? ` · ${cachedModel.replace(/#r=(?:none|low|medium|high|max)$/, '')}`
                    : ''}
                  {cachedEffort ? ` · 思考 ${reasoningEffortLabel(cachedEffort)}` : ''}
                  {result.tokenUsage && ` · 输入约 ${result.tokenUsage.estimatedInput} tokens`}
                </span>
                {subtitleSource === 'stt' && <Badge tone="neutral">字幕为 AI 转写</Badge>}
                {cached &&
                  !result.rawMarkdown &&
                  !result.sections.some((sec) => sec.blocks && sec.blocks.length > 0) && (
                    <Badge tone="warning">旧缓存 · 无可视化块</Badge>
                  )}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => void saveAsNote()}>
                  存为笔记
                </Button>
                <select
                  value={style}
                  onChange={(e) => switchStyle(e.target.value as NoteStyle)}
                  title="切换笔记风格（各自缓存，不覆盖）"
                  className="cursor-pointer rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-1.5 py-1 text-xs text-ink-2 dark:text-ink-2-dark outline-none"
                >
                  {NOTE_STYLES.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => analyze(true)}
                  className="flex items-center gap-1 text-xs text-ink-2 dark:text-ink-2-dark hover:text-brand-500 dark:hover:text-brand-300 transition-colors cursor-pointer"
                >
                  <RefreshCwIcon size={12} />
                  重新生成
                </button>
              </div>
            </div>

            {result.rawMarkdown ? (
              <Card>
                <p className="mb-2 flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400">
                  <TriangleAlertIcon size={14} className="shrink-0" />
                  模型未返回标准结构，以下为原文展示：
                </p>
                <pre className="whitespace-pre-wrap text-xs text-ink-2 dark:text-ink-2-dark">
                  {result.rawMarkdown}
                </pre>
              </Card>
            ) : (
              <>
                {result.outline.length > 0 && (
                  <Card>
                    <SectionTitle icon={<ListTreeIcon />} title="课程大纲" />
                    <ul>
                      {result.outline.map((o, i) => (
                        <li
                          key={i}
                          className="flex h-9 items-center gap-2 rounded-lg px-2 transition-colors hover:bg-brand-soft dark:hover:bg-brand-soft-dark"
                        >
                          <span className="w-5 font-mono text-xs tnum text-ink-3 dark:text-ink-3-dark">
                            {String(i + 1).padStart(2, '0')}
                          </span>
                          <TimestampLink seconds={o.time} onSeek={seek} />
                          <span className="min-w-0 flex-1 truncate">{o.title}</span>
                        </li>
                      ))}
                    </ul>
                  </Card>
                )}

                {result.sections.map((s, i) => (
                  <Card key={i}>
                    <SectionTitle
                      icon={<FileTextIcon />}
                      title={s.title}
                      aside={
                        <span className="flex items-center gap-1.5">
                          <TimestampLink seconds={s.start} onSeek={seek} size="md" />
                          <span className="text-ink-3 dark:text-ink-3-dark">-</span>
                          <span className="font-mono text-[12px] font-medium tnum text-ink-2 dark:text-ink-2-dark">
                            {formatTimestamp(s.end)}
                          </span>
                        </span>
                      }
                    />
                    <SectionPoints points={s.points} blocks={s.blocks} onSeek={seek} />
                  </Card>
                ))}

                {result.keyPoints.length > 0 && (
                  <Card>
                    <SectionTitle icon={<ZapIcon />} title="重点 / 难点讲解" />
                    <ul className="space-y-3">
                      {result.keyPoints.map((k, i) => (
                        <li key={i}>
                          <p className="flex items-center gap-2 font-medium">
                            {k.time !== undefined && (
                              <TimestampLink seconds={k.time} onSeek={seek} />
                            )}
                            <span>
                              <RichText text={k.point} />
                            </span>
                          </p>
                          {k.explanation && (
                            <p className="mt-1 text-xs text-ink-2 dark:text-ink-2-dark">
                              <RichText text={k.explanation} />
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </Card>
                )}

                {(result.extensions?.length ?? 0) > 0 && (
                  <Card>
                    <SectionTitle icon={<LightbulbIcon />} title="拓展知识" />
                    <ul className="space-y-3">
                      {result.extensions.map((e, i) => (
                        <li key={i}>
                          <p className="font-medium">{e.title}</p>
                          <p className="mt-1 text-xs text-ink-2 dark:text-ink-2-dark">
                            {e.detail}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </Card>
                )}

                {(result.caveats?.length ?? 0) > 0 && (
                  <Card>
                    <SectionTitle icon={<TriangleAlertIcon />} title="注意事项" />
                    <ul className="space-y-3">
                      {result.caveats.map((e, i) => (
                        <li key={i}>
                          <p className="font-medium">{e.title}</p>
                          <p className="mt-1 text-xs text-ink-2 dark:text-ink-2-dark">
                            {e.detail}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </Card>
                )}
              </>
            )}
          </section>
        )}

        </div>

        {/* ================= 对话 Tab ================= */}
        <div className={activeTab === 'chat' ? '' : 'hidden'}>
          {ctx && status !== 'no-video' && status !== 'loading' ? (
            <ChatView
              ctx={ctx}
              chatState={chatState}
              reloadChatState={reloadChatState}
              flushDraft={flushDraft}
              onSeek={seek}
              onOpenNotes={(noteKey) => void openNotes(noteKey)}
              style={style}
            />
          ) : (
            <p className="py-12 text-center text-xs text-ink-2 dark:text-ink-2-dark">
              打开 B站视频播放页后，即可基于当前课程内容提问。
            </p>
          )}
        </div>


        {/* ================= 笔记 Tab ================= */}
        <div className={activeTab === 'notes' ? 'space-y-4' : 'hidden'}>
          <NotesView
            ctx={ctx}
            notes={notes}
            allNotes={allNotes}
            noteAccess={noteAccess}
            activeNoteKey={activeNoteKey}
            pendingWriteCounts={pendingWriteCounts}
            externalIssues={externalIssues}
            draft={draft}
            savedDraft={savedDraft}
            preview={preview}
            saving={saving}
            indexStale={indexStale}
            noteConflict={noteConflict}
            noteNotice={noteNotice}
            syncInfo={syncInfo}
            syncBusy={syncBusy}
            rebindBusy={rebindBusy}
            rebindProgress={rebindProgress}
            rebindMessage={rebindMessage}
            hasBinding={noteAccess?.mode === 'index-only'}
            onReauthorize={() => void onReauthorizeNotesDirectory()}
            onDismissNotice={dismissNoteNotice}
            historyConflicts={historyConflicts}
            onResolveHistoryConflict={onResolveHistoryConflict}
            onDraftChange={onDraftChange}
            onTogglePreview={() => setPreview((v) => !v)}
            onCloseNote={closeNoteDetail}
            onOpenNote={openDetailNote}
            onReload={(notice) => void reloadFromFile(notice)}
            onOverwrite={() => void overwriteWithDraft()}
            onSync={(force) => void syncNow(force)}
            onDelete={(note) => void removeNote(note)}
            onRebind={() => void onRebindNotesDirectory()}
            onDismissRebindMessage={() => setRebindMessage(null)}
            onOpenExternalNote={openDetailNote}
            onNotesChanged={reloadNoteList}
            onRestoreVersion={restoreNoteVersion}
            onRefreshExternalNotes={refreshExternalState}
            onNotice={setNoteNotice}
            onMissingFileIndexRemoved={clearNoteIfActive}
            showToast={showToast}
            onSeek={seek}
          />
        </div>

        {/* ================= 我的 Tab ================= */}
        <div className={activeTab === 'profile' ? 'space-y-4' : 'hidden'}>
          <ProfileView visible={activeTab === 'profile'} />
        </div>
      </main>

      {saveToast && (
        <div className="pointer-events-none fixed inset-x-0 bottom-3 z-30 flex justify-center px-3">
          <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-line dark:border-line-dark bg-card dark:bg-card-dark px-3 py-2 text-xs card-shadow">
            {saveToast.tone === 'error' ? (
              <TriangleAlertIcon size={14} className="shrink-0 text-amber-500" />
            ) : (
              <CheckIcon size={14} className="shrink-0 text-emerald-500" />
            )}
            <span className="text-ink dark:text-ink-dark">{saveToast.text}</span>
            {saveToast.noteRef !== undefined && (
              <button
                type="button"
                onClick={() => {
                  const ref = saveToast.noteRef;
                  setSaveToast(null);
                  void openNotes(ref);
                }}
                className="font-medium text-brand-500 dark:text-brand-300 hover:underline cursor-pointer"
              >
                查看笔记
              </button>
            )}
            <button
              type="button"
              onClick={() => setSaveToast(null)}
              aria-label="关闭提示"
              className="text-ink-3 dark:text-ink-3-dark hover:text-ink dark:hover:text-ink-dark cursor-pointer"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
