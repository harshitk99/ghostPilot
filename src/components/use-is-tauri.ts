'use client';
import { useSyncExternalStore } from 'react';
import { isTauri } from '@/lib/native';

const subscribe = () => () => {};

/** Hydration-safe isTauri(): false during static render / hydration, real value after. */
export function useIsTauri(): boolean {
  return useSyncExternalStore(subscribe, isTauri, () => false);
}
