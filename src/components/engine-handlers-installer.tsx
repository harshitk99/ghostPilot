'use client';
import { useEffect } from 'react';
import { installEngineHandlers } from '@/lib/engine-handlers';

/** Wires files / history / delete-all handlers to the engine once per window. No-op outside Tauri. */
export function EngineHandlersInstaller() {
  useEffect(() => {
    installEngineHandlers().catch((err) => console.warn('[ui] installEngineHandlers failed', err));
  }, []);
  return null;
}
