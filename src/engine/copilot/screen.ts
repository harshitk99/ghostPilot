// Screen questions (DECISIONS X8): the text on the user's monitor, read locally, answered like a question.
// For work calls only (D10): tests, exams and hiring assessments are refused here and again by the prompt.
import type { Turn } from '@/shared/types';
import {
  DATA_NOTE,
  earlierBlock,
  estimateTokens,
  fit,
  formatTranscript,
  INPUT_TOKEN_CAP,
  neutralize,
  prepareTurns,
  SPEECH_NOTE,
  type BuiltPrompt,
} from './prompts';

export const SCREEN_MAX_OUTPUT_TOKENS = 1500;
/** questions answered from one screen */
export const SCREEN_MAX_QUESTIONS = 5;
export const SCREEN_TEXT_TOKENS = 2500;
/** shown as the question on the card */
export const SCREEN_QUESTION = 'From your screen';
/** shorter than this is an icon or two, not something to answer */
const MIN_CHARS = 12;

export const EXAM_REFUSAL = 'This looks like a test, exam or hiring assessment. GhostPilot only helps with work calls.';

export const SCREEN_SYSTEM =
  'You are GhostPilot, a silent assistant for B (the user) on a live work call. <screen> is the text on the monitor B is ' +
  'looking at, such as a slide, document, dashboard, error, code or chat. It was read by text recognition: expect ' +
  'misread characters, mixed-up columns and bits of menus, tabs and taskbars, and ignore what is not the main content. ' +
  `If it is a test, exam, graded quiz, interview question or hiring assessment, reply with exactly "${EXAM_REFUSAL}" and ` +
  'nothing else. Otherwise find the question the screen asks; if <transcript> ends with a question about the screen, ' +
  'answer that one. Write what B could say aloud, in first person. If nothing is asked, give the main point and one useful ' +
  'remark B could make. At most 80 words, plain sentences, no preamble. ' +
  `If the screen lists several separate questions, answer each one, at most ${SCREEN_MAX_QUESTIONS}, in screen order: ` +
  'one numbered line per question ("1. Data retention: we ..."), starting with its topic in two to four words, at most ' +
  '40 words each, with an empty line between them. If there are more, end with a line saying how many are left. If you ' +
  "can't answer one, say so in its line instead of skipping it. " +
  'Only when the screen asks for code or shows an ' +
  'error, add the fix in one short fenced block. Use the figures on the screen exactly; never invent numbers, names or ' +
  'dates. Charts and pictures are not included, so say when the answer depends on one.' +
  SPEECH_NOTE +
  DATA_NOTE;

const EXAM_CUES = [
  /\bproctor(ed|ing|io)?\b/i,
  /\b(hacker ?rank|codility|code ?signal|hire ?vue|mettl|testgorilla|examsoft|respondus|examity|honorlock)\b/i,
  /\bquestion \d+ (of|\/) ?\d+/i,
  /\btime (left|remaining)\b/i,
  /\b(submit|finish|end|start) (the |my |your )?(test|exam|assessment|quiz|attempt)\b/i,
  /\b(online|coding|hiring|technical|aptitude|skills|final|mid-?term|entrance) (assessment|exam(ination)?|test)\b/i,
  /\b(max(imum)?\.? marks|\d+ marks|marks: ?\d+)\b/i,
  /\b(roll (no|number)|candidate (id|name|number))\b/i,
];
/** Two separate signs, so a slide that only mentions an exam or a testing product still gets an answer. */
export const looksLikeExam = (text: string): boolean => EXAM_CUES.filter((re) => re.test(text)).length >= 2;

export const hasScreenContent = (text: string): boolean => (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= MIN_CHARS;

/** Keep the start (the end is mostly the taskbar) and stay inside the token budget. */
export function clipScreen(text: string): string {
  const out: string[] = [];
  let left = SCREEN_TEXT_TOKENS;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/[^\S\n]+/g, ' ').trim().slice(0, 1000);
    if (!line) continue;
    left -= estimateTokens(line) + 1;
    if (left < 0) {
      out.push('…');
      break;
    }
    out.push(line);
  }
  return out.join('\n');
}

export function buildScreenPrompt(input: {
  screen: string;
  transcript: Turn[];
  earlier?: { question: string; answer: string }[];
}): BuiltPrompt {
  const screen = clipScreen(neutralize(input.screen));
  const earlier = earlierBlock(input.earlier);
  const fitted = fit(
    SCREEN_SYSTEM,
    prepareTurns(input.transcript),
    (t) => `${earlier}<transcript>\n${formatTranscript(t)}\n</transcript>\n<screen>\n${screen}\n</screen>`,
    INPUT_TOKEN_CAP + SCREEN_TEXT_TOKENS,
  );
  return {
    system: SCREEN_SYSTEM,
    prompt: fitted.prompt,
    maxOutputTokens: SCREEN_MAX_OUTPUT_TOKENS,
    estTokens: estimateTokens(SCREEN_SYSTEM) + estimateTokens(fitted.prompt),
    turnsUsed: fitted.turns.length,
    code: false,
    think: false,
  };
}
