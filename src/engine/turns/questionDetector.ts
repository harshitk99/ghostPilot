// QuestionDetector (doc §6.1, DECISIONS X6): instant rules, no LLM call.
//  - true: clearly a question or request (English)
//  - 'unsure': some cue, including any Hindi/Hinglish cue. The answer model decides: it replies SKIP when nothing is asked
//  - false: filler, or a statement with no cue at all
import type { QuestionDetector } from '../contracts';

const QUESTION_WORDS = new Set([
  'what', 'why', 'how', 'when', 'where', 'who', 'which', 'whose', 'whom',
  'can', 'could', 'would', 'will', 'is', 'are', 'do', 'does', 'did', 'should',
  'was', 'were', 'have', 'has', 'shall', 'may', 'might',
  "what's", 'whats', "why's", "how's", 'hows', "when's", "where's", "who's",
  "isn't", "aren't", "don't", "doesn't", "didn't", "can't", "couldn't", "wouldn't", "won't", "shouldn't",
]);
const WH_WORDS = new Set(['what', 'why', 'how', 'when', 'where', 'who', 'which']);
const SUBJECT_PRONOUNS = new Set(['i', 'we', 'you', 'they', 'he', 'she', 'it', 'this', 'that']);

/** a sentence that starts with one of these is a request */
const REQUEST_VERBS = new Set([
  'write', 'explain', 'describe', 'implement', 'define', 'compare', 'solve', 'differentiate',
  'calculate', 'find', 'design', 'estimate', 'optimize',
]);

const QUESTION_PHRASES = [
  'tell me', 'walk me through', 'any update on', 'write code', 'write a code', 'write the code', 'difference between',
];

/** filler tags at the end of a turn (incl. Indian-English "na?" / "no?") */
const TAG_RE =
  /(^|[,;\s-])\s*(right|you know|okay|ok|makes sense|that makes sense|does that make sense|yeah|no|na|isn't it|got it|correct)\s*\?\s*$/i;
const COMMA_TAG_RE = /,\s*(right|okay|ok|na|you know)\s*[.!]?\s*$/i;

/** borderline: an embedded request inside a statement */
const UNSURE_MARKERS = [
  'can you', 'could you', 'would you', 'will you', 'can we', 'could we',
  'i was wondering', 'i am wondering', "i'm wondering", 'wondering if', 'wondering whether',
  'let me know', 'let us know', 'i wanted to check', 'wanted to check', 'i want to check', 'just checking',
  'i wanted to ask', 'wanted to ask', 'i want to know', 'i wanted to know', 'i would like to know', "i'd like to know",
  'i need to know', 'do you know', 'any idea', 'any thoughts', 'thoughts on', 'curious', 'not sure if', 'not sure whether',
  'please share', 'please confirm', 'please clarify', 'please explain', 'update me', 'help me understand', 'explain',
  'any update', 'any updates', 'status on', 'status of',
  'want you to', 'write a', 'write an', 'write the', 'algorithm for', 'algorithm of', 'algorithm to', 'program to',
  'program for', 'code for', 'code to', 'calculate', 'work out', 'figure out', 'find the', 'design a', 'design an', 'design the',
  'create a function', 'create a program', 'build a function', 'function to', 'function that', 'give me', 'show me',
];

/** Hindi/Hinglish cues, in Latin letters and Devanagari (Deepgram `multi` can return either) */
const HINDI_CUES = [
  'kya', 'kaise', 'kaisa', 'kaisi', 'kyu', 'kyun', 'kyon', 'kab', 'kahan', 'kaun', 'kaunsa', 'kaunsi', 'konsa', 'konsi',
  'kitna', 'kitne', 'kitni', 'kisne', 'kisko', 'kiska', 'kiski',
  'batao', 'bataiye', 'bataye', 'batana', 'bata do', 'batado', 'batayo', 'kidhar', 'kisliye', 'bata dijiye', 'bata sakte', 'bata sakti',
  'samjhao', 'samjhaiye', 'samjhana', 'samjha do', 'likho', 'likhiye', 'likh ke', 'likh kar', 'likh do', 'likhna',
  'dikhao', 'dikhaiye', 'kar sakte', 'kar sakti',
  'क्या', 'कैसे', 'कैसा', 'कैसी', 'क्यों', 'क्यूँ', 'कब', 'कहाँ', 'कहां', 'कौन', 'कौनसा', 'कौनसी', 'कितना', 'कितने', 'कितनी',
  'किसने', 'किसको', 'किसका', 'बताओ', 'बताइए', 'बताइये', 'बताएं', 'बताना', 'बता दो', 'बता सकते', 'समझाओ', 'समझाइए', 'समझाना',
  'लिखो', 'लिखिए', 'लिख के', 'लिख कर', 'लिख दो', 'लिखना', 'दिखाओ', 'दिखाइए',
];

/** leading discourse markers stripped before the "starts with" rule */
const LEAD_FILLERS = new Set([
  'so', 'and', 'but', 'okay', 'ok', 'alright', 'also', 'um', 'uh', 'hmm', 'hey', 'well', 'then', 'now',
  'right', 'actually', 'just', 'quickly', 'yeah', 'yes', 'see', 'basically', 'listen', 'one', 'more', 'thing',
  'please', 'kindly', 'next', 'question', 'accha', 'achha', 'toh', 'haan',
]);

const clean = (s: string) => s.trim().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
const words = (s: string) =>
  s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s'?]/gu, ' ').split(/\s+/).filter(Boolean);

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
  const m = /^([\p{L}\p{M}]+)\s*,\s*(.+)$/u.exec(text);
  if (m && m[2] && !QUESTION_WORDS.has((m[1] as string).toLowerCase())) return m[2];
  return text;
}

const phraseRe = (phrases: readonly string[]) =>
  new RegExp(`(^|[^\\p{L}\\p{M}])(${phrases.join('|')})([^\\p{L}\\p{M}]|$)`, 'u');
const QUESTION_RE = phraseRe(QUESTION_PHRASES);
/** a question inside a sentence, e.g. "if we cut 15 servers what will the bill be" without punctuation */
const EMBEDDED_RE =
  /(^|\s)(how (many|much|long|often|far|big|do|does|did|would|will|can|should)|(what|which|when|where|why|who)('s| (is|are|was|will|would|do|does|did|should|can|could|happens)))\s/;
const UNSURE_RE = phraseRe([...UNSURE_MARKERS, ...HINDI_CUES]);

/** rule decision on one sentence */
function classifySentence(text: string): boolean | 'unsure' {
  const t = stripVocative(text);
  const lower = t.toLowerCase();
  const ws = stripLeading(words(t));
  const first = (ws[0] ?? '').replace(/\?$/, '');
  if (/\?\s*$/.test(t)) return ws.length >= 3 ? true : 'unsure';
  if (QUESTION_RE.test(lower)) return true;
  if (ws.length >= 2 && REQUEST_VERBS.has(first)) return true;
  if (ws.length >= 2 && QUESTION_WORDS.has(first)) {
    const second = ws[1] as string;
    // "What we did was ..." is statement-like, and two words are too little to be certain
    if (ws.length < 3 || (WH_WORDS.has(first) && SUBJECT_PRONOUNS.has(second))) return 'unsure';
    return true;
  }
  return UNSURE_RE.test(lower) || EMBEDDED_RE.test(lower) ? 'unsure' : false;
}

export function classifyQuestion(text: string): boolean | 'unsure' {
  const t = clean(text);
  if (words(t).length < 2) return false;
  // any sentence of the window can carry the question ("When is QA done? We moved it.")
  const results = t.split(/(?<=[.!?।])\s+/).map((s) => {
    if (words(s).length < 2) return false;
    const { rest, tagged } = stripFillerTag(s);
    // "We ship Friday, right?" → the tag is filler; judge what is left, without its own "?"
    if (tagged) return words(rest).length < 2 ? false : classifySentence(rest);
    return classifySentence(s);
  });
  if (results.includes(true)) return true;
  return results.includes('unsure') ? 'unsure' : false;
}

export function createQuestionDetector(): QuestionDetector {
  return { classify: classifyQuestion };
}
