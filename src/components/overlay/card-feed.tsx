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
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
        <p className="text-[13px] text-zinc-300">
          {status === 'listening' ? 'Suggestions appear when someone asks a question.' : 'Start a session to get live help.'}
        </p>
        <p className="text-[11.5px] text-zinc-500">
          {formatHotkey(hotkeys.typeQuestion)} to type a question · {formatHotkey(hotkeys.answerLast)} to answer the last
          thing said · {formatHotkey(hotkeys.readScreen)} to answer what is on your screen
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 px-3 py-2">
      {items.map((i) => (
        <div key={i.id} className="flex flex-col gap-1.5">
          {i.suggestion && <SuggestionCard card={i.suggestion} latest={i.id === latestSuggestionId} />}
          {i.feedback && <FeedbackCard card={i.feedback} />}
        </div>
      ))}
    </div>
  );
}
