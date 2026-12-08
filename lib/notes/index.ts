export * from './types';
export * from './noteKey';
export * from './dexieNoteStore';
export * from './frontmatter';
export * from './safeSegment';
export * from './contentHash';
export * from './blocksSidecar';
export * from './history';
export * from './migrate';
export * from './migrateReferences';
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
  getActiveNoteStore,
  listTrashEntries,
  restoreTrashEntry,
  purgeTrashEntry,
  ensureTrashCleanup,
  rescanNotesDirectory,
  detectExternalNotes,
  keepExternalDuplicate,
  assignExternalNewKey,
  removeExternalMissingIndex,
  externalNoteHistory,
} from './activeStore';
export type {
  NoteAccess,
  NoteStoreMode,
  NotesRescanResult,
  ExternalNoteReport,
} from './activeStore';
