import { beforeEach, describe, expect, it } from 'vitest';
import { parseSettings } from '@/lib/settings-store';
import { splitCode } from '@/lib/split-code';
import { DEFAULT_SETTINGS } from '@/shared/schemas';
import { MAX_ACTIVITY, useActivity } from '@/stores/activity';

describe('splitCode', () => {
  it('splits text and fenced code', () => {
    expect(splitCode('Use two pointers.\n```python\nx = 1\n```\n**O(n)** time.')).toEqual([
      { type: 'text', text: 'Use two pointers.' },
      { type: 'code', lang: 'python', text: 'x = 1' },
      { type: 'text', text: 'O(n) time.' },
    ]);
  });
  it('treats an unclosed fence as code while streaming, and plain text as text', () => {
    expect(splitCode('Ok.\n```js\nconst a')).toEqual([
      { type: 'text', text: 'Ok.' },
      { type: 'code', lang: 'js', text: 'const a' },
    ]);
    expect(splitCode('Just words.')).toEqual([{ type: 'text', text: 'Just words.' }]);
    expect(splitCode('')).toEqual([]);
  });
});

describe('useActivity', () => {
  beforeEach(() => useActivity.getState().clear());
  it('keeps the newest entries only', () => {
    for (let i = 0; i < MAX_ACTIVITY + 5; i++) useActivity.getState().add('heard', `line ${i}`);
    const { entries } = useActivity.getState();
    expect(entries).toHaveLength(MAX_ACTIVITY);
    expect(entries.at(-1)!.title).toBe(`line ${MAX_ACTIVITY + 4}`);
  });
});

describe('speech language upgrade', () => {
  const { questionWindowMs: _new, ...oldStt } = DEFAULT_SETTINGS.stt;
  it('moves settings from before question windows to Hinglish once', () => {
    expect(parseSettings({ ...DEFAULT_SETTINGS, stt: { ...oldStt, language: 'en-IN' } }).stt).toEqual(DEFAULT_SETTINGS.stt);
  });
  it('keeps en-IN when it was chosen afterwards, and en-US always', () => {
    expect(parseSettings({ ...DEFAULT_SETTINGS, stt: { ...DEFAULT_SETTINGS.stt, language: 'en-IN' } }).stt.language).toBe('en-IN');
    expect(parseSettings({ ...DEFAULT_SETTINGS, stt: { ...oldStt, language: 'en-US' } }).stt.language).toBe('en-US');
  });
});
