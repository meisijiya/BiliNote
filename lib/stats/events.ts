/**
 * 学习事件的日期工具（「我的」Tab 数据统计）。
 * 统计的正式来源是只增不删的 Dexie `studyEvents` 表（见 ADR 0003）。
 */

export type StudyEventKind = 'analyze' | 'note' | 'qa';

export interface StudyEvent {
  /** 本地时区日期，'YYYY-MM-DD'（零填充，可直接按字符串比较/排序） */
  day: string;
  kind: StudyEventKind;
  /** 归属课程 bvid（summaries / notes 自带；chatTurns 经 topic→session 反查）。
   *  可选：仅「最常学习课程」洞察使用，其余聚合不依赖。 */
  bvid?: string;
}

/** 本地时区日分桶：ts → 'YYYY-MM-DD'。测试用本地构造的 Date 即可时区无关。 */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 'YYYY-MM-DD' → 本地零点 Date */
export function parseDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** 日期加减 n 天（跨月/跨年安全，走本地 Date 语义） */
export function addDays(day: string, n: number): string {
  const d = parseDay(day);
  d.setDate(d.getDate() + n);
  return dayKey(d.getTime());
}
