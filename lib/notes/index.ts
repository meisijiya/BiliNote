export * from './types';
export * from './noteKey';
export * from './frontmatter';
export * from './safeSegment';
export * from './contentHash';
export * from './blocksSidecar';
export * from './history';
export * from './legacyPreview';
export * from './migrate';
export * from './fileNoteStore';
export * from './pendingWrites';
export * from './noteListView';
export * from './manualSync';
export * from './trash';
export * from './scan';
export * from './externalState';
export { buildNoteIndexRow } from './noteIndexRow';
export {
  noteStore,
  resolveNoteAccess,
  listTrashEntries,
  restoreTrashEntry,
  purgeTrashEntry,
  ensureTrashCleanup,
  rescanNotesDirectory,
  detectExternalNotes,
  keepExternalDuplicate,
  removeExternalMissingIndex,
  externalNoteHistory,
  clearNoteHistory,
  readNoteHistorySnapshot,
  listHistoryConflicts,
  resolveHistoryConflictEntry,
} from './activeStore';
export type {
  NoteAccess,
  NoteStoreMode,
  NotesRescanResult,
  ExternalNoteReport,
} from './activeStore';
export * from './historyMigration';
export * from './dismissedIssues';
export * from './dismissedNotices';
