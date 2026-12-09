/**
 * 笔记文件 frontmatter：Markdown + YAML 子集的序列化与解析。
 *
 * 约定：
 * - 插件键（NOTE_FRONTMATTER_KEYS）由插件维护；未知键（外部编辑器/其他工具加的）
 *   按原文与原始顺序保留，插件只替换自己的键；
 * - 只支持本仓库需要的 YAML 子集：`key: scalar`，标量可为纯文本、单/双引号字符串；
 *   未知键的缩进续行整块原样保留；
 * - 解析保留原始行，因此「解析 → 序列化」字节级往返（包含空行与嵌套 YAML）。
 */
import { isNoteStyle, type NoteStyle } from '../summarize/style';
import type { ReasoningEffort } from '../llm/client';
import type { NoteSource, NoteTemplate } from './types';

/** 插件维护的 frontmatter 键（顺序即新建文件的写入顺序） */
export const NOTE_FRONTMATTER_KEYS = [
  'noteKey',
  'bvid',
  'cid',
  'style',
  'modelId',
  'reasoningEffort',
  'title',
  'partTitle',
  'owner',
  'cover',
  'duration',
  'template',
  'source',
  'createdAt',
  'updatedAt',
  'rev',
  'contentHash',
] as const;

export type NoteFrontmatterKey = (typeof NOTE_FRONTMATTER_KEYS)[number];

/** 笔记文件的插件元数据（正文与可视化块之外的全部持久化字段） */
export interface NoteFrontmatterMeta {
  noteKey: string;
  bvid: string;
  cid: number;
  style: NoteStyle;
  /** 生成该笔记的模型（profile 名 / 模型 @ 服务地址）；手工笔记可能缺失 */
  modelId?: string;
  /** 生成时的思考程度；缺省 = 跟随模型配置 */
  reasoningEffort?: ReasoningEffort;
  title: string;
  partTitle?: string;
  owner?: string;
  /** 封面 URL（不下载图片） */
  cover?: string;
  /** 视频时长（秒） */
  duration?: number;
  template: NoteTemplate;
  source: NoteSource;
  createdAt: number;
  updatedAt: number;
  /** 每次成功写入 +1，保存前用于乐观锁校验 */
  rev: number;
  /** 正文 + 插件键 + blocks 的摘要；不覆盖未知键 */
  contentHash: string;
}

/**
 * 一条 frontmatter 记录：`lines` 是原始行（第一条为 `key: value`，
 * 其余为缩进续行）。未知键原样写回就靠它。
 */
export interface FrontmatterEntry {
  key: string;
  lines: string[];
}

/** 解析后的笔记文件：frontmatter 记录 + 正文（保留原始换行） */
export interface NoteFileDocument {
  entries: FrontmatterEntry[];
  body: string;
}

const PLUGIN_KEYS = new Set<string>(NOTE_FRONTMATTER_KEYS);
const TEMPLATES: ReadonlySet<string> = new Set<NoteTemplate>(['study', 'work', 'blank']);
const SOURCES: ReadonlySet<string> = new Set<NoteSource>(['ai', 'manual', 'mixed']);
const EFFORTS: ReadonlySet<string> = new Set<ReasoningEffort>([
  'none',
  'low',
  'medium',
  'high',
  'max',
]);
function isReasoningEffort(value: string | undefined): value is ReasoningEffort {
  return value !== undefined && EFFORTS.has(value);
}
const ENTRY_LINE = /^([A-Za-z0-9_.-]+):(.*)$/;
const NEEDS_QUOTE =
  /[\n\r\t]|^[\s"'#&*!|>%@`[\]{},-]|: | #|^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i;

function withoutCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function isDelimiter(line: string | undefined): boolean {
  return line !== undefined && withoutCr(line).trimEnd() === '---';
}

/** 解析笔记文件；没有 `---` 包裹的 frontmatter 时返回 undefined */
export function parseNoteFile(text: string): NoteFileDocument | undefined {
  const lines = text.split('\n');
  if (!isDelimiter(lines[0])) return undefined;
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (isDelimiter(lines[i])) {
      close = i;
      break;
    }
  }
  if (close < 0) return undefined;

  const entries: FrontmatterEntry[] = [];
  for (const line of lines.slice(1, close)) {
    const match = ENTRY_LINE.exec(withoutCr(line));
    if (match) {
      entries.push({ key: match[1]!, lines: [line] });
    } else if (entries.length > 0) {
      // 缩进续行 / 空行 / 列表项归属上一条记录，原样保留
      entries[entries.length - 1]!.lines.push(line);
    } else {
      entries.push({ key: '', lines: [line] });
    }
  }

  return { entries, body: lines.slice(close + 1).join('\n') };
}

/** 序列化笔记文件；与 parseNoteFile 互为逆操作 */
export function serializeNoteFile(doc: NoteFileDocument): string {
  const head = `---\n${doc.entries.flatMap((entry) => entry.lines).join('\n')}\n---`;
  return doc.body === '' ? head : `${head}\n${doc.body}`;
}

/** 一条记录的内联标量原文（`key: 这里`） */
function inlineValue(entry: FrontmatterEntry): string {
  const match = entry.lines[0] ? ENTRY_LINE.exec(withoutCr(entry.lines[0])) : null;
  return match ? match[2]!.trim() : '';
}

/** 解码 YAML 标量：双引号转义、单引号转义与纯文本/注释 */
export function decodeScalar(raw: string): string {
  const value = raw.trim();
  if (value === '' || value === '~' || value === 'null') return '';
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    const body = value.slice(1, -1);
    let out = '';
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      const next = body[i + 1];
      if (next === undefined) break;
      i += 1;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next; // \" \\ \/ 等按字面量
    }
    return out;
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  const comment = value.indexOf(' #');
  return (comment >= 0 ? value.slice(0, comment) : value).trim();
}

/** 编码 YAML 标量：纯文本优先，需要时用双引号并转义 */
export function encodeScalar(value: string | number | boolean): string {
  if (typeof value !== 'string') return String(value);
  if (value !== '' && !NEEDS_QUOTE.test(value) && value === value.trim()) {
    return value;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

function numberFrom(raw: string): number | undefined {
  if (raw.trim() === '') return undefined;
  const value = Number(decodeScalar(raw));
  return Number.isFinite(value) ? value : undefined;
}

function stringFrom(values: Map<string, string>, key: string): string {
  return values.get(key) ?? '';
}

/**
 * 读取插件元数据。不是 BiliNote 笔记（缺少 noteKey/bvid/cid）时返回 undefined；
 * 其他缺失字段按默认值补齐（style=standard、template=blank、source=manual、rev=1）。
 */
export function readNoteMeta(doc: NoteFileDocument): NoteFrontmatterMeta | undefined {
  const values = new Map<string, string>();
  for (const entry of doc.entries) {
    if (entry.key) values.set(entry.key, inlineValue(entry));
  }
  const noteKey = stringFrom(values, 'noteKey');
  const bvid = stringFrom(values, 'bvid');
  const cid = numberFrom(values.get('cid') ?? '');
  if (!noteKey || !bvid || cid === undefined || !Number.isInteger(cid)) return undefined;

  const styleRaw = stringFrom(values, 'style');
  const templateRaw = stringFrom(values, 'template');
  const sourceRaw = stringFrom(values, 'source');
  const duration = numberFrom(values.get('duration') ?? '');
  const optional = (key: string): string | undefined =>
    values.has(key) ? decodeScalar(values.get(key)!) : undefined;

  return {
    noteKey,
    bvid,
    cid,
    style: isNoteStyle(styleRaw) ? styleRaw : 'standard',
    title: decodeScalar(stringFrom(values, 'title')),
    ...(optional('partTitle') !== undefined ? { partTitle: optional('partTitle') } : {}),
    ...(optional('owner') !== undefined ? { owner: optional('owner') } : {}),
    ...(optional('cover') !== undefined ? { cover: optional('cover') } : {}),
    ...(optional('modelId') !== undefined ? { modelId: optional('modelId') } : {}),
    ...(isReasoningEffort(optional('reasoningEffort'))
      ? { reasoningEffort: optional('reasoningEffort') as ReasoningEffort }
      : {}),
    ...(duration !== undefined ? { duration } : {}),
    template: TEMPLATES.has(templateRaw) ? (templateRaw as NoteTemplate) : 'blank',
    source: SOURCES.has(sourceRaw) ? (sourceRaw as NoteSource) : 'manual',
    createdAt: numberFrom(values.get('createdAt') ?? '') ?? 0,
    updatedAt: numberFrom(values.get('updatedAt') ?? '') ?? 0,
    rev: numberFrom(values.get('rev') ?? '') ?? 1,
    contentHash: stringFrom(values, 'contentHash'),
  };
}

/** 用完整元数据创建新笔记文件（正文不含 frontmatter） */
export function createNoteFile(meta: NoteFrontmatterMeta, body: string): NoteFileDocument {
  return updateNoteMeta({ entries: [], body }, meta);
}

/**
 * 更新插件键：已存在的插件键原位替换（丢弃旧续行），未知键记录与顺序完全不动，
 * 缺失的插件键按 NOTE_FRONTMATTER_KEYS 顺序补到末尾；值为 undefined 的可选键不写。
 */
export function updateNoteMeta(
  doc: NoteFileDocument,
  meta: NoteFrontmatterMeta,
): NoteFileDocument {
  const values = new Map<string, string>();
  for (const key of NOTE_FRONTMATTER_KEYS) {
    const value = meta[key];
    if (value !== undefined) values.set(key, `${key}: ${encodeScalar(value)}`);
  }

  const emitted = new Set<string>();
  const entries: FrontmatterEntry[] = [];
  for (const entry of doc.entries) {
    if (!PLUGIN_KEYS.has(entry.key)) {
      entries.push(entry);
      continue;
    }
    if (emitted.has(entry.key)) continue; // 重复的插件键折叠为一条
    const line = values.get(entry.key);
    if (line === undefined) continue; // 可选键被清空：移除
    entries.push({ key: entry.key, lines: [line] });
    emitted.add(entry.key);
  }
  for (const key of NOTE_FRONTMATTER_KEYS) {
    if (emitted.has(key)) continue;
    const line = values.get(key);
    if (line !== undefined) entries.push({ key, lines: [line] });
  }

  return { entries, body: doc.body };
}
