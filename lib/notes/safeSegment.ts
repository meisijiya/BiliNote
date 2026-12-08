/**
 * 文件名清洗与笔记路径构建。
 *
 * 路径契约（相对笔记目录 BiliNote/）：
 *   `<安全视频标题> [<bvid>]/<安全分P标题> [<style>].md`
 *   blocks sidecar 与主文件同目录、同 stem：`<同 stem>.blocks.json`
 *
 * 路径不是身份；身份在 frontmatter 的 noteKey。改名不会自动重命名文件。
 */
import type { NoteStyle } from '../summarize/style';
import { DEFAULT_NOTE_STYLE } from './types';

/** 单段文件名/目录名的 UTF-8 字节上限（给后缀与父目录留余量） */
export const MAX_SEGMENT_BYTES = 120;
/** 视频目录名里标题部分的字节预算 */
const TITLE_BYTES = 80;
const PART_BYTES = 80;
const BVID_BYTES = 32;

/** Windows/POSIX 非法字符、路径分隔符与控制字符 */
const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
/** Windows 设备保留名（不区分大小写，扩展名无关） */
const RESERVED = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/** 按 UTF-8 字节截断，不切断码点 */
function truncateUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return out;
}

/**
 * 清洗一个路径段：去掉非法字符与控制字符、折叠空白、去掉首尾点/空格、
 * Windows 保留名加前缀、按 UTF-8 字节截断；清洗后为空时用 fallback。
 */
export function safeSegment(
  input: string,
  options: { maxBytes?: number; fallback?: string } = {},
): string {
  const maxBytes = options.maxBytes ?? MAX_SEGMENT_BYTES;
  const fallback = options.fallback ?? 'untitled';
  let text = input.replace(ILLEGAL, '').replace(/\s+/g, ' ').trim();
  text = text.replace(/^[.\s]+|[.\s]+$/g, '');
  text = truncateUtf8(text, maxBytes).replace(/[.\s]+$/g, '');
  if (text === '') text = fallback;

  const base = text.split('.')[0]!.toUpperCase();
  return RESERVED.has(base) ? `_${text}` : text;
}

export interface NotePathInput {
  /** 视频标题（课程标题），用于视频目录名 */
  videoTitle: string;
  bvid: string;
  /** 分P标题；缺省退回视频标题 */
  partTitle?: string;
  /** 缺省 standard */
  style?: NoteStyle;
}

/** 构建主文件与 blocks sidecar 的相对路径段 */
export function buildNoteFilePaths(input: NotePathInput): {
  path: string[];
  blocksPath: string[];
} {
  const style = input.style ?? DEFAULT_NOTE_STYLE;
  const videoDir = `${safeSegment(input.videoTitle, { maxBytes: TITLE_BYTES })} [${safeSegment(input.bvid, { maxBytes: BVID_BYTES })}]`;
  const part = safeSegment(input.partTitle || input.videoTitle, { maxBytes: PART_BYTES });
  const stem = `${part} [${style}]`;
  return {
    path: [videoDir, `${stem}.md`],
    blocksPath: [videoDir, `${stem}.blocks.json`],
  };
}
