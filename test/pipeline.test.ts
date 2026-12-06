import { describe, expect, it } from 'vitest';
import { validateResult } from '../lib/summarize';
import { chunkSignature, summarize } from '../lib/summarize/pipeline';

const DURATION = 600; // 10:00

function baseRaw(extra?: Record<string, unknown>) {
  return {
    outline: [{ title: '导论', time: '00:10' }],
    sections: [{ title: '进程概念', start: '00:00', end: '05:00', points: ['要点'] }],
    keyPoints: [{ point: 'PCB', explanation: '进程控制块', time: '01:40' }],
    ...extra,
  };
}

describe('validateResult extensions / caveats', () => {
  it('正常解析：保留合法条目', () => {
    const r = validateResult(
      baseRaw({
        extensions: [{ title: '协程', detail: '用户态轻量线程' }],
        caveats: [
          { title: '误区', detail: '说明' },
          { title: '建议', detail: '实践' },
        ],
      }),
      DURATION,
    );
    expect(r).not.toBeNull();
    expect(r!.extensions).toEqual([{ title: '协程', detail: '用户态轻量线程' }]);
    expect(r!.caveats).toEqual([
      { title: '误区', detail: '说明' },
      { title: '建议', detail: '实践' },
    ]);
  });

  it('字段缺失 → 默认 []（兼容旧缓存结果）', () => {
    const r = validateResult(baseRaw(), DURATION);
    expect(r!.extensions).toEqual([]);
    expect(r!.caveats).toEqual([]);
  });

  it('字段非数组 → 默认 []', () => {
    const r = validateResult(
      baseRaw({ extensions: 'oops', caveats: 42 }),
      DURATION,
    );
    expect(r!.extensions).toEqual([]);
    expect(r!.caveats).toEqual([]);
  });

  it('坏条目丢弃：title/detail 缺失、非字符串或空白', () => {
    const r = validateResult(
      baseRaw({
        extensions: [
          { title: '合法', detail: '保留' },
          { title: '', detail: '空标题' },
          { title: '   ', detail: '空白标题' },
          { title: '缺 detail' },
          { detail: '缺 title' },
          { title: 1, detail: '非字符串' },
          { title: 'detail 空白', detail: '  ' },
          'not-an-object',
          null,
        ],
      }),
      DURATION,
    );
    expect(r!.extensions).toEqual([{ title: '合法', detail: '保留' }]);
  });

  it('超长裁剪：title ≤ 60 字，detail ≤ 300 字', () => {
    const r = validateResult(
      baseRaw({
        caveats: [{ title: 't'.repeat(100), detail: 'd'.repeat(400) }],
      }),
      DURATION,
    );
    expect(r!.caveats[0].title).toHaveLength(60);
    expect(r!.caveats[0].detail).toHaveLength(300);
  });
});

describe('validateResult 时间戳越界校验（回归）', () => {
  it('outline / sections / keyPoints 的越界时间戳处理不受影响', () => {
    const r = validateResult(
      {
        outline: [
          { title: '合法', time: '09:59' },
          { title: '越界', time: '10:01' },
          { title: '负值', time: -1 },
        ],
        sections: [
          { title: 's1', start: '00:00', end: '10:00', points: [] },
          { title: '越界段', start: '11:00', end: '12:00', points: [] },
        ],
        keyPoints: [
          { point: 'k1', explanation: '', time: '10:00' },
          { point: 'k2', explanation: '', time: '10:01' },
        ],
      },
      DURATION,
    );
    expect(r).not.toBeNull();
    expect(r!.outline).toEqual([{ title: '合法', time: 599 }]);
    expect(r!.sections.map((s) => s.title)).toEqual(['s1']);
    expect(r!.keyPoints).toEqual([
      { point: 'k1', explanation: '', time: 600 },
      { point: 'k2', explanation: '' },
    ]);
    // 新字段在旧结构数据上默认 []
    expect(r!.extensions).toEqual([]);
    expect(r!.caveats).toEqual([]);
  });

  it('outline 与 sections 全空 → null（触发修复重试）', () => {
    expect(
      validateResult({ outline: [], sections: [], keyPoints: [] }, DURATION),
    ).toBeNull();
    expect(validateResult('not-json-object', DURATION)).toBeNull();
  });
});

describe('validateResult 可视化块（Q18）', () => {
  it('块嵌在分段内；越界时间 / 未知类型 / 缺字段的块丢弃', () => {
    const r = validateResult(
      {
        outline: [{ title: '导论', time: '00:10' }],
        sections: [
          {
            title: '需求流程',
            start: '01:00',
            end: '03:00',
            points: ['a'],
            blocks: [
              { type: 'steps', title: '流程', time: '02:00', items: ['提需求', '排期'] },
              { type: 'steps', time: '05:00', items: ['越界'] },
              { type: 'mermaid', items: ['x'] },
              { type: 'compare', left: ['A'], right: ['B'] },
              { type: 'code', lang: 'ts', body: 'const a = 1;' },
              { type: 'term', title: 'T', body: '解释' },
              { type: 'callout', body: '结论' },
            ],
          },
        ],
        keyPoints: [],
      },
      DURATION,
    );
    expect(r).not.toBeNull();
    const blocks = r!.sections[0].blocks!;
    // 每段上限 4：最后的 callout 被截断
    expect(blocks.map((b) => b.type)).toEqual(['steps', 'compare', 'code', 'term']);
    expect(blocks[0]).toEqual({
      type: 'steps',
      title: '流程',
      time: 120,
      items: ['提需求', '排期'],
    });
  });

  it('新类型：flow / table / quiz / checklist 解析与清洗', () => {
    const r = validateResult(
      {
        outline: [{ title: 'o', time: '00:01' }],
        sections: [
          {
            title: 's',
            start: '00:00',
            end: '10:00',
            points: [],
            blocks: [
              { type: 'flow', title: 'F', items: ['需求', '设计', '上线'] },
              { type: 'flow', items: ['只有一个节点'] },
              {
                type: 'table',
                title: 'T',
                headers: ['方案', '成本'],
                rows: [
                  ['A', '低'],
                  ['B', '高', '多出来的列'],
                ],
              },
              { type: 'quiz', title: 'Q', body: 'A' },
              { type: 'checklist', title: 'C', items: ['检查日志'] },
            ],
          },
        ],
        keyPoints: [],
      },
      DURATION,
    );
    const blocks = r!.sections[0].blocks!;
    expect(blocks.map((b) => b.type)).toEqual(['flow', 'table', 'quiz', 'checklist']);
    expect(blocks[0].items).toEqual(['需求', '设计', '上线']);
    // 列数不匹配的行被丢弃
    expect(blocks[1].headers).toEqual(['方案', '成本']);
    expect(blocks[1].rows).toEqual([['A', '低']]);
  });

  it('每个分段最多 4 块；无块时省略字段', () => {
    const make = (n: number) => ({
      outline: [{ title: 'o', time: '00:01' }],
      sections: [
        {
          title: 's',
          start: '00:00',
          end: '10:00',
          points: [],
          blocks: Array.from({ length: n }, (_, i) => ({
            type: 'callout',
            body: `b${i}`,
          })),
        },
      ],
      keyPoints: [],
    });
    expect(validateResult(make(5), DURATION)!.sections[0].blocks).toHaveLength(4);
    expect(validateResult(make(0), DURATION)!.sections[0].blocks).toBeUndefined();
  });
});

describe('分块检查点（SW 被杀后续跑）', () => {
  it('resume 命中时跳过对应分段的模型调用', async () => {
    const mapCalls: string[] = [];
    const cues = Array.from({ length: 80 }, (_, i) => ({
      start: i,
      end: i + 1,
      text: '第' + i + '段内容，讲一个可以切块的知识点，长度足够触发多块。'.repeat(4),
    }));
    const budget = 200;
    const sig = chunkSignature(cues, 80, budget, 'm', '');
    const json = JSON.stringify({
      outline: [{ title: 'o', time: '00:00' }],
      sections: [],
      keyPoints: [],
    });
    const fetchImpl = (async (_u: string, init: { body: string }) => {
      const body = init.body || '';
      if (body.includes('"stream":true')) {
        const payload =
          'data: ' +
          JSON.stringify({ choices: [{ delta: { content: json } }] }) +
          '\n\ndata: [DONE]\n\n';
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      mapCalls.push(body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '段落摘要' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as never;

    const events: Array<{ type: string; preview?: string }> = [];
    const r = await summarize({
      cues,
      duration: 80,
      videoTitle: 'T',
      partTitle: '',
      llm: { baseURL: 'http://x', apiKey: 'k', model: 'm' },
      contextBudget: budget,
      resume: { signature: sig, summaries: new Map([[0, '已完成的第0段摘要']]) },
      onProgress: (e) => events.push(e as { type: string; preview?: string }),
      fetchImpl,
    });
    expect(r.sections.length).toBe(0);
    // 第 0 块复用了检查点，没有再次请求模型
    expect(events.some((e) => e.type === 'chunk-done' && e.preview === '已从断点恢复')).toBe(true);
    expect(mapCalls.every((b) => !b.includes('第0段内容'))).toBe(true);
  });
});
