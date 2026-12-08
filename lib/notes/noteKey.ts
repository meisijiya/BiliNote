import { isNoteStyle, type NoteStyle } from '../summarize/style';
import { DEFAULT_NOTE_STYLE, type NoteIdentity } from './types';

/**
 * 笔记身份：`<bvid>-<cid>-<style>`，style 缺省 standard。
 * 纯函数；文件 frontmatter、索引主键与后续迁移都以它为准。
 */
export function makeNoteKey(identity: NoteIdentity): string {
  return `${identity.bvid}-${identity.cid}-${identity.style ?? DEFAULT_NOTE_STYLE}`;
}

/** noteKey 解析结果：style 已归一，可直接用于文件读写 */
export interface ParsedNoteKey {
  bvid: string;
  cid: number;
  style: NoteStyle;
}

/** 从 noteKey 还原身份（`<bvid>-<cid>-<style>`）；无法识别时返回 undefined */
export function parseNoteKey(noteKey: string): ParsedNoteKey | undefined {
  const parts = noteKey.split('-');
  if (parts.length < 3) return undefined;
  const style = parts[parts.length - 1];
  if (!isNoteStyle(style)) return undefined;
  const cidText = parts[parts.length - 2];
  if (!cidText || !/^\d+$/.test(cidText)) return undefined;
  const bvid = parts.slice(0, -2).join('-');
  if (!bvid) return undefined;
  return { bvid, cid: Number(cidText), style };
}
