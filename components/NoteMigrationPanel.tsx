/**
 * 存量笔记迁移面板：把 Dexie `notes` 表里的旧笔记写成笔记文件。
 *
 * - 设置页绑定目录成功后常驻（`variant="panel"`）；
 * - 笔记页「索引为空且仍有 Dexie 存量」时提示迁移入口（`variant="banner"`），
 *   迁移完成后自行隐藏，并由调用方刷新列表；
 * - 目标文件冲突默认逐条询问，三种策略按 noteKey 分别生效；失败逐条展示原因并可重试。
 */
import { errorMessage as errorText } from '../lib/errorMessage';
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, ProgressBar } from './ui';
import { RefreshCwIcon, TriangleAlertIcon } from './icons';
import {
  migrateNotes,
  type ConflictPolicy,
  type MigrationReport,
} from '../lib/notes/migrate';
import { createPanelFileService } from '../lib/notes/panelFileService';
import { backfillStudyEvents, db } from '../lib/storage';

interface NoteMigrationPanelProps {
  /** panel：设置页常驻；banner：笔记页仅在需要迁移时出现 */
  variant?: 'panel' | 'banner';
  /** 有笔记新写入索引后触发（调用方刷新列表） */
  onMigrated?: () => void;
}

const POLICY_LABEL: Record<ConflictPolicy, string> = {
  'keep-file': '保留文件',
  overwrite: '用 Dexie 覆盖',
  'trash-file-then-write': '文件移入回收站后写入',
};


export default function NoteMigrationPanel({
  variant = 'panel',
  onMigrated,
}: NoteMigrationPanelProps) {
  const [sourceCount, setSourceCount] = useState<number | null>(null);
  const [indexCount, setIndexCount] = useState<number | null>(null);
  const [report, setReport] = useState<MigrationReport | null>(null);
  const [decisions, setDecisions] = useState<Record<string, ConflictPolicy>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');

  const refreshCounts = useCallback(async () => {
    const [sources, indexed] = await Promise.all([
      db.notes.count(),
      db.noteIndex.count(),
    ]);
    setSourceCount(sources);
    setIndexCount(indexed);
  }, []);

  useEffect(() => {
    void refreshCounts().catch(() => {});
  }, [refreshCounts]);

  const run = useCallback(
    async (extra?: Record<string, ConflictPolicy>) => {
      if (running) return;
      const nextDecisions = { ...decisions, ...extra };
      setRunning(true);
      setError('');
      setProgress({ done: 0, total: sourceCount ?? 0 });
      try {
        // 迁移成功后会删除 Dexie 源行；先补一次学习统计回填，
        // 否则 note:<id> 事件在「我的」首次打开前就失去数据源。
        await backfillStudyEvents();
        const nextReport = await migrateNotes(
          {
            notes: db.notes,
            index: db.noteIndex,
            files: createPanelFileService(),
            // 旧引用的只读迁移源：版本快照、聊天目标与同步映射
            noteVersions: db.noteVersions,
            chatSessions: db.chatSessions,
            notionMappings: db.notionMappings,
            connectorSync: db.connectorSync,
          },
          {
            decisions: nextDecisions,
            onProgress: (item) => setProgress({ done: item.done, total: item.total }),
          },
        );
        setDecisions(nextDecisions);
        setReport(nextReport);
        await refreshCounts();
        const { written, keptFile, trashed } = nextReport.counts;
        if (written + keptFile + trashed > 0) onMigrated?.();
      } catch (e) {
        setError(`迁移失败：${errorText(e)}`);
      } finally {
        setRunning(false);
      }
    },
    [decisions, onMigrated, refreshCounts, running, sourceCount],
  );

  const pending = report ? report.conflicts.length + report.failures.length : 0;
  if (
    variant === 'banner' &&
    (sourceCount === null ||
      (sourceCount === 0 && pending === 0) ||
      (indexCount !== null && indexCount > 0 && pending === 0))
  ) {
    return null;
  }

  const buttonLabel = running
    ? '迁移中…'
    : report
      ? pending > 0
        ? '重试未迁移项'
        : '重新检查'
      : '开始迁移';
  const pct = progress && progress.total > 0 ? (progress.done / progress.total) * 100 : 0;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 text-[13px] font-medium text-ink dark:text-ink-dark">
          迁移存量笔记
        </span>
        {sourceCount !== null && sourceCount > 0 && (
          <Badge tone={pending > 0 ? 'warning' : 'neutral'}>
            {sourceCount} 条存量
          </Badge>
        )}
        <Button
          variant={report ? 'ghost' : 'primary'}
          size="sm"
          disabled={running || sourceCount === 0}
          onClick={() => void run()}
        >
          <RefreshCwIcon size={12} />
          {buttonLabel}
        </Button>
      </div>

      <p className="text-[11px] text-ink-3 dark:text-ink-3-dark">
        {sourceCount === null
          ? '正在读取 Dexie 存量笔记…'
          : sourceCount === 0
            ? 'Dexie 里没有需要迁移的存量笔记。'
            : '把 Dexie 里的存量笔记写成笔记目录中的 Markdown 文件；相同 noteKey 只保留最新一条，其余移入回收站，重复执行不会重复写文件。'}
      </p>

      {running && progress && (
        <div className="space-y-1">
          <ProgressBar value={pct} />
          <p className="text-[11px] text-ink-3 dark:text-ink-3-dark tnum">
            {progress.done} / {progress.total}
          </p>
        </div>
      )}

      {error && (
        <p className="rounded-[10px] bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      {report && (
        <>
          <p className="text-[11px] text-ink-2 dark:text-ink-2-dark tnum">
            写入 {report.counts.written} 篇 · 跳过 {report.counts.skipped} 篇 · 保留文件{' '}
            {report.counts.keptFile} 篇 · 重复行归档 {report.counts.trashed} 条 · 冲突{' '}
            {report.counts.conflicts} 条 · 失败 {report.counts.failed} 条
          </p>
          <p className="text-[11px] text-ink-2 dark:text-ink-2-dark tnum">
            历史快照 {report.references.versions.counts.migrated} 条 ·
            聊天目标 {report.references.chatTargets.counts.migrated} 条 ·
            同步映射 {report.references.mappings.counts.migrated} 条
            {report.references.versions.counts.failed +
              report.references.chatTargets.counts.failed +
              report.references.mappings.counts.failed >
              0 && '（有失败项，可重试）'}
          </p>
        </>
      )}

      {report && report.conflicts.length > 0 && (
        <div className="space-y-2 rounded-[10px] border border-amber-500/30 bg-amber-500/10 p-2.5">
          <p className="flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-400">
            <TriangleAlertIcon size={14} className="shrink-0" />
            目标文件与存量笔记内容不一致，请逐条选择处理方式
          </p>
          {report.conflicts.map((conflict) => (
            <div
              key={conflict.noteKey}
              className="rounded-lg border border-line dark:border-line-dark bg-card dark:bg-card-dark p-2"
            >
              <p className="truncate text-xs font-medium text-ink dark:text-ink-dark">
                {conflict.title || conflict.noteKey}
              </p>
              <p className="mt-0.5 truncate text-[11px] text-ink-3 dark:text-ink-3-dark">
                {conflict.path.join('/')}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {(Object.keys(POLICY_LABEL) as ConflictPolicy[]).map((policy) => (
                  <Button
                    key={policy}
                    variant={policy === 'keep-file' ? 'primary' : 'ghost'}
                    size="sm"
                    disabled={running}
                    title={
                      policy === 'keep-file'
                        ? '保留磁盘上的文件，并按文件内容重建索引'
                        : policy === 'overwrite'
                          ? '用 Dexie 里的版本覆盖文件，旧文件先写入 .history/'
                          : '把现有文件整组移入 .trash/ 后写入 Dexie 版本'
                    }
                    onClick={() => void run({ [conflict.noteKey]: policy })}
                  >
                    {POLICY_LABEL[policy]}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {report && report.failures.length > 0 && (
        <div className="space-y-1.5 rounded-[10px] border border-red-500/30 bg-red-500/10 p-2.5">
          <p className="flex items-center gap-1.5 text-xs font-medium text-red-600 dark:text-red-400">
            <TriangleAlertIcon size={14} className="shrink-0" />
            以下笔记未迁移，仍保留在 Dexie 中（只读），可直接重试
          </p>
          {report.failures.map((failure) => (
            <div key={`${failure.noteKey}-${failure.rowId}`} className="text-[11px]">
              <span className="font-medium text-ink dark:text-ink-dark">
                {failure.title || failure.noteKey}
              </span>
              <span className="ml-1.5 text-ink-3 dark:text-ink-3-dark">
                {failure.code ? `[${failure.code}] ` : ''}
                {failure.message}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
