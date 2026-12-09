import { describe, expect, it } from 'vitest';
import { buildFtsQuery, searchChunks } from '@/engine/knowledge/search';
import type { SqlExecutor } from '@/engine/contracts';
import { openTestDb } from '../db/sqlite';

describe('buildFtsQuery', () => {
  it('drops stop words and call fillers, lowercases, dedupes and quotes', () => {
    expect(buildFtsQuery('Um, so like, what is the PRICING for the Pro tier? Pricing!')).toBe('"pricing" OR "pro" OR "tier"');
    expect(buildFtsQuery("Okay yeah, what's our churn rate in Q3?")).toBe('"churn" OR "rate" OR "q3"');
  });

  it('keeps numbers and non-ASCII words', () => {
    expect(buildFtsQuery('Is it 49 or 5 dollars in München?')).toBe('"49" OR "5" OR "dollars" OR "münchen"');
  });

  it('keeps Devanagari words whole (combining marks) and drops Hindi/Hinglish fillers', () => {
    expect(buildFtsQuery('हिंदी नीति क्या है')).toBe('"हिंदी" OR "नीति"');
    expect(buildFtsQuery('Yeh pricing policy kya hai, matlab?')).toBe('"pricing" OR "policy"');
    // a 2-code-point word survives; a lone letter does not
    expect(buildFtsQuery('कर क')).toBe('"कर"');
  });

  it('neutralizes FTS syntax in the input', () => {
    const q = buildFtsQuery('"a" OR NEAR( kubernetes* -docker ^col:x AND');
    expect(q).toBe('"near" OR "kubernetes" OR "docker" OR "col"'); // single letters dropped
  });

  it('returns null when nothing is left', () => {
    expect(buildFtsQuery('')).toBeNull();
    expect(buildFtsQuery('   ?!,. ')).toBeNull();
    expect(buildFtsQuery('um, uh, so, like, you know, what is it?')).toBeNull();
    expect(buildFtsQuery('"a" OR NEAR(')).toBe('"near"');
  });
});

async function seed(db: SqlExecutor) {
  await db.execute("INSERT INTO files (id, path, name, hash, size, kind, indexed_at) VALUES (1, 'C:/d/pricing.pdf', 'pricing.pdf', 'h', 1, 'pdf', 1)");
  await db.execute("INSERT INTO files (id, path, name, hash, size, kind, indexed_at) VALUES (2, 'C:/d/notes.md', 'notes.md', 'h', 1, 'md', 1)");
  const rows: [number, number | null, string][] = [
    [1, 1, 'Company overview and history of the team.'],
    [1, 2, 'The Pro tier pricing is 49 dollars per seat per month. Pro tier pricing includes support.'],
    [1, 3, 'Enterprise pricing is custom and negotiated.'],
    [2, null, 'Meeting notes: churn fell to 2 percent; the tier change helped.'],
    [2, null, 'Lunch menu for Friday.'],
  ];
  let ord = 0;
  for (const [f, p, t] of rows) await db.execute('INSERT INTO chunks (file_id, page, ord, text) VALUES (?, ?, ?, ?)', [f, p, ord++, t]);
}

describe('searchChunks', () => {
  it('ranks by bm25 with file name and page, respecting the limit', async () => {
    const { db } = await openTestDb();
    await seed(db);
    const res = await searchChunks(db, 'Um, what is the pricing for the Pro tier?');
    expect(res.length).toBe(3);
    expect(res[0]).toMatchObject({ fileId: 1, fileName: 'pricing.pdf', page: 2 });
    expect(res[0]!.text).toContain('49 dollars');
    for (let i = 1; i < res.length; i++) expect(res[i]!.score).toBeGreaterThanOrEqual(res[i - 1]!.score);
    expect(res.map((r) => r.text).join(' ')).not.toContain('Lunch');

    expect(await searchChunks(db, 'pricing tier', 1)).toHaveLength(1);
    const notes = await searchChunks(db, 'churn');
    expect(notes).toEqual([expect.objectContaining({ fileName: 'notes.md', page: null })]);
  });

  it('finds Devanagari and Hinglish chunks', async () => {
    const { db } = await openTestDb();
    await seed(db);
    await db.execute("INSERT INTO chunks (file_id, page, ord, text) VALUES (2, NULL, 9, 'छुट्टी नीति: हर कर्मचारी को साल में 24 दिन की छुट्टी मिलती है।')");
    const hi = await searchChunks(db, 'छुट्टी नीति क्या है?');
    expect(hi[0]).toMatchObject({ fileName: 'notes.md' });
    expect(hi[0]!.text).toContain('24 दिन');
    // a prefix of a Devanagari word must not match (marks are part of the token)
    expect(await searchChunks(db, 'छुट')).toEqual([]);
  });

  it('hides chunks of files that are still indexing (hash empty)', async () => {
    const { db } = await openTestDb();
    await seed(db);
    expect(await searchChunks(db, 'churn')).toHaveLength(1);
    await db.execute("UPDATE files SET hash = '' WHERE id = 2");
    expect(await searchChunks(db, 'churn')).toEqual([]);
    // the filter does not eat into the limit
    const res = await searchChunks(db, 'pricing tier', 2);
    expect(res).toHaveLength(2);
    expect(res.every((r) => r.fileId === 1)).toBe(true);
  });

  it('returns [] for empty, stop-word-only or hostile questions', async () => {
    const { db } = await openTestDb();
    await seed(db);
    expect(await searchChunks(db, '')).toEqual([]);
    expect(await searchChunks(db, 'so, um, what is it?')).toEqual([]);
    expect(await searchChunks(db, '"a" OR NEAR(')).toEqual([]);
    expect(await searchChunks(db, 'pricing', 0)).toEqual([]);
  });

  it('stays under 20 ms (median) on 5k chunks', async () => {
    const { raw, db } = await openTestDb();
    const vocab = Array.from({ length: 4000 }, (_, i) => `term${i.toString(36)}`);
    let seedN = 42;
    const rnd = () => ((seedN = (seedN * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    raw.exec("INSERT INTO files (id, path, name, hash, size, kind, indexed_at) VALUES (1, 'big.pdf', 'big.pdf', 'h', 1, 'pdf', 1)");
    const ins = raw.prepare('INSERT INTO chunks (file_id, page, ord, text) VALUES (1, ?, ?, ?)');
    raw.transaction(() => {
      for (let i = 0; i < 5000; i++) {
        const w = Array.from({ length: 120 }, () => vocab[Math.floor(rnd() ** 2 * vocab.length)]!);
        if (i % 50 === 0) w.push('revenue', 'forecast');
        ins.run(Math.floor(i / 5) + 1, i, w.join(' '));
      }
    })();
    const questions = [
      'What is the revenue forecast for next quarter?',
      'Can you tell me about term1 and term2 and term3?',
      'how does terma compare with termb and termc',
      'um so what about the forecast',
    ];
    for (const q of questions) await searchChunks(db, q); // warm up
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      const res = await searchChunks(db, questions[i % questions.length]!);
      times.push(performance.now() - t0);
      expect(res.length).toBeLessThanOrEqual(4);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)]!;
    console.log(`[perf] searchChunks 5k chunks: median ${median.toFixed(2)} ms, p95 ${times[Math.floor(times.length * 0.95)]!.toFixed(2)} ms`);
    expect(median).toBeLessThan(20);
  });
});
