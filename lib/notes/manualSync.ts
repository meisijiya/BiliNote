/**
 * 手动同步的前置检查：先 flush 当前草稿，确认文件已落盘且无未解决冲突，才允许推送。
 *
 * flushDraft 在写盘失败 / CAS 冲突时返回 false（冲突已刷新为磁盘最新内容，但本次
 * 草稿并未写入）。任何异常或不完整状态都中止 push —— 绝不把旧正文推给外部知识库。
 */
export interface ManualSyncRequest {
  /** 当前打开的笔记身份；文件化笔记没有运行时行号 */
  noteKey: string | null;
  /** 当前访问模式是否允许写文件（未绑定目录 / 需授权 / 只读为 false） */
  canWrite: boolean;
  /** 落盘草稿；true = 草稿已在文件中，false/抛错 = 未落盘 */
  flushDraft: () => Promise<boolean>;
}

export type ManualSyncPreparation =
  | { ok: true; noteKey: string }
  | { ok: false; reason: string };

export async function prepareManualSync(
  req: ManualSyncRequest,
): Promise<ManualSyncPreparation> {
  if (!req.noteKey) return { ok: false, reason: '没有打开的笔记，无法同步' };
  if (!req.canWrite) {
    return { ok: false, reason: '笔记文件不可写（未绑定目录或权限失效），已中止同步' };
  }
  let landed: boolean;
  try {
    landed = await req.flushDraft();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: `保存草稿失败，已中止同步：${message}` };
  }
  if (!landed) {
    return {
      ok: false,
      reason: '草稿未能落盘（写入失败或存在未解决冲突），已中止同步',
    };
  }
  return { ok: true, noteKey: req.noteKey };
}
