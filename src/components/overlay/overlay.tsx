'use client';
import { useEffect, useRef } from 'react';
import { AlertTriangle, MousePointerClick } from 'lucide-react';
import { useIsTauri } from '@/components/use-is-tauri';
import { useSessionApi } from '@/components/overlay/use-session-api';
import { ActivityPanel } from '@/components/overlay/activity-panel';
import { OverlayHeader } from '@/components/overlay/overlay-header';
import { StealthBanner } from '@/components/overlay/stealth-banner';
import { HotkeyWarning } from '@/components/overlay/hotkey-warning';
import { ConsentReminder } from '@/components/overlay/consent-reminder';
import { TranscriptTicker } from '@/components/overlay/transcript-ticker';
import { CardFeed } from '@/components/overlay/card-feed';
import { TypeQuestionInput } from '@/components/overlay/type-question-input';
import { formatHotkey, useGlobalHotkeys } from '@/lib/hotkeys';
import { isTauri, native } from '@/lib/native';
import { runDemo, stopDemo } from '@/lib/demo';
import { useSettingsSync } from '@/components/use-settings-sync';
import { setClickThrough } from '@/lib/windows';
import { cn } from '@/lib/utils';
import { useOverlayUi } from '@/stores/overlay-ui';
import { useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';

function useStealthStatus(): void {
  useEffect(() => {
    if (!isTauri()) return;
    const setStealth = useSession.getState().setStealth;
    native
      .stealthStatus()
      .then(setStealth)
      .catch((err) => console.warn('[overlay] stealth status failed', err));
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void native
      .on('stealth:changed', setStealth)
      .then((u) => (cancelled ? u() : (unlisten = u)))
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}

export function Overlay() {
  const tauri = useIsTauri();
  const api = useSessionApi();
  const opacity = useSettings((s) => s.settings.overlay.opacity);
  const clickThrough = useSettings((s) => s.settings.overlay.clickThrough);
  const loaded = useSettings((s) => s.loaded);
  const hotkeys = useSettings((s) => s.settings.hotkeys);
  const status = useSession((s) => s.status);
  const error = useSession((s) => s.error);
  const activityOpen = useOverlayUi((s) => s.activityOpen);
  const demoStarted = useRef(false);

  useSettingsSync();
  useStealthStatus();
  useGlobalHotkeys(api);

  // Keep the native click-through flag in step with settings.
  useEffect(() => {
    if (tauri && loaded) void setClickThrough(clickThrough);
  }, [tauri, loaded, clickThrough]);

  // Browser preview only: run the scripted demo once. Checks isTauri() directly because
  // useIsTauri() is false during hydration, which would start the demo inside Tauri.
  useEffect(() => {
    if (isTauri() || demoStarted.current) return;
    demoStarted.current = true;
    runDemo();
    return () => {
      stopDemo();
      demoStarted.current = false;
    };
  }, []);

  const panel = (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-xl border border-white/10 text-zinc-100 shadow-2xl shadow-black/50 backdrop-blur-xl',
        tauri ? 'h-full w-full' : 'h-[640px] w-[420px]',
      )}
      style={{ backgroundColor: `rgba(12, 12, 15, ${opacity})` }}
    >
      <StealthBanner />
      <HotkeyWarning />
      <OverlayHeader api={api} />
      {status === 'error' && (
        <div className="flex items-start gap-2 border-b border-red-400/20 bg-red-500/10 px-3 py-1.5 text-[12px] text-red-200">
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          <span>{error ?? 'Something went wrong.'}</span>
        </div>
      )}
      <ConsentReminder />
      <TranscriptTicker />
      <div className="min-h-0 flex-1 overflow-y-auto border-t border-white/[0.08]">
        <CardFeed />
      </div>
      {activityOpen && <ActivityPanel />}
      <TypeQuestionInput api={api} />
      <footer className="flex items-center gap-2 border-t border-white/[0.06] px-3 py-1 text-[10.5px] text-zinc-500">
        <span>{formatHotkey(hotkeys.toggleOverlay)} hide</span>
        <span aria-hidden>·</span>
        <span>{formatHotkey(hotkeys.panic)} panic</span>
        {clickThrough && (
          <span className="ml-auto flex items-center gap-1 text-amber-300/90">
            <MousePointerClick className="size-3" /> Click-through on
          </span>
        )}
        {!tauri && <span className="ml-auto text-zinc-600">Browser demo</span>}
      </footer>
    </div>
  );

  if (tauri) return <main className="h-screen w-screen p-1">{panel}</main>;
  return (
    <main className="flex min-h-screen items-center justify-center bg-[radial-gradient(ellipse_at_top,_#1e293b,_#020617_70%)] p-6">
      {panel}
    </main>
  );
}
