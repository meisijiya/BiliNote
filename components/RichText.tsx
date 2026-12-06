/** 行内富文本：把 **重点**、==高亮==、`代码` 渲染成带颜色的片段（不引入 HTML） */
import { Fragment } from 'react';

const TOKEN_RE = /(\*\*[^*]+\*\*|==[^=]+==|`[^`]+`)/g;

export default function RichText(props: { text: string }) {
  const parts = props.text.split(TOKEN_RE).filter((s) => s !== '');
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('**') && part.endsWith('**')) {
          return (
            <strong key={i} className="font-semibold text-brand-600 dark:text-brand-300">
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith('==') && part.endsWith('==')) {
          return (
            <mark
              key={i}
              className="rounded bg-amber-200/70 px-0.5 text-ink dark:bg-amber-300/30 dark:text-ink-dark"
            >
              {part.slice(2, -2)}
            </mark>
          );
        }
        if (part.startsWith('`') && part.endsWith('`')) {
          return (
            <code
              key={i}
              className="rounded bg-surface-2 dark:bg-surface-2-dark px-1 py-0.5 font-mono text-[0.92em]"
            >
              {part.slice(1, -1)}
            </code>
          );
        }
        return <Fragment key={i}>{part}</Fragment>;
      })}
    </>
  );
}
