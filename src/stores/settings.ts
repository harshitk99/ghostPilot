// useSettings — app settings (tech doc §7), persisted via src/lib/settings-store.ts.
//
// State:   settings: Settings, loaded: boolean
// Actions:
//   load(): Promise<void>                       read from disk/localStorage (invalid -> DEFAULT_SETTINGS)
//   update(patch: DeepPartial<Settings>): Promise<void>   deep-merge, validate, set, persist
//   replace(settings: Settings): Promise<void>  validate, set, persist a whole Settings object (e.g. to unset an optional key)
//   reset(): Promise<void>                      back to DEFAULT_SETTINGS and persist
//   hydrate(settings: Settings): void           set without persisting (external change from another window)
// Engine read access: useSettings.getState().settings
import { create } from 'zustand';
import { SettingsSchema, type Settings } from '@/shared/schemas';
import { defaultSettings, loadSettings, saveSettings } from '@/lib/settings-store';

export type DeepPartial<T> = T extends (infer U)[]
  ? U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Deep merge: plain objects merge, everything else (incl. arrays) replaces. `undefined` keeps the old value. */
export function deepMerge<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export interface SettingsState {
  settings: Settings;
  loaded: boolean;
  load: () => Promise<void>;
  update: (patch: DeepPartial<Settings>) => Promise<void>;
  replace: (settings: Settings) => Promise<void>;
  reset: () => Promise<void>;
  hydrate: (settings: Settings) => void;
}

export const useSettings = create<SettingsState>()((set, get) => ({
  settings: defaultSettings(),
  loaded: false,
  load: async () => {
    const settings = await loadSettings();
    set({ settings, loaded: true });
  },
  update: (patch) => get().replace(deepMerge(get().settings, patch)),
  replace: async (next) => {
    const parsed = SettingsSchema.safeParse(next);
    if (!parsed.success) {
      console.warn('[settings] rejected invalid update', parsed.error.issues);
      return;
    }
    set({ settings: parsed.data });
    try {
      await saveSettings(parsed.data);
    } catch (err) {
      console.warn('[settings] save failed', err);
    }
  },
  reset: async () => {
    const settings = defaultSettings();
    set({ settings });
    try {
      await saveSettings(settings);
    } catch (err) {
      console.warn('[settings] save failed', err);
    }
  },
  hydrate: (settings) => set({ settings, loaded: true }),
}));
