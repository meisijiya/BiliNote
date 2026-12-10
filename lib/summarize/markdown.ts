/** 分析结果 → Markdown（用于「存为笔记」，F-05）。时间戳保持 mm:ss 纯文本。 */
import { formatTimestamp } from '../types';
import type { AnalysisResult, ExtensionItem, VisualBlock } from './types';
import { layoutSectionPoints } from './blocksLayout';
import { reasoningEffortLabel } from '../llm/effort';
import type { ReasoningEffort } from '../llm/client';

/** GFM 表格单元格转义：竖线会拆列，换行会断行 */
function cell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

/** 选择比正文里最长反引号串更长的围栏，避免提前闭合 */
function codeFence(body: string): string {
  const longest = (body.match(/`+/g) ?? []).reduce((n, m) => Math.max(n, m.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** 可视化块 → Markdown 等价文字（外部同步只认 Markdown，块信息以列表形式保留） */
function blockLines(b: VisualBlock): string[] {
  const title = b.title ? `**${b.title}**：` : '';
  const time = b.time !== undefined ? `（${formatTimestamp(b.time)}）` : '';
  switch (b.type) {
    case 'timeline':
      return (b.items ?? []).map((it) => `- ${it}`);
    case 'steps':
      return [`- ${title}${(b.items ?? []).join(' → ')}${time}`];
    case 'flow':
      return [`- ${title}${(b.items ?? []).join(' → ')}${time}`];
    case 'table': {
      const headers = b.headers ?? [];
      const rows = b.rows ?? [];
      const out = [`- ${title}${time}`.trim()];
      out.push(`  | ${headers.map(cell).join(' | ')} |`);
      out.push(`  | ${headers.map(() => '---').join(' | ')} |`);
      for (const r of rows) out.push(`  | ${r.map(cell).join(' | ')} |`);
      return out;
    }
    case 'quiz':
      return [`- ${title}${time}`.trim(), `  - 答案：${b.body ?? ''}`];
    case 'checklist':
      return (b.items ?? []).map((it) => `- [ ] ${it}`);
    case 'compare': {
      const rows = Math.max(b.left?.length ?? 0, b.right?.length ?? 0);
      const out = [`- ${title}${time}`.trim()];
      for (let i = 0; i < rows; i++) {
        out.push(`  - ${b.left?.[i] ?? '—'} ↔ ${b.right?.[i] ?? '—'}`);
      }
      return out;
    }
    case 'code': {
      const fence = codeFence(b.body ?? '');
      return [`- ${title}${time}`.trim(), fence + (b.lang ?? ''), b.body ?? '', fence];
    }
    default:
      return [`- ${title}${b.body ?? ''}${time}`];
  }
}

/** 笔记元信息头（可选；保持单参调用兼容） */
export interface NoteHeaderMeta {
  videoTitle: string;
  partLabel?: string;
  owner?: string;
  url?: string;
  generatedAt?: Date;
  /** 生成该笔记的模型（溯源，写在引言里） */
  modelId?: string;
  /** 生成时的思考程度；缺省 = 跟随模型配置 */
  reasoningEffort?: ReasoningEffort;
}

/** YYYY-MM-DD HH:mm（本地时区） */
function formatDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 元信息头：引用块（视频 / UP 主与链接 / 生成时间），字段缺失则省略对应段 */
export function metaHeaderLines(meta: NoteHeaderMeta): string[] {
  const lines: string[] = [];
  lines.push(`> 视频：${meta.videoTitle}${meta.partLabel ? ` · ${meta.partLabel}` : ''}`);
  const attribution = [
    meta.owner ? `UP 主：${meta.owner}` : '',
    meta.url ? `链接：${meta.url}` : '',
  ]
    .filter(Boolean)
    .join(' ｜ ');
  if (attribution) lines.push(`> ${attribution}`);
  if (meta.modelId || meta.reasoningEffort) {
    const provenance = [
      meta.modelId ? `模型：${meta.modelId}` : '',
      `思考：${reasoningEffortLabel(meta.reasoningEffort)}`,
    ]
      .filter(Boolean)
      .join(' ｜ ');
    lines.push(`> ${provenance}`);
  }
  if (meta.generatedAt) lines.push(`> 生成于 ${formatDateTime(meta.generatedAt)}`);
  return lines;
}

function extensionSection(title: string, items: ExtensionItem[]): string[] {
  const lines: string[] = [`## ${title}`, ''];
  for (const e of items) {
    lines.push(`- **${e.title}**：${e.detail}`);
  }
  lines.push('');
  return lines;
}

/**
 * 可视化块单独转 Markdown：外部同步在文末追加这一段；
 * 笔记文件本身把块写进所属分段（见 analysisToMarkdown / splitContentByBlocks）。
 */
export function blocksToMarkdown(blocks: VisualBlock[]): string {
  if (blocks.length === 0) return '';
  const lines = ['## 可视化块', ''];
  for (const b of blocks) lines.push(...blockLines(b));
  return lines.join('\n').trim() + '\n';
}

/** 穿插渲染的一段：markdown 正文 + 紧跟其后的可视化块 */
export interface NoteContentSegment {
  markdown: string;
  blocks: VisualBlock[];
}

/**
 * 把正文按可视化块出现的位置切成「正文 → 块 → 正文」的段，供笔记页把
 * VisualBlocks 渲染回原位（块文本本身在 Markdown 里，预览时需要移除再替换）。
 *
 * 块在 `blocks` 数组里的顺序与它在正文中的顺序不一定一致：布局会按语义把块
 * 排到更靠前的要点后。因此每个块都**独立**在全文里找自己的位置，再用行号排序
 * 切段，不依赖数组顺序；任一区块找不到完整片段时返回 undefined，调用方回落到
 * 旧的整体剥离渲染。
 */
export function splitContentByBlocks(
  contentMd: string,
  blocks: VisualBlock[],
): NoteContentSegment[] | undefined {
  if (blocks.length === 0) return undefined;
  const lines = contentMd.split('\n');
  const consumed = new Array<boolean>(lines.length).fill(false);
  const hits: { start: number; end: number; block: VisualBlock }[] = [];

  for (const block of blocks) {
    const target = blockLines(block)
      .map((l) => l.trim())
      .filter(Boolean);
    if (target.length === 0) return undefined;
    let found = -1;
    let foundEnd = -1;
    for (let i = 0; i < lines.length && found < 0; i++) {
      if (consumed[i] || lines[i].trim() !== target[0]) continue;
      let j = 1;
      let end = i;
      for (let k = i + 1; k < lines.length && j < target.length; k++) {
        if (consumed[k]) continue;
        const line = lines[k].trim();
        if (!line) continue;
        if (line !== target[j]) break;
        j += 1;
        end = k;
      }
      if (j === target.length) {
        found = i;
        foundEnd = end;
      }
    }
    if (found < 0) return undefined;
    for (let i = found; i <= foundEnd; i++) consumed[i] = true;
    hits.push({ start: found, end: foundEnd, block });
  }

  hits.sort((a, b) => a.start - b.start);
  const segments: NoteContentSegment[] = [];
  let cursor = 0;
  for (const hit of hits) {
    segments.push({
      markdown: lines.slice(cursor, hit.start).join('\n'),
      blocks: [hit.block],
    });
    cursor = hit.end + 1;
  }
  segments.push({ markdown: lines.slice(cursor).join('\n'), blocks: [] });
  return segments;
}

/**
 * 旧笔记迁移：v0.2.0 之前的 contentMd 里内联了块文本，展示时按块内容逐行移除，
 * 避免同一批块被 Markdown 与 VisualBlocks 渲染两次。找不到完整片段就保持原样。
 */
export function stripBlocksFromContent(contentMd: string, blocks: VisualBlock[]): string {
  if (blocks.length === 0) return contentMd;
  const lines = contentMd.split('\n');
  for (const b of blocks) {
    // 忽略空行与行首尾空白：旧笔记可能被编辑器重排过缩进
    const target = blockLines(b).map((l) => l.trim()).filter(Boolean);
    if (target.length === 0) continue;
    for (let i = 0; i < lines.length; i++) {
      let j = 0;
      let end = i - 1;
      for (let k = i; k < lines.length && j < target.length; k++) {
        const line = lines[k].trim();
        if (!line) continue;
        if (line !== target[j]) break;
        j += 1;
        end = k;
      }
      if (j === target.length) {
        lines.splice(i, end - i + 1);
        break;
      }
    }
  }
  return lines.join('\n');
}

/**
 * 外部同步用的正文：先剥离正文里的内联块，再在文末追加一次 blocksToMarkdown。
 *
 * 笔记文件把块穿插在所属分段里（本地阅读用），但连接器（Notion 等）只认
 * Markdown 且不该混入重复块，所以同步输入始终是「纯正文 + 文末块区块」，
 * 与 ADR 0002 的外部同步形态保持一致。
 */
export function syncMarkdown(contentMd: string, blocks?: VisualBlock[]): string {
  if (!blocks?.length) return contentMd;
  const stripped = stripBlocksFromContent(contentMd, blocks).replace(/\s+$/, '');
  return `${stripped}\n\n${blocksToMarkdown(blocks)}`;
}

export function analysisToMarkdown(result: AnalysisResult, meta?: NoteHeaderMeta): string {
  const header = meta ? [...metaHeaderLines(meta), ''] : [];

  if (result.rawMarkdown) return [...header, result.rawMarkdown].join('\n').trim() + '\n';

  const lines: string[] = [...header];

  if (result.outline.length > 0) {
    lines.push('## 课程大纲', '');
    for (const o of result.outline) {
      lines.push(`- ${formatTimestamp(o.time)} ${o.title}`);
    }
    lines.push('');
  }

  if (result.sections.length > 0) {
    lines.push('## 分段总结', '');
    for (const s of result.sections) {
      lines.push(
        `### ${s.title}（${formatTimestamp(s.start)} - ${formatTimestamp(s.end)}）`,
        '',
      );
      // 块按与要点的语义/比例位置穿插到列表之间，与课程页共用同一顺序
      for (const item of layoutSectionPoints(s.points, s.blocks ?? [])) {
        if (item.kind === 'point') {
          lines.push(`- ${item.text}`);
        } else {
          for (const b of item.blocks) lines.push(...blockLines(b));
        }
      }
      lines.push('');
    }
  }

  if (result.keyPoints.length > 0) {
    lines.push('## 重点 / 难点', '');
    for (const k of result.keyPoints) {
      const time = k.time !== undefined ? `（${formatTimestamp(k.time)}）` : '';
      lines.push(`- **${k.point}**${time}${k.explanation ? `：${k.explanation}` : ''}`);
    }
    lines.push('');
  }

  // 旧缓存的 AnalysisResult 可能还没有 extensions / caveats 字段，这里做防御性判断
  if (result.extensions && result.extensions.length > 0) {
    lines.push(...extensionSection('拓展知识', result.extensions));
  }

  if (result.caveats && result.caveats.length > 0) {
    lines.push(...extensionSection('注意事项', result.caveats));
  }

  return lines.join('\n').trim() + '\n';
}
