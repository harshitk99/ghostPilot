// Window helpers (tech doc §10.1). Every window we create is contentProtected (hidden from screen share).
// All functions are safe to call in a plain browser: they fall back to navigation or no-ops.
import { isTauri, native } from '@/lib/native';

type Navigate = (href: string) => void;

const defaultNavigate: Navigate = (href) => {
  window.location.href = href;
};

interface AppWindowSpec {
  label: string;
  url: string;
  title: string;
  width: number;
  height: number;
}

async function openAppWindow(spec: AppWindowSpec, fallback: Navigate): Promise<void> {
  if (!isTauri()) {
    fallback(spec.url);
    return;
  }
  const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  const existing = await WebviewWindow.getByLabel(spec.label);
  if (existing) {
    await existing.show();
    await existing.unminimize();
    await existing.setFocus();
    return;
  }
  const win = new WebviewWindow(spec.label, {
    url: spec.url,
    title: spec.title,
    width: spec.width,
    height: spec.height,
    minWidth: 640,
    minHeight: 480,
    center: true,
    focus: true,
    contentProtected: true,
  });
  void win.once('tauri://error', (e) => console.warn(`[windows] could not open ${spec.label}`, e.payload));
}

/** Open (or focus) the settings window at /settings/. Browser fallback: `navigate('/settings/')`. */
export function openSettingsWindow(navigate: Navigate = defaultNavigate): Promise<void> {
  return openAppWindow(
    { label: 'settings', url: '/settings/', title: 'GhostPilot settings', width: 860, height: 620 },
    navigate,
  );
}

// Focus hand-off state (§10.1). `focusToken` counts focus requests; `releaseGen` counts releases.
// A request that resolves late does nothing if a newer request exists (StrictMode mount/unmount/mount);
// it undoes focusable only when it is the latest request and a release happened while it was in flight.
let focusToken = 0;
let releaseGen = 0;
let focusable = false;

async function setNotFocusable(): Promise<void> {
  focusable = false;
  try {
    await native.windowSetFocusable(false);
  } catch (err) {
    console.warn('[windows] release focus failed', err);
  }
}

/** Make the overlay focusable and focus it so the user can type (§10.1). */
export async function focusOverlayForTyping(): Promise<void> {
  if (!isTauri()) return;
  const token = ++focusToken;
  const gen = releaseGen;
  const superseded = () => token !== focusToken;
  const released = () => gen !== releaseGen;
  try {
    await native.windowSetFocusable(true);
    if (superseded()) return; // a newer request owns the outcome
    focusable = true;
    if (released()) {
      await setNotFocusable(); // Esc/unmount happened while we waited, and nothing newer is pending
      return;
    }
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    if (superseded() || released()) return;
    if (!(await win.isVisible())) await win.show();
    if (superseded() || released()) return;
    await win.setFocus();
  } catch (err) {
    console.warn('[windows] focus for typing failed', err);
  }
}

/**
 * Give focus back to the meeting app: overlay becomes non-focusable again (§10.1).
 * Idempotent: safe to call from Enter, Esc, blur, unmount and panic.
 */
export async function releaseOverlayFocus(): Promise<void> {
  releaseGen++;
  if (!isTauri() || !focusable) return;
  await setNotFocusable();
}

/** Test hook: whether the overlay is currently marked focusable. */
export const isOverlayFocusable = (): boolean => focusable;

/** Show/hide the current (overlay) window. */
export async function toggleOverlayVisibility(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const win = getCurrentWindow();
  if (await win.isVisible()) await win.hide();
  else await win.show();
}

/** Show the overlay if it is hidden, without taking focus. */
export async function showOverlay(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    if (!(await win.isVisible())) await win.show();
  } catch (err) {
    console.warn('[windows] show overlay failed', err);
  }
}

export async function setClickThrough(enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await native.windowSetClickThrough(enabled);
  } catch (err) {
    console.warn('[windows] click-through failed', err);
  }
}
