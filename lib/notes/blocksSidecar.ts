/**
 * 可视化块 sidecar：`<同 stem>.blocks.json` 保存 `{ version, blocks }`。
 * 正文 Markdown 保持干净；sidecar 可选，缺失时按「没有可视化块」处理。
 */
import type { VisualBlock } from '../summarize/types';

export const BLOCKS_SIDECAR_VERSION = 1;

/** 由主笔记文件路径推导 sidecar 路径（`.md` 换成 `.blocks.json`） */
export function blocksSidecarPath(path: readonly string[]): string[] {
  const segments = [...path];
  const last = segments.pop();
  if (last === undefined) throw new Error('笔记路径不能为空');
  const stem = last.endsWith('.md') ? last.slice(0, -'.md'.length) : last;
  segments.push(`${stem}.blocks.json`);
  return segments;
}

export function serializeBlocksSidecar(blocks: VisualBlock[]): string {
  return `${JSON.stringify({ version: BLOCKS_SIDECAR_VERSION, blocks }, null, 2)}\n`;
}

/**
 * 解析 sidecar。兼容历史裸数组；无法识别时返回 undefined
 * （读取方按缺省处理，写入方负责覆盖成合法结构）。
 */
export function parseBlocksSidecar(text: string): VisualBlock[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed as VisualBlock[];
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'blocks' in parsed &&
      Array.isArray(parsed.blocks)
    ) {
      return parsed.blocks as VisualBlock[];
    }
    return undefined;
  } catch {
    return undefined;
  }
}
