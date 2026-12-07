/**
 * 语音转写客户端：
 * - openai：OpenAI 兼容 POST {baseURL}/audio/transcriptions（Groq / OpenAI / 硅基流动等）
 * - aliyun：阿里云百炼 DashScope 同步接口（qwen-audio-3.1-asr-flash 等）
 * 纯 TS（fetch 可注入），无浏览器依赖，可单测。
 * Phase 1：仅单文件；更长的音频分段转写留待后续阶段（在此拒绝，信息明确）。
 */
import type { Cue } from '../bilibili/types';

const MB = 1024 * 1024;

/** OpenAI 兼容转写端点普遍的单文件上限（whisper 系） */
export const MAX_STT_FILE_BYTES = 25 * MB;

export type SttProvider = 'openai' | 'aliyun';

export interface SttProviderSpec {
  label: string;
  /** 新建配置时的默认值 */
  baseURL: string;
  model: string;
  note: string;
}

export const STT_PROVIDERS: Record<SttProvider, SttProviderSpec> = {
  openai: {
    label: 'OpenAI 兼容',
    baseURL: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3',
    note: 'POST /audio/transcriptions，兼容 Groq、OpenAI、硅基流动等；单文件 ≤25MB',
  },
  aliyun: {
    label: '阿里云百炼',
    baseURL: 'https://dashscope.aliyuncs.com/api/v1',
    model: 'qwen-audio-3.1-asr-flash',
    note: 'DashScope 同步接口，Base64 上传；单次 ≤5 分钟，qwen3-asr-flash 另限 10MB',
  },
};

export interface SttLimit {
  maxBytes: number;
  /** 单次请求的音频时长上限（秒）；缺省表示端点不限制或由服务端判断 */
  maxDurationSec?: number;
}

/** 按厂商与模型返回单次转写上限（用于下载前估算与请求前兜底校验） */
export function sttLimit(provider: SttProvider = 'openai', model = ''): SttLimit {
  if (provider === 'aliyun') {
    return {
      // qwen3-asr-flash 官方上限 10MB；qwen-audio-3.1 支持更大文件，但扩展侧仍按 25MB 控制下载体积
      maxBytes: /^qwen3-asr/i.test(model) ? 10 * MB : MAX_STT_FILE_BYTES,
      maxDurationSec: 300,
    };
  }
  return { maxBytes: MAX_STT_FILE_BYTES };
}

export type SttErrorKind =
  | 'file_too_large'
  | 'audio_too_long'
  | 'auth'
  | 'quota'
  | 'timeout'
  | 'network'
  | 'bad_response'
  | 'aborted';

export class SttError extends Error {
  constructor(
    readonly kind: SttErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SttError';
  }

  /** 面向用户的可操作提示（中文） */
  get userMessage(): string {
    switch (this.kind) {
      case 'file_too_large':
        return `音频文件过大（${this.message}），超过当前转写服务的单文件上限；请选择较短视频或更换转写服务`;
      case 'audio_too_long':
        return `音频时长 ${this.message}，超过当前转写服务的单次上限；请选择较短视频或更换支持长音频的转写服务`;
      case 'auth':
        return '转写服务 API Key 无效或已过期（401），请检查设置页中的语音转写配置';
      case 'quota':
        return '转写服务额度不足或触发限流（429），请稍后重试或检查账户额度';
      case 'timeout':
        return '转写请求超时，请检查网络或稍后重试';
      case 'aborted':
        return '已取消';
      case 'network':
        return `无法连接转写服务：${this.message}，请检查 baseURL 与网络连接`;
      default:
        return `转写服务响应异常：${this.message}`;
    }
  }
}

export interface TranscribeParams {
  /** 缺省按 OpenAI 兼容处理（兼容旧配置） */
  provider?: SttProvider;
  baseURL: string;
  apiKey: string;
  model: string;
  bytes: ArrayBuffer;
  /** 上传文件名（端点常按扩展名推断格式，需与 mimeType 匹配） */
  filename: string;
  mimeType: string;
  /** 已知音频时长（秒）；用于厂商级时长上限的前置校验 */
  durationSec?: number;
  /** 测试注入用 */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface TranscribeResult {
  cues: Cue[];
  /** 端点返回的整段文本；调用方在 cues 为空时自行降级 */
  text: string;
}

/** STT 配置完整性校验（三项都非空才可用） */
export function isSttConfig(baseURL?: string, apiKey?: string, model?: string): boolean {
  return Boolean(baseURL?.trim() && apiKey?.trim() && model?.trim());
}

function normalizeBase(baseURL: string): string {
  return baseURL.replace(/\/+$/, '');
}

async function readErrorBody(resp: Response): Promise<string> {
  try {
    return await resp.text();
  } catch {
    return '';
  }
}

/** 统一网络错误与 HTTP 状态映射；返回可解析的成功响应 */
async function request(f: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  let resp: Response;
  try {
    resp = await f(url, init);
  } catch (e) {
    const err = e as Error;
    if (err.name === 'AbortError') throw new SttError('aborted', err.message);
    throw new SttError('network', err.message);
  }
  if (!resp.ok) {
    const short = (await readErrorBody(resp)).slice(0, 300);
    if (resp.status === 401 || resp.status === 403) throw new SttError('auth', short, resp.status);
    if (resp.status === 429) throw new SttError('quota', short, resp.status);
    if (resp.status === 408 || resp.status === 504) {
      throw new SttError('timeout', short, resp.status);
    }
    if (resp.status === 413) throw new SttError('file_too_large', '服务端拒绝（413）', resp.status);
    throw new SttError('bad_response', `HTTP ${resp.status}: ${short}`, resp.status);
  }
  return resp;
}

function assertWithinLimit(params: TranscribeParams): void {
  const limit = sttLimit(params.provider, params.model);
  if (params.bytes.byteLength > limit.maxBytes) {
    throw new SttError(
      'file_too_large',
      `约 ${(params.bytes.byteLength / MB).toFixed(1)}MB（上限 ${Math.round(limit.maxBytes / MB)}MB）`,
    );
  }
  if (limit.maxDurationSec && params.durationSec && params.durationSec > limit.maxDurationSec) {
    throw new SttError(
      'audio_too_long',
      `约 ${Math.ceil(params.durationSec / 60)} 分钟（上限 ${Math.ceil(limit.maxDurationSec / 60)} 分钟）`,
    );
  }
}

/**
 * 按配置的厂商转写音频。
 * OpenAI 兼容：multipart 上传并解析 verbose_json；阿里云百炼：JSON Base64 上传并解析 DashScope 输出。
 */
export async function transcribeAudio(params: TranscribeParams): Promise<TranscribeResult> {
  assertWithinLimit(params);
  if (params.provider === 'aliyun') return transcribeAliyun(params);
  return transcribeOpenAI(params);
}

interface VerboseJsonSegment {
  start?: number | string;
  end?: number | string;
  text?: string;
}

interface VerboseJson {
  text?: string;
  duration?: number;
  segments?: VerboseJsonSegment[];
}

async function transcribeOpenAI(params: TranscribeParams): Promise<TranscribeResult> {
  const f = params.fetchImpl ?? globalThis.fetch;
  const form = new FormData();
  form.append('file', new Blob([params.bytes], { type: params.mimeType }), params.filename);
  form.append('model', params.model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');

  const resp = await request(f, `${normalizeBase(params.baseURL)}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${params.apiKey}` },
    body: form,
    signal: params.signal,
  });

  let json: VerboseJson;
  try {
    json = (await resp.json()) as VerboseJson;
  } catch {
    throw new SttError('bad_response', '响应不是合法 JSON');
  }
  const cues: Cue[] = (json.segments ?? [])
    .map((s) => ({
      start: Number(s.start),
      end: Number(s.end),
      text: String(s.text ?? '').trim(),
    }))
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.text.length > 0);
  return { cues, text: String(json.text ?? '').trim() };
}

interface AliyunSentence {
  sentence_id?: number;
  begin_time?: number | string;
  end_time?: number | string | null;
  text?: string;
  sentence_end?: boolean;
}

interface AliyunContentPart {
  text?: string;
}

interface AliyunChoiceMessage {
  content?: string | AliyunContentPart[];
}

interface AliyunChoice {
  message?: AliyunChoiceMessage;
  delta?: AliyunChoiceMessage;
  finish_reason?: string | null;
}

interface AliyunOutput {
  text?: string;
  sentence?: AliyunSentence;
  sentences?: AliyunSentence[];
  /** qwen3-asr-flash：非流式 message.content[]，流式 delta.content */
  choices?: AliyunChoice[];
}

interface AliyunResponse {
  output?: AliyunOutput;
  code?: string;
  message?: string;
}

/** DashScope 端点接受两种 baseURL：https://dashscope.aliyuncs.com 或 .../api/v1 */
function aliyunEndpoint(baseURL: string): string {
  const base = normalizeBase(baseURL);
  const api = /\/api\/v1$/.test(base) ? base : `${base}/api/v1`;
  return `${api}/services/aigc/multimodal-generation/generation`;
}

/** 从 mimeType/filename 推断 DashScope parameters.format */
function audioFormat(mimeType: string, filename: string): string {
  const mime = mimeType.toLowerCase();
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (ext) {
    if (['mp3', 'wav', 'flac', 'ogg', 'opus', 'webm', 'aac', 'mp4', 'm4a'].includes(ext)) {
      return ext;
    }
  }
  if (mime.includes('mpeg')) return 'mp3';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('opus')) return 'opus';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('aac')) return 'aac';
  if (mime.includes('mp4')) return 'mp4';
  return 'm4a';
}

/** ArrayBuffer → Base64（分块避免超长参数列表） */
function toBase64(bytes: ArrayBuffer): string {
  const u8 = new Uint8Array(bytes);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < u8.length; i += chunk) {
    binary += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function parseSse(raw: string): AliyunResponse[] {
  const events: AliyunResponse[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      events.push(JSON.parse(payload) as AliyunResponse);
    } catch {
      // 忽略注释/心跳等非 JSON 事件
    }
  }
  return events;
}

function sentencesToCues(sentences: AliyunSentence[]): Cue[] {
  return sentences
    .map((s) => ({
      start: Number(s.begin_time) / 1000,
      end: Number(s.end_time) / 1000,
      text: String(s.text ?? '').trim(),
    }))
    .filter(
      (c) =>
        Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.length > 0,
    )
    .sort((a, b) => a.start - b.start);
}

function choiceTextOf(content: string | AliyunContentPart[] | undefined): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function collectAliyun(events: AliyunResponse[]): TranscribeResult {
  let text = '';
  let messageText = '';
  let deltaText = '';
  const byId = new Map<string, AliyunSentence>();
  for (const event of events) {
    if (event.code) {
      throw new SttError('bad_response', `${event.code}: ${event.message ?? ''}`);
    }
    const output = event.output;
    if (!output) continue;
    if (typeof output.text === 'string') text = output.text;
    for (const s of output.sentences ?? []) {
      byId.set(String(s.sentence_id ?? byId.size), s);
    }
    if (output.sentence) {
      byId.set(String(output.sentence.sentence_id ?? 'last'), output.sentence);
    }
    for (const choice of output.choices ?? []) {
      // 实测 qwen3-asr-flash 原生 SSE：每帧 message.content 是累计全文，finish_reason 最终为 stop；
      // 同时兼容增量帧与 delta.content 形态。新帧是累计/完整文本时替换，否则追加。
      const message = choiceTextOf(choice.message?.content);
      if (message) {
        if (message.startsWith(messageText)) messageText = message;
        else if (!messageText.startsWith(message)) messageText += message;
      }
      const delta = choiceTextOf(choice.delta?.content);
      if (delta) {
        if (delta.startsWith(deltaText)) deltaText = delta;
        else if (!deltaText.startsWith(delta)) deltaText += delta;
      }
    }
  }
  const cues = sentencesToCues(
    [...byId.values()].filter(
      (s) =>
        s.sentence_end !== false &&
        Number.isFinite(Number(s.begin_time)) &&
        Number.isFinite(Number(s.end_time)),
    ),
  );
  const choiceText = (messageText || deltaText).trim();
  return { cues, text: text.trim() || cues.map((c) => c.text).join('') || choiceText };
}

async function transcribeAliyun(params: TranscribeParams): Promise<TranscribeResult> {
  const f = params.fetchImpl ?? globalThis.fetch;
  const dataUri = `data:${params.mimeType};base64,${toBase64(params.bytes)}`;
  // qwen3-asr-flash 的 DashScope 同步协议与 qwen-audio-3.x 不同：
  // input.messages[].content[] 用 audio 字段，参数走 asr_options（没有 format）。
  const body = /^qwen3-asr/i.test(params.model)
    ? {
        model: params.model,
        input: {
          messages: [{ role: 'user', content: [{ audio: dataUri }] }],
        },
        parameters: { asr_options: { enable_itn: false } },
      }
    : {
        model: params.model,
        input: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_audio',
                  input_audio: { data: dataUri },
                },
              ],
            },
          ],
        },
        parameters: { format: audioFormat(params.mimeType, params.filename) },
      };

  const resp = await request(f, aliyunEndpoint(params.baseURL), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
      // 非流式时只有最后一句话的时间戳；SSE 才能拿到全部句子（不依赖说话人分离）
      'X-DashScope-SSE': 'enable',
    },
    body: JSON.stringify(body),
    signal: params.signal,
  });

  const contentType = resp.headers.get('content-type') ?? '';
  const raw = await resp.text();
  if (contentType.includes('text/event-stream')) {
    return collectAliyun(parseSse(raw));
  }
  let json: AliyunResponse;
  try {
    json = JSON.parse(raw) as AliyunResponse;
  } catch {
    throw new SttError('bad_response', '响应不是合法 JSON');
  }
  return collectAliyun([json]);
}

/** 生成 seconds 秒静音 WAV（16kHz mono 16-bit PCM），设置页连通性测试用 */
export function buildSilentWav(seconds = 1): ArrayBuffer {
  const sampleRate = 16000;
  const dataSize = sampleRate * 2 * Math.max(0, Math.round(seconds));
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt 块长度
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byteRate
  v.setUint16(32, 2, true); // blockAlign
  v.setUint16(34, 16, true); // bitsPerSample
  writeStr(36, 'data');
  v.setUint32(40, dataSize, true);
  // 数据区保持全 0 = 静音
  return buf;
}
