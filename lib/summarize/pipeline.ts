/**
 * 总结管线（map-reduce）：
 * 1. 估算字幕 token；超过上下文预算 60% 时按时间窗切块（重叠 30s）
 * 2. Map：逐块摘要（并行，并发 ≤ 3）
 * 3. Reduce：合并为全局大纲 + 分段总结 + 难点讲解（流式）
 * 4. 时间戳校验：越界锚点丢弃
 * 5. 模型输出非 JSON：一次修复重试，仍失败降级为原文 markdown
 */
import type { Cue } from '../bilibili/types';
import type { DanmakuItem } from '../bilibili/danmaku';
import {
  chatStream,
  chatOnce,
  LLMError,
  type ChatMessage,
  type ReasoningEffort,
} from '../llm';
import { parseTimestamp } from '../types';
import { chunkCues, cuesText, estimateTokens, type CueChunk } from './chunk';
import { mapPrompt, reducePrompt, repairPrompt } from './prompts';
import type {
  AnalysisResult,
  ExtensionItem,
  KeyPoint,
  OutlineItem,
  ProgressEvent,
  SectionSummary,
  VisualBlock,
  VisualBlockType,
} from './types';
import type { NoteStyle } from './style';

export interface SummarizeParams {
  cues: Cue[];
  /** 视频时长（秒） */
  duration: number;
  videoTitle: string;
  partTitle?: string;
  llm: {
    baseURL: string;
    apiKey: string;
    model: string;
    reasoningEffort?: ReasoningEffort;
  };
  /** 模型上下文预算（token），默认 8000 */
  contextBudget?: number;
  /** 可选：弹幕采样，作为 reduce 阶段的「弹幕高光」辅助上下文 */
  danmaku?: DanmakuItem[];
  /** 可选：笔记风格（只改 reduce 的风格指令） */
  style?: NoteStyle;
  /** 断点续跑：同 signature 的已完成分段摘要，命中则跳过该段的模型调用 */
  resume?: { signature: string; summaries: Map<number, string> };
  /** 每段摘要落盘回调（供断点续跑） */
  onChunkSummary?: (index: number, summary: string, signature: string) => void;
  signal?: AbortSignal;
  onProgress?: (e: ProgressEvent) => void;
  fetchImpl?: typeof fetch;
}

const CHUNK_OVERLAP_SECONDS = 30;
const MAP_CONCURRENCY = 3;

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
  return results;
}

/**
 * 剥离推理型模型输出的 <think>…</think> 思考块（含未闭合/孤立标签）。
 * 推理模型常把 CoT 包在 think 标签里再输出 JSON，不剥掉会让 JSON 提取抓错起点。
 */
export function stripThinkTags(text: string): string {
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  // 未闭合的 think 块：其后若出现 JSON 起点（围栏或独占行 {），截断到该处；否则整段丢弃
  const open = t.search(/<think>/i);
  if (open >= 0) {
    const rest = t.slice(open + 7);
    const fenceIdx = rest.search(/```/);
    const braceLine = rest.search(/^\s*\{/m);
    const cut = [fenceIdx, braceLine].filter((i) => i >= 0).sort((a, b) => a - b)[0];
    t = (t.slice(0, open) + (cut !== undefined ? rest.slice(cut) : '')).trim();
  }
  return t.replace(/<\/?think>/gi, '').trim();
}

/** 从模型输出中提取 JSON（容忍 <think> 思考块、```json 围栏与前后杂文本） */
export function extractJson(text: string): unknown {
  let t = stripThinkTags(text);
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  if (fence) t = fence[1].trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(t.slice(start, end + 1));
    }
    throw new Error('输出不是合法 JSON');
  }
}

function clampTime(v: unknown, duration: number): number | null {
  let seconds: number | null = null;
  if (typeof v === 'number' && Number.isFinite(v)) seconds = v;
  else if (typeof v === 'string') seconds = parseTimestamp(v);
  if (seconds === null) return null;
  if (seconds < 0 || seconds > duration) return null;
  return Math.floor(seconds);
}

const EXTENSION_TITLE_LIMIT = 60;
const EXTENSION_DETAIL_LIMIT = 300;

/** 清洗 extensions / caveats 条目：坏条目丢弃，超长裁剪；缺失/非数组 → []（兼容旧缓存） */
function parseExtensionItems(raw: unknown): ExtensionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtensionItem[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const e = item as Record<string, unknown>;
    if (typeof e.title !== 'string' || !e.title.trim()) continue;
    if (typeof e.detail !== 'string' || !e.detail.trim()) continue;
    out.push({
      title: e.title.trim().slice(0, EXTENSION_TITLE_LIMIT),
      detail: e.detail.trim().slice(0, EXTENSION_DETAIL_LIMIT),
    });
  }
  return out;
}

const BLOCK_TYPES: Record<VisualBlockType, true> = {
  timeline: true,
  steps: true,
  flow: true,
  compare: true,
  table: true,
  callout: true,
  term: true,
  code: true,
  quiz: true,
  checklist: true,
};
const BLOCK_TITLE_LIMIT = 40;
const BLOCK_ITEM_LIMIT = 160;
const BLOCK_BODY_LIMIT = 600;
const BLOCKS_PER_SECTION = 4;
const BLOCKS_TOTAL = 24;

function stringList(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().slice(0, BLOCK_ITEM_LIMIT))
    .slice(0, limit);
}

/**
 * 解析一个分段的可视化块：类型白名单 + 字段清洗 + 时间落在分段内。
 * 块是装饰层，坏块直接丢弃（不触发 JSON 修复）。
 */
function parseBlocks(
  raw: unknown,
  start: number,
  end: number,
  duration: number,
  budget: { left: number },
): VisualBlock[] {
  if (!Array.isArray(raw) || budget.left <= 0) return [];
  const out: VisualBlock[] = [];
  for (const item of raw) {
    if (out.length >= BLOCKS_PER_SECTION || budget.left <= 0) break;
    if (typeof item !== 'object' || item === null) continue;
    const b = item as Record<string, unknown>;
    if (typeof b.type !== 'string' || !(b.type in BLOCK_TYPES)) continue;
    const type = b.type as VisualBlockType;
    const title =
      typeof b.title === 'string' && b.title.trim()
        ? b.title.trim().slice(0, BLOCK_TITLE_LIMIT)
        : undefined;
    let time: number | undefined;
    if (b.time !== undefined) {
      const t = clampTime(b.time, duration);
      // 越出所属分段的时间戳说明块与本段无关，整块丢弃
      if (t === null || t < start || t > end) continue;
      time = t;
    }
    const block: VisualBlock = { type, ...(title ? { title } : {}), ...(time !== undefined ? { time } : {}) };
    if (
      type === 'timeline' ||
      type === 'steps' ||
      type === 'flow' ||
      type === 'checklist'
    ) {
      const items = stringList(b.items, type === 'flow' ? 5 : 8);
      if (items.length === 0) continue;
      if (type === 'flow' && items.length < 2) continue;
      block.items = items;
    } else if (type === 'table') {
      const headers = stringList(b.headers, 4);
      if (headers.length < 2) continue;
      if (!Array.isArray(b.rows)) continue;
      const rows: string[][] = [];
      for (const r of b.rows) {
        // 列数必须与表头完全一致：多一列少一列都丢弃，不做截断（截断会静默丢数据）
        if (!Array.isArray(r) || r.length !== headers.length) continue;
        const cells = stringList(r, headers.length);
        if (cells.length !== headers.length) continue;
        rows.push(cells);
        if (rows.length >= 8) break;
      }
      if (rows.length === 0) continue;
      block.headers = headers;
      block.rows = rows;
    } else if (type === 'compare') {
      const left = stringList(b.left, 6);
      const right = stringList(b.right, 6);
      if (left.length === 0 || right.length === 0) continue;
      block.left = left;
      block.right = right;
    } else if (type === 'callout' || type === 'term' || type === 'quiz') {
      if (typeof b.body !== 'string' || !b.body.trim()) continue;
      block.body = b.body.trim().slice(0, BLOCK_BODY_LIMIT);
    } else if (type === 'code') {
      if (typeof b.body !== 'string' || !b.body.trim()) continue;
      block.body = b.body.slice(0, BLOCK_BODY_LIMIT * 2);
      if (typeof b.lang === 'string' && /^[\w+-]{1,20}$/.test(b.lang)) block.lang = b.lang;
    }
    out.push(block);
  }
  budget.left -= out.length;
  return out;
}

/** 校验并清洗模型输出；时间戳越界的锚点丢弃 */
export function validateResult(raw: unknown, duration: number): AnalysisResult | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  const outline: OutlineItem[] = [];
  if (Array.isArray(obj.outline)) {
    for (const item of obj.outline) {
      if (typeof item !== 'object' || item === null) continue;
      const o = item as Record<string, unknown>;
      const time = clampTime(o.time, duration);
      if (typeof o.title === 'string' && o.title && time !== null) {
        outline.push({ title: o.title, time });
      }
    }
  }

  const sections: SectionSummary[] = [];
  const blockBudget = { left: BLOCKS_TOTAL };
  if (Array.isArray(obj.sections)) {
    for (const item of obj.sections) {
      if (typeof item !== 'object' || item === null) continue;
      const s = item as Record<string, unknown>;
      const start = clampTime(s.start, duration);
      const end = clampTime(s.end, duration) ?? duration;
      if (typeof s.title === 'string' && s.title && start !== null) {
        const sectionEnd = Math.max(end, start);
        const blocks = parseBlocks(s.blocks, start, sectionEnd, duration, blockBudget);
        sections.push({
          title: s.title,
          start,
          end: sectionEnd,
          points: Array.isArray(s.points)
            ? s.points.filter((p): p is string => typeof p === 'string')
            : [],
          ...(blocks.length > 0 ? { blocks } : {}),
        });
      }
    }
  }

  const keyPoints: KeyPoint[] = [];
  if (Array.isArray(obj.keyPoints)) {
    for (const item of obj.keyPoints) {
      if (typeof item !== 'object' || item === null) continue;
      const k = item as Record<string, unknown>;
      if (typeof k.point === 'string' && k.point) {
        const time = clampTime(k.time, duration);
        keyPoints.push({
          point: k.point,
          explanation:
            typeof k.explanation === 'string' ? k.explanation : '',
          ...(time !== null ? { time } : {}),
        });
      }
    }
  }

  if (outline.length === 0 && sections.length === 0) return null;
  return {
    outline,
    sections,
    keyPoints,
    extensions: parseExtensionItems(obj.extensions),
    caveats: parseExtensionItems(obj.caveats),
  };
}

/**
 * 断点签名：模型身份 + 风格 + cue 数量 + 首尾时间 + chunk 预算。
 * 换模型 / 换风格 / 字幕刷新都会让签名变化，旧检查点整单作废，避免串味。
 */
export function chunkSignature(
  cues: CueChunk['cues'],
  duration: number,
  contextBudget = 8000,
  modelId = '',
  style = '',
): string {
  const chunkBudget = Math.floor(contextBudget * 0.6);
  const first = cues[0]?.start ?? 0;
  const last = cues[cues.length - 1]?.end ?? duration;
  return `${modelId}|${style}|${chunkBudget}:${cues.length}:${Math.round(first)}:${Math.round(last)}`;
}

export async function summarize(
  params: SummarizeParams,
): Promise<AnalysisResult> {
  const emit = params.onProgress ?? (() => {});
  const budget = params.contextBudget ?? 8000;
  const chunkBudget = Math.floor(budget * 0.6);
  const totalTokens = estimateTokens(cuesText(params.cues));

  const chunks: CueChunk[] =
    totalTokens <= chunkBudget
      ? [
          {
            index: 0,
            cues: params.cues,
            start: params.cues[0]?.start ?? 0,
            end: params.cues[params.cues.length - 1]?.end ?? params.duration,
          },
        ]
      : chunkCues(params.cues, {
          budgetTokens: chunkBudget,
          overlapSeconds: CHUNK_OVERLAP_SECONDS,
        });

  // ---- Map ----
  const llmBase = { ...params.llm, signal: params.signal, fetchImpl: params.fetchImpl };
  const signature = chunkSignature(
    params.cues,
    params.duration,
    budget,
    params.llm.model,
    params.style ?? '',
  );
  let resumed =
    params.resume && params.resume.signature === signature ? params.resume.summaries : undefined;
  if (resumed) {
    // 切分口径可能变（索引越界）：只保留仍存在的分段，其余丢弃
    const valid = new Map<number, string>();
    for (const [i, text] of resumed) if (i >= 0 && i < chunks.length) valid.set(i, text);
    resumed = valid.size > 0 ? valid : undefined;
  }
  const chunkSummaries = await mapWithConcurrency(
    chunks,
    MAP_CONCURRENCY,
    async (chunk) => {
      // 断点命中：该段已完成，直接复用（SW 被杀后重跑不重复烧 token）
      const cached = resumed?.get(chunk.index);
      if (cached) {
        emit({
          type: 'chunk-done',
          index: chunk.index,
          total: chunks.length,
          preview: '已从断点恢复',
        });
        return cached;
      }
      emit({ type: 'chunk-start', index: chunk.index, total: chunks.length });
      const text = await chatOnce({
        ...llmBase,
        messages: mapPrompt(
          params.videoTitle,
          params.partTitle ?? '',
          chunk,
        ) as ChatMessage[],
      });
      params.onChunkSummary?.(chunk.index, text, signature);
      emit({
        type: 'chunk-done',
        index: chunk.index,
        total: chunks.length,
        preview: text.split('\n')[0]?.slice(0, 80) ?? '',
      });
      return text;
    },
  );

  // ---- Reduce（流式）----
  emit({ type: 'reduce-start' });
  let reduceText = '';
  for await (const delta of chatStream({
    ...llmBase,
    messages: reducePrompt(
      params.videoTitle,
      params.partTitle ?? '',
      params.duration,
      chunkSummaries,
      params.danmaku,
      params.style,
    ) as ChatMessage[],
  })) {
    reduceText += delta;
    emit({ type: 'reduce-delta', text: reduceText });
  }

  // ---- 解析（失败 → 修复重试一次 → 降级原文）----
  let result = tryParse(reduceText, params.duration);
  if (!result) {
    try {
      const repaired = await chatOnce({
        ...llmBase,
        messages: repairPrompt(reduceText) as ChatMessage[],
      });
      result = tryParse(repaired, params.duration);
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'aborted') throw e;
      // 修复请求本身失败 → 走降级
    }
  }
  if (!result) {
    result = {
      outline: [],
      sections: [],
      keyPoints: [],
      extensions: [],
      caveats: [],
      rawMarkdown: reduceText,
    };
  }
  result.tokenUsage = { estimatedInput: totalTokens };

  emit({ type: 'done', result });
  return result;
}

function tryParse(text: string, duration: number): AnalysisResult | null {
  try {
    return validateResult(extractJson(text), duration);
  } catch {
    return null;
  }
}
