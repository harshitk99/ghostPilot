'use client';
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { FeedbackCard as FeedbackCardData, Verdict } from '@/shared/types';
import { Badge } from '@/components/ui/badge';
import { SourceChip } from '@/components/overlay/source-chip';
import { cn } from '@/lib/utils';

/** DECISIONS.md R3: compact card that auto-collapses after 8 s. */
export const FEEDBACK_COLLAPSE_MS = 8000;

const VERDICT: Record<Verdict, { label: string; box: string; accent: string }> = {
  good: { label: 'Good answer', box: 'border-emerald-400/25 bg-emerald-500/[0.07]', accent: 'text-emerald-300' },
  improve: { label: 'Could be better', box: 'border-amber-400/30 bg-amber-500/[0.08]', accent: 'text-amber-300' },
  wrong: { label: 'Correct this', box: 'border-red-400/35 bg-red-500/[0.09]', accent: 'text-red-300' },
};

/** Feedback on B's reply (§5.2). Green pill for good; amber/red card with a better line otherwise. */
export function FeedbackCard({ card }: { card: FeedbackCardData }) {
  const { verdict, youSaid, issue, better, source } = card.feedback;
  const v = VERDICT[verdict];
  const [collapsed, setCollapsed] = useState(false);
  const hovered = useRef(false);
  const pending = useRef(false);

  useEffect(() => {
    if (verdict === 'good') return;
    const id = setTimeout(() => {
      if (hovered.current) pending.current = true;
      else setCollapsed(true);
    }, FEEDBACK_COLLAPSE_MS);
    return () => clearTimeout(id);
  }, [verdict, card.createdAtMs]);

  if (verdict === 'good') {
    return (
      <div className="flex items-center gap-2 px-1">
        <Badge variant="good">{v.label}</Badge>
        {source && <SourceChip label={source} className="border-transparent bg-transparent text-zinc-500" />}
      </div>
    );
  }

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={() => setCollapsed(false)}
        className={cn(
          'flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors hover:bg-white/[0.06]',
          v.box,
        )}
        aria-expanded={false}
        title="Show feedback"
      >
        <Badge variant={verdict}>{v.label}</Badge>
        <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-300">{better || issue}</span>
        <ChevronDown className="size-3.5 shrink-0 text-zinc-400" />
      </button>
    );
  }

  return (
    <article
      className={cn('rounded-lg border px-3 py-2.5', v.box)}
      onMouseEnter={() => {
        hovered.current = true;
      }}
      onMouseLeave={() => {
        hovered.current = false;
        if (pending.current) {
          pending.current = false;
          setCollapsed(true);
        }
      }}
    >
      <div className="flex items-center gap-2">
        <Badge variant={verdict}>{v.label}</Badge>
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          className="ml-auto rounded p-0.5 text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
          aria-label="Collapse feedback"
          aria-expanded
        >
          <ChevronUp className="size-3.5" />
        </button>
      </div>
      <p className="mt-1.5 text-[12.5px] leading-snug text-zinc-300">
        <span className="text-zinc-500">You said </span>&ldquo;{youSaid}&rdquo;
        {issue && (
          <>
            <span className="text-zinc-500">, but </span>
            {issue}
          </>
        )}
      </p>
      {better && (
        <p className="mt-1.5 text-[13px] leading-snug text-zinc-50">
          <span className={cn('font-semibold', v.accent)}>Better: </span>
          {better}
        </p>
      )}
      {source && (
        <div className="mt-2">
          <SourceChip label={source} />
        </div>
      )}
    </article>
  );
}
