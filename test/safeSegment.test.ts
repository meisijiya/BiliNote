// 文件名清洗与笔记路径构建：非法字符、Windows 保留名、首尾点/空格、UTF-8 字节截断
import { describe, expect, it } from 'vitest';
import {
  buildNoteFilePaths,
  safeSegment,
  MAX_SEGMENT_BYTES,
} from '../lib/notes/safeSegment';

function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

describe('safeSegment', () => {
  it('去掉路径分隔符、Windows 非法字符与控制字符', () => {
    expect(safeSegment('a/b\\c:d*e?f"g<h>i|j')).toBe('abcdefghij');
    expect(safeSegment('a\u0000b\u001fc\u007fd')).toBe('abcd');
    expect(safeSegment('line1\nline2\ttab')).toBe('line1line2tab');
  });

  it('折叠空白并去掉首尾点与空格', () => {
    expect(safeSegment('  .hidden.  ')).toBe('hidden');
    expect(safeSegment('name... ')).toBe('name');
    expect(safeSegment('a   b')).toBe('a b');
  });

  it('Windows 保留名加前缀，普通名字不受影响', () => {
    expect(safeSegment('CON')).toBe('_CON');
    expect(safeSegment('con.txt')).toBe('_con.txt');
    expect(safeSegment('PRN')).toBe('_PRN');
    expect(safeSegment('COM1')).toBe('_COM1');
    expect(safeSegment('LPT9')).toBe('_LPT9');
    expect(safeSegment('CONSOLE')).toBe('CONSOLE');
    expect(safeSegment('COM10')).toBe('COM10');
  });

  it('清洗后为空时使用 fallback', () => {
    expect(safeSegment('...')).toBe('untitled');
    expect(safeSegment('   ')).toBe('untitled');
    expect(safeSegment('', { fallback: '无标题' })).toBe('无标题');
  });

  it('按 UTF-8 字节截断，不切断码点，也不留下尾部点/空格', () => {
    const cjk = safeSegment('笔记'.repeat(100), { maxBytes: 10 });
    expect(bytes(cjk)).toBeLessThanOrEqual(10);
    expect(cjk).toBe('笔记笔');

    const emoji = safeSegment('🎉'.repeat(10), { maxBytes: 5 });
    expect(bytes(emoji)).toBeLessThanOrEqual(5);
    expect(emoji).toBe('🎉');

    const mixed = safeSegment('abc 中文', { maxBytes: 4 });
    expect(mixed).toBe('abc');

    expect(bytes(safeSegment('x'.repeat(500)))).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
  });
});

describe('笔记路径构建', () => {
  it('笔记目录/视频目录/分P文件，style 进入文件名', () => {
    const paths = buildNoteFilePaths({
      videoTitle: '我的:课程',
      bvid: 'BV1a',
      partTitle: 'P1 / 入门',
      style: 'exam',
    });
    expect(paths.path).toEqual(['我的课程 [BV1a]', 'P1 入门 [exam].md']);
    expect(paths.blocksPath).toEqual(['我的课程 [BV1a]', 'P1 入门 [exam].blocks.json']);
  });

  it('缺少分P标题时退回视频标题；style 缺省 standard', () => {
    const paths = buildNoteFilePaths({
      videoTitle: '课程',
      bvid: 'BV2b',
      partTitle: '',
    } as never);
    expect(paths.path).toEqual(['课程 [BV2b]', '课程 [standard].md']);
  });

  it('bvid 与标题都做清洗；超长标题整体仍在字节上限内', () => {
    const paths = buildNoteFilePaths({
      videoTitle: '长'.repeat(200),
      bvid: 'BV:1',
      partTitle: '分P',
      style: 'brief',
    });
    expect(paths.path[0]).toMatch(/ \[BV1\]$/);
    expect(bytes(paths.path[0]!)).toBeLessThanOrEqual(160);
    expect(bytes(paths.path[1]!)).toBeLessThanOrEqual(160);
  });
});
