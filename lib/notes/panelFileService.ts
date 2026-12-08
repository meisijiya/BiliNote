/**
 * 面板侧 FileService 适配器：面板不直接碰 FSA，所有文件请求经 background 转给
 * offscreen 单写队列（`requestFileFromPanel`）。写仍只有 offscreen 一个 writer。
 */
import { requestFileFromPanel } from './fileClient';
import { createFileServiceClient } from './fileServiceClient';
import type { FileService } from './fileService';

export function createPanelFileService(): FileService {
  return createFileServiceClient(requestFileFromPanel);
}
