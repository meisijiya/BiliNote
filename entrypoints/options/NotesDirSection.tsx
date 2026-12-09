/**
 * 设置页「笔记目录」区域：选择绑定目录、展示五种权限状态、提供重新授权入口。
 * 只展示 handle.name，不展示绝对路径；未授权/不可用时明确说明当前无法写入笔记。
 *
 * 已绑定且已授权时「更换目录」= 复制当前 BiliNote/ 树到新目录 → 逐文件校验 →
 * 校验全部通过才切换；旧目录原样保留，失败保留旧绑定并列出失败项供重试。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import { Badge, Button, Card, ProgressBar, SectionTitle } from '../../components/ui';
import { NotebookPenIcon } from '../../components/icons';
import NoteMigrationPanel from '../../components/NoteMigrationPanel';
import {
  canWriteNotes,
  clearBindingCandidate,
  loadBindingCandidate,
  loadBindingDir,
  loadBindingStatus,
  pickBindingDirectory,
  requestBindingPermission,
  resolveBindingState,
  saveBindingCandidate,
  saveBindingDir,
  type BindingState,
  type BindingStatus,
} from '../../lib/notes/bindingDir';
import {
  isBindingCopyProgressMessage,
  type ChangeBindingReport,
  type CopyProgress,
} from '../../lib/notes/bindingCopy';
import { createPanelFileService } from '../../lib/notes/panelFileService';

/** 目录恢复授权/重新绑定后：请后台补写因权限缺失而排队的聊天问答 */
function triggerPendingFlush(): void {
  void browser.runtime.sendMessage({ type: 'flushPendingNoteWrites' }).catch(() => {});
}

/** 绑定目录变化：通知面板刷新访问模式与列表（IndexedDB 不触发 storage 事件） */
function broadcastBindingChanged(): void {
  void browser.runtime.sendMessage({ type: 'bindingChanged' }).catch(() => {});
}

const STATE_LABEL: Record<BindingState, string> = {
  unconfigured: '未配置',
  granted: '已授权',
  'needs-permission': '需要授权',
  denied: '已拒绝',
  unavailable: '目录不可用',
};

const STATE_TONE: Record<
  BindingState,
  'neutral' | 'success' | 'warning' | 'danger'
> = {
  unconfigured: 'neutral',
  granted: 'success',
  'needs-permission': 'warning',
  denied: 'danger',
  unavailable: 'danger',
};

const PHASE_LABEL: Record<CopyProgress['phase'], string> = {
  collect: '正在统计文件',
  copy: '正在复制文件',
  verify: '正在逐文件校验',
};

function stateHint(status: BindingStatus): string {
  const name = status.directoryName ? `「${status.directoryName}」` : '绑定目录';
  switch (status.state) {
    case 'unconfigured':
      return '尚未绑定目录。请先选择一个文件夹，插件只会把笔记保存到其中的 BiliNote/ 子目录；当前无法写入笔记文件。';
    case 'granted':
      return `已绑定${name}，笔记将保存到其中的 BiliNote/ 子目录。`;
    case 'needs-permission':
      return `${name}的读写权限已失效，当前无法写入笔记。点击「重新授权」恢复访问。`;
    case 'denied':
      return `你已拒绝${name}的读写权限，当前无法写入笔记。点击「重新授权」可再次询问。`;
    case 'unavailable':
      return `${name}不可用（可能已被移动或删除），当前无法写入笔记。请重新选择目录。`;
  }
}

interface FailureLine {
  label: string;
  message: string;
}

/** 复制/校验失败项去重（校验会重复报告复制失败的文件） */
function failureLines(report: ChangeBindingReport): FailureLine[] {
  const seen = new Set<string>();
  const lines: FailureLine[] = [];
  for (const failure of [...report.copyFailures, ...report.verifyFailures]) {
    const label = failure.path.join('/') || '笔记目录';
    const key = `${label}\u0000${failure.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push({ label, message: failure.message });
  }
  return lines;
}

function progressText(progress: CopyProgress): string {
  const failed = progress.failed > 0 ? `，失败 ${progress.failed}` : '';
  if (progress.phase === 'collect') return '正在统计文件…';
  return `${PHASE_LABEL[progress.phase]} ${progress.done} / ${progress.total}${failed}`;
}

const MAX_FAILURE_LINES = 8;

export default function NotesDirSection() {
  const [status, setStatus] = useState<BindingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [progress, setProgress] = useState<CopyProgress | null>(null);
  const [report, setReport] = useState<ChangeBindingReport | null>(null);
  /** 上次选择、尚未完成切换的新目录名（可重试） */
  const [candidateName, setCandidateName] = useState<string | null>(null);
  /** 进度消息是广播：切换结束后迟到的消息不再把进度条重新显示出来 */
  const busyRef = useRef(false);
  busyRef.current = busy;

  const refresh = useCallback(async () => {
    setStatus(await loadBindingStatus());
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    void loadBindingCandidate()
      .then((row) => setCandidateName(row?.name ?? null))
      .catch(() => {});
  }, []);

  // 面板里绑定/重新授权后即时同步：IndexedDB 不触发 storage 事件，
  // 所以监听广播，并在页面重新可见/获得焦点时兜底刷新一次。
  useEffect(() => {
    const onMessage = (msg: unknown) => {
      if ((msg as { type?: string } | null)?.type === 'bindingChanged') void refresh();
    };
    const onFocus = () => void refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    browser.runtime.onMessage.addListener(onMessage);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      browser.runtime.onMessage.removeListener(onMessage);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  // offscreen 复制进度：只更新数字，不参与切换判定
  useEffect(() => {
    const listener = (msg: unknown) => {
      if (busyRef.current && isBindingCopyProgressMessage(msg)) setProgress(msg.progress);
    };
    browser.runtime.onMessage.addListener(listener);
    return () => browser.runtime.onMessage.removeListener(listener);
  }, []);

  /** 在 offscreen 单写队列里执行「复制 → 校验 → 切换」；失败保持旧绑定 */
  const runChange = useCallback(async () => {
    setBusy(true);
    setMessage(null);
    setReport(null);
    setProgress({ phase: 'collect', total: 0, done: 0, failed: 0 });
    try {
      const result = await createPanelFileService().changeBindingDirectory();
      setReport(result);
      if (result.switched) {
        setCandidateName(null);
        await refresh();
        triggerPendingFlush();
        broadcastBindingChanged();
        const replaced =
          result.overwritten > 0 ? `，覆盖 ${result.overwritten} 个内容不同的同名文件` : '';
        setMessage({
          kind: 'ok',
          text: `已更换绑定目录：复制 ${result.copied} 个文件、跳过 ${result.skipped} 个一致文件${replaced}，逐文件校验通过。旧目录中的文件保持原样。`,
        });
      } else {
        setMessage({
          kind: 'err',
          text: `复制或校验未通过，仍使用原绑定目录。请查看下方失败项后重试。`,
        });
      }
    } catch (e) {
      setMessage({ kind: 'err', text: `更换目录失败：${(e as Error).message}` });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  }, [refresh]);

  const onCancelChange = async () => {
    setBusy(true);
    setReport(null);
    try {
      await clearBindingCandidate();
      setCandidateName(null);
      setMessage({ kind: 'ok', text: '已取消更换目录，继续使用原绑定目录。' });
    } catch (e) {
      setMessage({ kind: 'err', text: `取消更换目录失败：${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const onPick = async () => {
    setBusy(true);
    setMessage(null);
    setReport(null);
    try {
      // 必须在用户手势内调用；用户取消时抛 AbortError
      const handle = await pickBindingDirectory();
      const next = await resolveBindingState(handle);
      if (!canWriteNotes(next.state)) {
        setMessage({ kind: 'err', text: stateHint(next) });
        return;
      }

      const current = await loadBindingDir();
      const currentState = current
        ? (await resolveBindingState(current.handle)).state
        : 'unconfigured';

      const sameEntry =
        current !== null &&
        typeof current.handle.isSameEntry === 'function' &&
        (await current.handle.isSameEntry(handle));

      if (current && sameEntry) {
        // 选中的就是当前目录：当「重新授权」处理，不触发复制，也不再报错
        const status = await requestBindingPermission(current.handle);
        await refresh();
        if (canWriteNotes(status.state)) {
          triggerPendingFlush();
          broadcastBindingChanged();
          setMessage({
            kind: 'ok',
            text: `当前已绑定「${handle.name}」，无需更换；读写权限已确认。`,
          });
        } else {
          setMessage({
            kind: 'err',
            text: `选中的就是当前绑定目录，但没有拿到写权限：${stateHint(status)}`,
          });
        }
        return;
      }

      if (current && currentState === 'granted') {
        // 更换目录：新目录先作为候选保存，复制校验通过后才替换正式绑定
        await saveBindingCandidate(handle);
        setCandidateName(handle.name);
        setBusy(false);
        await runChange();
        return;
      }

      await saveBindingDir(handle);
      await clearBindingCandidate();
      setCandidateName(null);
      setStatus(await loadBindingStatus());
      triggerPendingFlush();
      broadcastBindingChanged();
      setMessage({
        kind: 'ok',
        text: `已绑定「${handle.name}」，笔记将保存到其中的 BiliNote/ 子目录`,
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setMessage({ kind: 'err', text: `选择目录失败：${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const onReauthorize = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const row = await loadBindingDir();
      if (!row) {
        setStatus({ state: 'unconfigured' });
        return;
      }
      const next = await requestBindingPermission(row.handle);
      setStatus(next);
      if (canWriteNotes(next.state)) {
        triggerPendingFlush();
        broadcastBindingChanged();
      }
      setMessage(
        canWriteNotes(next.state)
          ? {
              kind: 'ok',
              text: '已重新获得目录读写权限，未落盘的问答会自动补写',
            }
          : { kind: 'err', text: stateHint(next) },
      );
    } catch (e) {
      setMessage({ kind: 'err', text: `重新授权失败：${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const state = status?.state ?? 'unconfigured';
  const pickLabel =
    state === 'granted' ? '更换目录' : state === 'unconfigured' ? '选择目录' : '重新选择目录';
  const failures = report && !report.switched ? failureLines(report) : [];
  const canRetry = state === 'granted' && (candidateName !== null || failures.length > 0);

  return (
    <Card>
      <SectionTitle
        icon={<NotebookPenIcon />}
        title="笔记目录"
        aside={status ? <Badge tone={STATE_TONE[status.state]}>{STATE_LABEL[status.state]}</Badge> : undefined}
      />
      <div className="space-y-3">
        <p className="text-ink-2 dark:text-ink-2-dark">
          {status ? stateHint(status) : '正在读取绑定目录…'}
        </p>
        <p className="text-xs text-ink-3 dark:text-ink-3-dark">
          插件只管理绑定目录下的 BiliNote/ 子目录，不会改动其他文件。目录访问仅支持 Chrome
          系浏览器；更换浏览器或清理扩展数据后需要重新绑定。
        </p>
        <div className="flex flex-wrap gap-2">
          {(state === 'needs-permission' || state === 'denied') && (
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void onReauthorize()}
            >
              重新授权
            </Button>
          )}
          <Button
            variant={state === 'unconfigured' ? 'primary' : 'ghost'}
            size="sm"
            disabled={busy}
            onClick={() => void onPick()}
          >
            {pickLabel}
          </Button>
          {canRetry && (
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void runChange()}
            >
              重试更换目录
            </Button>
          )}
          {candidateName && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void onCancelChange()}
            >
              取消更换
            </Button>
          )}
        </div>

        {progress && (
          <div className="space-y-1">
            <ProgressBar
              value={progress.total > 0 ? (progress.done / progress.total) * 100 : 0}
            />
            <p className="text-[11px] text-ink-3 dark:text-ink-3-dark tnum">
              {progressText(progress)}
            </p>
          </div>
        )}

        {candidateName && !busy && (
          <p className="text-xs text-ink-3 dark:text-ink-3-dark">
            待切换目录：「{candidateName}」。旧目录仍在使用，复制与校验全部通过后才会切换。
          </p>
        )}

        {failures.length > 0 && (
          <div className="space-y-1 rounded-[10px] bg-red-500/10 px-3 py-2">
            <p className="text-xs font-medium text-red-600 dark:text-red-400">
              未通过的文件（{failures.length}）
            </p>
            <ul className="space-y-0.5">
              {failures.slice(0, MAX_FAILURE_LINES).map((line) => (
                <li
                  key={`${line.label}-${line.message}`}
                  className="text-[11px] text-red-600/90 dark:text-red-400/90 break-all"
                >
                  {line.label}：{line.message}
                </li>
              ))}
            </ul>
            {failures.length > MAX_FAILURE_LINES && (
              <p className="text-[11px] text-red-600/80 dark:text-red-400/80">
                其余 {failures.length - MAX_FAILURE_LINES} 项已省略，重试会继续复制失败文件。
              </p>
            )}
          </div>
        )}

        {message && (
          <p
            className={`text-xs ${
              message.kind === 'ok'
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
            }`}
          >
            {message.text}
          </p>
        )}
        {state === 'granted' && (
          <div className="border-t border-line dark:border-line-dark pt-3">
            <NoteMigrationPanel />
          </div>
        )}
      </div>
    </Card>
  );
}
