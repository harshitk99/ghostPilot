'use client';
import { useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';

export const CONSENT_LINE = "I'm using an AI assistant to take notes during this call.";

/** Shown at session start when privacy.showConsentReminder is on (§10.4). */
export function ConsentReminder() {
  const status = useSession((s) => s.status);
  const dismissed = useSession((s) => s.consentDismissed);
  const dismiss = useSession((s) => s.dismissConsent);
  const enabled = useSettings((s) => s.settings.privacy.showConsentReminder);
  const update = useSettings((s) => s.update);
  const [copied, setCopied] = useState(false);

  const active = status === 'starting' || status === 'listening' || status === 'paused';
  if (!enabled || dismissed || !active) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(CONSENT_LINE);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.warn('[consent] copy failed', err);
    }
  };

  return (
    <div className="mx-3 mt-2 rounded-lg border border-sky-400/25 bg-sky-500/10 p-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium uppercase tracking-wide text-sky-300">Let people know</div>
          <p className="mt-0.5 text-[12.5px] leading-snug text-zinc-100">&ldquo;{CONSENT_LINE}&rdquo;</p>
        </div>
        <Button size="icon-sm" variant="ghost" onClick={dismiss} aria-label="Dismiss reminder" title="Dismiss">
          <X />
        </Button>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Button size="xs" variant="outline" onClick={() => void copy()}>
          {copied ? <Check /> : <Copy />}
          {copied ? 'Copied' : 'Copy to chat'}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className="text-zinc-400"
          onClick={() => {
            dismiss();
            void update({ privacy: { showConsentReminder: false } });
          }}
        >
          Don&apos;t remind me
        </Button>
      </div>
    </div>
  );
}
