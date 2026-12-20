// Global hotkeys (tech doc §7 "Default hotkeys"). Registered only inside Tauri, only by the overlay window.
// Re-registers when settings.hotkeys changes; unregisters on unmount.
'use client';
import { useEffect, useRef } from 'react';
import type { Hotkeys } from '@/shared/schemas';
import type { SessionApi } from '@/engine/session';
import { isTauri } from '@/lib/native';
import { releaseOverlayFocus, setClickThrough, showOverlay, toggleOverlayVisibility } from '@/lib/windows';
import { useSettings } from '@/stores/settings';
import { useOverlayUi } from '@/stores/overlay-ui';
import { useHotkeyStatus, type HotkeyErrors } from '@/stores/hotkeys';

export type HotkeyAction = keyof Hotkeys;

export const HOTKEY_LABELS: Record<HotkeyAction, string> = {
  toggleOverlay: 'Show / hide overlay',
  typeQuestion: 'Type a question',
  answerLast: 'Answer the last thing they said',
  pauseListening: 'Pause / resume listening',
  toggleClickThrough: 'Toggle click-through',
  panic: 'Panic: hide everything and stop audio',
  // last, so that an older shortcut with the same keys keeps working
  readScreen: 'Answer what is on my screen',
};

export const HOTKEY_ACTIONS = Object.keys(HOTKEY_LABELS) as HotkeyAction[];

/** "CommandOrControl+Shift+H" -> "Ctrl+Shift+H" for display. */
export function formatHotkey(accel: string): string {
  return accel
    .split('+')
    .map((p) => (/^(CommandOrControl|CmdOrCtrl|CmdOrControl|Control)$/i.test(p) ? 'Ctrl' : p))
    .join('+');
}

/** Typed "Ctrl+Shift+H" -> the stored form "CommandOrControl+Shift+H". */
export const parseHotkey = (typed: string): string =>
  typed
    .split('+')
    .map((p) => p.trim())
    .map((p) => (/^(ctrl|control)$/i.test(p) ? 'CommandOrControl' : p))
    .join('+');

/** Basic accelerator check: modifiers + one key, no empty parts. */
export function isValidAccelerator(accel: string): boolean {
  const parts = accel.split('+').map((p) => p.trim());
  return parts.length >= 1 && parts.every((p) => p.length > 0) && !/\s/.test(accel.replace(/\+/g, ''));
}

/** Map of accelerator (case-insensitive) -> action; first wins on duplicates. */
export function buildHotkeyMap(hotkeys: Hotkeys): Map<string, HotkeyAction> {
  return planHotkeys(hotkeys).map;
}

/**
 * Plan registration: accelerator -> action for valid, unique hotkeys, plus an error per action that can't be
 * registered (empty, malformed, or same keys as an earlier action).
 */
export function planHotkeys(hotkeys: Hotkeys): { map: Map<string, HotkeyAction>; errors: HotkeyErrors } {
  const map = new Map<string, HotkeyAction>();
  const errors: HotkeyErrors = {};
  for (const action of HOTKEY_ACTIONS) {
    const accel = hotkeys[action]?.trim() ?? '';
    if (!accel || !isValidAccelerator(accel)) {
      errors[action] = `"${accel}" is not a valid shortcut`;
      continue;
    }
    const clash = map.get(accel.toLowerCase());
    if (clash) {
      errors[action] = `Same keys as "${HOTKEY_LABELS[clash]}"`;
      continue;
    }
    map.set(accel.toLowerCase(), action);
  }
  return { map, errors };
}

export function runHotkeyAction(action: HotkeyAction, api: SessionApi): void {
  switch (action) {
    case 'toggleOverlay':
      void toggleOverlayVisibility();
      break;
    case 'typeQuestion':
      useOverlayUi.getState().openTyping();
      break;
    case 'answerLast':
      api.answerLast();
      break;
    case 'pauseListening':
      void api.togglePause();
      break;
    case 'toggleClickThrough': {
      const next = !useSettings.getState().settings.overlay.clickThrough;
      void useSettings.getState().update({ overlay: { clickThrough: next } });
      void setClickThrough(next);
      break;
    }
    case 'readScreen':
      void showOverlay(); // a hidden overlay would swallow the answer
      api.askScreen();
      break;
    case 'panic':
      useOverlayUi.getState().closeTyping();
      void releaseOverlayFocus();
      void api.panic();
      break;
  }
}

// Serialise register/unregister so StrictMode double effects don't race ("already registered").
let queue: Promise<unknown> = Promise.resolve();
const enqueue = (fn: () => Promise<void>) => {
  queue = queue.then(fn).catch((err) => console.warn('[hotkeys]', err));
  return queue;
};

const ERRORS_EVENT = 'ui:hotkey-errors';
const ERRORS_REQUEST = 'ui:hotkey-errors-request';

async function broadcastErrors(errors: HotkeyErrors): Promise<void> {
  if (!isTauri()) return;
  try {
    const { emit } = await import('@tauri-apps/api/event');
    await emit(ERRORS_EVENT, errors);
  } catch (err) {
    console.warn('[hotkeys] broadcast failed', err);
  }
}

/**
 * Register the global hotkeys from settings (Tauri only). Use once, in the overlay window.
 * Re-registers only when the hotkey strings change (not on every settings write).
 * Registration failures go to useHotkeyStatus and are broadcast to other windows.
 */
export function useGlobalHotkeys(api: SessionApi): void {
  const hotkeysKey = useSettings((s) => JSON.stringify(s.settings.hotkeys));
  const loaded = useSettings((s) => s.loaded);
  const apiRef = useRef(api);
  useEffect(() => {
    apiRef.current = api;
  }, [api]);

  // Answer other windows asking for the current errors (settings window opened later).
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void import('@tauri-apps/api/event')
      .then(({ listen }) => listen(ERRORS_REQUEST, () => void broadcastErrors(useHotkeyStatus.getState().errors)))
      .then((u) => (cancelled ? u() : (unlisten = u)))
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!loaded || !isTauri()) return;
    const hotkeys = JSON.parse(hotkeysKey) as Hotkeys;
    const { map, errors } = planHotkeys(hotkeys);
    const registered: string[] = [];

    void enqueue(async () => {
      const gs = await import('@tauri-apps/plugin-global-shortcut');
      for (const [, action] of map) {
        const accel = hotkeys[action];
        try {
          await gs.register(accel, (e) => {
            if (e.state === 'Pressed') runHotkeyAction(action, apiRef.current);
          });
          registered.push(accel);
        } catch (err) {
          errors[action] = `Could not register ${formatHotkey(accel)}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      useHotkeyStatus.getState().setErrors(errors);
      await broadcastErrors(errors);
    });

    return () => {
      void enqueue(async () => {
        if (registered.length === 0) return;
        const gs = await import('@tauri-apps/plugin-global-shortcut');
        await gs.unregister(registered.splice(0));
      });
    };
  }, [hotkeysKey, loaded]);
}

/** For non-overlay windows (settings): mirror the overlay's hotkey errors into useHotkeyStatus. */
export function useHotkeyErrorsSync(): void {
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void import('@tauri-apps/api/event')
      .then(async ({ listen, emit }) => {
        const u = await listen<HotkeyErrors>(ERRORS_EVENT, (e) => useHotkeyStatus.getState().setErrors(e.payload ?? {}));
        if (cancelled) u();
        else unlisten = u;
        await emit(ERRORS_REQUEST);
      })
      .catch((err) => console.warn('[hotkeys] errors sync failed', err));
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
