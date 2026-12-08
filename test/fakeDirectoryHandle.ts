/**
 * 测试用目录句柄：模拟 File System Access API 的
 * queryPermission / requestPermission / getDirectoryHandle（create）/ 文件读写 / 删除行为。
 *
 * 只实现文件服务与绑定目录状态判定所需的表面；测试可注入 permission、错误与
 * 提交前 gate（用于断言串行写入顺序）。
 */
export interface FakeWritable {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface FakeFileHandle {
  readonly name: string;
  readonly kind: 'file';
  /** 已提交的正文；只有 close 成功才会更新 */
  content: string;
  /** close 前等待的 gate（模拟慢写入，用于串行化断言） */
  closeGate?: Promise<void>;
  /** write 抛错（模拟磁盘写入失败） */
  writeError?: Error;
  /** close 抛错（模拟提交失败，正文保持旧值） */
  closeError?: Error;
  /** createWritable 抛错（模拟无法创建写入流） */
  createWritableError?: Error;
  /** createWritable 被调用次数 */
  writableCount: number;
  /** 可选的 FSA move 模拟（测试删除优先移动路径时挂载） */
  move?(destination: unknown, name?: string): Promise<void>;
  getFile(): Promise<{ text(): Promise<string>; size: number }>;
  createWritable(): Promise<FakeWritable>;
  isSameEntry(other: unknown): Promise<boolean>;
}

export interface FakeDirectoryHandle {
  readonly name: string;
  readonly kind: 'directory';
  /** 每次 getDirectoryHandle 的记录（name + create 选项） */
  readonly directoryCalls: { name: string; create: boolean }[];
  /** 每次 getFileHandle 的记录（name + create 选项） */
  readonly fileCalls: { name: string; create: boolean }[];
  readonly children: Map<string, FakeDirectoryHandle>;
  readonly files: Map<string, FakeFileHandle>;
  permission: PermissionState;
  requestResult: PermissionState;
  /** removeEntry 抛错（可在测试中动态设置） */
  removeError?: Error;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values?(): AsyncIterableIterator<FakeDirectoryHandle | FakeFileHandle>;
  queryPermission(): Promise<PermissionState>;
  requestPermission(): Promise<PermissionState>;
  isSameEntry(other: unknown): Promise<boolean>;
}

export function fakeFileHandle(name: string, content = ''): FakeFileHandle {
  const handle: FakeFileHandle = {
    name,
    kind: 'file',
    content,
    writableCount: 0,
    async getFile() {
      const snapshot = handle.content;
      return {
        async text() {
          return snapshot;
        },
        size: snapshot.length,
      };
    },
    async createWritable() {
      handle.writableCount += 1;
      if (handle.createWritableError) throw handle.createWritableError;
      let buffer = '';
      let closed = false;
      return {
        async write(data) {
          if (handle.writeError) throw handle.writeError;
          buffer += data;
        },
        async close() {
          if (closed) return;
          closed = true;
          if (handle.closeGate) await handle.closeGate;
          if (handle.closeError) throw handle.closeError;
          handle.content = buffer;
        },
        async abort() {
          closed = true;
          buffer = '';
        },
      };
    },
    async isSameEntry(other) {
      return other === handle;
    },
  };
  return handle;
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
    /** getFileHandle 抛错（模拟目录不可读） */
    getFileError?: Error;
    /** removeEntry 抛错（模拟删除失败） */
    removeError?: Error;
    children?: Record<string, FakeDirectoryHandle>;
    /** 初始文件：文件名 → 正文 */
    files?: Record<string, string>;
    /** 模拟运行时缺少目录遍历能力 */
    withoutValues?: boolean;
  } = {},
): FakeDirectoryHandle {
  const children = new Map(Object.entries(options.children ?? {}));
  const files = new Map(
    Object.entries(options.files ?? {}).map(([name, content]) => [
      name,
      fakeFileHandle(name, content),
    ]),
  );
  const directoryCalls: { name: string; create: boolean }[] = [];
  const fileCalls: { name: string; create: boolean }[] = [];
  const handle: FakeDirectoryHandle = {
    name: options.name ?? '我的笔记',
    kind: 'directory',
    directoryCalls,
    fileCalls,
    children,
    files,
    permission: options.permission ?? 'granted',
    requestResult: options.requestResult ?? 'granted',
    ...(options.removeError ? { removeError: options.removeError } : {}),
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
    async getFileHandle(name, opts) {
      fileCalls.push({ name, create: opts?.create ?? false });
      if (options.getFileError) throw options.getFileError;
      const existing = files.get(name);
      if (existing) return existing;
      if (opts?.create) {
        const file = fakeFileHandle(name);
        files.set(name, file);
        return file;
      }
      throw new DOMException(`${name} not found`, 'NotFoundError');
    },
    async removeEntry(name, opts) {
      if (handle.removeError) throw handle.removeError;
      if (files.delete(name)) return;
      const child = children.get(name);
      if (!child) throw new DOMException(`${name} not found`, 'NotFoundError');
      if (!opts?.recursive && (child.children.size > 0 || child.files.size > 0)) {
        throw new DOMException(`${name} is not empty`, 'InvalidModificationError');
      }
      children.delete(name);
    },
    async isSameEntry(other) {
      return other === handle;
    },
  };
  if (!options.withoutValues) {
    handle.values = async function* values() {
      for (const file of files.values()) yield file;
      for (const child of children.values()) yield child;
    };
  }
  return handle;
}
