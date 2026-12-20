// Typed wrappers around Tauri invoke / listen / Channel (tech doc §9).
// The only place in src/ (besides src/lib/tauri-*.ts adapters) that imports @tauri-apps/api.
import { Channel, invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  Commands,
  type AudioDevices,
  type AudioFrame,
  type AudioStartArgs,
  type AudioStartResult,
  type NativeEventName,
  type NativeEvents,
  type ScreenText,
  type SecretProvider,
  type StealthStatus,
} from '@/shared/native';

export const isTauri = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export const native = {
  ping: (msg: string) => invoke<string>(Commands.ping, { msg }),

  /** M0 Channel test: Rust sends `count` numbers then stops. */
  channelTest: (count: number, onValue: (n: number) => void) => {
    const ch = new Channel<number>();
    ch.onmessage = onValue;
    return invoke<void>(Commands.channelTest, { count, onValue: ch });
  },

  audioStart: (args: AudioStartArgs, onFrame: (f: AudioFrame) => void) => {
    const ch = new Channel<AudioFrame>();
    ch.onmessage = onFrame;
    return invoke<AudioStartResult>(Commands.audioStart, { ...args, onFrame: ch });
  },
  audioStop: () => invoke<void>(Commands.audioStop),
  audioListDevices: () => invoke<AudioDevices>(Commands.audioListDevices),

  windowSetClickThrough: (enabled: boolean) => invoke<void>(Commands.windowSetClickThrough, { enabled }),
  windowSetFocusable: (enabled: boolean) => invoke<void>(Commands.windowSetFocusable, { enabled }),
  stealthStatus: () => invoke<StealthStatus>(Commands.stealthStatus),

  screenReadText: () => invoke<ScreenText>(Commands.screenReadText),

  /** emits `secrets:changed` so every window's LLM router drops its cached keys */
  secretSet: async (provider: SecretProvider, value: string) => {
    await invoke<void>(Commands.secretSet, { provider, value });
    await emit('secrets:changed', { provider });
  },
  secretGet: (provider: SecretProvider) => invoke<string | null>(Commands.secretGet, { provider }),
  secretDelete: async (provider: SecretProvider) => {
    await invoke<void>(Commands.secretDelete, { provider });
    await emit('secrets:changed', { provider });
  },
  secretExists: (provider: SecretProvider) => invoke<boolean>(Commands.secretExists, { provider }),

  on<K extends NativeEventName>(event: K, fn: (payload: NativeEvents[K]) => void): Promise<UnlistenFn> {
    return listen<NativeEvents[K]>(event, (e) => fn(e.payload));
  },
};
