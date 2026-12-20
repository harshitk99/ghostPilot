'use client';
import { AnswerText } from '@/components/overlay/answer-text';
import type { SuggestionCard as SuggestionCardData } from '@/shared/types';
import { cn } from '@/lib/utils';

function Caret() {
  return <span aria-hidden className="ml-0.5 inline-block h-[1.05em] w-[2px] animate-pulse bg-accent align-[-0.15em]" />;
}

/** Streaming answer suggestion (§5.1): question small above, caret while streaming, latency when known. */
export function SuggestionCard({ card, latest = false }: { card: SuggestionCardData; latest?: boolean }) {
  const streaming = card.status === 'pending' || card.status === 'streaming';
  const { firstTokenMs, provider, speculative } = card.timings;

  return (
    <article
      aria-live={latest ? 'polite' : undefined}
      className={cn(
        'animate-arrive rounded-[10px] px-3',
        latest ? 'bg-fill py-3' : 'py-1.5',
      )}
    >
      <div className="flex items-start gap-2">
        <p className="line-clamp-2 min-w-0 flex-1 text-[12px] leading-snug text-label-3">{card.question}</p>
        {speculative && streaming && (
          <span className="shrink-0 text-[11px] text-label-3" title="Started before the question ended">
            early
          </span>
        )}
      </div>

      <div
        className={cn(
          'mt-1',
          // the newest answer is what the user reads aloud: the largest text in the app
          latest ? 'text-[16px] leading-[1.45] text-label' : 'text-[13px] leading-[1.45] text-label-2',
        )}
      >
        {card.status === 'pending' && !card.text ? (
          <span className="text-label-3">
            Thinking
            <Caret />
          </span>
        ) : (
          <>
            <AnswerText text={card.text} />
            {streaming && <Caret />}
          </>
        )}
      </div>

      {card.status === 'error' && (
        <p className="mt-1.5 text-[12.5px] text-red-300">Could not get an answer{card.error ? `: ${card.error}` : '.'}</p>
      )}

      {firstTokenMs != null && (
        <div className="mt-2 text-right text-[11px] tabular-nums text-label-3">
          {Math.round(firstTokenMs)} ms{provider ? ` · ${provider}` : ''}
        </div>
      )}
    </article>
  );
}
