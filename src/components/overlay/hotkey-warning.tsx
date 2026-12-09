'use client';
import { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { HOTKEY_LABELS, formatHotkey } from '@/lib/hotkeys';
import { useHotkeyStatus } from '@/stores/hotkeys';
import { useSettings } from '@/stores/settings';

/** Hotkeys that failed to register. Panic failing is shown in red and can't be dismissed. */
export function HotkeyWarning() {
  const errors = useHotkeyStatus((s) => s.errors);
  const hotkeys = useSettings((s) => s.settings.hotkeys);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const key = JSON.stringify(errors);
  const failed = Object.keys(errors) as (keyof typeof errors)[];
  if (failed.length === 0) return null;

  if (errors.panic) {
    return (
      <div role="alert" className="flex items-start gap-2 bg-red-600/90 px-3 py-1.5 text-[12px] text-white">
        <AlertTriangle className="mt-px size-3.5 shrink-0" />
        <div>
          <span className="font-semibold">Panic hotkey not working.</span>{' '}
          <span className="text-red-50/90">
            {formatHotkey(hotkeys.panic)} could not be registered. Change it in Settings, Hotkeys.
          </span>
        </div>
      </div>
    );
  }

  if (dismissedKey === key) return null;
  return (
    <div role="status" className="flex items-start gap-2 border-b border-amber-400/20 bg-amber-500/10 px-3 py-1.5 text-[11.5px] text-amber-200">
      <AlertTriangle className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        Hotkey not registered: {failed.map((a) => `${HOTKEY_LABELS[a]} (${formatHotkey(hotkeys[a])})`).join(', ')}.
      </span>
      <button
        type="button"
        onClick={() => setDismissedKey(key)}
        className="rounded p-0.5 text-amber-300 hover:bg-white/10"
        aria-label="Dismiss"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}
