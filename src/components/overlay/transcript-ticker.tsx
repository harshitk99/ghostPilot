'use client';
import { useSession } from '@/stores/session';
import { cn } from '@/lib/utils';
import type { Speaker } from '@/shared/types';

const SPEAKER: Record<Speaker, string> = { A: 'Them', B: 'You' };

function Line({ speaker, text, partial }: { speaker: Speaker; text: string; partial?: boolean }) {
  return (
    <div className="flex items-start gap-2">
      <span className="w-8 shrink-0 text-[12px] leading-[1.4] text-label-3">{SPEAKER[speaker]}</span>
      <p
        className={cn(
          'line-clamp-2 min-w-0 text-[12px] leading-[1.4]',
          partial ? 'text-label-3' : 'text-label-2',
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
    <section aria-label="Live transcript" className="flex min-h-[64px] flex-col justify-end gap-1 px-3.5 py-2">
      {empty ? (
        <p className="text-[12px] text-label-3">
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
