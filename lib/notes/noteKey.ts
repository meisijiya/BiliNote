import { DEFAULT_NOTE_STYLE, type NoteIdentity } from './types';

/**
 * 笔记身份：`<bvid>-<cid>-<style>`，style 缺省 standard。
 * 纯函数；文件 frontmatter、索引主键与后续迁移都以它为准。
 */
export function makeNoteKey(identity: NoteIdentity): string {
  return `${identity.bvid}-${identity.cid}-${identity.style ?? DEFAULT_NOTE_STYLE}`;
}
