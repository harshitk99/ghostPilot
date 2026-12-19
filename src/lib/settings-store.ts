// Settings persistence (tech doc §7). Tauri: plugin-store `settings.json` (key "settings").
// Browser (pnpm dev preview): localStorage. Always validated with SettingsSchema; invalid -> DEFAULT_SETTINGS.
import { DEFAULT_SETTINGS, SettingsSchema, type ModelRef, type Settings } from '@/shared/schemas';
import { isTauri } from '@/lib/native';

const FILE = 'settings.json';
const KEY = 'settings';
const LS_KEY = 'ghostpilot.settings';

type TauriStore = Awaited<ReturnType<typeof import('@tauri-apps/plugin-store').load>>;
let storePromise: Promise<TauriStore> | null = null;

function tauriStore(): Promise<TauriStore> {
  storePromise ??= import('@tauri-apps/plugin-store').then((m) => m.load(FILE, { autoSave: false, defaults: {} }));
  return storePromise;
}

/** Deep clone of DEFAULT_SETTINGS (so callers can't mutate the constant). */
export function defaultSettings(): Settings {
  return structuredClone(DEFAULT_SETTINGS);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Models the provider has shut down -> replacement. Saved settings name a model, so a new default alone won't fix them. */
const RETIRED_MODELS: Record<string, string> = {
  'groq:llama-3.3-70b-versatile': 'openai/gpt-oss-120b', // shut down 2026-08-16
  'groq:llama-3.1-8b-instant': 'openai/gpt-oss-20b', // shut down 2026-08-16
};

/**
 * Settings saved before question windows (X6) hold the old default `en-IN`, which garbles Hinglish. Move those to
 * `multi` once; after the next save `questionWindowMs` is present and the user's own choice is kept.
 */
function upgradeLanguage(raw: unknown): unknown {
  if (!isObj(raw) || !isObj(raw.stt) || 'questionWindowMs' in raw.stt || raw.stt.language !== 'en-IN') return raw;
  return { ...raw, stt: { ...raw.stt, language: 'multi' } };
}

function replaceRetired(s: Settings): Settings {
  const fix = (r: ModelRef): ModelRef => ({ ...r, model: RETIRED_MODELS[`${r.provider}:${r.model}`] ?? r.model });
  return { ...s, llm: { ...s.llm, live: fix(s.llm.live), fallback: fix(s.llm.fallback) } };
}

/**
 * Validate stored data without losing good values: each top-level section is deep-merged onto its default and
 * validated on its own. If a section is invalid, its fields are tried one by one on top of the default section,
 * so one bad field only resets that field. Unknown keys are dropped; missing ones get defaults.
 */
export function parseSettings(input: unknown): Settings {
  const raw = upgradeLanguage(input);
  const defaults = defaultSettings();
  const whole = SettingsSchema.safeParse(raw);
  if (whole.success) return replaceRetired(whole.data);
  if (!isObj(raw)) return defaults;

  const shape = SettingsSchema.shape;
  const out: Record<string, unknown> = { version: 1 };
  for (const key of Object.keys(shape) as (keyof Settings)[]) {
    if (key === 'version') continue;
    const schema = shape[key];
    const base = defaults[key] as unknown as Record<string, unknown>;
    const stored = raw[key];
    if (!isObj(stored)) {
      out[key] = base;
      continue;
    }
    const merged = schema.safeParse({ ...base, ...stored });
    if (merged.success) {
      out[key] = merged.data;
      continue;
    }
    // Field by field: keep each stored field that is valid on top of the default section.
    let section: Record<string, unknown> = { ...base };
    for (const [field, value] of Object.entries(stored)) {
      if (!(field in base) && value === undefined) continue;
      const attempt = schema.safeParse({ ...section, [field]: value });
      if (attempt.success) section = attempt.data as Record<string, unknown>;
    }
    out[key] = section;
  }
  const final = SettingsSchema.safeParse(out);
  return final.success ? replaceRetired(final.data) : defaults;
}

export async function loadSettings(): Promise<Settings> {
  try {
    if (isTauri()) {
      const store = await tauriStore();
      return parseSettings(await store.get(KEY));
    }
    if (typeof localStorage === 'undefined') return defaultSettings();
    const raw = localStorage.getItem(LS_KEY);
    return parseSettings(raw ? JSON.parse(raw) : undefined);
  } catch (err) {
    console.warn('[settings] load failed, using defaults', err);
    return defaultSettings();
  }
}

export async function saveSettings(settings: Settings): Promise<void> {
  const valid = SettingsSchema.parse(settings);
  if (isTauri()) {
    const store = await tauriStore();
    await store.set(KEY, valid);
    await store.save();
    return;
  }
  if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(valid));
}

/** Remove stored settings (used by "Delete all data"). */
export async function clearSettings(): Promise<void> {
  if (isTauri()) {
    const store = await tauriStore();
    await store.clear();
    await store.save();
    return;
  }
  if (typeof localStorage !== 'undefined') localStorage.removeItem(LS_KEY);
}

/**
 * Listen for settings changed by another window (settings window -> overlay).
 * Returns an unsubscribe function.
 */
export function subscribeSettings(fn: (s: Settings) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  if (isTauri()) {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void tauriStore()
      .then((store) => store.onKeyChange<unknown>(KEY, (v) => fn(parseSettings(v))))
      .then((u) => {
        if (cancelled) u();
        else unlisten = u;
      })
      .catch((err) => console.warn('[settings] subscribe failed', err));
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key !== LS_KEY) return;
    try {
      fn(parseSettings(e.newValue ? JSON.parse(e.newValue) : undefined));
    } catch {
      fn(defaultSettings());
    }
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
