/**
 * 把任意异常转成用户可读文案。
 *
 * 领域错误（LLMError / SttError / NotionError / FileServiceError 等）都带
 * `userMessage`，优先用它；没有时退回 `message`。UI 不解析内部细节。
 */
export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'userMessage' in error) {
    const candidate = error.userMessage;
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return error instanceof Error && error.message ? error.message : String(error);
}
