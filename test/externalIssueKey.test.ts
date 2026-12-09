import { describe, expect, it } from 'vitest';
import { externalIssueKey } from '../components/NoteExternalIssues';
import type { ExternalNoteState } from '../lib/notes/externalState';

function issue(overrides: Partial<ExternalNoteState> = {}): ExternalNoteState {
  return {
    noteKey: 'BV1a-100',
    status: 'blocks-stale',
    candidates: [],
    ...overrides,
  } as ExternalNoteState;
}

describe('externalIssueKey：关闭后何时重新出现', () => {
  it('同一笔记同一问题同一文件同一内容得到同一个键', () => {
    expect(externalIssueKey(issue())).toBe(externalIssueKey(issue()));
  });

  it('状态不同或文件不同不会互相覆盖', () => {
    const a = externalIssueKey(issue({ status: 'missing' }));
    const b = externalIssueKey(issue({ status: 'blocks-stale' }));
    expect(a).not.toBe(b);
  });

  it('外部内容再次变化（hash 变）会重新出现', () => {
    const before = externalIssueKey(
      issue({ file: { path: ['a.md'], actualContentHash: 'h1' } as never }),
    );
    const after = externalIssueKey(
      issue({ file: { path: ['a.md'], actualContentHash: 'h2' } as never }),
    );
    expect(before).not.toBe(after);
  });
});
