// 绑定目录 → 笔记目录（BiliNote/）提供者：权限/目录状态失败即失败关闭
import { describe, expect, it } from 'vitest';
import { BINDING_DIR_ROW_ID, NOTES_DIR_NAME } from '../lib/notes/bindingDir';
import { createNotesDirectoryProvider } from '../lib/notes/notesDirectory';
import type { BindingDirRow } from '../lib/storage/db';
import { fakeDirectoryHandle } from './fakeDirectoryHandle';

function rowFor(handle: unknown, name = '我的笔记'): BindingDirRow {
  return {
    id: BINDING_DIR_ROW_ID,
    name,
    handle: handle as FileSystemDirectoryHandle,
    boundAt: 0,
  };
}

describe('笔记目录提供者', () => {
  it('未绑定目录 → unconfigured', async () => {
    const provider = createNotesDirectoryProvider(async () => null);

    await expect(provider.getDirectory()).rejects.toMatchObject({
      code: 'unconfigured',
    });
  });

  it('权限为 prompt → needs-permission，不触碰目录', async () => {
    const root = fakeDirectoryHandle({ permission: 'prompt' });
    const provider = createNotesDirectoryProvider(async () => rowFor(root));

    await expect(provider.getDirectory()).rejects.toMatchObject({
      code: 'needs-permission',
    });
    expect(root.directoryCalls).toHaveLength(0);
  });

  it('权限为 denied → denied', async () => {
    const root = fakeDirectoryHandle({ permission: 'denied' });
    const provider = createNotesDirectoryProvider(async () => rowFor(root));

    await expect(provider.getDirectory()).rejects.toMatchObject({ code: 'denied' });
    expect(root.directoryCalls).toHaveLength(0);
  });

  it('目录被移动/删除 → unavailable', async () => {
    const root = fakeDirectoryHandle({
      permission: 'granted',
      getDirectoryError: new DOMException('missing', 'NotFoundError'),
    });
    const provider = createNotesDirectoryProvider(async () => rowFor(root));

    await expect(provider.getDirectory()).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('已授权 → 返回 BiliNote/ 目录句柄（不存在则创建）', async () => {
    const root = fakeDirectoryHandle({ name: 'Obsidian Vault', permission: 'granted' });
    const provider = createNotesDirectoryProvider(async () => rowFor(root, 'Obsidian Vault'));

    const dir = await provider.getDirectory();

    expect(dir.name).toBe(NOTES_DIR_NAME);
    expect(root.directoryCalls).toContainEqual({ name: NOTES_DIR_NAME, create: true });
  });

  it('错误信息包含目录名，便于用户定位', async () => {
    const root = fakeDirectoryHandle({ name: 'Obsidian Vault', permission: 'prompt' });
    const provider = createNotesDirectoryProvider(async () => rowFor(root, 'Obsidian Vault'));

    await expect(provider.getDirectory()).rejects.toThrow(/Obsidian Vault/);
  });
});
