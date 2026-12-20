// Rust <-> TypeScript contract (tech doc §9). Mirrored with serde(rename_all = "camelCase") in src-tauri.
// Owned by the root coordinator: change only with a note in DECISIONS.md and in both languages.

import type { Speaker } from './types';

export type AudioMode = 'dual' | 'mic' | 'system' | 'fixture';

/** 20 ms of 16 kHz mono PCM: exactly 320 Int16 samples. */
export interface AudioFrame {
  speaker: Speaker;
  /** per-speaker frame counter starting at 0 */
  seq: number;
  /** ms since audio_start for the first sample of this frame */
  tMs: number;
  /** Int16 samples (serde Vec<i16>) */
  pcm: number[];
}

export const FRAME_SAMPLES = 320;
export const SAMPLE_RATE = 16000;

export interface AudioStartArgs {
  mode: AudioMode;
  micDeviceId?: string;
  /** fixture mode only: absolute paths of A.wav and B.wav */
  fixtureA?: string;
  fixtureB?: string;
}

export interface AudioStartResult {
  sampleRate: 16000;
}

export interface AudioDevice {
  id: string;
  name: string;
}

export interface AudioDevices {
  mics: AudioDevice[];
  defaultOutput: string;
}

export interface StealthStatus {
  protected: boolean;
  windowsBuild: number;
  supported: boolean;
}

/** Text on the monitor under the mouse pointer. The picture itself never leaves Rust (X8). */
export interface ScreenText {
  text: string;
  lineCount: number;
}

export type SecretProvider = 'deepgram' | 'groq' | 'google' | 'anthropic' | 'openai';

/** Command names as registered in lib.rs */
export const Commands = {
  audioStart: 'audio_start',
  audioStop: 'audio_stop',
  audioListDevices: 'audio_list_devices',
  windowSetClickThrough: 'window_set_click_through',
  windowSetFocusable: 'window_set_focusable',
  stealthStatus: 'stealth_status',
  screenReadText: 'screen_read_text',
  secretSet: 'secret_set',
  secretGet: 'secret_get',
  secretDelete: 'secret_delete',
  /** presence check only: never sends the key into the webview */
  secretExists: 'secret_exists',
  ping: 'ping',
  channelTest: 'channel_test',
} as const;

/** Rust -> TS events (emit) */
export interface NativeEvents {
  'audio:device-changed': { kind: 'input' | 'output' };
  'audio:error': { speaker: Speaker | null; message: string };
  'audio:stopped': { reason: 'user' | 'error' | 'device-lost' | 'fixture-ended' };
  'stealth:changed': StealthStatus;
}
export type NativeEventName = keyof NativeEvents;
