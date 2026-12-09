'use client';
import { useState } from 'react';
import { Loader2, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Section, SwitchRow } from '@/components/settings/field';
import { PROVIDERS } from '@/components/settings/api-keys-tab';
import { isTauri, native } from '@/lib/native';
import { clearSettings } from '@/lib/settings-store';
import { useHistory } from '@/stores/history';
import { useSettings } from '@/stores/settings';

type DeleteState = 'idle' | 'confirm' | 'working' | 'done' | 'error';

export function PrivacyTab() {
  const privacy = useSettings((s) => s.settings.privacy);
  const update = useSettings((s) => s.update);
  const [state, setState] = useState<DeleteState>('idle');
  const [error, setError] = useState<string | null>(null);

  const deleteAll = async () => {
    setState('working');
    setError(null);
    try {
      // 1. database (sessions, transcripts, files, chunks) - wired by the coordinator.
      // Fail closed in the app: never report success if the database can't be wiped.
      const wipeDb = useHistory.getState().deleteAllData;
      if (wipeDb) await wipeDb();
      else if (isTauri()) throw new Error('Deleting the database is not available yet. Nothing was deleted.');
      // 2. stored API keys
      if (isTauri()) await Promise.all(PROVIDERS.map((p) => native.secretDelete(p.id).catch(() => {})));
      // 3. settings
      await clearSettings();
      await useSettings.getState().reset();
      setState('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setState('error');
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Section title="Privacy" description="Audio is streamed to the speech provider and never saved. Everything else stays on this PC.">
        <SwitchRow
          id="p-save"
          label="Save transcripts"
          hint="Keep transcripts and summaries in the local history."
          checked={privacy.saveTranscripts}
          onChange={(v) => void update({ privacy: { saveTranscripts: v } })}
        />
        <SwitchRow
          id="p-consent"
          label="Consent reminder"
          hint="At session start, remind me to tell people I'm using an AI assistant."
          checked={privacy.showConsentReminder}
          onChange={(v) => void update({ privacy: { showConsentReminder: v } })}
        />
      </Section>

      <Section title="Delete all data">
        <div className="flex flex-col gap-3 px-3.5 py-3">
          <p className="text-[12px] leading-snug text-zinc-400">
            Deletes the local database (sessions, transcripts, summaries, indexed files), all settings and stored API keys.
            This can&apos;t be undone.
          </p>
          {state === 'idle' || state === 'done' || state === 'error' ? (
            <div className="flex items-center gap-3">
              <Button size="sm" variant="outline" className="border-red-400/40 text-red-200 hover:bg-red-500/15" onClick={() => setState('confirm')}>
                <Trash2 /> Delete all data
              </Button>
              {state === 'done' && <span className="text-[12px] text-emerald-300">All data deleted.</span>}
              {state === 'error' && <span className="text-[12px] text-red-300">Failed: {error}</span>}
            </div>
          ) : (
            <div role="alert" className="flex flex-col gap-2 rounded-md border border-red-400/30 bg-red-500/10 p-3">
              <p className="text-[12.5px] font-medium text-red-100">Delete everything now?</p>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="destructive" disabled={state === 'working'} onClick={() => void deleteAll()}>
                  {state === 'working' && <Loader2 className="animate-spin" />}
                  Yes, delete everything
                </Button>
                <Button size="sm" variant="ghost" disabled={state === 'working'} onClick={() => setState('idle')}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      </Section>
    </div>
  );
}
