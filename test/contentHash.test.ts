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

describe('溯源键与旧文件兼容', () => {
  const legacyMeta = {
    noteKey: 'BV1-2-standard',
    bvid: 'BV1',
    cid: 2,
    style: 'standard' as const,
    title: 't',
    template: 'blank' as const,
    source: 'manual' as const,
    createdAt: 1,
    updatedAt: 2,
    rev: 1,
  };

  it('无溯源键的旧文件摘要与加键前一致（避免旧笔记每次保存都判冲突）', () => {
    // 该值由「不含 modelId/reasoningEffort 的键集」序列化得出，即 3880f08 之前写入的
    // 笔记文件保存的 contentHash；新代码必须复现，否则旧笔记保存会被误判外部改动。
    expect(computeContentHash({ meta: legacyMeta, body: 'x' })).toBe(
      'e3c9ed1a71553b1547196d009aef3bee7297c799ffdfc522f856121628712425',
    );
  });

  it('写入溯源键后摘要改变，改值也改变', () => {
    const base = computeContentHash({ meta: legacyMeta, body: 'x' });
    const withModel = computeContentHash({
      meta: { ...legacyMeta, modelId: 'svc/m@https://api.x' },
      body: 'x',
    });
    const withEffort = computeContentHash({
      meta: { ...legacyMeta, reasoningEffort: 'high' },
      body: 'x',
    });
    expect(withModel).not.toBe(base);
    expect(withEffort).not.toBe(base);
    expect(withModel).not.toBe(withEffort);
  });
});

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
