/**
 * Obsidian 连接器（官方 Local REST API 社区插件）。
 *
 * 不再依赖本机 Node bridge：用户在 Obsidian 里装一次社区插件
 * 「Local REST API」，开启非加密 HTTP 端口（默认 27123），复制 API Key，
 * 在扩展设置页粘贴即可，插件内直接写 Markdown 文件。
 *
 * 注意：插件的 HTTPS 端口（27124）用自签名证书，扩展 fetch 无法忽略证书错误，
 * 因此这里默认走 HTTP 27123，并在连接失败时给出明确指引。
 */
import { insecureHttpError } from '../host-permissions';
import type {
  ConnectorDeps,
  ConnectorProfile,
  ConnectorTestResult,
  KnowledgeConnector,
  UpsertNoteInput,
  UpsertNoteResult,
} from './types';

export const DEFAULT_OBSIDIAN_REST_URL = 'http://127.0.0.1:27123';

export type ObsidianRestErrorKind = 'config' | 'connect' | 'auth' | 'http';

export class ObsidianRestError extends Error {
  constructor(
    readonly kind: ObsidianRestErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ObsidianRestError';
  }

  get userMessage(): string {
    switch (this.kind) {
      case 'config':
        return this.message;
      case 'auth':
        return 'Obsidian API Key 校验失败（401）：请在 Obsidian 设置 → Local REST API 中复制 API Key';
      case 'connect':
        return `连不上 Obsidian Local REST API：${this.message}。请在 Obsidian 安装并启用「Local REST API」插件，并开启 HTTP 端口（默认 27123）`;
      default:
        return `Obsidian 返回 HTTP ${this.status ?? '?'}：${this.message}`;
    }
  }
}

interface ObsidianConfig {
  baseUrl: string;
  apiKey: string;
  folder: string;
}

function configOf(profile: ConnectorProfile): ObsidianConfig {
  const baseUrl = String(profile.config.baseUrl ?? DEFAULT_OBSIDIAN_REST_URL).trim();
  const apiKey = String(profile.config.apiKey ?? '').trim();
  const folder = String(profile.config.folder ?? 'BiliNote').trim();
  if (!baseUrl) throw new ObsidianRestError('config', '请填写 Obsidian Local REST API 地址');
  const insecure = insecureHttpError(baseUrl);
  if (insecure) throw new ObsidianRestError('config', insecure);
  if (!apiKey) throw new ObsidianRestError('config', '请填写 Obsidian API Key');
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, folder };
}

/** 清洗路径片段：Obsidian 文件系统不允许 / \ : * ? " < > | 与控制字符 */
export function obsidianPathSegment(raw: string): string {
  const cleaned = raw
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || '未命名';
}

/** 笔记 → vault 内相对路径（posix 风格，各段 URL 编码） */
export function obsidianNotePath(input: {
  folder: string;
  courseTitle: string;
  partLabel?: string;
}): string {
  const folder = input.folder
    .split('/')
    .map((s) => obsidianPathSegment(s))
    .filter(Boolean)
    .join('/');
  const course = obsidianPathSegment(input.courseTitle);
  const leaf = obsidianPathSegment(input.partLabel ?? input.courseTitle);
  return [folder, course, `${leaf}.md`].filter(Boolean).join('/');
}

export function createObsidianRestConnector(
  profile: ConnectorProfile,
  deps?: ConnectorDeps,
): KnowledgeConnector {
  const cfg = configOf(profile);
  const f = deps?.fetchImpl ?? globalThis.fetch;
  if (!f) throw new ObsidianRestError('connect', '当前环境无可用 fetch');

  async function request(path: string, init?: RequestInit): Promise<Response> {
    let resp: Response;
    try {
      resp = await f(`${cfg.baseUrl}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          ...(init?.headers ?? {}),
        },
      });
    } catch (e) {
      throw new ObsidianRestError('connect', (e as Error).message);
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new ObsidianRestError('auth', 'HTTP 401/403', resp.status);
    }
    if (!resp.ok) {
      let message = resp.statusText;
      try {
        const j = (await resp.json()) as { message?: string; error?: string };
        message = j.message ?? j.error ?? message;
      } catch {
        /* 非 JSON 错误体 */
      }
      throw new ObsidianRestError('http', message, resp.status);
    }
    return resp;
  }

  return {
    profile,

    async testConnection(): Promise<ConnectorTestResult> {
      try {
        // 无鉴权根路径确认服务在；带鉴权的 vault 列表确认 Key 有效
        await request('/');
        const data = (await (await request('/vault/')).json()) as { files?: string[] };
        return {
          ok: true,
          detail: `已连接 Obsidian（${cfg.baseUrl}${data.files ? `，${data.files.length} 个文件` : ''}）`,
        };
      } catch (e) {
        return {
          ok: false,
          detail: e instanceof ObsidianRestError ? e.userMessage : (e as Error).message,
        };
      }
    },

    async upsertCourseNote(input: UpsertNoteInput): Promise<UpsertNoteResult> {
      const path =
        input.externalId ??
        obsidianNotePath({
          folder: cfg.folder,
          courseTitle: input.courseTitle,
          partLabel: input.partLabel,
        });
      // Local REST API: PUT /vault/<path> 覆盖写（文件或目录不存在会自动创建）
      const urlPath = path
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      await request(`/vault/${urlPath}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        body: input.contentMd,
      });
      return { externalId: path, editedAt: Date.now() };
    },
  };
}
