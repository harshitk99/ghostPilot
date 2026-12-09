// useHotkeyStatus — global hotkeys that failed to register (taken by another app, invalid, duplicate).
// Written by the overlay (which owns registration) and mirrored to other windows via a Tauri event.
// State:   errors: Partial<Record<keyof Hotkeys, string>>
// Actions: setErrors(errors)
import { create } from 'zustand';
import type { Hotkeys } from '@/shared/schemas';

export type HotkeyErrors = Partial<Record<keyof Hotkeys, string>>;

export interface HotkeyStatusState {
  errors: HotkeyErrors;
  setErrors: (errors: HotkeyErrors) => void;
}

export const useHotkeyStatus = create<HotkeyStatusState>()((set) => ({
  errors: {},
  setErrors: (errors) => set({ errors }),
}));
