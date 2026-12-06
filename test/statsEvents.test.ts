// 学习事件日期工具测试：本地时区日分桶与日期运算
// 时区安全：所有时间戳用本地 Date 构造器生成，dayKey 同样走本地时区，任意 TZ 下一致。
import { describe, expect, it } from 'vitest';
import { addDays, dayKey, parseDay } from '../lib/stats/events';

describe('dayKey 本地日分桶', () => {
  it('同一本地日的早晚时刻归为同一天', () => {
    expect(dayKey(new Date(2026, 0, 15, 0, 30).getTime())).toBe('2026-01-15');
    expect(dayKey(new Date(2026, 0, 15, 12, 0).getTime())).toBe('2026-01-15');
    expect(dayKey(new Date(2026, 0, 15, 23, 59).getTime())).toBe('2026-01-15');
  });

  it('跨午夜分为不同天', () => {
    expect(dayKey(new Date(2026, 0, 15, 23, 59).getTime())).toBe('2026-01-15');
    expect(dayKey(new Date(2026, 0, 16, 0, 1).getTime())).toBe('2026-01-16');
  });

  it('跨月/跨年且月日零填充', () => {
    expect(dayKey(new Date(2026, 11, 31, 23, 59).getTime())).toBe('2026-12-31');
    expect(dayKey(new Date(2027, 0, 1, 0, 0).getTime())).toBe('2027-01-01');
    expect(dayKey(new Date(2026, 2, 5, 9).getTime())).toBe('2026-03-05');
  });
});

describe('parseDay / addDays', () => {
  it('parseDay 回到本地零点，与 dayKey 互逆', () => {
    expect(dayKey(parseDay('2026-06-21').getTime())).toBe('2026-06-21');
  });

  it('addDays 跨月/跨年安全', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2026-06-21', -181)).toBe('2025-12-22');
  });
});
