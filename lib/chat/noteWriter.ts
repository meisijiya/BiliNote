/**
 * 学习问答笔记写入器（讨论稿 §3.5 / §5.6）：
 * 每个问答块包裹在稳定边界标记中，保证幂等追加、定点撤销，绝不做全文替换。
 * 纯函数：输入旧笔记全文 + 问答条目，输出新笔记全文。
 */
import { metaHeaderLines, type NoteHeaderMeta } from '../summarize/markdown';
import { formatTimestamp } from '../types';

export const QA_SECTION_HEADING = '## 学习问答';

const MARK_START = '<!-- bilinote-chat:start chatEntryId=';
const MARK_END = '<!-- bilinote-chat:end chatEntryId=';

export interface QaEntry {
  /** 稳定条目 id（= ChatTurn.id） */
  chatEntryId: string;
  /** 秒；课程时间锚点 */
  anchorTime: number;
  question: string;
  answerMd: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 匹配指定 chatEntryId 的整个问答块（含边界标记，不含前后空行） */
function blockRegExp(chatEntryId: string): RegExp {
  const id = escapeRegExp(chatEntryId);
  return new RegExp(
    `${escapeRegExp(MARK_START)}${id} -->\\n[\\s\\S]*?${escapeRegExp(MARK_END)}${id} -->`,
    'g',
  );
}

/** 问题首行（≤40 字）作为块标题 */
function questionTitle(question: string): string {
  const firstLine = question.trim().split('\n')[0] ?? '';
  return firstLine.slice(0, 40);
}

/** 单个问答块的 Markdown（含边界标记，结尾带换行） */
export function qaBlock(entry: QaEntry): string {
  return [
    `${MARK_START}${entry.chatEntryId} -->`,
    `### ${formatTimestamp(entry.anchorTime)} · ${questionTitle(entry.question)}`,
    '',
    '**问题**',
    '',
    entry.question.trim(),
    '',
    '**回答**',
    '',
    entry.answerMd.trim(),
    `${MARK_END}${entry.chatEntryId} -->`,
  ].join('\n');
}

export function hasQaBlock(contentMd: string, chatEntryId: string): boolean {
  return blockRegExp(chatEntryId).test(contentMd);
}

/**
 * 幂等追加：同 chatEntryId 已存在 → 原地替换（重试/重连不产生重复块）；
 * 否则插入 `## 学习问答` 小节末尾（小节不存在则在笔记末尾创建）。
 */
export function appendQaBlock(contentMd: string, entry: QaEntry): string {
  const block = qaBlock(entry);
  const re = blockRegExp(entry.chatEntryId);
  if (re.test(contentMd)) {
    return contentMd.replace(re, () => block);
  }

  const lines = contentMd.split('\n');
  const headingIdx = lines.findIndex((l) => l.trim() === QA_SECTION_HEADING);
  if (headingIdx < 0) {
    const base = contentMd.trimEnd();
    return `${base}\n\n${QA_SECTION_HEADING}\n\n${block}\n`;
  }

  // 小节范围：heading 之后到下一个同级 `## ` 标题或 EOF
  let sectionEnd = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      sectionEnd = i;
      break;
    }
  }
  const before = lines.slice(0, sectionEnd).join('\n').trimEnd();
  const after = lines.slice(sectionEnd).join('\n');
  return `${before}\n\n${block}\n${after ? `\n${after.replace(/^\n+/, '')}` : ''}`;
}

/** 撤销：只移除指定 chatEntryId 的标记块，保留同期手工编辑与其余内容 */
export function removeQaBlock(contentMd: string, chatEntryId: string): string {
  // 先换成哨兵，再只收敛删块处产生的多余空行（不动文档其余部分的排版）
  const SENTINEL = '\u0000';
  const marked = contentMd.replace(blockRegExp(chatEntryId), SENTINEL);
  return marked.replace(/\n{0,2}\u0000\n{0,2}/g, '\n\n').replace(/\u0000/g, '');
}

/** 笔记里是否已有追问小节（列表徽章用） */
export function hasQaSection(contentMd: string): boolean {
  return contentMd.split('\n').some((l) => l.trim() === QA_SECTION_HEADING);
}

/**
 * 课程内容并入已有笔记：保留追问小节（`## 学习问答` 及其后所有内容）追加到课程正文之后。
 * 一个课程只保留一份笔记，换风格另存是替换课程正文，而不是新建第二份。
 */
export function mergeCourseIntoNote(existingMd: string, courseMd: string): string {
  const lines = existingMd.split('\n');
  const idx = lines.findIndex((l) => l.trim() === QA_SECTION_HEADING);
  if (idx < 0) return `${courseMd.trimEnd()}\n`;
  const qa = lines.slice(idx).join('\n').trimEnd();
  return `${courseMd.trimEnd()}\n\n${qa}\n`;
}

/** 无笔记时自动创建学习笔记的初始内容：元信息头 + 学习问答小节（讨论稿 §10 命名/模板决策） */
export function buildChatNoteInit(meta: NoteHeaderMeta): string {
  return [...metaHeaderLines(meta), '', QA_SECTION_HEADING, ''].join('\n');
}
