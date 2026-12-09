/** UI ↔ Background 消息协议 */
import type { AnalysisResult, ProgressEvent } from './summarize/types';
import type { NoteStyle } from './summarize/style';
import type { SubtitleSource } from './storage/db';
import type {
  ChatSession,
  ChatSnapshot,
  ChatTopic,
  ChatTurn,
  Completeness,
  ToolMode,
} from './chat/types';
import type { ConnectorProfile } from './connectors/types';
import type { SttProvider } from './transcribe/stt';
import type { ReasoningEffort } from './llm/client';
import type { FileServiceErrorPayload, FileServiceRequest } from './notes/fileProtocol';

export interface PageInfo {
  cid: number;
  page: number;
  part: string;
  duration: number;
}

/** getVideoContext 的返回：content script 上报 + view 接口合并 */
export interface VideoContextInfo {
  bvid: string;
  aid: number;
  /** 当前分 P 序号（1 起） */
  p: number;
  title: string;
  owner: string;
  /** 视频封面 URL（view 接口 pic 字段，侧边栏 hero 卡缩略图用） */
  cover?: string;
  /** 当前分 P 的 cid 与时长 */
  cid: number;
  duration: number;
  pages: PageInfo[];
}

export type BgRequest =
  | { type: 'getVideoContext' }
  | { type: 'seek'; seconds: number; p?: number }
  | { type: 'getPlaybackTime' }
  | { type: 'fetchModels'; baseURL: string; apiKey: string }
  | { type: 'testConnection'; baseURL: string; apiKey: string; model: string }
  | { type: 'sttTest'; provider?: SttProvider; baseURL: string; apiKey: string; model: string }
  | {
      type: 'reportVideoContext';
      context: { bvid: string; p: number; title: string; url: string };
    }
  | { type: 'notionValidateToken'; token: string }
  | { type: 'notionSearchPages'; query: string }
  | { type: 'notionSyncNote'; noteKey: string; force?: boolean }
  | { type: 'notionSyncStatus'; noteKey: string }
  | { type: 'connectorTest'; profile: ConnectorProfile }
  | { type: 'imaListKnowledgeBases'; clientId: string; apiKey: string }
  | { type: 'yuqueListKnowledgeBases'; token: string; host: string }
  | { type: 'connectorList' }
  | { type: 'connectorSyncStatus'; noteKey: string }
  | { type: 'noteSaved'; noteKey: string }
  /** 目录恢复授权后手动触发 pending 队列补写（设置页重新授权/绑定成功后发） */
  | { type: 'flushPendingNoteWrites' }
  /** 绑定目录变化广播：面板与设置页的权限/目录状态即时同步 */
  | { type: 'bindingChanged' }
  /** 面板发起的文件服务请求：由 background 确保 offscreen 存在并转发 */
  | { type: 'fileRequest'; request: FileServiceRequest }
  | { type: 'chatGetState'; bvid: string; cid: number }
  /** 把话题锚点立即改为当前播放进度（不再等下一次提问） */
  | { type: 'chatUpdateTopicAnchor'; topicId: string }
  | { type: 'chatUndo'; turnId: string }
  | { type: 'chatSkip'; turnId: string }
  | { type: 'chatRerecord'; turnId: string }
  | { type: 'chatSetAutoRecord'; bvid: string; cid: number; value: boolean }
  /** 该视频（分P+风格）是否有后台分析任务在跑；面板重开时用于恢复进度视图 */
  | { type: 'getAnalysisJob'; bvid: string; p: number; style?: NoteStyle };

/** Background → Side Panel 广播（无 sendResponse） */
export type BgBroadcast =
  | { type: 'noteChanged'; noteKey: string }
  /** pending 队列里无法补写的轮次已丢弃（聊天轮次被删除），面板据此提示 */
  | { type: 'notePendingDiscarded'; count: number; message: string };

export type BgResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; fileError?: FileServiceErrorPayload };

/** Side Panel → Background 分析端口消息 */
export type AnalyzePortMsg =
  | {
      type: 'analyze';
      bvid: string;
      p: number;
      force?: boolean;
      /** 无字幕时走语音转写（STT）路径而非报 no-subtitle */
      transcribe?: boolean;
      /** 笔记风格（缺省 standard） */
      style?: NoteStyle;
      /** 思考程度覆盖；缺省 = 用模型 Profile 配置 */
      reasoningEffort?: ReasoningEffort;
    }
  | { type: 'cancel' }
  /** 接管一个后台仍在跑的任务（面板重开 / 切回该视频）：不重启，只补发当前进度并继续转发 */
  | { type: 'attach'; bvid: string; p: number; style?: NoteStyle };

/**
 * 分析事件绑定的视频身份（C1）：终态事件全部携带，
 * UI 丢弃与当前页不匹配的事件，防止串视频 / 误存到别的课程。
 * cid=0 表示视频信息尚未解析出来（仅在极早期错误时出现）。
 */
export interface AnalyzeEventScope {
  bvid: string;
  cid: number;
  p: number;
}

/** 语音转写阶段（无字幕视频的 STT 路径） */
export type TranscribeStage = 'download' | 'stt' | 'saving';

/** Background → Side Panel 分析端口事件（全部携带视频身份，进度事件也不例外） */
export type AnalyzePortEvent =
  | (Exclude<ProgressEvent, { type: 'done' } | { type: 'error' }> & AnalyzeEventScope)
  | ({
      type: 'transcribe-stage';
      stage: TranscribeStage;
      /** 仅 download 阶段携带（0–100）；其余阶段为不定进度 */
      percent?: number;
    } & AnalyzeEventScope)
  | ({
      type: 'done';
      result: AnalysisResult;
      subtitleSource?: SubtitleSource;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
    } & AnalyzeEventScope)
  | ({ type: 'error'; message: string } & AnalyzeEventScope)
  | ({ type: 'no-subtitle' } & AnalyzeEventScope)
  | ({
      type: 'done-cached';
      result: AnalysisResult;
      subtitleSource?: SubtitleSource;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
    } & AnalyzeEventScope)
  /**
   * attach 没命中：任务已在「面板探测到有 job」与「发出 attach」之间结束
   * （完成 / 出错 / 被取消），后台无 job 可接管。面板据此回落到缓存或 ready。
   */
  | ({ type: 'attach-miss' } & AnalyzeEventScope)
  /** 并发已满：任务排队中（position 从 1 起） */
  | ({ type: 'queued'; position: number } & AnalyzeEventScope);

export const ANALYZE_PORT = 'bilinote-analyze';

// ---------- AI Chat（在线答疑），讨论稿 §7.2 ----------

export const CHAT_PORT = 'bilinote-chat';

/** Side Panel → Background Chat 端口消息 */
export type ChatPortMsg =
  | {
      type: 'ask';
      /** 连续追问的话题；缺省 = 新话题 */
      topicId?: string;
      question: string;
      /** UI 每次发送生成；重连去重依据 */
      clientRequestId: string;
      toolMode: ToolMode;
      /** true = 把当前话题锚点重置为当前播放进度 */
      /** 当前选中的笔记风格：有该风格结果时优先作为上下文 */
      style?: NoteStyle;
    }
  | { type: 'cancel' };

/** Background → Side Panel Chat 端口事件（顺序契约 C2：context-ready 最先，answer-done 永远最后） */
export type ChatPortEvent =
  | {
      type: 'context-ready';
      snapshot: ChatSnapshot;
      completeness: Completeness;
      /** 本轮实际采用的话题（传入的 stale/跨课程 topicId 会被忽略并新建，UI 以此为准） */
      topicId: string;
      /**
       * 笔记摘录读取结果（T9）：读文件失败时 excerptIncluded=false + reason，
       * UI 明确提示上下文不完整；不做 Dexie 正文兜底。隐私开关关闭时缺省。
       */
      noteContext?: { noteKey: string; excerptIncluded: boolean; reason?: string };
    }
  | { type: 'tool-start'; kind: 'web_search'; provider: string }
  | { type: 'tool-done'; kind: 'web_search' }
  | { type: 'tool-failed'; kind: 'web_search'; message: string }
  | { type: 'answer-delta'; seq: number; delta: string }
  | { type: 'answer-done'; turnId: string; status: 'done' | 'cancelled' }
  | {
      type: 'note-written';
      /** 文件化后的笔记身份（打开笔记页用） */
      noteKey: string;
      noteTitle: string;
      chatEntryId: string;
    }
  /** 目录/权限不可用：回答已保留，问答块进入 pending 队列等恢复后补写 */
  | {
      type: 'note-write-pending';
      turnId: string;
      noteKey: string;
      pendingCount: number;
    }
  | { type: 'note-write-failed'; turnId: string; message: string }
  | { type: 'error'; message: string };

/** chatGetState 响应：重开面板时完整恢复会话（幂等，讨论稿 §9.8） */
export interface ChatStatePayload {
  session: ChatSession | null;
  topics: ChatTopic[];
  /** topicId → 该话题全部轮次（按时间升序） */
  turnsByTopic: Record<string, ChatTurn[]>;
  /** 当前 cid 的上下文完整度（完整分析 / 局部字幕 / 无字幕） */
  completeness: Completeness;
  /** noteKey → 待补写数量（笔记页/聊天页显示「未落盘，待写入 N 条」） */
  pendingNoteWriteCounts: Record<string, number>;
}
