/**
 * 课程分段的正文要点：按 layoutSectionPoints 的顺序把可视化块穿插在
 * 对应的要点之后，而不是整段列表结束后再统一堆块。
 */
import RichText from './RichText';
import VisualBlocks from './VisualBlocks';
import { layoutSectionPoints } from '../lib/summarize/blocksLayout';
import type { VisualBlock } from '../lib/summarize/types';

export default function SectionPoints(props: {
  points: string[];
  blocks?: VisualBlock[];
  onSeek: (seconds: number) => void;
}) {
  const items = layoutSectionPoints(props.points, props.blocks ?? []);
  const groups: { points: string[]; block?: VisualBlock[] }[] = [];
  for (const item of items) {
    if (item.kind === 'point') {
      const last = groups[groups.length - 1];
      if (last && !last.block) last.points.push(item.text);
      else groups.push({ points: [item.text] });
    } else {
      groups.push({ points: [], block: item.blocks });
    }
  }

  return (
    <div className="space-y-3 text-[14px] leading-[1.75]">
      {groups.map((group, i) =>
        group.block ? (
          <VisualBlocks key={i} blocks={group.block} onSeek={props.onSeek} />
        ) : (
          <ul
            key={i}
            className="list-disc space-y-1.5 pl-5 marker:text-ink-3 dark:marker:text-ink-3-dark text-ink-2 dark:text-ink-2-dark"
          >
            {group.points.map((p, j) => (
              <li key={j}>
                <RichText text={p} />
              </li>
            ))}
          </ul>
        ),
      )}
    </div>
  );
}
