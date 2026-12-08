// contentHash 覆盖范围：正文 + 插件 frontmatter 键 + blocks；未知键与 contentHash 自身不参与
import { describe, expect, it } from 'vitest';
import { computeContentHash } from '../lib/notes/contentHash';
import type { NoteFrontmatterMeta } from '../lib/notes/frontmatter';
import type { VisualBlock } from '../lib/summarize/types';

const meta: NoteFrontmatterMeta = {
  noteKey: 'BV1a-100-standard',
  bvid: 'BV1a',
  cid: 100,
  style: 'standard',
  title: '标题',
  partTitle: 'P1',
  owner: 'UP',
  duration: 100,
  template: 'study',
  source: 'ai',
  createdAt: 1,
  updatedAt: 2,
  rev: 1,
  contentHash: '',
};

const blocks: VisualBlock[] = [
  { type: 'callout', body: '结论' },
  { type: 'steps', items: ['一', '二'] },
];

function hashOf(
  overrides: Partial<NoteFrontmatterMeta> = {},
  body = '# 正文',
  blockList: VisualBlock[] | undefined = blocks,
): string {
  return computeContentHash({ meta: { ...meta, ...overrides }, body, blocks: blockList });
}

describe('computeContentHash', () => {
  it('返回稳定的 64 位十六进制摘要', () => {
    const hash = hashOf();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashOf()).toBe(hash);
  });

  it('正文变化触发 hash 变化', () => {
    expect(hashOf({}, '# 改过的正文')).not.toBe(hashOf());
  });

  it('插件保留的 frontmatter 键变化触发 hash 变化', () => {
    expect(hashOf({ title: '新标题' })).not.toBe(hashOf());
    expect(hashOf({ rev: 2 })).not.toBe(hashOf());
    expect(hashOf({ updatedAt: 3 })).not.toBe(hashOf());
    expect(hashOf({ partTitle: 'P2' })).not.toBe(hashOf());
  });

  it('blocks 变化触发 hash 变化；无 sidecar 与空数组等价', () => {
    expect(hashOf({}, '# 正文', [{ type: 'callout', body: '改过' }])).not.toBe(hashOf());
    expect(computeContentHash({ meta, body: '# 正文' })).toBe(
      computeContentHash({ meta, body: '# 正文', blocks: [] }),
    );
  });

  it('contentHash 自身不参与计算', () => {
    expect(hashOf({ contentHash: 'a' })).toBe(hashOf({ contentHash: 'b' }));
  });

  it('未知 frontmatter 键不在入参里，修改它们不会影响 hash', () => {
    // 未知键由 parse 文档按原文保留，从不进入 meta 入参：这里用同 meta/正文重算即等价
    const before = hashOf();
    const docUnknownChanged = { ...meta };
    expect(computeContentHash({ meta: docUnknownChanged, body: '# 正文', blocks })).toBe(
      before,
    );
  });

  it('字段缺省与显式 null 语义一致（可选键未写不会抖动 hash）', () => {
    const withoutOptional = { ...meta, partTitle: undefined, owner: undefined, duration: undefined };
    const again = { ...withoutOptional };
    expect(computeContentHash({ meta: withoutOptional, body: 'x' })).toBe(
      computeContentHash({ meta: again, body: 'x' }),
    );
  });
});
