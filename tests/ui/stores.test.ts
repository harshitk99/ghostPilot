import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TURNS, useSession } from '@/stores/session';
import { useCards } from '@/stores/cards';
import { useFiles } from '@/stores/files';
import { deepMerge, useSettings } from '@/stores/settings';
import { mockHistoryLoader, useHistory } from '@/stores/history';
import { parseSettings } from '@/lib/settings-store';
import { buildHotkeyMap, formatHotkey, isValidAccelerator, planHotkeys } from '@/lib/hotkeys';
import { runDemo, stopDemo } from '@/lib/demo';
import { DEFAULT_SETTINGS } from '@/shared/schemas';
import type { IndexedFile, Turn } from '@/shared/types';

const turn = (i: number, speaker: 'A' | 'B' = 'A'): Turn => ({
  id: `t${i}`,
  sessionId: 's',
  speaker,
  text: `line ${i}`,
  startMs: i,
  endMs: i + 1,
});

describe('useSession', () => {
  beforeEach(() => useSession.getState().reset());

  it('sets startedAt on listening and clears it on idle', () => {
    const s = useSession.getState();
    s.setStatus('starting');
    expect(useSession.getState().startedAt).toBeNull();
    s.setStatus('listening');
    const t = useSession.getState().startedAt;
    expect(t).toBeTypeOf('number');
    s.setStatus('paused');
    expect(useSession.getState().startedAt).toBe(t);
    s.setStatus('idle');
    expect(useSession.getState().startedAt).toBeNull();
  });

  it('records error message only for error status', () => {
    useSession.getState().setStatus('error', 'mic lost');
    expect(useSession.getState().error).toBe('mic lost');
    useSession.getState().setStatus('idle');
    expect(useSession.getState().error).toBeNull();
  });

  it('addTurn clears the partial for that speaker and caps turns', () => {
    const s = useSession.getState();
    s.setPartial('A', 'hello wor');
    s.setPartial('B', 'yes');
    s.addTurn(turn(0, 'A'));
    expect(useSession.getState().partial).toEqual({ A: '', B: 'yes' });
    for (let i = 1; i < MAX_TURNS + 25; i++) s.addTurn(turn(i));
    const turns = useSession.getState().turns;
    expect(turns).toHaveLength(MAX_TURNS);
    expect(turns.at(-1)?.id).toBe(`t${MAX_TURNS + 24}`);
  });

  it('clamps levels and keeps stealth across reset', () => {
    const s = useSession.getState();
    s.setLevel('A', 4);
    s.setLevel('B', -1);
    expect(useSession.getState().levels).toEqual({ A: 1, B: 0 });
    s.setStealth({ protected: true, supported: true, windowsBuild: 22631 });
    s.dismissConsent();
    s.reset();
    expect(useSession.getState().stealth?.windowsBuild).toBe(22631);
    expect(useSession.getState().consentDismissed).toBe(false);
  });
});

describe('useCards', () => {
  beforeEach(() => useCards.getState().clear());

  it('runs a suggestion through pending -> streaming -> done', () => {
    const c = useCards.getState();
    c.startSuggestion({ id: 'q1', text: 'When?' }, true);
    expect(useCards.getState().suggestions.q1).toMatchObject({ status: 'pending', text: '', timings: { speculative: true } });
    c.appendSuggestion('q1', 'Next');
    c.setTimings('q1', { firstTokenMs: 420 });
    c.appendSuggestion('q1', 'Next week');
    expect(useCards.getState().suggestions.q1).toMatchObject({ status: 'streaming', text: 'Next week' });
    c.finishSuggestion('q1', [{ fileName: 'a.pdf', page: 3 }], { doneMs: 900, provider: 'groq' });
    const card = useCards.getState().suggestions.q1!;
    expect(card.status).toBe('done');
    expect(card.sources).toEqual([{ fileName: 'a.pdf', page: 3 }]);
    expect(card.timings).toEqual({ speculative: true, firstTokenMs: 420, doneMs: 900, provider: 'groq' });
    expect(useCards.getState().order).toEqual(['q1']);
  });

  it('ignores appends after cancel or error, and unknown ids', () => {
    const c = useCards.getState();
    c.startSuggestion({ id: 'q1', text: 'a' });
    c.cancelSuggestion('q1');
    c.appendSuggestion('q1', 'late');
    expect(useCards.getState().suggestions.q1).toMatchObject({ status: 'cancelled', text: '' });
    c.startSuggestion({ id: 'q2', text: 'b' });
    c.failSuggestion('q2', 'timeout');
    c.appendSuggestion('q2', 'late');
    expect(useCards.getState().suggestions.q2).toMatchObject({ status: 'error', error: 'timeout', text: '' });
    c.appendSuggestion('nope', 'x');
    expect(useCards.getState().suggestions.nope).toBeUndefined();
  });

  it('adds feedback, replacing per question, and adds feedback-only questions to order', () => {
    const c = useCards.getState();
    const fb = (verdict: 'good' | 'wrong') => ({
      questionId: 'q9',
      question: 'q',
      reply: 'r',
      feedback: { verdict, youSaid: 'x', issue: '', better: '', source: null },
      createdAtMs: 1,
    });
    c.addFeedback(fb('wrong'));
    c.addFeedback(fb('good'));
    expect(useCards.getState().feedback).toHaveLength(1);
    expect(useCards.getState().feedback[0]?.feedback.verdict).toBe('good');
    expect(useCards.getState().order).toEqual(['q9']);
  });

  it('caps order and prunes old suggestions', () => {
    const c = useCards.getState();
    for (let i = 0; i < 40; i++) c.startSuggestion({ id: `q${i}`, text: String(i) });
    const { order, suggestions } = useCards.getState();
    expect(order).toHaveLength(30);
    expect(order[0]).toBe('q10');
    expect(Object.keys(suggestions)).toHaveLength(30);
    expect(suggestions.q0).toBeUndefined();
  });
});

describe('useFiles', () => {
  const file = (path: string, chunkCount = 1): IndexedFile => ({
    id: 1,
    path,
    name: path,
    hash: 'h',
    size: 10,
    kind: 'txt',
    indexedAt: 0,
    chunkCount,
  });
  beforeEach(() => useFiles.setState({ files: [], indexing: {}, errors: {}, onAddFiles: null, onRemoveFile: null }));

  it('tracks indexing -> upsert -> remove', () => {
    const f = useFiles.getState();
    f.setIndexing('a.txt', 'indexing');
    expect(useFiles.getState().indexing).toEqual({ 'a.txt': 'indexing' });
    f.upsertFile(file('a.txt'));
    f.upsertFile(file('a.txt', 5));
    expect(useFiles.getState().files).toHaveLength(1);
    expect(useFiles.getState().files[0]?.chunkCount).toBe(5);
    expect(useFiles.getState().indexing).toEqual({});
    f.setIndexing('b.pdf', 'error', 'bad pdf');
    expect(useFiles.getState().errors['b.pdf']).toBe('bad pdf');
    f.removeFile('a.txt');
    f.setIndexing('b.pdf', null);
    expect(useFiles.getState()).toMatchObject({ files: [], indexing: {}, errors: {} });
  });

  it('setHandlers only replaces given handlers', async () => {
    let added = 0;
    useFiles.getState().setHandlers({ onAddFiles: async () => void added++ });
    useFiles.getState().setHandlers({ onRemoveFile: async () => {} });
    await useFiles.getState().onAddFiles?.();
    expect(added).toBe(1);
    expect(useFiles.getState().onRemoveFile).toBeTypeOf('function');
  });
});

describe('useSettings', () => {
  beforeEach(() => useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: false }));

  it('deepMerge merges nested objects and ignores undefined', () => {
    const out = deepMerge(DEFAULT_SETTINGS, { features: { feedback: false }, overlay: { opacity: undefined } });
    expect(out.features).toEqual({ ...DEFAULT_SETTINGS.features, feedback: false });
    expect(out.overlay.opacity).toBe(DEFAULT_SETTINGS.overlay.opacity);
    expect(DEFAULT_SETTINGS.features.feedback).toBe(true);
  });

  it('update applies a deep partial and rejects invalid values', async () => {
    await useSettings.getState().update({ hotkeys: { panic: 'Alt+P' } });
    expect(useSettings.getState().settings.hotkeys.panic).toBe('Alt+P');
    expect(useSettings.getState().settings.hotkeys.answerLast).toBe(DEFAULT_SETTINGS.hotkeys.answerLast);
    await useSettings.getState().update({ overlay: { opacity: 5 } });
    expect(useSettings.getState().settings.overlay.opacity).toBe(DEFAULT_SETTINGS.overlay.opacity);
  });

  it('load falls back to defaults outside a browser; reset restores defaults', async () => {
    await useSettings.getState().update({ features: { answerSuggestions: false } });
    await useSettings.getState().load();
    expect(useSettings.getState().loaded).toBe(true);
    await useSettings.getState().update({ features: { answerSuggestions: false } });
    await useSettings.getState().reset();
    expect(useSettings.getState().settings).toEqual(DEFAULT_SETTINGS);
  });

  it('parseSettings returns defaults on invalid data', () => {
    expect(parseSettings({ version: 2 })).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    const ok = { ...DEFAULT_SETTINGS, overlay: { opacity: 0.5, clickThrough: true } };
    expect(parseSettings(ok)).toEqual(ok);
  });
});

describe('useHistory', () => {
  it('loads mock data newest first and reports loader errors', async () => {
    useHistory.getState().setLoader(mockHistoryLoader);
    await useHistory.getState().load();
    const { entries } = useHistory.getState();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]!.startedAt).toBeGreaterThanOrEqual(entries.at(-1)!.startedAt);
    useHistory.getState().setLoader(async () => {
      throw new Error('db closed');
    });
    await useHistory.getState().load();
    expect(useHistory.getState().error).toBe('db closed');
  });
});

describe('hotkey helpers', () => {
  it('formats and validates accelerators', () => {
    expect(formatHotkey('CommandOrControl+Shift+H')).toBe('Ctrl+Shift+H');
    expect(isValidAccelerator('CommandOrControl+Shift+Space')).toBe(true);
    expect(isValidAccelerator('Ctrl++')).toBe(false);
    expect(isValidAccelerator('')).toBe(false);
  });

  it('maps each default hotkey to its action', () => {
    const map = buildHotkeyMap(DEFAULT_SETTINGS.hotkeys);
    expect(map.size).toBe(6);
    expect(map.get('commandorcontrol+alt+q')).toBe('panic');
  });
});

describe('parseSettings salvage', () => {
  it('keeps valid sections and fields when one field is invalid', () => {
    const stored = {
      ...DEFAULT_SETTINGS,
      hotkeys: { ...DEFAULT_SETTINGS.hotkeys, panic: 'Alt+P' },
      features: { answerSuggestions: false, feedback: 'yes', speculativeStart: false },
      overlay: { opacity: 99, clickThrough: true },
    };
    const out = parseSettings(stored);
    expect(out.hotkeys.panic).toBe('Alt+P');
    expect(out.features).toEqual({ answerSuggestions: false, feedback: true, speculativeStart: false });
    expect(out.overlay).toEqual({ opacity: DEFAULT_SETTINGS.overlay.opacity, clickThrough: true });
  });

  it('fills missing sections/fields from defaults and drops unknown keys', () => {
    const out = parseSettings({ version: 1, privacy: { saveTranscripts: false }, junk: 1 });
    expect(out.privacy).toEqual({ saveTranscripts: false, showConsentReminder: true });
    expect(out.stt).toEqual(DEFAULT_SETTINGS.stt);
    expect('junk' in out).toBe(false);
  });
});

describe('planHotkeys', () => {
  it('reports invalid and duplicate shortcuts', () => {
    const { map, errors } = planHotkeys({
      ...DEFAULT_SETTINGS.hotkeys,
      answerLast: DEFAULT_SETTINGS.hotkeys.toggleOverlay,
      panic: '',
    });
    expect(map.size).toBe(4);
    expect(errors.answerLast).toMatch(/Same keys/);
    expect(errors.panic).toMatch(/not a valid/);
    expect(errors.toggleOverlay).toBeUndefined();
  });
});

describe('demo mode', () => {
  const g = globalThis as { window?: unknown };
  beforeEach(() => {
    vi.useFakeTimers();
    useSession.getState().reset();
    useSession.getState().setStealth(null);
    useFiles.setState({ files: [] });
  });
  afterEach(() => {
    stopDemo();
    delete g.window;
    vi.useRealTimers();
  });

  it('never runs inside Tauri', () => {
    g.window = { __TAURI_INTERNALS__: {} };
    runDemo();
    vi.advanceTimersByTime(5000);
    expect(useSession.getState().status).toBe('idle');
    expect(useSession.getState().stealth).toBeNull();
    expect(useFiles.getState().files).toEqual([]);
  });

  it('stopDemo undoes status, stealth, cards and demo files but keeps real files', () => {
    runDemo();
    useFiles.getState().upsertFile({ id: 9, path: 'C:/real.pdf', name: 'real.pdf', hash: 'r', size: 1, kind: 'pdf', indexedAt: 0, chunkCount: 1 });
    vi.advanceTimersByTime(12000);
    expect(useSession.getState().status).toBe('listening');
    expect(useSession.getState().stealth?.protected).toBe(true);
    stopDemo();
    expect(useSession.getState().status).toBe('idle');
    expect(useSession.getState().stealth).toBeNull();
    expect(useCards.getState().order).toEqual([]);
    expect(useFiles.getState().files.map((f) => f.path)).toEqual(['C:/real.pdf']);
  });
});

describe('useHistory fail closed', () => {
  it('returns an empty list in Tauri when no loader is wired', async () => {
    const g = globalThis as { window?: unknown };
    g.window = { __TAURI_INTERNALS__: {} };
    useHistory.getState().setLoader(null);
    await useHistory.getState().load();
    expect(useHistory.getState().entries).toEqual([]);
    delete g.window;
    await useHistory.getState().load();
    expect(useHistory.getState().entries.length).toBeGreaterThan(0);
  });
});

describe('useHistory late wiring', () => {
  it('reloads when a loader is installed after the first load', async () => {
    useHistory.setState({ loaded: false, entries: [] });
    useHistory.getState().setLoader(async () => []);
    await useHistory.getState().load();
    expect(useHistory.getState().entries).toEqual([]);
    useHistory.getState().setLoader(async () => [{ id: 'x', title: 'Real', startedAt: 1, endedAt: 2, summary: null }]);
    await vi.waitFor(() => expect(useHistory.getState().entries.map((e) => e.id)).toEqual(['x']));
  });
});
