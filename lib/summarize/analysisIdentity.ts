/**
 * 分析结果 ↔ 视频身份绑定（跨层契约 C1）。
 * 「存为笔记」前校验结果身份，防止 A 视频的分析结果写进 B 视频的笔记。
 * 端口事件不在这里过滤：侧边栏按 视频+分P+风格 各存一份视图与端口，天然隔离。纯函数，可单测。
 */

/** 分析结果绑定的视频身份 */
export interface VideoIdentity {
  bvid: string;
  cid: number;
  /** 分 P 序号（1 起） */
  p?: number;
}

/** 「存为笔记」身份守卫：结果与当前视频 bvid + cid 完全一致才允许保存 */
export function canSaveAnalysisToVideo(
  result: { bvid: string; cid: number } | null | undefined,
  current: { bvid: string; cid: number } | null | undefined,
): boolean {
  if (!result || !current) return false;
  return result.bvid === current.bvid && result.cid === current.cid;
}
