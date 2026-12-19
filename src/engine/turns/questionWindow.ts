// QuestionWindow (DECISIONS X6): groups what A says into ~5 s question windows.
//  - opens on A's first words; everything inside the window is one question
//  - 'draft' fires after every finished sentence, on a silence, and at the latest halfway through, so the model is already
//    working before the window ends
//  - closes at `windowMs`. If A is mid-sentence it waits for the sentence to end, but not past `maxMs`: then the finished
//    part closes and the words still being spoken move to the next window (`cut`, joined again by problemChain.ts)
//  - speech after that opens a new window, i.e. may be a different question
// It does not need Deepgram's UtteranceEnd, which may never come while screen audio keeps playing.
import type { SttSegment } from '@/shared/types';
import type { Emitter, QuestionWindowEvents } from '../contracts';
import { TypedEmitter } from '../emitter';

export const DEFAULT_WINDOW_MS = 5000;
/** extra time a sentence gets to finish once the window is over */
export const SENTENCE_GRACE_MS = 4000;
/** a new window within this gap (audio time) continues the previous one */
export const CONTINUE_GAP_MS = 2000;

export interface QuestionWindow extends Emitter<QuestionWindowEvents> {
  ingest(seg: SttSegment): void;
  /** A went silent: draft again (retries a failed draft) */
  silence(): void;
  /** close now */
  flush(): void;
  /**
   * B said something. Closes the window only if B started after A had finished: "okay, right" in between, or A's voice
   * echoing from the speakers into the mic, must not cut a question in half.
   */
  replyStarted(startMs: number): void;
  /** text so far, and forget the window without a 'close' event */
  take(): string;
  reset(): void;
}

const SENTENCE_END = /[.?!।]["')\]]*\s*$/;

export function createQuestionWindow(opts: { windowMs?: number; maxMs?: number } = {}): QuestionWindow {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const maxMs = opts.maxMs ?? windowMs + SENTENCE_GRACE_MS;
  const emitter = new TypedEmitter<QuestionWindowEvents>();
  let finals: string[] = [];
  let interim = '';
  let interimStartMs = 0;
  let endMs = 0;
  let open = false;
  /** the window is over, waiting for the sentence to end */
  let overdue = false;
  /** the last final ended at a pause or with sentence punctuation */
  let sentenceDone = true;
  /** a window closed on interim text: the rest of that segment must not open the next window */
  let swallowUntilMs = -1;
  /** how the last window ended; null after a real break */
  let previous: { endMs: number; cut: boolean } | null = null;
  let continues = false;
  let cut = false;
  let timers: ReturnType<typeof setTimeout>[] = [];

  const text = () => [...finals, interim].filter(Boolean).join(' ');

  const clear = () => {
    timers.forEach(clearTimeout);
    timers = [];
    finals = [];
    interim = '';
    open = false;
    overdue = false;
    sentenceDone = true;
  };

  const draft = (pause = false) => {
    const t = text();
    if (t) emitter.emit('draft', { text: t, pause, continues, cut });
  };

  const close = (unfinished = false) => {
    const payload = { text: text(), endMs, continues, cut, unfinished };
    if (interim) swallowUntilMs = interimStartMs;
    previous = { endMs, cut: !sentenceDone };
    clear();
    if (payload.text) emitter.emit('close', payload);
  };

  /** nonstop speech: close the finished part, keep the words still being spoken for the next window */
  const closeHard = () => {
    if (!interim) return close();
    if (finals.length === 0) return; // `overdue`: closes with the next final
    const rest = { text: interim, startMs: interimStartMs, endMs };
    endMs = Math.min(endMs, interimStartMs);
    interim = '';
    sentenceDone = false;
    close(true);
    start(rest.startMs);
    interim = rest.text;
    interimStartMs = rest.startMs;
    endMs = rest.endMs;
  };

  const start = (startMs: number) => {
    open = true;
    continues = previous !== null && startMs - previous.endMs <= CONTINUE_GAP_MS;
    cut = continues && previous!.cut;
    timers = [
      setTimeout(() => draft(), windowMs / 2),
      setTimeout(() => {
        if (!interim && sentenceDone) close();
        else overdue = true;
      }, windowMs),
      setTimeout(closeHard, maxMs),
    ];
  };

  return {
    on: emitter.on.bind(emitter),

    ingest(seg) {
      if (seg.startMs <= swallowUntilMs) return;
      const t = seg.text.trim();
      if (!t) {
        // an empty final still marks the end of the interim text / a pause
        if (seg.isFinal && open) {
          interim = '';
          sentenceDone = true;
          if (overdue) close();
        }
        return;
      }
      if (!open) start(seg.startMs);
      endMs = Math.max(endMs, seg.endMs);
      if (!seg.isFinal) {
        interim = t;
        interimStartMs = seg.startMs;
        return;
      }
      finals.push(t);
      interim = '';
      sentenceDone = seg.speechFinal === true || SENTENCE_END.test(t);
      if (overdue && (sentenceDone || finals.length === 1)) close();
      else if (sentenceDone) draft();
    },

    silence() {
      if (!open) return;
      sentenceDone = true;
      if (overdue) close();
      else draft(true);
    },

    flush() {
      if (open) close();
      previous = null;
    },

    replyStarted(startMs) {
      const aEndMs = open ? endMs : previous?.endMs;
      if (aEndMs === undefined || startMs < aEndMs || interim || !sentenceDone) return;
      if (open) close();
      previous = null;
    },

    take() {
      const t = text();
      if (interim) swallowUntilMs = interimStartMs;
      clear();
      previous = null;
      return t;
    },

    reset() {
      clear();
      previous = null;
      endMs = 0;
      swallowUntilMs = -1;
    },
  };
}
