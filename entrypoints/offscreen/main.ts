/**
 * offscreen 文档：笔记文件唯一的 writer。
 * 只加载文件服务，不渲染 UI；忽略不是发给 offscreen 的消息。
 */
import { browser } from 'wxt/browser';
import { createFileService } from '../../lib/notes/fileService';
import { createNotesDirectoryProvider } from '../../lib/notes/notesDirectory';
import {
  handleFileServiceMessage,
  isOffscreenMessage,
} from '../../lib/notes/fileProtocol';

const service = createFileService(createNotesDirectoryProvider());

browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // 消息可能同时送达 background / 其他扩展页面：只处理 target='offscreen'
  if (!isOffscreenMessage(message)) return undefined;

  void handleFileServiceMessage(service, message)
    .then((response) => {
      if (response) sendResponse(response);
    })
    .catch(() => {
      // 响应通道可能已关闭；不让异常逃逸到全局
    });

  return true;
});
