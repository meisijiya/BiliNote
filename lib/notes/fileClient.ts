/**
 * offscreen 文件服务客户端（background 侧）：负责创建/复用 offscreen 文档，
 * 并把文件请求发给 offscreen。面板通过 `requestFileFromPanel` 走 background 转发。
 *
 * offscreen 不可创建时直接抛 FileServiceError（写操作失败，本 ticket 不进入 pending）。
 */
import { browser } from 'wxt/browser';
import type { BgResponse } from '../messages';
import {
  FileConflictError,
  FileServiceError,
  type FileServiceErrorCode,
} from './fileService';
import {
  OFFSCREEN_DOCUMENT_PATH,
  OFFSCREEN_TARGET,
  type FileServiceErrorPayload,
  type FileServiceRequest,
  type FileServiceResponse,
} from './fileProtocol';

interface OffscreenApi {
  hasDocument?(): Promise<boolean>;
  createDocument(params: {
    url: string;
    reasons: string[];
    justification: string;
  }): Promise<void>;
}

interface ChromeLike {
  offscreen?: OffscreenApi;
}

function getOffscreenApi(): OffscreenApi | null {
  const chromeLike = (globalThis as { chrome?: ChromeLike }).chrome;
  return chromeLike?.offscreen ?? null;
}

async function offscreenExists(api: OffscreenApi): Promise<boolean> {
  if (typeof api.hasDocument !== 'function') return false;
  try {
    return await api.hasDocument();
  } catch {
    return false;
  }
}

let creating: Promise<void> | null = null;

/** 创建（或复用）offscreen 文件服务文档；并发调用共享同一个创建过程 */
export async function ensureOffscreenDocument(): Promise<void> {
  const api = getOffscreenApi();
  if (!api || typeof api.createDocument !== 'function') {
    throw new FileServiceError(
      'offscreen-unavailable',
      '当前浏览器不支持 offscreen 文件服务，无法写入笔记文件',
    );
  }
  if (await offscreenExists(api)) return;

  if (!creating) {
    creating = (async () => {
      try {
        await api.createDocument({
          url: browser.runtime.getURL(OFFSCREEN_DOCUMENT_PATH),
          reasons: ['BLOBS'],
          justification: '在 offscreen 文档中串行读写用户已授权的本地笔记目录',
        });
      } catch (error) {
        // 竞态：其他上下文已经创建了文档
        if (await offscreenExists(api)) return;
        throw new FileServiceError(
          'offscreen-unavailable',
          `无法启动文件服务，写入失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })().finally(() => {
      creating = null;
    });
  }
  await creating;
}

function isFileServiceResponse(value: unknown): value is FileServiceResponse {
  if (typeof value !== 'object' || value === null) return false;
  if (!('ok' in value) || typeof value.ok !== 'boolean') return false;
  return value.ok ? 'data' in value : 'error' in value;
}

/** 把 offscreen 错误响应还原成带细节的错误（冲突保留磁盘最新正文） */
function throwResponseError(error: FileServiceErrorPayload): never {
  if (error.code === 'conflict') {
    throw new FileConflictError(error.message, {
      ...(error.latest !== undefined ? { latest: error.latest } : {}),
      ...(error.rev !== undefined ? { rev: error.rev } : {}),
      ...(error.contentHash !== undefined ? { contentHash: error.contentHash } : {}),
    });
  }
  throw new FileServiceError(error.code, error.message);
}

function unwrapResponse<T>(response: unknown): T {
  if (!isFileServiceResponse(response)) {
    throw new FileServiceError(
      'offscreen-unavailable',
      '文件服务返回了无法识别的响应，操作已失败',
    );
  }
  if (!response.ok) throwResponseError(response.error);
  return response.data as T;
}

const SEND_ATTEMPTS = 10;
const SEND_RETRY_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 把请求发给 offscreen 文件服务并解包响应。仅 background 调用：
 * 由 background 负责创建/复用 offscreen 文档。
 */
export async function sendFileRequest<T = unknown>(
  request: FileServiceRequest,
): Promise<T> {
  await ensureOffscreenDocument();

  const message = { target: OFFSCREEN_TARGET, request };
  let lastError: unknown;

  for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
    try {
      const response: unknown = await browser.runtime.sendMessage(message);
      if (response !== undefined && response !== null) {
        return unwrapResponse<T>(response);
      }
      lastError = new Error('文件服务没有响应');
    } catch (error) {
      lastError = error;
    }
    if (attempt < SEND_ATTEMPTS - 1) await delay(SEND_RETRY_MS);
  }

  throw new FileServiceError(
    'offscreen-unavailable',
    `文件服务不可用，操作已失败：${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

function isBgResponse(value: unknown): value is BgResponse<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  if (!('ok' in value) || typeof value.ok !== 'boolean') return false;
  return value.ok ? 'data' in value : 'error' in value;
}

/**
 * 面板侧入口：文件服务归 background 所有，面板只发 `fileRequest` 请求，
 * 由 background 确保 offscreen 存在并转发。
 */
export async function requestFileFromPanel<T = unknown>(
  request: FileServiceRequest,
): Promise<T> {
  const response: unknown = await browser.runtime.sendMessage({
    type: 'fileRequest',
    request,
  });
  if (!isBgResponse(response)) {
    throw new FileServiceError(
      'offscreen-unavailable',
      '后台没有响应文件请求，操作已失败',
    );
  }
  if (!response.ok) {
    if (response.fileError) throwResponseError(response.fileError);
    throw new FileServiceError('io', response.error);
  }
  return response.data as T;
}
