import { describe, expect, it } from 'vitest';
import { layoutSectionPoints } from '../lib/summarize/blocksLayout';

const callout = (title: string, body = '') =>
  ({ type: 'callout' as const, title, body });

describe('layoutSectionPoints：块穿插在要点之间', () => {
  it('没有块时保持要点原顺序', () => {
    const items = layoutSectionPoints(['a', 'b'], []);
    expect(items).toEqual([
      { kind: 'point', index: 0, text: 'a' },
      { kind: 'point', index: 1, text: 'b' },
    ]);
  });

  it('标题与要点重合时插在该要点之后，而不是段尾', () => {
    const items = layoutSectionPoints(
      ['先说缓存命中', '再讲并发控制', '最后总结'],
      [callout('缓存', '命中率取决于工作集')],
    );
    expect(items.map((i) => i.kind)).toEqual(['point', 'blocks', 'point', 'point']);
    expect(items[1].kind === 'blocks' && items[1].blocks[0].title).toBe('缓存');
  });

  it('无匹配时按序号均分，单个块落在列表中间', () => {
    const items = layoutSectionPoints(['甲', '乙', '丙'], [callout('无关标题')]);
    expect(items.map((i) => i.kind)).toEqual(['point', 'point', 'blocks', 'point']);
  });

  it('要点为空时块作为前导内容', () => {
    const items = layoutSectionPoints([], [callout('结论')]);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('blocks');
  });

  it('多个块保持原顺序且不重复占用同一要点', () => {
    const items = layoutSectionPoints(
      ['缓存一致性', '并发控制', '锁粒度'],
      [callout('缓存'), callout('锁')],
    );
    const blocks = items.filter((i) => i.kind === 'blocks') as Extract<
      (typeof items)[number],
      { kind: 'blocks' }
    >[];
    expect(blocks.map((b) => b.blocks[0].title)).toEqual(['缓存', '锁']);
    expect(blocks).toHaveLength(2);
  });
});
