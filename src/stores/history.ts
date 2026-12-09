// useHistory — past sessions for the /history/ window.
//
// State:  entries: HistoryEntry[], loaded: boolean, error: string | null
// Actions:
//   load()                         calls the loader. Unwired: mock data in the browser demo, empty list in Tauri
//   setLoader(fn: HistoryLoader)   PLACEHOLDER: coordinator wires the Repo (sessions + summary_json)
//   setDeleteAllData(fn)           PLACEHOLDER: coordinator wires DB wipe for Settings > Privacy > "Delete all data"
// The settings window and history window are separate webviews: wire these at module load in each window
// (e.g. from a src/lib/* bootstrap imported by layout) or call setLoader before load().
import { create } from 'zustand';
import type { SessionSummary } from '@/shared/types';
import { isTauri } from '@/lib/native';

export interface HistoryEntry {
  id: string;
  title: string;
  startedAt: number;
  endedAt: number | null;
  turnCount?: number;
  summary: SessionSummary | null;
}

export type HistoryLoader = () => Promise<HistoryEntry[]>;
export type DeleteAllData = () => Promise<void>;

const DAY = 86_400_000;

/** Mock data used until the coordinator wires a real loader. */
export const mockHistoryLoader: HistoryLoader = async () => {
  const now = Date.now();
  return [
    {
      id: 'mock-2',
      title: 'Q3 pricing sync with Acme',
      startedAt: now - DAY + 3_600_000,
      endedAt: now - DAY + 3_600_000 + 32 * 60_000,
      turnCount: 84,
      summary: {
        keyPoints: [
          'Acme wants annual billing with a 12% discount for 200 seats.',
          'Their security team needs the SOC 2 report before signing.',
          'Rollout planned for the Pune and Bengaluru offices first.',
        ],
        decisions: ['Offer 10% annual discount, cap at 250 seats.', 'Pilot starts 1 October.'],
        todos: [
          { task: 'Send SOC 2 Type II report', owner: 'Me' },
          { task: 'Share revised quote', owner: 'Priya' },
          { task: 'Book onboarding call', owner: null },
        ],
        followUps: [{ question: 'Do they need SSO on the pilot?', reason: 'Raised but not answered' }],
      },
    },
    {
      id: 'mock-1',
      title: 'Weekly engineering stand-up',
      startedAt: now - 3 * DAY,
      endedAt: now - 3 * DAY + 18 * 60_000,
      turnCount: 41,
      summary: {
        keyPoints: ['Release 2.4 slipped by two days due to the payments migration.'],
        decisions: ['Freeze new features until the migration is done.'],
        todos: [{ task: 'Write migration rollback plan', owner: 'Arjun' }],
        followUps: [],
      },
    },
    {
      id: 'mock-0',
      title: 'Untitled session',
      startedAt: now - 6 * DAY,
      endedAt: null,
      summary: null,
    },
  ];
};

export interface HistoryState {
  entries: HistoryEntry[];
  loaded: boolean;
  error: string | null;
  /** null until the coordinator wires the Repo */
  loader: HistoryLoader | null;
  deleteAllData: DeleteAllData | null;
  load: () => Promise<void>;
  setLoader: (fn: HistoryLoader | null) => void;
  setDeleteAllData: (fn: DeleteAllData | null) => void;
}

export const useHistory = create<HistoryState>()((set, get) => ({
  entries: [],
  loaded: false,
  error: null,
  loader: null,
  deleteAllData: null,
  load: async () => {
    try {
      const loader = get().loader ?? (isTauri() ? async () => [] : mockHistoryLoader);
      const entries = await loader();
      set({ entries: [...entries].sort((a, b) => b.startedAt - a.startedAt), loaded: true, error: null });
    } catch (err) {
      set({ loaded: true, error: err instanceof Error ? err.message : String(err) });
    }
  },
  setLoader: (loader) => {
    set({ loader });
    // Wired after the view already loaded (handlers install asynchronously): reload.
    if (get().loaded) void get().load();
  },
  setDeleteAllData: (deleteAllData) => set({ deleteAllData }),
}));
