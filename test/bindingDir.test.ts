// 绑定目录状态判定与 BiliNote/ 子目录保证：fake-indexeddb + 注入 fake 目录句柄
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../lib/storage';
import {
  BINDING_CANDIDATE_ROW_ID,
  BINDING_DIR_ROW_ID,
  NOTES_DIR_NAME,
  canWriteNotes,
  clearBindingCandidate,
  clearBindingDir,
  loadBindingCandidate,
  loadBindingDir,
  reauthorizeBinding,
  requestBindingPermission,
  resolveBindingState,
  saveBindingCandidate,
  saveBindingDir,
} from '../lib/notes/bindingDir';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';

beforeEach(async () => {
  await db.bindingDir.clear();
});

describe('resolveBindingState 五种状态', () => {
  it('没有 handle → 未配置', async () => {
    const status = await resolveBindingState(null);
    expect(status).toEqual({ state: 'unconfigured' });
  });

  it('已授权 → 确保 BiliNote/ 子目录存在并显示目录名', async () => {
    const root = fakeDirectoryHandle({ name: 'Obsidian Vault', permission: 'granted' });

    const status = await resolveBindingState(root);

    expect(status).toEqual({ state: 'granted', directoryName: 'Obsidian Vault' });
    expect(status.directoryName).not.toContain('\\');
    expect(status.directoryName).not.toContain('/');
    expect(root.directoryCalls).toContainEqual({ name: NOTES_DIR_NAME, create: true });
    expect(root.children.get(NOTES_DIR_NAME)).toBeDefined();
  });

  it('BiliNote/ 已存在 → 复用既有目录，不覆盖', async () => {
    const notesDir = fakeDirectoryHandle({ name: NOTES_DIR_NAME });
    const root = fakeDirectoryHandle({
      permission: 'granted',
      children: { [NOTES_DIR_NAME]: notesDir },
    });

    const status = await resolveBindingState(root);

    expect(status.state).toBe('granted');
    expect(root.children.get(NOTES_DIR_NAME)).toBe(notesDir);
  });

  it('权限为 prompt → 需要授权，不尝试创建目录', async () => {
    const root = fakeDirectoryHandle({ permission: 'prompt' });

    const status = await resolveBindingState(root);

    expect(status.state).toBe('needs-permission');
    expect(status.directoryName).toBe('我的笔记');
    expect(root.directoryCalls).toHaveLength(0);
  });

  it('权限为 denied → 已拒绝', async () => {
    const root = fakeDirectoryHandle({ permission: 'denied' });

    const status = await resolveBindingState(root);

    expect(status.state).toBe('denied');
    expect(root.directoryCalls).toHaveLength(0);
  });

  it('权限查询抛错（不支持 FSA）→ 目录不可用', async () => {
    const root = fakeDirectoryHandle({ queryError: new Error('unsupported') });

    const status = await resolveBindingState(root);

    expect(status.state).toBe('unavailable');
  });

  it('已授权但目录被移动/删除（NotFoundError）→ 目录不可用', async () => {
    const root = fakeDirectoryHandle({
      permission: 'granted',
      getDirectoryError: new DOMException('missing', 'NotFoundError'),
    });

    const status = await resolveBindingState(root);

    expect(status.state).toBe('unavailable');
    expect(status.directoryName).toBe('我的笔记');
  });

  it('只有已授权可以写笔记', () => {
    expect(canWriteNotes('granted')).toBe(true);
    for (const state of [
      'unconfigured',
      'needs-permission',
      'denied',
      'unavailable',
    ] as const) {
      expect(canWriteNotes(state)).toBe(false);
    }
  });
});

describe('requestBindingPermission 重新授权', () => {
  it('用户同意 → 已授权并创建 BiliNote/', async () => {
    const root = fakeDirectoryHandle({ permission: 'prompt', requestResult: 'granted' });

    const status = await requestBindingPermission(root);

    expect(status.state).toBe('granted');
    expect(root.children.get(NOTES_DIR_NAME)).toBeDefined();
  });

  it('用户拒绝 → 已拒绝', async () => {
    const root = fakeDirectoryHandle({ permission: 'prompt', requestResult: 'denied' });

    const status = await requestBindingPermission(root);

    expect(status.state).toBe('denied');
    expect(root.directoryCalls).toHaveLength(0);
  });

  it('没有绑定 → 未配置', async () => {
    expect(await requestBindingPermission(null)).toEqual({ state: 'unconfigured' });
  });
});

describe('reauthorizeBinding 对已保存句柄重新申请写权限', () => {
  it('没有绑定 → 未配置', async () => {
    expect(await reauthorizeBinding()).toEqual({ state: 'unconfigured' });
  });

  it('已保存句柄权限降回 prompt → 重新授权后 granted，不必重新选目录', async () => {
    const handle = fakeDirectoryHandle({
      name: '笔记',
      permission: 'prompt',
      requestResult: 'granted',
    });

    const status = await reauthorizeBinding(handle);

    expect(status).toEqual({ state: 'granted', directoryName: '笔记' });
    expect(handle.permission).toBe('granted');
  });

  it('用户拒绝写权限 → 已拒绝，不冒充已授权', async () => {
    const handle = fakeDirectoryHandle({
      name: '笔记',
      permission: 'prompt',
      requestResult: 'denied',
    });

    expect((await reauthorizeBinding(handle)).state).toBe('denied');
  });
});

describe('绑定目录持久化', () => {
  it('保存后可读回目录名与 handle；清除后为空', async () => {
    const handle = { name: '我的笔记' } as unknown as FileSystemDirectoryHandle;

    const saved = await saveBindingDir(handle);
    expect(saved.id).toBe(BINDING_DIR_ROW_ID);
    const loaded = await loadBindingDir();
    expect(loaded?.name).toBe('我的笔记');
    expect(loaded?.handle).toBeDefined();

    await clearBindingDir();
    expect(await loadBindingDir()).toBeNull();
  });

  it('候选目录与正式绑定分开存放：失败重试期间旧绑定不变', async () => {
    const current = { name: '旧目录' } as unknown as FileSystemDirectoryHandle;
    await saveBindingDir(current);
    const candidate = { name: '新目录' } as unknown as FileSystemDirectoryHandle;

    await saveBindingCandidate(candidate);

    expect((await loadBindingCandidate())?.name).toBe('新目录');
    expect(await loadBindingDir()).toMatchObject({ id: BINDING_DIR_ROW_ID, name: '旧目录' });

    await clearBindingCandidate();
    expect(await loadBindingCandidate()).toBeNull();
    expect(await loadBindingDir()).toMatchObject({ id: BINDING_DIR_ROW_ID, name: '旧目录' });
    expect(BINDING_CANDIDATE_ROW_ID).not.toBe(BINDING_DIR_ROW_ID);
  });
});
