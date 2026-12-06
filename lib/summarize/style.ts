/** 笔记风格：同一视频按风格各存一份分析结果（缓存键含风格），切换不覆盖 */

export type NoteStyle = 'standard' | 'brief' | 'exam' | 'philosophy';

export interface NoteStyleDef {
  id: NoteStyle;
  label: string;
  /** 追加到 reduce system prompt 的风格指令；不改 JSON 结构 */
  instruction: string;
}

export const NOTE_STYLES: NoteStyleDef[] = [
  {
    id: 'standard',
    label: '标准课程',
    instruction:
      '风格：完整课程笔记。每个分段 4-6 条要点，讲清原理与动机，保留关键术语 / 命令 / 代码符号的原始写法。',
  },
  {
    id: 'brief',
    label: '精简速览',
    instruction:
      '风格：精简速览。每个分段只留 2-3 条结论性要点，不复述推导过程；keyPoints 只保留 2-3 条最难的；extensions / caveats 各 1-2 条即可。',
  },
  {
    id: 'exam',
    label: '应试复习',
    instruction:
      '风格：应试复习。要点改写成可直接背诵的结论句，突出考点、定义、对比与易错点；caveats 写成记忆钩子。',
  },
  {
    id: 'philosophy',
    label: '思辨延伸',
    instruction:
      '风格：思辨延伸。分段要点提炼观点、前提与隐含假设；extensions 给出反例、对立视角与可继续追问的问题。事实仍以字幕为准，不编造。',
  },
];

export function isNoteStyle(v: unknown): v is NoteStyle {
  return NOTE_STYLES.some((s) => s.id === v);
}

export function noteStyleLabel(id: NoteStyle | undefined): string {
  return NOTE_STYLES.find((s) => s.id === (id ?? 'standard'))?.label ?? '标准课程';
}

export function noteStyleInstruction(id: NoteStyle | undefined): string {
  return NOTE_STYLES.find((s) => s.id === (id ?? 'standard'))!.instruction;
}
