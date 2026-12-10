/**
 * 笔记 Tab：卡片列表 / 全页详情编辑器 / 回收站。
 *
 * 负责呈现与笔记页内的交互状态（搜索、回收站/历史面板、封面加载失败）；
 * 笔记读写、草稿落盘、目录重绑与同步由 App 接线并通过 props 注入；
 * 回收站/外部变化等文件动作经 activeStore 的封装函数执行。
 */
import { errorMessage as errorText } from '../../lib/errorMessage';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import MarkdownPreview from '../../components/MarkdownPreview';
import NoteExternalIssues, { externalIssueKey } from '../../components/NoteExternalIssues';
import NoteMigrationPanel from '../../components/NoteMigrationPanel';
import VisualBlocks from '../../components/VisualBlocks';
import {
  Badge,
  Button,
  Card,
  Input,
  SectionTitle,
  type BadgeTone,
} from '../../components/ui';
import {
  ClapperboardIcon,
  ClockIcon,
  CloudUploadIcon,
  NotebookPenIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from '../../components/icons';
import {
  addDismissedNotice,
  buildNoteCards,
  clearNoteHistory,
  externalNoteHistory,
  HISTORY_KEEP,
  keepExternalDuplicate,
  listTrashEntries,
  loadDismissedNotices,
  removeDismissedNotice,
  noteForPart,
  purgeTrashEntry,
  readNoteHistorySnapshot,
  removeExternalMissingIndex,
  restoreTrashEntry,
  searchNoteCards,
  type ExternalNoteState,
  type NoteAccess,
  type NoteHistoryVersion,
  type NoteRecord,
  type TrashEntry,
} from '../../lib/notes';
import type { PendingNoteWriteCounts } from '../../lib/notes/pendingWrites';
import type { VisualBlock } from '../../lib/summarize/types';
import type {
  HistoryConflict,
  HistoryConflictChoice,
} from '../../lib/notes/historyMigration';
import {
  addDismissedIssues,
  clearDismissedIssues,
  loadDismissedIssues,
} from '../../lib/notes/dismissedIssues';
import { reasoningEffortLabel } from '../../lib/llm';
import {
  noteStyleLabel,
  splitContentByBlocks,
  stripBlocksFromContent,
} from '../../lib/summarize';
import type { TargetSyncRow } from '../../lib/connectors';
import type { VideoContextInfo } from '../../lib/messages';

export interface NotesViewProps {
  ctx: VideoContextInfo | null;
  /** 当前视频的笔记（有视频上下文时使用） */
  notes: NoteRecord[];
  /** 全量笔记；null = 尚未加载（无视频上下文时使用） */
  allNotes: NoteRecord[] | null;
  noteAccess: NoteAccess | null;
  activeNoteKey: string | null;
  pendingWriteCounts: PendingNoteWriteCounts;
  externalIssues: readonly ExternalNoteState[];
  draft: string;
  savedDraft: string;
  preview: boolean;
  saving: boolean;
  indexStale: boolean;
  noteConflict: { latest?: NoteRecord } | null;
  noteNotice: string;
  syncInfo: TargetSyncRow | null;
  syncBusy: boolean;
  rebindBusy: boolean;
  rebindProgress: { done: number; total: number } | null;
  rebindMessage: { kind: 'ok' | 'err'; text: string } | null;
  /** 已保存绑定目录（权限可能降回 prompt）：提供「重新授权」而不是重新选目录 */
  hasBinding: boolean;
  onReauthorize: () => void;
  /** 关闭顶部提示横幅（提示不常驻） */
  onDismissNotice: () => void;
  /** 旧键历史目录合并后仍冲突的版本；用户选择保留哪一份 */
  historyConflicts: HistoryConflict[];
  onResolveHistoryConflict: (
    conflict: HistoryConflict,
    choice: HistoryConflictChoice,
  ) => Promise<void> | void;
  onDraftChange: (value: string) => void;
  onTogglePreview: () => void;
  onCloseNote: () => void;
  onOpenNote: (noteKey?: string) => void;
  onReload: (notice?: string) => void;
  onOverwrite: () => void;
  onSync: (force: boolean) => void;
  onDelete: (note: NoteRecord) => void;
  onRebind: () => void;
  onOpenExternalNote: (noteKey: string) => void;
  onNotesChanged: () => Promise<void>;
  /** 用历史版本替换当前正文；当前版本会先归档进 .history/ */
  onRestoreVersion: (contentMd: string, blocks?: VisualBlock[]) => Promise<boolean>;
  onRefreshExternalNotes: () => Promise<void>;
  /** 笔记区提示（外部文件动作失败等；与详情顶部提示共用） */
  onNotice: (message: string) => void;
  /** 移除缺失文件的索引后，若正是当前打开的笔记则清空详情 */
  onMissingFileIndexRemoved: (noteKey: string) => void;
  showToast: (text: string, tone?: 'success' | 'error') => void;
  onSeek: (seconds: number) => void;
}

/**
 * 笔记页的琥珀色提示条：文案由 App 设置，必须可关闭，否则旧提示会一直常驻。
 */
function NoticeBanner({
  text,
  className = '',
  onDismiss,
}: {
  text: string;
  className?: string;
  onDismiss: () => void;
}) {
  return (
    <div
      className={`flex items-start gap-1.5 rounded-[10px] bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400 ${className}`}
    >
      <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
      <span className="min-w-0 flex-1">{text}</span>
      <button
        type="button"
        onClick={onDismiss}
        title="关闭提示"
        className="shrink-0 cursor-pointer text-amber-600/70 transition-colors hover:text-amber-700 dark:text-amber-400/70 dark:hover:text-amber-300"
      >
        <XIcon size={12} />
      </button>
    </div>
  );
}

/** 一组笔记的待写入总数（聊天因权限缺失尚未落盘的问答） */
function pendingCountOfNotes(
  notes: { noteKey: string }[],
  counts: PendingNoteWriteCounts,
): number {
  return notes.reduce((sum, note) => sum + (counts[note.noteKey] ?? 0), 0);
}

/** 落盘徽章（本地文件是否为主角），与「已同步」互相独立 */
function persistBadge(
  access: NoteAccess | null,
  saving: boolean,
  hasUnsavedDraft: boolean,
): { text: string; tone: BadgeTone } {
  if (access?.mode === 'dexie-preview') return { text: '仅预览（未落盘）', tone: 'neutral' };
  if (access && !access.canWrite) return { text: '未落盘', tone: 'warning' };
  if (saving) return { text: '落盘中…', tone: 'brand' };
  if (hasUnsavedDraft) return { text: '未落盘', tone: 'warning' };
  return { text: '已落盘', tone: 'success' };
}

/** 外部同步徽章文案与色调（dirty 只表示尚未推送到知识库） */
function syncBadge(
  mapping: TargetSyncRow | null,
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

function chipClass(active: boolean): string {
  return `rounded-full px-2 py-0.5 text-xs transition-colors cursor-pointer ${
    active
      ? 'bg-brand-soft dark:bg-brand-soft-dark text-brand-500 dark:text-brand-300'
      : 'bg-surface-2 dark:bg-surface-2-dark text-ink-2 dark:text-ink-2-dark hover:text-ink dark:hover:text-ink-dark'
  }`;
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

/**
 * 草稿冲突的处理面板：详情页与列表页共用。
 * 列表页也要能渲染：切换视频时旧笔记不在新列表里，但草稿仍需可落盘/丢弃。
 */
function ConflictPanel(props: {
  saving: boolean;
  canWriteNotes: boolean;
  onReload: () => void;
  onOverwrite: () => void;
}) {
  return (
    <div className="mt-2 space-y-2 rounded-[10px] border border-amber-500/40 bg-amber-500/10 px-3 py-2">
      <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300">
        <TriangleAlertIcon size={14} className="mt-[1px] shrink-0" />
        <span>
          笔记文件已被外部修改，当前草稿尚未保存。重新加载会以文件为准、
          丢弃未保存的修改；覆盖会把外部版本存入 .history/。
        </span>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" disabled={props.saving} onClick={props.onReload}>
          重新加载文件
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={props.saving || !props.canWriteNotes}
          onClick={props.onOverwrite}
        >
          {props.saving ? '覆盖中…' : '用我的版本覆盖'}
        </Button>
      </div>
    </div>
  );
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
  hasBinding,
  dismissed,
  onDismiss,
  onRebind,
  onReauthorize,
}: {
  mode: NoteAccess['mode'];
  busy: boolean;
  progress: { done: number; total: number } | null;
  message: { kind: 'ok' | 'err'; text: string } | null;
  hasBinding: boolean;
  /** 目录问题提示是否已被用户关闭（由 NotesView 按 mode 持久化） */
  dismissed: boolean;
  onDismiss(): void;
  onRebind(): void;
  onReauthorize(): void;
}) {
  /** 操作结果是一次性反馈：新结果出现时重新展示 */
  const [messageDismissed, setMessageDismissed] = useState(false);
  useEffect(() => setMessageDismissed(false), [message]);
  const needsRebind = mode !== 'file';
  const showProblem = needsRebind && !dismissed;
  const showMessage = !!message && !messageDismissed;
  if (!showProblem && !showMessage) return null;
  return (
    <div className="relative mb-2 rounded-[10px] border border-amber-500/30 bg-amber-500/10 px-3 py-2 pr-7 text-xs">
      <button
        type="button"
        onClick={() => {
          onDismiss();
          setMessageDismissed(true);
        }}
        title="关闭提示"
        className="absolute right-2 top-2 cursor-pointer text-amber-600/70 transition-colors hover:text-amber-700 dark:text-amber-400/70 dark:hover:text-amber-300"
      >
        <XIcon size={12} />
      </button>
      {showProblem && (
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
            {hasBinding && mode !== 'dexie-preview' && (
              <Button variant="ghost" size="sm" disabled={busy} onClick={onReauthorize}>
                <RefreshCwIcon size={12} />
                重新授权
              </Button>
            )}
            {progress && (
              <span className="text-[11px] text-ink-2 dark:text-ink-2-dark tnum">
                扫描笔记文件 {progress.done}/{progress.total}
              </span>
            )}
          </div>
        </>
      )}
      {showMessage && (
        <p
          className={`${showProblem ? 'mt-1.5 ' : ''}text-[11px] ${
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


export default function NotesView(props: NotesViewProps) {
  const {
    ctx,
    notes,
    allNotes,
    noteAccess,
    activeNoteKey,
    pendingWriteCounts,
    externalIssues,
    draft,
    savedDraft,
    preview,
    saving,
    indexStale,
    noteConflict,
    noteNotice,
    syncInfo,
    syncBusy,
    rebindBusy,
    rebindProgress,
    rebindMessage,
    hasBinding,
    onReauthorize,
    onDismissNotice,
    historyConflicts,
    onResolveHistoryConflict,
  } = props;

  const [noteQuery, setNoteQuery] = useState('');
  const [trashOpen, setTrashOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyBusy, setHistoryBusy] = useState<string | null>(null);
  /** 当前笔记的历史版本列表（最近 HISTORY_KEEP 个）与正在预览的一版 */
  const [noteVersionsOpen, setNoteVersionsOpen] = useState(false);
  const [noteVersions, setNoteVersions] = useState<NoteHistoryVersion[] | null>(null);
  const [noteVersionsBusy, setNoteVersionsBusy] = useState(false);
  const [noteVersionsError, setNoteVersionsError] = useState('');
  const [noteVersionView, setNoteVersionView] = useState<{
    path: string;
    name: string;
    body: string;
    blocks?: VisualBlock[];
  } | null>(null);
  /** 用户已关闭的外部变化提示（跨会话持久化；null = 尚未读完存储） */
  const [dismissedIssues, setDismissedIssues] = useState<ReadonlySet<string> | null>(null);
  /** 目录问题提示的已关闭集合（按 mode 持久化，详情/列表共用） */
  const [rebindDismissed, setRebindDismissed] = useState<ReadonlySet<string> | null>(null);
  /** 当前分P胶囊：切换后滚到可见区域（分P多时靠横向滑动） */
  const activeChipRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadDismissedIssues()
      .then((keys) => {
        if (!cancelled) setDismissedIssues(keys);
      })
      .catch(() => {
        if (!cancelled) setDismissedIssues(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadDismissedNotices()
      .then((keys) => {
        if (!cancelled) setRebindDismissed(keys);
      })
      .catch(() => {
        if (!cancelled) setRebindDismissed(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const isRebindDismissed = (mode: NoteAccess['mode']): boolean =>
    rebindDismissed === null || rebindDismissed.has(`rebind:${mode}`);

  const dismissRebind = (mode: NoteAccess['mode']): void => {
    const key = `rebind:${mode}`;
    setRebindDismissed((prev) => new Set(prev ?? []).add(key));
    void addDismissedNotice(key).catch(() => {});
  };

  // 目录恢复可用 = 问题已解决：清掉关闭记录，下次再失效时仍会提示
  useEffect(() => {
    if (noteAccess?.mode !== 'file') return;
    const keys = ['rebind:dexie-preview', 'rebind:index-only'];
    let cancelled = false;
    void Promise.all(keys.map((key) => removeDismissedNotice(key)))
      .then(() => {
        if (cancelled) return;
        setRebindDismissed((prev) => {
          if (!prev) return prev;
          const next = new Set(prev);
          for (const key of keys) next.delete(key);
          return next;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [noteAccess?.mode]);
  const [trashEntries, setTrashEntries] = useState<TrashEntry[] | null>(null);
  const [trashError, setTrashError] = useState('');
  const [trashBusy, setTrashBusy] = useState<string | null>(null);

  const noteSource = ctx ? notes : allNotes;
  const activeNote = noteSource?.find((n) => n.noteKey === activeNoteKey);
  useEffect(() => {
    activeChipRef.current?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [activeNote?.cid]);
  const activeExternalIssue = activeNote
    ? externalIssues.find((issue) => issue.noteKey === activeNote.noteKey)
    : undefined;

  // 切换笔记时收起历史版本面板与预览
  useEffect(() => {
    setNoteVersionsOpen(false);
    setNoteVersions(null);
    setNoteVersionView(null);
    setNoteVersionsError('');
  }, [activeNoteKey]);

  const toggleNoteVersions = async () => {
    if (noteVersionsOpen) {
      setNoteVersionsOpen(false);
      setNoteVersionView(null);
      return;
    }
    setNoteVersionsOpen(true);
    if (noteVersions !== null || !activeNoteKey) return;
    setNoteVersionsBusy(true);
    setNoteVersionsError('');
    try {
      // .history/ 每份笔记最多保留 HISTORY_KEEP 版；这里再截断一次防御旧数据
      setNoteVersions((await externalNoteHistory(activeNoteKey)).slice(0, HISTORY_KEEP));
    } catch (error) {
      setNoteVersionsError(errorText(error));
    } finally {
      setNoteVersionsBusy(false);
    }
  };

  const openNoteVersion = async (version: NoteHistoryVersion) => {
    setNoteVersionsBusy(true);
    setNoteVersionsError('');
    try {
      const snapshot = await readNoteHistorySnapshot(version.path);
      setNoteVersionView({
        path: version.path.join('/'),
        name: version.name,
        body: snapshot.body,
        ...(snapshot.blocks ? { blocks: snapshot.blocks } : {}),
      });
    } catch (error) {
      setNoteVersionsError(errorText(error));
    } finally {
      setNoteVersionsBusy(false);
    }
  };

  const restoreNoteVersion = async () => {
    if (!noteVersionView || noteVersionsBusy) return;
    const confirmed = window.confirm(
      '用该历史版本替换当前正文？\n当前版本会先存入 .history/，之后可以再切换回来。',
    );
    if (!confirmed) return;
    setNoteVersionsBusy(true);
    setNoteVersionsError('');
    try {
      const restored = await props.onRestoreVersion(
        noteVersionView.body,
        noteVersionView.blocks,
      );
      if (!restored) return;
      setNoteVersionView(null);
      if (activeNoteKey) {
        try {
          setNoteVersions((await externalNoteHistory(activeNoteKey)).slice(0, HISTORY_KEEP));
        } catch (error) {
          setNoteVersionsError(errorText(error));
        }
      }
    } finally {
      setNoteVersionsBusy(false);
    }
  };

  const clearVersions = async () => {
    if (!activeNoteKey || noteVersionsBusy) return;
    const confirmed = window.confirm(
      '清空该笔记的全部历史版本？此操作不可恢复（当前正文不受影响）。',
    );
    if (!confirmed) return;
    setNoteVersionsBusy(true);
    setNoteVersionsError('');
    try {
      const removed = await clearNoteHistory(activeNoteKey);
      setNoteVersions([]);
      setNoteVersionView(null);
      props.showToast(removed > 0 ? '已清空历史版本' : '没有可清空的历史版本');
    } catch (error) {
      setNoteVersionsError(errorText(error));
    } finally {
      setNoteVersionsBusy(false);
    }
  };

  const noteCards = useMemo(() => buildNoteCards(noteSource ?? []), [noteSource]);
  const visibleCards = useMemo(() => searchNoteCards(noteCards, noteQuery), [noteCards, noteQuery]);
  const activeCard = activeNote
    ? noteCards.find((card) => card.bvid === activeNote.bvid)
    : undefined;
  const noteTotal = noteCards.reduce((sum, card) => sum + card.noteCount, 0);
  const externalByBvid = useMemo(() => {
    const map = new Map<string, { duplicate: number; missing: number }>();
    for (const issue of externalIssues) {
      const bvid = issue.file?.meta.bvid ?? issue.indexRow?.bvid;
      if (!bvid) continue;
      const entry = map.get(bvid) ?? { duplicate: 0, missing: 0 };
      if (issue.status === 'duplicate') entry.duplicate += 1;
      else if (issue.status === 'missing') entry.missing += 1;
      map.set(bvid, entry);
    }
    return map;
  }, [externalIssues]);

  /** 预览时把正文按块位置切段：块渲染回原位，而不是堆在文末 */
  const previewSegments = useMemo(
    () =>
      activeNote?.blocks?.length
        ? splitContentByBlocks(draft, activeNote.blocks)
        : undefined,
    [activeNote?.blocks, draft],
  );
  const visibleExternalIssues = useMemo(
    () =>
      dismissedIssues === null
        ? []
        : externalIssues.filter((issue) => !dismissedIssues.has(externalIssueKey(issue))),
    [externalIssues, dismissedIssues],
  );
  const persistDismissed = (keys: string[]) => {
    setDismissedIssues((prev) => {
      const next = new Set(prev ?? []);
      for (const key of keys) next.add(key);
      return next;
    });
    void addDismissedIssues(keys)
      .then(setDismissedIssues)
      .catch(() => {});
  };
  const dismissIssue = (key: string) => persistDismissed([key]);
  const dismissAllIssues = () =>
    persistDismissed(visibleExternalIssues.map(externalIssueKey));
  const restoreDismissedIssues = () => {
    setDismissedIssues(new Set());
    void clearDismissedIssues().catch(() => {});
  };

  const canReadNotes = noteAccess?.canReadContent ?? true;
  const canWriteNotes = noteAccess?.canWrite ?? true;
  const localBadge = persistBadge(noteAccess, saving, draft !== savedDraft);
  const remoteBadge = syncBadge(syncInfo, activeNote);

  // 冲突全部处理完自动收起面板；列表刷新由 App 负责
  useEffect(() => {
    if (historyConflicts.length === 0) setHistoryOpen(false);
  }, [historyConflicts.length]);

  const conflictId = (c: HistoryConflict) => `${c.noteKey}:${c.name}`;
  const resolveHistoryConflict = async (
    conflict: HistoryConflict,
    choice: HistoryConflictChoice,
  ) => {
    // 两个动作都不可逆：与回收站「永久删除」一致，先确认再执行
    const label = `${conflict.noteKey} · ${conflict.name}`;
    const confirmed =
      choice === 'keep-canonical'
        ? window.confirm(`删除旧副本「${label}」？此操作不可恢复（当前版本保留）。`)
        : window.confirm(
            `用旧副本覆盖「${label}」的当前版本？当前版本会被替换，此操作不可恢复。`,
          );
    if (!confirmed) return;
    setHistoryBusy(conflictId(conflict));
    try {
      await onResolveHistoryConflict(conflict, choice);
    } finally {
      setHistoryBusy(null);
    }
  };

  const openTrash = async () => {
    setTrashOpen(true);
    setTrashEntries(null);
    setTrashError('');
    try {
      setTrashEntries(await listTrashEntries());
    } catch (e) {
      setTrashEntries([]);
      setTrashError(`无法读取回收站：${errorText(e)}。请到设置页重新授权笔记目录。`);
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
      props.showToast(`已恢复笔记${entry.title ? `「${entry.title}」` : ''}`);
      closeTrash();
      await props.onNotesChanged();
    } catch (e) {
      setTrashError(`恢复失败：${errorText(e)}`);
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
      props.showToast('已永久删除回收站条目');
    } catch (e) {
      setTrashError(`永久删除失败：${errorText(e)}`);
    } finally {
      setTrashBusy(null);
    }
  };

  const keepDuplicateAsOfficialNote = async (
    noteKey: string,
    keepPath: string[],
    copyPaths: string[][],
  ) => {
    try {
      const result = await keepExternalDuplicate({ noteKey, keepPath, copyPaths });
      props.showToast(
        `已保留 ${keepPath.join('/')} 为正式条目${
          result.trashed.length > 0
            ? `，${result.trashed.length} 份副本移入回收站（30 天内可恢复）`
            : ''
        }`,
      );
    } catch (e) {
      props.onNotice(`处理重复笔记失败：${errorText(e)}`);
      return;
    }
    await props.onRefreshExternalNotes();
    await props.onNotesChanged();
  };

  const removeMissingIndex = async (noteKey: string) => {
    try {
      const removed = await removeExternalMissingIndex(noteKey);
      props.showToast(removed ? '已移除索引（历史版本文件保留）' : '索引已不存在');
    } catch (e) {
      props.onNotice(`移除索引失败：${errorText(e)}`);
      return;
    }
    props.onMissingFileIndexRemoved(noteKey);
    await props.onRefreshExternalNotes();
    await props.onNotesChanged();
  };

  return (
    <>
      {trashOpen ? (
        <Card>
          <div className="flex items-center gap-1">
            <Button variant="link" size="sm" onClick={closeTrash} className="shrink-0 px-0">
              ← 返回
            </Button>
            <p className="min-w-0 flex-1 text-[13px] font-medium">回收站</p>
            <span className="shrink-0 text-[11px] text-ink-3 dark:text-ink-3-dark">保留 30 天</span>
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
                      {entry.noteKey} · 删除于 {new Date(entry.deletedAt).toLocaleString('zh-CN')}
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
        <Card>
          <div className="flex items-center gap-1">
            <Button variant="link" size="sm" onClick={props.onCloseNote} className="shrink-0 px-0">
              ← 返回
            </Button>
            <p
              className="min-w-0 flex-1 truncate text-[13px] font-medium"
              title={activeNote.title}
            >
              {activeNote.title}
            </p>
            <Badge tone={localBadge.tone}>{localBadge.text}</Badge>
            <Badge tone={remoteBadge.tone}>{remoteBadge.text}</Badge>
            {activeExternalIssue && (
              <Badge tone="warning">
                {activeExternalIssue.status === 'duplicate'
                  ? '重复文件'
                  : activeExternalIssue.status === 'missing'
                    ? '文件缺失'
                    : '可视化块可能过期'}
              </Badge>
            )}
          </div>

          {noteNotice && (
            <NoticeBanner text={noteNotice} className="mt-2" onDismiss={onDismissNotice} />
          )}

          {noteConflict && (
            <ConflictPanel
              saving={saving}
              canWriteNotes={canWriteNotes}
              onReload={() => props.onReload()}
              onOverwrite={props.onOverwrite}
            />
          )}

          {indexStale && !noteConflict && (
            <div className="mt-2 flex flex-wrap items-center gap-2 rounded-[10px] bg-surface-2 dark:bg-surface-2-dark px-3 py-2 text-xs text-ink-2 dark:text-ink-2-dark">
              <span className="flex-1">文件已被外部修改，索引仍是旧版本。可重新加载以同步。</span>
              <Button
                variant="link"
                size="sm"
                onClick={() => props.onReload('已重新加载并同步索引')}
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
                hasBinding={hasBinding}
                dismissed={isRebindDismissed(noteAccess.mode)}
                onDismiss={() => dismissRebind(noteAccess.mode)}
                onRebind={props.onRebind}
                onReauthorize={onReauthorize}
              />
            </div>
          )}

          <div className="mt-2">
            <NoteExternalIssues
              issues={visibleExternalIssues}
              activeNoteKey={activeNote.noteKey}
              onDismiss={dismissIssue}
              onDismissAll={dismissAllIssues}
              onOpenNote={props.onOpenExternalNote}
              onKeepDuplicate={keepDuplicateAsOfficialNote}
              onRemoveMissing={removeMissingIndex}
              loadHistory={externalNoteHistory}
            />
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
            {canWriteNotes ? (
              <Button variant="link" size="sm" onClick={props.onTogglePreview}>
                {preview ? '编辑' : '预览'}
              </Button>
            ) : (
              <Badge tone="neutral">只读</Badge>
            )}
            {canWriteNotes && (
              <Button
                variant="ghost"
                size="sm"
                disabled={syncBusy}
                onClick={() => props.onSync(false)}
              >
                <CloudUploadIcon size={12} />
                {syncBusy ? '同步中…' : '同步到知识库'}
              </Button>
            )}
            {canWriteNotes && syncInfo?.syncStatus === 'conflict' && (
              <Button
                variant="dangerGhost"
                size="sm"
                disabled={syncBusy}
                onClick={() => props.onSync(true)}
                title="用本地内容覆盖远端页面"
              >
                强制覆盖
              </Button>
            )}
            {canReadNotes && (
              <Button
                variant="link"
                size="sm"
                disabled={noteVersionsBusy}
                onClick={() => void toggleNoteVersions()}
                title={`只读查看 .history/ 里最近 ${HISTORY_KEEP} 个版本`}
              >
                <ClockIcon size={12} />
                {noteVersionsOpen ? '收起历史' : '历史版本'}
              </Button>
            )}
            {canWriteNotes && (
              <Button
                variant="link"
                size="sm"
                className="ml-auto text-ink-3 dark:text-ink-3-dark hover:text-red-500"
                onClick={() => props.onDelete(activeNote)}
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
            <div
              className="mt-2 flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              onWheel={(e) => {
                // 侧栏没有横向滚动条：滚轮/触控板上下滚时转成左右滑
                if (e.deltaY === 0) return;
                e.currentTarget.scrollLeft += e.deltaY;
              }}
            >
              {activeCard.parts.map((part, index) => {
                // 真实 P 号来自视频分P列表（cid 映射）；拿不到时才退回顺序号
                const pageIndex = props.ctx?.pages.findIndex((page) => page.cid === part.cid) ?? -1;
                const pNumber = pageIndex >= 0 ? pageIndex + 1 : index + 1;
                // 只陈述事实：该 cid 是否出现在当前视频的分P列表里
                const notInCurrentPages =
                  props.ctx !== null && props.ctx.pages.length > 0 && pageIndex < 0;
                return (
                  <button
                    key={part.cid}
                    type="button"
                    title={`cid ${part.cid} · ${part.noteCount} 篇笔记${
                      part.partTitle ? ` · ${part.partTitle}` : ''
                    }${notInCurrentPages ? ' · 不在当前视频的分P列表中' : ''}`}
                    onClick={() => props.onOpenNote(noteForPart(activeCard, part.cid)?.noteKey)}
                    ref={(el) => {
                      if (activeNote.cid === part.cid) {
                        activeChipRef.current = el;
                      }
                    }}
                    className={`shrink-0 ${chipClass(activeNote.cid === part.cid)}`}
                  >
                    <span className="block max-w-[9.5rem] truncate">
                      P{pNumber}
                      {part.partTitle ? ` ${part.partTitle}` : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-3 dark:text-ink-3-dark">
            <span>生成风格</span>
            <span className="rounded-full bg-surface-2 dark:bg-surface-2-dark px-2 py-0.5 text-ink-2 dark:text-ink-2-dark">
              {noteStyleLabel(activeNote.style)}
            </span>
            <span>（改风格请回课程页重新生成，每个分P只保留一份笔记）</span>
          </div>

          {(activeNote.modelId || activeNote.reasoningEffort) && (
            <p className="mt-1.5 text-[11px] text-ink-3 dark:text-ink-3-dark">
              {activeNote.modelId ? `模型 ${activeNote.modelId}` : '模型未知'}
              {` · 思考 ${reasoningEffortLabel(activeNote.reasoningEffort)}`}
            </p>
          )}

          {noteVersionsOpen && (
            <div className="mt-2 rounded-[10px] border border-line dark:border-line-dark p-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-ink-2 dark:text-ink-2-dark">
                <ClockIcon size={12} className="shrink-0" />
                <span className="min-w-0 flex-1">历史版本（最近 {HISTORY_KEEP} 个）</span>
                {noteVersionsBusy && (
                  <span className="shrink-0 text-ink-3 dark:text-ink-3-dark">读取中…</span>
                )}
                {noteVersions && noteVersions.length > 0 && (
                  <button
                    type="button"
                    disabled={noteVersionsBusy}
                    onClick={() => void clearVersions()}
                    className="shrink-0 cursor-pointer text-[11px] font-normal text-ink-3 underline-offset-2 hover:text-red-500 hover:underline dark:text-ink-3-dark"
                    title="删除该笔记的全部历史版本，当前正文不受影响"
                  >
                    清空
                  </button>
                )}
              </div>
              {noteVersionsError && (
                <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                  {noteVersionsError}
                </p>
              )}
              {!noteVersionsBusy && noteVersions && noteVersions.length === 0 && (
                <p className="mt-1 text-[11px] text-ink-3 dark:text-ink-3-dark">
                  还没有历史版本；覆盖或被重新生成后，旧版本会出现在这里，可切换回去。
                </p>
              )}
              {noteVersions && noteVersions.length > 0 && (
                <ul className="mt-1.5 space-y-0.5">
                  {noteVersions.map((version) => {
                    // 同名版本可能分别来自旧键目录与 canonical 目录：路径才是唯一标识
                    const pathText = version.path.join('/');
                    const selected = noteVersionView?.path === pathText;
                    return (
                      <li key={pathText}>
                        <button
                          type="button"
                          disabled={noteVersionsBusy}
                          onClick={() => void openNoteVersion(version)}
                          title={pathText}
                          className={`w-full rounded-[6px] px-1.5 py-1 text-left text-[11px] transition-colors ${
                            selected
                              ? 'bg-brand-soft text-brand-500 dark:bg-brand-soft-dark dark:text-brand-300'
                              : 'text-ink-2 hover:bg-surface-2 dark:text-ink-2-dark dark:hover:bg-surface-2-dark'
                          }`}
                        >
                          {new Date(version.timestamp).toLocaleString('zh-CN')}
                          {` · rev ${version.rev}`}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {noteVersionView && (
                <div className="mt-2 max-h-80 overflow-y-auto rounded-[8px] bg-surface-2/50 p-2 dark:bg-surface-2-dark/50">
                  <div className="mb-1 flex items-center gap-2 text-[11px] text-ink-3 dark:text-ink-3-dark">
                    <span
                      className="min-w-0 flex-1 truncate font-mono"
                      title={noteVersionView.path}
                    >
                      {noteVersionView.name}
                    </span>
                    {canWriteNotes && (
                      <button
                        type="button"
                        disabled={noteVersionsBusy}
                        onClick={() => void restoreNoteVersion()}
                        className="shrink-0 cursor-pointer font-medium text-brand-500 underline-offset-2 hover:underline dark:text-brand-300"
                      >
                        恢复此版本
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setNoteVersionView(null)}
                      className="shrink-0 cursor-pointer underline-offset-2 hover:underline"
                    >
                      关闭预览
                    </button>
                  </div>
                  <MarkdownPreview markdown={noteVersionView.body} onSeek={props.onSeek} />
                  {noteVersionView.blocks && noteVersionView.blocks.length > 0 && (
                    <div className="mt-2">
                      <VisualBlocks blocks={noteVersionView.blocks} onSeek={props.onSeek} />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {!canReadNotes ? (
            <p className="mt-3 rounded-[10px] border border-line dark:border-line-dark p-3 text-xs text-ink-2 dark:text-ink-2-dark">
              目录不可用，正文暂不可读取。请在设置页重新授权后重试。
            </p>
          ) : preview ? (
            <div className="mt-3 rounded-[10px] border border-line dark:border-line-dark p-3">
              {previewSegments ? (
                previewSegments.map((seg, i) => (
                  <Fragment key={i}>
                    {seg.markdown.trim() !== '' && (
                      <MarkdownPreview markdown={seg.markdown} onSeek={props.onSeek} />
                    )}
                    {seg.blocks.length > 0 && (
                      <div className="my-2">
                        <VisualBlocks blocks={seg.blocks} onSeek={props.onSeek} />
                      </div>
                    )}
                  </Fragment>
                ))
              ) : (
                <MarkdownPreview
                  markdown={
                    activeNote.blocks?.length
                      ? stripBlocksFromContent(draft, activeNote.blocks)
                      : draft
                  }
                  onSeek={props.onSeek}
                />
              )}
            </div>
          ) : (
            <textarea
              value={draft}
              onChange={(e) => props.onDraftChange(e.target.value)}
              rows={20}
              spellCheck={false}
              readOnly={!canWriteNotes}
              className="mt-3 min-h-[360px] w-full resize-y rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-3 py-2 font-mono text-xs leading-relaxed text-ink dark:text-ink-dark placeholder:text-ink-3 dark:placeholder:text-ink-3-dark outline-none transition-colors duration-150 focus:border-brand-500 focus:ring-2 focus:ring-brand-ring dark:focus:ring-brand-ring-dark"
              placeholder={canWriteNotes ? '用 Markdown 记录你的笔记…' : '只读：允许写入后才能编辑'}
            />
          )}

          {preview &&
            canReadNotes &&
            !previewSegments &&
            activeNote.blocks &&
            activeNote.blocks.length > 0 && (
              <div className="mt-3">
                <VisualBlocks blocks={activeNote.blocks} onSeek={props.onSeek} />
              </div>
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
            <NoticeBanner text={noteNotice} className="mb-2" onDismiss={onDismissNotice} />
          )}

          {historyConflicts.length > 0 && (
            <div className="mb-2 rounded-[10px] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              <div className="flex flex-wrap items-center gap-2">
                <TriangleAlertIcon size={14} className="shrink-0" />
                <span className="min-w-0 flex-1">
                  历史版本有 {historyConflicts.length} 个同名冲突（旧键目录与当前目录内容不同）。
                </span>
                <Button variant="ghost" size="sm" onClick={() => setHistoryOpen((v) => !v)}>
                  {historyOpen ? '收起' : '处理'}
                </Button>
              </div>
              {historyOpen && (
                <div className="mt-2 space-y-2">
                  {historyConflicts.map((conflict) => (
                    <div
                      key={conflictId(conflict)}
                      className="rounded-lg border border-line dark:border-line-dark bg-card dark:bg-card-dark p-2.5"
                    >
                      <p className="truncate font-mono text-[11px] text-ink-2 dark:text-ink-2-dark">
                        {conflict.noteKey} · {conflict.name}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] text-ink-3 dark:text-ink-3-dark">
                        旧副本：{conflict.legacyPath.slice(0, -1).join('/')}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={historyBusy === conflictId(conflict)}
                          onClick={() => void resolveHistoryConflict(conflict, 'keep-canonical')}
                        >
                          保留当前
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={historyBusy === conflictId(conflict)}
                          onClick={() => void resolveHistoryConflict(conflict, 'keep-legacy')}
                        >
                          用旧副本覆盖
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {noteConflict && !activeNote && (
            <ConflictPanel
              saving={saving}
              canWriteNotes={canWriteNotes}
              onReload={() => props.onReload()}
              onOverwrite={props.onOverwrite}
            />
          )}

          {noteAccess && (
            <NotesRebindPrompt
              mode={noteAccess.mode}
              busy={rebindBusy}
              progress={rebindProgress}
              message={rebindMessage}
              hasBinding={hasBinding}
              dismissed={isRebindDismissed(noteAccess.mode)}
              onDismiss={() => dismissRebind(noteAccess.mode)}
              onRebind={props.onRebind}
              onReauthorize={onReauthorize}
            />
          )}

          {noteAccess?.mode === 'file' && (
            <NoteMigrationPanel
              variant="banner"
              onMigrated={() => {
                void props.onNotesChanged();
              }}
            />
          )}

          {externalIssues.length > 0 && (
            <div className="mb-2">
              <NoteExternalIssues
                issues={visibleExternalIssues}
                onDismiss={dismissIssue}
                onDismissAll={dismissAllIssues}
                onOpenNote={props.onOpenExternalNote}
                onKeepDuplicate={keepDuplicateAsOfficialNote}
                onRemoveMissing={removeMissingIndex}
                loadHistory={externalNoteHistory}
              />
            </div>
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
              {dismissedIssues !== null && dismissedIssues.size > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={restoreDismissedIssues}
                  title="重新显示已关闭的外部文件变化提示"
                >
                  显示已关闭 ({dismissedIssues.size})
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                disabled={rebindBusy || !noteAccess || noteAccess.mode === 'file'}
                title={
                  noteAccess?.mode === 'file'
                    ? '更换绑定目录请到设置页操作'
                    : '重新选择笔记目录并扫描已有笔记文件'
                }
                onClick={props.onRebind}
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
                  onClick={() => props.onOpenNote(card.notes[0]?.noteKey)}
                  className="flex w-full items-start gap-3 rounded-[12px] border border-line dark:border-line-dark bg-card dark:bg-card-dark p-2.5 text-left transition-colors hover:bg-surface-2 dark:hover:bg-surface-2-dark cursor-pointer"
                >
                  <NoteCover url={card.coverUrl} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">{card.title}</span>
                    <span className="mt-0.5 block truncate text-xs text-ink-3 dark:text-ink-3-dark">
                      {card.owner || '未知UP'} ·{' '}
                      {card.styles.map((st) => noteStyleLabel(st)).join(' / ')} · {card.noteCount}{' '}
                      篇笔记
                    </span>
                    {((externalByBvid.get(card.bvid)?.duplicate ?? 0) > 0 ||
                      (externalByBvid.get(card.bvid)?.missing ?? 0) > 0) && (
                      <span className="mt-1 flex flex-wrap gap-1">
                        {(externalByBvid.get(card.bvid)?.duplicate ?? 0) > 0 && (
                          <Badge tone="warning">
                            重复 noteKey ×{externalByBvid.get(card.bvid)?.duplicate}
                          </Badge>
                        )}
                        {(externalByBvid.get(card.bvid)?.missing ?? 0) > 0 && (
                          <Badge tone="warning">
                            文件缺失 ×{externalByBvid.get(card.bvid)?.missing}
                          </Badge>
                        )}
                      </span>
                    )}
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
    </>
  );
}
