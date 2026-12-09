// useFiles — indexed knowledge files (tech doc §2 "User files").
//
// State:
//   files: IndexedFile[]
//   indexing: Record<path, 'indexing' | 'error'>   in-flight / failed files (not yet in `files`)
//   errors: Record<path, string>                    error message for failed paths
//   onAddFiles: (() => Promise<void>) | null        PLACEHOLDER: coordinator wires (open dialog + index)
//   onRemoveFile: ((file: IndexedFile) => Promise<void>) | null  PLACEHOLDER: coordinator wires (delete from DB)
// Actions:
//   setFiles(files)  upsertFile(file)  removeFile(path)
//   setIndexing(path, state | null, error?)    null clears the entry
//   setHandlers({ onAddFiles?, onRemoveFile? })
import { create } from 'zustand';
import type { IndexedFile } from '@/shared/types';

export type IndexingState = 'indexing' | 'error';

export interface FilesHandlers {
  onAddFiles?: (() => Promise<void>) | null;
  onRemoveFile?: ((file: IndexedFile) => Promise<void>) | null;
}

export interface FilesState {
  files: IndexedFile[];
  indexing: Record<string, IndexingState>;
  errors: Record<string, string>;
  onAddFiles: (() => Promise<void>) | null;
  onRemoveFile: ((file: IndexedFile) => Promise<void>) | null;

  setFiles: (files: IndexedFile[]) => void;
  upsertFile: (file: IndexedFile) => void;
  removeFile: (path: string) => void;
  setIndexing: (path: string, state: IndexingState | null, error?: string) => void;
  setHandlers: (h: FilesHandlers) => void;
}

const without = <V,>(rec: Record<string, V>, key: string): Record<string, V> => {
  const { [key]: _drop, ...rest } = rec;
  void _drop;
  return rest;
};

export const useFiles = create<FilesState>()((set) => ({
  files: [],
  indexing: {},
  errors: {},
  onAddFiles: null,
  onRemoveFile: null,

  setFiles: (files) => set({ files }),
  upsertFile: (file) =>
    set((s) => {
      const i = s.files.findIndex((f) => f.path === file.path);
      const files = i >= 0 ? s.files.map((f, j) => (j === i ? file : f)) : [...s.files, file];
      return { files, indexing: without(s.indexing, file.path), errors: without(s.errors, file.path) };
    }),
  removeFile: (path) =>
    set((s) => ({
      files: s.files.filter((f) => f.path !== path),
      indexing: without(s.indexing, path),
      errors: without(s.errors, path),
    })),
  setIndexing: (path, state, error) =>
    set((s) => {
      if (state === null) return { indexing: without(s.indexing, path), errors: without(s.errors, path) };
      return {
        indexing: { ...s.indexing, [path]: state },
        errors: state === 'error' ? { ...s.errors, [path]: error ?? 'Could not index file' } : without(s.errors, path),
      };
    }),
  setHandlers: (h) =>
    set((s) => ({
      onAddFiles: h.onAddFiles === undefined ? s.onAddFiles : h.onAddFiles,
      onRemoveFile: h.onRemoveFile === undefined ? s.onRemoveFile : h.onRemoveFile,
    })),
}));
