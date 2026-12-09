import { describe, expect, it } from 'vitest';
import { createRepo } from '@/engine/db/queries';
import type { SessionSummary } from '@/shared/types';
import { openTestDb } from './sqlite';

const summary: SessionSummary = {
  keyPoints: ['Pricing agreed'],
  decisions: ['Ship Friday'],
  todos: [{ task: 'Send deck', owner: 'B' }],
  followUps: [{ question: 'Budget?', reason: 'unclear' }],
};

describe('Repo', () => {
  it('round-trips sessions, turns, questions, answers and feedback', async () => {
    const { db } = await openTestDb();
    const repo = createRepo(db, () => 1234);
    await repo.createSession('s1', 1000);
    await repo.createSession('s2', 2000);
    await repo.saveTurn({ id: 't1', sessionId: 's1', speaker: 'A', text: 'What is the price?', startMs: 0, endMs: 900 });
    await repo.saveTurn({ id: 't2', sessionId: 's1', speaker: 'B', text: 'It is 49 dollars.', startMs: 1000, endMs: 2000 });
    // upsert: a later save of the same turn replaces text
    await repo.saveTurn({ id: 't2', sessionId: 's1', speaker: 'B', text: 'It is 49 dollars a seat.', startMs: 1000, endMs: 2100 });
    await repo.saveQuestion({ id: 'q1', sessionId: 's1', turnId: 't1', text: 'What is the price?', source: 'detected', askedAtMs: 900 });
    await repo.saveQuestion({ id: 'q2', sessionId: 's1', text: 'Typed one', source: 'typed', askedAtMs: 1500 });
    await repo.saveAnswer({
      questionId: 'q1',
      text: '49 dollars per seat',
      sources: [{ fileName: 'pricing.pdf', page: 2 }],
      provider: 'groq',
      model: 'llama',
      firstTokenMs: 400,
      totalMs: null,
    });
    await repo.saveFeedback({
      questionId: 'q1',
      replyTurnId: 't2',
      feedback: { verdict: 'good', youSaid: '49 a seat', issue: '', better: '', source: 'pricing.pdf p.2' },
    });
    await repo.endSession('s1', 5000, summary);

    const list = await repo.listSessions();
    expect(list.map((s) => s.id)).toEqual(['s2', 's1']);
    expect(list[1]).toEqual({ id: 's1', startedAt: 1000, endedAt: 5000, title: null, summary });
    expect(list[0]!.summary).toBeNull();
    expect(await repo.listSessions(1)).toHaveLength(1);

    const d = await repo.sessionDetail('s1');
    expect(d.turns.map((t) => t.text)).toEqual(['What is the price?', 'It is 49 dollars a seat.']);
    expect(d.turns[1]).toEqual({ id: 't2', sessionId: 's1', speaker: 'B', text: 'It is 49 dollars a seat.', startMs: 1000, endMs: 2100 });
    expect(d.questions).toEqual([
      { id: 'q1', sessionId: 's1', turnId: 't1', text: 'What is the price?', source: 'detected', askedAtMs: 900 },
      { id: 'q2', sessionId: 's1', text: 'Typed one', source: 'typed', askedAtMs: 1500 },
    ]);
    expect(d.feedback).toEqual([
      { questionId: 'q1', verdict: 'good', youSaid: '49 a seat', issue: '', better: '', source: 'pricing.pdf p.2' },
    ]);
    const ans = await db.select<{ sources_json: string; created_at: number; total_ms: number | null }>('SELECT * FROM answers');
    expect(JSON.parse(ans[0]!.sources_json)).toEqual([{ fileName: 'pricing.pdf', page: 2 }]);
    expect(ans[0]!.created_at).toBe(1234);
    expect(ans[0]!.total_ms).toBeNull();
  });

  it('rejects a turn for an unknown session (foreign keys on)', async () => {
    const { db } = await openTestDb();
    const repo = createRepo(db);
    await expect(repo.saveTurn({ id: 't', sessionId: 'nope', speaker: 'A', text: 'x', startMs: 0, endMs: 1 })).rejects.toThrow(/FOREIGN KEY/);
  });

  it('deleteAll wipes every table including the FTS index', async () => {
    const { db } = await openTestDb();
    const repo = createRepo(db);
    await repo.createSession('s1', 1);
    await repo.saveTurn({ id: 't1', sessionId: 's1', speaker: 'A', text: 'hi', startMs: 0, endMs: 1 });
    await repo.saveQuestion({ id: 'q1', sessionId: 's1', text: 'q', source: 'typed', askedAtMs: 0 });
    await repo.saveAnswer({ questionId: 'q1', text: 'a', sources: [], provider: 'p', model: 'm', firstTokenMs: 1, totalMs: 2 });
    await repo.saveFeedback({ questionId: 'q1', replyTurnId: 't1', feedback: { verdict: 'wrong', youSaid: 'x', issue: 'y', better: 'z', source: null } });
    await db.execute("INSERT INTO files (id, path, name, hash, size, kind, indexed_at) VALUES (1,'p','n','h',1,'txt',1)");
    await db.execute("INSERT INTO chunks (file_id, ord, text) VALUES (1, 0, 'secret roadmap')");

    await repo.deleteAll();
    for (const t of ['sessions', 'turns', 'questions', 'answers', 'feedback', 'files', 'chunks']) {
      expect(await db.select(`SELECT * FROM ${t}`)).toEqual([]);
    }
    expect(await db.select("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH '\"roadmap\"'")).toEqual([]);
    expect(await repo.listSessions()).toEqual([]);
  });
});
