// 笔记页列表视图模型：纯函数，无 DOM；按视频聚合、标题搜索、分P/风格选择
import { describe, expect, it } from 'vitest';
import {
  buildNoteCards,
  locateNote,
  noteForPart,
  noteForStyle,
  searchNoteCards,
  videoTitleOf,
  type NoteListSource,
} from '../lib/notes/noteListView';

let seq = 0;

function note(overrides: Partial<NoteListSource> & Pick<NoteListSource, 'bvid' | 'cid' | 'title'>) {
  seq += 1;
  const style = overrides.style ?? 'standard';
  return {
    noteKey: `${overrides.bvid}-${overrides.cid}-${style}`,
    style,
    updatedAt: seq,
    ...overrides,
  } satisfies NoteListSource;
}

describe('videoTitleOf', () => {
  it('从「视频标题 · Pn 分P名」里还原视频标题', () => {
    expect(videoTitleOf({ title: '线性代数 · P2 矩阵', partTitle: '矩阵' })).toBe('线性代数');
  });

  it('没有分P后缀时原样返回（含首尾空白清理）', () => {
    expect(videoTitleOf({ title: ' 线性代数 ' })).toBe('线性代数');
    expect(videoTitleOf({ title: '线性代数', partTitle: '线性代数' })).toBe('线性代数');
  });

  it('标题被手动改过、与 partTitle 不一致时不误删', () => {
    expect(videoTitleOf({ title: '我的复习提纲', partTitle: '矩阵' })).toBe('我的复习提纲');
    expect(videoTitleOf({ title: '含 · P2 字样', partTitle: '别的' })).toBe('含 · P2 字样');
  });
});

describe('buildNoteCards', () => {
  it('按 bvid 聚合并按最近更新倒序', () => {
    const notes = [
      note({ bvid: 'BV1', cid: 10, title: '甲 · P1 开头', partTitle: '开头', updatedAt: 100 }),
      note({ bvid: 'BV2', cid: 20, title: '乙', updatedAt: 80 }),
      note({ bvid: 'BV1', cid: 11, title: '甲 · P2 结尾', partTitle: '结尾', updatedAt: 300 }),
    ];
    const cards = buildNoteCards(notes);
    expect(cards.map((c) => c.bvid)).toEqual(['BV1', 'BV2']);
    expect(cards[0]!.title).toBe('甲');
    expect(cards[0]!.noteCount).toBe(2);
    expect(cards[0]!.updatedAt).toBe(300);
    expect(cards[0]!.notes.map((n) => n.noteKey)).toEqual(['BV1-11-standard', 'BV1-10-standard']);
  });

  it('跨风格聚合：风格按 NOTE_STYLES 顺序，笔记数覆盖全部分P/风格', () => {
    const notes = [
      note({ bvid: 'BV1', cid: 10, style: 'exam', title: 'A', updatedAt: 1 }),
      note({ bvid: 'BV1', cid: 10, style: 'standard', title: 'A', updatedAt: 2 }),
      note({ bvid: 'BV1', cid: 11, style: 'brief', title: 'A', updatedAt: 3 }),
    ];
    const card = buildNoteCards(notes)[0]!;
    expect(card.styles).toEqual(['standard', 'brief', 'exam']);
    expect(card.noteCount).toBe(3);
  });

  it('分P chips 按 cid 聚合、统计每P笔记数，partTitle 取该P最近一条', () => {
    const notes = [
      note({ bvid: 'BV1', cid: 10, style: 'exam', title: 'A', partTitle: '旧名', updatedAt: 1 }),
      note({ bvid: 'BV1', cid: 10, style: 'standard', title: 'A', partTitle: '新名', updatedAt: 5 }),
      note({ bvid: 'BV1', cid: 9, style: 'standard', title: 'A', partTitle: '第一P', updatedAt: 2 }),
    ];
    expect(buildNoteCards(notes)[0]!.parts).toEqual([
      { cid: 9, partTitle: '第一P', noteCount: 1 },
      { cid: 10, partTitle: '新名', noteCount: 2 },
    ]);
  });

  it('封面与 UP 取最近一条有值的笔记；缺失/空白封面标记 hasCover=false', () => {
    const notes = [
      note({
        bvid: 'BV1',
        cid: 10,
        title: 'A',
        updatedAt: 9,
        cover: 'https://i0.hdslb.com/a.jpg',
        owner: 'UP 主',
      }),
      note({ bvid: 'BV1', cid: 11, title: 'A', updatedAt: 10 }),
    ];
    const card = buildNoteCards(notes)[0]!;
    expect(card.hasCover).toBe(true);
    expect(card.coverUrl).toBe('https://i0.hdslb.com/a.jpg');
    expect(card.owner).toBe('UP 主');

    const noCover = buildNoteCards([note({ bvid: 'BV2', cid: 1, title: 'B', cover: '   ' })])[0]!;
    expect(noCover.hasCover).toBe(false);
    expect(noCover.coverUrl).toBeUndefined();
  });

  it('空列表返回空卡片列表', () => {
    expect(buildNoteCards([])).toEqual([]);
  });
});

describe('searchNoteCards', () => {
  const cards = buildNoteCards([
    note({ bvid: 'BV1', cid: 10, title: 'Alpha 课程', updatedAt: 1 }),
    note({ bvid: 'BV1', cid: 11, title: 'Alpha 课程 · P2 后段', partTitle: '后段', updatedAt: 2 }),
    note({ bvid: 'BV2', cid: 20, title: 'Beta 课程', updatedAt: 3 }),
  ]);

  it('大小写不敏感、忽略首尾空白，匹配视频标题', () => {
    expect(searchNoteCards(cards, '  aLpHa ').map((c) => c.bvid)).toEqual(['BV1']);
  });

  it('匹配任一分P的笔记标题/分P标题，保留整张卡片', () => {
    const [hit] = searchNoteCards(cards, '后段');
    expect(hit?.bvid).toBe('BV1');
    expect(hit?.noteCount).toBe(2);
  });

  it('无匹配返回空数组，空查询返回全部', () => {
    expect(searchNoteCards(cards, '不存在')).toEqual([]);
    expect(searchNoteCards(cards, '   ')).toHaveLength(cards.length);
  });
});

describe('卡片内选择', () => {
  const cards = buildNoteCards([
    note({ bvid: 'BV1', cid: 10, style: 'standard', title: 'A · P1 一', partTitle: '一', updatedAt: 1 }),
    note({ bvid: 'BV1', cid: 10, style: 'exam', title: 'A · P1 一', partTitle: '一', updatedAt: 4 }),
    note({ bvid: 'BV1', cid: 11, style: 'standard', title: 'A · P2 二', partTitle: '二', updatedAt: 2 }),
  ]);

  it('locateNote 同时返回所属卡片与条目', () => {
    const found = locateNote(cards, 'BV1-11-standard');
    expect(found?.card.bvid).toBe('BV1');
    expect(found?.note.cid).toBe(11);
    expect(locateNote(cards, 'BV9-1-standard')).toBeUndefined();
  });

  it('noteForPart 选中该分P最近更新的笔记', () => {
    expect(noteForPart(cards[0]!, 10)?.style).toBe('exam');
    expect(noteForPart(cards[0]!, 99)).toBeUndefined();
  });

  it('noteForStyle 优先当前分P的风格，其次全视频该风格最近一条', () => {
    expect(noteForStyle(cards[0]!, 'standard', 10)?.noteKey).toBe('BV1-10-standard');
    expect(noteForStyle(cards[0]!, 'standard', 11)?.noteKey).toBe('BV1-11-standard');
    expect(noteForStyle(cards[0]!, 'exam', 11)?.noteKey).toBe('BV1-10-exam');
  });
});
