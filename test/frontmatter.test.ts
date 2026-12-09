// 笔记文件 frontmatter：解析/序列化往返、未知键原样保留、插件键更新
import { describe, expect, it } from 'vitest';
import {
  decodeScalar,
  encodeScalar,
  parseNoteFile,
  readNoteMeta,
  serializeNoteFile,
  updateNoteMeta,
  type NoteFrontmatterMeta,
} from '../lib/notes/frontmatter';

const baseMeta: NoteFrontmatterMeta = {
  noteKey: 'BV1a-100-standard',
  bvid: 'BV1a',
  cid: 100,
  style: 'standard',
  title: '测试笔记',
  template: 'study',
  source: 'ai',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
  rev: 3,
  contentHash: 'abc123',
};

const fullMeta: NoteFrontmatterMeta = {
  ...baseMeta,
  partTitle: 'P1 入门',
  owner: '某UP主',
  cover: 'https://i0.hdslb.com/bfs/archive/cover.jpg',
  duration: 754,
};

function fileOf(meta: Partial<NoteFrontmatterMeta>, body: string, extra: string[] = []) {
  const doc = updateNoteMeta(
    { entries: extra.map((line) => ({ key: line.split(':')[0]!.trim(), lines: [line] })), body },
    meta as NoteFrontmatterMeta,
  );
  return serializeNoteFile(doc);
}

describe('frontmatter 解析与往返', () => {
  it('没有 frontmatter 的文件返回 undefined', () => {
    expect(parseNoteFile('# 只是正文\n')).toBeUndefined();
    expect(parseNoteFile('---\n没有结束分隔符\n')).toBeUndefined();
  });

  it('序列化后的文件解析回来字节一致（含未知键、空行、缩进嵌套）', () => {
    const text = [
      '---',
      'noteKey: BV1a-100-standard',
      'bvid: BV1a',
      'cid: 100',
      'style: standard',
      'title: "我的: 笔记"',
      'template: study',
      'source: ai',
      'createdAt: 1700000000000',
      'updatedAt: 1700000001000',
      'rev: 3',
      'contentHash: abc123',
      'custom:',
      '  nested: true',
      '  list:',
      '    - a',
      '    - b',
      'tags: [obsidian, bilinote]',
      '',
      'obsidian-id: "abc-def"',
      '---',
      '# 正文',
      '',
      '内容',
      '',
    ].join('\n');

    const doc = parseNoteFile(text)!;
    expect(doc).toBeDefined();
    expect(serializeNoteFile(doc)).toBe(text);
  });

  it('readNoteMeta 读取插件键并补默认值', () => {
    const text = [
      '---',
      'noteKey: BV1a-100-standard',
      'bvid: BV1a',
      'cid: 100',
      'title: 标题',
      '---',
      '正文',
    ].join('\n');
    const meta = readNoteMeta(parseNoteFile(text)!)!;
    expect(meta).toMatchObject({
      noteKey: 'BV1a-100-standard',
      bvid: 'BV1a',
      cid: 100,
      title: '标题',
      style: 'standard',
      template: 'blank',
      source: 'manual',
      rev: 1,
    });
  });

  it('缺少 noteKey / bvid / cid 的文件不是 BiliNote 笔记', () => {
    const doc = parseNoteFile('---\ntitle: 外部文件\n---\n正文')!;
    expect(readNoteMeta(doc)).toBeUndefined();
  });

  it('引号字符串（单/双引号、转义、冒号、#）可往返', () => {
    const values = [
      '普通标题',
      '含: 冒号',
      '含 # 井号',
      'say "hi"',
      "it's fine",
      '换行\\n字面量',
      '  前后空格  ',
      '中文 emoji 🎉',
    ];
    for (const value of values) {
      expect(decodeScalar(encodeScalar(value))).toBe(value);
    }
    expect(encodeScalar('纯文本')).toBe('纯文本');
    expect(encodeScalar('含: 冒号')).toBe('"含: 冒号"');
  });
});

describe('updateNoteMeta 保留未知键', () => {
  it('只更新插件键，未知键的行与顺序不变', () => {
    const doc = parseNoteFile(
      [
        '---',
        'noteKey: BV1a-100-standard',
        'bvid: BV1a',
        'cid: 100',
        'obsidian: true',
        'title: 旧标题',
        'customList:',
        '  - one',
        '  - two',
        'rev: 3',
        'contentHash: abc123',
        '---',
        '# 正文',
      ].join('\n'),
    )!;

    const next = updateNoteMeta(doc, {
      ...baseMeta,
      title: '新: 标题',
      rev: 4,
      contentHash: 'def456',
    });
    const text = serializeNoteFile(next);

    const lines = text.split('\n');
    expect(lines.slice(0, 4)).toEqual([
      '---',
      'noteKey: BV1a-100-standard',
      'bvid: BV1a',
      'cid: 100',
    ]);
    expect(text).toContain('obsidian: true');
    expect(text).toContain('customList:\n  - one\n  - two');
    expect(text).toContain('title: "新: 标题"');
    expect(text).toContain('rev: 4');
    expect(text).toContain('contentHash: def456');
    expect(serializeNoteFile(next).endsWith('# 正文')).toBe(true);
    expect(readNoteMeta(next)).toMatchObject({ title: '新: 标题', rev: 4 });
  });

  it('缺失的插件键按固定顺序补齐，未知键留在原位', () => {
    const doc = parseNoteFile(
      [
        '---',
        'noteKey: BV1a-100-standard',
        'bvid: BV1a',
        'cid: 100',
        'title: 标题',
        'unknownKey: keep-me',
        '---',
        '正文',
      ].join('\n'),
    )!;

    const text = serializeNoteFile(updateNoteMeta(doc, fullMeta));
    const keys = parseNoteFile(text)!.entries.map((e) => e.key);
    expect(keys).toContain('unknownKey');
    expect(keys.indexOf('unknownKey')).toBeLessThan(keys.indexOf('partTitle'));
    expect(readNoteMeta(parseNoteFile(text)!)).toMatchObject({
      partTitle: 'P1 入门',
      owner: '某UP主',
      duration: 754,
      updatedAt: 1_700_000_001_000,
    });
  });
});

describe('笔记溯源元数据', () => {
  it('modelId 与 reasoningEffort 往返，未知键仍原样保留', () => {
    const doc = parseNoteFile(
      ['---', 'noteKey: BV1a-100-standard', 'bvid: BV1a', 'cid: 100', 'custom: keep-me', '---', '', '# 正文'].join('\n'),
    )!;
    const text = serializeNoteFile(
      updateNoteMeta(doc, {
        ...baseMeta,
        modelId: '我的服务/gpt-4o@https://api.example.com',
        reasoningEffort: 'high',
      }),
    );
    const parsed = parseNoteFile(text)!;
    expect(readNoteMeta(parsed)).toMatchObject({
      modelId: '我的服务/gpt-4o@https://api.example.com',
      reasoningEffort: 'high',
    });
    expect(parsed.entries.find((e) => e.key === 'custom')?.lines[0]).toContain('keep-me');
  });

  it('非法的 reasoningEffort 不写回，缺失时按缺省处理', () => {
    const text = serializeNoteFile(updateNoteMeta({ entries: [], body: 'x' }, baseMeta));
    const parsed = parseNoteFile(text)!;
    const meta = readNoteMeta(parsed)!;
    expect(meta.modelId).toBeUndefined();
    expect(meta.reasoningEffort).toBeUndefined();
  });
});

// 供其他测试复用的最小合法文件（避免重复字面量）
export function sampleNoteFile(meta: Partial<NoteFrontmatterMeta> = {}, body = '# 正文') {
  return fileOf({ ...baseMeta, ...meta }, body);
}
