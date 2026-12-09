'use client';
import { useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight, FileText, Loader2, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useIsTauri } from '@/components/use-is-tauri';
import { cn, formatBytes } from '@/lib/utils';
import { useFiles } from '@/stores/files';
import { useOverlayUi } from '@/stores/overlay-ui';
import type { IndexedFile } from '@/shared/types';

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

let demoId = 100;
function addDemoFile() {
  const id = ++demoId;
  const path = `demo:C:/Docs/notes-${id}.txt`;
  const files = useFiles.getState();
  files.setIndexing(path, 'indexing');
  setTimeout(() => {
    useFiles.getState().upsertFile({
      id,
      path,
      name: baseName(path),
      hash: String(id),
      size: 2048 + id * 10,
      kind: 'txt',
      indexedAt: Date.now(),
      chunkCount: 2,
    });
  }, 1200);
}

/** Collapsible list of indexed files. Add/remove go through useFiles.onAddFiles / onRemoveFile (wired by the coordinator). */
export function FilesPanel() {
  const open = useOverlayUi((s) => s.filesOpen);
  const setOpen = useOverlayUi((s) => s.setFilesOpen);
  const files = useFiles((s) => s.files);
  const indexing = useFiles((s) => s.indexing);
  const errors = useFiles((s) => s.errors);
  const onAddFiles = useFiles((s) => s.onAddFiles);
  const onRemoveFile = useFiles((s) => s.onRemoveFile);
  const tauri = useIsTauri();
  const [note, setNote] = useState<string | null>(null);

  const pending = Object.entries(indexing).filter(([p]) => !files.some((f) => f.path === p));
  const busy = pending.some(([, s]) => s === 'indexing');

  const add = async () => {
    setNote(null);
    if (onAddFiles) {
      try {
        await onAddFiles();
      } catch (err) {
        setNote(err instanceof Error ? err.message : 'Could not add files');
      }
    } else if (!tauri) {
      addDemoFile();
    } else {
      setNote('File import is not available yet.');
    }
    setOpen(true);
  };

  const remove = async (file: IndexedFile) => {
    try {
      if (onRemoveFile) await onRemoveFile(file);
      useFiles.getState().removeFile(file.path);
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'Could not remove file');
    }
  };

  return (
    <section className="border-t border-white/[0.08]">
      <div className="flex items-center gap-1 px-2 py-1">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex items-center gap-1.5 rounded px-1 py-1 text-[12px] font-medium text-zinc-300 hover:text-zinc-50"
          aria-expanded={open}
        >
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          Files
          <span className="text-zinc-500">{files.length}</span>
          {busy && <Loader2 className="size-3 animate-spin text-sky-300" />}
        </button>
        <Button size="xs" variant="ghost" className="ml-auto" onClick={() => void add()}>
          <Plus /> Add
        </Button>
      </div>
      {open && (
        <div className="max-h-36 overflow-y-auto px-2 pb-2">
          {files.length === 0 && pending.length === 0 && (
            <p className="px-1 py-1 text-[11.5px] text-zinc-500">
              Add PDF, DOCX, TXT or MD files. Answers use them first.
            </p>
          )}
          <ul className="flex flex-col">
            {files.map((f) => (
              <li key={f.path} className="group flex items-center gap-2 rounded px-1 py-1 hover:bg-white/[0.04]">
                <FileText className="size-3.5 shrink-0 text-zinc-500" />
                <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-200" title={f.path}>
                  {f.name}
                </span>
                <span className="shrink-0 text-[10.5px] tabular-nums text-zinc-500">
                  {f.chunkCount} chunks · {formatBytes(f.size)}
                </span>
                <button
                  type="button"
                  onClick={() => void remove(f)}
                  className="rounded p-0.5 text-zinc-500 opacity-0 hover:bg-white/10 hover:text-zinc-100 focus-visible:opacity-100 group-hover:opacity-100"
                  aria-label={`Remove ${f.name}`}
                >
                  <X className="size-3" />
                </button>
              </li>
            ))}
            {pending.map(([path, state]) => (
              <li key={path} className="flex items-center gap-2 rounded px-1 py-1">
                {state === 'indexing' ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-300" />
                ) : (
                  <AlertCircle className="size-3.5 shrink-0 text-red-400" />
                )}
                <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-300" title={path}>
                  {baseName(path)}
                </span>
                <span className={cn('shrink-0 text-[10.5px]', state === 'error' ? 'text-red-300' : 'text-zinc-500')}>
                  {state === 'error' ? (errors[path] ?? 'Failed') : 'Indexing'}
                </span>
                {state === 'error' && (
                  <button
                    type="button"
                    onClick={() => useFiles.getState().setIndexing(path, null)}
                    className="rounded p-0.5 text-zinc-500 hover:bg-white/10 hover:text-zinc-100"
                    aria-label="Dismiss"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </li>
            ))}
          </ul>
          {note && <p className="px-1 pt-1 text-[11px] text-amber-300">{note}</p>}
        </div>
      )}
    </section>
  );
}
