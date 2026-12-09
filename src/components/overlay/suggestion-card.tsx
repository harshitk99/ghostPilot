'use client';
import type { SuggestionCard as SuggestionCardData } from '@/shared/types';
import { SourceChip } from '@/components/overlay/source-chip';
import { cn, sourceLabel } from '@/lib/utils';

function Caret() {
  return <span aria-hidden className="ml-0.5 inline-block h-[1.05em] w-[2px] animate-pulse bg-sky-300 align-[-0.15em]" />;
}

/** Streaming answer suggestion (§5.1): question small above, caret while streaming, sources + latency when done. */
export function SuggestionCard({ card, latest = false }: { card: SuggestionCardData; latest?: boolean }) {
  const streaming = card.status === 'pending' || card.status === 'streaming';
  const { firstTokenMs, provider, speculative } = card.timings;

  return (
    <article
      aria-live={latest ? 'polite' : undefined}
      className={cn(
        'rounded-lg border px-3 py-2.5',
        latest ? 'border-sky-400/25 bg-sky-400/[0.07]' : 'border-white/[0.08] bg-white/[0.03]',
      )}
    >
      <div className="flex items-start gap-2">
        <p className="line-clamp-2 min-w-0 flex-1 text-[11px] leading-snug text-zinc-400">{card.question}</p>
        {speculative && streaming && (
          <span className="shrink-0 rounded bg-white/10 px-1 text-[10px] text-zinc-400" title="Started before the question ended">
            early
          </span>
        )}
      </div>

      <div
        className={cn(
          'mt-1.5 text-[13.5px] leading-[1.45]',
          latest ? 'text-zinc-50' : 'text-zinc-300',
        )}
      >
        {card.status === 'pending' && !card.text ? (
          <span className="text-zinc-500">
            Thinking
            <Caret />
          </span>
        ) : (
          <>
            {card.text}
            {streaming && <Caret />}
          </>
        )}
      </div>

      {card.status === 'error' && (
        <p className="mt-1.5 text-[11.5px] text-red-300">Could not get an answer{card.error ? `: ${card.error}` : '.'}</p>
      )}

      {(card.status === 'done' || firstTokenMs != null) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {card.status === 'done' && card.sources.map((s, i) => <SourceChip key={i} label={sourceLabel(s)} />)}
          {firstTokenMs != null && (
            <span className="ml-auto text-[10px] tabular-nums text-zinc-500">
              {Math.round(firstTokenMs)} ms{provider ? ` · ${provider}` : ''}
            </span>
          )}
        </div>
      )}
    </article>
  );
}
