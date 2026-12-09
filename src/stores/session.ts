// useSession — live session state written by the engine (tech doc §9 "Engine -> UI").
//
// State:
//   status: SessionStatus             'idle' | 'starting' | 'listening' | 'paused' | 'stopping' | 'error'
//   error: string | null              last error message (set with status 'error')
//   startedAt: number | null          Date.now() when the session first reached 'listening'
//   turns: Turn[]                     closed turns, oldest first, capped at MAX_TURNS
//   partial: Record<Speaker, string>  current partial (non-final) text per speaker
//   levels: Record<Speaker, number>   input level 0..1 per speaker (meters)
//   sttState: Record<Speaker, SttState>
//   stealth: StealthStatus | null
//   consentDismissed: boolean
// Actions:
//   setStatus(status, error?)  addTurn(turn)  setPartial(speaker, text)  setLevel(speaker, level)
//   setSttState(speaker, state)  setStealth(status)  dismissConsent()  reset()
import { create } from 'zustand';
import type { SessionStatus, Speaker, Turn } from '@/shared/types';
import type { StealthStatus } from '@/shared/native';

export const MAX_TURNS = 200;

export type SttState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error';

export interface SessionState {
  status: SessionStatus;
  error: string | null;
  startedAt: number | null;
  turns: Turn[];
  partial: Record<Speaker, string>;
  levels: Record<Speaker, number>;
  sttState: Record<Speaker, SttState>;
  stealth: StealthStatus | null;
  consentDismissed: boolean;

  setStatus: (status: SessionStatus, error?: string | null) => void;
  addTurn: (turn: Turn) => void;
  setPartial: (speaker: Speaker, text: string) => void;
  setLevel: (speaker: Speaker, level: number) => void;
  setSttState: (speaker: Speaker, state: SttState) => void;
  setStealth: (stealth: StealthStatus | null) => void;
  dismissConsent: () => void;
  /** Clear the live session (turns, partials, timer, consent). Keeps `stealth`. */
  reset: () => void;
}

const initial = () => ({
  status: 'idle' as SessionStatus,
  error: null,
  startedAt: null,
  turns: [] as Turn[],
  partial: { A: '', B: '' },
  levels: { A: 0, B: 0 },
  sttState: { A: 'idle', B: 'idle' } as Record<Speaker, SttState>,
  consentDismissed: false,
});

export const useSession = create<SessionState>()((set) => ({
  ...initial(),
  stealth: null,

  setStatus: (status, error) =>
    set((s) => ({
      status,
      error: status === 'error' ? (error ?? s.error ?? 'Unknown error') : (error ?? null),
      startedAt:
        status === 'listening' || status === 'paused'
          ? (s.startedAt ?? Date.now())
          : status === 'idle'
            ? null
            : s.startedAt,
    })),
  addTurn: (turn) =>
    set((s) => {
      const turns = s.turns.length >= MAX_TURNS ? s.turns.slice(s.turns.length - MAX_TURNS + 1) : s.turns.slice();
      turns.push(turn);
      return { turns, partial: { ...s.partial, [turn.speaker]: '' } };
    }),
  setPartial: (speaker, text) => set((s) => ({ partial: { ...s.partial, [speaker]: text } })),
  setLevel: (speaker, level) =>
    set((s) => ({ levels: { ...s.levels, [speaker]: Math.max(0, Math.min(1, level)) } })),
  setSttState: (speaker, state) => set((s) => ({ sttState: { ...s.sttState, [speaker]: state } })),
  setStealth: (stealth) => set({ stealth }),
  dismissConsent: () => set({ consentDismissed: true }),
  reset: () => set(initial()),
}));
