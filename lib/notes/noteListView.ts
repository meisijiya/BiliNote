/**
 * 笔记页列表视图模型：把笔记记录聚合为「按视频」的封面卡片。
 *
 * 纯函数，不依赖 React/DOM：
 * - 卡片按 bvid 聚合，展示封面 URL、视频标题、UP、风格集合、分P、笔记数量与最近更新；
 * - 封面只给 URL；是否可用由 `hasCover` 表达，加载失败由组件显示占位图；
 * - 搜索只做标题匹配（大小写不敏感、忽略首尾空白），命中任一分P即保留整张卡片；
 * - 分P/风格选择在卡片内解析，详情页只消费解析结果。
 */
import { NOTE_STYLES, type NoteStyle } from '../summarize/style';

/** 列表视图所需的最小笔记字段（NoteRecord 直接兼容） */
export interface NoteListSource {
  noteKey: string;
  bvid: string;
  cid: number;
  style: NoteStyle;
  title: string;
  /** 分P标题（frontmatter partTitle） */
  partTitle?: string;
  owner?: string;
  /** 封面 URL（只存 URL，不下载图片） */
  cover?: string;
  updatedAt: number;
}

/** 卡片内的一条笔记（不含正文，详情按 noteKey 另行读取） */
export interface NoteListItem {
  noteKey: string;
  bvid: string;
  cid: number;
  style: NoteStyle;
  title: string;
  partTitle?: string;
  updatedAt: number;
}

/** 分P chip：同一 cid 的笔记聚合 */
export interface NotePartChip {
  cid: number;
  partTitle?: string;
  noteCount: number;
}

export interface NoteVideoCard {
  bvid: string;
  /** 视频标题（从笔记标题里去掉「 · Pn 分P名」后缀） */
  title: string;
  owner?: string;
  /** 封面 URL；没有可用封面时缺省，组件显示占位图 */
  coverUrl?: string;
  hasCover: boolean;
  /** 该视频出现过的风格，按 NOTE_STYLES 固定顺序 */
  styles: NoteStyle[];
  /** 分P，按 cid 升序 */
  parts: NotePartChip[];
  noteCount: number;
  /** 最近更新时间 */
  updatedAt: number;
  /** 该视频全部笔记，按最近更新倒序 */
  notes: NoteListItem[];
}

const PART_MARKER = ' · P';
const STYLE_ORDER = new Map<NoteStyle, number>(
  NOTE_STYLES.map((style, index) => [style.id, index]),
);

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 从笔记标题还原视频标题：`<视频> · P<n> <分P名>` → `<视频>`。
 * 只有后缀形状与 partTitle（若提供）都吻合才裁剪，避免误伤手动改过的标题。
 */
export function videoTitleOf(note: Pick<NoteListSource, 'title' | 'partTitle'>): string {
  const title = note.title.trim();
  const marker = title.lastIndexOf(PART_MARKER);
  if (marker <= 0) return title;
  const rest = title.slice(marker + PART_MARKER.length);
  if (!/^\d+ /.test(rest)) return title;
  if (note.partTitle !== undefined && !title.endsWith(note.partTitle)) return title;
  return title.slice(0, marker).trim() || title;
}

function toItem(note: NoteListSource): NoteListItem {
  return {
    noteKey: note.noteKey,
    bvid: note.bvid,
    cid: note.cid,
    style: note.style,
    title: note.title,
    ...(note.partTitle !== undefined ? { partTitle: note.partTitle } : {}),
    updatedAt: note.updatedAt,
  };
}

function stylesOf(notes: readonly NoteListSource[]): NoteStyle[] {
  const seen = new Set<NoteStyle>();
  for (const note of notes) seen.add(note.style);
  return [...seen].sort((a, b) => (STYLE_ORDER.get(a) ?? 99) - (STYLE_ORDER.get(b) ?? 99));
}

function partsOf(notes: readonly NoteListSource[]): NotePartChip[] {
  const byCid = new Map<number, NotePartChip>();
  for (const note of notes) {
    const part = byCid.get(note.cid);
    if (!part) {
      byCid.set(note.cid, {
        cid: note.cid,
        ...(note.partTitle !== undefined ? { partTitle: note.partTitle } : {}),
        noteCount: 1,
      });
      continue;
    }
    part.noteCount += 1;
    // notes 已按 updatedAt 倒序：最近一条带 partTitle 的标题作为 chip 文案
    if (part.partTitle === undefined && note.partTitle !== undefined) {
      part.partTitle = note.partTitle;
    }
  }
  return [...byCid.values()].sort((a, b) => a.cid - b.cid);
}

/**
 * 按视频聚合笔记卡片：卡片按最近更新倒序，卡片内笔记同样倒序。
 * 视频标题/封面/UP 都取最近一条有值的笔记。
 */
export function buildNoteCards(notes: readonly NoteListSource[]): NoteVideoCard[] {
  const groups = new Map<string, NoteListSource[]>();
  for (const note of notes) {
    const group = groups.get(note.bvid);
    if (group) group.push(note);
    else groups.set(note.bvid, [note]);
  }

  const cards: NoteVideoCard[] = [];
  for (const [bvid, group] of groups) {
    const sorted = [...group].sort((a, b) => b.updatedAt - a.updatedAt);
    const latest = sorted[0]!;
    const owner = sorted.map((n) => nonEmpty(n.owner)).find((value) => value !== undefined);
    const coverUrl = sorted.map((n) => nonEmpty(n.cover)).find((value) => value !== undefined);
    cards.push({
      bvid,
      title: videoTitleOf(latest),
      ...(owner !== undefined ? { owner } : {}),
      ...(coverUrl !== undefined ? { coverUrl } : {}),
      hasCover: coverUrl !== undefined,
      styles: stylesOf(sorted),
      parts: partsOf(sorted),
      noteCount: sorted.length,
      updatedAt: latest.updatedAt,
      notes: sorted.map(toItem),
    });
  }
  return cards.sort((a, b) => b.updatedAt - a.updatedAt);
}

function matchesTitle(card: NoteVideoCard, query: string): boolean {
  if (card.title.toLowerCase().includes(query)) return true;
  return card.notes.some(
    (note) =>
      note.title.toLowerCase().includes(query) ||
      (note.partTitle?.toLowerCase().includes(query) ?? false),
  );
}

/**
 * 标题搜索：trim + 大小写不敏感；命中视频标题或任一分P笔记/分P标题。
 * 空查询原样返回（不复制卡片）；无匹配返回空数组。
 */
export function searchNoteCards(
  cards: readonly NoteVideoCard[],
  query: string,
): readonly NoteVideoCard[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return cards;
  return cards.filter((card) => matchesTitle(card, normalized));
}

/** 按 noteKey 找到所属卡片与条目（详情顶部/搜索跳转用） */
export function locateNote(
  cards: readonly NoteVideoCard[],
  noteKey: string,
): { card: NoteVideoCard; note: NoteListItem } | undefined {
  for (const card of cards) {
    const note = card.notes.find((item) => item.noteKey === noteKey);
    if (note) return { card, note };
  }
  return undefined;
}

/** 点击分P chip：该分P最近更新的一条笔记 */
export function noteForPart(card: NoteVideoCard, cid: number): NoteListItem | undefined {
  return card.notes.find((note) => note.cid === cid);
}

/**
 * 点击风格 chip：优先当前分P的同风格笔记，没有则取全视频该风格最近一条。
 * 不传 cid 时直接取全视频该风格最近一条。
 */
export function noteForStyle(
  card: NoteVideoCard,
  style: NoteStyle,
  cid?: number,
): NoteListItem | undefined {
  if (cid !== undefined) {
    const samePart = card.notes.find((note) => note.cid === cid && note.style === style);
    if (samePart) return samePart;
  }
  return card.notes.find((note) => note.style === style);
}
