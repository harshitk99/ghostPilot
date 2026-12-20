// useActivity — what the engine heard, sent and got back, for the overlay's Activity panel.
// In memory only and capped. The console gets the same steps without call text, because `next dev` writes the browser
// console to .next/dev/logs on disk.
import { create } from 'zustand';

export type ActivityKind = 'heard' | 'question' | 'ignored' | 'prompt' | 'model' | 'answer' | 'error';

export interface ActivityEntry {
  id: number;
  at: number;
  kind: ActivityKind;
  title: string;
  /** long text (full prompt, full answer), collapsed by default */
  detail?: string;
}

export const MAX_ACTIVITY = 200;
let seq = 0;

export interface ActivityState {
  /** oldest first */
  entries: ActivityEntry[];
  add: (kind: ActivityKind, title: string, detail?: string) => void;
  clear: () => void;
}

export const useActivity = create<ActivityState>()((set) => ({
  entries: [],
  add: (kind, title, detail) =>
    set((s) => ({ entries: [...s.entries, { id: ++seq, at: Date.now(), kind, title, detail }].slice(-MAX_ACTIVITY) })),
  clear: () => set({ entries: [] }),
}));
