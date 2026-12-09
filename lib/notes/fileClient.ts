/**
 * offscreen 文件服务客户端（background 侧）：负责创建/复用 offscreen 文档，
 * 并把文件请求发给 offscreen。面板通过 `requestFileFromPanel` 走 background 转发。
 *
 * offscreen 不可创建时直接抛 FileServiceError（写操作失败，本 ticket 不进入 pending）。
 */
import { browser } from 'wxt/browser';
import type { BgResponse } from '../messages';
import { FileConflictError, FileServiceError } from './fileService';
import {
  OFFSCREEN_DOCUMENT_PATH,
  OFFSCREEN_TARGET,
  type FileServiceErrorPayload,
  type FileServiceRequest,
  type FileServiceResponse,
} from './fileProtocol';

type OffscreenApi = typeof browser.offscreen;

/** 取 wxt/browser 暴露的 offscreen API（不支持时返回 null，便于测试注入 null） */
function getOffscreenApi(): OffscreenApi | null {
  const api = (browser as { offscreen?: OffscreenApi }).offscreen;
  return api && typeof api.createDocument === 'function' ? api : null;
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

/**
 * 创建（或复用）offscreen 文件服务文档；并发调用共享同一个创建过程。
 * `api` 可注入（测试传 fake / null），缺省读 wxt/browser。
 */
export async function ensureOffscreenDocument(
  api: OffscreenApi | null = getOffscreenApi(),
): Promise<void> {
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

export interface SendFileRequestDeps {
  /** 测试注入：确保 offscreen 文档存在 */
  ensure?: () => Promise<void>;
  /** 测试注入：发送一条 runtime 消息 */
  send?: (message: unknown) => Promise<unknown>;
}

/**
 * 把请求发给 offscreen 文件服务并解包响应。仅 background 调用：
 * 由 background 负责创建/复用 offscreen 文档。
 *
 * 只有「没有响应」这种传输层问题才重试；offscreen 已经给出的
 * FileServiceError（not-found / 权限 / 冲突）必须原样上抛，否则错误码会在
 * 重试后被打包成 offscreen-unavailable，调用方无法按 code 分支。
 */
export async function sendFileRequest<T = unknown>(
  request: FileServiceRequest,
  deps: SendFileRequestDeps = {},
): Promise<T> {
  await (deps.ensure ?? (() => ensureOffscreenDocument()))();
  const send =
    deps.send ??
    ((message: unknown) => browser.runtime.sendMessage(message));

  const message = { target: OFFSCREEN_TARGET, request };
  let lastError: unknown;

  for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt += 1) {
    let response: unknown;
    try {
      response = await send(message);
    } catch (error) {
      // runtime.sendMessage 自身失败（offscreen 尚未加载）→ 重试
      lastError = error;
      if (attempt < SEND_ATTEMPTS - 1) await delay(SEND_RETRY_MS);
      continue;
    }
    if (response !== undefined && response !== null) {
      // 文件服务已明确作答：成功/失败都直接返回/上抛，不重试
      return unwrapResponse<T>(response);
    }
    lastError = new Error('文件服务没有响应');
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
