/**
 * offscreen 文件服务的消息协议：请求/响应形状、目标守卫与薄消息适配器。
 *
 * background 与面板只发 `{ target: 'offscreen', request }`；offscreen 文档只处理
 * target 匹配的消息，忽略其他消息（不抢答），background 也忽略 target='offscreen'。
 */
import {
  FileServiceError,
  type FileEntry,
  type FilePath,
  type FileService,
  type FileServiceErrorCode,
} from './fileService';

export const OFFSCREEN_TARGET = 'offscreen' as const;
export const OFFSCREEN_DOCUMENT_PATH = '/offscreen.html';

/** 所有请求路径都相对笔记目录（绑定目录下的 BiliNote/） */
export type FileServiceRequest =
  | { op: 'readText'; path: FilePath }
  | { op: 'writeText'; path: FilePath; content: string }
  | { op: 'list'; path?: FilePath; depth?: number }
  | { op: 'remove'; path: FilePath; recursive?: boolean };

export interface FileServiceMessage {
  target: typeof OFFSCREEN_TARGET;
  request: FileServiceRequest;
}

export type FileServiceResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: FileServiceErrorCode; message: string } };

/** 仅识别发给 offscreen 文件服务的消息 */
export function isOffscreenMessage(message: unknown): message is FileServiceMessage {
  if (typeof message !== 'object' || message === null) return false;
  if (!('target' in message) || message.target !== OFFSCREEN_TARGET) return false;
  return (
    'request' in message &&
    typeof message.request === 'object' &&
    message.request !== null
  );
}

function invalidRequest(message: string): FileServiceError {
  return new FileServiceError('invalid-request', message);
}

function isFilePath(value: unknown): value is FilePath {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) && value.every((segment) => typeof segment === 'string'))
  );
}

function optionalFilePath(value: unknown): FilePath | undefined {
  if (value === undefined) return undefined;
  if (!isFilePath(value)) throw invalidRequest('文件路径格式非法');
  return value;
}

async function executeRequest(
  service: FileService,
  raw: unknown,
): Promise<unknown> {
  if (typeof raw !== 'object' || raw === null || !('op' in raw)) {
    throw invalidRequest('文件操作请求缺少 op');
  }

  switch (raw.op) {
    case 'readText': {
      if (!('path' in raw) || !isFilePath(raw.path)) {
        throw invalidRequest('readText 缺少合法路径');
      }
      return service.readText(raw.path);
    }
    case 'writeText': {
      if (!('path' in raw) || !isFilePath(raw.path)) {
        throw invalidRequest('writeText 缺少合法路径');
      }
      if (!('content' in raw) || typeof raw.content !== 'string') {
        throw invalidRequest('writeText 缺少正文');
      }
      await service.writeText(raw.path, raw.content);
      return null;
    }
    case 'list': {
      const path = optionalFilePath('path' in raw ? raw.path : undefined);
      let depth: number | undefined;
      if ('depth' in raw && raw.depth !== undefined) {
        if (typeof raw.depth !== 'number') throw invalidRequest('list 的 depth 必须是数字');
        depth = raw.depth;
      }
      return service.listDirectory(path ?? '', depth === undefined ? {} : { depth });
    }
    case 'remove': {
      if (!('path' in raw) || !isFilePath(raw.path)) {
        throw invalidRequest('remove 缺少合法路径');
      }
      const recursive = 'recursive' in raw ? raw.recursive : undefined;
      if (recursive !== undefined && typeof recursive !== 'boolean') {
        throw invalidRequest('remove 的 recursive 必须是布尔值');
      }
      await service.remove(raw.path, { recursive: recursive ?? false });
      return null;
    }
    default:
      throw invalidRequest(`不支持的文件操作：${String(raw.op)}`);
  }
}

function serializeError(error: unknown): { code: FileServiceErrorCode; message: string } {
  if (error instanceof FileServiceError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: 'io',
    message: error instanceof Error && error.message ? error.message : String(error),
  };
}

/**
 * offscreen 消息入口：非 offscreen 消息返回 undefined（忽略），
 * 其余请求始终返回可序列化的响应，错误不抛出。
 */
export async function handleFileServiceMessage(
  service: FileService,
  message: unknown,
): Promise<FileServiceResponse | undefined> {
  if (!isOffscreenMessage(message)) return undefined;
  try {
    const data = await executeRequest(service, message.request);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: serializeError(error) };
  }
}

/** 供 offscreen 文档直接复用的响应数据联合 */
export type FileServiceData = string | FileEntry[] | null;
