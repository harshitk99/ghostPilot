// ProblemChain (DECISIONS X7): connects question windows that belong to one long spoken problem.
//  - a sentence cut by the window's hard limit is joined again
//  - details that follow a question without a break are added to it if they hold a figure or a condition, and the question is asked again (replacing the card)
//  - facts told before a question stay in the transcript; `long` tells the model to work through all of it
import type { QuestionWindowEvents } from '../contracts';

export interface ResolvedQuestion {
  text: string;
  verdict: boolean | 'unsure';
  /** id of the earlier question this is a fuller version of */
  replaces?: string;
  /** part of a longer problem */
  long: boolean;
}

type WindowText = Pick<QuestionWindowEvents['close'], 'text' | 'continues' | 'cut'>;

export interface ProblemChain {
  /** what to ask for this window; does not change state, so drafts can use it too */
  resolve(w: WindowText): ResolvedQuestion;
  /** the window closed: remember it. `askedId` = the question that was asked for it, if any */
  commit(w: WindowText, r: ResolvedQuestion, askedId?: string): void;
  reset(): void;
}

/** how often added details may ask the same question again (nonstop talk must not use up the request quota) */
export const MAX_REASKS = 3;
/** this many words of lead-up make it a long problem */
const LONG_LEAD_WORDS = 20;
const MAX_CHARS = 2400;

/** a figure or a condition: without one, talk after a question is not part of the problem */
const DETAIL =
  /\d|(?<![\p{L}\p{M}])(one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|lakh|crore|half|double|percent|if|unless|assume|given|only|must|each|every|except|without|at least|at most|agar|sirf|lekin|bina|har|अगर|सिर्फ|लेकिन|बिना|हर)(?![\p{L}\p{M}])/iu;

const count = (s: string) => s.split(/\s+/).filter(Boolean).length;

export function createProblemChain(classify: (text: string) => boolean | 'unsure'): ProblemChain {
  let prev: { text: string; askedId?: string; leadWords: number; reasks: number } | null = null;

  return {
    resolve(w) {
      const own = classify(w.text);
      const p = w.continues ? prev : null;
      if (!p) return { text: w.text, verdict: own, long: false };
      const long = p.leadWords >= LONG_LEAD_WORDS;
      const joined = `${p.text} ${w.text}`.slice(-MAX_CHARS);
      if (p.askedId && (w.cut || (own !== true && DETAIL.test(w.text))) && p.reasks < MAX_REASKS) {
        return { text: joined, verdict: true, replaces: p.askedId, long: true };
      }
      if (w.cut && !p.askedId) return { text: joined, verdict: classify(joined), long };
      return { text: w.text, verdict: own, long };
    },

    commit(w, r, askedId) {
      const p = w.continues ? prev : null;
      if (askedId) {
        prev = { text: r.text, askedId, leadWords: p?.leadWords ?? 0, reasks: r.replaces ? (p?.reasks ?? 0) + 1 : 0 };
        return;
      }
      prev = {
        text: p?.askedId ? p.text : r.text,
        askedId: p?.askedId,
        leadWords: (p?.leadWords ?? 0) + count(w.text),
        reasks: p?.reasks ?? 0,
      };
    },

    reset() {
      prev = null;
    },
  };
}
