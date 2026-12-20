'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Keyboard, ListTree, Pause, Play, Settings, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { StatusDot, STATUS_LABEL } from '@/components/overlay/status-dot';
import type { SessionApi } from '@/engine/session';
import { formatDuration } from '@/lib/utils';
import { openSettingsWindow } from '@/lib/windows';
import { useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';
import { useOverlayUi } from '@/stores/overlay-ui';
import type { Speaker } from '@/shared/types';

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function LevelMeter({ speaker }: { speaker: Speaker }) {
  const level = useSession((s) => s.levels[speaker]);
  const name = speaker === 'A' ? 'Them' : 'You';
  return (
    <span className="flex items-center gap-1" title={speaker === 'A' ? 'Sound from the call' : 'Your microphone'}>
      <span className="text-[11px] text-label-3">{name}</span>
      <span className="h-1 w-6 overflow-hidden rounded-full bg-fill-strong">
        <span
          className="block h-full w-full origin-left rounded-full bg-label-2 transition-transform duration-100"
          style={{ transform: `scaleX(${level})` }}
        />
      </span>
    </span>
  );
}

export function OverlayHeader({ api }: { api: SessionApi }) {
  const router = useRouter();
  const status = useSession((s) => s.status);
  const startedAt = useSession((s) => s.startedAt);
  const features = useSettings((s) => s.settings.features);
  const update = useSettings((s) => s.update);
  const openTyping = useOverlayUi((s) => s.openTyping);
  const activityOpen = useOverlayUi((s) => s.activityOpen);
  const toggleActivity = useOverlayUi((s) => s.toggleActivity);

  const live = status === 'listening' || status === 'paused';
  const busy = status === 'starting' || status === 'stopping';
  const now = useNow(startedAt != null);
  const elapsed = startedAt != null ? formatDuration(now - startedAt) : '00:00';

  const setFeature = (name: 'answerSuggestions' | 'feedback', on: boolean) => {
    void update({ features: { [name]: on } });
    api.setFeature(name, on);
  };

  return (
    <header className="flex flex-col gap-1.5 px-3 pb-1.5 pt-2.5">
      <div className="flex items-center gap-2" data-tauri-drag-region>
        <StatusDot status={status} />
        <span className="text-[13px] font-semibold text-label" data-tauri-drag-region>
          {STATUS_LABEL[status]}
        </span>
        <span className="text-[12px] tabular-nums text-label-2" data-tauri-drag-region>
          {startedAt != null && elapsed}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {live && (
            <Button
              size="icon"
              variant="ghost"
              onClick={() => void api.togglePause()}
              aria-label={status === 'paused' ? 'Resume listening' : 'Pause listening'}
              title={status === 'paused' ? 'Resume listening' : 'Pause listening'}
            >
              {status === 'paused' ? <Play /> : <Pause />}
            </Button>
          )}
          {live || status === 'stopping' ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void api.stop()}>
              <Square className="fill-current" /> Stop
            </Button>
          ) : (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void api.start()}>
              <Play className="fill-current" /> Start
            </Button>
          )}
          <Button size="icon" variant="ghost" onClick={openTyping} aria-label="Type a question" title="Type a question">
            <Keyboard />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            onClick={toggleActivity}
            aria-pressed={activityOpen}
            aria-label="Activity log"
            title="Activity log: what was heard, sent and answered"
          >
            <ListTree />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            onClick={() => void openSettingsWindow((href) => router.push(href))}
            aria-label="Settings"
            title="Settings"
          >
            <Settings />
          </Button>
        </div>
      </div>
      <div className="flex h-6 items-center gap-4">
        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-label-2">
          <Switch
            checked={features.answerSuggestions}
            onCheckedChange={(v) => setFeature('answerSuggestions', v)}
            aria-label="Answer suggestions"
          />
          Suggestions
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-label-2">
          <Switch
            checked={features.feedback}
            onCheckedChange={(v) => setFeature('feedback', v)}
            aria-label="Feedback on my answers"
          />
          Feedback
        </label>
        {live && (
          <div className="ml-auto flex items-center gap-3">
            <LevelMeter speaker="A" />
            <LevelMeter speaker="B" />
          </div>
        )}
      </div>
    </header>
  );
}
