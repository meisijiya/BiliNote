/**
 * 分段内「正文要点 × 可视化块」的阅读顺序。
 *
 * 模型输出的 points 与 blocks 是并列数组，没有逐条锚点；但块通常是对某一条
 * 要点的展开或图示。这里按块标题/正文与要点文本的重合度选插入点（标题词权重更高），
 * 没有可匹配的要点时按块序号均分到要点之间，保证块穿插在列表里而不是堆到段尾。
 *
 * 纯函数，课程页与笔记 Markdown 共用同一顺序，避免两处渲染不一致。
 */
import type { VisualBlock } from './types';

export type SectionLayoutItem =
  | { kind: 'point'; index: number; text: string }
  | { kind: 'blocks'; blocks: VisualBlock[] };

const CJK = /[\u4e00-\u9fff]+/g;
const LATIN = /[a-z0-9]{2,}/g;

/** 文本 → 可比较词元：拉丁词 + 中文二元组（忽略单字，减少噪声匹配） */
function tokens(text: string): Set<string> {
  const lower = text.toLowerCase();
  const out = new Set<string>();
  for (const word of lower.match(LATIN) ?? []) out.add(word);
  for (const chunk of lower.match(CJK) ?? []) {
    for (let i = 0; i + 1 < chunk.length; i++) out.add(chunk.slice(i, i + 2));
  }
  return out;
}

/** 块与要点的重合度：标题命中权重 3，正文权重 1 */
function matchScore(block: VisualBlock, pointTokens: Set<string>): number {
  let score = 0;
  if (block.title) {
    for (const token of tokens(block.title)) if (pointTokens.has(token)) score += 3;
  }
  const body = [block.body ?? '', ...(block.items ?? []), ...(block.headers ?? [])]
    .join(' ')
    .trim();
  if (body) {
    for (const token of tokens(body)) if (pointTokens.has(token)) score += 1;
  }
  return score;
}

/** 均分位置：第 i 个块（0 起）落到要点列表的第几个之后 */
function proportionalIndex(index: number, pointCount: number, blockCount: number): number {
  return Math.min(
    pointCount - 1,
    Math.floor(((index + 1) * (pointCount + 1)) / (blockCount + 1)) - 1,
  );
}

export function layoutSectionPoints(
  points: readonly string[],
  blocks: readonly VisualBlock[],
): SectionLayoutItem[] {
  if (blocks.length === 0) {
    return points.map((text, index) => ({ kind: 'point', index, text }));
  }

  const assigned = new Map<number, VisualBlock[]>();
  const used = new Set<number>();
  let lastIndex = -1;

  blocks.forEach((block, blockIndex) => {
    let target = -1;
    if (points.length > 0) {
      let bestScore = 0;
      points.forEach((point, pointIndex) => {
        if (used.has(pointIndex)) return;
        const score = matchScore(block, tokens(point));
        if (score > bestScore) {
          bestScore = score;
          target = pointIndex;
        }
      });
      if (target < 0) {
        target = Math.max(proportionalIndex(blockIndex, points.length, blocks.length), lastIndex, 0);
      }
      used.add(target);
      lastIndex = Math.max(lastIndex, target);
    }
    const key = target < 0 ? -1 : target;
    assigned.set(key, [...(assigned.get(key) ?? []), block]);
  });

  const items: SectionLayoutItem[] = [];
  const leading = assigned.get(-1);
  if (leading) items.push({ kind: 'blocks', blocks: leading });
  points.forEach((text, index) => {
    items.push({ kind: 'point', index, text });
    const group = assigned.get(index);
    if (group) items.push({ kind: 'blocks', blocks: group });
  });
  return items;
}
