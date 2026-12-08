/**
 * 设置页「笔记目录」区域：选择绑定目录、展示五种权限状态、提供重新授权入口。
 * 只展示 handle.name，不展示绝对路径；未授权/不可用时明确说明当前无法写入笔记。
 */
import { useCallback, useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import { Badge, Button, Card, SectionTitle } from '../../components/ui';
import { NotebookPenIcon } from '../../components/icons';
import NoteMigrationPanel from '../../components/NoteMigrationPanel';
import {
  canWriteNotes,
  loadBindingDir,
  loadBindingStatus,
  pickBindingDirectory,
  requestBindingPermission,
  resolveBindingState,
  saveBindingDir,
  type BindingState,
  type BindingStatus,
} from '../../lib/notes/bindingDir';

/** 目录恢复授权/重新绑定后：请后台补写因权限缺失而排队的聊天问答 */
function triggerPendingFlush(): void {
  void browser.runtime.sendMessage({ type: 'flushPendingNoteWrites' }).catch(() => {});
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

export default function NotesDirSection() {
  const [status, setStatus] = useState<BindingStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );

  const refresh = useCallback(async () => {
    setStatus(await loadBindingStatus());
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const onPick = async () => {
    setBusy(true);
    setMessage(null);
    try {
      // 必须在用户手势内调用；用户取消时抛 AbortError
      const handle = await pickBindingDirectory();
      const next = await resolveBindingState(handle);
      setStatus(next);
      if (canWriteNotes(next.state)) {
        await saveBindingDir(handle);
        triggerPendingFlush();
        setMessage({
          kind: 'ok',
          text: `已绑定「${handle.name}」，笔记将保存到其中的 BiliNote/ 子目录`,
        });
      } else {
        setMessage({ kind: 'err', text: stateHint(next) });
      }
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
      if (canWriteNotes(next.state)) triggerPendingFlush();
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
        </div>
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
