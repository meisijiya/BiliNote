// Obsidian Local REST API 连接器：路径清洗 / PUT 写入 / 鉴权错误提示
import { describe, expect, it } from 'vitest';
import {
  createObsidianRestConnector,
  obsidianNotePath,
  obsidianPathSegment,
} from '../lib/connectors/obsidianRestConnector';
import type { ConnectorProfile } from '../lib/connectors/types';

function profile(config: Record<string, unknown> = {}): ConnectorProfile {
  return {
    id: 'o1',
    kind: 'obsidian-rest',
    name: 'Obsidian',
    status: 'stable',
    config: { baseUrl: 'http://127.0.0.1:27123', apiKey: 'key-1', folder: 'BiliNote', ...config },
    createdAt: 0,
  };
}

function captureFetch(route: (path: string, init?: RequestInit) => Response) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.body !== undefined ? { body: String(init.body) } : {}),
    });
    return route(new URL(String(url)).pathname, init);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('obsidianPathSegment / obsidianNotePath', () => {
  it('清洗非法字符并生成 文件夹/课程/分P.md', () => {
    expect(obsidianPathSegment('a/b:c')).toBe('a b c');
    expect(obsidianNotePath({ folder: 'BiliNote', courseTitle: 'Linux 入门' })).toBe(
      'BiliNote/Linux 入门/Linux 入门.md',
    );
    expect(
      obsidianNotePath({ folder: 'Notes/Course', courseTitle: 'X', partLabel: 'P2 进程' }),
    ).toBe('Notes/Course/X/P2 进程.md');
  });
});

describe('createObsidianRestConnector', () => {
  it('测试连接：根路径 + vault 列表，返回文件数', async () => {
    const { fetchImpl, calls } = captureFetch((path) =>
      path === '/vault/'
        ? new Response(JSON.stringify({ files: ['a.md', 'b.md'] }), { status: 200 })
        : new Response('{}', { status: 200 }),
    );
    const c = createObsidianRestConnector(profile(), { fetchImpl });
    const r = await c.testConnection();
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('2 个文件');
    expect(calls.every((x) => x.headers.Authorization === 'Bearer key-1')).toBe(true);
  });

  it('写入：PUT /vault/<编码路径>，正文为 Markdown，externalId 为相对路径', async () => {
    const { fetchImpl, calls } = captureFetch(() => new Response(null, { status: 204 }));
    const c = createObsidianRestConnector(profile(), { fetchImpl });
    const r = await c.upsertCourseNote({
      courseTitle: 'Linux 入门',
      partLabel: 'P1 基础',
      contentMd: '# 标题\n正文',
    });
    expect(r.externalId).toBe('BiliNote/Linux 入门/P1 基础.md');
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toContain('/vault/BiliNote/Linux%20%E5%85%A5%E9%97%A8/P1%20%E5%9F%BA%E7%A1%80.md');
    expect(calls[0].headers['Content-Type']).toContain('text/markdown');
    expect(calls[0].body).toBe('# 标题\n正文');
  });

  it('已有 externalId 时按原路径覆盖，不重新拼路径', async () => {
    const { fetchImpl, calls } = captureFetch(() => new Response(null, { status: 204 }));
    const c = createObsidianRestConnector(profile(), { fetchImpl });
    const r = await c.upsertCourseNote({
      courseTitle: 'X',
      contentMd: 'md',
      externalId: 'Notes/old.md',
    });
    expect(r.externalId).toBe('Notes/old.md');
    expect(calls[0].url).toContain('/vault/Notes/old.md');
  });

  it('401 → 明确提示核对 API Key', async () => {
    const { fetchImpl } = captureFetch(() => new Response('', { status: 401 }));
    const c = createObsidianRestConnector(profile(), { fetchImpl });
    const r = await c.testConnection();
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('API Key');
  });

  it('非回环 http 地址在构造时拒绝，避免明文发送 API Key', () => {
    expect(() =>
      createObsidianRestConnector(profile({ baseUrl: 'http://192.168.1.9:27123' })),
    ).toThrow(/本机地址/);
  });

  it('缺少 API Key 时构造即报配置错误', () => {
    expect(() => createObsidianRestConnector(profile({ apiKey: '' }))).toThrow(/API Key/);
  });
});
