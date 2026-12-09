/**
 * 绑定目录：用户在设置页选择的笔记根目录，插件只管理其中的 BiliNote/ 子目录。
 *
 * - handle 持久化在 IndexedDB（Dexie `bindingDir` 单行，handle 可结构化克隆）；
 * - 权限状态：未配置 / 已授权 / 需要授权 / 已拒绝 / 目录不可用；
 * - 只读 handle.name 作为目录名展示，不展示绝对路径；
 * - 状态判定与 BiliNote/ 子目录保证是纯逻辑，可在测试中注入 fake 目录句柄。
 */
import { db } from '../storage/db';
import type { BindingDirRow } from '../storage/db';
import { FileServiceError } from './fileService';

/** 笔记目录名：插件只在绑定目录下管理这个子目录 */
export const NOTES_DIR_NAME = 'BiliNote';

/** bindingDir 表只有一行 */
export const BINDING_DIR_ROW_ID = 'default';

export type BindingState =
  | 'unconfigured'
  | 'granted'
  | 'needs-permission'
  | 'denied'
  | 'unavailable';

export interface BindingStatus {
  state: BindingState;
  /** 绑定目录名（handle.name，不含绝对路径）；未配置时缺省 */
  directoryName?: string;
}

/**
 * 绑定目录句柄的最小表面：真实 FileSystemDirectoryHandle 结构兼容，
 * 测试可注入只实现这些方法的 fake 目录句柄。
 */
export interface BindingDirectoryHandle {
  readonly name: string;
  queryPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<BindingDirectoryHandle>;
  /** FSA 同一目录判定（可选；fake 与真实句柄都提供） */
  isSameEntry?(other: unknown): Promise<boolean>;
}

/** 确保绑定目录下存在 BiliNote/ 子目录，返回该目录句柄 */
export async function ensureNotesDirectory(
  root: BindingDirectoryHandle,
): Promise<BindingDirectoryHandle> {
  return root.getDirectoryHandle(NOTES_DIR_NAME, { create: true });
}

/**
 * 判定绑定目录状态。只有已授权时才尝试确认/创建 BiliNote/；
 * 权限被收回（prompt/denied）或目录失效时绝不对目录做写入。
 */
export async function resolveBindingState(
  handle: BindingDirectoryHandle | null,
): Promise<BindingStatus> {
  if (!handle) return { state: 'unconfigured' };

  const directoryName = handle.name;
  if (typeof handle.queryPermission !== 'function') {
    return { state: 'unavailable', directoryName };
  }

  let permission: PermissionState;
  try {
    permission = await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return { state: 'unavailable', directoryName };
  }

  if (permission === 'denied') return { state: 'denied', directoryName };
  if (permission !== 'granted') return { state: 'needs-permission', directoryName };

  try {
    await ensureNotesDirectory(handle);
  } catch {
    return { state: 'unavailable', directoryName };
  }
  return { state: 'granted', directoryName };
}

/**
 * 请求重新授权（必须在用户手势内调用）。浏览器不支持 requestPermission 时
 * 退回只查询；请求抛错（如缺少手势）也按查询结果报告。
 */
export async function requestBindingPermission(
  handle: BindingDirectoryHandle | null,
): Promise<BindingStatus> {
  if (!handle) return { state: 'unconfigured' };
  if (typeof handle.requestPermission === 'function') {
    try {
      await handle.requestPermission({ mode: 'readwrite' });
    } catch {
      // 交给 queryPermission 报告当前实际状态
    }
  }
  return resolveBindingState(handle);
}

/** 只有已授权状态允许写笔记文件（失败关闭，不回退到缓存） */
export function canWriteNotes(state: BindingState): boolean {
  return state === 'granted';
}

/**
 * 重新申请已绑定目录的写权限（必须在用户手势内调用）。
 *
 * 句柄经 IndexedDB 往返后，Chrome 可能把读写权限降回 `prompt`；只有重新
 * `requestPermission` 才能恢复写入，否则文件服务会按「需要授权」失败关闭。
 * 面板「重新授权」与设置页对同一目录的重选都走这里。
 */
export async function reauthorizeBinding(
  handle?: BindingDirectoryHandle | null,
): Promise<BindingStatus> {
  const target = handle !== undefined ? handle : ((await loadBindingDir())?.handle ?? null);
  if (!target) return { state: 'unconfigured' };
  return requestBindingPermission(target);
}

interface DirectoryPickerWindow {
  showDirectoryPicker?: (options?: {
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandle>;
}

/**
 * 打开系统目录选择器（必须在用户手势内调用，仅 Chrome 系浏览器）。
 * 返回的 handle 由调用方保存；用户取消时抛 AbortError。
 */
export async function pickBindingDirectory(): Promise<FileSystemDirectoryHandle> {
  const picker =
    typeof window !== 'undefined'
      ? (window as unknown as DirectoryPickerWindow).showDirectoryPicker
      : undefined;
  if (!picker) {
    throw new FileServiceError(
      'unsupported',
      '当前浏览器不支持选择本地目录，请使用 Chrome 系浏览器',
    );
  }
  return picker.call(window, { mode: 'readwrite' });
}

// ---------- 持久化 ----------

export async function loadBindingDir(): Promise<BindingDirRow | null> {
  return (await db.bindingDir.get(BINDING_DIR_ROW_ID)) ?? null;
}

/** 保存（或替换）绑定目录；只存目录名与 handle，不存绝对路径 */
export async function saveBindingDir(
  handle: FileSystemDirectoryHandle,
): Promise<BindingDirRow> {
  const row: BindingDirRow = {
    id: BINDING_DIR_ROW_ID,
    name: handle.name,
    handle,
    boundAt: Date.now(),
  };
  await db.bindingDir.put(row);
  return row;
}

/** 清除绑定目录（清空扩展数据 / 用户主动解绑）；笔记文件本身不受影响 */
export async function clearBindingDir(): Promise<void> {
  await db.bindingDir.delete(BINDING_DIR_ROW_ID);
}

/**
 * 更换绑定目录时的候选行：用户已选中新目录、但复制/校验尚未通过。
 * 与正式绑定分开存放，offscreen 能读回新目录句柄而旧绑定保持不变；
 * 失败时保留候选供「重试」，成功或取消后清除。
 */
export const BINDING_CANDIDATE_ROW_ID = 'pending-binding';

export async function saveBindingCandidate(
  handle: FileSystemDirectoryHandle,
): Promise<BindingDirRow> {
  const row: BindingDirRow = {
    id: BINDING_CANDIDATE_ROW_ID,
    name: handle.name,
    handle,
    boundAt: Date.now(),
  };
  await db.bindingDir.put(row);
  return row;
}

export async function loadBindingCandidate(): Promise<BindingDirRow | null> {
  return (await db.bindingDir.get(BINDING_CANDIDATE_ROW_ID)) ?? null;
}

export async function clearBindingCandidate(): Promise<void> {
  await db.bindingDir.delete(BINDING_CANDIDATE_ROW_ID);
}

/** 读取已保存的 handle 并判定当前状态 */
export async function loadBindingStatus(): Promise<BindingStatus> {
  const row = await loadBindingDir();
  return resolveBindingState(row?.handle ?? null);
}
