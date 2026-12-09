import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: boolean[] = [];
/** Pending windowSetFocusable(true) calls, resolved by the test in any order. */
let pending: (() => void)[] = [];
let holdTrue = true;
const setFocus = vi.fn(async () => {});

vi.mock('@/lib/native', () => ({
  isTauri: () => true,
  native: {
    windowSetFocusable: vi.fn((enabled: boolean) => {
      calls.push(enabled);
      if (enabled && holdTrue) return new Promise<void>((r) => pending.push(r));
      return Promise.resolve();
    }),
  },
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ isVisible: async () => true, show: async () => {}, setFocus }),
}));

import { focusOverlayForTyping, isOverlayFocusable, releaseOverlayFocus } from '@/lib/windows';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('overlay focus hand-off', () => {
  beforeEach(async () => {
    holdTrue = false;
    await releaseOverlayFocus();
    holdTrue = true;
    calls.length = 0;
    pending = [];
    setFocus.mockClear();
  });

  it('Esc before focus resolves: skips setFocus and ends non-focusable', async () => {
    const p = focusOverlayForTyping();
    await flush();
    await releaseOverlayFocus();
    pending[0]!();
    await p;
    expect(setFocus).not.toHaveBeenCalled();
    expect(isOverlayFocusable()).toBe(false);
    expect(calls.at(-1)).toBe(false);
  });

  it('StrictMode mount/unmount/mount: a late first reply does not cancel the second request', async () => {
    const first = focusOverlayForTyping(); // mount
    await flush();
    await releaseOverlayFocus(); // StrictMode cleanup
    const second = focusOverlayForTyping(); // remount
    await flush();
    pending[0]!(); // stale reply arrives late
    await first;
    pending[1]!();
    await second;
    await flush();
    expect(setFocus).toHaveBeenCalledTimes(1);
    expect(isOverlayFocusable()).toBe(true);
    expect(calls.at(-1)).toBe(true);
  });

  it('second reply first, stale first reply after: still focused', async () => {
    const first = focusOverlayForTyping();
    await flush();
    await releaseOverlayFocus();
    const second = focusOverlayForTyping();
    await flush();
    pending[1]!();
    await second;
    pending[0]!();
    await first;
    expect(setFocus).toHaveBeenCalledTimes(1);
    expect(isOverlayFocusable()).toBe(true);
  });

  it('normal open focuses; release is idempotent', async () => {
    holdTrue = false;
    await focusOverlayForTyping();
    expect(setFocus).toHaveBeenCalledTimes(1);
    expect(isOverlayFocusable()).toBe(true);
    await releaseOverlayFocus();
    await releaseOverlayFocus();
    await releaseOverlayFocus();
    expect(calls.filter((c) => c === false)).toHaveLength(1);
    expect(isOverlayFocusable()).toBe(false);
  });
});
