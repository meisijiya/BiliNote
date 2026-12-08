/**
 * background 侧 FileService：所有文件请求经 fileClient 转给 offscreen 单写队列。
 * 与面板侧共用同一份协议翻译，只是发送通道不同（background 直发 offscreen）。
 */
import { sendFileRequest } from './fileClient';
import {
  createFileServiceClient,
  type SendFileRequest,
} from './fileServiceClient';
import type { FileService } from './fileService';

export function createBackgroundFileService(
  send: SendFileRequest = sendFileRequest,
): FileService {
  return createFileServiceClient(send);
}
