/**
 * 正文内容摘要：覆盖正文 + 插件保留的 frontmatter 键 + blocks，
 * **不包含**未知 frontmatter 键（外部工具加的字段变化不触发冲突），
 * 也不包含 contentHash 自身（自引用）。
 *
 * 保存前用它做 CAS：`rev` 相同但正文/blocks 被外部改过时也能发现冲突。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { VisualBlock } from '../summarize/types';
import {
  NOTE_FRONTMATTER_KEYS,
  type NoteFrontmatterMeta,
} from './frontmatter';

const HASHED_KEYS = NOTE_FRONTMATTER_KEYS.filter((key) => key !== 'contentHash');
/**
 * 溯源键晚于文件格式加入：旧文件的 contentHash 里没有这两段。
 * 为兼容已存在的笔记（否则每次保存都被判成「外部改过」），老键继续保持
 * 「缺失也计入 null」的旧序列化，新键只在有值时追加。
 */
const LATE_KEYS = ['modelId', 'reasoningEffort'] as const;
const LEGACY_HASHED_KEYS = HASHED_KEYS.filter(
  (key) => key !== 'modelId' && key !== 'reasoningEffort',
);

/** 稳定序列化：对象键排序、undefined 与 null 等价 */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface ContentHashInput {
  meta: Partial<NoteFrontmatterMeta>;
  body: string;
  /** 空数组与未提供等价（没有 sidecar） */
  blocks?: VisualBlock[];
}

/** 计算内容摘要（sha256 hex） */
export function computeContentHash(input: ContentHashInput): string {
  const meta: Record<string, unknown> = { ...input.meta };
  const parts = LEGACY_HASHED_KEYS.map(
    (key) => `${key}=${canonicalJson(meta[key])}`,
  );
  for (const key of LATE_KEYS) {
    if (meta[key] !== undefined) parts.push(`${key}=${canonicalJson(meta[key])}`);
  }
  parts.push(`body=${canonicalJson(input.body)}`);
  parts.push(`blocks=${canonicalJson(input.blocks?.length ? input.blocks : null)}`);
  return bytesToHex(sha256(new TextEncoder().encode(parts.join('\n'))));
}
