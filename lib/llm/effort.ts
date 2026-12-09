/** 思考程度的展示文案：设置页、课程页与笔记溯源共用同一份映射 */
import type { ReasoningEffort } from './client';

export const REASONING_EFFORT_OPTIONS: { id: ReasoningEffort; label: string }[] = [
  { id: 'none', label: '关闭思考' },
  { id: 'low', label: '低' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
  { id: 'max', label: '最大' },
];

/** 缺省 = 跟随模型配置（请求里不发送 reasoning_effort） */
export function reasoningEffortLabel(effort: ReasoningEffort | '' | undefined): string {
  if (!effort) return '跟随模型配置';
  return REASONING_EFFORT_OPTIONS.find((e) => e.id === effort)?.label ?? effort;
}

/** 旧缓存行只有 modelId 里的 `#r=` 后缀：据此还原思考程度，缺省 undefined */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === 'string' &&
    REASONING_EFFORT_OPTIONS.some((option) => option.id === value)
  );
}

export function effortFromModelId(modelId: string | undefined): ReasoningEffort | undefined {
  const match = /#r=(none|low|medium|high|max)$/.exec(modelId ?? '');
  return match ? (match[1] as ReasoningEffort) : undefined;
}
