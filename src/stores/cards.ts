// useCards — answer suggestions and feedback, keyed by questionId (tech doc §5, §9).
//
// State:
//   suggestions: Record<questionId, SuggestionCard>
//   order: string[]          questionIds, oldest first (suggestions and feedback-only questions), capped
//   feedback: FeedbackCard[] oldest first, capped
// Actions:
//   startSuggestion(q: { id, text }, speculative?)      new card, status 'pending'
//   setQuestion(id, text)                               final question text of a speculative card
//   appendSuggestion(id, fullText)                      replace text with the full text so far, status 'streaming'
//   setTimings(id, partial AnswerTimings)               merge timings (e.g. firstTokenMs as soon as it is known)
//   finishSuggestion(id, timings?)             status 'done'
//   failSuggestion(id, error)                           status 'error'
//   cancelSuggestion(id)                                status 'cancelled' (hidden by the overlay)
//   addFeedback(card: FeedbackCard)                     replaces an existing card for the same questionId
//   clear()
import { create } from 'zustand';
import type { AnswerTimings, FeedbackCard, Question, SuggestionCard } from '@/shared/types';

export const MAX_CARDS = 30;

export interface CardsState {
  suggestions: Record<string, SuggestionCard>;
  order: string[];
  feedback: FeedbackCard[];

  startSuggestion: (q: Pick<Question, 'id' | 'text'>, speculative?: boolean) => void;
  setQuestion: (id: string, question: string) => void;
  appendSuggestion: (id: string, fullText: string) => void;
  setTimings: (id: string, timings: AnswerTimings) => void;
  finishSuggestion: (id: string, timings?: AnswerTimings) => void;
  failSuggestion: (id: string, error: string) => void;
  cancelSuggestion: (id: string) => void;
  addFeedback: (card: FeedbackCard) => void;
  clear: () => void;
}

function pushOrder(order: string[], id: string): string[] {
  if (order.includes(id)) return order;
  const next = [...order, id];
  return next.length > MAX_CARDS ? next.slice(next.length - MAX_CARDS) : next;
}

function prune(suggestions: Record<string, SuggestionCard>, order: string[]) {
  const keep = new Set(order);
  const out: Record<string, SuggestionCard> = {};
  for (const [k, v] of Object.entries(suggestions)) if (keep.has(k)) out[k] = v;
  return out;
}

export const useCards = create<CardsState>()((set) => {
  const patch = (id: string, fn: (c: SuggestionCard) => Partial<SuggestionCard>) =>
    set((s) => {
      const card = s.suggestions[id];
      if (!card) return s;
      return { suggestions: { ...s.suggestions, [id]: { ...card, ...fn(card) } } };
    });

  return {
    suggestions: {},
    order: [],
    feedback: [],

    startSuggestion: (q, speculative = false) =>
      set((s) => {
        const order = pushOrder(s.order, q.id);
        const card: SuggestionCard = {
          questionId: q.id,
          question: q.text,
          text: '',
          status: 'pending',
          timings: { speculative },
        };
        return { order, suggestions: prune({ ...s.suggestions, [q.id]: card }, order) };
      }),
    setQuestion: (id, question) => patch(id, () => ({ question })),
    appendSuggestion: (id, fullText) =>
      patch(id, (c) =>
        c.status === 'cancelled' || c.status === 'error' ? {} : { text: fullText, status: 'streaming' },
      ),
    setTimings: (id, timings) => patch(id, (c) => ({ timings: { ...c.timings, ...timings } })),
    finishSuggestion: (id, timings) =>
      patch(id, (c) => ({ status: 'done', timings: { ...c.timings, ...timings } })),
    failSuggestion: (id, error) => patch(id, () => ({ status: 'error', error })),
    cancelSuggestion: (id) => patch(id, () => ({ status: 'cancelled' })),
    addFeedback: (card) =>
      set((s) => {
        const others = s.feedback.filter((f) => f.questionId !== card.questionId);
        const feedback = [...others, card].slice(-MAX_CARDS);
        const order = pushOrder(s.order, card.questionId);
        return { feedback, order, suggestions: prune(s.suggestions, order) };
      }),
    clear: () => set({ suggestions: {}, order: [], feedback: [] }),
  };
});
