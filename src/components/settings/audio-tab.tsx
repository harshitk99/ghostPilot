'use client';
import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useIsTauri } from '@/components/use-is-tauri';
import { DesktopOnlyNote, Row, Section } from '@/components/settings/field';
import { native } from '@/lib/native';
import { useSettings } from '@/stores/settings';
import type { AudioDevices } from '@/shared/native';

const DEFAULT_MIC = '__default__';

export function AudioTab() {
  const tauri = useIsTauri();
  const audio = useSettings((s) => s.settings.audio);
  const update = useSettings((s) => s.update);
  const replace = useSettings((s) => s.replace);
  const [devices, setDevices] = useState<AudioDevices | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!tauri) return;
    try {
      setDevices(await native.audioListDevices());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [tauri]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load of external state
    void refresh();
  }, [refresh]);

  const mics = devices?.mics ?? [];
  const micValue = audio.micDeviceId && mics.some((m) => m.id === audio.micDeviceId) ? audio.micDeviceId : DEFAULT_MIC;

  return (
    <div className="flex flex-col gap-4">
      {!tauri && <DesktopOnlyNote />}
      <Section description="GhostPilot hears the call through your PC’s sound, and you through your microphone.">
        <Row label="Capture" hint="Dual hears both sides. Use mic-only or system-only to test one side.">
          <Select
            value={audio.mode}
            onValueChange={(v) => void update({ audio: { mode: v as typeof audio.mode } })}
          >
            <SelectTrigger className="w-52" aria-label="Capture mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="dual">Both sides (mic + system)</SelectItem>
              <SelectItem value="mic">Microphone only</SelectItem>
              <SelectItem value="system">System audio only</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row
          label="Microphone"
          hint={error ? <span className="text-red-300">{error}</span> : devices ? `Output: ${devices.defaultOutput}` : undefined}
        >
          <Select
            value={micValue}
            disabled={!tauri}
            onValueChange={(v) => {
              // A deep merge can't unset a key, so write the whole object.
              const current = useSettings.getState().settings;
              const next = { ...current.audio };
              if (v === DEFAULT_MIC) delete next.micDeviceId;
              else next.micDeviceId = v;
              void replace({ ...current, audio: next });
            }}
          >
            <SelectTrigger className="w-52" aria-label="Microphone">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT_MIC}>System default</SelectItem>
              {mics.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="icon" variant="ghost" disabled={!tauri} onClick={() => void refresh()} aria-label="Refresh devices">
            <RefreshCw />
          </Button>
        </Row>
      </Section>
    </div>
  );
}
