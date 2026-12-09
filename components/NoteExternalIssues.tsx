/**
 * 外部文件变化面板（T15/#16）：重复 noteKey、文件缺失、可视化块可能过期。
 *
 * - 笔记列表页展示全部问题，笔记详情页只看当前笔记；
 * - 重复 noteKey 由用户选正式条目，其余副本整组进回收站；
 * - 文件缺失只移除索引，`.history/` 历史版本以只读列表展示；
 * - blocks 过期只提示并保留 sidecar，不自动重建；
 * - 所有动作都不自动删除用户文件（回收站条目保留 30 天）。
 */
import { useState } from 'react';
import { Badge, Button } from './ui';
import { FileTextIcon, TriangleAlertIcon, XIcon } from './icons';
import type {
  ExternalNoteState,
  NoteHistoryVersion,
} from '../lib/notes/externalState';

interface NoteExternalIssuesProps {
  issues: readonly ExternalNoteState[];
  /** 详情页只看当前笔记；不传表示看全部 */
  activeNoteKey?: string;
  onOpenNote?: (noteKey: string) => void;
  onKeepDuplicate: (
    noteKey: string,
    keepPath: string[],
    copyPaths: string[][],
  ) => Promise<void>;
  onRemoveMissing: (noteKey: string) => Promise<void>;
  loadHistory: (noteKey: string) => Promise<NoteHistoryVersion[]>;
  /** 关闭单条提示（只影响界面，不处理文件） */
  onDismiss?: (issueKey: string) => void;
  /** 关闭当前可见的全部提示 */
  onDismissAll?: () => void;
}

/**
 * 提示条目的稳定标识：同一笔记的同一问题、同一文件、同一内容只算一条。
 * 外部内容再变（hash 变）会重新出现，避免「关一次以后永远看不到」。
 */
export function externalIssueKey(issue: ExternalNoteState): string {
  const path = (issue.file?.path ?? issue.path ?? []).join('/');
  const hash = issue.file?.actualContentHash ?? '';
  return `${issue.noteKey}|${issue.status}|${path}|${hash}`;
}

const STATUS_LABEL: Record<ExternalNoteState['status'], string> = {
  ok: '',
  duplicate: '重复 noteKey',
  missing: '文件缺失',
  renamed: '已重新索引',
  'blocks-stale': '可视化块可能过期',
  unindexed: '已重建索引',
};

interface HistoryState {
  status: 'loading' | 'ready' | 'error';
  versions: NoteHistoryVersion[];
  error?: string;
}

function titleOf(issue: ExternalNoteState): string {
  const title = issue.file?.meta.title ?? issue.indexRow?.title;
  return title && title.trim() ? title : issue.noteKey;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

export default function NoteExternalIssues({
  issues,
  activeNoteKey,
  onOpenNote,
  onKeepDuplicate,
  onRemoveMissing,
  loadHistory,
  onDismiss,
  onDismissAll,
}: NoteExternalIssuesProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [localError, setLocalError] = useState('');
  const [history, setHistory] = useState<Record<string, HistoryState>>({});

  const visible = activeNoteKey
    ? issues.filter((issue) => issue.noteKey === activeNoteKey)
    : issues;
  if (visible.length === 0) return null;

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setLocalError('');
    try {
      await action();
    } catch (error) {
      setLocalError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const toggleHistory = async (noteKey: string) => {
    if (history[noteKey]?.status === 'ready') {
      setHistory((prev) => {
        const next = { ...prev };
        delete next[noteKey];
        return next;
      });
      return;
    }
    setHistory((prev) => ({ ...prev, [noteKey]: { status: 'loading', versions: [] } }));
    try {
      const versions = await loadHistory(noteKey);
      setHistory((prev) => ({ ...prev, [noteKey]: { status: 'ready', versions } }));
    } catch (error) {
      setHistory((prev) => ({
        ...prev,
        [noteKey]: { status: 'error', versions: [], error: errorText(error) },
      }));
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-amber-600 dark:text-amber-400">
        <TriangleAlertIcon size={14} className="shrink-0" />
        <span className="min-w-0 flex-1">
          外部文件变化 {visible.length} 处（不会自动删除或重命名你的文件）
        </span>
        {onDismissAll && (
          <button
            type="button"
            onClick={onDismissAll}
            className="shrink-0 cursor-pointer text-[11px] font-normal text-amber-600/80 underline-offset-2 hover:underline dark:text-amber-400/80"
          >
            全部关闭
          </button>
        )}
      </div>

      {localError && (
        <p className="rounded-[10px] bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
          {localError}
        </p>
      )}

      {visible.map((issue) => {
        const historyEntry = history[issue.noteKey];
        return (
          <div
            key={externalIssueKey(issue)}
            className="space-y-1.5 rounded-[12px] border border-amber-500/40 bg-amber-500/5 p-2.5"
          >
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-medium">{titleOf(issue)}</p>
                <p className="mt-0.5 truncate text-[11px] text-ink-3 dark:text-ink-3-dark">
                  {issue.noteKey}
                  {issue.path ? ` · ${issue.path.join('/')}` : ''}
                </p>
              </div>
              <Badge tone="warning">{STATUS_LABEL[issue.status]}</Badge>
              {onDismiss && (
                <button
                  type="button"
                  onClick={() => onDismiss(externalIssueKey(issue))}
                  title="关闭这条提示"
                  className="shrink-0 cursor-pointer text-amber-600/70 transition-colors hover:text-amber-700 dark:text-amber-400/70 dark:hover:text-amber-300"
                >
                  <XIcon size={12} />
                </button>
              )}
            </div>

            {issue.status === 'duplicate' && (
              <div className="space-y-1">
                {issue.candidates.map((candidate) => {
                  const pathText = candidate.path.join('/');
                  const others = issue.candidates
                    .filter((other) => other.path.join('/') !== pathText)
                    .map((other) => [...other.path]);
                  return (
                    <div
                      key={pathText}
                      className="flex flex-wrap items-center gap-1.5 text-[11px]"
                    >
                      <span
                        className="min-w-0 flex-1 truncate font-mono"
                        title={pathText}
                      >
                        {pathText}
                      </span>
                      <span className="shrink-0 text-ink-3 dark:text-ink-3-dark tnum">
                        {new Date(candidate.meta.updatedAt).toLocaleString('zh-CN')}
                      </span>
                      {candidate.indexed && <Badge tone="neutral">当前条目</Badge>}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() =>
                          void run(`${issue.noteKey}:keep:${pathText}`, () =>
                            onKeepDuplicate(issue.noteKey, candidate.path, others),
                          )
                        }
                        title="保留这份为正式条目，其余副本移入回收站（保留 30 天）"
                      >
                        保留为正式条目
                      </Button>
                    </div>
                  );
                })}
                <p className="text-[11px] text-ink-3 dark:text-ink-3-dark">
                  笔记身份固定为 <code className="mx-1">bvid + cid + style</code>；
                  请选择保留为正式条目的文件，其余副本会整组移入回收站（30 天内可恢复）。
                </p>
              </div>
            )}

            {issue.status === 'missing' && (
              <div className="space-y-1.5">
                <p className="text-[11px] text-ink-2 dark:text-ink-2-dark">
                  索引里有这份笔记，但笔记目录里找不到文件（可能被外部删除或移出目录）。
                  历史版本仍保留在 .history/，不会被自动删除。
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void toggleHistory(issue.noteKey)}
                  >
                    <FileTextIcon size={12} />
                    {historyEntry?.status === 'ready' ? '收起历史版本' : '查看历史版本'}
                  </Button>
                  <Button
                    variant="link"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() =>
                      void run(`${issue.noteKey}:remove`, () =>
                        onRemoveMissing(issue.noteKey),
                      )
                    }
                    title="只移除索引；历史版本与回收站文件保留"
                  >
                    移除索引
                  </Button>
                </div>
                {historyEntry?.status === 'loading' && (
                  <p className="text-[11px] text-ink-3 dark:text-ink-3-dark">读取历史版本…</p>
                )}
                {historyEntry?.status === 'error' && (
                  <p className="text-[11px] text-red-600 dark:text-red-400">
                    {historyEntry.error}
                  </p>
                )}
                {historyEntry?.status === 'ready' &&
                  (historyEntry.versions.length === 0 ? (
                    <p className="text-[11px] text-ink-3 dark:text-ink-3-dark">
                      没有历史版本文件。
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {historyEntry.versions.map((version) => (
                        <li
                          key={version.name}
                          className="truncate font-mono text-[11px] text-ink-2 dark:text-ink-2-dark"
                          title={version.path.join('/')}
                        >
                          {new Date(version.timestamp).toLocaleString('zh-CN')} · rev{' '}
                          {version.rev} · {version.name}
                        </li>
                      ))}
                    </ul>
                  ))}
              </div>
            )}

            {issue.status === 'blocks-stale' && (
              <div className="space-y-1.5">
                <p className="text-[11px] text-ink-2 dark:text-ink-2-dark">
                  正文被外部改过，可视化块 sidecar 可能与正文不一致（渲染可能过期）。
                  sidecar 已保留，不会自动重建；重新加载或保存后会按当前正文更新。
                </p>
                {onOpenNote && activeNoteKey !== issue.noteKey && (
                  <Button
                    variant="link"
                    size="sm"
                    onClick={() => onOpenNote(issue.noteKey)}
                  >
                    打开笔记
                  </Button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
