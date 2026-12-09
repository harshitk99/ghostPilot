// Browser demo mode: when !isTauri(), the overlay runs a scripted session so the UI can be previewed
// with `pnpm dev`. Drives the same Zustand stores the engine writes to. Never used inside Tauri.
import type { SessionApi } from '@/engine/session';
import { session as engineSession } from '@/engine/session';
import { isTauri } from '@/lib/native';
import { useCards } from '@/stores/cards';
import { useSession } from '@/stores/session';
import { useFiles } from '@/stores/files';
import type { Feedback, Speaker } from '@/shared/types';

let timers: ReturnType<typeof setTimeout>[] = [];
let levelTimer: ReturnType<typeof setInterval> | null = null;
let seq = 0;
const sessionId = 'demo';

const at = (ms: number, fn: () => void) => {
  timers.push(setTimeout(fn, ms));
};

function clearTimers() {
  timers.forEach(clearTimeout);
  timers = [];
  if (levelTimer) clearInterval(levelTimer);
  levelTimer = null;
}

/** Speak `text` as partials word by word starting at `t0`; returns time when the turn closes. */
function speak(t0: number, speaker: Speaker, text: string, wordMs = 170): number {
  const words = text.split(' ');
  words.forEach((_, i) => at(t0 + i * wordMs, () => useSession.getState().setPartial(speaker, words.slice(0, i + 1).join(' '))));
  const end = t0 + words.length * wordMs + 300;
  at(end, () => {
    useSession.getState().addTurn({
      id: `demo-t${++seq}`,
      sessionId,
      speaker,
      text,
      startMs: t0,
      endMs: end,
    });
  });
  return end;
}

/** Stream a suggestion for question `qid` starting at `t0`; returns time when done. */
function stream(
  t0: number,
  qid: string,
  question: string,
  answer: string,
  sources: { fileName: string; page: number | null }[],
  firstTokenMs = 640,
): number {
  const cards = () => useCards.getState();
  at(t0, () => cards().startSuggestion({ id: qid, text: question }));
  const words = answer.split(' ');
  const s0 = t0 + firstTokenMs;
  at(s0, () => cards().setTimings(qid, { firstTokenMs, provider: 'groq', model: 'llama-3.3-70b-versatile' }));
  words.forEach((_, i) => at(s0 + i * 55, () => cards().appendSuggestion(qid, words.slice(0, i + 1).join(' '))));
  const done = s0 + words.length * 55 + 80;
  at(done, () => cards().finishSuggestion(qid, sources, { doneMs: done - t0 }));
  return done;
}

function feedbackAt(t: number, qid: string, question: string, reply: string, fb: Feedback) {
  at(t, () =>
    useCards.getState().addFeedback({ questionId: qid, question, reply, feedback: fb, createdAtMs: t }),
  );
}

const DEMO_FILE_PREFIX = 'demo:';
let demoActive = false;

function seedFiles() {
  const f = useFiles.getState();
  if (f.files.length > 0) return;
  f.setFiles(([
    { id: 1, path: 'C:/Docs/security-overview.pdf', name: 'security-overview.pdf', hash: 'a', size: 482_113, kind: 'pdf', indexedAt: Date.now(), chunkCount: 38 },
    { id: 2, path: 'C:/Docs/pricing-2025.docx', name: 'pricing-2025.docx', hash: 'b', size: 61_204, kind: 'docx', indexedAt: Date.now(), chunkCount: 12 },
    { id: 3, path: 'C:/Docs/call-notes.md', name: 'call-notes.md', hash: 'c', size: 3_870, kind: 'md', indexedAt: Date.now(), chunkCount: 3 },
  ] as const).map((x) => ({ ...x, path: DEMO_FILE_PREFIX + x.path })));
}

/**
 * Start the scripted demo (clears previous demo state). Returns a stop function.
 * Never runs inside Tauri: it would fake stealth status, files and session status.
 */
export function runDemo(): () => void {
  if (isTauri()) return () => {};
  demoActive = true;
  clearTimers();
  useCards.getState().clear();
  useSession.getState().reset();
  seedFiles();
  const s = useSession.getState();
  s.setStealth({ protected: true, supported: true, windowsBuild: 22631 });
  s.setStatus('starting');

  at(500, () => {
    const st = useSession.getState();
    st.setStatus('listening');
    st.setSttState('A', 'open');
    st.setSttState('B', 'open');
    levelTimer = setInterval(() => {
      const { partial, setLevel } = useSession.getState();
      setLevel('A', partial.A ? 0.35 + Math.random() * 0.5 : Math.random() * 0.06);
      setLevel('B', partial.B ? 0.35 + Math.random() * 0.5 : Math.random() * 0.06);
    }, 120);
  });

  let t = speak(1200, 'A', 'Thanks for joining. Before we sign, our security team wants to see your compliance docs.');
  t = speak(t + 500, 'B', 'Sure, happy to share whatever they need.');

  const q1 = 'When will the SOC 2 report be ready, and can you share it before we sign?';
  t = speak(t + 700, 'A', q1);
  t = stream(
    t + 150,
    'demo-q1',
    q1,
    'Our SOC 2 Type II report is already available. It covers April 2024 to March 2025, and I can send it today under NDA along with the bridge letter for the months since.',
    [
      { fileName: 'security-overview.pdf', page: 3 },
      { fileName: 'call-notes.md', page: null },
    ],
  );
  const r1 = 'Yeah, we finished the SOC 2 audit last year, so I can send the report over this week.';
  t = speak(t + 1200, 'B', r1);
  feedbackAt(t + 1100, 'demo-q1', q1, r1, {
    verdict: 'improve',
    youSaid: 'We finished the SOC 2 audit last year and can send it this week.',
    issue: 'It is a Type II report and you can send it today under NDA; the bridge letter covers the gap.',
    better: 'Our SOC 2 Type II report is ready. I will send it today under NDA, with the bridge letter.',
    source: 'security-overview.pdf p.3',
  });

  const q2 = 'Got it. And does the pilot include single sign-on?';
  t = speak(t + 2600, 'A', q2);
  t = stream(
    t + 150,
    'demo-q2',
    q2,
    'Yes. SSO with Okta or Azure AD is included in the pilot at no extra cost, and SCIM provisioning comes with the annual plan.',
    [{ fileName: 'pricing-2025.docx', page: 2 }],
    580,
  );
  const r2 = 'Yes, SSO with Okta or Azure AD is included in the pilot, and SCIM comes with the annual plan.';
  t = speak(t + 1000, 'B', r2);
  feedbackAt(t + 900, 'demo-q2', q2, r2, {
    verdict: 'good',
    youSaid: 'SSO is included in the pilot; SCIM with the annual plan.',
    issue: '',
    better: '',
    source: 'pricing-2025.docx p.2',
  });

  const q3 = 'And what uptime do you commit to?';
  t = speak(t + 2400, 'A', q3);
  t = stream(t + 150, 'demo-q3', q3, 'We commit to 99.9% monthly uptime with service credits, and the last twelve months ran at 99.97%.', [
    { fileName: 'security-overview.pdf', page: 7 },
  ], 710);
  const r3 = 'We guarantee 99.99% uptime, every month.';
  t = speak(t + 1000, 'B', r3);
  feedbackAt(t + 900, 'demo-q3', q3, r3, {
    verdict: 'wrong',
    youSaid: 'We guarantee 99.99% uptime every month.',
    issue: 'The SLA is 99.9% monthly with service credits, not 99.99%.',
    better: 'To correct myself: our SLA is 99.9% monthly, and we have run at 99.97% this year.',
    source: 'security-overview.pdf p.7',
  });

  return stopDemo;
}

/** Stop timers and silence meters (keeps transcript and cards on screen). */
function haltDemo(): void {
  clearTimers();
  const s = useSession.getState();
  s.setPartial('A', '');
  s.setPartial('B', '');
  s.setLevel('A', 0);
  s.setLevel('B', 0);
}

/** Full teardown: undo everything the demo wrote (status, stealth, cards, demo files). No-op if never started. */
export function stopDemo(): void {
  clearTimers();
  if (!demoActive) return;
  demoActive = false;
  useSession.getState().reset();
  useSession.getState().setStealth(null);
  useCards.getState().clear();
  const files = useFiles.getState();
  files.setFiles(files.files.filter((f) => !f.path.startsWith(DEMO_FILE_PREFIX)));
}

let typedSeq = 0;

/** Session facade used in the browser preview. Same shape as the engine facade. */
export const demoSession: SessionApi = {
  start: async () => {
    runDemo();
  },
  stop: async () => {
    haltDemo();
    useSession.getState().setStatus('stopping');
    setTimeout(() => useSession.getState().setStatus('idle'), 300);
  },
  togglePause: async () => {
    const { status, setStatus } = useSession.getState();
    if (status === 'listening') setStatus('paused');
    else if (status === 'paused') setStatus('listening');
  },
  askTyped: (text) => {
    const q = text.trim();
    if (!q) return;
    const id = `demo-typed-${++typedSeq}`;
    stream(0, id, q, 'Based on your files: the pilot runs for 30 days with up to 50 seats, and the contract converts to annual billing only if both sides agree.', [
      { fileName: 'pricing-2025.docx', page: 4 },
    ], 520);
  },
  answerLast: () => {
    const last = [...useSession.getState().turns].reverse().find((t) => t.speaker === 'A');
    demoSession.askTyped(last?.text ?? 'What did they just ask?');
  },
  panic: async () => {
    haltDemo();
    useCards.getState().clear();
    useSession.getState().reset();
  },
  setFeature: () => {},
};

/** The facade the UI should call: the real engine in Tauri, the demo in a browser. */
export function getSessionApi(): SessionApi {
  return isTauri() ? engineSession : demoSession;
}
