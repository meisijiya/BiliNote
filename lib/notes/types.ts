/**
 * NoteStore 领域端口：笔记页、后台与聊天所有笔记读写的唯一业务接缝（spec #1「测试接缝」）。
 *
 * 数据形状以「笔记身份 noteKey + 元数据 + 正文 + 可视化块」为准：
 * - noteKey 由 bvid、cid、style 拼接，是笔记唯一身份，也是后续文件 frontmatter 与索引主键；
 * - id 只是 Dexie 运行时行号，保留给尚未迁移到 noteKey 的旧引用（聊天目标、同步映射）。
 *   文件化实现可以只认 noteKey。
 *
 * 本端口先由 Dexie 适配器实现；后续文件实现替换适配器时，调用方不感知存储细节。
 */
import type { NoteStyle } from '../summarize/style';
import type { VisualBlock } from '../summarize/types';

/** 笔记风格缺省值：noteKey 与索引里未显式指定风格时一律按 standard 处理 */
export const DEFAULT_NOTE_STYLE: NoteStyle = 'standard';

export type NoteTemplate = 'study' | 'work' | 'blank';
export type NoteSource = 'ai' | 'manual' | 'mixed';

/** 笔记唯一身份（bvid-cid-style） */
export type NoteKey = string;
/** Dexie 运行时行号；仅用于兼容旧引用，不是领域身份 */
export type NoteRowId = number;

/** 读取/保存/删除的定位方式：规范身份 noteKey，或旧引用里的运行时行号 */
export type NoteRef = NoteKey | NoteRowId;

export interface NoteIdentity {
  bvid: string;
  cid: number;
  /** 缺省 standard */
  style?: NoteStyle;
}

/** 笔记元数据（不含正文，便于列表与迁移读取） */
export interface NoteMeta {
  noteKey: NoteKey;
  bvid: string;
  cid: number;
  style: NoteStyle;
  title: string;
  template: NoteTemplate;
  source: NoteSource;
  /** 待外部同步（与「已落盘」不是同一状态） */
  dirty: boolean;
  /** 乐观锁版本号：每次成功写入 +1；升级前的旧行按 1 处理 */
  rev: number;
  createdAt: number;
  updatedAt: number;

  // ---- 文件化实现的展示元数据（Dexie 适配器可选提供） ----
  /** 分P标题（frontmatter partTitle） */
  partTitle?: string;
  /** UP 主 */
  owner?: string;
  /** 封面 URL（只存 URL，不下载图片） */
  cover?: string;
  /** 视频时长（秒） */
  duration?: number;
  /** 正文 + 插件 frontmatter 键 + blocks 的摘要，保存 CAS 用 */
  contentHash?: string;
  /** 主笔记文件相对笔记目录的路径段 */
  filePath?: string[];
  /**
   * 文件化实现专用：索引里的 rev/contentHash 落后于文件实际内容
   * （外部编辑器/其他写入改过文件）。UI 据此提示「重新加载文件」。
   */
  indexStale?: boolean;
}

/** 完整笔记：元数据 + 正文 + 可选可视化块 */
export interface NoteRecord extends NoteMeta {
  /** Dexie 行号；文件化后可能缺失，调用方不应依赖 */
  id?: NoteRowId;
  contentMd: string;
  blocks?: VisualBlock[];
}

export interface CreateNoteInput {
  bvid: string;
  cid: number;
  title: string;
  contentMd: string;
  /** 缺省 standard */
  style?: NoteStyle;
  /** 缺省 blank */
  template?: NoteTemplate;
  /** 缺省 manual */
  source?: NoteSource;
  blocks?: VisualBlock[];
  /** 视频标题（文件目录名用；缺省 title） */
  videoTitle?: string;
  /** 分P标题（文件目录/文件名与 frontmatter partTitle 用；缺省 title） */
  partTitle?: string;
  owner?: string;
  cover?: string;
  duration?: number;
}

export interface NotePatch {
  title?: string;
  contentMd?: string;
  blocks?: VisualBlock[];
  style?: NoteStyle;
}

export interface NoteSaveOptions {
  /** 提供时做 CAS：当前 rev 不等于期望值则抛冲突错误 */
  expectedRev?: number;
  /** 提供时做内容 CAS：文件 contentHash 不一致则抛冲突错误 */
  expectedContentHash?: string;
  /** 冲突时用当前版本覆盖：被替换的旧文件先写入 `.history/`，再提交新内容 */
  force?: boolean;
}

export interface NoteListQuery {
  /** 只看某个视频；缺省列出全部笔记 */
  bvid?: string;
}

export interface NoteStore {
  /** 列表，按 updatedAt 倒序（最近更新在前） */
  list(query?: NoteListQuery): Promise<NoteRecord[]>;
  get(ref: NoteRef): Promise<NoteRecord | undefined>;
  /**
   * 以文件为准重新加载一篇笔记并同步索引（冲突对话框的「重新加载文件」，
   * 以及打开时发现索引落后时的纠正动作）。Dexie 实现等价于 get。
   */
  reload(ref: NoteRef): Promise<NoteRecord | undefined>;
  create(input: CreateNoteInput): Promise<NoteRecord>;
  /** 保存补丁：内容变化时写笔记版本；返回写入后的最新记录 */
  save(ref: NoteRef, patch: NotePatch, options?: NoteSaveOptions): Promise<NoteRecord>;
  /** 删除笔记及其版本/同步映射（文件化后改为整组移入回收站） */
  remove(ref: NoteRef): Promise<void>;
}

/** CAS 冲突：携带冲突时刻的最新记录，调用方据此重放或提示 */
export class NoteConflictError extends Error {
  constructor(
    readonly latest: NoteRecord,
    message = '笔记已被其他写入修改（版本冲突）',
  ) {
    super(message);
    this.name = 'NoteConflictError';
  }
}
