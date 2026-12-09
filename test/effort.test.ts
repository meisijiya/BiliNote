import { describe, expect, it } from 'vitest';
import { effortFromModelId, reasoningEffortLabel } from '../lib/llm';

describe('思考程度展示', () => {
  it('按映射给出中文标签，缺省为跟随模型配置', () => {
    expect(reasoningEffortLabel('high')).toBe('高');
    expect(reasoningEffortLabel('')).toBe('跟随模型配置');
    expect(reasoningEffortLabel(undefined)).toBe('跟随模型配置');
  });

  it('旧缓存只有 modelId 的 #r= 后缀时能还原思考程度', () => {
    expect(effortFromModelId('svc/gpt@https://api.x#r=high')).toBe('high');
    expect(effortFromModelId('svc/gpt@https://api.x')).toBeUndefined();
  });
});
