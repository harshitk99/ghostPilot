'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useIsTauri } from '@/components/use-is-tauri';
import { DesktopOnlyNote, Row, Section, SwitchRow } from '@/components/settings/field';
import { native } from '@/lib/native';
import { useSettings } from '@/stores/settings';
import type { StealthStatus } from '@/shared/native';

export function StealthTab() {
  const tauri = useIsTauri();
  const overlay = useSettings((s) => s.settings.overlay);
  const update = useSettings((s) => s.update);
  const [status, setStatus] = useState<StealthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async () => {
    if (!tauri) return;
    setBusy(true);
    try {
      setStatus(await native.stealthStatus());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [tauri]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load of external state
    void run();
  }, [run]);

  const ok = status?.supported && status.protected;

  return (
    <div className="flex flex-col gap-6">
      {!tauri && <DesktopOnlyNote />}
      <Section
        title="Stealth self-test"
        description="Checks that GhostPilot windows are excluded from screen capture. Always confirm with a real test share before an important call."
      >
        <div className="flex items-center gap-3 px-3.5 py-3">
          {status ? (
            ok ? (
              <ShieldCheck className="size-6 text-emerald-400" />
            ) : (
              <ShieldAlert className="size-6 text-red-400" />
            )
          ) : (
            <ShieldAlert className="size-6 text-zinc-600" />
          )}
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-medium text-zinc-100">
              {!status ? 'Not tested' : ok ? 'Hidden from screen share' : 'Visible in screen share'}
            </p>
            {error && <p className="text-[11.5px] text-red-300">{error}</p>}
          </div>
          <Button size="sm" variant="outline" disabled={!tauri || busy} onClick={() => void run()}>
            {busy && <Loader2 className="animate-spin" />}
            Run test
          </Button>
        </div>
        {status && (
          <>
            <Row label="Windows build" hint="Capture exclusion needs build 19041 (Windows 10 2004) or newer.">
              <span className="font-mono text-[12px] text-zinc-200">{status.windowsBuild}</span>
              <Badge variant={status.supported ? 'good' : 'wrong'}>{status.supported ? 'Supported' : 'Too old'}</Badge>
            </Row>
            <Row label="Window protection" hint="Display affinity reported by Windows for this window.">
              <Badge variant={status.protected ? 'good' : 'wrong'}>{status.protected ? 'On' : 'Off'}</Badge>
            </Row>
          </>
        )}
      </Section>

      <Section title="Overlay">
        <Row label="Opacity" hint="Background opacity of the overlay panel.">
          <OpacitySlider value={overlay.opacity} onCommit={(opacity) => void update({ overlay: { opacity } })} />
        </Row>
        <SwitchRow
          id="o-click"
          label="Click-through"
          hint="Mouse clicks pass through the overlay to the app below. Toggle with the hotkey."
          checked={overlay.clickThrough}
          onChange={(v) => void update({ overlay: { clickThrough: v } })}
        />
      </Section>
    </div>
  );
}

/** Opacity slider: local value while dragging; saves debounced (300 ms) and on release. */
export const OPACITY_COMMIT_MS = 300;

function OpacitySlider({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = draft ?? value;

  const commit = (v: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setDraft(null);
    if (v !== value) onCommit(v);
  };

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <>
      <input
        type="range"
        min={0.3}
        max={1}
        step={0.02}
        value={shown}
        aria-label="Overlay opacity"
        onChange={(e) => {
          const v = Number(e.target.value);
          setDraft(v);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => commit(v), OPACITY_COMMIT_MS);
        }}
        onPointerUp={(e) => commit(Number(e.currentTarget.value))}
        onKeyUp={(e) => commit(Number(e.currentTarget.value))}
        className="w-40 accent-sky-400"
      />
      <span className="w-10 text-right text-[12px] tabular-nums text-zinc-300">{Math.round(shown * 100)}%</span>
    </>
  );
}
