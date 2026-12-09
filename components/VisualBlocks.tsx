/** 可视化块渲染（受限类型，无自由 HTML）：块嵌在分段内，时间段由分段保证 */
import { Fragment, useState } from 'react';
import TimestampLink from './TimestampLink';
import RichText from './RichText';
import type { VisualBlock } from '../lib/summarize/types';

function BlockTitle(props: { children?: string; seconds?: number; onSeek: (s: number) => void }) {
  if (!props.children && props.seconds === undefined) return null;
  return (
    <div className="mb-2 flex items-center gap-2">
      {props.seconds !== undefined && (
        <TimestampLink seconds={props.seconds} onSeek={props.onSeek} />
      )}
      {props.children && (
        <p className="text-[13px] font-medium text-ink dark:text-ink-dark">{props.children}</p>
      )}
    </div>
  );
}

const FRAME =
  'rounded-[10px] border border-line dark:border-line-dark bg-card dark:bg-card-dark p-3 shadow-[0_1px_2px_rgba(15,23,42,0.04)]';

/** 自测卡：答案默认折叠 */
function Quiz(props: { block: VisualBlock }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`${FRAME} bg-brand-soft/40 dark:bg-brand-soft-dark/40`}>
      <p className="text-[13px] font-medium text-ink dark:text-ink-dark">
        {props.block.title ?? '自测'}
      </p>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="mt-2 text-xs text-brand-500 dark:text-brand-300 hover:underline cursor-pointer"
      >
        {open ? '收起答案' : '显示答案'}
      </button>
      {open && (
        <p className="mt-2 text-xs leading-relaxed text-ink-2 dark:text-ink-2-dark">
          <RichText text={props.block.body ?? ''} />
        </p>
      )}
    </div>
  );
}

/** 清单：本地勾选，不落库（只是阅读辅助） */
function Checklist(props: { block: VisualBlock }) {
  const [checked, setChecked] = useState<Record<number, boolean>>({});
  return (
    <div className={FRAME}>
      {props.block.title && (
        <p className="mb-2 text-[13px] font-medium text-ink dark:text-ink-dark">
          {props.block.title}
        </p>
      )}
      <ul className="space-y-1.5">
        {(props.block.items ?? []).map((it, i) => (
          <li key={i}>
            <label className="flex items-start gap-2 text-xs text-ink-2 dark:text-ink-2-dark cursor-pointer">
              <input
                type="checkbox"
                checked={!!checked[i]}
                onChange={(e) => setChecked((v) => ({ ...v, [i]: e.target.checked }))}
                className="mt-[2px] h-3.5 w-3.5 shrink-0 accent-[var(--brand-500,#6366f1)]"
              />
              <span className={checked[i] ? 'line-through opacity-60' : ''}>
                <RichText text={it} />
              </span>
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Block(props: { block: VisualBlock; onSeek: (s: number) => void }) {
  const { block, onSeek } = props;
  const title = (
    <BlockTitle seconds={block.time} onSeek={onSeek}>
      {block.title}
    </BlockTitle>
  );

  switch (block.type) {
    case 'timeline':
      return (
        <div className={FRAME}>
          {title}
          <ul className="space-y-2 border-l border-brand-500/40 pl-3">
            {(block.items ?? []).map((it, i) => (
              <li key={i} className="relative text-xs text-ink-2 dark:text-ink-2-dark">
                <span className="absolute -left-[15px] top-[6px] h-1.5 w-1.5 rounded-full bg-brand-500" />
                <RichText text={it} />
              </li>
            ))}
          </ul>
        </div>
      );
    case 'steps':
      return (
        <div className={FRAME}>
          {title}
          <ol className="space-y-2">
            {(block.items ?? []).map((it, i) => (
              <li key={i} className="flex items-start gap-2 text-xs text-ink-2 dark:text-ink-2-dark">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand-soft dark:bg-brand-soft-dark font-mono text-[11px] text-brand-500 dark:text-brand-300">
                  {i + 1}
                </span>
                <span className="pt-[2px]">
                  <RichText text={it} />
                </span>
              </li>
            ))}
          </ol>
        </div>
      );
    case 'flow':
      return (
        <div className={FRAME}>
          {title}
          <div className="flex flex-wrap items-center gap-1.5">
            {(block.items ?? []).map((it, i, arr) => (
              <Fragment key={i}>
                <span className="rounded-lg border border-brand-500/40 bg-brand-soft/60 dark:bg-brand-soft-dark/60 px-2 py-1 text-xs text-ink dark:text-ink-dark">
                  <RichText text={it} />
                </span>
                {i < arr.length - 1 && (
                  <span className="text-brand-500 dark:text-brand-300" aria-hidden>
                    →
                  </span>
                )}
              </Fragment>
            ))}
          </div>
        </div>
      );
    case 'compare': {
      const rows = Math.max(block.left?.length ?? 0, block.right?.length ?? 0);
      return (
        <div className={FRAME}>
          {title}
          <div className="grid grid-cols-2 gap-x-3 gap-y-2">
            {Array.from({ length: rows }, (_, i) => (
              <Fragment key={i}>
                <span className="rounded-lg bg-surface-2 dark:bg-surface-2-dark px-2 py-1 text-xs text-ink-2 dark:text-ink-2-dark">
                  {block.left?.[i] ?? ''}
                </span>
                <span className="rounded-lg bg-brand-soft dark:bg-brand-soft-dark px-2 py-1 text-xs text-ink dark:text-ink-dark">
                  {block.right?.[i] ?? ''}
                </span>
              </Fragment>
            ))}
          </div>
        </div>
      );
    }
    case 'table':
      return (
        <div className={FRAME}>
          {title}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr>
                  {(block.headers ?? []).map((h, i) => (
                    <th
                      key={i}
                      className="border-b border-line dark:border-line-dark px-2 py-1 text-left font-medium text-ink dark:text-ink-dark"
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(block.rows ?? []).map((row, i) => (
                  <tr key={i} className="odd:bg-surface-2/50 dark:odd:bg-surface-2-dark/50">
                    {row.map((cell, j) => (
                      <td
                        key={j}
                        className="px-2 py-1 text-ink-2 dark:text-ink-2-dark"
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      );
    case 'callout':
      return (
        <div className="rounded-[10px] border-l-[3px] border-brand-500 bg-brand-soft/60 dark:bg-brand-soft-dark/60 p-3">
          {title}
          <p className="text-xs leading-relaxed text-ink-2 dark:text-ink-2-dark">
            <RichText text={block.body ?? ''} />
          </p>
        </div>
      );
    case 'term':
      return (
        <div className={FRAME}>
          {block.title && (
            <p className="text-[13px] font-semibold text-ink dark:text-ink-dark">{block.title}</p>
          )}
          <p className="mt-1 text-xs leading-relaxed text-ink-2 dark:text-ink-2-dark">
            <RichText text={block.body ?? ''} />
          </p>
        </div>
      );
    case 'code':
      return (
        <div className="rounded-[10px] border border-line dark:border-line-dark overflow-hidden">
          {(block.title || block.lang) && (
            <p className="border-b border-line dark:border-line-dark px-3 py-1.5 font-mono text-[11px] text-ink-3 dark:text-ink-3-dark">
              {block.title ?? block.lang}
            </p>
          )}
          <pre className="overflow-x-auto p-3 text-[11px] leading-relaxed text-ink dark:text-ink-dark">
            {block.body}
          </pre>
        </div>
      );
    case 'quiz':
      return <Quiz block={block} />;
    case 'checklist':
      return <Checklist block={block} />;
    default:
      return null;
  }
}

export default function VisualBlocks(props: {
  blocks: VisualBlock[];
  onSeek: (seconds: number) => void;
}) {
  if (props.blocks.length === 0) return null;
  // 间距交给调用方（课程分段用分隔线，笔记预览用正文段间隔），块本身只负责排版
  return (
    <div className="space-y-2">
      {props.blocks.map((b, i) => (
        <Block key={i} block={b} onSeek={props.onSeek} />
      ))}
    </div>
  );
}
