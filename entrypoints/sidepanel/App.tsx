/** Side Panel 主界面：课程 / 对话 / 笔记 / 我的 四 Tab + 顶部 CourseContextBar（讨论稿 §6） */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import TimestampLink from '../../components/TimestampLink';
import MarkdownPreview from '../../components/MarkdownPreview';
import Tabs, { type TabItem } from '../../components/Tabs';
import ChatView from './ChatView';
import NoteMigrationPanel from '../../components/NoteMigrationPanel';
import ProfileView from './ProfileView';
import {
  Badge,
  Button,
  Card,
  Input,
  ProgressBar,
  SectionTitle,
  type BadgeTone,
} from '../../components/ui';
import {
  CircleCheckBigIcon,
  ClapperboardIcon,
  CheckIcon,
  CloudUploadIcon,
  FileTextIcon,
  GraduationCapIcon,
  LightbulbIcon,
  ListTreeIcon,
  NotebookPenIcon,
  OctagonXIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
  ZapIcon,
} from '../../components/icons';
import { formatTimestamp } from '../../lib/types';
import {
  deleteSummaryCache,
  getCachedSummaryByStyle,
  getPrefs,
  listCourseLibrary,
  setPrefs,
  type LibraryCourse,
  type NotionMappingRow,
  type SubtitleSource,
} from '../../lib/storage';
import {
  buildNoteCards,
  ensureTrashCleanup,
  listTrashEntries,
  NoteConflictError,
  NoteFileConflictError,
  noteForPart,
  noteForStyle,
  noteStore,
  purgeTrashEntry,
  rescanNotesDirectory,
  resolveNoteAccess,
  restoreTrashEntry,
  searchNoteCards,
  type NoteAccess,
  type NoteRecord,
  type NoteRef,
  type TrashEntry,
} from '../../lib/notes';
import {
  canWriteNotes as canWriteNotesDirectory,
  pickBindingDirectory,
  resolveBindingState,
  saveBindingDir,
  type BindingStatus,
} from '../../lib/notes/bindingDir';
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
import type { Completeness } from '../../lib/chat';
import type { ReasoningEffort } from '../../lib/llm';
import { hasQaSection, mergeCourseIntoNote } from '../../lib/chat';
import {
  analysisToMarkdown,
  blocksToMarkdown,
  stripBlocksFromContent,
  canSaveAnalysisToVideo,
  NOTE_STYLES,
  noteStyleLabel,
  type AnalysisResult,
  type NoteStyle,
  type VideoIdentity,
} from '../../lib/summarize';
import VisualBlocks from '../../components/VisualBlocks';
import RichText from '../../components/RichText';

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

/** 一组笔记的待写入总数（聊天因权限缺失尚未落盘的问答） */
function pendingCountOfNotes(
  notes: { noteKey: string }[],
  counts: PendingNoteWriteCounts,
): number {
  return notes.reduce((sum, note) => sum + (counts[note.noteKey] ?? 0), 0);
}

interface ProgressState {
  text: string;
  streamText: string;
  /** 真实进度百分比（chunk 阶段 0–90，reduce 封顶 95，完成即 100） */
  pct: number;
}

/** 同步徽章文案与色调 */
function syncBadge(
  mapping: NotionMappingRow | null,
  note: NoteRecord | undefined,
): { text: string; tone: BadgeTone } {
  const status = mapping?.syncStatus ?? (note?.dirty ? 'pending' : 'synced');
  switch (status) {
    case 'syncing':
      return { text: '同步中…', tone: 'brand' };
    case 'synced':
      return { text: '已同步', tone: 'success' };
    case 'conflict':
      return { text: '冲突', tone: 'warning' };
    case 'error':
      return { text: '同步失败', tone: 'danger' };
    default:
      return { text: '未同步', tone: 'neutral' };
  }
}

/** 去掉笔记的元信息引用块（> 开头的行），用于判断内容是否被手动改过 */
function stripMetaHeader(md: string): string {
  return md
    .split('\n')
    .filter((line) => !line.startsWith('>'))
    .join('\n')
    .trim();
}

/** CAS 冲突的最新内容：Dexie 与文件化实现各有一种错误类型 */
function conflictOf(error: unknown): NoteRecord | undefined {
  if (error instanceof NoteConflictError) return error.latest;
  if (error instanceof NoteFileConflictError) return error.latest;
  return undefined;
}

/** 单个视频（bvid+cid+风格）的分析视图状态：每个视频各存一份，互不覆盖 */
interface AnalysisView {
  status: Exclude<Status, 'loading' | 'no-video'>;
  result: AnalysisResult | null;
  resultId: VideoIdentity | null;
  cached: boolean;
  cachedModel: string;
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
  subtitleSource: null,
  error: '',
  progress: { text: '', streamText: '', pct: 0 },
};

/** 视图键：同一视频的不同风格、不同分P 各自独立 */
function viewKeyOf(id: { bvid: string; cid: number }, style: NoteStyle): string {
  return `${id.bvid}:${id.cid}:${style}`;
}

/**
 * 笔记卡片封面：只消费封面 URL；没有 URL、空白 URL 或图片加载失败时显示占位图。
 * 不下载、不缓存封面（spec #1「封面只存 URL」）。
 */
function NoteCover({ url }: { url?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  if (!url || failed) {
    return (
      <span className="flex h-[48px] w-[76px] shrink-0 items-center justify-center rounded-lg gradient-brand">
        <ClapperboardIcon size={18} className="text-white" />
      </span>
    );
  }
  return (
    <img
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="h-[48px] w-[76px] shrink-0 rounded-lg object-cover"
    />
  );
}

/** 详情页分P/风格 chip 的选中态样式 */
/** 非已授权状态的可读说明（重新选择目录时给出明确原因） */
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

/**
 * 笔记页内联的目录恢复入口：未绑定 / 目录不可用时直接重新选择目录，
 * 选完扫描已有笔记文件并重建索引；失败原因原样展示。
 */
function NotesRebindPrompt({
  mode,
  busy,
  progress,
  message,
  onRebind,
}: {
  mode: NoteAccess['mode'];
  busy: boolean;
  progress: { done: number; total: number } | null;
  message: { kind: 'ok' | 'err'; text: string } | null;
  onRebind(): void;
}) {
  const needsRebind = mode !== 'file';
  if (!needsRebind && !message) return null;
  return (
    <div className="mb-2 rounded-[10px] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
      {needsRebind && (
        <>
          <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-300">
            <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
            <span>
              {mode === 'dexie-preview'
                ? '尚未绑定笔记目录：当前是 Dexie 存量预览（只读）。选择目录后会扫描已有笔记文件并恢复列表。'
                : '笔记目录当前不可用：只显示索引元数据。重新选择目录并扫描后即可继续阅读与编辑。'}
            </span>
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button variant="primary" size="sm" disabled={busy} onClick={onRebind}>
              <SettingsIcon size={12} />
              {busy ? '扫描中…' : mode === 'dexie-preview' ? '选择笔记目录' : '重新选择目录'}
            </Button>
            {progress && (
              <span className="text-[11px] text-ink-2 dark:text-ink-2-dark tnum">
                扫描笔记文件 {progress.done}/{progress.total}
              </span>
            )}
          </div>
        </>
      )}
      {message && (
        <p
          className={`${needsRebind ? 'mt-1.5 ' : ''}text-[11px] ${
            message.kind === 'ok'
              ? 'text-emerald-600 dark:text-emerald-400'
              : 'text-red-600 dark:text-red-400'
          }`}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}

function chipClass(active: boolean): string {
  return `rounded-full px-2 py-0.5 text-xs transition-colors cursor-pointer ${
    active
      ? 'bg-brand-soft dark:bg-brand-soft-dark text-brand-500 dark:text-brand-300'
      : 'bg-surface-2 dark:bg-surface-2-dark text-ink-2 dark:text-ink-2-dark hover:text-ink dark:hover:text-ink-dark'
  }`;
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
  const [syncInfo, setSyncInfo] = useState<NotionMappingRow | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  /** 笔记区内联提示（身份守卫拦截 / CAS 冲突刷新 / 写盘失败） */
  const [noteNotice, setNoteNotice] = useState('');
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

  // ---- 笔记风格 / 内容字号 / 课程库（跨域只读） ----
  const [style, setStyle] = useState<NoteStyle>('standard');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | ''>('');
  const [contentScale, setContentScale] = useState(13);
  const [library, setLibrary] = useState<LibraryCourse[] | null>(null);
  const [viewing, setViewing] = useState<{
    course: LibraryCourse;
    result: AnalysisResult | null;
    style: NoteStyle;
    notes: NoteRecord[];
  } | null>(null);
  const [libraryNoteKey, setLibraryNoteKey] = useState<string | null>(null);
  const [allNotes, setAllNotes] = useState<NoteRecord[] | null>(null);
  /** 笔记页顶部搜索框：标题搜索（大小写不敏感、trim） */
  const [noteQuery, setNoteQuery] = useState('');
  /** 回收站面板：条目列表 / 错误文案 / 正在恢复或删除的条目 */
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashEntries, setTrashEntries] = useState<TrashEntry[] | null>(null);
  const [trashError, setTrashError] = useState('');
  const [trashBusy, setTrashBusy] = useState<string | null>(null);

  // ---- 当前视频的分析视图（按 视频+分P+风格 隔离） ----
  const currentKey = ctx && style ? viewKeyOf(ctx, style) : null;
  const view = (currentKey && views[currentKey]) || EMPTY_VIEW;
  const status: Status = !ctxProbed ? 'loading' : !ctx ? 'no-video' : view.status;
  const { result, resultId, cached, cachedModel, subtitleSource, error, progress } = view;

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
  /** 按视频聚合的卡片；详情页只消费这里的视频/分P/风格信息 */
  const noteCards = useMemo(() => buildNoteCards(noteSource ?? []), [noteSource]);
  const visibleCards = useMemo(() => searchNoteCards(noteCards, noteQuery), [noteCards, noteQuery]);
  const activeCard = activeNote
    ? noteCards.find((card) => card.bvid === activeNote.bvid)
    : undefined;
  const noteTotal = noteCards.reduce((sum, card) => sum + card.noteCount, 0);
  /** 访问模式跟随 resolveNoteAccess；未探测完前沿用旧行为按可读可写处理 */
  const canReadNotes = noteAccess?.canReadContent ?? true;
  const canWriteNotes = noteAccess?.canWrite ?? true;
  /** 外部同步仍按 Dexie 行号工作；文件化笔记没有行号 */
  const activeNoteRowId = activeNote?.id;
  const activeNoteRowIdRef = useRef(activeNoteRowId);
  activeNoteRowIdRef.current = activeNoteRowId;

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
          };
        }
        return { ...v, status: 'ready', result: null, resultId: null, cached: false, cachedModel: '' };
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
          setVResult(e.result);
          setVStatus('done');
          close();
          break;
        case 'done-cached':
          captureResultId(e);
          setVSubtitleSource(e.subtitleSource ?? null);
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

  /** 非视频页的跳转：新标签打开 B站并按 ?t= 定位 */
  const openVideoAt = (course: LibraryCourse, cid: number, seconds: number) => {
    const idx = course.parts.findIndex((x) => x.cid === cid);
    const p = idx >= 0 ? idx + 1 : 1;
    const t = Math.floor(seconds);
    const url = `https://www.bilibili.com/video/${course.bvid}?${p > 1 ? `p=${p}&` : ''}t=${t}`;
    void browser.tabs.create({ url });
  };

  const seek = (seconds: number) => {
    const c = ctxRef.current;
    if (c) {
      void browser.runtime.sendMessage({ type: 'seek', seconds, p: c.p }).catch(() => {});
      return;
    }
    if (viewing) {
      openVideoAt(viewing.course, viewing.course.latestCid, seconds);
      return;
    }
    // 无视频的笔记详情：新标签打开该笔记对应的视频与分P位置
    if (activeNote) openAt(activeNote.bvid, activeNote.cid, seconds);
  };

  const openOptions = () => void browser.runtime.openOptionsPage();

  // ---- 笔记逻辑 ----

  const refreshSyncInfo = useCallback(async (noteId: number) => {
    try {
      const resp = await browser.runtime.sendMessage({ type: 'connectorSyncStatus', noteId });
      if (activeNoteRowIdRef.current === noteId) {
        setSyncInfo((resp?.data ?? null) as NotionMappingRow | null);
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

      await saveBindingDir(handle);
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

      setNoteAccess(await resolveNoteAccess());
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
  }, [rebindBusy, reloadNoteList]);


  // 同步状态轮询（编辑器打开期间 2s 一次，本地消息开销极低）
  useEffect(() => {
    if (!activeNoteRowId) return;
    void refreshSyncInfo(activeNoteRowId);
    const timer = setInterval(() => void refreshSyncInfo(activeNoteRowId), 2000);
    return () => clearInterval(timer);
  }, [activeNoteRowId, refreshSyncInfo]);

  /**
   * 立即落盘未保存的草稿（切换笔记 / 卸载前调用）。
   * CAS 同时校验 rev + contentHash：文件被外部改过时刷新编辑器，绝不静默覆盖；
   * 写盘失败（权限/磁盘）明确提示，不把改动留在缓存里。
   */
  const flushDraft = useCallback(async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const key = activeNoteKeyRef.current;
    const content = draftRef.current;
    if (!key || content === savedDraftRef.current) return;
    if (noteAccessRef.current && !noteAccessRef.current.canWrite) return;
    // 冲突未决时不自动重试：等用户选择重新加载或覆盖
    if (noteConflictRef.current) return;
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
      if (saved.id !== undefined) {
        void browser.runtime
          .sendMessage({ type: 'noteSaved', noteId: saved.id })
          .catch(() => {});
        void refreshSyncInfo(saved.id);
      }
    } catch (e) {
      if (e instanceof NoteFileConflictError) {
        // 文件赢：保留用户草稿，等用户在冲突面板选择「重新加载 / 用我的版本覆盖」
        setNoteConflict(e.latest !== undefined ? { latest: e.latest } : {});
        setNoteNotice('');
      } else if (e instanceof NoteConflictError) {
        // 问答追加等 Dexie 冲突：以最新内容为准刷新编辑器（§9.13）
        const latest = e.latest;
        noteRevRef.current = latest.rev;
        noteHashRef.current = latest.contentHash;
        setDraft(latest.contentMd);
        setSavedDraft(latest.contentMd);
        setNoteNotice('检测到新问答记录，笔记已刷新');
        if (latest.id !== undefined) void refreshSyncInfo(latest.id);
      } else {
        const message = e instanceof Error ? e.message : String(e);
        setNoteNotice(`保存笔记失败：${message}`);
        setSaveToast({ text: `保存笔记失败：${message}`, tone: 'error' });
      }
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
      const note =
        (await noteStore.reload(key)) ?? (await noteStore.get(key));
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
      setNoteNotice(`重新加载笔记失败：${e instanceof Error ? e.message : String(e)}`);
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
    const latest = noteConflict?.latest;
    setSaving(true);
    try {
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
      if (saved.id !== undefined) void refreshSyncInfo(saved.id);
    } catch (e) {
      setNoteNotice(`覆盖保存失败：${e instanceof Error ? e.message : String(e)}`);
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

  // 无视频上下文：进入课程库（只读）；笔记 Tab 拉全量笔记
  useEffect(() => {
    if (ctx) {
      setLibrary(null);
      setViewing(null);
      setAllNotes(null);
      return;
    }
    void listCourseLibrary().then(setLibrary);
    if (activeTab === 'notes') void loadAllNotes();
  }, [ctx?.bvid, ctx?.cid, activeTab, loadAllNotes]);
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
      const m = msg as { type?: string; noteId?: number; message?: string };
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
      if (m?.type !== 'noteChanged') return;
      const c = ctxRef.current;
      if (c) void loadNotes(c.bvid);
      if (typeof m.noteId === 'number') void refreshSyncInfo(m.noteId);
      if (draftRef.current !== savedDraftRef.current) return; // 用户有未落盘修改：草稿优先
      const key = activeNoteKeyRef.current;
      if (!key) return;
      void noteStore.get(key).then((note) => {
        if (!note) return;
        if (activeNoteKeyRef.current !== key) return;
        if (draftRef.current !== savedDraftRef.current) return;
        noteRevRef.current = note.rev;
        noteHashRef.current = note.contentHash;
        setDraft(note.contentMd);
        setSavedDraft(note.contentMd);
        setIndexStale(note.indexStale === true);
      });
    };
    browser.runtime.onMessage.addListener(listener);
    return () => browser.runtime.onMessage.removeListener(listener);
  }, [loadNotes, refreshSyncInfo]);

  /** 「查看」写入回执：切到笔记 Tab 并打开对应笔记（支持 noteKey 或旧行号） */
  const openNotes = useCallback(
    async (ref?: NoteRef) => {
      await flushDraft();
      setActiveTab('notes');
      if (noteConflictRef.current) {
        setNoteNotice('当前笔记存在文件冲突：请先选择「重新加载文件」或「用我的版本覆盖」');
        return;
      }
      if (ref === undefined) return;
      const c = ctxRef.current;
      const rows = c ? await loadNotes(c.bvid) : await loadAllNotes();
      const note =
        (typeof ref === 'number'
          ? rows.find((row) => row.id === ref)
          : rows.find((row) => row.noteKey === ref)) ?? (await noteStore.get(ref));
      if (!note) return;
      setActiveNoteKey(note.noteKey);
      noteRevRef.current = note.rev;
      noteHashRef.current = note.contentHash;
      setDraft(note.contentMd);
      setSavedDraft(note.contentMd);
      setPreview(true);
      setSyncInfo(null);
      setNoteNotice('');
      setNoteConflict(null);
      // 文件 rev/hash 与索引不一致（外部改过）：提示可重新加载，由用户决定何时接受
      setIndexStale(note.indexStale === true);
      if (note.id !== undefined) void refreshSyncInfo(note.id);
    },
    [flushDraft, loadNotes, loadAllNotes, refreshSyncInfo],
  );

  const switchTab = (key: TabKey) => {
    void flushDraft();
    setActiveTab(key);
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
    void flushDraft().then(() => {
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
    await flushDraft();
    // 折叠/切换期间后台可能追加了问答：以库里最新内容为准，列表行可能是旧快照
    const fresh = await noteStore.get(note.noteKey);
    const src = fresh ?? note;
    setActiveNoteKey(src.noteKey);
    noteRevRef.current = src.rev;
    noteHashRef.current = src.contentHash;
    setDraft(src.contentMd);
    setSavedDraft(src.contentMd);
    // 全页详情默认渲染预览，编辑是显式切换
    setPreview(true);
    setSyncInfo(null);
    setNoteNotice('');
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
      await flushDraft();
      const fresh = await noteStore.get(noteKey);
      if (fresh) await selectNote(fresh);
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
    await flushDraft();
    const part =
      c.pages.length > 1 && c.pages[c.p - 1] ? ` · P${c.p} ${c.pages[c.p - 1].part}` : '';
    const courseMd = analysisToMarkdown(r, {
      videoTitle: c.title,
      partLabel:
        c.pages.length > 1 ? `P${c.p} ${c.pages[c.p - 1]?.part ?? ''}` : undefined,
      owner: c.owner,
      url: `https://www.bilibili.com/video/${c.bvid}${c.p > 1 ? `?p=${c.p}` : ''}`,
      generatedAt: new Date(),
    });
    const blocks = r.sections.flatMap((sec) => sec.blocks ?? []);
    const title = `${c.title}${part}`;
    const partTitle = c.pages.length > 1 ? c.pages[c.p - 1]?.part : c.title;
    // 同一视频同一分P同一风格只允许一份笔记：已存在就合并，换风格则新建一份
    const existing = notes.find(
      (n) => n.cid === c.cid && n.style === style && n.source !== 'manual',
    );
    let noteKey: string | undefined;
    let noteRowId: number | undefined;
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
          { contentMd: finalMd, blocks, style, title },
          {
            expectedRev: existing.rev,
            ...(existing.contentHash !== undefined
              ? { expectedContentHash: existing.contentHash }
              : {}),
          },
        );
        noteKey = saved.noteKey;
        noteRowId = saved.id;
        noteRev = saved.rev;
        mergedIntoExisting = true;
      } catch (e) {
        const conflict = conflictOf(e);
        if (!conflict) {
          const message = e instanceof Error ? e.message : String(e);
          setNoteNotice(`保存笔记失败：${message}`);
          setSaveToast({ text: `保存笔记失败：${message}`, tone: 'error' });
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
            { contentMd: finalMd, blocks, style, title },
            {
              expectedRev: base.rev,
              ...(base.contentHash !== undefined
                ? { expectedContentHash: base.contentHash }
                : {}),
            },
          );
          noteKey = saved.noteKey;
          noteRowId = saved.id;
          noteRev = saved.rev;
          mergedIntoExisting = true;
        } catch (e2) {
          const message = e2 instanceof Error ? e2.message : String(e2);
          setNoteNotice(`保存笔记失败：${message}`);
          setSaveToast({ text: `保存笔记失败：${message}`, tone: 'error' });
          return;
        }
      }
    } else {
      const created = await noteStore.create({
        bvid: c.bvid,
        cid: c.cid,
        title,
        contentMd: courseMd,
        source: 'ai',
        style,
        blocks,
        videoTitle: c.title,
        ...(partTitle ? { partTitle } : {}),
        owner: c.owner,
        ...(c.cover ? { cover: c.cover } : {}),
        duration: c.pages[c.p - 1]?.duration ?? c.duration,
      });
      noteKey = created.noteKey;
      noteRowId = created.id;
      noteRev = created.rev;
    }
    await loadNotes(c.bvid);
    setActiveNoteKey(noteKey ?? null);
    noteRevRef.current = noteRev;
    noteHashRef.current =
      (await (noteKey ? noteStore.get(noteKey) : Promise.resolve(undefined)))?.contentHash;
    setDraft(finalMd);
    setSavedDraft(finalMd);
    setPreview(true);
    setSyncInfo(null);
    setNoteConflict(null);
    setIndexStale(false);
    if (noteRowId !== undefined) {
      void browser.runtime.sendMessage({ type: 'noteSaved', noteId: noteRowId }).catch(() => {});
      void refreshSyncInfo(noteRowId);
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

  // ---- 风格 / 字号 / 课程库操作 ----

  const switchStyle = (next: NoteStyle) => {
    setStyle(next);
    void setPrefs({ defaultStyle: next });
  };

  const switchReasoningEffort = (next: ReasoningEffort | '') => {
    setReasoningEffort(next);
    void setPrefs({ reasoningEffort: next || undefined });
  };

  const SCALES = [12, 13, 14, 16, 18];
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
      await flushDraft();
      if (ctxRef.current) await loadNotes(ctxRef.current.bvid);
      else await loadAllNotes();
      setActiveNoteKey(null);
      setPreview(true);
      setNoteConflict(null);
      setIndexStale(false);
    })();
  };

  const refreshLibrary = async () => {
    setLibrary(await listCourseLibrary());
  };

  const openCourse = async (course: LibraryCourse) => {
    setLibraryNoteKey(null);
    const row = await getCachedSummaryByStyle(
      course.bvid,
      course.latestCid,
      course.latestStyle,
    );
    setViewing({
      course,
      result: row?.result ?? null,
      style: course.latestStyle,
      notes: await noteStore.list({ bvid: course.bvid }),
    });
  };

  const switchViewingStyle = async (course: LibraryCourse, next: NoteStyle) => {
    const row = await getCachedSummaryByStyle(course.bvid, course.latestCid, next);
    setViewing((v) => (v ? { ...v, style: next, result: row?.result ?? null } : v));
  };

  /** 非视频页里按笔记/课程定位播放位置 */
  const openAt = (bvid: string, cid: number, seconds: number) => {
    const course =
      library?.find((c) => c.bvid === bvid) ?? (viewing?.course.bvid === bvid ? viewing.course : null);
    if (course) {
      openVideoAt(course, cid, seconds);
      return;
    }
    void browser.tabs.create({
      url: `https://www.bilibili.com/video/${bvid}?t=${Math.floor(seconds)}`,
    });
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
    try {
      await noteStore.remove(note.noteKey);
      showToast(`已移入回收站「${note.title}」（30 天内可恢复）`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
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

  const openTrash = async () => {
    setTrashOpen(true);
    setTrashEntries(null);
    setTrashError('');
    try {
      setTrashEntries(await listTrashEntries());
    } catch (e) {
      setTrashEntries([]);
      setTrashError(
        `无法读取回收站：${e instanceof Error ? e.message : String(e)}。请到设置页重新授权笔记目录。`,
      );
    }
  };

  const closeTrash = () => {
    setTrashOpen(false);
    setTrashEntries(null);
    setTrashError('');
  };

  const restoreTrashItem = async (entry: TrashEntry) => {
    setTrashBusy(entry.entryName);
    setTrashError('');
    try {
      await restoreTrashEntry(entry.entryName);
      showToast(`已恢复笔记${entry.title ? `「${entry.title}」` : ''}`);
      closeTrash();
      await reloadNoteList();
    } catch (e) {
      setTrashError(`恢复失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTrashBusy(null);
    }
  };

  const purgeTrashItem = async (entry: TrashEntry) => {
    if (
      !confirm(
        `永久删除回收站中的笔记${entry.title ? `「${entry.title}」` : ''}？此操作不可恢复。`,
      )
    ) {
      return;
    }
    setTrashBusy(entry.entryName);
    setTrashError('');
    try {
      await purgeTrashEntry(entry.entryName);
      setTrashEntries((prev) => prev?.filter((item) => item.entryName !== entry.entryName) ?? prev);
      showToast('已永久删除回收站条目');
    } catch (e) {
      setTrashError(`永久删除失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTrashBusy(null);
    }
  };

  const syncNow = async (force: boolean) => {
    const id = activeNoteRowIdRef.current;
    if (!id) {
      setNoteNotice('文件化笔记的外部同步尚未接入（本地文件已保存）。');
      return;
    }
    setSyncBusy(true);
    try {
      await flushDraft();
      const resp = await browser.runtime.sendMessage({
        type: 'notionSyncNote',
        noteId: id,
        force,
      });
      if (!resp?.ok) throw new Error(resp?.error ?? '同步失败');
      setSyncInfo(resp.data as NotionMappingRow);
    } catch (e) {
      setSyncInfo((prev) => ({
        ...(prev ?? { noteId: id, lastSyncedAt: 0, notionLastEditedTime: '' }),
        syncStatus: 'error',
        error: (e as Error).message,
      }));
    } finally {
      setSyncBusy(false);
    }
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
          <div className="space-y-3">
            <p className="text-xs text-ink-2 dark:text-ink-2-dark">
              当前不在 B站视频页。以下是已解析的课程，可只读查看；要解析新视频请打开 bilibili.com 播放页。
            </p>
            {library === null ? (
              <p className="text-xs text-ink-2 dark:text-ink-2-dark">加载中…</p>
            ) : library.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-12 text-center">
                <GraduationCapIcon
                  size={40}
                  strokeWidth={1.5}
                  className="text-ink-3 dark:text-ink-3-dark"
                />
                <p className="text-[15px] font-medium">课程库还是空的。</p>
                <p className="text-xs text-ink-2 dark:text-ink-2-dark">
                  打开 bilibili.com 的任意视频播放页并完成一次分析，这里就会出现。
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {library.map((c) => (
                  <button
                    key={c.bvid}
                    type="button"
                    onClick={() => void openCourse(c)}
                    className={`flex w-full items-center gap-3 rounded-[12px] border bg-card dark:bg-card-dark p-2.5 text-left transition-colors hover:bg-surface-2 dark:hover:bg-surface-2-dark cursor-pointer ${
                      viewing?.course.bvid === c.bvid
                        ? 'border-brand-500'
                        : 'border-line dark:border-line-dark'
                    }`}
                  >
                    {c.cover ? (
                      <img
                        src={c.cover}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="h-[48px] w-[76px] shrink-0 rounded-lg object-cover"
                      />
                    ) : (
                      <span className="flex h-[48px] w-[76px] shrink-0 items-center justify-center rounded-lg gradient-brand">
                        <ClapperboardIcon size={18} className="text-white" />
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium">{c.title}</span>
                      <span className="mt-0.5 block truncate text-xs text-ink-3 dark:text-ink-3-dark">
                        {c.owner || '未知UP'} ·{' '}
                        {c.styles.length > 0
                          ? c.styles.map((st) => noteStyleLabel(st)).join(' / ')
                          : '无分析'}
                        {c.hasNotes ? ' · 有笔记' : ''}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}

            {viewing && (
              <Card>
                <div className="flex items-center justify-between gap-2">
                  <p className="min-w-0 flex-1 truncate text-[13px] font-medium">
                    {viewing.course.title}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      if (
                        !confirm(
                          `确定删除《${viewing.course.title}》的全部分析缓存？笔记会保留。`,
                        )
                      )
                        return;
                      void deleteSummaryCache(viewing.course.bvid).then(async () => {
                        setViewing(null);
                        await refreshLibrary();
                        showToast('已删除该课程的分析缓存');
                      });
                    }}
                    className="shrink-0 text-xs text-ink-3 dark:text-ink-3-dark hover:text-red-500 transition-colors cursor-pointer"
                    title="删除该课程的全部分析结果缓存（笔记保留）"
                  >
                    删除分析缓存
                  </button>
                </div>

                {viewing.course.styles.length > 1 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {viewing.course.styles.map((st) => (
                      <button
                        key={st}
                        type="button"
                        onClick={() => void switchViewingStyle(viewing.course, st)}
                        className={`rounded-full px-2 py-0.5 text-xs transition-colors cursor-pointer ${
                          st === viewing.style
                            ? 'bg-brand-soft dark:bg-brand-soft-dark text-brand-500 dark:text-brand-300'
                            : 'bg-surface-2 dark:bg-surface-2-dark text-ink-2 dark:text-ink-2-dark'
                        }`}
                      >
                        {noteStyleLabel(st)}
                      </button>
                    ))}
                  </div>
                )}

                <div className="mt-3 max-h-[420px] overflow-y-auto rounded-[10px] border border-line dark:border-line-dark p-3">
                  {viewing.result ? (
                    <MarkdownPreview
                      markdown={
                        analysisToMarkdown(viewing.result) +
                        blocksToMarkdown(viewing.result.sections.flatMap((sec) => sec.blocks ?? []))
                      }
                      onSeek={seek}
                    />
                  ) : (
                    <p className="text-xs text-ink-2 dark:text-ink-2-dark">该课程暂无分析结果。</p>
                  )}
                </div>

                {viewing.notes.length > 0 && (
                  <div className="mt-3 space-y-1">
                    <p className="text-xs font-medium text-ink-2 dark:text-ink-2-dark">笔记</p>
                    {viewing.notes.map((n) => (
                      <div key={n.noteKey}>
                        <button
                          type="button"
                          onClick={() =>
                            setLibraryNoteKey(
                              libraryNoteKey === n.noteKey ? null : n.noteKey,
                            )
                          }
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-surface-2 dark:hover:bg-surface-2-dark cursor-pointer"
                        >
                          <span className="min-w-0 flex-1 truncate">{n.title}</span>
                          <span className="shrink-0 text-ink-3 dark:text-ink-3-dark tnum">
                            {new Date(n.updatedAt).toLocaleDateString('zh-CN')}
                          </span>
                        </button>
                        {libraryNoteKey === n.noteKey &&
                          (noteAccess?.canReadContent ?? true) && (
                          <div className="border-t border-line dark:border-line-dark px-2 py-2">
                            <div className="max-h-72 overflow-y-auto">
                              <MarkdownPreview
                                markdown={
                                  n.blocks?.length
                                    ? stripBlocksFromContent(n.contentMd, n.blocks)
                                    : n.contentMd
                                }
                                onSeek={(sec) => openAt(n.bvid, n.cid, sec)}
                              />
                            </div>
                            {n.blocks && n.blocks.length > 0 && (
                              <VisualBlocks
                                blocks={n.blocks}
                                onSeek={(sec) => openAt(n.bvid, n.cid, sec)}
                              />
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            )}
          </div>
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
              <div className="mt-3 flex items-center justify-between gap-2">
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
                  <option value="none">关闭思考</option>
                  <option value="low">低</option>
                  <option value="medium">中</option>
                  <option value="high">高</option>
                  <option value="max">最大</option>
                </select>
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
                  {cached && cachedModel
                    ? ` · ${cachedModel.replace(/#r=(?:none|low|medium|high|max)$/, '')}`
                    : ''}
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
                        <span className="flex items-center gap-1">
                          <TimestampLink seconds={s.start} onSeek={seek} />
                          <span className="text-ink-3 dark:text-ink-3-dark">-</span>
                          <span className="font-mono text-[11px] tnum">
                            {formatTimestamp(s.end)}
                          </span>
                        </span>
                      }
                    />
                    <ul className="list-disc space-y-1 pl-5 marker:text-ink-3 dark:marker:text-ink-3-dark text-ink-2 dark:text-ink-2-dark">
                      {s.points.map((p, j) => (
                        <li key={j}>
                          <RichText text={p} />
                        </li>
                      ))}
                    </ul>
                    {s.blocks && s.blocks.length > 0 && (
                      <VisualBlocks blocks={s.blocks} onSeek={seek} />
                    )}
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
              onOpenNotes={(noteId) => void openNotes(noteId)}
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
          {trashOpen ? (
            /* 回收站：删除的笔记整组保留 30 天，可恢复或永久删除 */
            <Card>
              <div className="flex items-center gap-1">
                <Button
                  variant="link"
                  size="sm"
                  onClick={closeTrash}
                  className="shrink-0 px-0"
                >
                  ← 返回
                </Button>
                <p className="min-w-0 flex-1 text-[13px] font-medium">回收站</p>
                <span className="shrink-0 text-[11px] text-ink-3 dark:text-ink-3-dark">
                  保留 30 天
                </span>
              </div>

              <p className="mt-1.5 text-[11px] text-ink-3 dark:text-ink-3-dark">
                删除的笔记会整组（正文、可视化块与历史版本）保留 30 天，之后自动永久删除。
              </p>

              {trashError && (
                <p className="mt-2 flex items-start gap-1.5 rounded-[10px] bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
                  <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
                  <span>{trashError}</span>
                </p>
              )}

              {noteAccess && noteAccess.mode !== 'file' && !trashError && (
                <p className="mt-2 text-[11px] text-ink-3 dark:text-ink-3-dark">
                  {noteAccess.mode === 'dexie-preview'
                    ? '尚未绑定笔记目录：回收站只存在于笔记目录中，绑定后可查看。'
                    : '笔记目录当前不可用：无法查看或恢复回收站内容。请到设置页重新授权。'}
                </p>
              )}

              {trashEntries === null ? (
                <p className="mt-3 text-xs text-ink-2 dark:text-ink-2-dark">加载中…</p>
              ) : trashEntries.length === 0 ? (
                <p className="mt-3 text-xs text-ink-2 dark:text-ink-2-dark">回收站为空。</p>
              ) : (
                <div className="mt-3 space-y-2">
                  {trashEntries.map((entry) => (
                    <div
                      key={entry.entryName}
                      className="flex items-start gap-2 rounded-[12px] border border-line dark:border-line-dark bg-card dark:bg-card-dark p-2.5"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">
                          {entry.title || '（无标题笔记）'}
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] text-ink-3 dark:text-ink-3-dark">
                          {entry.noteKey} · 删除于{' '}
                          {new Date(entry.deletedAt).toLocaleString('zh-CN')}
                        </span>
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={trashBusy === entry.entryName}
                        onClick={() => void restoreTrashItem(entry)}
                        title="恢复笔记到原路径并重建索引"
                      >
                        恢复
                      </Button>
                      <Button
                        variant="dangerGhost"
                        size="sm"
                        disabled={trashBusy === entry.entryName}
                        onClick={() => void purgeTrashItem(entry)}
                        title="永久删除，不可恢复"
                      >
                        永久删除
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          ) : activeNote ? (
            /* 全页详情：占满笔记 Tab，默认预览，返回回到卡片列表 */
            <Card>
              <div className="flex items-center gap-1">
                <Button
                  variant="link"
                  size="sm"
                  onClick={closeNoteDetail}
                  className="shrink-0 px-0"
                >
                  ← 返回
                </Button>
                <p
                  className="min-w-0 flex-1 truncate text-[13px] font-medium"
                  title={activeNote.title}
                >
                  {activeNote.title}
                </p>
                <Badge tone={syncBadge(syncInfo, activeNote).tone}>
                  {syncBadge(syncInfo, activeNote).text}
                </Badge>
              </div>

              {noteNotice && (
                <p className="mt-2 flex items-start gap-1.5 rounded-[10px] bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
                  <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
                  <span>{noteNotice}</span>
                </p>
              )}

              {noteConflict && (
                <div className="mt-2 space-y-2 rounded-[10px] border border-amber-500/40 bg-amber-500/10 px-3 py-2">
                  <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300">
                    <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
                    <span>
                      笔记文件已被外部修改，当前草稿尚未保存。重新加载会以文件为准、
                      丢弃未保存的修改；覆盖会把外部版本存入 .history/。
                    </span>
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={saving}
                      onClick={() => void reloadFromFile()}
                    >
                      重新加载文件
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={saving || !canWriteNotes}
                      onClick={() => void overwriteWithDraft()}
                    >
                      {saving ? '覆盖中…' : '用我的版本覆盖'}
                    </Button>
                  </div>
                </div>
              )}

              {indexStale && !noteConflict && (
                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-[10px] bg-surface-2 dark:bg-surface-2-dark px-3 py-2 text-xs text-ink-2 dark:text-ink-2-dark">
                  <span className="flex-1">
                    文件已被外部修改，索引仍是旧版本。可重新加载以同步。
                  </span>
                  <Button
                    variant="link"
                    size="sm"
                    onClick={() => void reloadFromFile('已重新加载并同步索引')}
                  >
                    重新加载
                  </Button>
                </div>
              )}

              {noteAccess && (
                <div className="mt-2">
                  <NotesRebindPrompt
                    mode={noteAccess.mode}
                    busy={rebindBusy}
                    progress={rebindProgress}
                    message={rebindMessage}
                    onRebind={() => void onRebindNotesDirectory()}
                  />
                </div>
              )}

              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                {canWriteNotes ? (
                  <Button variant="link" size="sm" onClick={() => setPreview((v) => !v)}>
                    {preview ? '编辑' : '预览'}
                  </Button>
                ) : (
                  <Badge tone="neutral">只读</Badge>
                )}
                {activeNote.id !== undefined && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={syncBusy}
                    onClick={() => void syncNow(false)}
                  >
                    <CloudUploadIcon size={12} />
                    {syncBusy ? '同步中…' : '同步到知识库'}
                  </Button>
                )}
                {activeNote.id !== undefined && syncInfo?.syncStatus === 'conflict' && (
                  <Button
                    variant="dangerGhost"
                    size="sm"
                    disabled={syncBusy}
                    onClick={() => void syncNow(true)}
                    title="用本地内容覆盖远端页面"
                  >
                    强制覆盖
                  </Button>
                )}
                {canWriteNotes && (
                  <Button
                    variant="link"
                    size="sm"
                    className="ml-auto text-ink-3 dark:text-ink-3-dark hover:text-red-500"
                    onClick={() => void removeNote(activeNote)}
                    title="删除笔记"
                  >
                    <Trash2Icon size={12} /> 删除
                  </Button>
                )}
              </div>

              {syncInfo?.error && (
                <p className="mt-1 text-xs text-red-600 dark:text-red-400">{syncInfo.error}</p>
              )}

              {activeCard && activeCard.parts.length > 1 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {activeCard.parts.map((part, index) => (
                    <button
                      key={part.cid}
                      type="button"
                      onClick={() => openDetailNote(noteForPart(activeCard, part.cid)?.noteKey)}
                      className={chipClass(activeNote.cid === part.cid)}
                    >
                      <span className="block max-w-[9.5rem] truncate">
                        P{index + 1}
                        {part.partTitle ? ` ${part.partTitle}` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {activeCard && activeCard.styles.length > 1 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {activeCard.styles.map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() =>
                        openDetailNote(noteForStyle(activeCard, st, activeNote.cid)?.noteKey)
                      }
                      className={chipClass(activeNote.style === st)}
                    >
                      {noteStyleLabel(st)}
                    </button>
                  ))}
                </div>
              )}

              {!canReadNotes ? (
                <p className="mt-3 rounded-[10px] border border-line dark:border-line-dark p-3 text-xs text-ink-2 dark:text-ink-2-dark">
                  目录不可用，正文暂不可读取。请在设置页重新授权后重试。
                </p>
              ) : preview ? (
                <div className="mt-3 rounded-[10px] border border-line dark:border-line-dark p-3">
                  <MarkdownPreview
                    markdown={
                      activeNote.blocks?.length
                        ? stripBlocksFromContent(draft, activeNote.blocks)
                        : draft
                    }
                    onSeek={seek}
                  />
                </div>
              ) : (
                <textarea
                  value={draft}
                  onChange={(e) => onDraftChange(e.target.value)}
                  rows={20}
                  spellCheck={false}
                  readOnly={!canWriteNotes}
                  className="mt-3 min-h-[360px] w-full resize-y rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-3 py-2 font-mono text-xs leading-relaxed text-ink dark:text-ink-dark placeholder:text-ink-3 dark:placeholder:text-ink-3-dark outline-none transition-colors duration-150 focus:border-brand-500 focus:ring-2 focus:ring-brand-ring dark:focus:ring-brand-ring-dark"
                  placeholder={
                    canWriteNotes ? '用 Markdown 记录你的笔记…' : '只读：允许写入后才能编辑'
                  }
                />
              )}

              {preview && canReadNotes && activeNote.blocks && activeNote.blocks.length > 0 && (
                <VisualBlocks blocks={activeNote.blocks} onSeek={seek} />
              )}

              <p className="mt-2 text-[11px] text-ink-3 dark:text-ink-3-dark">
                {!canWriteNotes
                  ? noteAccess?.mode === 'index-only'
                    ? '只读（目录不可用）'
                    : '只读（未绑定可写笔记目录）'
                  : saving
                    ? '保存中…'
                    : draft !== savedDraft
                      ? '编辑中…（停止输入 1 秒后自动保存）'
                      : '已自动保存'}
              </p>
              {(pendingWriteCounts[activeNote.noteKey] ?? 0) > 0 && (
                <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
                  有 {pendingWriteCounts[activeNote.noteKey]} 条聊天问答未落盘，恢复目录权限后会自动补写
                </p>
              )}
            </Card>
          ) : (
            /* 卡片列表：按视频聚合；标题搜索固定在笔记页顶部 */
            <Card>
              <SectionTitle
                icon={<NotebookPenIcon />}
                title={ctx ? '笔记' : '全部笔记'}
                aside={undefined}
              />

              {!ctx && (
                <p className="mb-2 text-xs text-ink-2 dark:text-ink-2-dark">
                  当前不在 B站视频页：点击卡片阅读笔记，时间戳会在新标签打开对应视频。
                </p>
              )}

              {noteNotice && (
                <p className="mb-2 flex items-start gap-1.5 rounded-[10px] bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
                  <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
                  <span>{noteNotice}</span>
                </p>
              )}

              {noteAccess && (
                <NotesRebindPrompt
                  mode={noteAccess.mode}
                  busy={rebindBusy}
                  progress={rebindProgress}
                  message={rebindMessage}
                  onRebind={() => void onRebindNotesDirectory()}
                />
              )}

              {noteAccess?.mode === 'file' && (
                <NoteMigrationPanel
                  variant="banner"
                  onMigrated={() => {
                    void loadAllNotes();
                    if (ctx?.bvid) void loadNotes(ctx.bvid);
                  }}
                />
              )}

              <div className="space-y-2">
                <div className="relative">
                  <SearchIcon
                    size={14}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3 dark:text-ink-3-dark"
                  />
                  <Input
                    value={noteQuery}
                    onChange={(e) => setNoteQuery(e.target.value)}
                    placeholder="搜索笔记标题"
                    aria-label="搜索笔记标题"
                    className="pl-8 pr-8"
                  />
                  {noteQuery && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => setNoteQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-3 transition-colors hover:text-ink dark:text-ink-3-dark dark:hover:text-ink-dark cursor-pointer"
                    >
                      <XIcon size={14} />
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void openTrash()}
                    title="查看回收站（删除的笔记保留 30 天）"
                  >
                    <Trash2Icon size={12} /> 回收站
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={rebindBusy || !noteAccess || noteAccess.mode === 'file'}
                    title={
                      noteAccess?.mode === 'file'
                        ? '更换绑定目录请到设置页操作'
                        : '重新选择笔记目录并扫描已有笔记文件'
                    }
                    onClick={() => void onRebindNotesDirectory()}
                  >
                    <SettingsIcon size={12} /> {rebindBusy ? '扫描中…' : '重新绑定'}
                  </Button>
                  <span className="ml-auto shrink-0 text-[11px] text-ink-3 dark:text-ink-3-dark tnum">
                    {visibleCards.length} 个视频 / {noteTotal} 篇
                  </span>
                </div>
              </div>

              {noteSource === null ? (
                <p className="mt-3 text-xs text-ink-2 dark:text-ink-2-dark">加载中…</p>
              ) : noteTotal === 0 ? (
                <p className="mt-3 text-xs text-ink-2 dark:text-ink-2-dark">
                  {ctx
                    ? '当前视频还没有笔记。完成分析后点击「存为笔记」即可生成。'
                    : '还没有笔记。'}
                </p>
              ) : visibleCards.length === 0 ? (
                <p className="mt-3 text-xs text-ink-2 dark:text-ink-2-dark">
                  没有匹配「{noteQuery.trim()}」的笔记。
                </p>
              ) : (
                <div className="mt-3 space-y-2">
                  {visibleCards.map((card) => (
                    <button
                      key={card.bvid}
                      type="button"
                      onClick={() => openDetailNote(card.notes[0]?.noteKey)}
                      className="flex w-full items-start gap-3 rounded-[12px] border border-line dark:border-line-dark bg-card dark:bg-card-dark p-2.5 text-left transition-colors hover:bg-surface-2 dark:hover:bg-surface-2-dark cursor-pointer"
                    >
                      <NoteCover url={card.coverUrl} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">
                          {card.title}
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-ink-3 dark:text-ink-3-dark">
                          {card.owner || '未知UP'} ·{' '}
                          {card.styles.map((st) => noteStyleLabel(st)).join(' / ')} ·{' '}
                          {card.noteCount} 篇笔记
                        </span>
                        <span className="mt-0.5 block text-[11px] text-ink-3 dark:text-ink-3-dark tnum">
                          最近更新 {new Date(card.updatedAt).toLocaleString('zh-CN')}
                          {pendingCountOfNotes(card.notes, pendingWriteCounts) > 0
                            ? ` · 待写入 ${pendingCountOfNotes(card.notes, pendingWriteCounts)} 条`
                            : ''}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </Card>
          )}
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
