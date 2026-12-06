import { describe, expect, it } from 'vitest';
import { canSaveAnalysisToVideo } from '../lib/summarize';

// C1：ANALYZE_PORT 事件携带 {bvid, cid, p}；切视频后旧端口的迟到事件必须整体丢弃，
// 防止 A 视频的分析结果落到 B 视频（笔记 / 结果视图）。
describe('canSaveAnalysisToVideo（存为笔记身份守卫）', () => {
  const current = { bvid: 'BV1a', cid: 100 };

  it('结果与当前视频一致 → 允许', () => {
    expect(canSaveAnalysisToVideo({ bvid: 'BV1a', cid: 100 }, current)).toBe(true);
  });

  it('bvid 不一致 → 拒绝（A 视频结果存成 B 的笔记）', () => {
    expect(canSaveAnalysisToVideo({ bvid: 'BV1b', cid: 100 }, current)).toBe(false);
  });

  it('cid 不一致 → 拒绝（分P 已切换）', () => {
    expect(canSaveAnalysisToVideo({ bvid: 'BV1a', cid: 200 }, current)).toBe(false);
  });

  it('结果或当前上下文缺失 → 拒绝', () => {
    expect(canSaveAnalysisToVideo(null, current)).toBe(false);
    expect(canSaveAnalysisToVideo(undefined, current)).toBe(false);
    expect(canSaveAnalysisToVideo({ bvid: 'BV1a', cid: 100 }, null)).toBe(false);
  });
});
