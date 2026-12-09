import { describe, expect, it } from 'vitest';
import {
  analysisToMarkdown,
  blocksToMarkdown,
  splitContentByBlocks,
  stripBlocksFromContent,
  syncMarkdown,
  type AnalysisResult,
} from '../lib/summarize';

function makeResult(patch?: Partial<AnalysisResult>): AnalysisResult {
  return {
    outline: [{ title: '进程与线程', time: 755 }],
    sections: [
      { title: '进程概念', start: 0, end: 300, points: ['进程是资源分配的最小单位'] },
    ],
    keyPoints: [{ point: 'PCB', explanation: '进程控制块，保存进程状态', time: 100 }],
    extensions: [{ title: '协程', detail: '用户态轻量线程，切换成本更低' }],
    caveats: [{ title: '混淆进程与线程', detail: '线程是调度单位，进程是资源单位' }],
    ...patch,
  };
}

const fullMeta = {
  videoTitle: '操作系统课程',
  partLabel: 'P2 进程管理',
  owner: '张三',
  url: 'https://www.bilibili.com/BV1xx?p=2',
  generatedAt: new Date(2026, 6, 20, 9, 5),
};

describe('analysisToMarkdown 元信息头', () => {
  it('有 meta：文档顶部渲染引用块（视频 / UP 主与链接 / 生成时间）', () => {
    const md = analysisToMarkdown(makeResult(), fullMeta);
    expect(md.startsWith('> 视频：操作系统课程 · P2 进程管理\n')).toBe(true);
    expect(md).toContain('> UP 主：张三 ｜ 链接：https://www.bilibili.com/BV1xx?p=2\n');
    expect(md).toContain('> 生成于 2026-07-20 09:05\n');
    // 头部之后才是正文
    expect(md.indexOf('## 课程大纲')).toBeGreaterThan(md.indexOf('> 生成于'));
  });

  it('meta 缺字段：省略对应段（无 UP 主则只渲染链接；无分P则第一行无后缀）', () => {
    const md = analysisToMarkdown(makeResult(), {
      videoTitle: '单P视频',
      url: 'https://www.bilibili.com/BV1yy',
    });
    expect(md).toContain('> 视频：单P视频\n');
    expect(md).not.toContain('单P视频 ·');
    expect(md).toContain('> 链接：https://www.bilibili.com/BV1yy\n');
    expect(md).not.toContain('UP 主');
    expect(md).not.toContain('生成于');
  });

  it('meta 只有 UP 主（无链接）：渲染 UP 主段且无分隔符', () => {
    const md = analysisToMarkdown(makeResult(), {
      videoTitle: 'v',
      owner: '李四',
    });
    expect(md).toContain('> UP 主：李四\n');
    expect(md).not.toContain('｜');
  });

  it('无 meta：输出与旧版一致（无引用块，直接正文）', () => {
    const md = analysisToMarkdown(makeResult());
    expect(md.startsWith('## 课程大纲')).toBe(true);
    expect(md).not.toContain('> ');
  });
});

describe('analysisToMarkdown 拓展知识 / 注意事项', () => {
  it('渲染两个新板块：- **{title}**：{detail}，位于重点难点之后', () => {
    const md = analysisToMarkdown(makeResult());
    expect(md).toContain('## 拓展知识\n\n- **协程**：用户态轻量线程，切换成本更低\n');
    expect(md).toContain('## 注意事项\n\n- **混淆进程与线程**：线程是调度单位，进程是资源单位\n');
    expect(md.indexOf('## 拓展知识')).toBeGreaterThan(md.indexOf('## 重点 / 难点'));
    expect(md.indexOf('## 注意事项')).toBeGreaterThan(md.indexOf('## 拓展知识'));
  });

  it('空数组：省略对应板块', () => {
    const md = analysisToMarkdown(makeResult({ extensions: [], caveats: [] }));
    expect(md).not.toContain('拓展知识');
    expect(md).not.toContain('注意事项');
    // 其余板块不受影响
    expect(md).toContain('## 课程大纲');
    expect(md).toContain('## 重点 / 难点');
  });

  it('rawMarkdown 降级：有 meta 时同样补元信息头', () => {
    const md = analysisToMarkdown(
      makeResult({ rawMarkdown: '模型原文输出' }),
      fullMeta,
    );
    expect(md.startsWith('> 视频：操作系统课程 · P2 进程管理\n')).toBe(true);
    expect(md).toContain('模型原文输出');
  });
});

describe('笔记引言与块的穿插', () => {
  it('引言带上模型与思考程度（缺省标注跟随模型配置）', () => {
    const md = analysisToMarkdown(
      makeResult(),
      {
        videoTitle: '操作系统课程',
        modelId: '我的服务/gpt-4o@https://api.example.com',
        reasoningEffort: 'high',
      },
    );
    expect(md).toContain('> 模型：我的服务/gpt-4o@https://api.example.com ｜ 思考：高');

    const follow = analysisToMarkdown(makeResult(), {
      videoTitle: '操作系统课程',
      modelId: 'svc/model@https://api.x',
    });
    expect(follow).toContain('思考：跟随模型配置');
  });

  it('块按要点匹配插在列表中间，而不是整段结束后', () => {
    const md = analysisToMarkdown(
      makeResult({
        sections: [
          {
            title: 'S',
            start: 0,
            end: 60,
            points: ['先看缓存命中', '再看并发控制'],
            blocks: [{ type: 'callout', title: '缓存', body: '命中率取决于工作集' }],
          },
        ],
      }),
    );
    const first = md.indexOf('- 先看缓存命中');
    const block = md.indexOf('命中率取决于工作集');
    const second = md.indexOf('- 再看并发控制');
    expect(first).toBeGreaterThan(-1);
    expect(block).toBeGreaterThan(first);
    expect(block).toBeLessThan(second);
  });
});

describe('analysisToMarkdown 可视化块导出安全', () => {
  it('表格单元格转义竖线与换行，行不被拆列', () => {
    const md = blocksToMarkdown([
      {
        type: 'table',
        headers: ['方案', '说明'],
        rows: [['A|B', '第一行\n第二行']],
      },
    ]);
    expect(md).toContain('A\\|B');
    expect(md).not.toContain('A|B');
    expect(md).toContain('第一行 第二行');
  });

  it('代码块含三反引号时使用更长围栏，不提前闭合', () => {
    const md = blocksToMarkdown([
      { type: 'code', lang: 'md', body: '```js\nconst a=1\n```' },
    ]);
    expect(md).toContain('````md');
    expect(md).toContain('````');
  });

  it('可视化块穿插在所属分段正文之后，不再堆到文末', () => {
    const md = analysisToMarkdown(
      makeResult({
        sections: [
          {
            title: 'S',
            start: 0,
            end: 60,
            points: ['要点'],
            blocks: [{ type: 'callout', title: '结论', body: '记住这一点' }],
          },
        ],
      }),
    );
    expect(md).toContain('要点');
    expect(md).toContain('记住这一点');
    expect(md).not.toContain('## 可视化块');
    // 块在分段标题之后、下一个一级章节之前
    expect(md.indexOf('记住这一点')).toBeGreaterThan(md.indexOf('要点'));
    expect(md.indexOf('记住这一点')).toBeLessThan(md.indexOf('## 重点'));
  });

  it('splitContentByBlocks 把内联块切回原位，供 VisualBlocks 渲染', () => {
    const blocks = [
      { type: 'callout' as const, title: '结论', body: '记住这一点' },
      { type: 'steps' as const, title: '步骤', items: ['先装依赖', '再构建'] },
    ];
    const md = [
      '## 分段总结',
      '',
      '### S（00:00 - 01:00）',
      '',
      '- 要点',
      '- **结论**：记住这一点',
      '',
      '### T（01:00 - 02:00）',
      '',
      '- 第二段',
      '- **步骤**：先装依赖 → 再构建',
      '',
      '## 重点 / 难点',
      '',
    ].join('\n');

    const segments = splitContentByBlocks(md, blocks);
    expect(segments).toBeDefined();
    expect(segments!.map((s) => s.blocks.length)).toEqual([1, 1, 0]);
    expect(segments![0].markdown).toContain('- 要点');
    expect(segments![0].markdown).not.toContain('记住这一点');
    expect(segments![1].markdown).toContain('### T');
    expect(segments![2].markdown).toContain('## 重点 / 难点');
  });

  it('块数组顺序与正文顺序不一致时仍按文档位置切段（不回落到文末）', () => {
    const blocks = [
      { type: 'callout' as const, title: '结论', body: '结论内容' },
      { type: 'callout' as const, title: '前提', body: '前提内容' },
    ];
    const md = [
      '# 笔记',
      '',
      '- **前提**：前提内容',
      '',
      '- 中间要点',
      '',
      '- **结论**：结论内容',
      '',
    ].join('\n');

    const segments = splitContentByBlocks(md, blocks);
    expect(segments).toBeDefined();
    const titles = segments!
      .filter((s) => s.blocks.length > 0)
      .map((s) => s.blocks[0].title);
    expect(titles).toEqual(['前提', '结论']);
    expect(segments!.at(-1)!.blocks).toEqual([]);
  });

  it('布局把后一个块排到前面时，Markdown 与切段结果仍一致', () => {
    const result = makeResult({
      sections: [
        {
          title: 'S',
          start: 0,
          end: 60,
          points: ['先讲前提条件', '中间过渡', '最后给结论'],
          blocks: [
            { type: 'callout', title: '结论', body: '结论内容' },
            { type: 'callout', title: '前提', body: '前提内容' },
          ],
        },
      ],
    });
    const blocks = result.sections[0].blocks!;
    const md = analysisToMarkdown(result);
    // 块 B（前提）匹配第 1 条要点，排在块 A（结论）前面
    expect(md.indexOf('前提内容')).toBeLessThan(md.indexOf('结论内容'));

    const segments = splitContentByBlocks(md, blocks);
    expect(segments).toBeDefined();
    const titles = segments!
      .filter((s) => s.blocks.length > 0)
      .map((s) => s.blocks[0].title);
    expect(titles).toEqual(['前提', '结论']);
  });

  it('块文本找不到时 splitContentByBlocks 返回 undefined（旧笔记回落到整体剥离）', () => {
    expect(splitContentByBlocks('- 要点\n', [{ type: 'callout', body: '不存在' }])).toBeUndefined();
    expect(splitContentByBlocks('- 要点\n', [])).toBeUndefined();
  });

  it('旧笔记内联块在展示时被移除，避免与 VisualBlocks 重复', () => {
    const blocks = [
      { type: 'callout' as const, title: '结论', body: '记住这一点' },
      { type: 'steps' as const, title: '步骤', items: ['先装依赖', '再构建'] },
    ];
    const legacy = ['# 笔记', '', '- 要点', ...blocks.flatMap((b) => (b.type === 'callout' ? ['- **结论**：记住这一点'] : ['- **步骤**：先装依赖 → 再构建'])), ''].join('\n');
    const stripped = stripBlocksFromContent(legacy, blocks);
    expect(stripped).toContain('- 要点');
    expect(stripped).not.toContain('记住这一点');
    expect(stripped).not.toContain('先装依赖');
  });

  it('找不到完整块片段时保持原样', () => {
    const md = '- 用户手写的 **结论**：记住这一点';
    expect(stripBlocksFromContent(md, [{ type: 'callout', title: '结论', body: '记住这一点' }])).toBe(md);
  });

  it('旧笔记缩进被重排后仍能剥离内联块', () => {
    const legacy = '# 笔记\n\n- 要点\n   - **结论**：记住这一点  \n';
    const out = stripBlocksFromContent(legacy, [
      { type: 'callout', title: '结论', body: '记住这一点' },
    ]);
    expect(out).toContain('- 要点');
    expect(out).not.toContain('记住这一点');
  });

  it('同步旧笔记时把内联块剥到文末且只出现一次', () => {
    const blocks = [{ type: 'callout' as const, title: '结论', body: '记住这一点' }];
    const legacy = '# 笔记\n\n- **结论**：记住这一点\n';
    const out = syncMarkdown(legacy, blocks);
    expect(out.match(/记住这一点/g)).toHaveLength(1);
    // 外部同步仍按 ADR 0002 的形态：内联块被剥掉，统一在文末补一次块区块
    expect(out).toContain('## 可视化块');
    expect(out.indexOf('# 笔记')).toBeLessThan(out.indexOf('## 可视化块'));
    expect(out.indexOf('记住这一点')).toBeGreaterThan(out.indexOf('## 可视化块'));
  });

  it('同步新笔记时追加一份块序列化内容', () => {
    const blocks = [{ type: 'table' as const, headers: ['A'], rows: [['x|y']] }];
    const out = syncMarkdown('# 笔记\n\n- 要点\n', blocks);
    expect(out).toContain('## 可视化块');
    expect(out.match(/x\\\|y/g)).toHaveLength(1);
  });
});
