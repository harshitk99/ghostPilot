import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TURNS, useSession } from '@/stores/session';
import { useCards } from '@/stores/cards';
import { deepMerge, useSettings } from '@/stores/settings';
import { parseSettings } from '@/lib/settings-store';
import { buildHotkeyMap, formatHotkey, isValidAccelerator, parseHotkey, planHotkeys } from '@/lib/hotkeys';
import { runDemo, stopDemo } from '@/lib/demo';
import { DEFAULT_SETTINGS } from '@/shared/schemas';
import type { Turn } from '@/shared/types';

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
    c.finishSuggestion('q1', { doneMs: 900, provider: 'groq' });
    const card = useCards.getState().suggestions.q1!;
    expect(card.status).toBe('done');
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
      feedback: { verdict, youSaid: 'x', issue: '', better: '' },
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

describe('hotkey helpers', () => {
  it('formats and validates accelerators', () => {
    expect(formatHotkey('CommandOrControl+Shift+H')).toBe('Ctrl+Shift+H');
    expect(parseHotkey('ctrl + Shift+H')).toBe('CommandOrControl+Shift+H');
    expect(isValidAccelerator('CommandOrControl+Shift+Space')).toBe(true);
    expect(isValidAccelerator('Ctrl++')).toBe(false);
    expect(isValidAccelerator('')).toBe(false);
  });

  it('maps each default hotkey to its action', () => {
    const map = buildHotkeyMap(DEFAULT_SETTINGS.hotkeys);
    expect(map.size).toBe(7);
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
    const out = parseSettings({ version: 1, privacy: { showConsentReminder: false }, junk: 1 });
    expect(out.privacy).toEqual({ showConsentReminder: false });
    expect(out.stt).toEqual(DEFAULT_SETTINGS.stt);
    expect('junk' in out).toBe(false);
  });

  it('replaces a live model the provider has shut down, and leaves other choices alone', () => {
    const llm = { ...DEFAULT_SETTINGS.llm, live: { provider: 'groq', model: 'llama-3.3-70b-versatile' } };
    expect(parseSettings({ ...DEFAULT_SETTINGS, llm }).llm.live).toEqual({ provider: 'groq', model: 'openai/gpt-oss-120b' });
    const own = { ...DEFAULT_SETTINGS.llm, live: { provider: 'openai', model: 'my-model' } };
    expect(parseSettings({ ...DEFAULT_SETTINGS, llm: own }).llm.live).toEqual(own.live);
  });

  it('loads settings saved before history was removed, keeping the rest', () => {
    const out = parseSettings({
      ...DEFAULT_SETTINGS,
      llm: { ...DEFAULT_SETTINGS.llm, firstTokenTimeoutMs: 2000, summary: { provider: 'google', model: 'x' } },
      privacy: { saveTranscripts: true, showConsentReminder: false },
    });
    expect(out.llm).toEqual({ ...DEFAULT_SETTINGS.llm, firstTokenTimeoutMs: 2000 });
    expect(out.privacy).toEqual({ showConsentReminder: false });
  });
});

describe('planHotkeys', () => {
  it('a saved shortcut that uses the new screen keys keeps working', () => {
    const { map, errors } = planHotkeys({ ...DEFAULT_SETTINGS.hotkeys, panic: 'CommandOrControl+Alt+S' });
    expect(map.get('commandorcontrol+alt+s')).toBe('panic');
    expect(errors.readScreen).toMatch(/Same keys/);
  });

  it('settings saved before the screen hotkey get its default and keep the rest', () => {
    const old = structuredClone(DEFAULT_SETTINGS) as unknown as { hotkeys: Record<string, string> };
    delete old.hotkeys.readScreen;
    old.hotkeys.answerLast = 'Alt+L';
    const s = parseSettings(old);
    expect(s.hotkeys.readScreen).toBe(DEFAULT_SETTINGS.hotkeys.readScreen);
    expect(s.hotkeys.answerLast).toBe('Alt+L');
  });

  it('reports invalid and duplicate shortcuts', () => {
    const { map, errors } = planHotkeys({
      ...DEFAULT_SETTINGS.hotkeys,
      answerLast: DEFAULT_SETTINGS.hotkeys.toggleOverlay,
      panic: '',
    });
    expect(map.size).toBe(5);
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
  });

  it('stopDemo undoes status, stealth and cards', () => {
    runDemo();
    vi.advanceTimersByTime(12000);
    expect(useSession.getState().status).toBe('listening');
    expect(useSession.getState().stealth?.protected).toBe(true);
    stopDemo();
    expect(useSession.getState().status).toBe('idle');
    expect(useSession.getState().stealth).toBeNull();
    expect(useCards.getState().order).toEqual([]);
  });
});
