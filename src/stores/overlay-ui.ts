// useOverlayUi — local overlay UI state (not engine-owned).
// Actions: openTyping(), closeTyping(), toggleActivity()
import { create } from 'zustand';

export interface OverlayUiState {
  typingOpen: boolean;
  activityOpen: boolean;
  openTyping: () => void;
  closeTyping: () => void;
  toggleActivity: () => void;
}

export const useOverlayUi = create<OverlayUiState>()((set) => ({
  typingOpen: false,
  activityOpen: false,
  openTyping: () => set({ typingOpen: true }),
  closeTyping: () => set({ typingOpen: false }),
  toggleActivity: () => set((s) => ({ activityOpen: !s.activityOpen })),
}));
