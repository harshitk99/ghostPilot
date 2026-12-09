// Zod schemas (tech doc §6.3, §7). Owned by the root coordinator.
import { z } from 'zod';

export const FeedbackSchema = z.object({
  verdict: z.enum(['good', 'improve', 'wrong']),
  youSaid: z.string().describe("Short quote or paraphrase of B's key claim, at most 35 words"),
  issue: z.string().describe("What is missing or wrong, at most 35 words. Empty string when verdict is 'good'"),
  better: z.string().describe('One line B could say now, at most 35 words. Empty string when verdict is good'),
  source: z.string().nullable().describe('"file name p.N" of a supporting file chunk, or null'),
});
export type FeedbackOutput = z.infer<typeof FeedbackSchema>;

export const SummarySchema = z.object({
  keyPoints: z.array(z.string()).max(5),
  decisions: z.array(z.string()),
  todos: z.array(z.object({ task: z.string(), owner: z.string().nullable() })),
  followUps: z.array(z.object({ question: z.string(), reason: z.string() })),
});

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
  }),
  llm: z.object({
    live: ModelRef,
    fallback: ModelRef,
    summary: ModelRef,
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
  privacy: z.object({ saveTranscripts: z.boolean(), showConsentReminder: z.boolean() }),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  stt: { provider: 'deepgram', language: 'en-IN', model: 'nova-3', endpointingMs: 300, utteranceEndMs: 1000 },
  llm: {
    live: { provider: 'groq', model: 'llama-3.3-70b-versatile' },
    fallback: { provider: 'google', model: 'gemini-flash-latest' },
    summary: { provider: 'google', model: 'gemini-pro-latest' },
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
  },
  overlay: { opacity: 0.92, clickThrough: false },
  privacy: { saveTranscripts: true, showConsentReminder: true },
};
