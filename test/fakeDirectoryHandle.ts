/**
 * 测试用目录句柄：模拟 File System Access API 的
 * queryPermission / requestPermission / getDirectoryHandle（create）行为。
 * 只实现绑定目录状态判定与 BiliNote/ 子目录保证所需的表面。
 */
export interface FakeDirectoryHandle {
  readonly name: string;
  readonly kind: 'directory';
  /** 每次 getDirectoryHandle 的记录（name + create 选项） */
  readonly directoryCalls: { name: string; create: boolean }[];
  readonly children: Map<string, FakeDirectoryHandle>;
  permission: PermissionState;
  requestResult: PermissionState;
  queryPermission(): Promise<PermissionState>;
  requestPermission(): Promise<PermissionState>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirectoryHandle>;
  isSameEntry(other: unknown): Promise<boolean>;
}

export function fakeDirectoryHandle(
  options: {
    name?: string;
    permission?: PermissionState;
    requestResult?: PermissionState;
    /** queryPermission 抛错（模拟不支持 FSA 的浏览器） */
    queryError?: Error;
    /** getDirectoryHandle 抛错（模拟目录被移动/删除） */
    getDirectoryError?: Error;
    children?: Record<string, FakeDirectoryHandle>;
  } = {},
): FakeDirectoryHandle {
  const children = new Map(Object.entries(options.children ?? {}));
  const directoryCalls: { name: string; create: boolean }[] = [];
  const handle: FakeDirectoryHandle = {
    name: options.name ?? '我的笔记',
    kind: 'directory',
    directoryCalls,
    children,
    permission: options.permission ?? 'granted',
    requestResult: options.requestResult ?? 'granted',
    async queryPermission() {
      if (options.queryError) throw options.queryError;
      return handle.permission;
    },
    async requestPermission() {
      handle.permission = handle.requestResult;
      return handle.permission;
    },
    async getDirectoryHandle(name, opts) {
      directoryCalls.push({ name, create: opts?.create ?? false });
      if (options.getDirectoryError) throw options.getDirectoryError;
      const existing = children.get(name);
      if (existing) return existing;
      if (opts?.create) {
        const child = fakeDirectoryHandle({ name });
        children.set(name, child);
        return child;
      }
      throw new DOMException(`${name} not found`, 'NotFoundError');
    },
    async isSameEntry(other) {
      return other === handle;
    },
  };
  return handle;
}
