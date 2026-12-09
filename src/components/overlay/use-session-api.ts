'use client';
import { session, type SessionApi } from '@/engine/session';
import { demoSession } from '@/lib/demo';
import { useIsTauri } from '@/components/use-is-tauri';

/** The session facade to call: the engine inside Tauri, the scripted demo in a plain browser. */
export function useSessionApi(): SessionApi {
  return useIsTauri() ? session : demoSession;
}
