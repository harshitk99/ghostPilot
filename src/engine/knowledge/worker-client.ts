// Main-thread side of ingest.worker.ts: turns a Worker into the `parseInWorker` function that
// createKnowledgeService accepts. session.ts creates the Worker (bundler-specific URL syntax).
import type { ParseFn } from './index';
import type { IngestRequest, IngestResponse } from './ingest.worker';
import type { Chunk } from './types';

export interface WorkerLike {
  postMessage(msg: IngestRequest, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<IngestResponse>) => void): void;
  addEventListener(type: 'error', fn: (e: ErrorEvent) => void): void;
}

export function createWorkerParser(worker: WorkerLike): ParseFn {
  let nextId = 1;
  const pending = new Map<number, { resolve: (c: Chunk[]) => void; reject: (e: Error) => void }>();
  worker.addEventListener('message', (e: MessageEvent<IngestResponse>) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if ('error' in e.data) p.reject(new Error(e.data.error));
    else p.resolve(e.data.chunks);
  });
  worker.addEventListener('error', (e: ErrorEvent) => {
    const err = new Error(`ingest worker failed: ${e.message}`);
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  });
  return (name, kind, bytes) =>
    new Promise<Chunk[]>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      // Copy so the caller's buffer stays usable, then transfer the copy (zero-copy hand-off).
      const copy = bytes.slice();
      worker.postMessage({ id, name, kind, bytes: copy }, [copy.buffer]);
    });
}
