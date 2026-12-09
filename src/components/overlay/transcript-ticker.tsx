'use client';
import { useSession } from '@/stores/session';
import { cn } from '@/lib/utils';
import type { Speaker } from '@/shared/types';

const SPEAKER_STYLE: Record<Speaker, { tag: string; label: string }> = {
  A: { tag: 'bg-sky-500/20 text-sky-300', label: 'A: them' },
  B: { tag: 'bg-violet-500/20 text-violet-300', label: 'B: you' },
};

function Line({ speaker, text, partial }: { speaker: Speaker; text: string; partial?: boolean }) {
  return (
    <div className="flex items-start gap-2">
      <span
        title={SPEAKER_STYLE[speaker].label}
        className={cn(
          'mt-px inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold',
          SPEAKER_STYLE[speaker].tag,
        )}
      >
        {speaker}
      </span>
      <p
        className={cn(
          'line-clamp-2 min-w-0 text-[12px] leading-[1.35]',
          partial ? 'italic text-zinc-500' : 'text-zinc-300',
        )}
      >
        {text}
      </p>
    </div>
  );
}

/** Last few transcript lines; A and B colour-coded; partial text muted italic. */
export function TranscriptTicker({ lines = 3 }: { lines?: number }) {
  const turns = useSession((s) => s.turns);
  const partial = useSession((s) => s.partial);
  const status = useSession((s) => s.status);
  const recent = turns.slice(-lines);
  const empty = recent.length === 0 && !partial.A && !partial.B;

  return (
    <section aria-label="Live transcript" className="flex min-h-[68px] flex-col justify-end gap-1 px-3 py-2">
      {empty ? (
        <p className="text-[12px] text-zinc-500">
          {status === 'listening' ? 'Listening for speech' : 'Transcript appears here when you start.'}
        </p>
      ) : (
        <>
          {recent.map((t) => (
            <Line key={t.id} speaker={t.speaker} text={t.text} />
          ))}
          {partial.A && <Line speaker="A" text={partial.A} partial />}
          {partial.B && <Line speaker="B" text={partial.B} partial />}
        </>
      )}
    </section>
  );
}
