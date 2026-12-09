import { isNoteStyle, type NoteStyle } from '../summarize/style';
import { DEFAULT_NOTE_STYLE, type NoteIdentity } from './types';

/**
 * 笔记身份：`<bvid>-<cid>`。风格只是生成参数与展示元数据，不参与身份——
 * 同一分P无论如何切风格都只有一份笔记。
 *
 * 参数仍接受 note 的 `style`（调用方习惯传完整身份），但会被忽略。
 */
export function makeNoteKey(identity: NoteIdentity): string {
  return `${identity.bvid}-${identity.cid}`;
}

/** noteKey 解析结果；style 只来自旧格式的兼容后缀，不代表身份 */
export interface ParsedNoteKey {
  bvid: string;
  cid: number;
  /** 旧键 `<bvid>-<cid>-<style>` 的风格后缀；新键固定 standard（仅作兼容提示） */
  style: NoteStyle;
}

/**
 * 从 noteKey 还原身份。支持旧格式 `<bvid>-<cid>-<style>`：
 * 末尾是合法风格时把它当作 style 提示，其余部分仍按 bvid-cid 解析。
 * 无法识别时返回 undefined。
 */
export function parseNoteKey(noteKey: string): ParsedNoteKey | undefined {
  const parts = noteKey.split('-');
  if (parts.length < 2) return undefined;
  const maybeStyle = parts[parts.length - 1]!;
  const hasStyle = isNoteStyle(maybeStyle);
  const cidIndex = hasStyle ? parts.length - 2 : parts.length - 1;
  const cidText = parts[cidIndex];
  if (!cidText || !/^\d+$/.test(cidText)) return undefined;
  const bvid = parts.slice(0, cidIndex).join('-');
  if (!bvid) return undefined;
  return {
    bvid,
    cid: Number(cidText),
    style: hasStyle ? maybeStyle : DEFAULT_NOTE_STYLE,
  };
}

/**
 * 把旧身份（带风格后缀）归一到当前身份；新键原样返回，无法解析的字符串也原样返回。
 * 供扫描/索引/引用迁移统一使用。
 */
export function canonicalNoteKey(noteKey: string): string {
  // 旧「分配新键」副本形如 `<bvid>-<cid>~2`：归一到正式身份，
  // 让重复文件在扫描时按 duplicate 呈现，而不是变成同分P的第二份笔记。
  const duplicate = /^(.+)~\d+$/.exec(noteKey);
  const base = duplicate ? duplicate[1]! : noteKey;
  const parsed = parseNoteKey(base);
  return parsed ? makeNoteKey(parsed) : noteKey;
}
