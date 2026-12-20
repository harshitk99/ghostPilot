// Zod schemas (tech doc §6.3, §7). Owned by the root coordinator.
import { z } from 'zod';

export const FeedbackSchema = z.object({
  verdict: z.enum(['good', 'improve', 'wrong']),
  youSaid: z.string().describe("Short quote or paraphrase of B's key claim, at most 35 words"),
  issue: z.string().describe("What is missing or wrong, at most 35 words. Empty string when verdict is 'good'"),
  better: z.string().describe('One line B could say now, at most 35 words. Empty string when verdict is good'),
});
export type FeedbackOutput = z.infer<typeof FeedbackSchema>;

export const ProviderId = z.enum(['groq', 'google', 'anthropic', 'openai']);
export type ProviderId = z.infer<typeof ProviderId>;

const ModelRef = z.object({ provider: ProviderId, model: z.string() });
export type ModelRef = z.infer<typeof ModelRef>;

export const HotkeysSchema = z.object({
  toggleOverlay: z.string(),
  typeQuestion: z.string(),
  answerLast: z.string(),
  pauseListening: z.string(),
  toggleClickThrough: z.string(),
  panic: z.string(),
  readScreen: z.string(),
});
export type Hotkeys = z.infer<typeof HotkeysSchema>;

export const SettingsSchema = z.object({
  version: z.literal(1),
  stt: z.object({
    provider: z.enum(['deepgram', 'groq-whisper']),
    language: z.enum(['en-IN', 'multi', 'en-US']),
    model: z.string(),
    endpointingMs: z.number().int(),
    utteranceEndMs: z.number().int(),
    /** speech inside one window is one question (X6) */
    questionWindowMs: z.number().int().min(2000).max(15000),
  }),
  llm: z.object({
    live: ModelRef,
    fallback: ModelRef,
    firstTokenTimeoutMs: z.number().int(),
  }),
  audio: z.object({
    mode: z.enum(['dual', 'mic', 'system']),
    micDeviceId: z.string().optional(),
  }),
  features: z.object({
    answerSuggestions: z.boolean(),
    feedback: z.boolean(),
    speculativeStart: z.boolean(),
  }),
  hotkeys: HotkeysSchema,
  overlay: z.object({
    opacity: z.number().min(0.3).max(1),
    clickThrough: z.boolean(),
  }),
  privacy: z.object({ showConsentReminder: z.boolean() }),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  stt: {
    provider: 'deepgram',
    language: 'multi',
    model: 'nova-3',
    endpointingMs: 300,
    utteranceEndMs: 1000,
    questionWindowMs: 5000,
  },
  llm: {
    live: { provider: 'groq', model: 'openai/gpt-oss-120b' },
    fallback: { provider: 'google', model: 'gemini-flash-latest' },
    firstTokenTimeoutMs: 1500,
  },
  audio: { mode: 'dual' },
  features: { answerSuggestions: true, feedback: true, speculativeStart: true },
  hotkeys: {
    toggleOverlay: 'CommandOrControl+Shift+H',
    typeQuestion: 'CommandOrControl+Shift+Space',
    answerLast: 'CommandOrControl+Shift+A',
    pauseListening: 'CommandOrControl+Shift+M',
    toggleClickThrough: 'CommandOrControl+Shift+C',
    panic: 'CommandOrControl+Alt+Q',
    readScreen: 'CommandOrControl+Alt+S',
  },
  overlay: { opacity: 0.92, clickThrough: false },
  privacy: { showConsentReminder: true },
};
