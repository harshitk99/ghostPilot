// useOverlayUi — local overlay UI state (not engine-owned).
// Actions: openTyping(), closeTyping(), setFilesOpen(open)
import { create } from 'zustand';

export interface OverlayUiState {
  typingOpen: boolean;
  filesOpen: boolean;
  openTyping: () => void;
  closeTyping: () => void;
  setFilesOpen: (open: boolean) => void;
}

export const useOverlayUi = create<OverlayUiState>()((set) => ({
  typingOpen: false,
  filesOpen: false,
  openTyping: () => set({ typingOpen: true }),
  closeTyping: () => set({ typingOpen: false }),
  setFilesOpen: (filesOpen) => set({ filesOpen }),
}));
