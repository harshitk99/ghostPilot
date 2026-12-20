'use client';
import { useSession } from '@/stores/session';
import { useCards } from '@/stores/cards';
import { useSettings } from '@/stores/settings';
import { SuggestionCard } from '@/components/overlay/suggestion-card';
import { FeedbackCard } from '@/components/overlay/feedback-card';
import { formatHotkey } from '@/lib/hotkeys';

/** Newest question first: its suggestion (if any, not cancelled) and its feedback (if any). */
export function CardFeed() {
  const order = useCards((s) => s.order);
  const suggestions = useCards((s) => s.suggestions);
  const feedback = useCards((s) => s.feedback);
  const status = useSession((s) => s.status);
  const hotkeys = useSettings((s) => s.settings.hotkeys);

  const items = [...order]
    .reverse()
    .map((id) => {
      const s = suggestions[id];
      return {
        id,
        suggestion: s && s.status !== 'cancelled' ? s : undefined,
        feedback: feedback.find((f) => f.questionId === id),
      };
    })
    .filter((i) => i.suggestion || i.feedback)
    .slice(0, 8);

  const latestSuggestionId = items.find((i) => i.suggestion)?.id;

  if (items.length === 0) {
    const shortcuts = [
      ['Type a question', hotkeys.typeQuestion],
      ['Answer the last thing they said', hotkeys.answerLast],
      ['Answer what is on my screen', hotkeys.readScreen],
    ] as const;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 px-6">
        <p className="text-center text-[15px] font-medium text-label">
          {status === 'listening' ? 'Answers appear when someone asks a question' : 'Press Start when your call begins'}
        </p>
        <dl className="flex w-full max-w-[300px] flex-col gap-2 text-[12px]">
          {shortcuts.map(([label, keys]) => (
            <div key={label} className="flex items-center justify-between gap-3">
              <dt className="text-label-2">{label}</dt>
              <dd>
                <kbd className="rounded-md bg-fill px-1.5 py-0.5 font-sans text-[11px] text-label-2">{formatHotkey(keys)}</kbd>
              </dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 px-3 py-3">
      {items.map((i) => (
        <div key={i.id} className="flex flex-col gap-1.5">
          {i.suggestion && <SuggestionCard card={i.suggestion} latest={i.id === latestSuggestionId} />}
          {i.feedback && <FeedbackCard card={i.feedback} />}
        </div>
      ))}
    </div>
  );
}
