// QuestionDetector (doc §6.1): rules first; the fast LLM yes/no only when the rules are unsure.
//  - question if: ends with "?", starts with a question word, or contains "tell me" / "walk me through" / "any update on"
//  - ignore if: fewer than 4 words, or a filler tag ("right?", "you know?", "okay?", "makes sense?")
//  - unsure (→ LLM, 300 ms, timeout = question): statements carrying an embedded request
//    ("can you", "I was wondering", "let me know", "I wanted to check if", ...) and wh-word openers
//    followed by a subject pronoun without a "?" ("What we did was ...").

import type { QuestionDecision, QuestionDetector } from '../contracts';

export const YES_NO_TIMEOUT_MS = 300;

export const QUESTION_WORDS = [
  'what', 'why', 'how', 'when', 'where', 'who', 'which',
  'can', 'could', 'would', 'will', 'is', 'are', 'do', 'does', 'did', 'should',
] as const;

/** contractions / negatives that start a question the same way */
const QUESTION_WORD_FORMS = new Set<string>([
  ...QUESTION_WORDS,
  "what's", "whats", "why's", "how's", "hows", "when's", "where's", "who's", "whose", "whom",
  "isn't", "aren't", "don't", "doesn't", "didn't", "can't", "couldn't", "wouldn't", "won't", "shouldn't",
  'was', 'were', 'have', 'has', 'shall', 'may', 'might',
]);

const WH_WORDS = new Set(['what', 'why', 'how', 'when', 'where', 'who', 'which']);
const SUBJECT_PRONOUNS = new Set(['i', 'we', 'you', 'they', 'he', 'she', 'it', 'this', 'that']);

export const QUESTION_PHRASES = ['tell me', 'walk me through', 'any update on'] as const;

export const FILLER_TAGS = ['right?', 'you know?', 'okay?', 'makes sense?'] as const;
/** the doc's filler tags plus common variants (incl. Indian-English "na?" / "no?") at the end of a turn */
const TAG_RE =
  /(^|[,;\s-])\s*(right|you know|okay|ok|makes sense|that makes sense|does that make sense|yeah|no|na|isn't it|got it|correct)\s*\?\s*$/i;
const COMMA_TAG_RE = /,\s*(right|okay|ok|na|you know)\s*[.!]?\s*$/i;

/** borderline: an embedded request inside a statement */
export const UNSURE_MARKERS = [
  'can you', 'could you', 'would you', 'will you', 'can we', 'could we',
  'i was wondering', 'i am wondering', "i'm wondering", 'wondering if', 'wondering whether',
  'let me know', 'let us know', 'i wanted to check', 'wanted to check', 'i want to check', 'just checking',
  'i wanted to ask', 'wanted to ask', 'i want to know', 'i wanted to know', 'i would like to know', "i'd like to know",
  'i need to know', 'do you know', 'any idea', 'any thoughts', 'thoughts on', 'curious', 'not sure if', 'not sure whether',
  'please share', 'please confirm', 'please clarify', 'please explain', 'update me', 'help me understand', 'explain',
  'any update', 'any updates', 'status on', 'status of',
] as const;

/** leading discourse markers stripped before the "starts with" rule */
const LEAD_FILLERS = new Set([
  'so', 'and', 'but', 'okay', 'ok', 'alright', 'also', 'um', 'uh', 'hmm', 'hey', 'well', 'then', 'now',
  'right', 'actually', 'just', 'quickly', 'yeah', 'yes', 'see', 'basically', 'listen', 'one', 'more', 'thing',
]);

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s'?]/gu, ' ').split(/\s+/).filter(Boolean);

function clean(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** strip a trailing filler tag; returns the remainder and whether a tag was found */
function stripFillerTag(text: string): { rest: string; tagged: boolean } {
  const m = TAG_RE.exec(text) ?? COMMA_TAG_RE.exec(text);
  if (!m) return { rest: text, tagged: false };
  return { rest: text.slice(0, m.index).replace(/[\s,;-]+$/g, ''), tagged: true };
}

function stripLeading(ws: string[]): string[] {
  let i = 0;
  while (i < ws.length - 1 && LEAD_FILLERS.has((ws[i] as string).replace(/'s$/, ''))) i++;
  return ws.slice(i);
}

/** drop a leading vocative ("Harsh, what's ...") */
function stripVocative(text: string): string {
  const m = /^([\p{L}]+)\s*,\s*(.+)$/u.exec(text);
  if (m && m[2] && !QUESTION_WORD_FORMS.has((m[1] as string).toLowerCase())) return m[2];
  return text;
}

const containsPhrase = (lower: string, phrases: readonly string[]) =>
  phrases.some((p) => new RegExp(`(^|[^\\p{L}])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}]|$)`, 'u').test(lower));

/** rule decision on one sentence-ish chunk */
function classifyCore(text: string): boolean | 'unsure' {
  const t = stripVocative(clean(text));
  const lower = t.toLowerCase();
  const ws = stripLeading(words(t));
  const first = (ws[0] ?? '').replace(/\?$/, '');
  if (/\?\s*$/.test(t)) return true;
  if (containsPhrase(lower, QUESTION_PHRASES)) return true;
  if (QUESTION_WORD_FORMS.has(first)) {
    const second = (ws[1] ?? '').replace(/\?$/, '');
    // "What we did was ...", "How I see it ..." → statement-like opener
    if (WH_WORDS.has(first) && SUBJECT_PRONOUNS.has(second)) return 'unsure';
    return true;
  }
  if (containsPhrase(lower, UNSURE_MARKERS)) return 'unsure';
  return false;
}

export function classifyQuestion(text: string): boolean | 'unsure' {
  const t = clean(text);
  if (!t) return false;
  if (words(t).length < 4) return false;
  const { rest, tagged } = stripFillerTag(t);
  if (tagged) {
    // "We ship Friday, right?" → the tag is filler; judge what is left, without its own "?"
    if (words(rest).length < 4) return false;
    return classifyCore(rest);
  }
  // judge the last two sentences: questions usually end the turn ("We moved it. When is QA done?")
  const sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  let unsure = false;
  for (const s of sentences.slice(-2).reverse()) {
    if (words(s).length === 0) continue;
    const r = classifyCore(s);
    if (r === true) return true;
    if (r === 'unsure') unsure = true;
  }
  // a short statement before a question word chunk can hide it; check the whole turn too
  if (sentences.length > 2) {
    const r = classifyCore(t);
    if (r === 'unsure') unsure = true;
  }
  return unsure ? 'unsure' : false;
}

const SPECULATIVE_STARTS = new Set(['what', 'how', 'when', 'can', 'could', 'is', 'are', 'do', 'does', 'why', "what's", "how's"]);

export function looksLikeQuestion(partial: string): boolean {
  const t = clean(partial);
  if (words(t).length < 4) return false;
  if (stripFillerTag(t).tagged) return false;
  if (/\?\s*$/.test(t)) return true;
  const sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  const last = stripVocative(sentences[sentences.length - 1] ?? t);
  const ws = stripLeading(words(last));
  const first = ws[0] ?? '';
  if (!SPECULATIVE_STARTS.has(first)) return false;
  // "What we did ..." is usually a statement
  return !(WH_WORDS.has(first) && SUBJECT_PRONOUNS.has(ws[1] ?? ''));
}

export function yesNoPrompt(text: string): string {
  return (
    'On a live work call, the other person just said the line below. Does it ask the listener a question or ' +
    'request information or an answer they should respond to now? Reply with one word: yes or no.\n\n' +
    `Line: "${text.replace(/"/g, "'")}"`
  );
}

export interface QuestionDetectorOptions {
  /** fast LLM yes/no (LlmRouter.yesNo); null = could not decide */
  yesNo?: (prompt: string, timeoutMs: number, signal?: AbortSignal) => Promise<boolean | null>;
  timeoutMs?: number;
}

export function createQuestionDetector(opts: QuestionDetectorOptions = {}): QuestionDetector {
  const timeoutMs = opts.timeoutMs ?? YES_NO_TIMEOUT_MS;
  return {
    classify: classifyQuestion,
    looksLikeQuestion,
    async detect(text: string, signal?: AbortSignal): Promise<QuestionDecision> {
      const rule = classifyQuestion(text);
      if (rule === true) return { isQuestion: true, via: 'rule' };
      if (rule === false) return { isQuestion: false, via: 'rule' };
      if (!opts.yesNo || signal?.aborted) return { isQuestion: true, via: 'timeout' };

      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          ctrl.abort();
          resolve(null);
        }, timeoutMs);
      });
      let answer: boolean | null;
      try {
        answer = await Promise.race([opts.yesNo(yesNoPrompt(text), timeoutMs, ctrl.signal).catch(() => null), timeout]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      if (answer === null) return { isQuestion: true, via: 'timeout' };
      return answer ? { isQuestion: true, via: 'llm' } : { isQuestion: false, via: 'llm' };
    },
  };
}
