'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, CalendarClock, CheckSquare, CircleHelp, Gavel, ListChecks } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { useIsTauri } from '@/components/use-is-tauri';
import { cn, formatDuration } from '@/lib/utils';
import { useHistory, type HistoryEntry } from '@/stores/history';

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function SummaryBlock({
  title,
  icon: Icon,
  empty,
  children,
}: {
  title: string;
  icon: React.ComponentType<{ className?: string }>;
  empty: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-lg border border-white/10 bg-white/[0.03] p-4">
      <h3 className="mb-2 flex items-center gap-2 text-[12px] font-semibold uppercase tracking-wide text-zinc-400">
        <Icon className="size-3.5" />
        {title}
      </h3>
      {empty ? <p className="text-[12.5px] text-zinc-500">None</p> : children}
    </section>
  );
}

function Detail({ entry }: { entry: HistoryEntry }) {
  const s = entry.summary;
  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-[17px] font-semibold tracking-tight text-zinc-50">{entry.title}</h2>
        <p className="mt-1 flex items-center gap-2 text-[12px] text-zinc-400">
          <CalendarClock className="size-3.5" />
          {dateFmt.format(entry.startedAt)}
          {entry.endedAt != null && <span>· {formatDuration(entry.endedAt - entry.startedAt)}</span>}
          {entry.turnCount != null && <span>· {entry.turnCount} turns</span>}
        </p>
      </div>
      {!s ? (
        <p className="rounded-lg border border-white/10 bg-white/[0.03] p-4 text-[13px] text-zinc-400">
          No summary for this session.
        </p>
      ) : (
        <>
          <SummaryBlock title="Key points" icon={ListChecks} empty={s.keyPoints.length === 0}>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-[13px] leading-snug text-zinc-200">
              {s.keyPoints.map((k, i) => (
                <li key={i}>{k}</li>
              ))}
            </ul>
          </SummaryBlock>
          <SummaryBlock title="Decisions" icon={Gavel} empty={s.decisions.length === 0}>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-[13px] leading-snug text-zinc-200">
              {s.decisions.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          </SummaryBlock>
          <SummaryBlock title="To-dos" icon={CheckSquare} empty={s.todos.length === 0}>
            <ul className="flex flex-col gap-1.5 text-[13px] leading-snug text-zinc-200">
              {s.todos.map((t, i) => (
                <li key={i} className="flex items-start gap-2">
                  <span className="mt-1 size-3 shrink-0 rounded-sm border border-zinc-500" aria-hidden />
                  <span className="flex-1">{t.task}</span>
                  {t.owner && <Badge variant="outline">{t.owner}</Badge>}
                </li>
              ))}
            </ul>
          </SummaryBlock>
          <SummaryBlock title="Follow-ups" icon={CircleHelp} empty={s.followUps.length === 0}>
            <ul className="flex flex-col gap-2 text-[13px] leading-snug">
              {s.followUps.map((f, i) => (
                <li key={i}>
                  <p className="text-zinc-200">{f.question}</p>
                  <p className="text-[12px] text-zinc-500">{f.reason}</p>
                </li>
              ))}
            </ul>
          </SummaryBlock>
        </>
      )}
    </div>
  );
}

export function HistoryView() {
  const tauri = useIsTauri();
  const entries = useHistory((s) => s.entries);
  const loaded = useHistory((s) => s.loaded);
  const error = useHistory((s) => s.error);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    void useHistory.getState().load();
  }, []);

  const selected = entries.find((e) => e.id === selectedId) ?? entries[0];

  return (
    <main className="flex h-screen flex-col bg-zinc-950 text-zinc-100">
      <header className="flex items-center gap-3 border-b border-white/[0.08] px-6 py-4">
        {!tauri && (
          <Link href="/" className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-zinc-100" aria-label="Back to overlay">
            <ArrowLeft className="size-4" />
          </Link>
        )}
        <h1 className="text-[15px] font-semibold tracking-tight">History</h1>
        <span className="text-[12px] text-zinc-500">{loaded ? `${entries.length} sessions` : 'Loading'}</span>
      </header>
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Sessions" className="w-72 shrink-0 overflow-y-auto border-r border-white/[0.08] p-2">
          {error && <p className="p-2 text-[12px] text-red-300">Could not load history: {error}</p>}
          {loaded && entries.length === 0 && !error && (
            <p className="p-2 text-[12.5px] text-zinc-500">No sessions yet.</p>
          )}
          <ul className="flex flex-col gap-0.5">
            {entries.map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(e.id)}
                  className={cn(
                    'flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left transition-colors hover:bg-white/[0.06]',
                    selected?.id === e.id && 'bg-white/10',
                  )}
                >
                  <span className="truncate text-[13px] font-medium text-zinc-100">{e.title}</span>
                  <span className="text-[11.5px] text-zinc-500">
                    {dateFmt.format(e.startedAt)}
                    {e.endedAt != null && ` · ${formatDuration(e.endedAt - e.startedAt)}`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className="min-w-0 flex-1 overflow-y-auto px-8 py-6">
          <div className="max-w-2xl">{selected ? <Detail entry={selected} /> : null}</div>
        </div>
      </div>
    </main>
  );
}
