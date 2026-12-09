import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createKnowledgeService, parseAndChunk, sha256Hex, type ParseFn } from '@/engine/knowledge';
import { createWorkerParser, type WorkerLike } from '@/engine/knowledge/worker-client';
import type { IngestRequest, IngestResponse } from '@/engine/knowledge/ingest.worker';
import type { SqlExecutor } from '@/engine/contracts';
import { openTestDb } from '../db/sqlite';

const enc = (s: string) => new TextEncoder().encode(s);
const fixtures = join(process.cwd(), 'tests/engine/fixtures/files');

function memFs(initial: Record<string, Uint8Array | string>) {
  const files = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(initial)) files.set(k, typeof v === 'string' ? enc(v) : v);
  return {
    files,
    readFile: vi.fn(async (p: string) => {
      const b = files.get(p);
      if (!b) throw new Error(`ENOENT ${p}`);
      return b;
    }),
  };
}

describe('KnowledgeService', () => {
  it('indexes, skips unchanged files and re-indexes when the hash changes', async () => {
    const { db } = await openTestDb();
    const fs = memFs({ 'C:\\docs\\notes.txt': 'The launch date is March 3rd for the mobile app.' });
    const parse = vi.fn<ParseFn>(parseAndChunk);
    let t = 100;
    const svc = createKnowledgeService({ db, readFile: fs.readFile, parseInWorker: parse, now: () => t++ });

    const f1 = await svc.indexFile('C:\\docs\\notes.txt');
    expect(f1).toMatchObject({ path: 'C:\\docs\\notes.txt', name: 'notes.txt', kind: 'txt', chunkCount: 1, indexedAt: 100 });
    expect(f1.hash).toBe(await sha256Hex(enc('The launch date is March 3rd for the mobile app.')));
    expect((await svc.search('When is the launch?'))[0]).toMatchObject({ fileName: 'notes.txt', page: null });

    const again = await svc.indexFile('C:\\docs\\notes.txt');
    expect(again).toEqual(f1);
    expect(parse).toHaveBeenCalledTimes(1);

    fs.files.set('C:\\docs\\notes.txt', enc('Budget approval is pending with finance.'));
    const f2 = await svc.indexFile('C:\\docs\\notes.txt');
    expect(parse).toHaveBeenCalledTimes(2);
    expect(f2.id).toBe(f1.id);
    expect(f2.hash).not.toBe(f1.hash);
    expect(await svc.search('launch date')).toEqual([]);
    expect((await svc.search('finance budget'))[0]!.fileId).toBe(f1.id);
    expect(await svc.listFiles()).toEqual([f2]);
  });

  it('indexes PDF and DOCX fixtures with page numbers', async () => {
    const { db } = await openTestDb();
    const fs = memFs({
      '/d/sample.pdf': new Uint8Array(readFileSync(join(fixtures, 'sample.pdf'))),
      '/d/sample.docx': new Uint8Array(readFileSync(join(fixtures, 'sample.docx'))),
    });
    const svc = createKnowledgeService({ db, readFile: fs.readFile });
    await svc.indexFile('/d/sample.pdf');
    await svc.indexFile('/d/sample.docx');
    expect((await svc.search('How much is the Pro seat price?'))[0]).toMatchObject({ fileName: 'sample.pdf', page: 2 });
    expect((await svc.search('when is the security review'))[0]).toMatchObject({ fileName: 'sample.docx', page: null });
    expect((await svc.listFiles()).map((f) => f.name)).toEqual(['sample.docx', 'sample.pdf']);
  });

  it('removes a file and its chunks from search', async () => {
    const { db } = await openTestDb();
    const fs = memFs({ 'a.md': '# Roadmap\n\nQ3 roadmap ships offline mode.' });
    const svc = createKnowledgeService({ db, readFile: fs.readFile });
    const f = await svc.indexFile('a.md');
    expect(await svc.search('roadmap')).toHaveLength(1);
    await svc.removeFile(f.id);
    expect(await svc.search('roadmap')).toEqual([]);
    expect(await svc.listFiles()).toEqual([]);
    expect(await db.select('SELECT * FROM chunks')).toEqual([]);
  });

  it('rejects unsupported kinds and empty files with clear errors, keeping the old index', async () => {
    const { db } = await openTestDb();
    const fs = memFs({ 'sheet.xlsx': 'x', 'a.txt': 'alpha beta gamma' });
    const svc = createKnowledgeService({ db, readFile: fs.readFile });
    await expect(svc.indexFile('sheet.xlsx')).rejects.toThrow(/Unsupported file type: "sheet.xlsx"/);
    expect(fs.readFile).not.toHaveBeenCalled();

    await svc.indexFile('a.txt');
    fs.files.set('a.txt', enc('   '));
    await expect(svc.indexFile('a.txt')).rejects.toThrow(/No text found in "a.txt"/);
    expect(await svc.search('gamma')).toHaveLength(1);
  });

  it('keeps the old index when a re-index insert fails halfway', async () => {
    const { db } = await openTestDb();
    let failNext = false;
    let chunkInserts = 0;
    const flaky: SqlExecutor = {
      select: (sql, params) => db.select(sql, params),
      async execute(sql, params) {
        if (/^INSERT INTO chunks/.test(sql) && failNext && ++chunkInserts === 2) throw new Error('disk full');
        return db.execute(sql, params);
      },
    };
    const words = (w: string, n: number) => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');
    const fs = memFs({ 'big.txt': 'oldalpha ' + words('o', 50) });
    const svc = createKnowledgeService({ db: flaky, readFile: fs.readFile });
    const before = await svc.indexFile('big.txt');
    const chunksBefore = await db.select('SELECT id, text FROM chunks ORDER BY id');

    // ~300 chunks -> 2 insert batches of 200; the second one fails
    fs.files.set('big.txt', enc('newbeta ' + words('n', 30_000)));
    failNext = true;
    await expect(svc.indexFile('big.txt')).rejects.toThrow(/disk full/);
    expect(chunkInserts).toBe(2);

    expect(await db.select('SELECT id, text FROM chunks ORDER BY id')).toEqual(chunksBefore);
    expect(await svc.listFiles()).toEqual([before]);
    expect(await svc.search('oldalpha')).toHaveLength(1);
    expect(await svc.search('newbeta')).toEqual([]);

    // and a later successful re-index swaps generations with a consistent chunk_count
    failNext = false;
    const after = await svc.indexFile('big.txt');
    const n = (await db.select<{ n: number }>('SELECT count(*) AS n FROM chunks'))[0]!.n;
    expect(after.chunkCount).toBe(n);
    expect(n).toBeGreaterThan(200);
    expect(await svc.search('oldalpha')).toEqual([]);
    expect(await svc.search('newbeta')).toHaveLength(1);
  });

  it('drops a new file when its first insert fails, and flags interrupted files as indexing', async () => {
    const { db } = await openTestDb();
    const failing: SqlExecutor = {
      select: (sql, params) => db.select(sql, params),
      async execute(sql, params) {
        if (/^INSERT INTO chunks/.test(sql)) throw new Error('boom');
        return db.execute(sql, params);
      },
    };
    const fs = memFs({ 'a.txt': 'alpha beta' });
    await expect(createKnowledgeService({ db: failing, readFile: fs.readFile }).indexFile('a.txt')).rejects.toThrow(/boom/);
    expect(await db.select('SELECT * FROM files')).toEqual([]);

    const svc = createKnowledgeService({ db, readFile: fs.readFile });
    const f = await svc.indexFile('a.txt');
    expect(f.indexing).toBe(false);
    await db.execute("UPDATE files SET hash = '' WHERE id = ?", [f.id]); // simulate a crash mid-index
    expect((await svc.listFiles())[0]!.indexing).toBe(true);
    expect(await svc.search('alpha')).toEqual([]);
  });

  it('re-indexes after an interrupted index (pending hash)', async () => {
    const { db } = await openTestDb();
    const fs = memFs({ 'a.txt': 'alpha beta gamma' });
    const svc = createKnowledgeService({ db, readFile: fs.readFile });
    const f = await svc.indexFile('a.txt');
    await db.execute("UPDATE files SET hash = '' WHERE id = ?", [f.id]); // simulate crash mid-index
    const again = await svc.indexFile('a.txt');
    expect(again.hash).toBe(f.hash);
    expect(await svc.search('alpha')).toHaveLength(1);
  });

  it('serializes concurrent indexFile calls', async () => {
    const { db } = await openTestDb();
    const fs = memFs({ 'a.txt': 'one two three alpha', 'b.txt': 'four five six beta' });
    const svc = createKnowledgeService({ db, readFile: fs.readFile });
    const [a, b, a2] = await Promise.all([svc.indexFile('a.txt'), svc.indexFile('b.txt'), svc.indexFile('a.txt')]);
    expect(a2).toEqual(a);
    expect(b.id).not.toBe(a.id);
    expect(await svc.listFiles()).toHaveLength(2);
  });
});

describe('createWorkerParser', () => {
  it('round-trips through a worker-like channel and surfaces errors', async () => {
    const listeners: ((e: MessageEvent<IngestResponse>) => void)[] = [];
    const worker: WorkerLike = {
      addEventListener: ((type: string, fn: (e: MessageEvent<IngestResponse>) => void) => {
        if (type === 'message') listeners.push(fn);
      }) as WorkerLike['addEventListener'],
      postMessage(msg: IngestRequest) {
        void parseAndChunk(msg.name, msg.kind, msg.bytes).then(
          (chunks) => listeners.forEach((l) => l({ data: { id: msg.id, chunks } } as MessageEvent<IngestResponse>)),
          (err: Error) => listeners.forEach((l) => l({ data: { id: msg.id, error: err.message } } as MessageEvent<IngestResponse>)),
        );
      },
    };
    const parse = createWorkerParser(worker);
    const input = enc('hello worker world');
    expect(await parse('a.txt', 'txt', input)).toEqual([{ page: null, ord: 0, text: 'hello worker world' }]);
    expect(input.byteLength).toBe(18); // caller's buffer not detached
    await expect(parse('a.bin', 'bin' as never, input)).rejects.toThrow(/Unsupported/);
  });
});
