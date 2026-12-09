/**
 * offscreen 文件服务的消息协议：请求/响应形状、目标守卫与薄消息适配器。
 *
 * background 与面板只发 `{ target: 'offscreen', request }`；offscreen 文档只处理
 * target 匹配的消息，忽略其他消息（不抢答），background 也忽略 target='offscreen'。
 */
import type { VisualBlock } from '../summarize/types';
import { isNoteStyle } from '../summarize/style';
import { isReasoningEffort } from '../llm/effort';
import {
  FileConflictError,
  FileServiceError,
  type FilePath,
  type FileService,
  type FileServiceErrorCode,
} from './fileService';
import type { NoteSource, NoteTemplate } from './types';
import { type NoteFrontmatterMeta } from './frontmatter';

export const OFFSCREEN_TARGET = 'offscreen' as const;
export const OFFSCREEN_DOCUMENT_PATH = '/offscreen.html';

/** 所有请求路径都相对笔记目录（绑定目录下的 BiliNote/） */
export type FileServiceRequest =
  | { op: 'readText'; path: FilePath }
  | { op: 'writeText'; path: FilePath; content: string }
  | {
      op: 'saveNoteFile';
      path: FilePath;
      content?: string;
      meta: Partial<NoteFrontmatterMeta>;
      blocks?: VisualBlock[];
      expectedRev?: number;
      expectedContentHash?: string;
      force?: boolean;
    }
  | { op: 'list'; path?: FilePath; depth?: number }
  | { op: 'remove'; path: FilePath; recursive?: boolean }
  | {
      op: 'trashNote';
      path: FilePath;
      blocksPath?: FilePath;
      historyPath?: FilePath;
      noteKey: string;
      deletedAt: number;
    }
  | { op: 'listTrash' }
  | { op: 'restoreTrash'; entryName: string }
  | { op: 'purgeTrash'; entryName: string }
  | { op: 'cleanupTrash'; before: number }
  | { op: 'changeBindingDirectory' };

export interface FileServiceMessage {
  target: typeof OFFSCREEN_TARGET;
  request: FileServiceRequest;
}

/** 冲突响应可额外携带磁盘最新正文与版本，供面板展示「重新加载 / 覆盖」 */
export interface FileServiceErrorPayload {
  code: FileServiceErrorCode;
  message: string;
  latest?: string;
  rev?: number;
  contentHash?: string;
}

export type FileServiceResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: FileServiceErrorPayload };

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

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TEMPLATE_KEYS: Record<NoteTemplate, true> = { study: true, work: true, blank: true };
const SOURCE_KEYS: Record<NoteSource, true> = { ai: true, manual: true, mixed: true };

function readBlocks(value: unknown): VisualBlock[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((block) => isObject(block))) {
    throw invalidRequest('blocks 必须是可视化块数组');
  }
  return value as VisualBlock[];
}

/** 只接受已知的标量键；类型不符直接拒绝，未知键忽略 */
function readMetaPatch(value: unknown): Partial<NoteFrontmatterMeta> {
  if (!isObject(value)) throw invalidRequest('saveNoteFile 缺少 meta 对象');
  // IPC 边界：已确认是对象，下面逐字段用 typeof 校验后才取值
  const record = value as Record<string, unknown>;
  const patch: Partial<NoteFrontmatterMeta> = {};

  const takeString = (
    key: 'noteKey' | 'bvid' | 'modelId' | 'title' | 'partTitle' | 'owner' | 'cover',
  ) => {
    if (!(key in record)) return;
    const item = record[key];
    if (typeof item !== 'string') throw invalidRequest(`meta.${key} 必须是字符串`);
    patch[key] = item;
  };
  takeString('noteKey');
  takeString('bvid');
  takeString('modelId');
  takeString('title');
  takeString('partTitle');
  takeString('owner');
  takeString('cover');

  if ('cid' in record) {
    if (typeof record.cid !== 'number' || !Number.isFinite(record.cid)) {
      throw invalidRequest('meta.cid 必须是数字');
    }
    patch.cid = record.cid;
  }
  if ('duration' in record) {
    if (typeof record.duration !== 'number' || !Number.isFinite(record.duration)) {
      throw invalidRequest('meta.duration 必须是数字');
    }
    patch.duration = record.duration;
  }
  for (const key of ['createdAt', 'updatedAt', 'rev'] as const) {
    if (!(key in record)) continue;
    const item = record[key];
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      throw invalidRequest(`meta.${key} 必须是数字`);
    }
    patch[key] = item;
  }
  if ('reasoningEffort' in record) {
    const item = record.reasoningEffort;
    if (typeof item !== 'string' || !isReasoningEffort(item)) {
      throw invalidRequest('meta.reasoningEffort 不是合法思考程度');
    }
    patch.reasoningEffort = item;
  }
  if ('style' in record) {
    if (typeof record.style !== 'string' || !isNoteStyle(record.style)) {
      throw invalidRequest('meta.style 不是合法笔记风格');
    }
    patch.style = record.style;
  }
  if ('template' in record) {
    if (
      typeof record.template !== 'string' ||
      !(record.template in TEMPLATE_KEYS)
    ) {
      throw invalidRequest('meta.template 不是合法模板');
    }
    patch.template = record.template as NoteTemplate;
  }
  if ('source' in record) {
    if (typeof record.source !== 'string' || !(record.source in SOURCE_KEYS)) {
      throw invalidRequest('meta.source 不是合法来源');
    }
    patch.source = record.source as NoteSource;
  }
  if ('contentHash' in record) {
    if (typeof record.contentHash !== 'string') {
      throw invalidRequest('meta.contentHash 必须是字符串');
    }
    patch.contentHash = record.contentHash;
  }
  return patch;
}

function readSaveInput(raw: object): {
  content?: string;
  meta: Partial<NoteFrontmatterMeta>;
  blocks?: VisualBlock[];
  expectedRev?: number;
  expectedContentHash?: string;
  force?: boolean;
} {
  if (!('meta' in raw)) throw invalidRequest('saveNoteFile 缺少 meta');
  const meta = readMetaPatch(raw.meta);

  let content: string | undefined;
  if ('content' in raw && raw.content !== undefined) {
    if (typeof raw.content !== 'string') throw invalidRequest('saveNoteFile 的 content 必须是字符串');
    content = raw.content;
  }
  const blocks = 'blocks' in raw ? readBlocks(raw.blocks) : undefined;

  let expectedRev: number | undefined;
  if ('expectedRev' in raw && raw.expectedRev !== undefined) {
    if (typeof raw.expectedRev !== 'number' || !Number.isInteger(raw.expectedRev)) {
      throw invalidRequest('expectedRev 必须是整数');
    }
    expectedRev = raw.expectedRev;
  }
  let expectedContentHash: string | undefined;
  if ('expectedContentHash' in raw && raw.expectedContentHash !== undefined) {
    if (typeof raw.expectedContentHash !== 'string') {
      throw invalidRequest('expectedContentHash 必须是字符串');
    }
    expectedContentHash = raw.expectedContentHash;
  }
  let force: boolean | undefined;
  if ('force' in raw && raw.force !== undefined) {
    if (typeof raw.force !== 'boolean') throw invalidRequest('force 必须是布尔值');
    force = raw.force;
  }

  return {
    ...(content !== undefined ? { content } : {}),
    meta,
    ...(blocks !== undefined ? { blocks } : {}),
    ...(expectedRev !== undefined ? { expectedRev } : {}),
    ...(expectedContentHash !== undefined ? { expectedContentHash } : {}),
    ...(force !== undefined ? { force } : {}),
  };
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
    case 'saveNoteFile': {
      if (!('path' in raw) || !isFilePath(raw.path)) {
        throw invalidRequest('saveNoteFile 缺少合法路径');
      }
      return service.saveNoteFile(raw.path, readSaveInput(raw));
    }
    case 'list': {
      const path = optionalFilePath('path' in raw ? raw.path : undefined);
      let depth: number | undefined;
      if ('depth' in raw && raw.depth !== undefined) {
        // 跨 runtime 消息会经过 JSON 序列化：Infinity/NaN 往返后变成 null，
        // 即使不经过序列化也必须拒绝，避免非法深度流到文件服务。
        if (
          typeof raw.depth !== 'number' ||
          !Number.isInteger(raw.depth) ||
          raw.depth < 0
        ) {
          throw invalidRequest('list 的 depth 必须是非负整数');
        }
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
    case 'trashNote': {
      if (!('path' in raw) || !isFilePath(raw.path)) {
        throw invalidRequest('trashNote 缺少合法路径');
      }
      if (!('noteKey' in raw) || typeof raw.noteKey !== 'string' || raw.noteKey === '') {
        throw invalidRequest('trashNote 缺少 noteKey');
      }
      if (
        !('deletedAt' in raw) ||
        typeof raw.deletedAt !== 'number' ||
        !Number.isFinite(raw.deletedAt)
      ) {
        throw invalidRequest('trashNote 的 deletedAt 必须是数字');
      }
      const blocksPath = optionalFilePath('blocksPath' in raw ? raw.blocksPath : undefined);
      const historyPath = optionalFilePath('historyPath' in raw ? raw.historyPath : undefined);
      return service.trashNote({
        path: raw.path,
        ...(blocksPath !== undefined ? { blocksPath } : {}),
        ...(historyPath !== undefined ? { historyPath } : {}),
        noteKey: raw.noteKey,
        deletedAt: raw.deletedAt,
      });
    }
    case 'listTrash':
      return service.listTrash();
    case 'restoreTrash': {
      if (!('entryName' in raw) || typeof raw.entryName !== 'string') {
        throw invalidRequest('restoreTrash 缺少 entryName');
      }
      return service.restoreTrashEntry(raw.entryName);
    }
    case 'purgeTrash': {
      if (!('entryName' in raw) || typeof raw.entryName !== 'string') {
        throw invalidRequest('purgeTrash 缺少 entryName');
      }
      await service.purgeTrashEntry(raw.entryName);
      return null;
    }
    case 'cleanupTrash': {
      if (!('before' in raw) || typeof raw.before !== 'number' || !Number.isFinite(raw.before)) {
        throw invalidRequest('cleanupTrash 的 before 必须是数字');
      }
      return service.cleanupTrash({ before: raw.before });
    }
    case 'changeBindingDirectory':
      return service.changeBindingDirectory();
    default:
      throw invalidRequest(`不支持的文件操作：${String(raw.op)}`);
  }
}

/** 把文件服务异常转成可跨 runtime 消息传输的响应错误（含冲突最新正文） */
export function fileServiceErrorPayload(error: unknown): FileServiceErrorPayload {
  if (error instanceof FileConflictError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.latest !== undefined ? { latest: error.latest } : {}),
      ...(error.latestRev !== undefined ? { rev: error.latestRev } : {}),
      ...(error.latestContentHash !== undefined
        ? { contentHash: error.latestContentHash }
        : {}),
    };
  }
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
    return { ok: false, error: fileServiceErrorPayload(error) };
  }
}
