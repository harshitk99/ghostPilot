'use client';
import { useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { useActivity, type ActivityEntry, type ActivityKind } from '@/stores/activity';

const KIND: Record<ActivityKind, { label: string; className: string }> = {
  heard: { label: 'Heard', className: 'text-label-2' },
  question: { label: 'Question', className: 'text-accent-text' },
  ignored: { label: 'Ignored', className: 'text-label-3' },
  prompt: { label: 'Prompt', className: 'text-label-2' },
  model: { label: 'Model', className: 'text-amber-300' },
  answer: { label: 'Answer', className: 'text-emerald-300' },
  error: { label: 'Error', className: 'text-red-300' },
};

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false });

function Entry({ entry }: { entry: ActivityEntry }) {
  const kind = KIND[entry.kind];
  const head = (
    <>
      <span className="mr-1.5 tabular-nums text-label-3">{time(entry.at)}</span>
      <span className={cn('mr-1.5 font-medium', kind.className)}>{kind.label}</span>
      <span className="break-words text-label-2">{entry.title}</span>
    </>
  );
  if (!entry.detail) return <li className="py-0.5">{head}</li>;
  return (
    <li className="py-0.5">
      <details>
        <summary className="cursor-pointer">{head}</summary>
        <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-black/40 p-2 font-mono text-[10.5px] text-label-2">
          {entry.detail}
        </pre>
      </details>
    </li>
  );
}

/** What was heard, what was sent to the model, and what came back. In memory only. */
export function ActivityPanel() {
  const entries = useActivity((s) => s.entries);
  const clear = useActivity((s) => s.clear);
  const listRef = useRef<HTMLUListElement>(null);

  // follow the newest entry, unless the user scrolled up to read
  useEffect(() => {
    const el = listRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
  }, [entries]);

  return (
    <section aria-label="Activity" className="mx-3 mb-1 rounded-[10px] bg-black/30 px-3 py-2 text-[11.5px] leading-snug">
      <div className="mb-1 flex items-center justify-between text-label-2">
        <span>Activity (kept in memory only)</span>
        <button type="button" className="text-label-3 hover:text-label-2" onClick={clear}>
          Clear
        </button>
      </div>
      <ul ref={listRef} className="max-h-48 overflow-y-auto">
        {entries.length === 0 && <li className="text-label-3">Nothing yet. Press Start and play some audio.</li>}
        {entries.map((e) => (
          <Entry key={e.id} entry={e} />
        ))}
      </ul>
    </section>
  );
}
