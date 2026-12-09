// Ingest Web Worker: parses and chunks one file per message, off the UI thread.
// in:  { id, name, kind, bytes }   out: { id, chunks } | { id, error }
// Create with: new Worker(new URL('./ingest.worker.ts', import.meta.url), { type: 'module' })
import { chunkPages } from './chunk';
import { parseDocument } from './parse';
import type { Chunk, FileKind } from './types';

export interface IngestRequest {
  id: number;
  name: string;
  kind: FileKind;
  bytes: Uint8Array;
}
export type IngestResponse = { id: number; chunks: Chunk[] } | { id: number; error: string };

interface WorkerScope {
  onmessage: ((e: MessageEvent<IngestRequest>) => void) | null;
  postMessage(msg: IngestResponse): void;
}
const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (e) => {
  const { id, name, kind, bytes } = e.data;
  void (async () => {
    try {
      const doc = await parseDocument(name, kind, bytes);
      scope.postMessage({ id, chunks: chunkPages(doc.pages) });
    } catch (err) {
      scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
    }
  })();
};
